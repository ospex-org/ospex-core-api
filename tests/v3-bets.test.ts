import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_BODY_BYTES } from '../src/v3/courier.js';
import type { BetAnswer, Block, CourierWhy, FinalWhy } from '../src/v3/wire.js';
import { orderRecordBody, refusalBody, type CourierReply } from './helpers/fakeCourier.js';
import type { CallAnswer, HeaderAnswer } from './helpers/fakeNode.js';
import { startV3App, type V3App } from './helpers/v3App.js';
import { EXAMPLE_BET, exampleBetReads, exampleBetRecord, exampleCross } from './helpers/v3Fixtures.js';
import { calldata, CF, F, readsAt } from './helpers/v3World.js';

const EXAMPLE: { request: string; answer: BetAnswer } = JSON.parse(
  readFileSync(new URL('./fixtures/v3/bet-470.json', import.meta.url), 'utf8'),
);
const BETTOR = EXAMPLE_BET.order.account;
const PATH = `/v1/bets/${EXAMPLE_BET.hash}?account=${BETTOR}`;
const FIRST_IMPORT_MS = 60_000;
const SELECTOR_LENGTH = 10;
const OTHER_HASH = `0x${'ee'.repeat(32)}`;
const RECORD = exampleBetRecord();

interface BetWorld {
  reads?: Record<string, string | CallAnswer>;
  record?: CourierReply;
  byNumber?: Record<string, HeaderAnswer>;
  finalized?: HeaderAnswer;
}

const running: V3App[] = [];
afterEach(async () => {
  for (const app of running.splice(0)) await app.close();
  vi.restoreAllMocks();
});

beforeAll(async () => {
  await import('../src/app.js');
  vi.resetModules();
}, FIRST_IMPORT_MS);

async function betApp(world: BetWorld = {}): Promise<V3App> {
  const record = world.record ?? RECORD;
  const app = await startV3App({
    node: {
      finalized: world.finalized ?? F,
      byNumber: { [F.number]: F, [CF.number]: CF, ...world.byNumber },
      calls: readsAt(F, world.reads ?? exampleBetReads()),
    },
    courier: (req) => (req.path === `/v1/orders/${EXAMPLE_BET.hash}` ? record : { status: 404, body: refusalBody('NOT_FOUND', 'no route') }),
  });
  running.push(app);
  return app;
}

async function bet(app: V3App, path = PATH): Promise<BetAnswer> {
  const answer = await app.get(path);
  expect(answer.status).toBe(200);
  return answer.body as BetAnswer;
}

function selectorsCalled(app: V3App): string[] {
  return app.node.ethCalls().map((c) => c.data.slice(0, SELECTOR_LENGTH));
}

function selector(name: string): string {
  return calldata(name).slice(0, SELECTOR_LENGTH);
}

describe('GET /v1/bets/:orderHash and get_order_status: the example', () => {
  it('answers the example request with the example answer, byte for byte', async () => {
    const answer = await (await betApp()).get(PATH);
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.body)).toBe(JSON.stringify(EXAMPLE.answer));
  });

  it("reads every contract at F by its hash, canonical, s_filledRisk among them, and checks the Cross's final block", async () => {
    const app = await betApp();
    await bet(app);
    const calls = app.node.ethCalls();
    for (const call of calls) expect(call.block).toEqual({ blockHash: F.hash, requireCanonical: true });
    expect(calls.length).toBe(6);
    expect(calls.some((c) => c.data === calldata('matching.s_filledRisk(O2)'))).toBe(true);
    const headers = app.node.calls().filter((c) => c.method === 'eth_getBlockByNumber').map((c) => c.params[0]);
    expect(headers).toEqual(['finalized', `0x${BigInt(CF.number).toString(16)}`, `0x${BigInt(F.number).toString(16)}`]);
  });

  it("says the bet in words through /mcp, the order book's words quoted and kept apart from the chain's", async () => {
    const said = await (await betApp()).tool('get_order_status', { order_hash: EXAMPLE_BET.hash, account: BETTOR });
    expect(said.isError).toBe(false);
    expect(said.text).toContain(`The order book's record, in its own words: "confirmed".`);
    expect(said.text).toContain('On the chain, at final block 98454040');
    expect(said.text).toContain(': 0.009906 USDC of the order filled, part filled. The order had expired by then.');
    expect(said.text).toContain(`Account ${BETTOR} on the market, all its bets together: home or over 0 USDC at risk to win 0 USDC; away or under 0.009906 USDC at risk to win 0.0078 USDC.`);
    expect(said.text).toContain('What can be claimed is not yet established here.');
  });
});

describe('a filled amount is never read at an unnamed or non-final block', () => {
  it("withholds the chain when the node has another block at the Cross's final height, and shows it when it has the same", async () => {
    const other: Block = { ...CF, hash: OTHER_HASH };
    const answer = await bet(await betApp({ byNumber: { [CF.number]: other } }));
    expect(answer.chain).toEqual({ shown: false, why: 'final-disagrees' });
    expect(answer.afterGame).toEqual({ shown: false, why: 'final-disagrees' });
    expect(answer.courier.shown).toBe(true);
    expect((await bet(await betApp())).chain.shown).toBe(true);
  });

  it("withholds the chain when F is below the Cross's final block", async () => {
    const low: Block = { ...F, number: String(Number(CF.number) - 1) };
    const answer = await bet(await betApp({ finalized: low, byNumber: { [low.number]: low } }));
    expect(answer.chain).toEqual({ shown: false, why: 'final-disagrees' });
  });

  it("withholds the chain when F's height has another block by the end of the read, or cannot be read", async () => {
    const changed = await bet(await betApp({ byNumber: { [F.number]: { ...F, hash: OTHER_HASH } } }));
    expect(changed.chain).toEqual({ shown: false, why: 'final-disagrees' });
    const unreadable = await bet(await betApp({ byNumber: { [F.number]: 'fail' } }));
    expect(unreadable.chain).toEqual({ shown: false, why: 'node-failed' });
    expect(unreadable.legs.shown).toBe(true);
  });
});

describe('a filled amount that cannot be read is never zero', () => {
  it('shows the chain not shown when s_filledRisk fails, and the filled total when it answers 0', async () => {
    const reads = exampleBetReads();
    delete reads['matching.s_filledRisk(O2)'];
    const failed = await bet(await betApp({ reads }));
    expect(failed.chain).toEqual({ shown: false, why: 'node-failed' });
    const none = await bet(await betApp({ reads: exampleBetReads({ 'matching.s_filledRisk(O2)': 'filled.0' }) }));
    expect(none.chain).toMatchObject({ shown: true, value: { filled: '0', fillState: { shown: true, value: 'none' } } });
  });

  it('refuses a filled total above the signed risk as malformed, and shows the signed risk filled in full', async () => {
    const over = await bet(await betApp({ reads: exampleBetReads({ 'matching.s_filledRisk(O2)': 'filled.10001' }) }));
    expect(over.chain).toEqual({ shown: false, why: 'node-answer-malformed' });
    const full = await bet(await betApp({ reads: exampleBetReads({ 'matching.s_filledRisk(O2)': 'filled.10000' }) }));
    expect(full.chain).toMatchObject({ shown: true, value: { filled: '10000', fillState: { shown: true, value: 'full' } } });
  });
});

describe('the status read after the game', () => {
  it('shows the scores of a scored game whose market is still open', async () => {
    const answer = await bet(
      await betApp({ reads: exampleBetReads({ 'games.getGameStatus(470)': 'status.scored', 'games.getGameScores(470)': 'scores.112-108' }) }),
    );
    expect(answer.afterGame).toMatchObject({
      shown: true,
      value: { status: 'scored', scores: { shown: true, value: { home: 112, away: 108 } }, market: { shown: true, value: { status: 'open', outcome: 'none' } } },
    });
  });

  it('reads no scores for a voided or released game', async () => {
    for (const status of ['voided', 'released']) {
      const app = await betApp({ reads: exampleBetReads({ 'games.getGameStatus(470)': `status.${status}` }) });
      const answer = await bet(app);
      expect(answer.afterGame).toMatchObject({ shown: true, value: { status, scores: { shown: false, why: 'not-scored' } } });
      expect(selectorsCalled(app)).not.toContain(selector('games.getGameScores(470)'));
    }
  });

  it('shows a market closed with its outcome', async () => {
    const answer = await bet(await betApp({ reads: exampleBetReads({ 'markets.getMarket(1)': 'market.1.closed-away' }) }));
    expect(answer.afterGame).toMatchObject({ shown: true, value: { market: { shown: true, value: { marketId: '1', status: 'closed', outcome: 'away' } } } });
  });

  it('reads no market and no position, with no invented market id, when no market is drawn', async () => {
    const app = await betApp({ reads: exampleBetReads({ 'markets.getMarketId(470,moneyline,0)': 'marketId.0' }) });
    const answer = await bet(app);
    expect(answer.afterGame).toMatchObject({
      shown: true,
      value: { market: { shown: false, why: 'not-drawn' }, positions: { shown: false, why: 'not-drawn' } },
    });
    expect(selectorsCalled(app)).not.toContain(selector('markets.getMarket(1)'));
    expect(selectorsCalled(app)).not.toContain(selector('positions.getPosition(1,bettor,0)'));
  });

  it('reads no position without an account', async () => {
    const app = await betApp();
    const answer = await bet(app, `/v1/bets/${EXAMPLE_BET.hash}`);
    expect(answer.afterGame).toMatchObject({ shown: true, value: { positions: { shown: false, why: 'no-account' } } });
    expect(selectorsCalled(app)).not.toContain(selector('positions.getPosition(1,bettor,0)'));
  });

  it('shows a record stopped ahead as the order book says it, with no terms to judge the fill by', async () => {
    const app = await betApp({ record: { body: { orderHash: EXAMPLE_BET.hash, state: 'stopped ahead', stoppedAt: '2026-12-04T12:15:00.000Z' } } });
    const answer = await bet(app);
    expect(answer.courier).toEqual({
      shown: true,
      value: { kind: 'stopped-ahead', stoppedAt: '2026-12-04T12:15:00.000Z', says: { state: 'stopped ahead' } },
    });
    expect(answer.chain).toMatchObject({ shown: true, value: { filled: '9906', fillState: { shown: false, why: 'no-order-terms' } } });
    expect(answer.afterGame).toEqual({ shown: false, why: 'no-order-terms' });
    expect(answer.legs).toEqual({ shown: false, why: 'no-cross' });
    expect(app.node.ethCalls()).toHaveLength(1);
  });

  it("shows the courier's unknown order as unknown, and still reads the chain's total", async () => {
    const answer = await bet(await betApp({ record: { status: 404, body: refusalBody('UNKNOWN_ORDER', 'none') } }));
    expect(answer.courier).toEqual({ shown: false, why: 'unknown-order' });
    expect(answer.chain).toMatchObject({ shown: true, value: { filled: '9906' } });
    expect(answer.legs).toEqual({ shown: false, why: 'no-record' });
  });

  it("refuses a record whose ten fields do not hash to the bet's hash", async () => {
    const forged = { body: orderRecordBody(EXAMPLE_BET.hash, 'take', 'confirmed', { ...EXAMPLE_BET.order, nonce: '99' }, 8, { cross: exampleCross() }) };
    const answer = await bet(await betApp({ record: forged }));
    expect(answer.courier).toEqual({ shown: false, why: 'record-invalid' });
    expect(answer.afterGame).toEqual({ shown: false, why: 'no-order-terms' });
  });
});

describe('the arguments', () => {
  it('refuses a hash that is not one, and an order_hash query, with 400 and no read', async () => {
    const app = await betApp();
    expect(await app.get('/v1/bets/0x1234')).toEqual({ status: 400, body: { error: 'order_hash must be 0x followed by 64 hex characters', code: 'INVALID_PARAM' } });
    expect((await app.get(`/v1/bets/${EXAMPLE_BET.hash}?order_hash=${EXAMPLE_BET.hash}`)).status).toBe(400);
    expect(app.node.requests).toEqual([]);
    expect(app.courier.requests).toEqual([]);
  });
});

describe("a bet's record that cannot be read is not shown, never unknown and never empty", () => {
  const failures: [string, CourierReply, CourierWhy][] = [
    ['a 503 for its database', { status: 503, body: refusalBody('DATABASE_UNREADABLE', 'The database cannot be read.') }, 'courier-database-unreadable'],
    ['a 429', { status: 429, body: refusalBody('BUSY', 'Too many requests.') }, 'courier-busy'],
    ['a body that is not JSON', { raw: '{"orderHash":' }, 'courier-malformed'],
    ['a body over the bound', { bytes: MAX_BODY_BYTES + 1 }, 'courier-too-large'],
  ];
  for (const [what, record, why] of failures) {
    it(`shows the record not shown for ${what}, and still reads the chain's total`, async () => {
      const answer = await bet(await betApp({ record }));
      expect(answer.courier).toEqual({ shown: false, why });
      expect(answer.chain).toMatchObject({ shown: true, value: { filled: '9906', fillState: { shown: false, why: 'no-order-terms' } } });
      expect(answer.legs).toEqual({ shown: false, why: 'no-record' });
      expect(answer.afterGame).toEqual({ shown: false, why: 'no-order-terms' });
    });
  }
});

describe('every chain read of a bet, failed two ways, is not shown', () => {
  const ways = (name: string): [Record<string, string | CallAnswer>, FinalWhy][] => {
    const failed = exampleBetReads();
    delete failed[name];
    return [
      [failed, 'node-failed'],
      [exampleBetReads({ [name]: { result: '0x' } }), 'node-answer-malformed'],
    ];
  };
  const notHeader: HeaderAnswer = { raw: { number: 'not a number', hash: F.hash, timestamp: '0x0' } };
  const headerWays: [HeaderAnswer, FinalWhy][] = [
    ['fail', 'node-failed'],
    [notHeader, 'node-answer-malformed'],
  ];

  it("shows the chain not shown when the filled total's read fails either way", async () => {
    for (const [reads, why] of ways('matching.s_filledRisk(O2)')) {
      const answer = await bet(await betApp({ reads }));
      expect(answer.chain).toEqual({ shown: false, why });
      expect(answer.afterGame.shown).toBe(true);
    }
  });

  it("shows the game after it not shown when the game's status read fails either way", async () => {
    for (const [reads, why] of ways('games.getGameStatus(470)')) {
      const answer = await bet(await betApp({ reads }));
      expect(answer.afterGame).toEqual({ shown: false, why });
      expect(answer.chain.shown).toBe(true);
    }
  });

  it("shows the market and the positions not shown when the market id's read fails either way", async () => {
    for (const [reads, why] of ways('markets.getMarketId(470,moneyline,0)')) {
      const answer = await bet(await betApp({ reads }));
      expect(answer.afterGame).toMatchObject({ shown: true, value: { market: { shown: false, why }, positions: { shown: false, why } } });
    }
  });

  it("shows the market not shown when the market's read fails either way", async () => {
    for (const [reads, why] of ways('markets.getMarket(1)')) {
      const answer = await bet(await betApp({ reads }));
      expect(answer.afterGame).toMatchObject({ shown: true, value: { market: { shown: false, why }, positions: { shown: true } } });
    }
  });

  for (const name of ['positions.getPosition(1,bettor,0)', 'positions.getPosition(1,bettor,1)']) {
    it(`shows the positions not shown when ${name} fails either way`, async () => {
      for (const [reads, why] of ways(name)) {
        const answer = await bet(await betApp({ reads }));
        expect(answer.afterGame).toMatchObject({ shown: true, value: { market: { shown: true }, positions: { shown: false, why } } });
      }
    });
  }

  it("shows a scored game's scores not shown when their read fails either way", async () => {
    for (const [base, why] of ways('games.getGameScores(470)')) {
      const reads = { ...base, 'games.getGameStatus(470)': 'status.scored' };
      const answer = await bet(await betApp({ reads }));
      expect(answer.afterGame).toMatchObject({ shown: true, value: { status: 'scored', scores: { shown: false, why } } });
    }
  });

  it('withholds the chain when the final header fails either way', async () => {
    for (const [finalized, why] of headerWays) {
      const answer = await bet(await betApp({ finalized }));
      expect(answer.chain).toEqual({ shown: false, why });
      expect(answer.afterGame).toEqual({ shown: false, why });
    }
  });

  it("withholds the chain when the Cross's final block fails either way", async () => {
    for (const [header, why] of headerWays) {
      const answer = await bet(await betApp({ byNumber: { [CF.number]: header } }));
      expect(answer.chain).toEqual({ shown: false, why });
      expect(answer.afterGame).toEqual({ shown: false, why });
    }
  });

  it("withholds the chain when the final block's height fails either way at the end of the read", async () => {
    for (const [header, why] of headerWays) {
      const answer = await bet(await betApp({ byNumber: { [F.number]: header } }));
      expect(answer.chain).toEqual({ shown: false, why });
      expect(answer.afterGame).toEqual({ shown: false, why });
    }
  });
});
