/**
 * GET /v1/games/:gameId/odds — the writer's latest reference numbers for one
 * game, by the game's key: the `gameId` that `GET /v1/games` serves.
 *
 * They are the same numbers, in the same shapes, that
 * `GET /v1/contests/:contestId/odds` serves for a game that has a contest. The
 * shapes come from one mapper (`rowToMarketOdds`, `utils/odds.ts`), so this
 * route, the contest route and the odds stream cannot drift apart.
 *
 * A market is `null` when the writer holds no blend for it on this network.
 * Inside a market, each price and line is the stored value, or `null` when the
 * stored value is null; it is never replaced with zero.
 *
 * The key is matched exactly. It is never read as a contest id, a games-set
 * number or a slug. The `games` row decides what is known, read through the
 * same lookup as on `GET /v1/games/:gameId` (`findGameByKey`,
 * `utils/gameByKey.ts`), so the two routes agree on every key: a key with no
 * `games` row on this network is a 404, whatever odds rows exist for it.
 */

import type { Request, Response } from 'express';
import { loadConfig } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { getSupabase } from '../lib/supabase.js';
import type { ApiError } from '../middleware/errorHandler.js';
import { findGameByKey, GAME_KEY_COLUMN, GAME_START_COLUMN, startOf } from './utils/gameByKey.js';
import {
  CURRENT_ODDS_COLUMNS,
  rowToMarketOdds,
  type MoneylineOdds,
  type SpreadOdds,
  type TotalOdds,
} from './utils/odds.js';
import { servedAt, type AnswerAt } from './utils/readAge.js';

const ODDS_TABLE = 'current_odds';
const NETWORK_COLUMN = 'network';
const GAME_READ_FAILED = 'game odds: games query failed';
const ODDS_READ_FAILED = 'game odds: current_odds query failed';

/** A game's latest reference odds, a market null where the games data holds no row for it. */
export interface GameOdds {
  moneyline: MoneylineOdds | null;
  spread: SpreadOdds | null;
  total: TotalOdds | null;
}

interface GameOddsResponse {
  gameId: string;
  odds: GameOdds;
}

/**
 * The `current_odds` rows of the game keyed `key` on `network`, as the three markets' shapes at the moment of the answer;
 * or the read's failure. `startsAt` is the game's start, null where it is not known: a market of a game to come has no
 * number while its newest read is too old.
 */
export async function readGameOdds(
  network: string,
  key: string,
  startsAt: string | null,
): Promise<{ ok: true; oddsAt: AnswerAt<GameOdds> } | { ok: false; message: string }> {
  const oddsRes = await getSupabase()
    .from(ODDS_TABLE)
    .select(CURRENT_ODDS_COLUMNS)
    .eq(NETWORK_COLUMN, network)
    .eq(GAME_KEY_COLUMN, key);
  if (oddsRes.error) return { ok: false, message: oddsRes.error.message };
  const stored = oddsRes.data.flatMap((row) => rowToMarketOdds(row) ?? []);
  const oddsAt = (now: number): GameOdds => {
    const odds: GameOdds = { moneyline: null, spread: null, total: null };
    for (const market of stored) {
      const shape = servedAt(market, startsAt, now);
      if (shape.market === 'moneyline') odds.moneyline = shape;
      else if (shape.market === 'spread') odds.spread = shape;
      else odds.total = shape;
    }
    return odds;
  };
  return { ok: true, oddsAt };
}

/**
 * Answers one game's odds by its key. Reads the `games` row first, then that
 * game's `current_odds` rows; a failed read is a 500, never an answer of nulls.
 */
export async function getGameOddsHandler(req: Request, res: Response): Promise<void> {
  const key = req.params.gameId;
  if (typeof key !== 'string' || key === '') {
    res.status(400).json({
      error: 'gameId is required.',
      code: 'INVALID_PARAM',
    } satisfies ApiError);
    return;
  }

  const { network } = loadConfig();
  const game = await findGameByKey(network, key, `${GAME_KEY_COLUMN}, ${GAME_START_COLUMN}`);

  if (game.status === 'failed') {
    logger.error({ err: game.message, gameId: key }, GAME_READ_FAILED);
    res.status(500).json({
      error: 'Failed to fetch game.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
    return;
  }

  if (game.status === 'not-found') {
    res.status(404).json({
      error: `Game not found: ${key}`,
      code: 'NOT_FOUND',
    } satisfies ApiError);
    return;
  }

  const read = await readGameOdds(network, key, startOf(game.row));

  if (!read.ok) {
    logger.error({ err: read.message, gameId: key }, ODDS_READ_FAILED);
    res.status(500).json({
      error: 'Failed to fetch odds.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
    return;
  }

  res.status(200).json({ gameId: key, odds: read.oddsAt(Date.now()) } satisfies GameOddsResponse);
}
