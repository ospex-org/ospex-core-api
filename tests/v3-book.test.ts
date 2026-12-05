import { describe, expect, it } from 'vitest';
import { bettorCapacity, largestStake, legFor, minStake, type QuoteTerms } from '../src/mcp/book.js';
import { bettorPrice, floorOddsTick, worstMakerTick } from '../src/mcp/takeMath.js';

const SCALE = 100n;
const PRODUCT = SCALE * SCALE;
const LOT = 100n;
const FIRST_TICK = 101;
const LAST_TICK = 10_100;
const SWEEP_TICKS = [166, 200, 227, 250];
const SWEEP_LOTS = 100n;
const REMAINING = 20_000n;
const SHORT_PAYABLE = 15_000n;
const MIN_FILL = 2_000n;

/** The bettor's price on a maker tick, worked from the contract's own terms: p staked to win 100 a lot, rounded down. */
function expectedPrice(tick: number): { american: string; decimal: string } {
  const p = BigInt(tick) - SCALE;
  const american = p <= SCALE ? `+${String(PRODUCT / p)}` : `-${String(p)}`;
  const cents = (SCALE * (p + SCALE)) / p;
  return { american, decimal: `${String(cents / SCALE)}.${String(cents % SCALE).padStart(2, '0')}` };
}

type Expected = { ok: true; fill: bigint; win: bigint; left: bigint } | { ok: false; why: string };

/** What the contract attempts for a fresh taking order of `stake`, worked independently: lots from remaining, payable apart. */
function expectedLeg(stake: bigint, tick: number, remaining: bigint, payable: bigint, minFill: bigint): Expected {
  const p = BigInt(tick) - SCALE;
  const byStake = stake / p;
  const byRemaining = remaining / LOT;
  const lots = byStake < byRemaining ? byStake : byRemaining;
  const fill = lots * p;
  if (fill < LOT) return { ok: false, why: 'leg-under-one-lot' };
  if (stake - fill >= LOT) return { ok: false, why: 'leaves-a-lot' };
  if (lots * LOT > payable) return { ok: false, why: 'over-payable' };
  if (lots * LOT < minFill && remaining - lots * LOT >= LOT) return { ok: false, why: 'under-maker-min-fill' };
  return { ok: true, fill, win: lots * LOT, left: stake - fill };
}

function readLeg(stake: bigint, quote: QuoteTerms): Expected {
  const read = legFor(stake, quote);
  return read.ok ? { ok: true, fill: read.leg.fill, win: read.leg.win, left: read.leg.left } : { ok: false, why: read.why };
}

describe('the price, the floor and the worst price, every tick from 101 to 10,100', () => {
  it('shows each price rounded down, never past the exact fraction, at the tightest value that is not', () => {
    for (let tick = FIRST_TICK; tick <= LAST_TICK; tick += 1) {
      expect(bettorPrice(tick), `tick ${String(tick)}`).toEqual(expectedPrice(tick));
      const p = BigInt(tick) - SCALE;
      const cents = BigInt(bettorPrice(tick).decimal.replace('.', ''));
      expect(cents * p <= SCALE * (p + SCALE)).toBe(true);
      expect((cents + 1n) * p > SCALE * (p + SCALE)).toBe(true);
    }
  });

  it('signs a floor its own quote meets by the contract\'s inequality, p x (t - 100) <= 10,000, and no tighter floor does', () => {
    for (let tick = FIRST_TICK; tick <= LAST_TICK; tick += 1) {
      const p = BigInt(tick) - SCALE;
      const floor = BigInt(floorOddsTick(tick)) - SCALE;
      expect(p * floor <= PRODUCT, `tick ${String(tick)}`).toBe(true);
      expect(p * (floor + 1n) > PRODUCT, `tick ${String(tick)}`).toBe(true);
      const worst = BigInt(worstMakerTick(floorOddsTick(tick))) - SCALE;
      expect(worst >= p).toBe(true);
      expect(worst * floor <= PRODUCT).toBe(true);
      expect((worst + 1n) * floor > PRODUCT).toBe(true);
    }
  });

  it('names the ends: 101 is +10000 (101.00) and 10,100 is -10000 (1.01)', () => {
    expect(bettorPrice(FIRST_TICK)).toEqual({ american: '+10000', decimal: '101.00' });
    expect(bettorPrice(LAST_TICK)).toEqual({ american: '-10000', decimal: '1.01' });
    expect(floorOddsTick(227)).toBe(178);
    expect(worstMakerTick(178)).toBe(228);
    expect(floorOddsTick(166)).toBe(251);
    expect(worstMakerTick(251)).toBe(166);
  });
});

describe('the leg, every stake in lots from 100 to 10,000 at ticks 166, 200, 227 and 250', () => {
  const books: [string, bigint, bigint][] = [
    ['payable all of remaining, no minimum fill', REMAINING, 0n],
    ['payable short of remaining', SHORT_PAYABLE, 0n],
    ['a maker minimum fill of 2,000', REMAINING, MIN_FILL],
  ];
  for (const [name, payable, minFill] of books) {
    it(`agrees with the contract's equations, ${name}`, () => {
      for (const tick of SWEEP_TICKS) {
        const quote: QuoteTerms = { oddsTick: tick, remaining: REMAINING, payable, minFill };
        for (let lots = 1n; lots <= SWEEP_LOTS; lots += 1n) {
          const stake = lots * LOT;
          expect(readLeg(stake, quote), `tick ${String(tick)} stake ${String(stake)}`).toEqual(expectedLeg(stake, tick, REMAINING, payable, minFill));
        }
      }
    });

    it(`finds the least stake and the largest stake that a quote takes, ${name}`, () => {
      for (const tick of SWEEP_TICKS) {
        const quote: QuoteTerms = { oddsTick: tick, remaining: REMAINING, payable, minFill };
        const takes = (stake: bigint): boolean => expectedLeg(stake, tick, REMAINING, payable, minFill).ok;
        const least = minStake(quote);
        let firstTaken: bigint | null = null;
        for (let stake = LOT; stake <= SWEEP_LOTS * LOT * 3n && firstTaken === null; stake += LOT) if (takes(stake)) firstTaken = stake;
        expect(least, `tick ${String(tick)}`).toBe(firstTaken);
        for (let lots = 1n; lots <= SWEEP_LOTS; lots += 1n) {
          const asked = lots * LOT;
          let most: bigint | null = null;
          for (let stake = asked; stake >= LOT && most === null; stake -= LOT) if (takes(stake)) most = stake;
          const found = largestStake(asked, quote);
          expect(found?.stake ?? null, `tick ${String(tick)} asked ${String(asked)}`).toBe(most);
        }
      }
    });
  }

  it('gives bettor capacity from whole lots of payable, never payable itself', () => {
    expect(bettorCapacity({ oddsTick: 227, payable: 100n })).toBe(127n);
    expect(bettorCapacity({ oddsTick: 227, payable: 20_000n })).toBe(25_400n);
    expect(bettorCapacity({ oddsTick: 166, payable: 15_100n })).toBe(9_966n);
  });
});
