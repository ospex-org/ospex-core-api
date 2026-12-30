/**
 * GET /v1/analytics/odds-history/:contestId — the first number and the standing
 * number of a contest's three markets, and how far the line of its spread and
 * its total moved between the two.
 *
 * Both are blends, made from several bookmakers' prices. A row of any other
 * source is never read, so a market without a blend is left out, whatever else
 * is stored for it. The standing number of a game to come is left out too while
 * its newest read is too old (`utils/readAge.ts`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Request, Response } from 'express';
import { loadConfig } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { getSupabase } from '../lib/supabase.js';
import type { ApiError } from '../middleware/errorHandler.js';
import { readGameStart } from './utils/gameByKey.js';
import { BLEND_SOURCE, type OddsMarket } from './utils/odds.js';
import { isHeldBack } from './utils/readAge.js';

const MARKETS: readonly OddsMarket[] = ['moneyline', 'spread', 'total'];
const FIRST_COLUMNS = 'market, line, away_odds_american, home_odds_american, captured_at';
const STANDING_COLUMNS = 'market, line, away_odds_american, home_odds_american, captured_at:poll_captured_at';
const DECIMAL_PLACES = 100_000;

interface SidedSnapshot {
  /** The earliest time among the numbers shown; null where none is. */
  capturedAt: string | null;
  moneyline?: { awayOdds: number; homeOdds: number };
  /** Both lines are named, each the negative of the other. A negative homeLine is a home favorite. */
  spread?: {
    homeLine: number;
    awayLine: number;
    awayOdds: number;
    homeOdds: number;
  };
  total?: { line: number; overOdds: number; underOdds: number };
}

interface OddsHistoryResponse {
  contestId: string;
  jsonoddsId: string;
  opener: SidedSnapshot;
  current: SidedSnapshot;
  /** Per market, and only where the opener and the current snapshot both have it. */
  lineMovement: {
    spread?: {
      home: { opened: number; current: number; moved: number };
      away: { opened: number; current: number; moved: number };
    };
    total?: { opened: number; current: number; moved: number };
  };
}

/** A blend as either table stores it: the away or over side first, the spread's line from the home side. */
interface BlendRow {
  market: string;
  line: number | null;
  away_odds_american: number | null;
  home_odds_american: number | null;
  captured_at: string;
}

/** An American price as decimal odds to five places, cut and never rounded up, so that it is not better than the price. */
function decimalOdds(american: number): number {
  const stake = Math.abs(american);
  return american > 0 ? (stake + 100) / 100 : Math.floor(((stake + 100) * DECIMAL_PLACES) / stake) / DECIMAL_PLACES;
}

/** The markets of `rows` that have a number, each line as it is stored. */
function snapshotOf(rows: readonly BlendRow[]): SidedSnapshot {
  const snapshot: SidedSnapshot = { capturedAt: null };
  for (const { market, line, away_odds_american: first, home_odds_american: second, captured_at: at } of rows) {
    if (first === null || second === null) continue;
    const [awayOdds, homeOdds] = [decimalOdds(first), decimalOdds(second)];
    if (market === 'moneyline') snapshot.moneyline = { awayOdds, homeOdds };
    else if (line === null) continue;
    else if (market === 'spread') snapshot.spread = { homeLine: line, awayLine: -line, awayOdds, homeOdds };
    else if (market === 'total') snapshot.total = { line, overOdds: awayOdds, underOdds: homeOdds };
    else continue;
    if (snapshot.capturedAt === null || Date.parse(at) < Date.parse(snapshot.capturedAt)) snapshot.capturedAt = at;
  }
  return snapshot;
}

/** Each market's first blend that has a number. Throws on a failed read. */
async function readFirst(sb: SupabaseClient, jsonoddsId: string): Promise<BlendRow[]> {
  const reads = await Promise.all(
    MARKETS.map((market) =>
      sb
        .from('odds_history')
        .select(FIRST_COLUMNS)
        .eq('jsonodds_id', jsonoddsId)
        .eq('source', BLEND_SOURCE)
        .eq('market', market)
        .not('away_odds_american', 'is', null)
        .not('home_odds_american', 'is', null)
        .order('captured_at', { ascending: true })
        .limit(1),
    ),
  );
  return reads.flatMap(({ data, error }) => {
    if (error) throw new Error(`odds_history read failed: ${error.message}`);
    return data as BlendRow[];
  });
}

/** The blends that stand on the board now, without those held back for the age of their read. Throws on a failed read. */
async function readStanding(sb: SupabaseClient, network: string, jsonoddsId: string): Promise<BlendRow[]> {
  const [start, { data, error }] = await Promise.all([
    readGameStart(network, jsonoddsId),
    sb.from('current_odds').select(STANDING_COLUMNS).eq('network', network).eq('jsonodds_id', jsonoddsId).eq('source', BLEND_SOURCE),
  ]);
  if (!start.ok) throw new Error(start.message);
  if (error) throw new Error(`current_odds read failed: ${error.message}`);
  const now = Date.now();
  return (data as BlendRow[]).filter((row) => !isHeldBack(row.captured_at, start.startsAt, now));
}

function movementOf(opener: SidedSnapshot, current: SidedSnapshot): OddsHistoryResponse['lineMovement'] {
  const moved = (opened: number, now: number): { opened: number; current: number; moved: number } => ({ opened, current: now, moved: now - opened });
  return {
    ...(opener.spread &&
      current.spread && {
        spread: { home: moved(opener.spread.homeLine, current.spread.homeLine), away: moved(opener.spread.awayLine, current.spread.awayLine) },
      }),
    ...(opener.total && current.total && { total: moved(opener.total.line, current.total.line) }),
  };
}

/** Answers a contest's first and standing numbers; a failed read is a 500, never an empty snapshot. */
export async function getOddsHistoryHandler(req: Request, res: Response): Promise<void> {
  const config = loadConfig();
  const sb = getSupabase();

  // Validate :contestId via BigInt — matches GET /v1/commitments contestId
  // parsing. Number() loses precision above 2^53.
  let contestId: bigint;
  try {
    contestId = BigInt(String(req.params['contestId'] ?? ''));
  } catch {
    res.status(400).json({
      error: 'contestId must be a non-negative integer.',
      code: 'INVALID_PARAM',
    } satisfies ApiError);
    return;
  }
  if (contestId < 0n) {
    res.status(400).json({
      error: 'contestId must be non-negative.',
      code: 'INVALID_PARAM',
    } satisfies ApiError);
    return;
  }

  // Resolve jsonodds_id from the on-chain contest. odds_history isn't
  // network-scoped (one global JSONOdds ID space), but contests are.
  const lookup = await sb
    .from('contests')
    .select('jsonodds_id')
    .eq('network', config.network)
    .eq('contest_id', contestId.toString())
    .maybeSingle();

  if (lookup.error) {
    logger.error({ err: lookup.error.message }, 'odds-history: contest lookup failed');
    res.status(500).json({
      error: 'Failed to look up contest.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
    return;
  }
  if (!lookup.data) {
    res.status(404).json({
      error: `Contest ${contestId.toString()} not found on ${config.network}.`,
      code: 'NOT_FOUND',
    } satisfies ApiError);
    return;
  }

  const jsonoddsId = lookup.data.jsonodds_id as string | null;
  if (!jsonoddsId) {
    res.status(404).json({
      error: `Contest ${contestId.toString()} has no upstream odds source (jsonodds_id is null).`,
      code: 'NOT_FOUND',
    } satisfies ApiError);
    return;
  }

  try {
    const [first, standing] = await Promise.all([readFirst(sb, jsonoddsId), readStanding(sb, config.network, jsonoddsId)]);
    const [opener, current] = [snapshotOf(first), snapshotOf(standing)];
    const body: OddsHistoryResponse = {
      contestId: contestId.toString(),
      jsonoddsId,
      opener,
      current,
      lineMovement: movementOf(opener, current),
    };
    res.status(200).json(body);
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'odds-history: snapshot query failed');
    res.status(500).json({
      error: 'Failed to fetch odds history.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
  }
}
