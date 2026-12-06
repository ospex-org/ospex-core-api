import { LOT } from '../lib/bettingSet.js';
import type { BookQuote } from '../v3/courier.js';
import type { Level, PassedOver } from '../v3/wire.js';
import { bettorPerLot, bettorPrice } from './takeMath.js';

/** The least bettor's stake one leg of a bet takes: one lot. */
export const LEG_MIN_STAKE = LOT;
/** A side shows at most this many price levels. */
export const MAX_LEVELS = 3;
/**
 * A bet read at a block lands one second after it at the earliest: a quote's expiry, and a game's close, must be above
 * the block's time plus this.
 */
export const LANDING_DELAY = 1n;

const SEARCH_LOTS = 100n;

/** The terms of a quote that decide what a bet against it fills. */
export type QuoteTerms = Pick<BookQuote, 'oddsTick' | 'remaining' | 'payable' | 'minFill'>;

/** One leg of a bet against one quote: its lots, the bettor's stake it fills, what it wins, and the stake left unfilled. */
export interface Leg {
  lots: bigint;
  fill: bigint;
  win: bigint;
  left: bigint;
}

export type LegRead = { ok: true; leg: Leg } | { ok: false; why: PassedOver };

/** A quote passed over for its leg, and why. */
export interface PassedOverAt {
  quote: BookQuote;
  why: PassedOver;
}

/**
 * The quote chosen for a stake and its leg, or none. `better` is the first better-priced quote passed over for its leg;
 * `best`, when none is chosen, is the first quote passed over for its leg alone.
 */
export interface Choice {
  chosen: { quote: BookQuote; leg: Leg } | null;
  better: PassedOverAt | null;
  best: PassedOverAt | null;
}

/** One side's price levels, and the count of its quotes no stake can take. */
export interface SideLevels {
  levels: Level[];
  untakeable: number;
}

function smallest(first: bigint, ...rest: bigint[]): bigint {
  return rest.reduce((least, value) => (value < least ? value : least), first);
}

/** The largest of the values given. */
export function largest(first: bigint, ...rest: bigint[]): bigint {
  return rest.reduce((most, value) => (value > most ? value : most), first);
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * The leg the matching contract attempts for a fresh taking order of `stake`, whose minimum fill is the stake, against one
 * quote: k = min(⌊stake ÷ p⌋, ⌊remaining ÷ 100⌋) lots, never reduced to fit payable. It is refused when it stakes under
 * one lot, leaves a lot or more of the stake unfilled, needs more maker risk than payable, or takes under the maker's
 * minimum fill without taking all that remains.
 */
export function legFor(stake: bigint, quote: QuoteTerms): LegRead {
  const p = bettorPerLot(quote.oddsTick);
  const lots = smallest(stake / p, quote.remaining / LOT);
  const fill = lots * p;
  const left = stake - fill;
  if (fill < LEG_MIN_STAKE) return { ok: false, why: 'leg-under-one-lot' };
  if (left >= LOT) return { ok: false, why: 'leaves-a-lot' };
  if (lots * LOT > quote.payable) return { ok: false, why: 'over-payable' };
  if (lots * LOT < quote.minFill && quote.remaining - lots * LOT >= LOT) return { ok: false, why: 'under-maker-min-fill' };
  return { ok: true, leg: { lots, fill, win: lots * LOT, left } };
}

/**
 * The payable-derived upper bound on a fill against a quote: whole lots of its payable, times the bettor's stake per lot.
 * It is not the most a bet can ask to stake, nor a promise that the bound is attainable. Payable is the maker's risk, never
 * the bettor's stake.
 */
export function bettorCapacity(quote: Pick<BookQuote, 'oddsTick' | 'payable'>): bigint {
  return (quote.payable / LOT) * bettorPerLot(quote.oddsTick);
}

/**
 * The least whole-lot requested stake that passes the read's leg checks against a quote, or null when none does. It does
 * not establish that the maker's wallet can pay the fill.
 */
export function minStake(quote: QuoteTerms): bigint | null {
  const p = bettorPerLot(quote.oddsTick);
  const remainingLots = quote.remaining / LOT;
  const first = largest(ceilDiv(LEG_MIN_STAKE, p), smallest(ceilDiv(quote.minFill, LOT), remainingLots));
  const last = smallest(quote.payable / LOT, first + SEARCH_LOTS - 1n);
  for (let lots = first; lots <= last; lots += 1n) {
    const stake = ceilDiv(lots * p, LOT) * LOT;
    if (legFor(stake, quote).ok) return stake;
  }
  return null;
}

/** The largest whole-lot stake, at most `stake`, that a quote takes complete, with its fill; or null when none does. */
export function largestStake(stake: bigint, quote: QuoteTerms): { stake: bigint; fill: bigint } | null {
  const p = bettorPerLot(quote.oddsTick);
  const remainingLots = quote.remaining / LOT;
  const top = smallest(stake / p, remainingLots, quote.payable / LOT);
  for (let lots = top; lots >= 1n && lots > top - SEARCH_LOTS; lots -= 1n) {
    const window = lots === remainingLots ? lots * p + LOT - 1n : smallest(lots * p + LOT - 1n, (lots + 1n) * p - 1n);
    const candidate = (smallest(stake, window) / LOT) * LOT;
    if (candidate < lots * p) continue;
    const read = legFor(candidate, quote);
    if (read.ok) return { stake: candidate, fill: read.leg.fill };
  }
  return null;
}

/** A quote on a page of the book, with the time of the block that page was read at. */
export interface PagedQuote {
  quote: BookQuote;
  pageTime: bigint;
}

/**
 * The first quote, in the book's order, that a fresh taking order of `stake` fills complete alone: not `account`'s own,
 * expiring above the later of `chainTime` and its own page's time, plus {@link LANDING_DELAY}, and its leg as
 * {@link legFor} takes it.
 */
export function chooseQuote(quotes: readonly PagedQuote[], stake: bigint, account: string | null, chainTime: bigint): Choice {
  let firstPassed: PassedOverAt | null = null;
  for (const { quote, pageTime } of quotes) {
    if (account !== null && quote.account.toLowerCase() === account.toLowerCase()) continue;
    if (quote.expiry <= largest(chainTime, pageTime) + LANDING_DELAY) continue;
    const read = legFor(stake, quote);
    if (read.ok) {
      const better = firstPassed !== null && firstPassed.quote.oddsTick < quote.oddsTick ? firstPassed : null;
      return { chosen: { quote, leg: read.leg }, better, best: null };
    }
    firstPassed ??= { quote, why: read.why };
  }
  return { chosen: null, better: null, best: firstPassed };
}

/**
 * A side's quotes as at most {@link MAX_LEVELS} price levels, best for the bettor first. A level is the quotes at one
 * maker tick that some stake takes; its capacity and least stake are its largest single quote's, since a bet takes one
 * quote.
 */
export function levelsOf(quotes: readonly BookQuote[]): SideLevels {
  const levels: Level[] = [];
  let untakeable = 0;
  let largestAtTick: BookQuote | null = null;
  for (const quote of quotes) {
    const least = minStake(quote);
    if (least === null) {
      untakeable += 1;
      continue;
    }
    const current = levels.at(-1);
    if (current !== undefined && current.makerOddsTick === quote.oddsTick) {
      current.quotes += 1;
      if (largestAtTick !== null && bettorCapacity(quote) > bettorCapacity(largestAtTick)) {
        largestAtTick = quote;
        current.bettorCapacity = bettorCapacity(quote).toString();
        current.minStake = least.toString();
      }
      continue;
    }
    if (levels.length === MAX_LEVELS) continue;
    const price = bettorPrice(quote.oddsTick);
    largestAtTick = quote;
    levels.push({
      makerOddsTick: quote.oddsTick,
      perLot: { bettor: Number(bettorPerLot(quote.oddsTick)), maker: Number(LOT) },
      priceAmerican: price.american,
      priceDecimal: price.decimal,
      quotes: 1,
      bettorCapacity: bettorCapacity(quote).toString(),
      minStake: least.toString(),
    });
  }
  return { levels, untakeable };
}
