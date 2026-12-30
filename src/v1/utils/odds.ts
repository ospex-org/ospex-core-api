/**
 * Shared types + row converters for the upstream-reference-odds wire format.
 *
 * Single source of truth for the per-market odds shape, used by all three:
 *   - `GET /v1/contests/:contestId/odds` (REST one-shot snapshot — see odds.ts)
 *   - `GET /v1/games/:gameId/odds` (REST one-shot snapshot by the game's key —
 *     see gameOdds.ts)
 *   - `GET /v1/stream/odds` (SSE snapshot + live change/refresh — see
 *     stream/oddsHandler.ts)
 * so a stream delta and a REST snapshot for the same market are byte-for-byte
 * the same shape (mirrors how the protocol stream reuses the A1 recovery
 * mappers).
 *
 * Per-market shapes are explicit rather than a shared "line + away/home odds"
 * envelope, so consumers can't misread the semantics:
 *   - moneyline — per-side American odds; line is meaningless, so it's absent.
 *   - spread — both sides of the line are labelled. The writer stores
 *     `current_odds.line` as the *home* team's spread (negative if home is
 *     favored — pollCycle.ts); we expose `homeLine` (raw) and
 *     `awayLine = -homeLine` so callers never guess which side `line` is.
 *   - total — single `line` is the over/under threshold (perspective-neutral).
 *     The writer stores Over → away_odds_american and Under →
 *     home_odds_american; consumers see over/under names, never the storage
 *     convention.
 *
 * Only a number that is a blend of several bookmakers' prices is served. Its
 * `blend` says how it was made, and names no bookmaker.
 *
 * None of these shapes carry the game's id. That id is public: it is the
 * `gameId` that `/v1/games` serves, and the key of `GET /v1/games/:gameId/odds`.
 * The contest route resolves it server-side from the Ospex `contestId`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * A row of `current_odds`, snake_case as it arrives from Supabase. The columns
 * from `away_p_novig` down are null on every row whose source is not the blend.
 */
export interface CurrentOddsRow {
  network: string;
  jsonodds_id: string;
  market: string;
  line: number | null;
  away_odds_american: number | null;
  home_odds_american: number | null;
  upstream_last_updated: string;
  poll_captured_at: string;
  changed_at: string;
  source: string;
  away_p_novig: number | null;
  home_p_novig: number | null;
  away_p_market: number | null;
  home_p_market: number | null;
  sources_at_line: number | null;
  sources_counted: number | null;
  no_number_reason: string | null;
}

export type OddsMarket = 'moneyline' | 'spread' | 'total';

export function isOddsMarket(value: string): value is OddsMarket {
  return value === 'moneyline' || value === 'spread' || value === 'total';
}

/**
 * Provenance timestamps shared by every market shape:
 *   - upstreamLastUpdated — when the upstream provider's row last moved
 *   - pollCapturedAt      — when the writer last re-fetched the upstream row
 *   - changedAt           — when any tracked price column last changed; later with
 *                           each change, also with one that has no new fetch
 */
export interface OddsTimestamps {
  upstreamLastUpdated: string;
  pollCapturedAt: string;
  changedAt: string;
}

/** The `source` of a row whose number is made from several bookmakers' prices. */
export const BLEND_SOURCE = 'ospex_blend';

/** What every blend says of itself, whatever its market. */
export interface BlendFacts {
  /** How many bookmakers show the market's number. */
  sourcesAtLine: number | null;
  /** How many of them are in the mean. */
  sourcesCounted: number | null;
  /** Why the market has no number; null where it has one. */
  noNumberReason: string | null;
}

/**
 * The blend of a moneyline or a spread. A fair probability is the chance without
 * margin, and the two sides add to 1. A market probability has the mean margin on
 * it: the American price is this one, rounded toward the bettor's worse price.
 * Each is exact to ten decimals, and null where the market has no number.
 */
export interface TeamBlend extends BlendFacts {
  awayFairProbability: number | null;
  homeFairProbability: number | null;
  awayMarketProbability: number | null;
  homeMarketProbability: number | null;
}

/** The blend of a total: as {@link TeamBlend}, by over and under. */
export interface TotalBlend extends BlendFacts {
  overFairProbability: number | null;
  underFairProbability: number | null;
  overMarketProbability: number | null;
  underMarketProbability: number | null;
}

export interface MoneylineOdds extends OddsTimestamps {
  market: 'moneyline';
  awayOddsAmerican: number | null;
  homeOddsAmerican: number | null;
  blend: TeamBlend;
}

export interface SpreadOdds extends OddsTimestamps {
  market: 'spread';
  /** Away team's spread (= -homeLine when home line is set). */
  awayLine: number | null;
  /** Home team's spread (raw current_odds.line — negative if home favored). */
  homeLine: number | null;
  awayOddsAmerican: number | null;
  homeOddsAmerican: number | null;
  blend: TeamBlend;
}

export interface TotalOdds extends OddsTimestamps {
  market: 'total';
  /** Over/under threshold (perspective-neutral). */
  line: number | null;
  overOddsAmerican: number | null;
  underOddsAmerican: number | null;
  blend: TotalBlend;
}

export type MarketOdds = MoneylineOdds | SpreadOdds | TotalOdds;

/** Just the columns `rowToMarketOdds` reads — satisfied by both a full
 * Realtime row and a snapshot SELECT that omits network/jsonodds_id. */
export type MarketOddsRow = Omit<CurrentOddsRow, 'network' | 'jsonodds_id'>;

/** SELECT list for a `current_odds` snapshot read. Includes `jsonodds_id`
 * (filter/debug only — the mapper never copies it into the public shape). */
export const CURRENT_ODDS_COLUMNS =
  'jsonodds_id, market, line, away_odds_american, home_odds_american, upstream_last_updated, poll_captured_at, changed_at, source, away_p_novig, home_p_novig, away_p_market, home_p_market, sources_at_line, sources_counted, no_number_reason';

function blendFacts(row: MarketOddsRow): BlendFacts {
  return { sourcesAtLine: row.sources_at_line, sourcesCounted: row.sources_counted, noNumberReason: row.no_number_reason };
}

function teamBlend(row: MarketOddsRow): TeamBlend {
  return {
    awayFairProbability: row.away_p_novig,
    homeFairProbability: row.home_p_novig,
    awayMarketProbability: row.away_p_market,
    homeMarketProbability: row.home_p_market,
    ...blendFacts(row),
  };
}

function totalBlend(row: MarketOddsRow): TotalBlend {
  return {
    overFairProbability: row.away_p_novig,
    underFairProbability: row.home_p_novig,
    overMarketProbability: row.away_p_market,
    underMarketProbability: row.home_p_market,
    ...blendFacts(row),
  };
}

/** Map a raw `current_odds` row to its market-specific public shape. Returns
 * null for a row that is not a blend, which is not served, and for an
 * unrecognized market (the table has a CHECK constraint, so that is purely
 * defensive — a future market value never crashes the shape). */
export function rowToMarketOdds(row: MarketOddsRow): MarketOdds | null {
  if (row.source !== BLEND_SOURCE) return null;
  const ts: OddsTimestamps = {
    upstreamLastUpdated: row.upstream_last_updated,
    pollCapturedAt: row.poll_captured_at,
    changedAt: row.changed_at,
  };
  if (row.market === 'moneyline') {
    return {
      ...ts,
      market: 'moneyline',
      awayOddsAmerican: row.away_odds_american,
      homeOddsAmerican: row.home_odds_american,
      blend: teamBlend(row),
    };
  }
  if (row.market === 'spread') {
    const homeLine = row.line;
    return {
      ...ts,
      market: 'spread',
      awayLine: homeLine === null ? null : -homeLine,
      homeLine,
      awayOddsAmerican: row.away_odds_american,
      homeOddsAmerican: row.home_odds_american,
      blend: teamBlend(row),
    };
  }
  if (row.market === 'total') {
    return {
      ...ts,
      market: 'total',
      line: row.line,
      overOddsAmerican: row.away_odds_american,
      underOddsAmerican: row.home_odds_american,
      blend: totalBlend(row),
    };
  }
  return null;
}

export interface ContestLinkage {
  /** True when a contest row exists for (network, contestId). */
  found: boolean;
  /** The contest's upstream game id, or null when there's no linkage. */
  jsonoddsId: string | null;
}

/** Resolve a contest's upstream `jsonodds_id`. Throws on a query error (the
 * caller decides how to surface it); a missing contest is `{ found:false }`. */
export async function resolveContestJsonoddsId(
  sb: SupabaseClient,
  network: string,
  contestId: string,
): Promise<ContestLinkage> {
  const { data, error } = await sb
    .from('contests')
    .select('jsonodds_id')
    .eq('network', network)
    .eq('contest_id', contestId)
    .maybeSingle();
  if (error) throw new Error(`contest lookup failed: ${error.message}`);
  if (data === null) return { found: false, jsonoddsId: null };
  const row = data as unknown as { jsonodds_id: string | null };
  return { found: true, jsonoddsId: row.jsonodds_id ?? null };
}

/** Read the current odds for one (jsonoddsId, market) and map to the public
 * shape; null when the writer holds no blend for that market. Throws on a query
 * error. */
export async function fetchMarketSnapshot(
  sb: SupabaseClient,
  network: string,
  jsonoddsId: string,
  market: OddsMarket,
): Promise<MarketOdds | null> {
  const { data, error } = await sb
    .from('current_odds')
    .select(CURRENT_ODDS_COLUMNS)
    .eq('network', network)
    .eq('jsonodds_id', jsonoddsId)
    .eq('market', market)
    .maybeSingle();
  if (error) throw new Error(`current_odds snapshot failed: ${error.message}`);
  if (data === null) return null;
  return rowToMarketOdds(data as unknown as MarketOddsRow);
}
