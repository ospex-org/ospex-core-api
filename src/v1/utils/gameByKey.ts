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

import { getSupabase } from '../../lib/supabase.js';

/** The `games` column that holds a game's key. */
export const GAME_KEY_COLUMN = 'jsonodds_id';

const GAMES_TABLE = 'games';
const NETWORK_COLUMN = 'network';
const NULL_CHARACTER = '\u0000';

export type GameByKey =
  | { status: 'found'; row: Record<string, unknown> }
  | { status: 'not-found' }
  | { status: 'failed'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
