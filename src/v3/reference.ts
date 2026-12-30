import { logger } from '../lib/logger.js';
import { readGameOdds } from '../v1/gameOdds.js';
import { resolveTeams } from '../v1/games.js';
import { findGameByKey, GAME_KEY_COLUMN, GAME_START_COLUMN, startOf } from '../v1/utils/gameByKey.js';
import type { AnswerAt } from '../v1/utils/readAge.js';
import type { Reference, ReferenceWhy, Shown } from './wire.js';

const REFERENCE_COLUMNS = `${GAME_KEY_COLUMN}, ${GAME_START_COLUMN}, sport, home_team_id, away_team_id`;

/** The game the chain names, as the reference row must name it too: its teams and its league, unbounded and uncleaned. */
export interface NamedGame {
  home: string;
  away: string;
  league: string;
}

/** Reads a game's reference odds by its seat-3 key, for the game the chain names, as they are at the moment of the answer. */
export type ReferenceReader = (key: string, game: NamedGame) => Promise<Shown<AnswerAt<Reference>, ReferenceWhy>>;

function notShown(why: ReferenceWhy): Shown<never, ReferenceWhy> {
  return { shown: false, why };
}

/**
 * The reference reader on `network`. The games row is read by the seat-3 key alone, through the exact-key lookup, and used
 * only when its home team, away team and league equal the chain's, character for character. Its odds are the ones
 * `GET /v1/games/:gameId/odds` serves, each market's nulls kept.
 */
export function referenceReader(network: string): ReferenceReader {
  return async (key, game) => {
    try {
      const found = await findGameByKey(network, key, REFERENCE_COLUMNS);
      if (found.status === 'failed') {
        logger.warn({ err: found.message }, 'v3 reference: games row not read');
        return notShown('read-failed');
      }
      if (found.status === 'not-found') return notShown('no-row');
      const { sport, home_team_id: homeId, away_team_id: awayId } = found.row;
      if (typeof sport !== 'string' || typeof homeId !== 'string' || typeof awayId !== 'string') return notShown('read-failed');
      const teams = await resolveTeams([{ home_team_id: homeId, away_team_id: awayId }]);
      const named = teams.get(homeId)?.name === game.home && teams.get(awayId)?.name === game.away && sport === game.league;
      if (!named) return notShown('names-differ');
      const odds = await readGameOdds(network, key, startOf(found.row));
      if (!odds.ok) {
        logger.warn({ err: odds.message }, 'v3 reference: odds not read');
        return notShown('read-failed');
      }
      return { shown: true, value: odds.oddsAt };
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'v3 reference: read failed');
      return notShown('read-failed');
    }
  };
}
