/**
 * GET /v1/games/:gameId/odds — the writer's latest reference numbers for one
 * game, by the game's key: the `gameId` that `GET /v1/games` serves.
 *
 * They are the same numbers, in the same shapes, that
 * `GET /v1/contests/:contestId/odds` serves for a game that has a contest. The
 * shapes come from one mapper (`rowToMarketOdds`, `utils/odds.ts`), so this
 * route, the contest route and the odds stream cannot drift apart.
 *
 * A market is `null` when the writer holds no row for it on this network.
 * Inside a market, each price and line is the stored value, or `null` when the
 * stored value is null; it is never replaced with zero.
 *
 * The key is matched exactly. It is never read as a contest id, a games-set
 * number or a slug. The `games` row decides what is known, as on
 * `GET /v1/games/:gameId`, so the two routes agree on every key: a key with no
 * `games` row on this network is a 404, whatever odds rows exist for it.
 */

import type { Request, Response } from 'express';
import { loadConfig } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { getSupabase } from '../lib/supabase.js';
import type { ApiError } from '../middleware/errorHandler.js';
import {
  CURRENT_ODDS_COLUMNS,
  rowToMarketOdds,
  type MoneylineOdds,
  type SpreadOdds,
  type TotalOdds,
} from './utils/odds.js';

const GAMES_TABLE = 'games';
const ODDS_TABLE = 'current_odds';
const KEY_COLUMN = 'jsonodds_id';
const NETWORK_COLUMN = 'network';
const GAME_READ_FAILED = 'game odds: games query failed';
const ODDS_READ_FAILED = 'game odds: current_odds query failed';

interface GameOddsResponse {
  gameId: string;
  odds: {
    moneyline: MoneylineOdds | null;
    spread: SpreadOdds | null;
    total: TotalOdds | null;
  };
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
  const sb = getSupabase();

  const gameRes = await sb
    .from(GAMES_TABLE)
    .select(KEY_COLUMN)
    .eq(NETWORK_COLUMN, network)
    .eq(KEY_COLUMN, key)
    .maybeSingle();

  if (gameRes.error) {
    logger.error({ err: gameRes.error.message, gameId: key }, GAME_READ_FAILED);
    res.status(500).json({
      error: 'Failed to fetch game.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
    return;
  }

  if (gameRes.data === null) {
    res.status(404).json({
      error: `Game not found: ${key}`,
      code: 'NOT_FOUND',
    } satisfies ApiError);
    return;
  }

  const oddsRes = await sb
    .from(ODDS_TABLE)
    .select(CURRENT_ODDS_COLUMNS)
    .eq(NETWORK_COLUMN, network)
    .eq(KEY_COLUMN, key);

  if (oddsRes.error) {
    logger.error({ err: oddsRes.error.message, gameId: key }, ODDS_READ_FAILED);
    res.status(500).json({
      error: 'Failed to fetch odds.',
      code: 'INTERNAL_ERROR',
    } satisfies ApiError);
    return;
  }

  const odds: GameOddsResponse['odds'] = { moneyline: null, spread: null, total: null };
  for (const row of oddsRes.data) {
    const shape = rowToMarketOdds(row);
    if (shape === null) continue;
    if (shape.market === 'moneyline') odds.moneyline = shape;
    else if (shape.market === 'spread') odds.spread = shape;
    else odds.total = shape;
  }

  res.status(200).json({ gameId: gameRes.data[KEY_COLUMN], odds } satisfies GameOddsResponse);
}
