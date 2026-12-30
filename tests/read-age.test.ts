import { describe, expect, it } from 'vitest';
import { MAX_READ_AGE_SECONDS, msUntilTooOld, READ_TOO_OLD, servedAt } from '../src/v1/utils/readAge.js';
import type { MarketOdds } from '../src/v1/utils/odds.js';
import { HELD_BACK_TEAM_BLEND, HELD_BACK_TOTAL_BLEND, TEAM_BLEND, TOTAL_BLEND } from './helpers/blendRow.js';

const READ_AT = '2026-12-29T01:40:00+00:00';
const TIMES = { upstreamLastUpdated: READ_AT, pollCapturedAt: READ_AT, changedAt: '2026-12-29T01:12:00.5+00:00' };
const LIMIT_MS = 186_000;
const at = (msAfterTheRead: number): number => Date.parse(READ_AT) + msAfterTheRead;
const isoAt = (msAfterTheRead: number): string => new Date(at(msAfterTheRead)).toISOString();
const START = isoAt(4_800_000);

const MONEYLINE: MarketOdds = { ...TIMES, market: 'moneyline', awayOddsAmerican: 130, homeOddsAmerican: -150, blend: TEAM_BLEND };
const SPREAD: MarketOdds = { ...TIMES, market: 'spread', awayLine: 3.5, homeLine: -3.5, awayOddsAmerican: -108, homeOddsAmerican: -112, blend: TEAM_BLEND };
const TOTAL: MarketOdds = { ...TIMES, market: 'total', line: 223.5, overOddsAmerican: -110, underOddsAmerican: -110, blend: TOTAL_BLEND };

const MARKETS: Array<[odds: MarketOdds, withoutNumber: MarketOdds]> = [
  [MONEYLINE, { ...TIMES, market: 'moneyline', awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND }],
  [SPREAD, { ...TIMES, market: 'spread', awayLine: null, homeLine: null, awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND }],
  [TOTAL, { ...TIMES, market: 'total', line: null, overOddsAmerican: null, underOddsAmerican: null, blend: HELD_BACK_TOTAL_BLEND }],
];

describe.each(MARKETS)('a number of a game to come: %o', (odds, withoutNumber) => {
  it.each([0, 1, 60_000, LIMIT_MS - 1, LIMIT_MS])('is served as it is stored %i ms after its read', (ms) => {
    expect(servedAt(odds, START, at(ms))).toEqual(odds);
  });

  it.each([LIMIT_MS + 1, LIMIT_MS + 1_000, 4_799_999])('is not served %i ms after its read: the reason and the three times are', (ms) => {
    expect(servedAt(odds, START, at(ms))).toEqual(withoutNumber);
  });

  it('is served as it is stored once its game has started, however old its read is', () => {
    expect(servedAt(odds, START, at(4_799_999))).toEqual(withoutNumber);
    for (const ms of [4_800_000, 4_800_001, 400_000_000]) expect(servedAt(odds, START, at(ms))).toEqual(odds);
  });

  it.each([null, '', 'tomorrow'])('counts a start of %o as to come', (start) => {
    expect(servedAt(odds, start, at(LIMIT_MS))).toEqual(odds);
    expect(servedAt(odds, start, at(LIMIT_MS + 1))).toEqual(withoutNumber);
  });

  it.each(['', 'yesterday'])('is not served where the time of its read is %o', (pollCapturedAt) => {
    expect(servedAt({ ...odds, pollCapturedAt }, START, at(0))).toEqual({ ...withoutNumber, pollCapturedAt });
    expect(servedAt({ ...odds, pollCapturedAt }, isoAt(-1), at(0))).toEqual({ ...odds, pollCapturedAt });
  });

  it('is served where the clock is behind the time of its read', () => {
    expect(servedAt(odds, START, at(-5_000))).toEqual(odds);
  });
});

describe('a market that is stored without a number', () => {
  it.each(MARKETS)('keeps its own reason at any age: %o', (_odds, withoutNumber) => {
    const stored = { ...withoutNumber, blend: { ...withoutNumber.blend, noNumberReason: 'no sources for this sport' } } as MarketOdds;
    for (const ms of [0, LIMIT_MS + 1, 400_000_000]) expect(servedAt(stored, START, at(ms))).toEqual(stored);
  });
});

describe('the limit and the reason', () => {
  it('are 186 seconds, and a name without a figure', () => {
    expect(MAX_READ_AGE_SECONDS).toBe(186);
    expect(READ_TOO_OLD).toBe('last read too old');
  });
});

describe('msUntilTooOld', () => {
  it.each([
    [0, LIMIT_MS + 1],
    [60_000, LIMIT_MS + 1 - 60_000],
    [LIMIT_MS, 1],
    [LIMIT_MS + 1, 0],
    [400_000_000, 0],
  ])('%i ms after a read gives %i', (ms, wanted) => {
    expect(msUntilTooOld(READ_AT, at(ms))).toBe(wanted);
  });

  it('is never longer than for a read of this moment, and 0 for a time that cannot be read', () => {
    expect(msUntilTooOld(READ_AT, at(-400_000_000))).toBe(LIMIT_MS + 1);
    expect(msUntilTooOld('yesterday', at(0))).toBe(0);
  });
});
