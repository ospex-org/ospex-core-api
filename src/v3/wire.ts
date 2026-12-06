import { getAddress } from 'ethers';
import { z } from 'zod';
import { ADDRESS_PATTERN, BYTES32_PATTERN, fitsUint256 } from '../lib/bettingSet.js';
import { isSport, SPORTS, type Sport } from '../lib/sports.js';
import type { MoneylineOdds, SpreadOdds, TotalOdds } from '../v1/utils/odds.js';
import { parseUsdc } from '../mcp/takeMath.js';
import { parseLine } from '../mcp/words.js';

/** A decimal string of USDC's smallest unit: "10000" is 0.01 USDC. */
export type Amount = string;

/** A block: its number and its time in seconds as decimal strings, and its hash. */
export interface Block {
  number: string;
  hash: string;
  time: string;
}

/** A read that can fail: its value, or the reason it is not shown. A failed read is never a zero, an empty list or a null. */
export type Shown<T, Why extends string> = { shown: true; value: T } | { shown: false; why: Why };

/** Why a read of the chain is not shown. */
export type ChainWhy = 'node-failed' | 'node-answer-malformed' | 'not-polygon' | 'not-read-in-time';

/** Why a read of the courier is not shown. `courier-mismatch` is a body that answers for another game, market, side or order. */
export type CourierWhy =
  | 'courier-busy'
  | 'courier-chain-unreachable'
  | 'courier-database-unreadable'
  | 'courier-error'
  | 'courier-unreachable'
  | 'courier-too-large'
  | 'courier-malformed'
  | 'courier-mismatch'
  | 'not-read-in-time';

/** Why a game's reference odds are not shown. */
export type ReferenceWhy = 'no-seat-3-key' | 'no-row' | 'names-differ' | 'read-failed';

export type MarketName = 'moneyline' | 'spread' | 'total';

/** A side by its name. Position type 0 is home or over; 1 is away or under. */
export type SideName = 'home' | 'away' | 'over' | 'under';

export type GameStatusName = 'unverified' | 'verified' | 'disputed' | 'scored' | 'voided' | 'released';

/** A price for the bettor, rounded toward the bettor's worse price: American, such as "-127" or "+151", and decimal, such as "1.78". */
export interface Price {
  american: string;
  decimal: string;
}

/** The ten fields of a signed order, as the matching contract hashes them. Amounts and ids are decimal strings. */
export interface OrderFields {
  account: string;
  gameId: string;
  scorer: string;
  lineTicks: number;
  positionType: 0 | 1;
  oddsTick: number;
  riskAmount: Amount;
  nonce: string;
  expiry: string;
  minFill: Amount;
}

/** A courier page's two anchors: the block it answered at, and the final block beside it. */
export interface Anchors {
  block: Block;
  final: Block;
}

export const DEFAULT_WINDOW_HOURS = 48;
export const MAX_WINDOW_HOURS = 168;
const SPORT_MAX_LENGTH = 16;
const CURSOR_MAX_LENGTH = 200;
const GAME_ID_DIGITS = 78;
const SIDE_MAX_LENGTH = 80;
const STAKE_TEXT_MAX_LENGTH = 32;
const LINE_BOUND = 100_000;
const HASH_TEXT_MAX_LENGTH = 80;
const ADDRESS_TEXT_MAX_LENGTH = 60;
const ADDRESS_WHY = 'must be an address: 0x followed by 40 hex characters';
const CURSOR_PATTERN = /^v3\.([0-9]{1,20})\.(0x[0-9a-f]{64})\.([0-9]{1,9})\.([a-z]{1,16}|-)\.([0-9]{1,3})$/;
const LINE_QUERY_PATTERN = /^-?[0-9]{1,6}(\.[0-9])?$/;
const WINDOW_QUERY_PATTERN = /^[0-9]{1,3}$/;

/** `list_markets`' arguments, and `GET /v1/markets`' query parameters by the same names. */
export const LIST_MARKETS_ARGS = z
  .object({
    sport: z
      .string()
      .max(SPORT_MAX_LENGTH)
      .optional()
      .describe('One league to list: mlb, nba, ncaab, ncaaf, nfl or nhl. Leave out for all of them.'),
    window_hours: z
      .number()
      .int()
      .min(1)
      .max(MAX_WINDOW_HOURS)
      .optional()
      .describe('How far ahead to look for starts, in hours, from 1 to 168. Defaults to 48.'),
    cursor: z
      .string()
      .max(CURSOR_MAX_LENGTH)
      .optional()
      .describe('The next value an earlier list_markets answer gave, to read its next page at the same block.'),
  })
  .strict();

/** `prepare_order`'s arguments, and `GET /v1/quote`'s query parameters by the same names. */
export const PREPARE_ORDER_ARGS = z
  .object({
    gameId: z.string().max(GAME_ID_DIGITS).describe('The game\'s number, as list_markets gives it, such as "470".'),
    market: z.enum(['moneyline', 'spread', 'total']).describe('The market: moneyline, spread or total.'),
    side: z
      .string()
      .min(1)
      .max(SIDE_MAX_LENGTH)
      .describe(
        'The side to bet on. For a total: over or under. For a moneyline or a spread: home, away, or a team\'s name.',
      ),
    line: z
      .number()
      .min(-LINE_BOUND)
      .max(LINE_BOUND)
      .optional()
      .describe(
        'For a spread, the handicap of the side bet on, such as 1.5 or -3.5. For a total, its number of points, ' +
          'such as 227.5. Left out for a moneyline.',
      ),
    stake: z
      .union([z.string().max(STAKE_TEXT_MAX_LENGTH), z.number()])
      .describe('How much USDC to stake, such as 0.01. At most six decimal places, in whole steps of 0.0001.'),
    account: z
      .string()
      .max(ADDRESS_TEXT_MAX_LENGTH)
      .optional()
      .describe('The account that will place the bet, so that its own quotes are not chosen.'),
  })
  .strict();

/** `get_order_status`'s arguments. `GET /v1/bets/:orderHash` takes the hash in its path and `account` as its query. */
export const GET_ORDER_STATUS_ARGS = z
  .object({
    order_hash: z
      .string()
      .max(HASH_TEXT_MAX_LENGTH)
      .describe('The order\'s hash: 0x followed by 64 hex characters.'),
    account: z
      .string()
      .max(ADDRESS_TEXT_MAX_LENGTH)
      .optional()
      .describe('An account, to read its positions on the bet\'s market once the game is over.'),
  })
  .strict();

/** An argument refused before anything is read: its name, and why. */
export interface ArgumentRefusal {
  argument: string;
  why: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; refusal: ArgumentRefusal };

/** Where a listing continues: the block it was read at, the open list's position, and its filters. */
export interface Continuation {
  blockNumber: string;
  blockHash: string;
  position: number;
  sport: Sport | null;
  windowHours: number;
}

export interface MarketsRequest {
  sport: Sport | null;
  windowHours: number;
  from: Continuation | null;
}

export interface QuoteRequest {
  gameId: bigint;
  market: MarketName;
  side: string;
  lineTicks: number | null;
  stake: bigint;
  account: string | null;
}

export interface BetRequest {
  orderHash: string;
  account: string | null;
}

function refused<T>(argument: string, why: string): Parsed<T> {
  return { ok: false, refusal: { argument, why } };
}

/** A listing's continuation as the `cursor` argument writes it. */
export function writeCursor(at: Continuation): string {
  return ['v3', at.blockNumber, at.blockHash.toLowerCase(), String(at.position), at.sport ?? '-', String(at.windowHours)].join('.');
}

function readCursor(text: string): Continuation | null {
  const match = CURSOR_PATTERN.exec(text);
  if (match === null) return null;
  const [, number = '', hash = '', position = '', sport = '', window = ''] = match;
  const windowHours = Number(window);
  if (windowHours < 1 || windowHours > MAX_WINDOW_HOURS) return null;
  if (sport !== '-' && !isSport(sport)) return null;
  return { blockNumber: number, blockHash: hash, position: Number(position), sport: sport === '-' ? null : sport, windowHours };
}

/** An address in any letter case, as its checksummed form, or null. */
export function readAddress(text: string): string | null {
  return ADDRESS_PATTERN.test(text) ? getAddress(text.toLowerCase()) : null;
}

function accountArgument(text: string | undefined): Parsed<string | null> {
  if (text === undefined) return { ok: true, value: null };
  const account = readAddress(text);
  return account === null ? refused('account', ADDRESS_WHY) : { ok: true, value: account };
}

/** `list_markets`' or `GET /v1/markets`' arguments, checked, with the cursor's filters bound to it. */
export function marketsRequest(args: z.infer<typeof LIST_MARKETS_ARGS>): Parsed<MarketsRequest> {
  let sport: Sport | null = null;
  if (args.sport !== undefined && args.sport.trim() !== '') {
    const asked = args.sport.trim().toLowerCase();
    if (!isSport(asked)) return refused('sport', `must be one of: ${[...SPORTS].sort().join(', ')}`);
    sport = asked;
  }
  if (args.cursor === undefined) {
    return { ok: true, value: { sport, windowHours: args.window_hours ?? DEFAULT_WINDOW_HOURS, from: null } };
  }
  const from = readCursor(args.cursor);
  if (from === null) return refused('cursor', 'is not a value list_markets gave');
  if (args.sport !== undefined && sport !== from.sport) return refused('sport', 'differs from the one the cursor was read with');
  if (args.window_hours !== undefined && args.window_hours !== from.windowHours) {
    return refused('window_hours', 'differs from the one the cursor was read with');
  }
  return { ok: true, value: { sport: from.sport, windowHours: from.windowHours, from } };
}

/** `prepare_order`'s or `GET /v1/quote`'s arguments, checked: the stake read exactly into units, the line into ticks. */
export function quoteRequest(args: z.infer<typeof PREPARE_ORDER_ARGS>): Parsed<QuoteRequest> {
  if (!fitsUint256(args.gameId)) {
    return refused('gameId', 'must be a game\'s number, in digits');
  }
  const stake = parseUsdc(args.stake);
  if (!stake.ok) return refused('stake', `is not an amount of USDC: ${stake.reason.replaceAll('_', ' ')}`);
  let lineTicks: number | null = null;
  if (args.line !== undefined) {
    const line = parseLine(args.line);
    if (!line.ok) return refused('line', 'must be a number with at most one decimal place');
    lineTicks = line.ticks;
  }
  const account = accountArgument(args.account);
  if (!account.ok) return account;
  return {
    ok: true,
    value: { gameId: BigInt(args.gameId), market: args.market, side: args.side, lineTicks, stake: stake.baseUnits, account: account.value },
  };
}

/** `get_order_status`'s or `GET /v1/bets/:orderHash`'s arguments, checked. */
export function betRequest(args: z.infer<typeof GET_ORDER_STATUS_ARGS>): Parsed<BetRequest> {
  if (!BYTES32_PATTERN.test(args.order_hash)) return refused('order_hash', 'must be 0x followed by 64 hex characters');
  const account = accountArgument(args.account);
  if (!account.ok) return account;
  return { ok: true, value: { orderHash: args.order_hash.toLowerCase(), account: account.value } };
}

type Query = Record<string, unknown>;

function zodRefusal<T>(error: z.ZodError): Parsed<T> {
  const issue = error.issues[0];
  if (issue === undefined) return refused('query', 'could not be read');
  if (issue.code === 'unrecognized_keys') return refused(issue.keys.join(', '), 'is not a parameter of this route');
  return refused(issue.path.map(String).join('.') || 'query', issue.message);
}

function numberFrom(query: Query, name: string, pattern: RegExp): Query | null {
  const value = query[name];
  if (value === undefined) return query;
  if (typeof value !== 'string' || !pattern.test(value)) return null;
  return { ...query, [name]: Number(value) };
}

/** `GET /v1/markets`' query, read through `list_markets`' schema. */
export function marketsQuery(query: Query): Parsed<MarketsRequest> {
  const numbered = numberFrom(query, 'window_hours', WINDOW_QUERY_PATTERN);
  if (numbered === null) return refused('window_hours', 'must be a whole number from 1 to 168');
  const args = LIST_MARKETS_ARGS.safeParse(numbered);
  return args.success ? marketsRequest(args.data) : zodRefusal(args.error);
}

/** `GET /v1/quote`'s query, read through `prepare_order`'s schema. The stake stays text, read exactly. */
export function quoteQuery(query: Query): Parsed<QuoteRequest> {
  const numbered = numberFrom(query, 'line', LINE_QUERY_PATTERN);
  if (numbered === null) return refused('line', 'must be a number with at most one decimal place');
  const args = PREPARE_ORDER_ARGS.safeParse(numbered);
  return args.success ? quoteRequest(args.data) : zodRefusal(args.error);
}

/** `GET /v1/bets/:orderHash`'s path and query, read through `get_order_status`' schema. */
export function betQuery(orderHash: string, query: Query): Parsed<BetRequest> {
  if ('order_hash' in query) return refused('order_hash', 'is not a parameter of this route; the hash is the path');
  const args = GET_ORDER_STATUS_ARGS.safeParse({ ...query, order_hash: orderHash });
  return args.success ? betRequest(args.data) : zodRefusal(args.error);
}

/** What one lot of a quote holds: the bettor's stake and the maker's risk, in USDC's smallest unit. */
export interface PerLot {
  bettor: number;
  maker: number;
}

/** A price level on one side, for the bettor: the quotes at one maker tick on the page read. */
export interface Level {
  makerOddsTick: number;
  perLot: PerLot;
  priceAmerican: string;
  priceDecimal: string;
  quotes: number;
  /**
   * The payable-derived upper bound on a fill against this level's largest single quote: whole lots of its payable, times
   * the bettor's per-lot stake. It is not the most a bet can ask to stake, nor a promise that the bound is attainable.
   */
  bettorCapacity: Amount;
  /**
   * The least whole-lot requested stake that passes the read's leg checks for that same quote. It does not establish that
   * the maker's wallet can pay the fill.
   */
  minStake: Amount;
}

/** Why a side's levels are not the whole of the book's quotes on it. */
export type SideIncomplete = 'more-quotes-not-read' | 'quotes-not-shown';

/** One side of a market, for the bettor on it. */
export interface MarketSide {
  /** The bettor's position type: the quotes it takes are on the other. */
  positionType: 0 | 1;
  /** The courier's count of live quotes on the side it takes, from the game's market list. A count that reached the bound means "at least". */
  quotes: { live: number; boundReached: boolean } & Anchors;
  /** At most three prices on the page, best for the bettor first. An empty list means no displayed takeable level, not necessarily an empty source book. */
  levels: Shown<Level[], CourierWhy>;
  /** Quotes on the page no stake can take: under one lot of the bettor's stake whatever is asked. */
  untakeable: number;
  complete: boolean;
  incomplete?: SideIncomplete;
}

export interface Market {
  market: MarketName;
  scorer: string;
  lineTicks: number;
  /** The quotes' page: the block it was read at and its final block. */
  page: Shown<Anchors, CourierWhy>;
  sides: Partial<Record<SideName, MarketSide>>;
}

export interface GameMarkets {
  /** Each page of the game's market list that was read, with its anchors. */
  list: Anchors[];
  markets: Market[];
  /** Markets on the list past the six read a game. */
  marketsNotRead: number;
  /** Whether the list itself ended within the pages read. */
  listComplete: boolean;
  /** Markets the courier lists under a contract that is not one of the betting set's scorers: named, never read. */
  otherScorers: { scorer: string; lineTicks: number }[];
}

export interface Identity {
  home: string;
  away: string;
  /** The seat-3 key, when exactly one hint has seat 3 and its id is not empty. */
  referenceKey?: string;
}

/** Reference odds from the games data, as `GET /v1/games/:gameId/odds` serves them. A spread's home handicap is `homeLine`. */
export interface Reference {
  moneyline: MoneylineOdds | null;
  spread: SpreadOdds | null;
  total: TotalOdds | null;
}

export interface Game {
  gameId: string;
  league: string;
  status: GameStatusName;
  start: string;
  /** Start plus the game's window: bets close here. A game is listed while this is above the block's time plus one. */
  closesAt: string;
  identity: Shown<Identity, ChainWhy>;
  reference: Shown<Reference, ReferenceWhy>;
  markets: Shown<GameMarkets, CourierWhy>;
}

/** Why a row of the open list is not listed. */
export type NotListedWhy = 'no-start' | 'closed' | 'other-sport' | 'outside-window' | 'not-open';

export interface MarketsListing {
  block: Block;
  sport: Sport | null;
  windowHours: number;
  /** The open list's position this call read from. */
  position: number;
  openTotal: string;
  rowsRead: number;
  notListed: Partial<Record<NotListedWhy, number>>;
  games: Game[];
  /** Games listed past the ten shown a call. */
  gamesNotShown: number;
  /** Rows of the open list this call did not read. */
  rowsNotRead: number;
  /** Why reading stopped short of the bound, when a page could not be read or the deadline came. */
  stopped?: ChainWhy;
  /** The cursor for the next page, at the same block, while anything is left. */
  next?: string;
}

/** What `GET /v1/markets` and `list_markets` answer. Not shown when the block, or the continuation's block, cannot be read. */
export type MarketsAnswer = Shown<MarketsListing, ChainWhy | 'continuation-block-gone'>;

/** The game a quote or a bet is on, as the chain names it. */
export interface GameHead {
  gameId: string;
  league: string;
  home: string;
  away: string;
  referenceKey?: string;
  status: GameStatusName;
  start: string;
  closesAt: string;
}

/** Why a better-priced quote was passed over. */
export type PassedOver = 'leg-under-one-lot' | 'leaves-a-lot' | 'over-payable' | 'under-maker-min-fill';

export interface Preview {
  stake: Amount;
  fill: Amount;
  win: Amount;
  left: Amount;
  priceNow: Price;
  /** The taking order's signed odds tick. */
  floorOddsTick: number;
  /** The worst price that floor admits; a better one may fill instead. */
  worstPrice: Price;
  /** This and `acceptedTo` bound a fill: not every amount between them can be filled at every tick. */
  acceptedFrom: Amount;
  acceptedTo: Amount;
  minFill: Amount;
}

export interface ChosenQuote {
  orderHash: string;
  /** The ten signed fields, from the courier's record of the order. */
  order: OrderFields;
  /** What the page showed beside them, at its anchors. Remaining is not the signed stake. */
  observed: { remaining: Amount; payable: Amount; recordNumber: number; bettorPrice: string; perLot: PerLot };
  page: Anchors;
}

/** Why `prepare_order` prepared nothing. Each carries the values that decided it. */
export type QuoteRefusal =
  | { code: 'NOT_A_GAME'; gameId: string }
  | { code: 'GAME_NOT_OPEN'; status: GameStatusName }
  | { code: 'NO_START' }
  | { code: 'GAME_CLOSED'; closesAt: string; chainTimePlusOne: string }
  | { code: 'LINE_NOT_TAKEN' }
  | { code: 'LINE_REQUIRED' }
  | { code: 'TOTAL_NEGATIVE'; line: string }
  | { code: 'SIDE_NOT_FOUND'; reason: 'not_a_side_of_this_market' | 'no_team_matches' | 'both_teams_match' }
  | { code: 'STAKE_NOT_IN_LOTS'; stake: Amount; lot: Amount }
  | { code: 'STAKE_ABOVE_CAP'; stake: Amount; cap: Amount }
  | { code: 'NO_QUOTE_FILLS'; suggestion?: { stake: Amount; fill: Amount }; better?: PassedOverQuote; pagesRead: number; complete: boolean }
  | { code: 'RECORD_REFUSED'; orderHash: string; why: RecordWhy }
  | { code: 'NOT_SHOWN'; what: 'game' | 'cap' | 'book' | 'record'; why: ChainWhy | CourierWhy };

/** Why the chosen quote's record was refused. */
export type RecordWhy = 'unknown-order' | 'not-resting' | 'ended' | 'hash-differs' | 'digest-differs' | 'field-differs' | 'amounts-invalid' | 'stopped-ahead';

export interface PassedOverQuote {
  makerOddsTick: number;
  price: Price;
  why: PassedOver;
}

export interface QuotePrepared {
  prepared: true;
  block: Block;
  game: GameHead;
  market: { market: MarketName; scorer: string; lineTicks: number };
  side: SideName;
  positionType: 0 | 1;
  /** The team the bet is on, for a moneyline or a spread. */
  team?: string;
  quote: ChosenQuote;
  preview: Preview;
  better?: PassedOverQuote;
  pagesRead: number;
  /** A quote that fills the stake was found and checked. It does not say that every page was read. */
  complete: boolean;
}

export interface QuoteRefused {
  prepared: false;
  block?: Block;
  game?: GameHead;
  refusal: QuoteRefusal;
}

/** What `GET /v1/quote` and `prepare_order` answer. */
export type QuoteAnswer = QuotePrepared | QuoteRefused;

/** The courier's words about an order, carried as it served them and labelled as its own. */
export interface CourierSays {
  state: string;
  turn?: string;
  verdict?: unknown;
  cross?: unknown;
}

export type CourierRecord =
  | {
      kind: 'order';
      role: 'rest' | 'take';
      order: OrderFields;
      recordNumber: number;
      ended: string | null;
      says: CourierSays;
    }
  | { kind: 'stopped-ahead'; stoppedAt: string; says: CourierSays };

/** One leg of the bet's Cross, in the courier's figures. */
export interface Leg {
  position: number;
  orderHash: string;
  account: string;
  oddsTick: number;
  makerRisk: Amount;
  takerRisk: Amount;
  skipped?: string;
}

export type FillState = 'none' | 'part' | 'full';

export interface ChainAtFinal {
  final: Block;
  /** The order's total filled, `s_filledRisk`, at the final block, across every Cross. */
  filled: Amount;
  fillState: Shown<FillState, 'no-order-terms'>;
  /** Whether the final block's time is at or past the order's expiry. Equality is expired. */
  expiredAtFinal: Shown<boolean, 'no-order-terms'>;
}

export interface Position {
  risk: Amount;
  profit: Amount;
  side: 0 | 1;
  claimed: boolean;
}

export interface MarketRecord {
  marketId: string;
  status: 'open' | 'closed';
  outcome: 'none' | 'away' | 'home' | 'over' | 'under' | 'push' | 'void';
}

/** The game and the bet's market after the game, at the final block. Positions are the account's on the market, not this order's. */
export interface AfterGame {
  final: Block;
  status: GameStatusName;
  scores: Shown<{ home: number; away: number }, 'not-scored' | ChainWhy>;
  market: Shown<MarketRecord, 'not-drawn' | ChainWhy>;
  positions: Shown<{ account: string; homeOrOver: Position; awayOrUnder: Position }, 'no-account' | 'not-drawn' | ChainWhy>;
  claimable: 'not yet established';
}

/** Why the chain's part of a bet is not shown. */
export type FinalWhy = ChainWhy | 'final-disagrees';

/** What `GET /v1/bets/:orderHash` and `get_order_status` answer. */
export interface BetAnswer {
  orderHash: string;
  courier: Shown<CourierRecord, CourierWhy | 'unknown-order' | 'record-invalid'>;
  chain: Shown<ChainAtFinal, FinalWhy>;
  legs: Shown<Leg[], 'no-cross' | 'no-record'>;
  afterGame: Shown<AfterGame, 'no-order-terms' | FinalWhy>;
}
