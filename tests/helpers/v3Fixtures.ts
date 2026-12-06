import { readFileSync } from 'node:fs';
import { BETTING_SET } from '../../src/lib/bettingSet.js';
import type { BetAnswer, Block, OrderFields } from '../../src/v3/wire.js';
import {
  listedBody,
  marketListBody,
  marketPageBody,
  orderRecordBody,
  quoteBody,
  refusalBody,
  sidePageBody,
  type CourierReply,
  type CourierRequest,
  type CourierResponder,
  type QuoteFixture,
} from './fakeCourier.js';
import type { CallAnswer, NodeWorld } from './fakeNode.js';
import { CF, F, H, L, LF, P, PF, readsAt } from './v3World.js';

interface Vector {
  name: string;
  order: OrderFields;
  getOrderHash: string;
}

interface OfflineVector {
  name: string;
  order: OrderFields;
  hash: string;
}

const READ: Vector[] = JSON.parse(readFileSync(new URL('../fixtures/v3/orders.json', import.meta.url), 'utf8')).orders;
const OFFLINE: OfflineVector[] = JSON.parse(readFileSync(new URL('../fixtures/v3/orders-offline.json', import.meta.url), 'utf8')).orders;
/** Every order of the fixtures with its hash: the matching contract's own for orders.json, the offline-derived one beside it. */
const VECTORS: { name: string; order: OrderFields; hash: string }[] = [
  ...READ.map((v) => ({ name: v.name, order: v.order, hash: v.getOrderHash })),
  ...OFFLINE,
];

/** An order of the fixtures by its name: its ten fields and its hash. */
export function vector(name: string): { order: OrderFields; hash: string } {
  const found = VECTORS.find((v) => v.name === name);
  if (found === undefined) throw new Error(`no order named ${name} in orders.json or orders-offline.json`);
  return { order: { ...found.order }, hash: found.hash };
}

const ODDS_SCALE = 100n;
const CENTS = 100n;

/** The book's decimal price for the bettor on a maker tick, rounded down: the courier's `bettorPrice`. */
export function bettorDecimal(oddsTick: number): string {
  const p = BigInt(oddsTick) - ODDS_SCALE;
  const cents = (CENTS * BigInt(oddsTick)) / p;
  return `${String(cents / CENTS)}.${String(cents % CENTS).padStart(2, '0')}`;
}

/** A quote on the book for an order of the fixture: all of its stake remaining and payable unless `over` says otherwise. */
export function quoteOf(name: string, over: Partial<QuoteFixture> = {}): QuoteFixture {
  const { order, hash } = vector(name);
  return {
    orderHash: hash,
    account: order.account,
    positionType: order.positionType,
    oddsTick: order.oddsTick,
    bettorPrice: bettorDecimal(order.oddsTick),
    remaining: order.riskAmount,
    payable: order.riskAmount,
    minFill: order.minFill,
    expiry: order.expiry,
    recordNumber: 7,
    ...over,
  };
}

/** The node at `block`: its latest head, the block by its number, and the named calls answered at it. */
export function nodeAt(block: Block, answers: Parameters<typeof readsAt>[1], more: NodeWorld = {}): NodeWorld {
  return {
    latest: block,
    ...more,
    byNumber: { [block.number]: block, ...more.byNumber },
    calls: { ...readsAt(block, answers), ...more.calls },
  };
}

/** Game 470's reads at a block as a preview makes them, with any of them changed by `over`. */
export function game470(over: Record<string, string> = {}): Record<string, string> {
  return {
    'games.getGameStatus(470)': 'status.verified',
    'games.getGameStart(470)': 'start.1796428800',
    'games.getGameTerms(470)': 'terms.86400',
    'games.getGameIdentity(470)': 'identity.470',
    'matching.s_takingStakeCapLifted()': 'cap.not-lifted',
    ...over,
  };
}

/** Game 472's reads at a block as a preview makes them, with any of them changed by `over`. */
export function game472(over: Record<string, string> = {}): Record<string, string> {
  return {
    'games.getGameStatus(472)': 'status.verified',
    'games.getGameStart(472)': 'start.1796428800',
    'games.getGameTerms(472)': 'terms.86400',
    'games.getGameIdentity(472)': 'identity.472',
    'matching.s_takingStakeCapLifted()': 'cap.not-lifted',
    ...over,
  };
}

const BET_EXAMPLE: { answer: BetAnswer } = JSON.parse(readFileSync(new URL('../fixtures/v3/bet-470.json', import.meta.url), 'utf8'));

/** The example bet: the bettor's order on game 470 that took the Hawks maker at tick 227. */
export const EXAMPLE_BET = vector('bettor-470-moneyline-76ers-floor-178');

/** The Cross the example bet's record carries, in the courier's own words. */
export function exampleCross(): Record<string, unknown> {
  const courier = BET_EXAMPLE.answer.courier;
  if (!courier.shown || courier.value.kind !== 'order') throw new Error('the bet example has no record');
  const cross = courier.value.says.cross;
  if (typeof cross !== 'object' || cross === null) throw new Error('the bet example has no Cross');
  return { ...cross };
}

/** The courier's record of the example bet: its take, confirmed, with the example's Cross. */
export function exampleBetRecord(): CourierReply {
  return { body: orderRecordBody(EXAMPLE_BET.hash, 'take', 'confirmed', EXAMPLE_BET.order, 8, { cross: exampleCross() }) };
}

/** The example bet's reads at F as the bet route makes them, with any of them changed by `over`. */
export function exampleBetReads(over: Record<string, string | CallAnswer> = {}): Record<string, string | CallAnswer> {
  return {
    'matching.s_filledRisk(O2)': 'filled.9906',
    'games.getGameStatus(470)': 'status.verified',
    'markets.getMarketId(470,moneyline,0)': 'marketId.1',
    'markets.getMarket(1)': 'market.1.open',
    'positions.getPosition(1,bettor,0)': 'position.empty',
    'positions.getPosition(1,bettor,1)': 'position.away-9906',
    ...over,
  };
}

/** Game 470's book of the example: the Hawks maker at tick 227 on the moneyline's side A, and the example bet's record. */
export function exampleBook(): BookFixture {
  return {
    gameId: '470',
    sides: [{ market: { scorer: BETTING_SET.moneylineScorer, lineTicks: 0 }, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-227')] }],
    records: { [EXAMPLE_BET.hash]: exampleBetRecord() },
  };
}

/**
 * The chain and the order book every tool of the example reads: games 470 and 472 open at H with 470's book, and the
 * example bet at F.
 */
export function exampleWorld(): { node: NodeWorld; courier: CourierResponder } {
  return {
    node: {
      latest: H,
      finalized: F,
      byNumber: { [H.number]: H, [F.number]: F, [CF.number]: CF },
      calls: {
        ...readsAt(H, { ...game470(), 'games.getOpenGames(0,70)': 'open.three', 'games.getGameIdentity(472)': 'identity.472' }),
        ...readsAt(F, exampleBetReads()),
      },
    },
    courier: booksCourier(exampleBook()),
  };
}

/** One market's quotes on one side of the book. */
export interface BookSideFixture {
  market: { scorer: string; lineTicks: number };
  side: 'A' | 'B';
  quotes: QuoteFixture[];
}

export interface BookFixture {
  gameId: string;
  sides: BookSideFixture[];
  /** Records served by hash in place of the resting record each quote's order has. */
  records?: Record<string, CourierReply>;
  /** The block each market page is served at, P unless given. */
  page?: Block;
  /** Answers a request itself when it returns a reply. */
  override?: (req: CourierRequest, index: number) => CourierReply | undefined;
}

const UNKNOWN_ORDER = { status: 404, body: refusalBody('UNKNOWN_ORDER', 'The courier holds no order of this hash.') };

/** A courier serving several games' books, each by its game; a game with no book has an empty one. */
export function booksCourier(...books: BookFixture[]): CourierResponder {
  const served = new Map(books.map((book) => [book.gameId, bookCourier(book)]));
  return (req, index) => {
    if (req.path.startsWith('/v1/orders/')) {
      for (const respond of served.values()) {
        const reply = respond(req, index);
        if (reply.status !== UNKNOWN_ORDER.status) return reply;
      }
      return UNKNOWN_ORDER;
    }
    const gameId = req.query.get('gameId') ?? '';
    return (served.get(gameId) ?? bookCourier({ gameId, sides: [] }))(req, index);
  };
}

/**
 * A courier serving one game's book: its market list, each market's page with the sides asked for, and each quote's order
 * as a resting record of the fixture's order of that hash.
 */
export function bookCourier(book: BookFixture): CourierResponder {
  const markets = new Map<string, { scorer: string; lineTicks: number }>();
  for (const side of book.sides) markets.set(`${side.market.scorer}:${String(side.market.lineTicks)}`, side.market);
  const quotesOn = (key: string, side: 'A' | 'B'): QuoteFixture[] =>
    book.sides.filter((s) => `${s.market.scorer}:${String(s.market.lineTicks)}` === key && s.side === side).flatMap((s) => s.quotes);
  const records = new Map<string, CourierReply>();
  for (const side of book.sides) {
    for (const quote of side.quotes) {
      const named = VECTORS.find((v) => v.hash === quote.orderHash);
      if (named !== undefined) {
        records.set(quote.orderHash, { body: orderRecordBody(quote.orderHash, 'rest', 'resting', named.order, quote.recordNumber) });
      }
    }
  }
  for (const [hash, reply] of Object.entries(book.records ?? {})) records.set(hash, reply);

  return (req, index) => {
    const forced = book.override?.(req, index);
    if (forced !== undefined) return forced;
    if (req.path.startsWith('/v1/orders/')) return records.get(req.path.slice('/v1/orders/'.length)) ?? UNKNOWN_ORDER;
    const scorer = req.query.get('scorer');
    if (scorer === null) {
      const listed = [...markets.entries()].map(([key, m]) => listedBody(m.scorer, m.lineTicks, quotesOn(key, 'A').length, quotesOn(key, 'B').length));
      return { body: marketListBody(book.gameId, L, LF, listed) };
    }
    const key = `${scorer}:${req.query.get('lineTicks') ?? ''}`;
    const market = markets.get(key) ?? { scorer, lineTicks: Number(req.query.get('lineTicks')) };
    const asked = req.query.get('side');
    const sides: Partial<Record<'A' | 'B', Record<string, unknown>>> = {};
    for (const side of ['A', 'B'] as const) {
      if (asked === null || asked === side) sides[side] = sidePageBody(side, quotesOn(key, side).map(quoteBody), 'book');
    }
    return { body: marketPageBody(book.gameId, market, book.page ?? P, PF, sides) };
  };
}
