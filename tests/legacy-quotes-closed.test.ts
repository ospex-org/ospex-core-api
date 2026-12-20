import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildDomain, getActionFields, verifyTypedData, type ActionType } from '../src/lib/eip712.js';
import { isRecord } from '../src/lib/guards.js';
import type { AuthenticatedRequest } from '../src/middleware/eip712Auth.js';
import { applyFilters, type CapturedRequest, type FakeReply } from './helpers/fakePostgrest.js';
import { hash, KEYS, MAKER_A, NETWORK, quoteRow, SCORERS, SIGNATURE, tableOf, type Row } from './helpers/mcpBook.js';
import { reference470, startV3App, type V3App } from './helpers/v3App.js';
import { exampleWorld } from './helpers/v3Fixtures.js';

const CHAIN_ID = 137;
const MATCHING_MODULE = '0x4444444444444444444444444444444444444444';
const DOMAIN = buildDomain(CHAIN_ID, MATCHING_MODULE);
const FIRST_IMPORT_MS = 60_000;
const QUOTE_LIFETIME_SEC = 3600;
const CANCEL_LIFETIME_SEC = 600;
const QUOTES_PER_MINUTE = 60;
const UPPER = 0;
const BODY_LIMIT_BYTES = 1024 * 1024;
const FUTURE = '2099-01-01T00:00:00+00:00';
const QUOTES = '/v1/commitments';
const ROW_HASH = hash('a1');
const MAKER = ethers.Wallet.createRandom();
const STRANGER = ethers.Wallet.createRandom();

const REFUSAL_TEXT =
  '{"error":"New quotes are closed on this API; you can still read or cancel existing quotes.","code":"LEGACY_QUOTES_CLOSED"}';
const RATE_LIMITED = { error: 'Too many commitments from this IP, please slow down.', code: 'RATE_LIMIT_EXCEEDED' };
const INTERNAL = { error: 'Internal server error', code: 'INTERNAL_ERROR' };
const NOT_FOUND = { error: 'not_found', code: 'NOT_FOUND' };
const NOT_THE_MAKER = { error: 'Signature does not match the commitment maker.', code: 'FORBIDDEN' };
const V3_EXAMPLES = ['markets-470.json', 'quote-470.json', 'bet-470.json'];

/** The body that every read serves for `quoteRow({ expiry: FUTURE })`. */
const ROW_BODY = {
  commitmentHash: ROW_HASH,
  maker: MAKER_A,
  contestId: '481',
  scorer: SCORERS.total,
  lineTicks: 70,
  positionType: 0,
  oddsTick: 205,
  marketType: 'total',
  riskAmount: '5000000',
  filledRiskAmount: '0',
  remainingRiskAmount: '5000000',
  nonce: '1790000000',
  expiry: FUTURE,
  speculationKey: KEYS['c481-total-70'],
  signature: SIGNATURE,
  status: 'open',
  storedStatus: 'open',
  source: 'agent',
  network: NETWORK,
  nonceInvalidated: false,
  bookVisible: true,
  createdAt: '2026-09-27T02:00:00.123456+00:00',
};

/** What ran behind the app's parser and rate limit: each signed action that the authentication checked, and each call of the quote's handler. */
interface Seen {
  auth: ActionType[];
  quoteHandler: number;
}

/** One answer of the app: its status, its body as sent, and its body parsed. */
interface Answer {
  status: number;
  text: string;
  body: unknown;
}

/** A signed quote's two parts, as a maker posts them. */
interface SignedQuote {
  action: Record<string, unknown>;
  signature: string;
}

const running: V3App[] = [];
afterEach(async () => {
  for (const app of running.splice(0)) await app.close();
  vi.doUnmock('../src/middleware/eip712Auth.js');
  vi.doUnmock('../src/v1/commitments.js');
});

beforeAll(async () => {
  await import('../src/app.js');
  vi.resetModules();
}, FIRST_IMPORT_MS);

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** The typed data of the fixture row's quote, with `maker` as its maker and its expiry an hour from now. */
function quoteMessage(maker: string): Record<string, unknown> {
  const row = quoteRow();
  return {
    maker,
    contestId: String(row['contest_id']),
    scorer: row['scorer'],
    lineTicks: row['line_ticks'],
    positionType: UPPER,
    oddsTick: row['odds_tick'],
    riskAmount: row['risk_amount'],
    nonce: row['nonce'],
    expiry: String(nowSec() + QUOTE_LIFETIME_SEC),
  };
}

/** `message`'s signature by `signer`. */
async function signQuote(message: Record<string, unknown>, signer: ethers.HDNodeWallet): Promise<string> {
  return signer.signTypedData(DOMAIN, { OspexCommitment: getActionFields('OspexCommitment') }, message);
}

/** A well-formed quote whose `maker` is `maker`, signed by `signer`. */
async function signedQuote(maker: string, signer: ethers.HDNodeWallet): Promise<SignedQuote> {
  const message = quoteMessage(maker);
  return { action: { type: 'OspexCommitment', ...message }, signature: await signQuote(message, signer) };
}

/** The body of a cancel of `commitmentHash`, signed by `signer`, its expiry ten minutes from now. */
async function signedCancel(commitmentHash: string, signer: ethers.HDNodeWallet): Promise<string> {
  const message = { commitmentHash, expiry: String(nowSec() + CANCEL_LIFETIME_SEC) };
  const signature = await signer.signTypedData(DOMAIN, { CancelCommitment: getActionFields('CancelCommitment') }, message);
  return JSON.stringify({ action: { type: 'CancelCommitment', ...message }, signature });
}

/** Answers the cancel's update as the database does: the row that its filters select, taken off the book. */
function hideOnUpdate(rows: Row[]): (request: CapturedRequest) => FakeReply | undefined {
  return (request) => {
    if (request.method !== 'PATCH' || tableOf(request) !== 'commitments') return undefined;
    const [found] = applyFilters(rows, request.params);
    if (!isRecord(found)) return undefined;
    found['book_visible'] = false;
    return { body: found };
  };
}

/** The app with `commitments` in its database, and what ran behind its parser and rate limit. */
async function start(commitments: Row[] = []): Promise<{ app: V3App; seen: Seen }> {
  const seen: Seen = { auth: [], quoteHandler: 0 };
  vi.doMock('../src/middleware/eip712Auth.js', async (importOriginal) => {
    const real = await importOriginal<typeof import('../src/middleware/eip712Auth.js')>();
    return {
      ...real,
      eip712Auth: (action: ActionType) => {
        const check = real.eip712Auth(action);
        return (req: Request, res: Response, next: NextFunction): void => {
          seen.auth.push(action);
          check(req, res, next);
        };
      },
    };
  });
  vi.doMock('../src/v1/commitments.js', async (importOriginal) => {
    const real = await importOriginal<typeof import('../src/v1/commitments.js')>();
    return {
      ...real,
      postCommitmentHandler: async (req: AuthenticatedRequest, res: Response): Promise<void> => {
        seen.quoteHandler += 1;
        await real.postCommitmentHandler(req, res);
      },
    };
  });
  const app = await startV3App({
    ...exampleWorld(),
    reference: { ...reference470(), commitments },
    referenceOverride: hideOnUpdate(commitments),
    config: { matchingModuleAddress: MATCHING_MODULE, scorers: { ...SCORERS } },
  });
  running.push(app);
  return { app, seen };
}

/** One request of `method` to `path`, with `body` as its JSON text. */
async function send(app: V3App, method: string, path: string, body?: string): Promise<Answer> {
  const response = await fetch(`${app.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

const REFUSED: [string, () => Promise<string>][] = [
  ['a well-formed quote with a valid signature', async () => JSON.stringify(await signedQuote(MAKER.address, MAKER))],
  ['a quote with no signature', async () => JSON.stringify({ action: (await signedQuote(MAKER.address, MAKER)).action })],
  ['a quote signed by a wallet that is not its maker', async () => JSON.stringify(await signedQuote(MAKER.address, STRANGER))],
];

describe('POST /v1/commitments: a new quote is refused before the API reads who sent it', () => {
  it("control: the valid quote's signature recovers its maker", async () => {
    const message = quoteMessage(MAKER.address);
    const signature = await signQuote(message, MAKER);
    const checked = verifyTypedData(DOMAIN, { OspexCommitment: getActionFields('OspexCommitment') }, message, signature);
    expect(checked).toMatchObject({ recoveredAddress: MAKER.address });
  });

  it.each(REFUSED)('%s gets 403 LEGACY_QUOTES_CLOSED, and nothing behind the refusal runs', async (_name, bodyOf) => {
    const { app, seen } = await start();
    const answer = await send(app, 'POST', QUOTES, await bodyOf());
    expect([answer.status, answer.text]).toEqual([403, REFUSAL_TEXT]);
    expect(seen).toEqual({ auth: [], quoteHandler: 0 });
    expect(app.database.requests).toEqual([]);
  });

  it.each(['/v1/COMMITMENTS', '/v1/commitments/', '/V1/Commitments/'])(
    'a valid quote posted to %s is refused the same way',
    async (path) => {
      const { app, seen } = await start();
      const answer = await send(app, 'POST', path, JSON.stringify(await signedQuote(MAKER.address, MAKER)));
      expect([answer.status, answer.text]).toEqual([403, REFUSAL_TEXT]);
      expect(seen).toEqual({ auth: [], quoteHandler: 0 });
      expect(app.database.requests).toEqual([]);
    },
  );

  it.each(['PUT', 'PATCH'])('control: %s /v1/commitments is not a route', async (method) => {
    const { app, seen } = await start();
    const answer = await send(app, method, QUOTES, JSON.stringify(await signedQuote(MAKER.address, MAKER)));
    expect(answer).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(seen).toEqual({ auth: [], quoteHandler: 0 });
  });
});

describe('POST /v1/commitments: what stood before the refusal still stands before it', () => {
  it('control: the parser answers a malformed body as it did', async () => {
    const { app, seen } = await start();
    const answer = await send(app, 'POST', QUOTES, '{"action":');
    expect(answer).toMatchObject({ status: 500, body: INTERNAL });
    expect(seen).toEqual({ auth: [], quoteHandler: 0 });
    expect(app.database.requests).toEqual([]);
  });

  it('control: the parser answers a body past its size limit as it did', async () => {
    const { app, seen } = await start();
    const answer = await send(app, 'POST', QUOTES, JSON.stringify({ pad: 'x'.repeat(BODY_LIMIT_BYTES) }));
    expect(answer).toMatchObject({ status: 500, body: INTERNAL });
    expect(seen).toEqual({ auth: [], quoteHandler: 0 });
    expect(app.database.requests).toEqual([]);
  });

  it('control: the rate limit answers the post past its limit in a minute as it did', async () => {
    const { app } = await start();
    const body = JSON.stringify({ action: (await signedQuote(MAKER.address, MAKER)).action });
    const within: number[] = [];
    for (let i = 0; i < QUOTES_PER_MINUTE; i += 1) within.push((await send(app, 'POST', QUOTES, body)).status);
    const past = await send(app, 'POST', QUOTES, body);
    expect(within.filter((status) => status === 429)).toEqual([]);
    expect(past).toMatchObject({ status: 429, body: RATE_LIMITED });
  });
});

describe('DELETE /v1/commitments/:hash: a cancel still works', () => {
  it('control: a cancel signed by the maker takes its row off the book and answers with the row', async () => {
    const maker = MAKER.address.toLowerCase();
    const { app, seen } = await start([quoteRow({ maker, expiry: FUTURE })]);
    const answer = await send(app, 'DELETE', `${QUOTES}/${ROW_HASH}`, await signedCancel(ROW_HASH, MAKER));
    expect(answer).toMatchObject({ status: 200, body: { ...ROW_BODY, maker, status: 'cancelled', bookVisible: false } });
    expect(seen).toEqual({ auth: ['CancelCommitment'], quoteHandler: 0 });
    const updates = app.database.requests.filter((request) => request.method === 'PATCH');
    expect(updates.map((request) => [tableOf(request), request.params.get('commitment_hash'), request.params.get('book_visible')])).toEqual([
      ['commitments', `eq.${ROW_HASH}`, 'eq.true'],
    ]);
  });

  it('control: a cancel signed by a wallet that is not the maker is refused, and nothing is written', async () => {
    const { app } = await start([quoteRow({ maker: MAKER.address.toLowerCase(), expiry: FUTURE })]);
    const answer = await send(app, 'DELETE', `${QUOTES}/${ROW_HASH}`, await signedCancel(ROW_HASH, STRANGER));
    expect(answer).toMatchObject({ status: 403, body: NOT_THE_MAKER });
    expect(app.database.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  });
});

describe('the reads still answer', () => {
  it('control: GET /v1/commitments/:hash serves the row', async () => {
    const { app } = await start([quoteRow({ expiry: FUTURE })]);
    expect(await app.get(`${QUOTES}/${ROW_HASH}`)).toEqual({ status: 200, body: ROW_BODY });
  });

  it.each(V3_EXAMPLES)('control: the v3 read of %s answers its example, byte for byte', async (file) => {
    const example: { request: string; answer: unknown } = JSON.parse(
      readFileSync(new URL(`./fixtures/v3/${file}`, import.meta.url), 'utf8'),
    );
    const { app } = await start();
    const answer = await send(app, 'GET', example.request.replace(/^GET /, ''));
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify(example.answer));
  });
});
