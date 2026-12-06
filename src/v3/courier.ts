import { getAddress } from 'ethers';
import { ADDRESS_PATTERN, BYTES32_PATTERN, LOT, MAX_ODDS_TICK, MIN_ODDS_TICK, ODDS_SCALE } from '../lib/bettingSet.js';
import { isRecord } from '../lib/guards.js';
import { logger } from '../lib/logger.js';
import { bettorPrice as tickPrice } from '../mcp/takeMath.js';
import type { Deadline } from './deadline.js';
import type { Block, CourierWhy, Leg, OrderFields, PerLot } from './wire.js';

/** How the client reaches the courier: `fetch`, or in the tests a transport to a loopback fake. */
export type CourierTransport = (url: string, init: RequestInit) => Promise<Response>;

/** A courier read: its checked value, or why it is not shown. */
export type CourierRead<T> = { ok: true; value: T } | { ok: false; why: CourierWhy };

/** The book's two sides: `A` holds quotes of position type 0, home or over; `B` of position type 1. */
export type BookSide = 'A' | 'B';

/** A market on the game's list: its scorer and line, and each side's count of live quotes, a count that reached the scan's bound meaning "at least". */
export interface ListedMarket {
  scorer: string;
  lineTicks: number;
  live: Record<BookSide, { live: number; boundReached: boolean }>;
}

/** One page of a game's market list, at its block, with the final block beside it. */
export interface MarketList {
  block: Block;
  final: Block;
  markets: ListedMarket[];
  more: boolean;
  next: { scorer: string; lineTicks: number } | null;
}

/** A quote as the book serves it, its amounts as integers of USDC's smallest unit. */
export interface BookQuote {
  orderHash: string;
  account: string;
  positionType: 0 | 1;
  oddsTick: number;
  perLot: PerLot;
  bettorPrice: string;
  remaining: bigint;
  payable: bigint;
  minFill: bigint;
  expiry: bigint;
  recordNumber: number;
}

/** One side's page: its quotes, best for the bettor first; `book` when the side ended, `bound` when the scan did. */
export interface QuotePage {
  quotes: BookQuote[];
  endedBy: 'book' | 'bound' | null;
  next: { oddsTick: number; recordNumber: number } | null;
}

/** One market's page, at its block, with the final block beside it: only the sides asked for. */
export interface MarketPage {
  block: Block;
  final: Block;
  sides: Partial<Record<BookSide, QuotePage>>;
}

/** What one market page is asked for. A cursor goes with one side. */
export interface MarketPageAsk {
  gameId: bigint;
  scorer: string;
  lineTicks: number;
  side: BookSide | null;
  after: { oddsTick: number; recordNumber: number } | null;
  limit: number;
}

/** What a record's Cross says, read: the final block its outcome was proved at, when it has one, and its legs, when listed. */
export interface CrossFacts {
  final: Block | null;
  legs: Leg[] | null;
}

/** The courier's record of one order, as served: an order with its role, or a hash stopped ahead of any order. */
export type CourierOrder =
  | {
      kind: 'order';
      orderHash: string;
      role: 'rest' | 'take';
      state: string;
      recordNumber: number;
      order: OrderFields;
      ended: string | null;
      turn?: string;
      verdict?: unknown;
      cross?: unknown;
      crossFacts?: CrossFacts;
    }
  | { kind: 'stopped-ahead'; orderHash: string; state: string; stoppedAt: string };

/** The courier, for one operation: every read is a GET, and none starts once the operation's deadline has passed. */
export interface CourierClient {
  marketList(gameId: bigint, after: { scorer: string; lineTicks: number } | null): Promise<CourierRead<MarketList>>;
  marketPage(ask: MarketPageAsk): Promise<CourierRead<MarketPage>>;
  /** `unknown-order` is the courier's 404: it holds no order of this hash, which says nothing of a fill. */
  order(orderHash: string): Promise<CourierRead<CourierOrder> | { ok: false; why: 'unknown-order' }>;
}

/** At most this many courier requests of one operation are in flight at once. */
export const MAX_IN_FLIGHT = 4;
/** No courier request, its body included, is given longer than this, nor longer than the operation has left. */
export const REQUEST_TIMEOUT_MS = 5_000;
/** The most bytes of one courier answer read, counted after decompression. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** The courier's bound on one page of a market list. */
export const MARKET_LIST_PAGE = 100;

const SIDE_TYPE: Record<BookSide, 0 | 1> = { A: 0, B: 1 };
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const LOGGED_TEXT_MAX = 200;
const STATUS_OK = 200;
const STATUS_NOT_FOUND = 404;
const STATUS_BUSY = 429;
const STATUS_UNAVAILABLE = 503;

type Fetched = { ok: true; status: number; body: unknown; json: boolean } | { ok: false; why: CourierWhy };
type Checked<T> = { ok: true; value: T } | { ok: false; why: 'courier-malformed' | 'courier-mismatch'; field: string; served: unknown };

class Refused extends Error {
  constructor(
    readonly why: 'courier-malformed' | 'courier-mismatch',
    readonly field: string,
    readonly served: unknown,
  ) {
    super(`${why}: ${field}`);
  }
}

function field(body: Record<string, unknown>, name: string): unknown {
  return body[name];
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Refused('courier-malformed', name, value);
  return value;
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Refused('courier-malformed', name, value);
  return value;
}

function whole(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Refused('courier-malformed', name, value);
  return value;
}

function count(value: unknown, name: string): number {
  const n = whole(value, name);
  if (n < 0) throw new Refused('courier-malformed', name, value);
  return n;
}

function flag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Refused('courier-malformed', name, value);
  return value;
}

function amount(value: unknown, name: string): bigint {
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw new Refused('courier-malformed', name, value);
  return BigInt(value);
}

function address(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ADDRESS_PATTERN.test(value)) throw new Refused('courier-malformed', name, value);
  return getAddress(value.toLowerCase());
}

function hash(value: unknown, name: string): string {
  if (typeof value !== 'string' || !BYTES32_PATTERN.test(value)) throw new Refused('courier-malformed', name, value);
  return value.toLowerCase();
}

function block(value: unknown, name: string): Block {
  const b = record(value, name);
  return {
    number: amount(b['number'], `${name}.number`).toString(),
    hash: hash(b['hash'], `${name}.hash`),
    time: amount(b['time'], `${name}.time`).toString(),
  };
}

function same(asked: string | number | bigint, served: unknown, name: string): void {
  const matches =
    typeof asked === 'string'
      ? typeof served === 'string' && served.toLowerCase() === asked.toLowerCase()
      : typeof asked === 'bigint'
        ? typeof served === 'string' && DECIMAL.test(served) && BigInt(served) === asked
        : served === asked;
  if (!matches) throw new Refused('courier-mismatch', name, served);
}

function checked<T>(read: () => T): Checked<T> {
  try {
    return { ok: true, value: read() };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, why: err.why, field: err.field, served: err.served };
    throw err;
  }
}

function sideCount(value: unknown, name: string): { live: number; boundReached: boolean } {
  const c = record(value, name);
  return { live: count(c['live'], `${name}.live`), boundReached: flag(c['boundReached'], `${name}.boundReached`) };
}

function marketListOf(body: unknown, gameId: bigint): MarketList {
  const b = record(body, 'body');
  same(gameId, field(b, 'gameId'), 'gameId');
  const rawMarkets = field(b, 'markets');
  if (!Array.isArray(rawMarkets)) throw new Refused('courier-malformed', 'markets', rawMarkets);
  const markets = rawMarkets.map((raw: unknown, i): ListedMarket => {
    const m = record(raw, `markets[${String(i)}]`);
    const live = record(m['live'], `markets[${String(i)}].live`);
    return {
      scorer: address(m['scorer'], `markets[${String(i)}].scorer`),
      lineTicks: whole(m['lineTicks'], `markets[${String(i)}].lineTicks`),
      live: { A: sideCount(live['A'], `markets[${String(i)}].live.A`), B: sideCount(live['B'], `markets[${String(i)}].live.B`) },
    };
  });
  const more = flag(field(b, 'more'), 'more');
  const rawNext = field(b, 'next');
  let next: MarketList['next'] = null;
  if (rawNext !== null) {
    const n = record(rawNext, 'next');
    next = { scorer: address(n['scorer'], 'next.scorer'), lineTicks: whole(n['lineTicks'], 'next.lineTicks') };
  }
  if (more !== (next !== null)) throw new Refused('courier-malformed', 'next', rawNext);
  return { block: block(field(b, 'block'), 'block'), final: block(field(b, 'final'), 'final'), markets, more, next };
}

function quoteOf(raw: unknown, side: BookSide, name: string): BookQuote {
  const q = record(raw, name);
  const positionType = whole(q['positionType'], `${name}.positionType`);
  if (positionType !== SIDE_TYPE[side]) throw new Refused('courier-mismatch', `${name}.positionType`, positionType);
  const oddsTick = whole(q['oddsTick'], `${name}.oddsTick`);
  if (oddsTick < MIN_ODDS_TICK || oddsTick > MAX_ODDS_TICK) throw new Refused('courier-malformed', `${name}.oddsTick`, oddsTick);
  const perLot = record(q['perLot'], `${name}.perLot`);
  const bettor = whole(perLot['bettor'], `${name}.perLot.bettor`);
  const maker = whole(perLot['maker'], `${name}.perLot.maker`);
  if (bettor !== oddsTick - ODDS_SCALE || maker !== ODDS_SCALE) throw new Refused('courier-malformed', `${name}.perLot`, perLot);
  const bettorPrice = text(q['bettorPrice'], `${name}.bettorPrice`);
  if (bettorPrice !== tickPrice(oddsTick).decimal) throw new Refused('courier-malformed', `${name}.bettorPrice`, bettorPrice);
  const remaining = amount(q['remaining'], `${name}.remaining`);
  const payable = amount(q['payable'], `${name}.payable`);
  if (payable % LOT !== 0n || payable > remaining) throw new Refused('courier-malformed', `${name}.payable`, q['payable']);
  return {
    orderHash: hash(q['orderHash'], `${name}.orderHash`),
    account: address(q['account'], `${name}.account`),
    positionType: SIDE_TYPE[side],
    oddsTick,
    perLot: { bettor, maker },
    bettorPrice,
    remaining,
    payable,
    minFill: amount(q['minFill'], `${name}.minFill`),
    expiry: amount(q['expiry'], `${name}.expiry`),
    recordNumber: count(q['recordNumber'], `${name}.recordNumber`),
  };
}

function quotePageOf(raw: unknown, side: BookSide): QuotePage {
  const name = `sides.${side}`;
  const s = record(raw, name);
  same(side, s['side'], `${name}.side`);
  const rawQuotes = s['quotes'];
  if (!Array.isArray(rawQuotes)) throw new Refused('courier-malformed', `${name}.quotes`, rawQuotes);
  const quotes = rawQuotes.map((q: unknown, i) => quoteOf(q, side, `${name}.quotes[${String(i)}]`));
  const endedBy = s['endedBy'];
  if (endedBy !== 'book' && endedBy !== 'bound' && endedBy !== null) throw new Refused('courier-malformed', `${name}.endedBy`, endedBy);
  const rawNext = s['next'];
  let next: QuotePage['next'] = null;
  if (rawNext !== null) {
    const n = record(rawNext, `${name}.next`);
    next = { oddsTick: whole(n['oddsTick'], `${name}.next.oddsTick`), recordNumber: count(n['recordNumber'], `${name}.next.recordNumber`) };
  }
  if (endedBy === 'book' && next !== null) throw new Refused('courier-malformed', `${name}.next`, rawNext);
  return { quotes, endedBy, next };
}

function marketPageOf(body: unknown, ask: MarketPageAsk): MarketPage {
  const b = record(body, 'body');
  same(ask.gameId, field(b, 'gameId'), 'gameId');
  const market = record(field(b, 'market'), 'market');
  same(ask.scorer, market['scorer'], 'market.scorer');
  same(ask.lineTicks, market['lineTicks'], 'market.lineTicks');
  const rawSides = record(field(b, 'sides'), 'sides');
  const asked: BookSide[] = ask.side === null ? ['A', 'B'] : [ask.side];
  for (const served of Object.keys(rawSides)) {
    if (!asked.some((s) => s === served)) throw new Refused('courier-mismatch', 'sides', served);
  }
  const sides: Partial<Record<BookSide, QuotePage>> = {};
  for (const side of asked) {
    if (rawSides[side] === undefined) throw new Refused('courier-malformed', `sides.${side}`, undefined);
    sides[side] = quotePageOf(rawSides[side], side);
  }
  return { block: block(field(b, 'block'), 'block'), final: block(field(b, 'final'), 'final'), sides };
}

function orderFieldsOf(value: unknown): OrderFields {
  const o = record(value, 'order');
  const positionType = whole(o['positionType'], 'order.positionType');
  if (positionType !== 0 && positionType !== 1) throw new Refused('courier-malformed', 'order.positionType', positionType);
  return {
    account: address(o['account'], 'order.account'),
    gameId: amount(o['gameId'], 'order.gameId').toString(),
    scorer: address(o['scorer'], 'order.scorer'),
    lineTicks: whole(o['lineTicks'], 'order.lineTicks'),
    positionType,
    oddsTick: whole(o['oddsTick'], 'order.oddsTick'),
    riskAmount: amount(o['riskAmount'], 'order.riskAmount').toString(),
    nonce: amount(o['nonce'], 'order.nonce').toString(),
    expiry: amount(o['expiry'], 'order.expiry').toString(),
    minFill: amount(o['minFill'], 'order.minFill').toString(),
  };
}

function legOf(raw: unknown, name: string): Leg {
  const l = record(raw, name);
  const skipped = l['skipped'];
  return {
    position: count(l['position'], `${name}.position`),
    orderHash: hash(l['orderHash'], `${name}.orderHash`),
    account: address(l['account'], `${name}.account`),
    oddsTick: whole(l['oddsTick'], `${name}.oddsTick`),
    makerRisk: amount(l['makerRisk'], `${name}.makerRisk`).toString(),
    takerRisk: amount(l['takerRisk'], `${name}.takerRisk`).toString(),
    ...(skipped === undefined ? {} : { skipped: text(skipped, `${name}.skipped`) }),
  };
}

function crossFactsOf(raw: unknown): CrossFacts | null {
  if (raw === undefined || raw === null) return null;
  const c = record(raw, 'cross');
  const rawLegs = c['legs'];
  if (rawLegs !== undefined && !Array.isArray(rawLegs)) throw new Refused('courier-malformed', 'cross.legs', rawLegs);
  return {
    final: c['final'] === undefined ? null : block(c['final'], 'cross.final'),
    legs: rawLegs === undefined ? null : rawLegs.map((leg: unknown, i) => legOf(leg, `cross.legs[${String(i)}]`)),
  };
}

function orderOf(body: unknown, orderHash: string): CourierOrder {
  const b = record(body, 'body');
  same(orderHash, field(b, 'orderHash'), 'orderHash');
  const state = text(field(b, 'state'), 'state');
  if (state === 'stopped ahead') {
    return { kind: 'stopped-ahead', orderHash: orderHash.toLowerCase(), state, stoppedAt: text(field(b, 'stoppedAt'), 'stoppedAt') };
  }
  const role = field(b, 'role');
  if (role !== 'rest' && role !== 'take') throw new Refused('courier-malformed', 'role', role);
  const ended = field(b, 'ended');
  if (ended !== null && typeof ended !== 'string') throw new Refused('courier-malformed', 'ended', ended);
  const turn = field(b, 'turn');
  const verdict = field(b, 'verdict');
  const cross = field(b, 'cross');
  const crossFacts = crossFactsOf(cross);
  return {
    kind: 'order',
    orderHash: orderHash.toLowerCase(),
    role,
    state,
    recordNumber: count(field(b, 'recordNumber'), 'recordNumber'),
    order: orderFieldsOf(field(b, 'order')),
    ended,
    ...(turn === undefined ? {} : { turn: text(turn, 'turn') }),
    ...(verdict === undefined ? {} : { verdict }),
    ...(cross === undefined ? {} : { cross }),
    ...(crossFacts === null ? {} : { crossFacts }),
  };
}

function shortened(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return raw.length > LOGGED_TEXT_MAX ? `${raw.slice(0, LOGGED_TEXT_MAX)}…` : raw;
}

async function bodyText(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    await res.body?.cancel();
    return null;
  }
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function failureOf(status: number, body: unknown): CourierWhy {
  const code = isRecord(body) ? body['code'] : undefined;
  if (status === STATUS_BUSY) return 'courier-busy';
  if (status === STATUS_UNAVAILABLE && code === 'CHAIN_UNREACHABLE') return 'courier-chain-unreachable';
  if (status === STATUS_UNAVAILABLE && code === 'DATABASE_UNREADABLE') return 'courier-database-unreadable';
  return 'courier-error';
}

/** The courier client for one operation, at `base`: the setting's https address, or the tests' placeholder. */
export function courierClient(base: string, transport: CourierTransport, deadline: Deadline): CourierClient {
  const root = base.replace(/\/+$/, '');
  const waiting: (() => void)[] = [];
  let inFlight = 0;
  deadline.signal.addEventListener('abort', () => waiting.splice(0).forEach((wake) => wake()), { once: true });

  const inTurn = async <T>(task: () => Promise<T>, late: T): Promise<T> => {
    while (inFlight >= MAX_IN_FLIGHT && !deadline.passed()) await new Promise<void>((wake) => waiting.push(wake));
    if (deadline.passed()) return late;
    inFlight += 1;
    try {
      return await task();
    } finally {
      inFlight -= 1;
      waiting.shift()?.();
    }
  };

  const get = (path: string): Promise<Fetched> =>
    inTurn<Fetched>(async () => {
      const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, deadline.remainingMs()))]);
      try {
        const res = await transport(`${root}${path}`, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { accept: 'application/json' },
        });
        const raw = await bodyText(res);
        if (raw === null) return { ok: false, why: 'courier-too-large' };
        try {
          return { ok: true, status: res.status, body: JSON.parse(raw), json: true };
        } catch {
          return { ok: true, status: res.status, body: raw, json: false };
        }
      } catch {
        return { ok: false, why: signal.aborted ? 'not-read-in-time' : 'courier-unreachable' };
      }
    }, { ok: false, why: 'not-read-in-time' });

  const answer = <T>(route: string, fetched: Fetched, read: (body: unknown) => T): CourierRead<T> => {
    if (!fetched.ok) return fetched;
    if (fetched.status !== STATUS_OK) return { ok: false, why: failureOf(fetched.status, fetched.body) };
    if (!fetched.json) return { ok: false, why: 'courier-malformed' };
    const result = checked(() => read(fetched.body));
    if (result.ok) return result;
    logger.warn({ route, why: result.why, field: result.field, served: shortened(result.served) }, 'courier: body refused');
    return { ok: false, why: result.why };
  };

  return {
    async marketList(gameId, after) {
      const query = new URLSearchParams({ gameId: gameId.toString(), limit: String(MARKET_LIST_PAGE) });
      if (after !== null) query.set('after', `${after.scorer}:${String(after.lineTicks)}`);
      return answer('market list', await get(`/v1/book?${query.toString()}`), (body) => marketListOf(body, gameId));
    },

    async marketPage(ask) {
      const query = new URLSearchParams({ gameId: ask.gameId.toString(), scorer: ask.scorer, lineTicks: String(ask.lineTicks) });
      if (ask.side !== null) query.set('side', ask.side);
      if (ask.after !== null) query.set('after', `${String(ask.after.oddsTick)}:${String(ask.after.recordNumber)}`);
      query.set('limit', String(ask.limit));
      return answer('market page', await get(`/v1/book?${query.toString()}`), (body) => marketPageOf(body, ask));
    },

    async order(orderHash) {
      const fetched = await get(`/v1/orders/${orderHash}`);
      if (fetched.ok && fetched.status === STATUS_NOT_FOUND && isRecord(fetched.body) && fetched.body['code'] === 'UNKNOWN_ORDER') {
        return { ok: false, why: 'unknown-order' };
      }
      return answer('order record', fetched, (body) => orderOf(body, orderHash));
    },
  };
}
