import { Router } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { eip712Auth, type AuthenticatedRequest } from '../middleware/eip712Auth.js';
import { refuseLegacyQuote } from '../middleware/legacyQuotes.js';
import { benchmarkRateLimit, commitmentsRateLimit, readRateLimit } from '../middleware/rateLimit.js';
import {
  deleteCommitmentHandler,
  getCommitmentByHashHandler,
  getCommitmentsHandler,
  postCommitmentHandler,
} from './commitments.js';
import {
  getContestByIdHandler,
  getContestsHandler,
} from './contests.js';
import {
  getSpeculationByIdHandler,
  getSpeculationsHandler,
} from './speculations.js';
import { getOddsHistoryHandler } from './analytics.js';
import { getCurrentOddsHandler } from './odds.js';
import { getGameByIdHandler, getGamesHandler } from './games.js';
import { getGameOddsHandler } from './gameOdds.js';
import { getTeamAliasesHandler } from './teams.js';
import { getAuthDomainHandler } from './auth.js';
import { postStreamChallengeHandler, postStreamTokenHandler } from './streamAuth.js';
import { ownStateSnapshotHandler } from './ownState/snapshot.js';
import { ownStateHealthHandler } from './ownState/health.js';
import { getOwnStateStreamHandler } from './ownState/stream.js';
import { verifyStreamToken } from '../middleware/verifyStreamToken.js';
import { getPublicConfigHandler } from './config.js';
import { getProtocolInfoHandler } from './protocol.js';
import { getMetricsHandler } from './metrics.js';
import {
  getClaimParamsHandler,
  getClaimResultHandler,
  getPositionByTxHandler,
  getPositionStatusHandler,
  getPositionsByAddressHandler,
  getPositionsRecoveryHandler,
} from './positions.js';
import { getFillsHandler } from './fills.js';
import { getStreamHandler } from './stream/handler.js';
import { getOddsStreamHandler } from './stream/oddsHandler.js';
import { getLeaderboardHandler } from './leaderboard.js';
import { getScheduleHandler } from './schedule.js';
import { getBenchmarkStandingsHandler } from './benchmark/standings.js';
import { getBenchmarkPicksHandler } from './benchmark/picks.js';
import { getBenchmarkPickHandler } from './benchmark/pick.js';
import { getBenchmarkLedgerHandler } from './benchmark/ledger.js';
import { getBenchmarkProfileHandler } from './benchmark/profile.js';
import { getBenchmarkStatsHandler } from './benchmark/stats.js';
import { benchmarkCacheKey, serveCachedBenchmark } from './benchmark/cache.js';
import { loadConfig } from '../lib/env.js';
import type { OpenReads } from '../v3/reads.js';
import { v3Handlers } from './v3Reads.js';

/**
 * Versioned public API. Endpoints migrate here in batches from
 * the legacy agent server. Each handler registers its own rate-limit /
 * auth middleware where appropriate; the router itself stays thin.
 *
 * Static / specific paths are registered before parameterized ones so
 * Express's matcher doesn't claim a static segment as a parameter (see
 * positions.ts for the same static-prefix-first discipline).
 */
export const v1Router: Router = Router();

/** The v3 reads' routes, under the read limiter: the open games and their book, one bet's preview, and one bet. */
export function v3Router(open: OpenReads): Router {
  const router = Router();
  const handlers = v3Handlers(open);
  router.get('/markets', readRateLimit, asyncHandler(handlers.markets));
  router.get('/quote', readRateLimit, asyncHandler(handlers.quote));
  router.get('/bets/:orderHash', readRateLimit, asyncHandler(handlers.bet));
  return router;
}

// ── Writes ────────────────────────────────────────────────────────────
v1Router.post(
  '/commitments',
  commitmentsRateLimit,
  refuseLegacyQuote,
  eip712Auth('OspexCommitment'),
  asyncHandler((req, res) => postCommitmentHandler(req as AuthenticatedRequest, res)),
);

v1Router.delete(
  '/commitments/:hash',
  commitmentsRateLimit,
  eip712Auth('CancelCommitment'),
  asyncHandler((req, res) => deleteCommitmentHandler(req as AuthenticatedRequest, res)),
);

// ── Reads ─────────────────────────────────────────────────────────────
// Single-row :hash lookup is mounted before the bare list route so the
// path-by-segment ordering matches how positions.ts mounts its
// static-prefix paths first. Express would resolve either order
// correctly here (no segment collision), but consistent ordering keeps
// the file readable.
v1Router.get('/commitments/:hash', readRateLimit, asyncHandler(getCommitmentByHashHandler));
v1Router.get('/commitments', readRateLimit, asyncHandler(getCommitmentsHandler));

v1Router.get('/contests', readRateLimit, asyncHandler(getContestsHandler));
v1Router.get('/contests/:contestId/odds', readRateLimit, asyncHandler(getCurrentOddsHandler));
v1Router.get('/contests/:contestId', readRateLimit, asyncHandler(getContestByIdHandler));

v1Router.get('/speculations', readRateLimit, asyncHandler(getSpeculationsHandler));
v1Router.get('/speculations/:speculationId', readRateLimit, asyncHandler(getSpeculationByIdHandler));

v1Router.get('/protocol/info', readRateLimit, (req, res) => getProtocolInfoHandler(req, res));

v1Router.get('/auth/domain', readRateLimit, (req, res) => getAuthDomainHandler(req, res));

// ── Stream-auth: EIP-712 challenge → bearer token ───────────────────
// Owner-auth handshake for the `/v1/own-state/*` surfaces. Both endpoints
// share the same rate budget as signed-write commitments — moderate cost,
// stops a bad actor from burning challenges or HMAC-grinding at request-rate.
v1Router.post('/auth/stream-challenge', commitmentsRateLimit, (req, res) =>
  postStreamChallengeHandler(req, res),
);
v1Router.post('/auth/stream-token', commitmentsRateLimit, (req, res) =>
  postStreamTokenHandler(req, res),
);

// ── Own-state: owner-auth snapshot + SSE composite stream ───────────
// Snapshot is paged owner-auth REST — `verifyStreamToken` middleware fronts
// the route, attaching `req.streamAuth.address`. `readRateLimit` is shared
// with the other GETs; an SDK does one-or-two snapshot calls per session.
v1Router.get(
  '/own-state/snapshot',
  readRateLimit,
  verifyStreamToken,
  asyncHandler(ownStateSnapshotHandler),
);

// Public indexer-lag probe for the own-state stream-health gate.
// No stream-auth — lag is a global, wallet-independent signal the market-maker
// polls at ~10s cadence; minting a bearer per poll would be pure overhead.
v1Router.get('/health/own-state', readRateLimit, asyncHandler(ownStateHealthHandler));

v1Router.get('/config/public', readRateLimit, (req, res) => getPublicConfigHandler(req, res));

// Operational metrics — process-local stream / odds / connection counters.
v1Router.get('/metrics', readRateLimit, (req, res) => getMetricsHandler(req, res));

// Bare /positions is the cursor-recovery endpoint (positions stream).
// The :address routes below stay the snapshot/history surface.
v1Router.get('/positions', readRateLimit, asyncHandler(getPositionsRecoveryHandler));
// Static-prefix tx parsers MUST come before `/positions/:address`
// so Express doesn't match `by-tx` / `claim-result` as an address.
v1Router.get('/positions/by-tx/:txHash', readRateLimit, asyncHandler(getPositionByTxHandler));
v1Router.get('/positions/claim-result/:txHash', readRateLimit, asyncHandler(getClaimResultHandler));
v1Router.get('/positions/:address/claim-params', readRateLimit, asyncHandler(getClaimParamsHandler));
v1Router.get('/positions/:address/status', readRateLimit, asyncHandler(getPositionStatusHandler));
v1Router.get('/positions/:address', readRateLimit, asyncHandler(getPositionsByAddressHandler));

// Append-only fill event stream (position_fills).
v1Router.get('/fills', readRateLimit, asyncHandler(getFillsHandler));

// ── SSE streams ───────────────────────────────────────────────────────
// Long-lived Server-Sent Events. No readRateLimit (a stream is one long
// request, not a burst); the handlers enforce a concurrent-connection cap
// instead.
//
// Odds is its own static route (latest-state: snapshot + live change/refresh,
// no cursor) and MUST be registered before `/stream/:resource` so Express
// doesn't bind `odds` as the `:resource` param.
v1Router.get('/stream/odds', (req, res) => {
  void getOddsStreamHandler(req, res);
});
// Owner-auth composite SSE. Same registration-order rule as `/stream/odds`:
// the `verifyStreamToken` middleware fronts the route, and the static `own-state`
// segment must beat `:resource`. No `readRateLimit` — long-lived SSE; the handler
// uses the concurrent-connection cap via `acquireStreamSlot`.
v1Router.get('/stream/own-state', verifyStreamToken, (req, res) =>
  getOwnStateStreamHandler(req, res),
);
// Protocol streams: live deltas + cursor catch-up + resync. `:resource` is
// validated against the stream registry (404 otherwise).
v1Router.get('/stream/:resource', (req, res) => getStreamHandler(req, res));

v1Router.get('/leaderboard', readRateLimit, asyncHandler(getLeaderboardHandler));

// ── LLM benchmark read projection ────────────────────────────────────
// Signer-free public reads over the `benchmark_*` serving tables. The anon key
// CAN read much of that schema — 073 revoked it, 082/083/086 granted it back for
// the public benchmark relations — so this projection is not what withholds the
// tables. It exists so the browser consumes one vocabulary with the metric math
// already done server-side, and so no credential goes anywhere near the front
// end. Both of those are still true; "the tables are unreadable" never was,
// after 082.
//
// Nothing is served until BENCHMARK_PUBLIC_MIN_SLATE_DATE is set: the
// publication gate is a config var rather than a database row, because
// `service_role` holds SELECT only and this service has no way to un-publish
// one. See `src/lib/env.ts`.
//
// All three go through a single-flight, short-TTL memo and a tighter rate
// budget than the other reads: they are the only endpoints here that fan out
// across several relations and then project over every score row in the
// window. See `benchmark/cache.ts` for why single-flight is the half that
// matters and why nothing but a 200 is ever stored.
v1Router.get(
  '/benchmark/standings',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('standings', req, loadConfig()),
      req,
      res,
      getBenchmarkStandingsHandler,
    ),
  ),
);
v1Router.get(
  '/benchmark/picks',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('picks', req, loadConfig()),
      req,
      res,
      getBenchmarkPicksHandler,
    ),
  ),
);
// One pick in full, keyed entirely by PATH params. Cached like its siblings —
// the memo's key now encodes route params as well as query params, because this
// is the first benchmark endpoint whose identity lives there and a key that
// omitted it would serve one pick's body for another's request.
v1Router.get(
  '/benchmark/pick/:participantId/:gameId/:market',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('pick', req, loadConfig()),
      req,
      res,
      getBenchmarkPickHandler,
    ),
  ),
);
// A filtered, keyset-paged walk of the published ledger, with an opt-in exact
// count. A filter is REQUIRED rather than merely encouraged: the view ranks over
// the whole live set before any limit applies, so an unanchored read is a 3.2s
// statement timeout, measured. See `benchmark/ledger.ts` for the filter table
// and for why a fast-today filter like `market` is still refused on its own.
v1Router.get(
  '/benchmark/ledger',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('ledger', req, loadConfig()),
      req,
      res,
      getBenchmarkLedgerHandler,
    ),
  ),
);
// One model arm's profile. Shares `assembleStandings` with /benchmark/standings,
// so its unfiltered figures ARE the standings figures rather than a second
// derivation of them - #72's "exact all/all parity". It publishes no rank: an
// order is a ranking, and so is a position on a single arm's own page.
v1Router.get(
  '/benchmark/profile/:participantId',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('profile', req, loadConfig()),
      req,
      res,
      getBenchmarkProfileHandler,
    ),
  ),
);
v1Router.get(
  '/benchmark/stats',
  benchmarkRateLimit,
  asyncHandler((req, res) =>
    serveCachedBenchmark(
      benchmarkCacheKey('stats', req, loadConfig()),
      req,
      res,
      getBenchmarkStatsHandler,
    ),
  ),
);

v1Router.get('/schedule', readRateLimit, asyncHandler(getScheduleHandler));

v1Router.get('/games', readRateLimit, asyncHandler(getGamesHandler));
v1Router.get('/games/:gameId/odds', readRateLimit, asyncHandler(getGameOddsHandler));
v1Router.get('/games/:gameId', readRateLimit, asyncHandler(getGameByIdHandler));

v1Router.get('/teams/aliases', readRateLimit, asyncHandler(getTeamAliasesHandler));

v1Router.get('/analytics/odds-history/:contestId', readRateLimit, asyncHandler(getOddsHistoryHandler));
