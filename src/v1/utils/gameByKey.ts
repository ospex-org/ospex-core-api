/**
 * One game's `games` row, by the game's key: the `gameId` that `GET /v1/games`
 * serves. `GET /v1/games/:gameId` and `GET /v1/games/:gameId/odds` both read
 * the row here, so the two routes answer every key alike.
 *
 * A key answers only for itself:
 *
 * - A key holding a null character is not found, and nothing is read for it.
 *   No stored key holds one: a key is stored as Postgres text, which does not
 *   accept that character.
 * - A row is found only when its stored key equals the requested key exactly,
 *   character for character. A row handed back for any other key is not
 *   found, whichever layer read the requested key as another.
 *
 * Either way the caller answers as it does for an unknown key.
 */

import { isRecord } from '../../lib/guards.js';
import { getSupabase } from '../../lib/supabase.js';

/** The `games` column that holds a game's key. */
export const GAME_KEY_COLUMN = 'jsonodds_id';

/**
 * The `games` column that holds the start up to which the writer reads a game's
 * numbers. `matchTime` on `GET /v1/games` can be earlier.
 */
export const GAME_START_COLUMN = 'match_time';

const GAMES_TABLE = 'games';
const NETWORK_COLUMN = 'network';
const NULL_CHARACTER = '\u0000';

export type GameByKey =
  | { status: 'found'; row: Record<string, unknown> }
  | { status: 'not-found' }
  | { status: 'failed'; message: string };

/**
 * Reads the `games` row on `network` whose key is `key`, selecting `columns`.
 * `columns` must include the key column: a row without it is not found.
 */
export async function findGameByKey(network: string, key: string, columns: string): Promise<GameByKey> {
  if (key.includes(NULL_CHARACTER)) return { status: 'not-found' };

  const result = await getSupabase()
    .from(GAMES_TABLE)
    .select(columns)
    .eq(NETWORK_COLUMN, network)
    .eq(GAME_KEY_COLUMN, key)
    .maybeSingle();

  if (result.error) return { status: 'failed', message: result.error.message };

  const row: unknown = result.data;
  if (!isRecord(row) || row[GAME_KEY_COLUMN] !== key) return { status: 'not-found' };
  return { status: 'found', row };
}

/** The start in a `games` row that was read with {@link GAME_START_COLUMN}; null where it holds none. */
export function startOf(row: Record<string, unknown>): string | null {
  const start = row[GAME_START_COLUMN];
  return typeof start === 'string' ? start : null;
}

/** When the game whose key is `key` starts, null where no row says it; or the read's failure. */
export async function readGameStart(network: string, key: string): Promise<{ ok: true; startsAt: string | null } | { ok: false; message: string }> {
  const game = await findGameByKey(network, key, `${GAME_KEY_COLUMN}, ${GAME_START_COLUMN}`);
  if (game.status === 'failed') return { ok: false, message: `games start read failed: ${game.message}` };
  return { ok: true, startsAt: game.status === 'found' ? startOf(game.row) : null };
}
