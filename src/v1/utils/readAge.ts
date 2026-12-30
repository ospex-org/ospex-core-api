import type { MarketOdds, TeamBlend, TotalBlend } from './odds.js';

/**
 * The most seconds since the newest read of a market at which its number is served while its game is to come.
 *
 * Every way that serves such a number goes by it: `GET /v1/games/:gameId/odds`, `GET /v1/contests/:contestId/odds`, the
 * reference odds of `GET /v1/markets`, the odds stream, and the standing number of
 * `GET /v1/analytics/odds-history/:contestId`. The age is worked out when a number is served, and nothing is stored for it.
 */
export const MAX_READ_AGE_SECONDS = 186;

/** Why a market of a game to come has no number while its newest read is older than that. No stored row gives this reason. */
export const READ_TOO_OLD = 'last read too old';

const FIRST_MS_TOO_OLD = MAX_READ_AGE_SECONDS * 1_000 + 1;

const NO_COUNTS = { sourcesAtLine: null, sourcesCounted: null, noNumberReason: READ_TOO_OLD };
const NO_TEAM_BLEND: TeamBlend = {
  awayFairProbability: null,
  homeFairProbability: null,
  awayMarketProbability: null,
  homeMarketProbability: null,
  ...NO_COUNTS,
};
const NO_TOTAL_BLEND: TotalBlend = {
  overFairProbability: null,
  underFairProbability: null,
  overMarketProbability: null,
  underMarketProbability: null,
  ...NO_COUNTS,
};

/**
 * What an answer made at `now` holds. A read that finds a game's numbers hands on one of these and not the numbers, so that
 * none is served without its age. The way that answers calls it after its last wait, with the time of that moment.
 */
export type AnswerAt<T> = (now: number) => T;

/** The first moment at which a read is too old, in milliseconds; NaN for a time that cannot be read. */
export function tooOldFrom(readAt: string | number): number {
  return new Date(readAt).getTime() + FIRST_MS_TOO_OLD;
}

/**
 * The milliseconds from `now` until a read is too old, and 0 once it is. A time that cannot be read is too old. It is
 * never longer than for a read of this moment, also where the clock is behind the time of the read.
 */
export function msUntilTooOld(readAt: string | number, now: number): number {
  const left = tooOldFrom(readAt) - now;
  return left > 0 ? Math.min(left, FIRST_MS_TOO_OLD) : 0;
}

/** Whether a game has started by `now`. Without a start that can be read it has not. */
export function hasStarted(startsAt: string | null, now: number): boolean {
  return startsAt !== null && Date.parse(startsAt) <= now;
}

/** Whether a number is held back at `now`: its game is to come, and its read is too old. */
export function isHeldBack(readAt: string, startsAt: string | null, now: number): boolean {
  return !hasStarted(startsAt, now) && msUntilTooOld(readAt, now) === 0;
}

/**
 * A market as it is served at `now`: as it is stored, or without its number where that is held back. Its three times
 * stay, so `pollCapturedAt` says when the last read was. A market stored without a number keeps its own reason.
 */
export function servedAt(odds: MarketOdds, startsAt: string | null, now: number): MarketOdds {
  if (odds.blend.noNumberReason !== null || !isHeldBack(odds.pollCapturedAt, startsAt, now)) return odds;
  if (odds.market === 'total') return { ...odds, line: null, overOddsAmerican: null, underOddsAmerican: null, blend: NO_TOTAL_BLEND };
  const withoutPrices = { awayOddsAmerican: null, homeOddsAmerican: null, blend: NO_TEAM_BLEND };
  return odds.market === 'spread' ? { ...odds, awayLine: null, homeLine: null, ...withoutPrices } : { ...odds, ...withoutPrices };
}
