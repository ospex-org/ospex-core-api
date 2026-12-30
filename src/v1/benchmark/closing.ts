import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { CLOSING_LINES } from '../../lib/tables.js';
import { parseTimestampMicros } from '../utils/gameTime.js';
import { BLEND_SOURCE } from '../utils/odds.js';
import { decimalToAmerican, sidedLine } from './picks.js';
import { METHODOLOGY } from './standingsProject.js';

const { economicClvPct, marginAdjustedClvPct, devigMethod } = METHODOLOGY;

/** How a pick's grade was worked: the sentences of `METHODOLOGY` that are about one pick and its close. */
export const GRADE_METHODOLOGY = Object.freeze({ economicClvPct, marginAdjustedClvPct, devigMethod });

/** Why the numbers of a close are held back. */
const NOT_SEVERAL_BOOKMAKERS = 'not known to come from several bookmakers';

/** What a pick's ledger row holds of its close: a copy, without the source. */
export interface PickClose {
  game_id: string;
  market: string;
  closing_line: number | null;
  closing_price_decimal: number | null;
  closing_captured_at: string | null;
}

/** The `closing` of a served pick. */
export interface WireClosing {
  line: number | null;
  awayLine: number | null;
  homeLine: number | null;
  priceDecimal: number | null;
  priceAmerican: number | null;
  /** Why a stored close is without its line and its prices; null where it has them, and where no close is stored. */
  noNumberReason: string | null;
  capturedAt: string | null;
  /** Whether a close was taken, also where its numbers are held back. */
  ready: boolean;
}

/** The time of each close that is made from several bookmakers' prices, in microseconds, by market and game. */
export type BlendedCloses = ReadonlyMap<string, bigint>;

function closeKey(market: string, gameId: string): string {
  return `${market} ${gameId}`;
}

/** Reads which closes of these picks' games are made from several bookmakers' prices. */
export async function readBlendedCloses(
  sb: SupabaseClient,
  network: string,
  picks: readonly PickClose[],
): Promise<{ closes: BlendedCloses } | { error: PostgrestError }> {
  const closes = new Map<string, bigint>();
  const gameIds = [...new Set(picks.map((pick) => pick.game_id))];
  if (gameIds.length === 0) return { closes };
  const { data, error } = await sb
    .from(CLOSING_LINES)
    .select('jsonodds_id, market, value_captured_at')
    .eq('network', network)
    .eq('source', BLEND_SOURCE)
    .in('jsonodds_id', gameIds);
  if (error) return { error };
  for (const { jsonodds_id: gameId, market, value_captured_at: capturedAt } of data) {
    const micros = parseTimestampMicros(String(capturedAt));
    if (micros !== null) closes.set(closeKey(String(market), String(gameId)), micros);
  }
  return { closes };
}

/**
 * The `closing` that a pick is served with. Its line and its prices are there only where the pick's copy is of one of
 * `closes`. The two times must be equal, since a close can be taken again after the ledger has copied it.
 */
export function closingOf(pick: PickClose, closes: BlendedCloses): WireClosing {
  const { closing_line: line, closing_price_decimal: price, closing_captured_at: capturedAt } = pick;
  const isBlended = capturedAt !== null && closes.get(closeKey(pick.market, pick.game_id)) === parseTimestampMicros(capturedAt);
  const isStored = capturedAt !== null || line !== null || price !== null;
  const priceDecimal = isBlended ? price : null;
  return {
    ...sidedLine(pick.market, isBlended ? line : null),
    priceDecimal,
    priceAmerican: decimalToAmerican(priceDecimal),
    noNumberReason: isStored && !isBlended ? NOT_SEVERAL_BOOKMAKERS : null,
    capturedAt,
    ready: capturedAt !== null,
  };
}
