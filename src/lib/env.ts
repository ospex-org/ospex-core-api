import { isAddress } from 'ethers';
import { logger } from './logger.js';
import type { ScorerAddresses } from './speculation.js';

export type Network = 'polygon' | 'amoy';
export type ChainId = 137 | 80002;

/**
 * The four published CLV figures, as selector strings. `<metric>.<clustering>`:
 * the metric is economic (vig-in entry vs no-vig close) or margin-adjusted
 * (de-vigged entry vs the same close), and the clustering is per-pick or the
 * scorer's primary equal-weight-per-game aggregate.
 */
export const HEADLINE_BASES = [
  'marginAdjusted.gameLevel',
  'marginAdjusted.perPick',
  'economic.gameLevel',
  'economic.perPick',
] as const;
export type HeadlineBasis = (typeof HEADLINE_BASES)[number];

export function isHeadlineBasis(value: string): value is HeadlineBasis {
  return (HEADLINE_BASES as readonly string[]).includes(value);
}

/**
 * Required vars are validated at boot and always present on Config.
 *
 * Optional vars are reserved for endpoints that haven't migrated yet.
 * They're format-validated when set, but absence is allowed so the
 * scaffold can boot in environments that don't yet have those secrets.
 * Consumers must check presence at use site (or upgrade them to
 * required as they land).
 *
 * `matchingModuleAddress` and `scorers` are jointly required for any
 * endpoint that verifies / persists EIP-712 commitments — see
 * `eip712Auth` and `postCommitmentHandler`.
 */
export interface Config {
  port: number;
  nodeEnv: string;
  network: Network;
  chainId: ChainId;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  supabaseAnonKey?: string;
  alchemyRpcUrl?: string;
  matchingModuleAddress?: string;
  positionModuleAddress?: string;
  /**
   * The deployed `SpeculationModule`, read ONLY for its `i_voidCooldown`
   * immutable (`src/lib/voidCooldown.ts`, `#79`). Absent ⇒ a `verified`
   * contest is never reported as settlement work, i.e. exactly the behaviour
   * before #79 — the term is refused rather than guessed.
   */
  speculationModuleAddress?: string;
  scorers?: ScorerAddresses;
  /** SSE concurrent-connection caps. Absent ⇒ the stream module's defaults apply. */
  maxStreamConnectionsTotal?: number | undefined;
  maxStreamConnectionsPerIp?: number | undefined;
  /** Per-IP slots reserved for owner-auth (own-state) streams. Absent ⇒ the stream module's default. */
  reservedStreamConnectionsPerIpOwner?: number | undefined;
  /**
   * Public hidden-row (`book_visible=false`) redaction switch — short-lived
   * rollout/rollback guard. Default `true` (redaction enforced). Set `false`
   * ONLY to revert behavior during a deploy window; the flag is slated for
   * removal entirely once the redaction rollout has soaked.
   */
  redactHiddenPublic: boolean;
  /**
   * Stream-auth secrets + config — optional. Endpoints check at use site
   * (mirrors `matchingModuleAddress`) and 503 NOT_READY if missing, so the API
   * boots cleanly even before the stream-auth feature is wired.
   *
   * `streamAuthHmacSecret`: HMAC-SHA256 secret used to sign + verify bearer
   * tokens minted by POST /v1/auth/stream-token. Must be ≥ 32 bytes of entropy.
   *
   * `streamAuthAudience`: the canonical host string the SDK derives from its
   * baseUrl. Bound into both the challenge typed-data and the issued token, so
   * a token minted for deployment A cannot be replayed against deployment B.
   */
  streamAuthHmacSecret?: string;
  streamAuthAudience?: string;
  /** Stream-challenge TTL (seconds). Default 180 (3 min); bounded to 2–5 min. */
  streamChallengeTtlSec: number;
  /** Stream-token TTL (seconds). Default 900 (15 min); bounded to 1–30 min. */
  streamTokenTtlSec: number;
  /**
   * Per-page commitments cap for `GET /v1/own-state/snapshot`.
   * Default 5000. Boot-fatal outside [100, 50000] — too small breaks paged
   * cold start, too large defeats the cap's purpose (bounded response time).
   */
  ownStateSnapshotMaxCommitments: number;
  /**
   * Deploy provenance — injected by Heroku's dyno-metadata labs features. All
   * optional: absent in local dev and until the features are enabled. Surfaced
   * (read-only) by `GET /v1/protocol/info` so a client can point at the exact
   * public commit the running service was built from. These are build
   * identifiers, not secrets.
   *
   * `herokuBuildCommit` (`HEROKU_BUILD_COMMIT`, from the `runtime-dyno-build-
   * metadata` feature) is the current, correct git SHA of the built slug.
   * `herokuSlugCommit` (`HEROKU_SLUG_COMMIT`, from the older `runtime-dyno-
   * metadata` feature) is DEPRECATED by Heroku and can reflect the previously
   * running slug — kept only as a labeled fallback. Prefer the build commit.
   * This service deploys via GitHub integration, so either SHA resolves to a
   * real commit on the public repo. `herokuReleaseVersion` /
   * `herokuReleaseCreatedAt` come from `runtime-dyno-metadata` (not deprecated).
   */
  /**
   * Benchmark read projection - the PUBLICATION gate.
   *
   * `BENCHMARK_PUBLIC_MIN_SLATE_DATE` (`YYYY-MM-DD`). A benchmark cohort is
   * served publicly only when its `slate_date` is on or after this date.
   * **Absent means NOTHING is served** - the three `/v1/benchmark/*` endpoints
   * answer 200 with empty collections rather than 404, so the front end's
   * empty-state doctrine renders nothing and no CLV reaches a public page by
   * default.
   *
   * This is the operator's single publication lever, and it lives here rather
   * than in the database for two measured reasons. Every scored row on
   * production today carries `label = SMOKE_V0_NOT_A_COHORT`, and the scorer
   * that wrote them prints "this data must never appear on a leaderboard" -
   * so a default-open endpoint publishes exactly the data the artifact
   * forbids. And core-api holds `service_role`, which migration 074 reduced to
   * SELECT on every `benchmark_*` relation: there is no un-publish available
   * to this service, so the only instant OFF switch is one that never needed a
   * write. `heroku config:unset BENCHMARK_PUBLIC_MIN_SLATE_DATE` is that
   * switch.
   *
   * It is a publication gate on public evidence, not convenience tooling, so
   * `.claude/rules/advisory-tooling.md` does not argue against it blocking -
   * that rule's allowed-to-block list is exactly authorization and
   * target-freeze checks.
   *
   * Distinct from the RANKING gate, which stays in the database
   * (`benchmark_scoring_runs.ranking_allowed`, absent or false => the payload
   * says ranking is withheld and the front end prints no rank column). Two
   * different questions: may this cohort be shown at all, and may it be
   * ordered.
   */
  benchmarkPublicMinSlateDate?: string;
  /**
   * How many eligible cohort-days the standings aggregate spans, most recent
   * first. Default 60. Boot-fatal outside [1, 400].
   *
   * A bound rather than a cap on rows: a window is a NAMEABLE population ("the
   * last 60 cohort-days", echoed in the payload) while a row cap would serve a
   * mean over an arbitrary prefix, which is not that participant's mean and
   * bites unevenly across arms. Measured 2026-08-24: a scored cohort-day is
   * ~216 score rows (~300 on a full 15-game slate) and PostgREST caps a
   * response at 1000, so 60 days is ~13k rows / ~14 requests / ~20 MiB of
   * heap on the single Basic web dyno.
   */
  /**
   * Which of the four published CLV figures the standings payload names as its
   * `headline`. One of `marginAdjusted.gameLevel` (default),
   * `marginAdjusted.perPick`, `economic.gameLevel`, `economic.perPick`.
   * Boot-fatal on anything else.
   *
   * ALL FOUR are always served - `project_benchmark.md` forbids publishing one
   * CLV variant alone, and this setting does not change that. It names which
   * one the front end renders large, so the choice is an operator config
   * change rather than a deploy.
   *
   * The default is margin-adjusted for a measured reason. Economic CLV prices
   * the vig-in entry against the no-vig close, so it is negative for every arm
   * by construction: over the nine cohorts on production 2026-08-24 the four
   * model arms read -1.63 / -1.92 / -2.39 / -3.29 with beat rates 19-33%.
   * Margin-adjusted prices the DE-VIGGED entry against the same close - "how
   * would this forecast have done with no vig" - and reads +1.99 / +1.68 /
   * +1.20 / +0.27 with beat rates 48-72%. The ordering is identical under both,
   * so this removes a constant rather than flattering anyone. Two independent
   * checks that 50% is the break-even line for the margin-adjusted beat rate:
   * the two coin-flip baselines (`baseline-away-ml`, `baseline-home-ml`) sit at
   * exactly 50.0000%, and the front-end mockup draws its dashed baseline there.
   *
   * `gameLevel` rather than `perPick` because that is the scorer's own primary
   * clustering (equal weight per game, so a game that drew four picks does not
   * outvote three single-pick games).
   */
  benchmarkHeadlineBasis: HeadlineBasis;
  benchmarkStandingsWindowDays: number;
  /**
   * Age past which `GET /v1/benchmark/stats` stops serving its counters.
   * Default 172800 (48h). Boot-fatal outside [3600, 2592000].
   *
   * `benchmark_site_stats` is append-only snapshots written by a publisher on
   * another box, and the front end labels the numbers `filled - last 24h` and
   * `matched - last 24h` verbatim. A publisher that dies over a weekend would
   * otherwise render a three-day-old row under a "last 24h" label: a false
   * public statement about money, with nothing looking wrong. Past the bound
   * the counters are null and `stale` is true.
   */
  benchmarkStatsMaxAgeSeconds: number;
  /**
   * Origin a take link may point at (`MCP_TAKE_LINK_BASE_URL`). Default
   * `https://ospex.org`. No route or tool of this service builds one.
   *
   * An origin only: scheme and host, no path and no trailing slash. `https`,
   * or `http` for a loopback host so a page under development can be linked
   * to. Boot-fatal on anything else: a link is something a person is asked to
   * open with their wallet, so a typo here must not start.
   */
  mcpTakeLinkBaseUrl: string;
  /**
   * The courier's address (`COURIER_URL`): an https origin, never logged. The v3 tools and routes read the book and the
   * orders' records there; without it they answer that they are not configured. A value that is not an https origin is
   * refused, named but not logged, and the service starts without it.
   */
  courierUrl?: string;
  herokuBuildCommit?: string;
  herokuSlugCommit?: string;
  herokuReleaseVersion?: string;
  herokuReleaseCreatedAt?: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    logger.fatal({ var: name }, 'Missing required environment variable');
    process.exit(1);
  }
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Read the first env var that's set, in priority order. Logs a deprecation
 * warning if a non-canonical name is used so operators can migrate.
 */
function aliasedEnv(canonical: string, ...legacy: string[]): string | undefined {
  const value = optionalEnv(canonical);
  if (value !== undefined) return value;
  for (const name of legacy) {
    const v = optionalEnv(name);
    if (v !== undefined) {
      logger.warn(
        { used: name, canonical },
        'env var alias used — set the canonical name and remove the alias',
      );
      return v;
    }
  }
  return undefined;
}

function validateAddress(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!isAddress(value)) {
    logger.fatal({ var: name, value }, `${name} is set but is not a valid Ethereum address`);
    process.exit(1);
  }
  return value;
}

function optionalAddressEnv(name: string): string | undefined {
  return validateAddress(name, optionalEnv(name));
}

/**
 * Optional positive-integer env var. Returns undefined when unset (caller falls
 * back to a default); fails loud at boot when set to a non-positive / non-integer
 * value, so a typo can't silently disable a cap.
 */
function optionalPositiveIntEnv(name: string): number | undefined {
  const raw = optionalEnv(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    logger.fatal({ var: name, value: raw }, `${name} must be a positive integer`);
    process.exit(1);
  }
  return n;
}

/**
 * Optional non-negative-integer env var (accepts 0; rejects negatives /
 * non-integers). Used for RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER, where `0` is
 * the documented "disable the reserve / original single shared pool" setting that
 * the acquire logic clamps for (see `src/v1/stream/connections.ts`); the per-IP
 * and total caps stay {@link optionalPositiveIntEnv} (a 0 there would block every
 * connection). Returns undefined when unset (caller falls back to a default).
 */
function optionalNonNegativeIntEnv(name: string): number | undefined {
  const raw = optionalEnv(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    logger.fatal({ var: name, value: raw }, `${name} must be a non-negative integer`);
    process.exit(1);
  }
  return n;
}

/**
 * Boolean env var with a fixed default. Accepts `true|false|1|0` (case-insensitive);
 * any other value is a boot-time fatal so a typo can't silently flip a security gate.
 */
function parseBoolEnv(name: string, defaultValue: boolean): boolean {
  const raw = optionalEnv(name);
  if (raw === undefined) return defaultValue;
  const s = raw.toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  logger.fatal({ var: name, value: raw }, `${name} must be true|false|1|0`);
  process.exit(1);
}

export const DEFAULT_TAKE_LINK_BASE_URL = 'https://ospex.org';

const HTTPS_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

/**
 * True when a URL's host parses and every label of it has a character in it and neither starts nor ends with a hyphen.
 * The origin patterns fix the shape; the URL parser settles what they cannot, such as a port past 65535.
 */
function isWellFormedHost(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.hostname.split('.').every((label) => label !== '' && !label.startsWith('-') && !label.endsWith('-'));
}

/**
 * True for an origin a take link may be built on: scheme and host, an optional
 * port, and nothing after it. No path, query, fragment, credentials or
 * trailing slash, so appending `/take/...` cannot land anywhere unexpected.
 */
export function isTakeLinkOrigin(value: string): boolean {
  if (!HTTPS_ORIGIN.test(value) && !LOOPBACK_ORIGIN.test(value)) return false;
  return isWellFormedHost(value);
}

/** True for an address the courier may be read at: an https origin with no path, query, credentials or trailing slash. */
export function isCourierOrigin(value: string): boolean {
  return HTTPS_ORIGIN.test(value) && isWellFormedHost(value);
}

let cached: Config | undefined;

export function loadConfig(): Config {
  if (cached) return cached;

  const port = Number(process.env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    logger.fatal({ value: process.env.PORT }, 'PORT must be an integer between 1 and 65535');
    process.exit(1);
  }

  const nodeEnv = process.env.NODE_ENV ?? 'development';

  const rawNetwork = (process.env.NETWORK ?? 'polygon').toLowerCase();
  if (rawNetwork !== 'polygon' && rawNetwork !== 'amoy') {
    logger.fatal({ network: rawNetwork }, 'NETWORK must be "polygon" or "amoy"');
    process.exit(1);
  }
  const network = rawNetwork as Network;
  const chainId: ChainId = network === 'polygon' ? 137 : 80002;

  const supabaseUrl = requireEnv('SUPABASE_URL');
  const supabaseServiceRoleKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  const supabaseAnonKey = optionalEnv('SUPABASE_ANON_KEY');

  const alchemyRpcUrl = optionalEnv('ALCHEMY_RPC_URL');
  const matchingModuleAddress = optionalAddressEnv('MATCHING_MODULE_ADDRESS');
  const positionModuleAddress = optionalAddressEnv('POSITION_MODULE_ADDRESS');
  const speculationModuleAddress = optionalAddressEnv('SPECULATION_MODULE_ADDRESS');

  // Deploy provenance from Heroku dyno-metadata features (optional; see Config).
  const herokuBuildCommit = optionalEnv('HEROKU_BUILD_COMMIT');
  const herokuSlugCommit = optionalEnv('HEROKU_SLUG_COMMIT');
  const herokuReleaseVersion = optionalEnv('HEROKU_RELEASE_VERSION');
  const herokuReleaseCreatedAt = optionalEnv('HEROKU_RELEASE_CREATED_AT');

  // Scorer addresses — accept the canonical name first, fall back to the
  // legacy name so a copied-over deployment env still works.
  const scorerMoneyline = validateAddress(
    'SCORER_MONEYLINE_ADDRESS',
    aliasedEnv('SCORER_MONEYLINE_ADDRESS', 'MONEYLINE_SCORER_ADDRESS'),
  );
  const scorerSpread = validateAddress(
    'SCORER_SPREAD_ADDRESS',
    aliasedEnv('SCORER_SPREAD_ADDRESS', 'SPREAD_SCORER_ADDRESS'),
  );
  const scorerTotal = validateAddress(
    'SCORER_TOTAL_ADDRESS',
    aliasedEnv('SCORER_TOTAL_ADDRESS', 'TOTAL_SCORER_ADDRESS'),
  );

  // Scorers are an all-or-nothing bundle. Partial config is almost
  // certainly a misconfiguration, not "we deliberately set one of
  // three" — fail loud.
  let scorers: ScorerAddresses | undefined;
  const setCount = [scorerMoneyline, scorerSpread, scorerTotal].filter((v) => v !== undefined).length;
  if (setCount === 3) {
    scorers = {
      moneyline: scorerMoneyline as string,
      spread: scorerSpread as string,
      total: scorerTotal as string,
    };
  } else if (setCount !== 0) {
    logger.fatal(
      { moneyline: !!scorerMoneyline, spread: !!scorerSpread, total: !!scorerTotal },
      'SCORER_*_ADDRESS env vars must all be set together (or all unset)',
    );
    process.exit(1);
  }

  // SSE connection caps — optional; the stream module owns the defaults, so an
  // unset var leaves the cap at its default rather than overriding it.
  const maxStreamConnectionsTotal = optionalPositiveIntEnv('MAX_STREAM_CONNECTIONS_TOTAL');
  const maxStreamConnectionsPerIp = optionalPositiveIntEnv('MAX_STREAM_CONNECTIONS_PER_IP');
  // Per-IP owner-auth reserve. `0` is a valid, documented setting — the original
  // single shared pool (anonymous + own-state share the full per-IP cap; the
  // acquire clamp in `src/v1/stream/connections.ts` treats 0 as no reserve), so it
  // parses through the NON-negative helper (negatives / non-integers still fatal).
  // Unset leaves it at the stream module's DEFAULT_RESERVED_PER_IP_OWNER.
  const reservedStreamConnectionsPerIpOwner = optionalNonNegativeIntEnv(
    'RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER',
  );

  // Public hidden-row redaction. Default ON; flip to false only as a deploy-window
  // rollback (see Config.redactHiddenPublic docstring).
  const redactHiddenPublic = parseBoolEnv('REDACT_HIDDEN_PUBLIC', true);
  logger.info({ redactHiddenPublic }, 'env: REDACT_HIDDEN_PUBLIC');

  // Stream-auth. Secret + audience are optional at boot (handlers 503 if
  // unset) so the server boots cleanly in environments where stream-auth isn't
  // yet wired. A set-but-too-short secret fails loud — a 16-char secret is a
  // misconfiguration we want to surface, not a quiet weakening.
  const streamAuthHmacSecret = optionalEnv('STREAM_AUTH_HMAC_SECRET');
  if (streamAuthHmacSecret !== undefined && streamAuthHmacSecret.length < 32) {
    logger.fatal(
      { length: streamAuthHmacSecret.length },
      'STREAM_AUTH_HMAC_SECRET must be at least 32 characters of entropy',
    );
    process.exit(1);
  }
  const streamAuthAudience = optionalEnv('STREAM_AUTH_AUDIENCE');
  // TTL bounds: challenge 2–5 min, plus a sane 60s–30min envelope for the
  // token. Boot-fatal — silent clamping would hide an operator typo that
  // weakens the security boundary (e.g. a "1d" token TTL).
  const streamChallengeTtlSec = optionalPositiveIntEnv('STREAM_CHALLENGE_TTL_SECONDS') ?? 180;
  if (streamChallengeTtlSec < 120 || streamChallengeTtlSec > 300) {
    logger.fatal(
      { value: streamChallengeTtlSec },
      'STREAM_CHALLENGE_TTL_SECONDS must be between 120 and 300 (2–5 min)',
    );
    process.exit(1);
  }
  const streamTokenTtlSec = optionalPositiveIntEnv('STREAM_TOKEN_TTL_SECONDS') ?? 900;
  if (streamTokenTtlSec < 60 || streamTokenTtlSec > 1800) {
    logger.fatal(
      { value: streamTokenTtlSec },
      'STREAM_TOKEN_TTL_SECONDS must be between 60 and 1800 (1 min – 30 min)',
    );
    process.exit(1);
  }
  const ownStateSnapshotMaxCommitments =
    optionalPositiveIntEnv('OWN_STATE_SNAPSHOT_MAX_COMMITMENTS') ?? 5000;
  if (
    ownStateSnapshotMaxCommitments < 100 ||
    ownStateSnapshotMaxCommitments > 50_000
  ) {
    logger.fatal(
      { value: ownStateSnapshotMaxCommitments },
      'OWN_STATE_SNAPSHOT_MAX_COMMITMENTS must be between 100 and 50000',
    );
    process.exit(1);
  }
  logger.info(
    {
      streamAuthHmacSecret: streamAuthHmacSecret !== undefined ? 'set' : 'unset',
      streamAuthAudience: streamAuthAudience ?? 'unset',
      streamChallengeTtlSec,
      streamTokenTtlSec,
    },
    'env: stream-auth',
  );

  // Benchmark read projection. The publication gate is a DATE, deliberately:
  // an allowlist of cohort ids would need editing every night, while the
  // operator's real intent ("everything from the day I froze the prompt
  // onward") is a threshold. Validated for shape AND for being a real
  // calendar date - `2026-02-30` matches the shape and would silently admit or
  // exclude a day nobody meant.
  const benchmarkPublicMinSlateDate = optionalEnv('BENCHMARK_PUBLIC_MIN_SLATE_DATE');
  if (benchmarkPublicMinSlateDate !== undefined) {
    const asUtc = new Date(`${benchmarkPublicMinSlateDate}T00:00:00Z`);
    const roundTrips =
      /^\d{4}-\d{2}-\d{2}$/.test(benchmarkPublicMinSlateDate) &&
      !Number.isNaN(asUtc.getTime()) &&
      asUtc.toISOString().slice(0, 10) === benchmarkPublicMinSlateDate;
    if (!roundTrips) {
      logger.fatal(
        { var: 'BENCHMARK_PUBLIC_MIN_SLATE_DATE', value: benchmarkPublicMinSlateDate },
        'BENCHMARK_PUBLIC_MIN_SLATE_DATE must be a real calendar date in YYYY-MM-DD form',
      );
      process.exit(1);
    }
  }
  logger.info(
    { benchmarkPublicMinSlateDate: benchmarkPublicMinSlateDate ?? 'unset (nothing published)' },
    'env: benchmark publication gate',
  );

  const headlineRaw = optionalEnv('BENCHMARK_HEADLINE_BASIS');
  if (headlineRaw !== undefined && !isHeadlineBasis(headlineRaw)) {
    logger.fatal(
      { var: 'BENCHMARK_HEADLINE_BASIS', value: headlineRaw, allowed: HEADLINE_BASES },
      `BENCHMARK_HEADLINE_BASIS must be one of: ${HEADLINE_BASES.join(', ')}`,
    );
    process.exit(1);
  }
  const benchmarkHeadlineBasis: HeadlineBasis = headlineRaw ?? 'marginAdjusted.gameLevel';

  const benchmarkStandingsWindowDays =
    optionalPositiveIntEnv('BENCHMARK_STANDINGS_WINDOW_DAYS') ?? 60;
  if (benchmarkStandingsWindowDays > 400) {
    logger.fatal(
      { value: benchmarkStandingsWindowDays },
      'BENCHMARK_STANDINGS_WINDOW_DAYS must be between 1 and 400',
    );
    process.exit(1);
  }
  const benchmarkStatsMaxAgeSeconds =
    optionalPositiveIntEnv('BENCHMARK_STATS_MAX_AGE_SECONDS') ?? 172_800;
  if (benchmarkStatsMaxAgeSeconds < 3600 || benchmarkStatsMaxAgeSeconds > 2_592_000) {
    logger.fatal(
      { value: benchmarkStatsMaxAgeSeconds },
      'BENCHMARK_STATS_MAX_AGE_SECONDS must be between 3600 (1h) and 2592000 (30d)',
    );
    process.exit(1);
  }

  const mcpTakeLinkBaseUrl = optionalEnv('MCP_TAKE_LINK_BASE_URL') ?? DEFAULT_TAKE_LINK_BASE_URL;
  if (!isTakeLinkOrigin(mcpTakeLinkBaseUrl)) {
    // The value is not logged. One shape this refuses is a URL carrying a
    // name and password, and the operator who set it can read it.
    logger.fatal(
      { var: 'MCP_TAKE_LINK_BASE_URL' },
      'MCP_TAKE_LINK_BASE_URL must be an origin with no path: https://host, or http:// for localhost',
    );
    process.exit(1);
  }

  let courierUrl = optionalEnv('COURIER_URL');
  if (courierUrl !== undefined && !isCourierOrigin(courierUrl)) {
    logger.error({ var: 'COURIER_URL' }, 'COURIER_URL must be an https origin with no path; the v3 tools start not configured');
    courierUrl = undefined;
  }

  cached = {
    port,
    nodeEnv,
    network,
    chainId,
    supabaseUrl,
    supabaseServiceRoleKey,
    redactHiddenPublic,
    streamChallengeTtlSec,
    streamTokenTtlSec,
    ownStateSnapshotMaxCommitments,
    benchmarkHeadlineBasis,
    benchmarkStandingsWindowDays,
    benchmarkStatsMaxAgeSeconds,
    mcpTakeLinkBaseUrl,
    ...(supabaseAnonKey !== undefined ? { supabaseAnonKey } : {}),
    ...(benchmarkPublicMinSlateDate !== undefined ? { benchmarkPublicMinSlateDate } : {}),
    ...(alchemyRpcUrl !== undefined ? { alchemyRpcUrl } : {}),
    ...(courierUrl !== undefined ? { courierUrl } : {}),
    ...(matchingModuleAddress !== undefined ? { matchingModuleAddress } : {}),
    ...(positionModuleAddress !== undefined ? { positionModuleAddress } : {}),
    ...(speculationModuleAddress !== undefined ? { speculationModuleAddress } : {}),
    ...(scorers !== undefined ? { scorers } : {}),
    ...(maxStreamConnectionsTotal !== undefined ? { maxStreamConnectionsTotal } : {}),
    ...(maxStreamConnectionsPerIp !== undefined ? { maxStreamConnectionsPerIp } : {}),
    ...(reservedStreamConnectionsPerIpOwner !== undefined ? { reservedStreamConnectionsPerIpOwner } : {}),
    ...(streamAuthHmacSecret !== undefined ? { streamAuthHmacSecret } : {}),
    ...(streamAuthAudience !== undefined ? { streamAuthAudience } : {}),
    ...(herokuBuildCommit !== undefined ? { herokuBuildCommit } : {}),
    ...(herokuSlugCommit !== undefined ? { herokuSlugCommit } : {}),
    ...(herokuReleaseVersion !== undefined ? { herokuReleaseVersion } : {}),
    ...(herokuReleaseCreatedAt !== undefined ? { herokuReleaseCreatedAt } : {}),
  };
  return cached;
}

/** Test-only: clear the memoized config so a test can re-run `loadConfig()` under a different env. */
export function __resetConfigCache(): void {
  cached = undefined;
}
