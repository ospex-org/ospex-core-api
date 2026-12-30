import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CourierTransport } from '../../src/v3/courier.js';
import type { Block, OrderFields } from '../../src/v3/wire.js';

/** The courier's address in the tests' configuration. No request ever goes to it: the transport sends it to the fake. */
export const COURIER_PLACEHOLDER = 'https://courier.invalid';

/** One request as the fake courier received it. */
export interface CourierRequest {
  path: string;
  query: URLSearchParams;
  /** Whether the client went away before the answer was sent. */
  aborted: boolean;
}

/** What the fake answers one request with. A raw body is sent as it is; `bytes` sends that many bytes of padding. */
export interface CourierReply {
  status?: number;
  body?: unknown;
  raw?: string;
  bytes?: number;
  declareLength?: boolean;
  headers?: Record<string, string>;
  hang?: boolean;
  delayMs?: number;
  /** What the answer waits for. */
  after?: Promise<void>;
}

export type CourierResponder = (req: CourierRequest, index: number) => CourierReply;

export interface FakeCourier {
  url: string;
  requests: CourierRequest[];
  /** The most requests the fake held at once. */
  mostInFlight: () => number;
  /** The transport the client is given: the placeholder's requests, sent to this fake. */
  transport: CourierTransport;
  close: () => Promise<void>;
}

const PAD = 'x';
const SCAN_BOUND = 2000;
const QUOTES_PER_SIDE_PAGE = 50;
const MARKETS_PER_PAGE = 100;
const ODDS_SCALE = 100;

/** A courier on 127.0.0.1 at a free port, answering each request as `respond` says and recording it. */
export async function startFakeCourier(respond: CourierResponder): Promise<FakeCourier> {
  const requests: CourierRequest[] = [];
  let inFlight = 0;
  let most = 0;

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const raw = req.url ?? '/';
    const at = raw.indexOf('?');
    const captured: CourierRequest = {
      path: at === -1 ? raw : raw.slice(0, at),
      query: new URLSearchParams(at === -1 ? '' : raw.slice(at + 1)),
      aborted: false,
    };
    const index = requests.length;
    requests.push(captured);
    inFlight += 1;
    most = Math.max(most, inFlight);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      inFlight -= 1;
    };
    res.on('close', () => {
      if (!res.writableFinished) captured.aborted = true;
      finish();
    });

    const reply = respond(captured, index);
    if (reply.hang === true) return;
    const send = (): void => {
      const status = reply.status ?? 200;
      const body =
        reply.bytes !== undefined ? PAD.repeat(reply.bytes) : reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body ?? {});
      const headers: Record<string, string> = { 'content-type': 'application/json', ...reply.headers };
      if (reply.declareLength !== false) headers['content-length'] = String(Buffer.byteLength(body));
      res.writeHead(status, headers);
      res.end(body);
    };
    if (reply.after !== undefined) void reply.after.then(send);
    else if (reply.delayMs === undefined) send();
    else setTimeout(send, reply.delayMs).unref();
  };

  const server: Server = createServer(handler);
  server.on('connection', (socket) => socket.unref());
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${String(port)}`;

  return {
    url,
    requests,
    mostInFlight: () => most,
    transport: (target, init) => {
      if (!target.startsWith(`${COURIER_PLACEHOLDER}/`)) throw new Error(`the test transport was asked for another address: ${target}`);
      return fetch(`${url}${target.slice(COURIER_PLACEHOLDER.length)}`, init);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A made-up market key: the courier serves one per market, and nothing here reads it. */
export const MARKET_KEY = `0x${'6b'.repeat(32)}`;

/** One quote in the book's shape. `perLot` and `bettorPrice` are given as the courier would serve them for the tick. */
export interface QuoteFixture {
  orderHash: string;
  account: string;
  positionType: 0 | 1;
  oddsTick: number;
  bettorPrice: string;
  remaining: string;
  payable: string;
  minFill: string;
  expiry: string;
  recordNumber: number;
  perLot?: { bettor: number; maker: number };
}

/** A quote as the courier's book serves it. */
export function quoteBody(q: QuoteFixture): Record<string, unknown> {
  return {
    orderHash: q.orderHash,
    account: q.account,
    positionType: q.positionType,
    oddsTick: q.oddsTick,
    perLot: q.perLot ?? { bettor: q.oddsTick - ODDS_SCALE, maker: ODDS_SCALE },
    bettorPrice: q.bettorPrice,
    remaining: q.remaining,
    payable: q.payable,
    minFill: q.minFill,
    expiry: q.expiry,
    recordNumber: q.recordNumber,
  };
}

/** One side's page in the book's shape. */
export function sidePageBody(
  side: 'A' | 'B',
  quotes: Record<string, unknown>[],
  endedBy: 'book' | 'bound' | null,
  next: { oddsTick: number; recordNumber: number } | null = null,
): Record<string, unknown> {
  return {
    side,
    quotes,
    scanned: quotes.length,
    marked: 0,
    live: quotes.length,
    endedOnChain: 0,
    markedCancelled: 0,
    markedFilled: 0,
    endedBy,
    next,
    limit: QUOTES_PER_SIDE_PAGE,
  };
}

/** A market's page in the book's shape: its game, its market, its two blocks and the sides it was asked for. */
export function marketPageBody(
  gameId: string,
  market: { scorer: string; lineTicks: number },
  page: Block,
  final: Block,
  sides: Partial<Record<'A' | 'B', Record<string, unknown>>>,
): Record<string, unknown> {
  return {
    gameId,
    market: { scorer: market.scorer, lineTicks: market.lineTicks, marketKey: MARKET_KEY },
    block: page,
    final,
    sides,
    accounts: {},
    bound: SCAN_BOUND,
  };
}

/** A market on a game's list, with each side's live count. */
export function listedBody(
  scorer: string,
  lineTicks: number,
  liveA: number,
  liveB: number,
  boundReached: { A?: boolean; B?: boolean } = {},
): Record<string, unknown> {
  return {
    scorer,
    lineTicks,
    marketKey: MARKET_KEY,
    live: {
      A: { live: liveA, boundReached: boundReached.A ?? false, marked: 0 },
      B: { live: liveB, boundReached: boundReached.B ?? false, marked: 0 },
    },
  };
}

/** A page of a game's market list in the book's shape. */
export function marketListBody(
  gameId: string,
  list: Block,
  final: Block,
  markets: Record<string, unknown>[],
  next: { scorer: string; lineTicks: number } | null = null,
): Record<string, unknown> {
  return { gameId, block: list, final, markets, bound: SCAN_BOUND, more: next !== null, next, limit: MARKETS_PER_PAGE };
}

/** An order's record as the courier serves it, with the bet's fields given in `extra`. */
export function orderRecordBody(
  orderHash: string,
  role: 'rest' | 'take',
  state: string,
  order: OrderFields,
  recordNumber: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    orderHash,
    role,
    state,
    recordNumber,
    receivedAt: '2026-12-04T12:15:00.000Z',
    receivedBlock: { number: '98454000', hash: `0x${'9a'.repeat(32)}` },
    chainTime: '1796386486',
    order,
    signature: `0x${'5e'.repeat(65)}`,
    marketKey: MARKET_KEY,
    ended: null,
    endedAt: null,
    endedBlock: null,
    ...extra,
  };
}

/** The courier's refusal body: its sentence and its code. */
export function refusalBody(code: string, error: string): Record<string, unknown> {
  return { error, code };
}
