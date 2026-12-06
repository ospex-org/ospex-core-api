import { Result } from 'ethers';
import { GAMES_ABI, MARKETS_ABI, MATCHING_ABI, POSITIONS_ABI } from '../lib/abi.js';
import { BETTING_SET, GAMES_SET } from '../lib/bettingSet.js';
import type { CallRead, Call } from './chain.js';
import type { ChainWhy, GameStatusName, MarketRecord, Position } from './wire.js';

/** The games set's open list is read this many rows a call. */
export const OPEN_GAMES_PAGE = 70;
/** The seat whose hint keys a game's reference odds. */
export const REFERENCE_SEAT = 3;

/** The games set's statuses, in its numbering from 1; 0 is not a game. */
const GAME_STATUSES: readonly GameStatusName[] = ['unverified', 'verified', 'disputed', 'scored', 'voided', 'released'];
const MARKET_STATUSES: readonly MarketRecord['status'][] = ['open', 'closed'];
const OUTCOMES: readonly MarketRecord['outcome'][] = ['none', 'away', 'home', 'over', 'under', 'push', 'void'];

/** A row of the games set's open list. */
export interface OpenRow {
  gameId: bigint;
  status: GameStatusName;
  start: bigint;
  window: bigint;
  league: string;
}

/** A game's identity as the games set holds it: the creator's text, unbounded. */
export interface ChainIdentity {
  league: string;
  home: string;
  away: string;
  hints: { seat: number; id: string }[];
}

/** A read of one call: its decoded value, or why it is not shown, a refusal by the contract kept apart. */
export type Decoded<T> = { ok: true; value: T } | { ok: false; why: ChainWhy | 'reverted' };

export function gamesCall(fn: string, args: readonly unknown[]): Call {
  return { to: GAMES_SET, abi: GAMES_ABI, fn, args };
}

export function matchingCall(fn: string, args: readonly unknown[]): Call {
  return { to: BETTING_SET.matching, abi: MATCHING_ABI, fn, args };
}

export function marketsCall(fn: string, args: readonly unknown[]): Call {
  return { to: BETTING_SET.markets, abi: MARKETS_ABI, fn, args };
}

export function positionsCall(fn: string, args: readonly unknown[]): Call {
  return { to: BETTING_SET.positions, abi: POSITIONS_ABI, fn, args };
}

/** Whether a status is open to bets: verified or disputed. */
export function isOpenStatus(status: GameStatusName): boolean {
  return status === 'verified' || status === 'disputed';
}

function big(value: unknown): bigint | null {
  return typeof value === 'bigint' ? value : null;
}

function small(value: unknown): number | null {
  return typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= -BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function tuple(value: unknown): Result | null {
  return value instanceof Result ? value : null;
}

function rows(value: unknown): Result[] | null {
  const list = tuple(value);
  if (list === null) return null;
  const out: Result[] = [];
  for (const row of list) {
    const read = tuple(row);
    if (read === null) return null;
    out.push(read);
  }
  return out;
}

function named<T>(list: readonly T[], code: unknown, from: number): T | null {
  const n = small(code);
  return n === null ? null : (list[n - from] ?? null);
}

/**
 * The decoded value of a read, or the read's own reason. A value the decoder cannot read is the node's malformed answer,
 * and so is one with a field that throws when it is read: a decoded string that is not UTF-8 throws only then.
 */
export function decoded<T>(read: CallRead | undefined, decode: (result: Result) => T | null): Decoded<T> {
  if (read === undefined) return { ok: false, why: 'node-answer-malformed' };
  if (!read.ok) return read;
  let value: T | null;
  try {
    value = decode(read.value);
  } catch {
    return { ok: false, why: 'node-answer-malformed' };
  }
  return value === null ? { ok: false, why: 'node-answer-malformed' } : { ok: true, value };
}

/** A game status by its number. */
export function statusOf(result: Result): GameStatusName | null {
  return named(GAME_STATUSES, result[0], 1);
}

/** A single unsigned integer. */
export function uintOf(result: Result): bigint | null {
  return big(result[0]);
}

/** A single flag. */
export function flagOf(result: Result): boolean | null {
  const value: unknown = result[0];
  return typeof value === 'boolean' ? value : null;
}

/** A page of the open list, and the list's total. */
export function openPageOf(result: Result): { rows: OpenRow[]; total: bigint } | null {
  const list = rows(result.getValue('rows'));
  const total = big(result.getValue('total'));
  if (list === null || total === null) return null;
  const out: OpenRow[] = [];
  for (const row of list) {
    const gameId = big(row.getValue('gameId'));
    const status = named(GAME_STATUSES, row.getValue('status'), 1);
    const start = big(row.getValue('start'));
    const window = big(row.getValue('window'));
    const league = text(row.getValue('league'));
    if (gameId === null || status === null || start === null || window === null || league === null) return null;
    out.push({ gameId, status, start, window, league });
  }
  return { rows: out, total };
}

/** A game's identity. */
export function identityOf(result: Result): ChainIdentity | null {
  const league = text(result.getValue('league'));
  const home = text(result.getValue('homeTeam'));
  const away = text(result.getValue('awayTeam'));
  const list = rows(result.getValue('hints'));
  if (league === null || home === null || away === null || list === null) return null;
  const hints: ChainIdentity['hints'] = [];
  for (const hint of list) {
    const seat = small(hint.getValue('seat'));
    const id = text(hint.getValue('id'));
    if (seat === null || id === null) return null;
    hints.push({ seat, id });
  }
  return { league, home, away, hints };
}

/** The game's window, from its terms. */
export function windowOf(result: Result): bigint | null {
  const terms = tuple(result[0]);
  return terms === null ? null : big(terms.getValue('window'));
}

/** A scored game's scores. */
export function scoresOf(result: Result): { home: number; away: number } | null {
  const home = small(result.getValue('homeScore'));
  const away = small(result.getValue('awayScore'));
  return home === null || away === null ? null : { home, away };
}

/** A drawn market's record, with its id. */
export function marketOf(marketId: bigint): (result: Result) => MarketRecord | null {
  return (result) => {
    const record = tuple(result[0]);
    if (record === null) return null;
    const status = named(MARKET_STATUSES, record.getValue('status'), 0);
    const outcome = named(OUTCOMES, record.getValue('outcome'), 0);
    return status === null || outcome === null ? null : { marketId: marketId.toString(), status, outcome };
  };
}

/** An account's position on one side of a market. */
export function positionOf(result: Result): Position | null {
  const position = tuple(result[0]);
  if (position === null) return null;
  const risk = big(position.getValue('risk'));
  const profit = big(position.getValue('profit'));
  const side = small(position.getValue('side'));
  const claimed: unknown = position.getValue('claimed');
  if (risk === null || profit === null || (side !== 0 && side !== 1) || typeof claimed !== 'boolean') return null;
  return { risk: risk.toString(), profit: profit.toString(), side, claimed };
}

/** The seat-3 key of a game's hints: only when exactly one hint has seat 3 and its id is not empty. */
export function referenceKeyOf(identity: ChainIdentity): string | undefined {
  const seat3 = identity.hints.filter((hint) => hint.seat === REFERENCE_SEAT);
  const only = seat3.length === 1 ? seat3[0] : undefined;
  return only !== undefined && only.id !== '' ? only.id : undefined;
}
