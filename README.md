# ospex-core-api

Public REST read API, signed-write relay, and SSE push layer for the Ospex protocol — a zero-vig peer-to-peer sports prediction protocol on Polygon. Reads on-chain state mirrored into Supabase by the protocol indexer and exposes it as a versioned API at `/v1/*`, and to AI assistants as a read-only connector at `/mcp`.

**Where the trust sits.** Settlement, custody, matching validity, cancellation, and nonce floors are all enforced on-chain by the protocol's verified contracts. This service holds no signing key, submits no transactions, and holds no user funds — it cannot forge or alter an on-chain fill. What it *can* do is decide what the public orderbook shows and which signed commitments it relays onward, and most of its reads come from a database mirror of chain state rather than from the chain directly. The v3 reads and `/mcp` read the chain itself, at a block named by its hash. So this repo is the code you read to check that it doesn't play games with any of that. See "Hidden-row redaction" and [`docs/CANCEL_FLOW.md`](./docs/CANCEL_FLOW.md) for where it matters most.

## Status

Live on Polygon mainnet. The API surface today:

- `/healthz` (liveness), `/readyz` (readiness)
- **Connector:** `POST /mcp` — the v3 order book as three read-only tools for AI assistants (`list_markets`, `prepare_order`, `get_order_status`), over the Model Context Protocol. No sign-in, no stored state, nothing placed. See "MCP endpoint" below.
- `GET /v1/markets`, `GET /v1/quote`, `GET /v1/bets/:orderHash` — the connector's three reads as JSON. See "v3 reads" below.
- `POST /v1/commitments` — EIP-712 commitment relay, closed to new quotes: every post is answered `403 LEGACY_QUOTES_CLOSED`
- `GET /v1/commitments` — list with filters / pagination
- `GET /v1/contests`, `GET /v1/contests/:contestId` — contest list / detail (renamed from `/v1/markets/*`). Carries six start-time fields: `matchTime` (the current conservative start-time safety bound — gate on this), `chainStartTime` (the immutable on-chain value), `gameMatchTime` (the odds-feed schedule), `gameEarliestMatchTime` (the game's retained safety floor), and `gameRundownMatchTime` / `gameSportspageMatchTime` (the enrichment providers' start-time snapshots, admitted into the minimum only within a one-hour freshness window). See "Contest start times" below. Every list row also carries the linked game's canonical identity (`gameId` / `jsonoddsId` — see "Game identity on list rows" below)
- `GET /v1/speculations`, `GET /v1/speculations/:speculationId` — speculation list (filters: `contestId`, `sport`, `status`) / detail (with orderbook + parent contest context)
- `GET /v1/protocol/info` — static protocol metadata
- `GET /v1/auth/domain` — EIP-712 self-discovery: the signing `domain`, every registered action's typed-field schema, and a per-endpoint map of which `action.type` each signed endpoint accepts. Copy `domain` + the action's fields straight into `wallet.signTypedData(...)`. Returns `503 NOT_READY` if `MATCHING_MODULE_ADDRESS` is unset
- `GET /v1/config/public` — bootstrap config for public clients: `{supabaseUrl, supabaseAnonKey, network, chainId}`. The Supabase key served here is the **publishable** key and is public by design — it is gated by row-level security, and grants only the anonymous read access the protocol already exposes. Returns `503 NOT_READY` if `SUPABASE_ANON_KEY` is unset
- `GET /v1/positions/:address` — wallet position history
- `GET /v1/positions/:address/status` — active / pendingSettle / claimable, settlement candidates, and non-actionable settled losses
- `GET /v1/positions/:address/claim-params` — ordered `txParams[]` action plan
  (one `claimPosition` step for settled rows; `settleSpeculation` then `claimPosition` for
  rows whose contest is scored but whose speculation is still open)
- `GET /v1/positions/by-tx/:txHash` — parse `PositionFilled` from a tx
- `GET /v1/positions/claim-result/:txHash` — parse `PositionClaimed` from a tx
- `GET /v1/leaderboard` — current active leaderboard
- `GET /v1/schedule?sport=` — upcoming games
- `GET /v1/games`, `GET /v1/games/:gameId` — upcoming games available for contest creation. **`matchTime` is a conservative safety bound** — a bounded minimum over `match_time`, `earliest_match_time`, and the provider snapshots `rundown_match_time` / `sportspage_match_time` (each admitted only within one hour below `match_time` — the same freshness guard the contest-shaped surfaces' view applies) — with the raw inputs published alongside it as `gameMatchTime`, `earliestMatchTime`, `rundownMatchTime`, and `sportspageMatchTime`. Includes the `externalIds` (`jsonodds`, `sportspage`, `rundown`) contest creation needs. `gameId` is the immutable `jsonodds_id`; the human-readable `slug` is exposed separately and is **mutable** (the writer renames it on a reschedule or doubleheader), so anything persisting a game id between calls must store the `jsonodds_id` form. Each game also carries `probablePitchers: { home, away }` — advisory MLB probable/announced starters as last reported by the upstream odds feed (both null when unannounced and for non-MLB sports); never an input to contest creation, matching, or scoring. Each game also carries `feedIds: { seat2, seat3 }`, its ids at the scoring program's feeds, by seat number. `seat3` is the `gameId`. `seat2` is `null` when the game has none.
- `GET /v1/games/:gameId/odds` — current upstream reference odds for one game, by its `gameId`, in the same per-market shapes as `GET /v1/contests/:contestId/odds`.
- `GET /v1/teams/aliases?sport=` — flat list of team aliases (full name / nickname / abbrev / city) joined to canonical team metadata. Consumed by `@ospex/sdk`'s resolver layer to map free-form `--side` input ("Lakers", "LAL") to a canonical team id when staking a commitment.
- `GET /v1/contests/:contestId/odds` — current upstream reference odds for the contest's underlying game (moneyline / spread / total snapshot from `current_odds`). Per-market response shapes are explicit (no shared "line + away/home" envelope) so consumers can't misread the semantics — see "`GET /v1/contests/:contestId/odds`" below for the exact shape.
- `GET /v1/analytics/odds-history/:contestId` — each market's first and standing number, and how far its line moved (deprecated SDK-internal use; new code should prefer `/contests/:contestId/odds` for current-state reads). It serves only numbers made from several bookmakers' prices: a market without one is left out. The standing number of a game to come is left out too while its newest read is too old (see "The age of a number").
- `DELETE /v1/commitments/:hash` — EIP-712 signed off-chain cancel; hides the maker's commitment from the public book. **Authoritative cancel is still on-chain** — see [`docs/CANCEL_FLOW.md`](./docs/CANCEL_FLOW.md).
- **Cursor recovery:** `?since=<cursor>` recovery mode on `GET /v1/commitments`, `/v1/speculations`, `/v1/contests`; bare `GET /v1/positions` (recovery) alongside the address-scoped snapshot; `GET /v1/fills` (append-only fill events). See "Cursor recovery reads" below.
- **SSE streams:** `GET /v1/stream/{commitments,positions,fills,speculations,contests}` — live deltas + cursor catch-up + resync over Server-Sent Events. See "SSE streams" below.
- **Odds stream:** `GET /v1/stream/odds?contestId=&market=` — snapshot then live `change`/`refresh` over Server-Sent Events (latest-state, no cursor). See "Odds stream" below.
- `GET /v1/metrics` — operational stream / odds / own-state / connection counters (process-local). See "Metrics" below.
- **Stream auth:** `POST /v1/auth/stream-challenge` + `POST /v1/auth/stream-token` — EIP-712 challenge/response that mints a ~15 min HMAC bearer token, scoped to `{address, audience, chainId}`. Required for the owner-auth `/v1/own-state/*` surfaces; the public/anonymous reads above are unchanged.
- **Own-state snapshot:** `GET /v1/own-state/snapshot?cursor=<opt>` — owner-auth (`Authorization: Bearer <stream-token>`) paged snapshot of the maker's commitments + positions. Returns `{cursor, commitments[], positions[], truncated, positionsTruncated}`. The composite cursor is the resume point for `/v1/stream/own-state` or — when `truncated: true` (commitments-only) — the continuation key for the next page. `positionsTruncated` is the snapshot's DEGRADED discriminant, decoupled from `truncated`: when `true`, position visibility is PARTIAL. Since `#76` it reports a BUDGET, not a cap — the actionable read is a bounded complete enumeration and the claimed-since read pages its keyset, so `false` now means the wallet's whole position population is in the body rather than merely that it fit under 200 rows. The stream cold-start then emits `event: degraded` before `ready` and consumers (SDK / market maker) must quote-hold and treat owner-state as partial. It is not the only route to that frame — the live per-tick derivation can exhaust its own maintenance budget after `ready` and emit it too (see "Own-state stream"), so a consumer reading `positionsTruncated: false` at connect still has to handle a later `degraded`. Since `#97` a wallet simply growing past the actionable cap is NOT one of those routes: live discovery is a keyset drain with no population cap, so it delivers the new rows instead of reporting that it cannot see them. When a wallet's population exceeds those budgets the snapshot serves the capped read and says so rather than erroring — erroring would be a reconnect loop, because the SDK retries a `resync` with no backoff. The `/v1/positions/:address` REST endpoint still provides full history out-of-band for operator tooling. **Passive expiry** (a commitment whose only terminal transition is `expiry <= now`) is NOT emitted by recovery — the indexer doesn't advance `row_updated_at` for time alone, so such rows fall outside both halves of the recovery response. The SDK reducer is responsible for computing effective status locally (same `deriveEffectiveStatus` pattern used by `/v1/commitments`) and pruning any locally-held active commitment whose stored expiry has lapsed; the active set the snapshot returns is authoritative of currently-matchable rows.
- **Own-state stream:** `GET /v1/stream/own-state` — owner-auth composite SSE stream of the caller's own commitments + position-status transitions. Cold start (no cursor) emits an inline `snapshot` event; reconnects resume from the composite cursor via `Last-Event-ID` or `?cursor=`. Emits `degraded`, **at most once per connection**, when owner-state visibility is partial: before `ready` when the cold-start snapshot or the resume catch-up is already short, or mid-stream when the live derivation saturates its per-tick bound. The frame is not repeated even when more than one of those notices, and a mid-stream one is durable for the SDK (only a fresh `ready` clears its status latch). They are not all the same condition: the cold-start and catch-up legs report this connection's own seed read of the actionable set at its 200-row cap, while the live derivation reports exhausting its per-tick maintenance budget — 400 tracked keys that can still transition — which the snapshot's cap says nothing about. The live derivation's DISCOVERY half cannot report anything: it drains `(row_updated_at, id)` ascending from its own tip, so it has no population cap to saturate.
- `GET /v1/health/own-state` — **public** (no stream-auth) indexer-lag probe returning `{indexerLagSeconds, lastIndexedAt, lagSource}`. Indexer lag is a global, wallet-independent signal; a market maker polls it to decide whether its owner-state view is fresh enough to quote against.

Not ported (no analog in the current protocol — see "Position helpers" section below): `/withdraw-params`, `/withdraw-result/:txHash`. Not ported in any batch yet (deferred or out of scope): everything else under `/v1/analytics/*`, `/v1/current-odds*` (the legacy `/v1/current-odds*` paths are superseded by the contest-centric `/v1/contests/:contestId/odds`).

## Stack

- Node.js 24.x, TypeScript (strict, `exactOptionalPropertyTypes`)
- Express 5
- Supabase (`@supabase/supabase-js`) — the only data layer. **No Firebase.**
- ethers v6 — EIP-712 typed-data hashing / signature recovery
- pino for logs
- `@modelcontextprotocol/sdk` — the `/mcp` endpoint. zod comes with it, for the tools' argument schemas, and is used for nothing else here

## Run locally

```bash
yarn install
cp .env.example .env  # fill in SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
yarn typecheck
yarn dev
```

Then:

```bash
curl http://localhost:3000/healthz   # liveness — always 200 if process is up
curl http://localhost:3000/readyz    # readiness — 200 when always-required deps (Supabase + the contests_effective view + EIP-712 relay env) are wired
```

## Health endpoints

- `/healthz` — **liveness**. The process is up and the event loop is responsive. Always returns 200. Heroku/uptime monitors should target this — restarting the dyno doesn't fix a downstream outage, so we don't fail liveness when Supabase is down.
- `/readyz` — **readiness**. The process is up *and* its required dependencies are reachable. Returns 503 if Supabase is unreachable, or if the `contests_effective` view every contest-shaped read depends on is absent, so traffic routers / smoke tests can avoid sending requests that would fail.

## Endpoints

Most read endpoints share `readRateLimit` (600 req/min per IP); the write endpoint has its own tighter limit. The SSE stream endpoints (`/v1/stream/*`) are intentionally exempt — a stream is one long-lived request, not a burst — and are bounded by a concurrent-connection cap instead (see "SSE streams"). `/mcp` has a limit of its own, the same size as the read limit and counted apart from it (see "MCP endpoint").

### `POST /v1/commitments`

**Closed to new quotes.** Every post that passes the body parser and the rate limit is answered `403`:

```json
{ "error": "New quotes are closed on this API; you can still read or cancel existing quotes.", "code": "LEGACY_QUOTES_CLOSED" }
```

The refusal runs before the signature is read, so a post is refused whatever it carries, and nothing is stored. `DELETE /v1/commitments/:hash` and every read are unchanged. A quote posted before the close keeps its signature: it can still be matched on chain until it expires or is cancelled.

The rest of this section describes the relay while it was open. Its handler is unchanged and sits behind the refusal (`src/middleware/legacyQuotes.ts`).

Accepts a signed EIP-712 `OspexCommitment` from a maker, persists it to Supabase as `status: 'open'`, and returns the stored row. Idempotent on `commitment_hash`: a duplicate post returns 200 with the existing row instead of 409. If a row exists from the indexer (no signature yet), the API enriches it with the maker's signature, full risk amount, nonce, expiry, and speculation key.

Body shape:

```json
{
  "action": {
    "type": "OspexCommitment",
    "maker":        "0x…",
    "contestId":    "1234",
    "scorer":       "0x…",
    "lineTicks":    -35,
    "positionType": 0,
    "oddsTick":     220,
    "riskAmount":   "10000000",
    "nonce":        "1730000000",
    "expiry":       "1735000000"
  },
  "signature": "0x…"
}
```

Notes:
- 9 fields, in the exact order the contract's `COMMITMENT_TYPEHASH` declares them. A signer producing a different field set will fail verification on-chain.
- `verifyingContract` of the EIP-712 domain is the **MatchingModule**, not OspexCore.
- `riskAmount` must be a multiple of 100 (lot-size aligned).
- The relay does not accept a `nonce` or `riskAmount` above 2^53 − 1 (9007199254740991), although the contract permits larger values; such a quote is refused with `400 INVALID_PARAM`.
- `oddsTick` ∈ [101, 10100].
- `expiry` is unix seconds; must be in the future and within ~1 year of now (the upper bound prevents JS `Date` overflow on pathological values).
- `positionType`: 0 = upper (away/over), 1 = lower (home/under).
- Rate-limited at 60 requests/minute per IP.
- The API also pre-checks `maker_nonce_floors` and rejects commitments with `nonce < min_nonce` as `400 NONCE_TOO_LOW` so unfillable orders never reach the open feed.

Responses while closed: `403 LEGACY_QUOTES_CLOSED`; `429 RATE_LIMIT_EXCEEDED` past the rate limit; `500 INTERNAL_ERROR` for a body that is not JSON or is over 1 MB. While open: `201 Created` on new, `200 OK` on duplicate, `400` for validation, `401 AUTH_INVALID` on signature mismatch, `429`, `500`.

### `GET /v1/commitments`

List commitments, sorted by `created_at DESC, commitment_hash ASC` (newest first; tie-break on hash so offset-based pagination is deterministic — backfilled rows can share a timestamp, so the hash tie-break is load-bearing).

The default response is **the matchable open book**: still-fillable commitments that a taker could `matchCommitment` against right now. Power users can opt back into invalidated / expired / non-default-status rows via the flags below. Off-book (hidden) rows are excluded unconditionally — the legacy `?includeHidden=true` opt-in was removed. Makers retrieve their own hidden rows via the owner-auth own-state surface.

Every returned commitment carries two status fields: **`status` is the _effective_ lifecycle status** and **`storedStatus`** is the raw on-chain lifecycle value the indexer/relay recorded. Effective status folds in what the contract enforces at match time but the indexer never writes as an event, plus off-chain book visibility: a stored `open`/`partially_filled` row past its `expiry` reports `status: 'expired'`; a nonce-invalidated row, or one the maker hid from the book via an off-chain `DELETE` (`bookVisible: false`), reports `status: 'cancelled'` (the row may still be matchable on-chain — read `storedStatus`/`bookVisible` for chain truth). `filled` and `cancelled` stay terminal. The `status`, `includeExpired`, and `includeInvalidated` query params filter on the **stored** value + the expiry / nonce columns (which keeps pagination and `total` exact); the effective lifecycle is read off the response `status` (notably on get-by-hash and on `include*` results). Off-book (hidden) rows are filtered out of the list unconditionally — there is no longer an `includeHidden` opt-in (see "Hidden-row redaction" below).

Query params:
| Param | Notes |
|---|---|
| `maker` | optional — filter by maker address |
| `contestId` | optional — filter by contest |
| `scorer` | optional — filter by scorer address |
| `status` | optional, comma-separated. Filters the **stored** status column. Default `open,partially_filled` (both still fillable — `partially_filled` rows have `remaining_risk_amount > 0`). Any of `open`, `partially_filled`, `filled`, `cancelled`. `expired` is **not** accepted here — it is never a stored value; surface time-expired rows with `includeExpired=true` and read the effective `status` in the response. |
| `includeInvalidated` | optional bool, default `false`. By default, rows where the maker has raised `s_minNonces[maker][speculationKey]` past this commitment's nonce (`nonce_invalidated = true`) are excluded — the contract would reject `matchCommitment` on them. Set `true` to include; included nonce-invalidated rows report effective `status: 'cancelled'` (raw `storedStatus` unchanged). |
| `includeExpired` | optional bool, default `false`. By default, rows whose `expiry` has passed are excluded. Set `true` to include; included past-expiry rows report effective `status: 'expired'`. |
| `includeFillability` | optional bool, default `false`. When `true`, each returned commitment carries an advisory `fillability` object (Layer-D maker-funding signal — see below). Off by default; the response is byte-identical without it. Costs one extra indexed `maker_funding` query per call when enabled. |
| `limit` | optional, default 100, max 1000 |
| `offset` | optional, default 0 |

Response: `{ commitments: CommitmentBody[], pagination: { limit, offset, total, hasMore } }`. Each `CommitmentBody` has the full canonical shape including `status` (effective lifecycle), `storedStatus` (raw indexed value), `bookVisible` (off-chain book visibility), `signature`, `speculationKey`, `nonceInvalidated`, `createdAt`, etc.

#### Hidden-row redaction across anonymous reads

Anonymous reads of off-book rows (`book_visible=false`) return an **allow-list projection**, not the full body. The projection is enforced at **runtime**: the allow-list is the single source of truth, the wire type is derived from it, and the body is built by projecting the full body through it — so a field can't leak unless it's on the list, regardless of any upstream change. Hidden bodies expose only lifecycle and identity fields and **omit** `signature`, `nonce`, `oddsTick`, `riskAmount`, `remainingRiskAmount`, `lineTicks`, `scorer`, `speculationKey`, and every EIP-712 typed-data field — enough that no anonymous taker can reconstruct a `matchCommitment` transaction against a soft-cancelled order. The two structural discriminants `redacted: true` and `payloadAvailable: false` let consumers branch on the response shape without probing for missing fields.

The projection is the contract for the paths that legitimately surface lifecycle transitions for tracked rows — `GET /v1/commitments/:hash`, `?since=<cursor>` recovery, and the SSE `/v1/stream/commitments` payload. The two **orderbook embeds**, `GET /v1/contests/:contestId` and `GET /v1/speculations/:speculationId`, also route through the same projection as **defense-in-depth** on top of their `book_visible=true` filter: a hidden row that ever slipped past the filter emerges redacted, never as a signed payload. (The contest embed groups commitments by `speculationKey`, which a redacted body lacks, so it **drops** such a row; the speculation embed's flat orderbook **surfaces** it redacted, matching the list/recovery/SSE paths.) The default `GET /v1/commitments` list never serves hidden rows in the first place — the filter excludes them.

With `includeFillability=true`, each `CommitmentBody` also carries a `fillability` object — an **advisory** maker-funding signal derived from the indexer's ~30s `maker_funding` snapshot (the maker's USDC balance + PositionModule allowance vs. their visible committed book risk). It is point-in-time and **never folded into `status`**. Shape: `{ advisory: true, makerFundingStatus: 'fully_backed' | 'overcommitted' | 'unknown' | 'stale', orderIndividuallyBackedNow, makerBookBackedNow, makerBackingWei6, makerVisibleCommittedWei6, makerCoverageRatioBps, checkedAtBlock, stale }`. `makerFundingStatus` is the headline: `unknown` = no snapshot for that maker; `stale` = the snapshot aged past ~120s (the `…BackedNow` booleans are then `null` — a "now" assertion can't be made from old data, though the last-known numbers are still returned). `orderIndividuallyBackedNow` = backing covers THIS order's remaining maker risk; `makerBookBackedNow` = backing covers the maker's WHOLE visible book — a maker can be individually-backed yet overcommitted across their book, which is the "fake liquidity" this surfaces. A `maker_funding` read failure degrades every row to `unknown` rather than failing the list.

### `GET /v1/contests`

List upcoming contests within a configurable time window (default 72h, max 168h) — or, with `date=`, the contests of one UTC calendar day, past or future (same eligibility as the default listing: unverified contests stay excluded).

Query params: `sport` (one of `mlb`, `nba`, `ncaab`, `ncaaf`, `nfl`, `nhl` — the shared list in `src/lib/sports.ts`), `status`, `window` (hours), `date` (`YYYY-MM-DD`, see **Dated discovery** below), `limit` (max 200), `offset`. `window` and `date` are mutually exclusive (400 on both).

Response: `{ contests: ContestListItem[], pagination }`. Each contest has `contestId`, the game identity keys `gameId` / `jsonoddsId` (see **Game identity on list rows** below), team names, sport, the six start-time fields `matchTime` / `chainStartTime` / `gameMatchTime` / `gameEarliestMatchTime` / `gameRundownMatchTime` / `gameSportspageMatchTime` (see **Contest start times** below), status, and a list of speculations. Each embedded speculation carries the same base shape as the `GET /v1/speculations` response (below): `speculationId`, `contestId`, `type` (`moneyline`/`spread`/`total`), `lineTicks` (raw int32, 10x format per the contracts), `line` (`lineTicks / 10`), `speculationStatus`, the settlement outcome `winSide` / `settledAt` / `voided` (see that section for the value set and the `speculationStatus === 1` ⟺ `winSide !== null` invariant), and for spread also `awayLine` / `homeLine`. The optional `closing` object that the `GET /v1/speculations` **list** endpoint attaches (below) is **not** present on embedded contest speculations.

The `window` filter and the result ordering both run on the same value served as `matchTime`, so a contest never appears in a window its own served start time falls outside. Contests with no on-chain start time yet (`unverified`) are excluded from this list, as they always have been.

Because the window bounds the *minimum*, a contest's listing lifetime is coupled to the odds feed as well as the chain: a `gameMatchTime` that moves into the past drops the contest out of this list even though its `chainStartTime` is still hours away. That is the intended fail-closed direction — a consumer stops quoting rather than quoting into a live game — but it does mean a bad feed value can retire a market early. `GET /v1/contests/:contestId` is unfiltered and still returns the contest, with all six fields, for anyone who needs to tell the two cases apart.

#### Game identity on list rows

Every list row — both the default forward window and `?date=` — carries the linked game's canonical identity as two deliberately redundant keys, always present: **`gameId`** and **`jsonoddsId`**, both serving the contest's `jsonodds_id`. `gameId` uses the games-surface name — `/v1/games` serves the *same string* as its `gameId`, since the games table's primary key is `(network, jsonodds_id)` and there is no separate surrogate game UUID — giving consumers an exact-equality join key between contest rows and the games surface, so that team-name + start-time matching (the served start times are derived bounds, not equality-comparable across endpoints — see the name-collision note below) demotes to defense-in-depth. `jsonoddsId` is the same value under the naming the detail endpoint has always used; the pair mirrors the intentional `gameId` / `externalIds.jsonodds` redundancy on `/v1/games`. The value is the contest row's own linkage, deliberately not gated on a `games` row existing — identity stays servable even when the games mirror row is absent (dated `gameFinalType` is then `""`). The detail, `?since=` recovery, and SSE stream bodies are unchanged (detail already carries `jsonoddsId`).

Both keys serve `null` when the contest has no JSONOdds linkage. **`null` means *no identity*, not an identity whose value is null: treat the row as non-joinable and reject or skip it before any identity comparison.** Only non-null ids participate in equality joins — comparing the nulls themselves would still match (`null === null` is `true` in JavaScript). An empty-string linkage is normalized to `null` so a missing identity always surfaces as that one well-known sentinel; served verbatim, `""` is value-shaped — it would slip past a `=== null` missing-check and false-match another unlinked row.

#### Dated discovery (`?date=YYYY-MM-DD`)

`date=` replaces the forward-only hours window with one UTC calendar day — `[date 00:00Z, date+1 00:00Z)`, half-open — on the same `effective_start_time` the listing orders on and serves as `matchTime`. It exists for the settle-and-claim half of an agent's lifecycle: after a day's games, "which contests from date D exist, are their events final, and are they scored yet?" is answerable signer-free from this one call. Dated results order on `effective_start_time` with a unique `contest_id` tiebreaker — a whole-day enumeration must paginate stably across tied start instants, and slates cluster on shared starts; the forward listing keeps its single-key ordering. Eligibility (unverified contests stay excluded), the `sport` / `status` filters (`date` + `status=scored` composes), and the limit caps are the default listing's. `date` must be a real calendar date — `2026-02-30` is rejected, not normalized — inside the accepted domain `0100-01-01` through `9999-12-30`: years below 0100 are refused (JS `Date.UTC` remaps years 0–99 into 1900–1999, and the parser rejects the remap rather than silently shifting the century), and `9999-12-31` is refused because its next-day upper bound leaves the 4-digit ISO year domain. `date` is mutually exclusive with `window`.

Each dated row additionally carries **`gameFinalType`** — the linked game's `games.final_type`, verbatim: the upstream feed's result status as free text (e.g. `Finished`, `Postponed`, `Canceled` — upstream spellings), `""` when no games row is linked or the feed has reported no result status. Event completion is signaled by `gameFinalType === 'Finished'` — not by the games table's inert `status` column, which this endpoint deliberately does not serve. The contest's own scored state is already on the row as `status` (`scored` / `scored_manually`) — postgame needs both signals, and a dated row carries both. The default (no-`date`) response does **not** carry `gameFinalType`: no row gains the key, no `games` query runs, and the query keeps its own window, filters, and ordering — each of those pinned by tests. (Both modes share one select string, which includes `jsonodds_id` for the identity keys above.)

#### Contest start times

Every contest-shaped body — `GET /v1/contests`, `GET /v1/contests?since=`, `GET /v1/stream/contests`, `GET /v1/contests/:contestId`, and the `contest` block on `GET /v1/speculations/:speculationId` — carries six time fields. All six are ISO-8601 UTC strings, or `""` when the underlying value is null.

| Field | What it is |
|---|---|
| `matchTime` | **The current conservative start-time safety bound** — a bounded minimum over **five** inputs: `chainStartTime`, `gameMatchTime`, the game's current retained safety floor (served alongside as `gameEarliestMatchTime`), and the two provider snapshots (served alongside as `gameRundownMatchTime` / `gameSportspageMatchTime`), each snapshot admitted only while within **one hour below** `gameMatchTime`. It is **not a prediction of first pitch**. Gate on this. `<= chainStartTime` whenever `chainStartTime` is non-empty (see the ordering guarantee below), so off-chain gating is never more permissive than the protocol's own on-chain gates. |
| `chainStartTime` | The value written on-chain at verification (TheRundown's `event_date`), mirrored into `contests.start_time`. This is what the protocol's own leaderboard / live-betting gates compare against. `""` until the contest is verified; once set, the protocol never rewrites it. |
| `gameMatchTime` | The odds-feed (JsonOdds) schedule for the same game, which tracks reschedules **in both directions**. `""` when no game row is linked. |
| `gameEarliestMatchTime` | The game's **current retained safety floor** (`games.earliest_match_time`), served **verbatim** — never clamped. `""` when no game row is linked. When it is the minimum of the inputs, it is what is driving `matchTime`. Exactly one value is retained — it is not a history (see below). |
| `gameRundownMatchTime` / `gameSportspageMatchTime` | The enrichment providers' start-time **snapshots** (`games.rundown_match_time` / `games.sportspage_match_time`), served **verbatim**. Dated observations, not live values — captured when the provider id was claimed, re-observed after absorbed feed moves, nulled on id release. They enter `matchTime` only through the view's **one-hour read-time freshness guard**, so a served snapshot far below `matchTime` is stale and deliberately **not** driving the bound. `""` when no game row is linked or no snapshot has been captured. |

###### The third input: a retained safety floor, and why `matchTime` can sit below both published fields

`gameMatchTime` is mutable in both directions, so on its own it cannot hold a safety bound: a feed that moves a start earlier and then moves it back would let `matchTime` **rise again**, and a gate that had already opened would close. The protocol indexer's schema therefore maintains a per-game **current retained safety floor**, and `matchTime` takes the minimum over it as well.

**Read that guarantee at its actual width.** What the schema enforces is that *ordinary schedule writes* cannot raise the floor — a trigger recomputes it from the prior value on any write that touches `match_time`. It is **not** an absolute:

- an explicit **operator remedy** — a floor-only update — *can* raise it, and exists precisely so a bad observation can be corrected;
- because of that remedy, `gameEarliestMatchTime <= gameMatchTime` is **not** an invariant: the served floor can sit **above** the served schedule, and it is served verbatim either way — do not assert otherwise. `matchTime` keeps tracking the lower inputs in that shape;
- an insert may supply the initial floor, and a delete-then-reinsert reseeds it;
- exactly **one** value is retained. It is **not** a history of every start this game has ever been scheduled at.

**Every input to the minimum is served raw**, which keeps a below-both `matchTime` explicable from the body alone: `matchTime` can sit **strictly less than both `chainStartTime` and `gameMatchTime`**, and the body identifies the driver — it is whichever served lower input **equals** the served `matchTime`. Two classes of input — three candidate fields — can produce that shape:

- `gameEarliestMatchTime` equals it → the retained floor is driving, typically after a feed rollback the bound is deliberately refusing to follow back up;
- `gameRundownMatchTime` or `gameSportspageMatchTime` equals it → a **fresh provider snapshot** (within its one-hour window below `gameMatchTime`) is driving, while the floor can remain higher. Do **not** infer from a below-both `matchTime` that the floor equals it — that inference broke when the snapshot inputs landed.

Either way the consumer reading is the same: **the input equal to `matchTime` is currently the minimum.** That proves nothing about when or why the schedule moved and does not establish that any particular earlier start was ever observed. Do **not** infer that `gameMatchTime` is the authoritative value to gate on — `matchTime` is.

The floor closes the rollback hole; the provider snapshots add the second-provider signal it could not see (a start that moved earlier — or was always earlier — without the odds feed noticing). A provider that moves its time while the odds feed holds still is re-observed only on the writer's schedule, so the snapshots remain dated observations, not live values.

A recorded start time is a **prediction**, not ground truth — real first pitch drifts in both directions, and a game that moves *earlier* than the frozen on-chain value would otherwise leave every "has it started?" check reading a time in the future. Serving the minimum is a safety rule, not a truth-recovery rule: it does not claim to know the true start; it serves the bounded minimum of the current retained inputs described above. Anyone who wants the last pre-game minutes on a contest whose feed time moved can read `chainStartTime` and decide for themselves.

##### The ordering guarantee, and its one exception

`matchTime <= chainStartTime` holds **whenever `chainStartTime` is non-empty**. It is **not** unconditional.

`contests.start_time` is null between contest creation and contest verification — a window every contest passes through — so an **unverified** contest that already has a linked game row serves `chainStartTime: ""` next to a non-empty `matchTime`. A naive `matchTime <= chainStartTime` string comparison is `false` for exactly that window. `GET /v1/contests` (the list) excludes those rows, but the detail, `?since=` recovery, and `/v1/stream/contests` surfaces do **not**. Write the check as:

```
chainStartTime === '' || matchTime <= chainStartTime
```

Both values are ISO-8601 `…Z`, so lexicographic comparison equals chronological comparison and no date parsing is needed — which is also the safer choice, since `Date.parse` truncates the underlying `timestamptz` to milliseconds.

The minimum is computed in Postgres by the `contests_effective` view (a bounded `LEAST` over the contest's start time, the game's schedule, **the game's current retained safety floor**, and the two provider snapshots behind their one-hour freshness guard, across a `contests` → `games` join on `(network, jsonodds_id)` — never on the `games.contest_id` back-pointer, which is not unique per contest), so it arrives in the same row read that produces the rest of the body. Every contest-shaped read in this service goes through that view; it is owned by the protocol indexer's schema and must exist before this service is deployed.

##### Convergence when only the game moves

Because `matchTime` derives partly from `games.match_time`, a reschedule can change a contest's served start time without any on-chain contest write. `GET /v1/contests?since=` and `GET /v1/stream/contests` are keyset-cursored on `contests.row_updated_at`, so that change is delivered only if the cursor advances with it — and nothing in this service can make it.

The close is a write-side one, owned by the protocol indexer's schema: per-column triggers that advance the linked contest's `row_updated_at` when a projected `games` column changes. Three cover the four projected columns. The `match_time` trigger handles ordinary schedule writes (which also move the floor, so schedule movement and the floor movement it causes arrive together). The floor-column companion closes a narrower gap: a **floor-only** update (the operator remedy), which touches no `match_time`. And the snapshot-column trigger covers the writer's provider-snapshot writes — id claims, releases, and post-move re-observations — which name neither of the other columns yet can move both the served raw fields and, through the freshness guard, `matchTime` itself. **Where those migrations are applied**, a game-only change surfaces as an ordinary contest delta on both surfaces; this service needs no change for it. Operators running against a database without them should read the paragraph below before relying on a cursor to converge a start time.

The triggers key on the projected columns specifically, not on `games.row_updated_at` — that column is bumped by many writes with no contest-visible effect (odds flags, probable pitchers, final scores), each of which would otherwise re-deliver the contest row.

Against a database where those migrations have not been applied, reads are still correct — every response computes `matchTime` from the view at read time — but a cursor-based subscriber can miss a game-only change until an unrelated contest-row update or a cold snapshot.

Touching the contest row also reaches `/v1/stream/own-state`, which advances its position-status cursor on a derived `sourceUpdatedAt = max(positions, speculations, contests).row_updated_at`. An owner therefore gets a re-emitted `positionStatus` event for the affected positions on a reschedule. Note what that event does and does not carry: `positionStatus` has no start-time field, so it is a prompt to re-read the contest, not the new time itself.

> **Name collision — `/v1/contests.matchTime` and `/v1/games.matchTime` are both conservative derived bounds, computed over different input sets.** Both endpoints serve a `matchTime` that is a minimum over their raw fields — but the contest surfaces minimise over the on-chain `chainStartTime` as well, while `/v1/games` (whose rows precede any contest) has no chain input. The two are therefore still not equality-comparable across endpoints. Compare raw with raw: contest `gameMatchTime` against `/v1/games.gameMatchTime`, and contest `gameEarliestMatchTime` against `/v1/games.earliestMatchTime` — the same underlying columns; note the null encodings differ (`""` on contest surfaces, `null` on `/v1/games`).

### `GET /v1/contests/:contestId`

Single contest detail. Returns the contest base fields a list item carries — `contestId`, teams, sport, the six start-time fields, `status`, `speculations` — plus the detail-only fields below and an `orderbook` array on each speculation populated with currently fillable commitments. Two list-row keys deliberately do not appear here: the list-only `gameId` alias (identity is served on this body as `jsonoddsId`; pinned by a scope test) and the dated-list-only `gameFinalType`. Same default filter as `GET /v1/commitments` (status `open` or `partially_filled`, not invalidated, not expired); each entry has the same wire shape as a commitment from `GET /v1/commitments`. Sorted by `createdAt` ascending; price-aware sorting is a follow-up. The list endpoint `GET /v1/contests` does not populate orderbooks.

Detail-only fields surfaced here (omitted on list rows): `rundownId`, `sportspageId`, `contestCreator`, `leagueId`, `awayScore`, `homeScore`, `contestCreatedAt`, `verifiedAt`, `scoredAt`, `voidedAt`, plus `awayTeamId` / `homeTeamId` (UUIDs from the `teams` table, resolved via `contests.network + jsonodds_id → games.{home_team_id, away_team_id}`; null when no game linkage exists). `jsonoddsId` is served here too and, since the game-identity change, on every list row (list rows additionally alias it as `gameId`; the detail body does not carry `gameId`). The team UUIDs are consumed by `@ospex/sdk`'s resolver layer to scope alias matching to a contest's two teams.

### `GET /v1/contests/:contestId/odds`

Current upstream reference odds for the contest's underlying game. One snapshot read of `current_odds` keyed by the contest's `jsonodds_id`. Distinct from the Realtime subscribe path on the SDK side (`client.odds.subscribe(...)`) — the snapshot is "what are the odds right now?", subscribe is "stream me changes."

**Source labelling**: this is upstream/reference odds (what the broader market is pricing the game at, via `ospex-writer`), NOT Ospex liquidity. Consumers should label it that way to users — the SDK + CLI surfacing this endpoint do.

Response shape:

```jsonc
{
  "contestId": "42",
  "jsonoddsId": "jo-abc-123",  // null when contest has no upstream linkage
  "odds": {
    "moneyline": { "market": "moneyline", "awayOddsAmerican": 145, "homeOddsAmerican": -180,
                   "upstreamLastUpdated": "...", "pollCapturedAt": "...", "changedAt": "...",
                   "blend": { "awayFairProbability": 0.3826530612, "homeFairProbability": 0.6173469388,
                              "awayMarketProbability": 0.4081632653, "homeMarketProbability": 0.6428571429,
                              "sourcesAtLine": 5, "sourcesCounted": 3, "noNumberReason": null } } | null,
    "spread":    { "market": "spread", "awayLine": 3.5, "homeLine": -3.5,
                   "awayOddsAmerican": -110, "homeOddsAmerican": -110, ...timestamps, "blend": ... } | null,
    "total":     { "market": "total", "line": 8.5,
                   "overOddsAmerican": -105, "underOddsAmerican": -115, ...timestamps, "blend": ... } | null
  }
}
```

**Per-market shapes are explicit** so callers can't misread the semantics:

- **moneyline** carries `awayOddsAmerican` / `homeOddsAmerican` only. No `line` field — moneyline is line-less.
- **spread** carries both `awayLine` and `homeLine` — they're always negations of each other (`awayLine = -homeLine`). No generic un-labelled `line` field, because the writer's raw `current_odds.line` column stores the *home* team's spread (negative if home favored), and a single un-labelled value would let callers misalign with `/v1/contests/:contestId` (which exposes both `awayLine` and `homeLine` on each speculation row) or `/v1/analytics/odds-history`.
- **total** carries `line` (over/under threshold, perspective-neutral) and `overOddsAmerican` / `underOddsAmerican`. The writer's storage convention (Over → `away_odds_american`, Under → `home_odds_american`) is hidden — consumers don't see away/home naming on total markets.
- **`blend`**, on every market, says how the number was made from several bookmakers' prices. A number that is not made that way is not served: its market is `null`.
  - `awayFairProbability` / `homeFairProbability`: the chance of each side without margin, to ten decimals. The two add to 1.
  - `awayMarketProbability` / `homeMarketProbability`: the same with the bookmakers' mean margin on it, half on each side. The American price is this one, rounded toward the bettor's worse price.
  - `sourcesAtLine`: how many bookmakers show the number. `sourcesCounted`: how many of them are in the mean; from four up, the highest and the lowest are left out.
  - `noNumberReason`: why the market has no number, or `null` where it has one. A market without a number has no line, no price and no probability.
  - A total names its sides `over` and `under` (`overFairProbability`, and so on).

**The age of a number.** The number of a game to come is served while its newest read, `pollCapturedAt`, is at most 186 seconds old.

- After that the market has no number, and its `noNumberReason` is `last read too old`. Its three times stay, so `pollCapturedAt` says when the last read was. The next read brings the number back.
- A market that is stored without a number keeps the reason that it is stored with.
- From the game's start the stored number is served, however old it is.
- The age is judged by this server's clock when it answers, after everything that it waits for, and nothing is stored for it. The time on the way to you is not in it. Where you must be sure, judge `pollCapturedAt` again at your own moment.
- The same holds for `GET /v1/games/:gameId/odds`, the reference odds of `GET /v1/markets` and the odds stream. `GET /v1/analytics/odds-history/:contestId` leaves such a number out of `current`.
- If you run a maker that quotes from this API, withdraw its quotes where a market has no number.

**Status codes**:

| Status | Condition |
|---|---|
| 200 (full) | Contest exists, has `jsonoddsId`, `current_odds` has all three markets populated |
| 200 (partial) | Some markets `null` because the writer holds no blend for them |
| 200 (all `null`) | Contest exists but has no upstream `jsonoddsId` linkage, OR no blend in `current_odds` for this game |
| 404 | Contest does not exist |
| 400 | `contestId` is non-numeric |
| 500 | `contests`, `games` or `current_odds` query errored (logged with `contestId` + `jsonoddsId`) |

`network` is implicit (the API is deployment-bound to one network) and is not duplicated on each market entry. `jsonoddsId` is at the top level only — a snapshot is for one game, so per-market repetition would be noise.

### `GET /v1/games/:gameId/odds`

Current upstream reference odds for one game, by the `gameId` that `/v1/games` serves. Same source and same shapes as `GET /v1/contests/:contestId/odds`, for any game, with or without a contest.

- `200`: `{ gameId, odds: { moneyline, spread, total } }`. A market is `null` only when no number made from several bookmakers' prices is stored for it. A stored one retains null prices or lines; missing numbers are never replaced with zero. A number of a game to come goes once its newest read is too old, as on the contest route (see "The age of a number").
- `404 NOT_FOUND`: no game has that `gameId`. It is matched exactly, and is never read as a contest id or an on-chain game id.
- It shares the limit of 600 reads per minute per address with the other read routes in each server process.

These are reference odds, not Ospex liquidity. Label them that way, as for the contest route.

### `GET /v1/speculations`

List speculations across one or more contests.

Query params:

| Name | What it does |
|---|---|
| `contestId` | optional. Fast path — single-table query keyed on the indexed `contest_id` column. |
| `sport` | optional, one of `nba`/`nhl`/`ncaab`/`nfl`/`mlb`. Slower path: resolves to a contest_id list via the `contests` table first. |
| `status` | optional, `open` or `closed`. Filters on `speculations.speculation_status`. |
| `limit` | optional, default 100, max 500. |
| `offset` | optional, default 0. |

Response: `{ speculations: Speculation[], pagination }`. Each `Speculation` carries `speculationId`, `contestId`, `type`, `lineTicks`, `line`, `speculationStatus`, the settlement outcome `winSide` / `settledAt` / `voided`, (for spread) `awayLine`/`homeLine`, and — **on this list endpoint only** — an optional `closing` object (the no-vig fair closing line for CLV; see **Closing line** below). List rows do NOT include `orderbook` — fetch the detail endpoint for that.

Settlement fields:

- `speculationStatus` — `0` = open (taking commitments), `1` = closed (settled on-chain via `settleSpeculation`). Maps directly from `speculations.speculation_status`, which flips to `closed` only at settle time — never at contest-score time.
- `winSide` — the settled outcome, or `null` while open. One of `away`/`home` (moneyline, spread), `over`/`under` (total), `push`, or `void`. This is the authoritative on-chain `WinSide`; for spread/total/push/void it cannot be recomputed client-side from scores alone. **Invariant: `speculationStatus === 1` ⟺ `winSide !== null`** — both are projected from the same atomic row (the indexer writes `speculation_status` + `win_side` + `settled_at` in one UPDATE), so a closed speculation always carries its winner.
- `settledAt` — ISO timestamp of the on-chain settlement, or `null` while open.
- `voided` — `true` iff the speculation settled to `void` (equivalently `winSide === 'void'`); surfaced explicitly so consumers needn't special-case the enum value.

(`scoredAt` is a contest-level field — read it from `GET /v1/contests/:contestId` (`scoredAt`), not the speculation.)

**Closing line (`closing`)** — optional, **list endpoint only**. When a servable closing line exists for the speculation's market (the materialized `closing_lines` table, written by `ospex-writer` — `fresh` *and* not polled past its own lock; see the conditions below), the row carries:

```jsonc
"closing": {
  "awayDecimal": 1.96078,  // no-vig fair closing decimal, away/over side (upper, positionType 0) = 1 / away_p_novig
  "homeDecimal": 2.04082,  // no-vig fair closing decimal, home/under side (lower, positionType 1)
  "line": null,            // the line the market closed at (null for moneyline)
  "estimated": false       // true if a side was push-probability-derived; currently ALWAYS false
}
```

Both sides are the de-vig'd fair close (their implied probabilities sum to 1). Consumers derive CLV by comparing a taker's actual transacted price to the fair closing decimal for their side.

- **Absent** when no servable closing line exists for the market, and when the enrichment fetch fails (best-effort: the speculations read still succeeds either way).

  A row is served only if its number is made from several bookmakers' prices, it is `confidence='fresh'` **and** it clears the same **timing-admissibility** contract `ospex-benchmark`'s CLV scorer applies. That contract is a validation step followed by two verdicts, in this order:

  1. **Timing evidence must be usable.** A `fresh` row must carry all three of `value_captured_at`, `last_polled_at` and `poll_gap_seconds`; every instant must be **offset-qualified** (`Z` or `±hh:mm`); and `poll_gap_seconds` must agree with `lock_time - last_polled_at` within 1000 ms. A row failing any of these is withheld (scorer: `close_timing_unusable`) — it establishes nothing, so no verdict is read off it.
  2. **Not polled past its own lock** — `last_polled_at` at or after `lock_time` by ≥ 1000 ms means the feed was still quoting past the recorded start (scorer: `close_after_start`).
  3. **Value not captured past the lock** — `value_captured_at > lock_time`, strictly, with no tolerance (scorer: `close_value_after_lock`).

  The offset requirement is not cosmetic: an offsetless timestamp is read by `Date.parse` in the **server's local zone**, so the same row could produce different public verdicts on different hosts. Requiring the offset removes the question.

  Why any of this exists: `confidence` applies only an *upper* bound on the writer's poll gap, so a market polled *after* its lock still classifies `fresh`. The scorer refuses those independently, so serving them made this API the more permissive of two CLV surfaces over the same data — 147 rows, 4.05%, on the corpus measured 2026-07-31.

  Ported as the full **timing** contract rather than its final comparison — copying only the last step reproduces the scorer's answer for well-formed rows and silently disagrees on every malformed one. The instant validator's accept set is verified against the scorer's by differential probe over 120,328 inputs, zero disagreements in either direction.

  **Scope, stated precisely:** this is timing-admissibility parity, **not** complete scorer admissibility. The scorer applies further refusals that are not ported — notably its quote-consistency check, which refuses a close whose two no-vig probabilities do not cohere. A row can therefore be served here and still be refused by the scorer on a non-timing ground. Extending to quote consistency is separate work.

  This is a **reduction in served data, not a contract change** — `closing` was already optional, and a withheld market renders as "CLV not yet measurable" exactly as an uncaptured one does. Each refusal is logged under its own reason.

- For a **spread/total whose line moved** off the speculation's line, `closing` is present but `awayDecimal` / `homeDecimal` are `null` (the price isn't resolvable at the speculation's line; a push-probability estimate is deferred). `line` still reports what the market closed at.
- Moneyline has no line, so it always resolves when a `fresh` row exists.
- **Only** this list endpoint attaches `closing`. It is NOT present on `GET /v1/speculations/:speculationId`, the `?since=` recovery mode, the SSE stream, or embedded contest speculations.

Reads `speculations.market_type` directly; does not depend on the `SCORER_*_ADDRESS` env vars.

### `GET /v1/speculations/:speculationId`

Single speculation detail with the orderbook of currently fillable commitments and a small parent-contest context block.

Response: `Speculation` (as above) plus:

- `orderbook: Array<CommitmentBody | CommitmentHiddenBody>` — same default filter as `GET /v1/commitments` (open/partially_filled, not invalidated, not expired), keyed on the speculation's `speculation_key`. In normal operation every entry is a full `CommitmentBody`; the union is defense-in-depth — a hidden row that ever slipped past the `book_visible=true` filter surfaces as a redacted body (`redacted: true`, `payloadAvailable: false`), matching the list/recovery/SSE redaction paths (see "Hidden-row redaction" above).
- `contest: { contestId, awayTeam, homeTeam, awayTeamId, homeTeamId, sport, matchTime, chainStartTime, gameMatchTime, gameEarliestMatchTime, gameRundownMatchTime, gameSportspageMatchTime, status }` — keeps the response useful without a second fetch. `awayTeamId` / `homeTeamId` are UUIDs from the `teams` table (resolved via the `games` join — null when no game linkage exists). The six start-time fields carry the same meanings as on `/v1/contests` (see **Contest start times** above): `matchTime` is the current conservative safety bound and the one to gate on; `chainStartTime` is the immutable on-chain value; `gameMatchTime` is the raw odds-feed schedule; `gameEarliestMatchTime` is the game's retained safety floor, served verbatim. Source hashes / scores / lifecycle timestamps stay on the contest detail endpoint.

### `GET /v1/protocol/info`

Static metadata: name, network, chainId, contract addresses (matchingModule, scorers), supported sports, fees.

Also carries a **`bettingSet`** block: the v3 betting set as entry 2 of the signpost on Polygon records it, with its `chainId`, the `signpost` address, the `entry`, its eight `contracts` and its `coin`.

Also carries a **`build`** block naming the git commit the running service was deployed from:

```json
"build": {
  "commit": "a60c919…",
  "commitUrl": "https://github.com/ospex-org/ospex-core-api/commit/a60c919…",
  "commitSource": "build",
  "releaseVersion": "v248",
  "releasedAt": "2026-07-09T19:10:00Z"
}
```

This lets a reader of the public repo confirm which source is live — follow `commitUrl` to the exact reviewed code, and check the commit sits on `main` — and spot deploy drift. It's a **self-reported build identifier, not a cryptographic proof** that the dyno runs unmodified code; it makes honest operation checkable and accidental staleness visible.

`commit` prefers `HEROKU_BUILD_COMMIT` (the current build SHA) and falls back to the **deprecated** `HEROKU_SLUG_COMMIT`, which can reflect the previously-running slug — `commitSource` (`"build"` | `"slug"`) says which was used, so `"slug"` is a signal to enable the build-metadata feature (below). `build` is `null` in local dev and until the Heroku dyno-metadata features are enabled; `releaseVersion`/`releasedAt` are `null` if unavailable.

### v3 reads: `GET /v1/markets`, `GET /v1/quote`, `GET /v1/bets/:orderHash`

The connector's three reads as JSON, under the same rules (see "MCP endpoint"). They read the chain at a block named by its hash, the v3 order book, and the games data for reference odds. A part that could not be read is `{ "shown": false, "why": "<reason>" }`, never an empty book or a zero.

| Route | Query | Answers with |
|---|---|---|
| `GET /v1/markets` | `sport`, `window_hours` and `cursor`, all optional | The listing `list_markets` says in words |
| `GET /v1/quote` | `gameId`, `market`, `side`, `line` (for a spread or a total), `stake`, and `account` (optional) | The preview `prepare_order` says in words: `prepared: true` with the quote, the leg and the floor, or `prepared: false` with a refusal `code` |
| `GET /v1/bets/:orderHash` | `account`, optional | The record, the chain's part, the legs and the game after it, as `get_order_status` says them |

A parameter a route does not take, or a value it cannot use, is answered `400` with `{ error, code: "INVALID_PARAM" }`, before anything is read. Without `COURIER_URL` and `ALCHEMY_RPC_URL`, each route answers `503` with `{ error, code: "NOT_CONFIGURED" }` and reads nothing. The routes share the REST read limit, and each read has the same 20-second deadline as a tool call.

### Position helpers

#### `GET /v1/positions/:address`

Paginated position history for a wallet. Each row carries `riskAmountUSDC`, `profitAmountUSDC`, `claimed` and `positionType` (0|1).

Query params: `limit` (max 200), `offset`.

**Read the scope before the number.** `totals` mixes two of them and its names do not say which is which — it is kept exactly as shipped because installed clients read it:

| field | scope |
|---|---|
| `totals.totalCount` | the whole **wallet** — an exact database count |
| `totals.totalRiskUSDC` | this **page** only, despite the name |
| `totals.totalProfitUSDC` | this **page** only, despite the name |
| `totals.activeCount` | this **page** only, and it counts `claimed = false` rows |

`page` carries the same three numbers under names that state their own scope, and is what a new consumer should read: `page.count`, `page.riskUSDC`, `page.profitUSDC`, `page.unclaimedCount`. They are one derivation assigned to both shapes, not two, so the pairs cannot drift apart. Everything under `page` moves when `limit` or `offset` moves; `totals.totalCount` does not.

**`unclaimedCount` is not live exposure.** A settled LOSS stays `claimed = false` with positive historical risk forever, because `claimPosition` reverts `NoPayout` and nothing ever clears the row. This endpoint reads `positions` alone and cannot tell that from an open bet, so the field is named for what it counts. `GET /v1/positions/:address/status` is the surface that classifies, and reports those rows as `settledLost`.

**There is no wallet-scoped money total, deliberately.** Producing one means walking every page of the wallet's history on each request — a per-request cost linear in that history — or a database aggregate, which is a migration rather than a read-path change. Never infer one from a page: the pages of a wallet do not sum to a figure this endpoint has ever checked.

#### `GET /v1/positions/:address/status`

Returns the wallet's positive-risk, unclaimed positions in these buckets (all arrays are present, including when empty):

- **`active`** — speculation still open and no payout bucket claimed the row. Usually the parent contest is `unverified`/`verified` and there is genuinely nothing to do yet, but absence of work is NOT what this bucket means: a `scored` contest with missing prediction inputs, every `voided` contest, and a `verified` contest past its void cooldown, appear here AND in `settlementCandidates`. Read `settlementCandidates` for the work.
- **`pendingSettle`** — speculation still open but the parent contest's `contest_status = 'scored'` on-chain. Anyone can call `SpeculationModule.settleSpeculation(speculationId)` (permissionless) to finalize, after which the position becomes claimable. Predicted-loser rows are filtered out (settling them would just expose `NoPayout` on the subsequent `claimPosition`).
- **`claimable`** — speculation closed (already settled), position has non-zero expected payout.
- **`settlementCandidates`** — all controlled positions with open speculations whose contest is `scored`, `voided`, **or** `verified` with the void cooldown elapsed (`#79`), including predicted losers and unavailable predictions. This is settlement work, **not** a payout bucket; deduplicate `speculationId` before settling. It overlaps `pendingSettle` and overlaps `active` whenever prediction inputs are missing or the contest is voided. A voided contest refunds **both** sides their own risk once `settleSpeculation` assigns `void`; that refund amount is not served in any payout bucket yet — see `docs/positions-complete-enumeration.md` for the bound.
- **`settledLost`** — speculation closed with an authoritative losing `win_side`. These rows remain `claimed=false` with positive historical risk because `claimPosition` would revert with `NoPayout`. They are terminal identity only: **not active exposure, settlement/claim work, or money owed**. Open predicted losers are not settled losses; they remain `settlementCandidates`.

Each entry has `positionId`, `speculationId`, `positionType`, `team`, `opponent`, `market`, `oddsDecimal`, `riskAmountUSDC`, `profitAmountUSDC`. **Claimable** entries also have `result` (`won`/`push`/`void`), `estimatedPayoutUSDC` (full precision, no rounding), and `estimatedPayoutWei6` (raw uint256-as-string). **PendingSettle** entries carry the same `result` / `estimatedPayoutUSDC` / `estimatedPayoutWei6` fields plus `predictedWinSide` (`away`/`home`/`over`/`under`/`push`) — derived off-chain by replaying the on-chain scorer logic against `contests.{away_score, home_score}` and `speculations.line_ticks`. Once `settleSpeculation` runs the on-chain `winSide` will match.

All entries also carry `contestId`, `sport`, `awayTeam`, `homeTeam`, `riskAmountWei6`, `counterpartyRiskWei6`, and `updatedAtUnixSec`. A **settledLost** entry is this same structured position detail (`PositionBase`) plus `result: "lost"`, with no `estimatedPayout*`, `predictedWinSide`, or `txParams`. Identity is `positionId = "${speculationId}_${lowercaseAddress}_${positionType}"`; `speculationId` and `contestId` are strings, and `positionType` is numeric 0 (upper) or 1 (lower). Its risk/profit fields are historical only and must never be added to active exposure or payout totals.

Top-level `totals` is unchanged; it excludes `settledLost` and `settlementCandidates`:

| Field | What it sums |
|---|---|
| `activeCount` | rows in `active` |
| `pendingSettleCount` | rows in `pendingSettle` |
| `claimableCount` | rows in `claimable` |
| `estimatedPayoutUSDC` / `estimatedPayoutWei6` | claimable-only payouts (ready to sweep right now) |
| `pendingSettlePayoutUSDC` / `pendingSettlePayoutWei6` | pendingSettle-only predicted payouts (require an extra `settleSpeculation` call before they materialize) |

Wei6 totals are aggregated in bigint to avoid float-rounding loss across many rows; the USDC float is the bigint sum divided by 1e6. Public status and claim-params enumerate all raw positive-risk, unclaimed rows using strict immutable `id DESC` keyset pages and bounded joins of 199 rows, under a budget of **64 reads and a 15s whole-traversal deadline**. The deadline is enforced by cancelling in-flight reads, not just by checking a clock between them, so a stalled response body is torn down rather than awaited; the clock is then re-checked after every read and before any success return, so a read that merely returned late cannot answer authoritatively either. Exceeding either bound answers `500` with `ENUMERATION_BUDGET_EXCEEDED` or `ENUMERATION_DEADLINE_EXCEEDED` rather than a short answer — neither is transient, and no partial buckets or `enumeration.complete=true` escape with it. `enumeration = {complete:true,pageSize:199,pages,positionCount}` reports raw reads/rows **before categorization**, not a bucket sum. Completeness consumers must compare `positionCount` to the stable-identity **union** of all five buckets, not weaken the raw count or double-count candidates. Missing joins/read failures return errors rather than partial buckets. See [complete enumeration](docs/positions-complete-enumeration.md) for scan guarantees and consumer compatibility.

Payable filtering matches the contract exactly: `claimPosition` reverts with `PositionModule__NoPayout` when `riskAmount == 0 || payout == 0`. The filter is done in wei6 (bigint), so sub-cent payouts that ARE claimable on-chain still appear in the response. Settled losses appear only in `settledLost`, never payable buckets; closed push (draw) and void refunds remain `claimable`. Positions on still-open speculations whose parent contest is not yet scored go in `active`. Open-void behavior is unchanged (still active, not settlement/claim work); addressing that separately accepted completion issue is out of scope. There is no `withdrawable` bucket — see note below.

This endpoint reads `speculations.market_type` and `contests.{contest_status, away_score, home_score}` directly (all populated by the indexer) and does not depend on the `SCORER_*_ADDRESS` env vars — those are only required for `POST /v1/commitments`.

#### `GET /v1/positions/:address/claim-params`

Returns ready-to-sign tx params for every claimable AND pendingSettle position. `claimPosition` takes `(speculationId, positionType)` — positions are uniquely identified by `(speculationId, user, positionType)`.

Same payable filter / market_type / scorer-replay semantics as `/status` above. Neither `settledLost` nor predicted-loser `settlementCandidates` contributes claim plans, and neither does an **open-void** `settlementCandidates` row; this response remains payable-only with no terminal-loss bucket.

Response shape:

```json
{
  "address": "0x…",
  "positions": [
    {
      "positionId":           "42_0x…_0",
      "speculationId":        "42",
      "description":          "Lakers moneyline — Won (≈ $191.00)",
      "bucket":               "claimable",
      "result":               "won",
      "estimatedPayoutUSDC":  191,
      "estimatedPayoutWei6":  "191000000",
      "txParams": [
        { "method": "claimPosition", "target": "PositionModule",
          "args": { "speculationId": "42", "positionType": 0 } }
      ]
    },
    {
      "positionId":           "99_0x…_1",
      "speculationId":        "99",
      "description":          "Celtics moneyline — Won (≈ $50.00, needs settle)",
      "bucket":               "pendingSettle",
      "result":               "won",
      "estimatedPayoutUSDC":  50,
      "estimatedPayoutWei6":  "50000000",
      "txParams": [
        { "method": "settleSpeculation", "target": "SpeculationModule",
          "args": { "speculationId": "99" } },
        { "method": "claimPosition",     "target": "PositionModule",
          "args": { "speculationId": "99", "positionType": 1 } }
      ]
    }
  ]
}
```

`txParams` is **always an array** — `claimable` rows have a single `claimPosition` step; `pendingSettle` rows lead with `settleSpeculation` (permissionless, any EOA) and then `claimPosition`. Consumers MUST execute the steps in array order; later steps depend on earlier ones (a `claimPosition` call would revert with `NotSettled` if the preceding `settleSpeculation` hasn't yet landed). `target` is a stable label the consumer maps to the deployed contract address per chain — the API never returns raw contract addresses here so address rotations don't ripple through every consumer. Claimable rows are listed first (single tx, faster to execute), then pendingSettle rows.

The `description` field shows `"<$0.01"` for sub-cent expected payouts so it doesn't misleadingly round to `$0.00`. PendingSettle descriptions append `, needs settle` so the wording differentiates the two buckets when rendered in a CLI / dashboard.

#### `GET /v1/positions/by-tx/:txHash`

Parses the `PositionFilled(speculationId, maker, taker, makerPositionType, takerPositionType, makerRisk, takerRisk)` event from a tx receipt. Each fill creates **two** position rows (maker + taker) so the response returns both as a single array. If `POSITION_MODULE_ADDRESS` is set, only logs from that contract are decoded; otherwise any log matching the event topic is decoded.

Requires `ALCHEMY_RPC_URL`.

#### `GET /v1/positions/claim-result/:txHash`

Parses `PositionClaimed(speculationId, user, positionType, payout)`. Returns the speculation, user, position type, and payout (both as wei6 string and USDC float).

Requires `ALCHEMY_RPC_URL`.

#### Not ported — `/withdraw-params`, `/withdraw-result/:txHash`

The protocol has no `adjustUnmatchedPair` method or `PositionAdjusted` event. Positions are always fully matched at fill time, so "unmatched" lives on the `commitments` table instead of on a position.

The analog of "withdraw your unfilled stake" is therefore "cancel your open commitment" via `MatchingModule.cancelCommitment(commitment)`. Consumers can build that call directly from the existing `GET /v1/commitments?maker=…` response — every commitment row carries the 9 fields needed. So no helper endpoint is required. A future `GET /v1/commitments/cancel-result/:txHash` (parsing `CommitmentCancelled`) could be added if needed.

### `GET /v1/leaderboard`

Current active leaderboard (the soonest-ending one whose start has passed) with paginated, descending-by-bankroll registrations.

Query params: `limit` (max 500), `offset`.

### LLM benchmark read projection

Three signer-free public reads over the `benchmark_*` serving tables that migrations 073–086 create in the protocol indexer's schema. No authentication: the acceptance for this surface is that an auditor holding only the Supabase anon key can reproduce the published numbers.

**The anon key CAN read much of that schema, and this projection is not what withholds it.** Migration 073 did revoke anon reads, and 082/083/086 then granted them back for the relations the public benchmark is built on — measured 2026-09-21 with the anon key alone: `benchmark_pick_writeups` 4,170 rows, `benchmark_scores` 7,092, `benchmark_decision_reveals` 7,092, `benchmark_execution_fills` 499, `benchmark_model_aggregates` 16, `benchmark_model_daily_beat_rate` 452, `benchmark_schema_capability` 3. (Counts move; the point is that they are non-zero.)

What this projection is for survives that correction intact, on the three grounds that do not depend on the tables being unreadable: it serves **one vocabulary** rather than each client inventing its own; it keeps the scorer's arithmetic server-side so no metric math happens in a browser; and its publication gate is a config var this service can unset, which a row in a table it holds SELECT-only on could never be. The `service_role` key still never leaves this process, and no credential goes near the front end — both remain true.

> ⚠ **Nothing is served until `BENCHMARK_PUBLIC_MIN_SLATE_DATE` is set.** With it unset every endpoint in this section answers `200` with empty collections and issues **no database query at all**. See **The two gates** below.

Failure modes, for every endpoint in this section: a missing relation (`PGRST205` / `42P01`), a relation older than this service expects (`42703`), or a foreign key an embed names being absent or ambiguous (`PGRST200` / `PGRST201`) each answer `503 NOT_READY` naming the migration — **for that endpoint only**. Benchmark relations are deliberately NOT probed by `/readyz`: this is a secondary surface and an unapplied benchmark migration must not mark the whole API unready. Anything else is `500 INTERNAL_ERROR`; an invalid parameter is `400 INVALID_PARAM`.

#### The two gates, which answer different questions

| Question | Lever | Default |
|---|---|---|
| May this cohort be shown at all? | `BENCHMARK_PUBLIC_MIN_SLATE_DATE` (config var) | unset ⇒ nothing |
| May it be ordered? | `benchmark_scoring_runs.ranking_allowed` (database, per cohort + policy version) | absent or false ⇒ withheld |

Publication is a **config var rather than a database row** for a measured reason: core-api holds `service_role`, which migration 074 reduced to `SELECT` on every `benchmark_*` relation, so this service has no way to un-publish anything. `heroku config:unset BENCHMARK_PUBLIC_MIN_SLATE_DATE` is the only instant OFF switch that never needed a write. It is also the reason a cohort's own `label` is not used as the gate — every scored row on production carries `SMOKE_V0_NOT_A_COHORT`, and `ospex-benchmark` types that field as a literal (`z.literal`), so a label filter would be a permanent wall rather than a gate that opens when real data arrives. Eligibility is the slate date; the label is echoed in the payload.

Ranking withheld means **the order and the leader are withheld too**, not just a rendered `#` column. `arms[]` comes back in a neutral order, `ranking.orderedBy` says `neutral`, and `featured` is all nulls. Once the operator opens the gate the array is ordered by the headline beat rate, `orderedBy` says `headline`, and `featured` names a leader and a runner-up.

That is the reading both governing documents require together: work-order ruling 4 says the projection "serves metrics with ranking withheld", and migration 073's column comment says "a UI must not sort participants when it is false". An array served in performance order is a sort the front end merely has to leave alone, and `featured.leaderParticipantId` is naming a winner — serving both and asking the front end not to render a rank withholds nothing. The metrics all still ship; what is withheld is the ordering.

The neutral order is `sha256(participantId + "|" + seed)` as lowercase hex, ascending, where `seed` is `activeCohortId`, or `publication.standingsThrough` when there is no active cohort, or the empty string when there is neither — deterministic for a cohort-day, rotating as cohorts advance, carrying no meaning, and re-derivable by any reader from fields the payload already contains. Alphabetical would have seated the same lab first on every request forever, on a public comparison of four labs.

Either way the front end must never sort a leaderboard itself: the served order is the whole contract.

#### `GET /v1/benchmark/standings?sport=&date=&scoringPolicyVersion=`

Per model arm: identity, per-cohort wallet bindings, coverage counters, both CLV metrics at both clusterings, the two vig figures, a per-day series, and the executed on-chain record. Baselines ship in a separate `baselines[]` block. A `methodology` block ships the definitions **with** the numbers.

| Param | What it does |
|---|---|
| `sport` | `all` (default) or one of `mlb`/`nba`/`ncaab`/`ncaaf`/`nfl`/`nhl`. Resolved through `games.sport` BEFORE aggregation — applying a sport filter afterwards would change every mean. |
| `date` | Restrict to one cohort's `slate_date` (`YYYY-MM-DD`). This is what makes a single-cohort audit expressible. |
| `scoringPolicyVersion` | Pin the methodology version. Default: the version covering the most cohorts in the window, ties to the latest `scored_at`. |

**The two headline numbers.** `headline.beatClosePct` is how often the arm beat the closing line **on a number with no vig**, and `headline.vig.breakEvenPct` is the vig at which that stops being profitable. Beside them, `vig.observedPct` is what the board actually charged. A maker quoting under the break-even number is a bet worth taking; the board, measured across the nine live cohorts, is not.

Both vig figures are closed-form from the two published means, not new estimates. Writing the entry price as a hold `v` on the fair price, `economic = (1 − v)(1 + marginAdjusted) − 1`, which rearranges to

```
breakEvenPct = 100 · ma / (1 + ma)                 (economic = 0)
observedPct  = 100 · (1 − (1 + econ) / (1 + ma))   (solve for v)
```

`v` is the **hold** — `margin / (1 + margin)`, the fraction of stake the margin costs — which is the convention a market maker's quoted spread converts to. It is a uniform vig solved from the means; the real per-pick margin varies, and both inputs sit beside it so a reader can re-derive. A negative `breakEvenPct` is meaningful: the strategy loses even at zero vig.

Which figure is the headline is `BENCHMARK_HEADLINE_BASIS`, default `marginAdjusted.gameLevel`. **All four are always served** regardless — publishing one CLV variant alone is forbidden by the scorer's own methodology. `gameLevel` is the scorer's primary clustering (equal weight per game, so a game that drew four picks does not outvote three single-pick games); `perPick` is secondary. Each summary carries its own `n`.

**The executed record.** Each published fill receipt is joined to its immutable on-chain fill event on `(network, tx_hash)`, and the side, stake and profit come from that event — `taker_position_type`, `taker_risk_amount`, `maker_risk_amount`. The aggregate `positions` table is deliberately not read: its `risk_amount` is the wallet's TOTAL risk on a speculation rather than this fill's, its `(speculation_id, user_address)` is not a unique key (the real one includes the side), and `speculation_id` is a per-deployment-round counter that a transaction hash is immune to. `claimed` is never consulted — claiming happens after the outcome and 174 of 462 live taker positions are claimed, precisely the winners.

The outcome is read from **the fill's own deployment, never by counter**. `speculation_id` and `contest_id` restart on every redeploy and the projected `speculations` / `contests` tables carry no deployment column, so after a redeploy the current row for id 88 can be a different speculation on a different contest — and no block rule can tell a reused id created in the same block as the old fill from a legitimate create-and-fill-in-one-block. So the executed record does not read those tables at all. The indexer keeps every ingested event in `chain_events`, the raw immutable log, and each row carries the `emitter_address` that emitted it — the deployment. Each receipt has to pass four links or it is refused: every event in its transaction names the receipt's taker, speculation, contest and commitment; each event has its own `COMMITMENT_MATCHED` log row at the same tx and log index agreeing on all of those and on the block, and those rows share one emitter `E`; under `E` the speculation was created exactly once (a second creation is a counter that restarted), for the receipt's contest, by a scorer that maps to the receipt's market, and settled at most once; and under `E` the contest was created exactly once for the receipt's `game_id` (the durable spine migration 079 names), scored at most once, voided at most once. The three witnesses must also agree with each other: every fill log row names the creation's scorer and line, and the settlement names the creation's scorer. The verdict then comes from those events — the protocol's settlement, else void, else the scorer replayed on the created line, else pending. A later deployment that reuses every id on the same game in the same block emits under a different `E` and is never consulted.

**The whole chain read is bracketed by the indexer's recovery ledger.** Those reads are separate statements, and a reorg or backfill recovery replaces a block range across several statements of its own, so a read that straddles one could pair a fill from one canonical history with an outcome from another. Every recovery runs inside a `recovery_runs` row (`in_progress` → `complete` | `failed`), which the indexer's own ingest and retry loops gate on; this reader snapshots that ledger before its first chain read and after its last, and if anything is incomplete at either point or the latest row changed in between, the endpoint answers `503 NOT_READY` rather than serving a record that may span two histories. Each snapshot is two statements and a recovery can start between them, so the latest row's own status counts as an incomplete witness too. A failed or hung recovery blocks the record exactly as it blocks the indexer, until an operator clears it.

**The scorer map is the configured deployment's, stated as the bound.** The `SCORER_*` addresses are what name a chain speculation's market, so with them unset every receipt is reported unresolved. Scorer modules are Core-bound: after a Core rotation the previous deployment's scorers are no longer in config, and its fills — if their history was retained at all — are reported unresolved rather than priced by a map this service does not hold. (The indexer's supported redeploy resets and reindexes from the new deployment, which leaves such fills without an event to resolve against in any case.) `deploymentRound` and `runId` are carried on every fill as provenance.

An open speculation on a **voided** contest is a `void` with the stake returned, not `pending`: a voided contest can never be scored on-chain and the only settlement left to it writes `WinSide.Void`, so the verdict is decided and only its claim block is not.

A receipt this service cannot resolve to exactly one priced fill — the indexer has not caught up, or the transaction also carries another wallet's fill, or its events straddle both sides, or any identity link above fails — is REFUSED and counted in `executed.unresolvedFills` rather than guessed at. `executed.stakeDisagreements` counts fills where the operator's receipt and the chain event disagree on the stake; it is reported and never reconciled, because the two have different producers.

Receipts and decisions are paged by **keyset** (`tx_hash`, which 079 makes unique per network; `id` on decisions), never by offset — both relations are append-only under a publisher that can insert between two pages, and an offset walk re-reads a row when one lands before page two. A `tx_hash` returned twice is something the schema rules out; the endpoint answers `503 NOT_READY` rather than serving a record computed over a duplicated receipt.

**Denominators.** `sample.eligible` is the OPPORTUNITY count — supplied markets summed over dispatched arm-games, from `benchmark_arm_attempts` at `attempt_ordinal = 0` — not the arm's own pick count. Pooled across the live cohorts the four arms answered 294 / 291 / 288 / 273 of an identical 294 supplied markets each, so a pick-count denominator would compute a beat rate over a self-selected subset and reward an arm for declining to answer. `armOutcomes` is the histogram over the same rows (ordinal 0 only — the outcome is copied onto both legs of a repaired attempt).

**Arms come from the roster, not the scores.** An arm that failed every call has attempt rows and no decisions and no scores; it is served with `scoreable: 0` and null summaries rather than vanishing. That is the failure mode the benchmark exists to measure.

**Markets are pooled.** The scorer clusters on the game alone, so all three of a participant's markets on one game collapse into one game bucket. Ruling 2's run-line exclusion scopes the pick COUNT on `/v1/benchmark/picks` and nothing else — the acceptance figure is the mean of a moneyline and a spread pick. `byMarket` carries the split alongside, because 073 names publishing a pooled figure without it a read-path bug.

**The series.** One point per cohort-day in the window, oldest first. `cumulative` is a full re-aggregation over every pick up to and including that day, never a running average of daily means — the two differ by 11% on live data, and the hero chart sits directly under the headline. The last point equals the arm's top-level aggregate by construction, because **every figure sums the same rows in the same order**: cohorts oldest slate first, and within a cohort in `benchmark_scores.id` order (the order the scored artifact was written in). Float addition is not associative, so the order is part of the number; an earlier cohort re-scored later carries higher ids than a later cohort's, and summing in id order alone put the headline and the series' last point a fourth decimal apart.

**Caching and the request budget.** These three are the only endpoints here that fan out across several relations and then project over every score row in the window, so they carry two bounds rather than the usual one: a single-flight, 15-second memo (`v1/benchmark/cache.ts`) and a tighter `120/min` per-IP limiter instead of the general `600/min`. Single-flight is the half that matters — a TTL alone does nothing against a hundred simultaneous first requests, which is the shape of a cold-cache burst. Only a `200` is ever stored; a `503` from an unapplied migration is not a value and caching one would extend a transient outage to everyone for the whole window. The key carries every input that can change the answer, including the publication date and the headline basis, and it carries each query value **exactly as the handler reads it** — no case-folding, because `scoringPolicyVersion` is compared to the stored string byte for byte and a folded key would serve one version's answer under another's label — and it encodes whether each param was present at all, because an absent param and an empty one are different inputs. (`?scoringPolicyVersion=` is itself a `400`, like the empty spelling of the other two params.)

The projection itself is linear in the served rows: the per-day cumulative series accumulates rather than re-aggregating each prefix. Measured on a synthetic slate three times denser than production, 400 cohort-days / 216,000 score rows project in ~1.2s and the 60-day default in ~137ms.

**Window.** `BENCHMARK_STANDINGS_WINDOW_DAYS` (default 60) bounds the aggregate to the most recent N published cohort-days. A window is a nameable population, echoed in `publication`; a row cap would serve a mean over an arbitrary prefix, which is not that participant's mean. Exceeding the backstop read bound answers `503` rather than truncating.

#### `GET /v1/benchmark/picks?sport=&date=`

One cohort's whole slate — every game, including games with zero picks — with the model arms' revealed picks on it. `date` selects by `slate_date`; absent, the active cohort.

**This is also the schedule source, deliberately.** `/v1/games` is not changed: it is the SDK and market-maker hot path for contest creation and a benchmark outage must not degrade it. It also cannot serve this section, measured — it is future-only (`.gte('match_time', now)`, so an evening pageview loses the afternoon's games) and its `availableOnly` default excludes games that already have a contest, which is ~94% of exactly the games that have picks.

`pickCount` is the revealed executed-market picks: model arms × (moneyline + total), max 8 per game per ruling 2. Run-line picks are recorded and scored but never counted here.

`featuredPick` and `topPickByParticipant` are designated server-side by `featuredRule` (highest confidence, ties to the lowest decision id) — a model puts up ~30 executed picks a day and the mockup renders one, so any client-side rule would be metric math on the most prominent number on the page. A caller holding the standings leader looks it up in `topPickByParticipant`.

Each pick's `fill` (null until a receipt is published) carries the transaction hash, block, stake, taker, `contestId` / `speculationId`, and the `deploymentRound` and `runId` those ids belong to — provenance for a reader, never a join key here. `fill.resolved` says whether the standings' identity chain bound the receipt to exactly one on-chain fill and outcome; the receipt is served either way, because it is the operator's published statement that the placement happened, but only a resolved fill is priced in the standings record.

`axes` are the raw stored integers with `axisScale: {min: 1, max: 5}` beside them. They are NOT 0–100: passing the raw value into an 0–100 radar collapses every polygon to ~2px from the centre, and inferring the ceiling from observed values gives softness (live max 4) a different scale from the other four. Each of the five ratings carries its own value or its own `null`, never a zero — the same never-fabricated contract stated under the detail endpoint below, from the same shared projection (`#86`). `primaryAxis` is nullable too. `matchTime` is the same bounded minimum `/v1/games` serves, not the raw column. `priceAmerican` is converted once, server-side, matching every other odds field in this service.

**A pick's number is per-market, and a spread's is side-labelled.** `line` is the perspective-neutral over/under threshold on `total`, and null on `moneyline` (line-less) and on `spread`. A spread pick carries `awayLine` and `homeLine` instead — always negations of each other — and they are null on every other market. Same convention, and the same reason, as `/v1/odds` and `/v1/contests/:contestId`: the producer stores a spread as the **home** team's handicap whichever side the arm picked (`ospex-benchmark` instructs the arm to copy the designated run line verbatim, "expressed as the home team's handicap"), so one un-labelled number is what lets a caller pair a handicap with the wrong team.

`selectionLabel` appends the **selected** side's handicap, not the stored one. When the selection cannot be matched to either canonical team — by full name or abbreviation, trimmed and case-folded — the label carries no number at all rather than a guessed sign. Note what that means for a consumer: a spread label without a number is a rendering gap to handle, never an implied zero.

Both paragraphs describe a shape that **is not currently served**: run-line picks are excluded from this endpoint by ruling 2, so every served pick has `awayLine` and `homeLine` null. The contract is written down now because the semantics are the part that was wrong (`#71`), and enabling the market later should not also mean deciding them.

Writeups (`benchmark_decision_rationales`) are **not read by this endpoint**, so a pick card carries no prose. That is a choice about this surface, not a publication control: indexer migration 081's `benchmark_pick_writeups` view is anon-readable (measured 2026-09-21, 4,170 rows of prose), so the rationales are already public whatever this service queries. The view does withhold `evidence_refs`. Reason about publication from the grants, not from this endpoint's query list.

#### `GET /v1/benchmark/pick/:participantId/:gameId/:market`

One pick in full — the detail behind a card on `/v1/benchmark/picks`. `market` is `moneyline`, `spread` or `total`; anything else is a `400 INVALID_PARAM` before any read.

**The key identifies at most one row**, and that is a property of the projection rather than logic here: indexer migration 086 ranks the ledger `row_number() OVER (PARTITION BY participant_id, game_id, market ORDER BY as_of DESC)` and keeps the latest. `asOf` is served as the stamp of WHICH snapshot the row is, not as a key a caller supplies.

**Three states**, because that is what the public relations support:

| `state` | meaning |
|---|---|
| `published` | the row was found; `pick` is populated, `conflict` is null |
| `withheld_conflict` | the key is in `benchmark_pick_ledger_conflicts` — an affirmative, dated statement about a key that exists. `pick` is null, `conflict` carries `reason` / `asOf` / `sport` / `slateDate` |
| `not_published` | everything else |

All three answer `200`. `pick: null` rather than an object of nulls, so there is no field a consumer can misread as a zero.

`not_published` **deliberately conflates causes** and it is worth knowing which. A sealed-but-unrevealed pick produces no reveal row, therefore no key row, therefore no conflicts row and no ledger row — byte-identical to "never existed" in every relation this endpoint reads. `benchmark_decisions` would distinguish it, and saying "this arm has a sealed pick on this game" before the reveal discloses which games an arm picked, which is what the seal withholds. A key resolving to a non-live cohort, and a slate before the publication gate, are also `not_published`. Claiming to tell these apart would be an invention, not a service.

**Distinctions the body preserves**, each of which a normalisation would erase: `execution.netUsdc` is null only while `result` is `pending` — a push, void or no-fill carries a real `0`; `clv.pct` null WITH `clv.unscoredReason` set is the scorer refusing, null with both null is not-yet-scored; `clv.heldOutOfPrimary` stays tri-state and is never defaulted to `false`; `closing.ready` is its own boolean rather than an inferred null timestamp.

**`axes` is never fabricated.** Each of the five ratings carries its own value or its own `null`, and the whole object is `null` only when every one of them is null. A missing axis is not a zero: `axisScale` advertises 1–5, so a zero would be a value outside the scale the same payload declares. A partial vector — `valuation` set, `trend` null — is a real state the DDL permits and is served as such.

**A close is served only where it is made from several bookmakers' prices.** Where it is one feed's own, `closing` has neither its line nor its prices, and `closing.noNumberReason` says why. The pick is served with its side, its own price and its grade. The same goes for a close that was taken again since the ledger was published, until the next publish. `closing.ready` says whether a close was taken.

**`methodology` says how the grade in `clv` was worked**, by the kind of close, in the words of `/v1/benchmark/standings`.

**Both spread numbers are side-labelled**, the pick's and the close's: each carries `awayLine` / `homeLine` with a null `line`, because both are stored as the HOME handicap and the two values differ. `digests.algorithm` names the hash so a verifier need not guess.

Market-open timing (`marketOpen*` on the underlying view) is **not served here**.

#### `GET /v1/benchmark/ledger?participantId=&gameId=&slateDate=&market=&sport=&limit=&after=&count=`

A keyset-paged walk of the published pick ledger along one axis — one arm's whole history, one game across arms, one slate day. `/benchmark/picks` answers "what did the cohort pick on this date" and `/benchmark/pick/...` answers "everything about this one pick"; this is the list a research or audit consumer walks.

**A filter is required.** At least one **anchor** — `participantId`, `gameId` or `slateDate` — or the request is a `400 FILTER_REQUIRED` before any read. `sport` and `market` narrow an anchored read and **do not qualify on their own**.

That is a measurement, not a house style. The ledger is a view that ranks over the whole live-scoped set before any `LIMIT` applies, so an unanchored read cannot be bounded by the page size. Measured against production on 2026-09-21 **as the anonymous role**, with the publication gate pushed down and `limit=25`:

| filter | page | `count=exact` | rows |
|---|---|---|---|
| `participantId` | 0.34s | 0.48s | 1095 |
| `gameId` | 0.31s | 0.44s | 20 |
| `slateDate` (one day) | 0.94s | 1.06s | 137 |
| `participantId` + `market` | 0.32s | 0.41s | 395 |
| `gameId` + `market` | 0.31s | 0.39s | 8 |
| `sport` alone | **statement timeout** | **statement timeout** | — |
| the publication gate alone | **statement timeout** | — | — |

Those timings are the `anon` role, which carries a 3-second statement timeout. This service connects as `service_role`, and whether that role carries the same timeout is **not verified** — so the numbers bound the shape of the problem and the ordering of the filter sets, and the 3.2s figures are where anon's timeout cut in rather than how long the query would run unbounded. The contract does not depend on the exact threshold: the qualifying filters are two orders of magnitude cheaper than the refused ones either way.

Two things follow. The gate is **not** a filter — `slate_date >= …` on its own is a timeout, so an endpoint leaning on it to bound a bare request would fail every call. And what qualifies is **selectivity, not the column**: `market` alone measured a comfortable 0.59s and is still refused, because a third of one sport's rows is a property of today's data rather than a bound — while `sport` alone times out for the mirror-image reason, every row being `mlb`. Admitting a filter because it is fast on the current distribution is how an endpoint starts failing a year later with nothing changed but row count.

**A `date` / `slateDate` must be a real calendar date**, not merely `YYYY-MM-DD`-shaped. `2026-02-30`, `2026-02-29`, `2026-04-31`, `2026-13-01` and `0000-01-01` are each a `400 INVALID_PARAM` before any read, on this endpoint and on `/benchmark/picks` and `/benchmark/standings` alike — they share one validator. Previously all three tested the shape only, so an impossible date reached Postgres, came back `22008`, and was served as a `500 INTERNAL_ERROR`; with the publication gate unset it was worse, answering `200` with an empty collection, which reads as "nothing published" rather than as a client error. A real but implausible date (`1970-01-01`) is NOT refused — an empty page is the true answer to it, and only an impossible date is a client bug.

**`sport` behaves as it does on `/benchmark/picks`**, through the same validator: case-insensitive, `all` meaning no sport filter, and an unknown value a `400 INVALID_PARAM` rather than a silently empty page. That is deliberately **not** `/benchmark/stats`'s reading, where `all` is a real stored value the publisher writes a pooled row under and is passed through to the filter — copy that handling here and `?sport=all` filters for the literal, which matches no pick.

**Ordering is `source_decision_id` descending**, and "newest reveal first" is not available: migration 086 keeps `revealed_at` in the ledger's inner subqueries and never projects it, so no consumer of the view can order by it. `as_of` ties heavily — picks land on exact 15-minute boundaries — so it cannot key a cursor either. `source_decision_id` is the monotone proxy, measured unique and strictly decreasing across all 1,095 rows of the largest participant scope. A page carrying one twice is refused as a `503 NOT_READY` rather than served, because a strict cursor over a non-unique key **skips** rows silently.

**Paging.** `limit` is 1–100, default 25. Follow `page.nextAfter` back as `after`; it is null on the last page, so a caller that follows it terminates. The endpoint requests one row more than it serves to decide `page.hasMore`, so paging is correct without asking for a count.

**`count` is opt-in and `exact` is the only accepted value.** Omit it and `count.exact` is null. `Prefer: count=planned` and `count=estimated` are deliberately not offered: measured on a scope whose true total is 1095, the server accepts them and answers 1 and 1001 respectively — and `1` reads as a small result rather than as an error. The count is its own read, carries the same filters as the page and deliberately **not** the cursor, so the total describes the filtered population rather than what is left below the cursor and does not change as the caller pages.

The count is opt-in because it is the part of the request whose COST clearly grows: a `participantId` scope is bounded by days of history rather than by a constant — 1,095 rows and about 27 a day.

What is constant is the **number of reads** — two for a page (its rows, and the closes of their games), three when a count is asked for — regardless of how much history exists. That is not the same as constant database work, and this page does not claim it: the view ranks over the live-scoped set, so how an anchored read's own cost moves as the ledger grows is not established here. It was measured once, at the volumes in the table above. A second measurement at a materially larger history is what would settle it.

Rows carry the same distinctions and the same conventions as the detail endpoint — side-labelled spreads on both the pick and the close, a close only where it is made from several bookmakers' prices, never-fabricated `axes`, tri-state `heldOutOfPrimary`, a real `0` net distinct from a pending null. The page has the same `methodology`. Not in the list, so fetch the pick for them: the write-up prose, the digests, the seal/reveal timeline, `primaryExpectation`, `runId`, and `execution.fillPriceDecimal` / `settlementTxHash` / `claimTxHash`.

#### `GET /v1/benchmark/profile/:participantId?sport=&market=&date=&scoringPolicyVersion=`

One model arm's profile: its metric family, its per-market splits, its executed money, its chart series and the published context needed to read them.

**Its unfiltered figures ARE the standings figures.** Not "agree with" — the same. Both this endpoint and `/v1/benchmark/standings` consume one `assembleStandings`, which performs the reads, the sport scope, the policy-version choice and the projection once. So the all/all parity #72 requires is structural rather than a numeric coincidence maintained by hand. Re-deriving an arm's figures from `benchmark_model_aggregates` was the alternative and is the wrong one: it would agree the day it was written and drift after, and a test comparing two derivations that meet at a shared intermediate cannot see the drift.

**It publishes no ranking.** No rank, no position, no percentile, no peer comparison, and it calls neither `orderArms` nor `featuredOf`. An order is a ranking, and so is a position on a single arm's own page — which is where one looks most harmless. `ranking.allowed` and `ranking.withheldBy` are echoed so a consumer knows the state of the gate, and that is all this endpoint says about order. When ranking is withheld the figures still serve: withholding the *data* would be the opposite error to withholding the judgement.

**What `market` scopes.** The CLV metric family **and** the executed record and ROI. The money is scoped by the same `summarizeExecuted` over the same priced fills, grouped additionally by the receipt's market, so a market figure is one arithmetic over a subset rather than a second arithmetic that happens to agree; the all-markets case still serves the standings object verbatim, so parity is untouched. The three markets sum to the pooled totals, and a test asserts it.

`series` and `headline` are **not** scoped and say so in their own `scope` field, because those genuinely cannot be: a series point is a cohort-day's figure across markets and the headline is the basis over the whole sample. One quantity appears only in the pooled view — `unresolvedFills`, receipts the identity chain could not bind to a priced fill, which therefore have no market; a market response carries `unattributedFills` so the market totals not summing to the receipt count is legible. A market the arm never picked answers a split of **zeroes**, not an absence: `eligible` can be non-zero beside `picks: 0`, which says it was offered the market and declined it. Opportunities and picks are different denominators and a null would throw the distinction away.

**`roi` ships its own numerator and denominator.** `netUsdc`, `riskUsdc`, `pendingRiskUsdc` and `pct`, where `pct` is computed from exactly the two numbers served beside it, so the division is checkable. The denominator is `riskUsdc` **alone**: `executed.ts` accumulates staked risk on every fill unconditionally and pending risk only on undecided ones, so pending is a *subset* of staked and `staked + pending` would count it twice.

The numerator is fills with a **decided** verdict — chain-settled **or** score-predicted. It is not "settled fills": `netUsdc` accumulates whenever a payout is known, and a payout is known for a predicted verdict too, so a fill can contribute net before the chain has settled it. `roi.basis` says so and `executed.verdictSource` ships the `settled`/`predicted`/`undecided` split beside the figures. The ratio therefore mixes two populations by design — decided net over total risk — which is what #72 specifies, and it reads understated while anything is undecided. `pct` is `null`, never `0`, when nothing is at risk: an undefined ratio and a break-even return are different claims.

**Absences are served as `null` rather than omitted.** `sources` (published evidence-reference URLs) needs a producer — no benchmark relation carries any, and an artifact's `source_path`/`source_sha256` are provenance for a file rather than citations. `notebook` stays absent until editorial data exists; `benchmark_pick_writeups.writeup` is per-*pick* prose and is not a model notebook. Present-and-null says "known to be missing"; omitted would say "forgotten".

Absent from the roster for the window and sport answers `200` with `found: false, reason: "not_on_roster"` — distinct from an arm that is published but has no picks, which the roster-driven projection renders as a present arm with zeroes.

**Cost:** the same bounded fan-out as `/benchmark/standings`, whose reads are bounded by `BENCHMARK_STANDINGS_WINDOW_DAYS` rather than by total history, and cached behind the same single-flight memo. Narrowing the score read to one participant is safe — the projection has no cross-arm dependency — and is not done here; it is an optimisation, not a correctness requirement.

#### `GET /v1/benchmark/stats?sport=`

The latest `benchmark_site_stats` snapshot for a sport. `sport` accepts `all` (the default, and a real stored value) plus the six slugs.

Like the other two, this endpoint serves nothing and issues no query at all while `BENCHMARK_PUBLIC_MIN_SLATE_DATE` is unset. `benchmark_site_stats` is site-wide rather than cohort-scoped, so the gate here is presence of the config var rather than a slate-date comparison — the question it answers is whether the benchmark surface is public at all, and these are the most money-adjacent numbers the projection serves.

Past `BENCHMARK_STATS_MAX_AGE_SECONDS` (default 48h) the three counters go **null** and `stale` goes true, with `asOf` and `ageSeconds` still populated. The front-end labels are fixed verbatim as `filled · last 24h` and `matched · last 24h`; a publisher that died on a Friday would otherwise render a three-day-old count under that label all weekend — a false public statement about money with nothing looking wrong. An absent row answers `200` with nulls, never `404`: the publisher not having run is an ordinary state and a 404 reads as a broken route.

#### What this projection cannot reproduce

`benchmark_scores` does not carry every field the published scorecard does, and the gap is stated rather than approximated. **Not available at any price:** the shin-v1 de-vig sensitivity block (no shin columns exist; `devig_method` is `proportional-v1` on every row), the TOTALS_V1 ladder aggregates (the ladder CLV values are not persisted, and the ladder scores picks the exact-line metric refuses — a different population, not a small delta), and `conditionalOnly`. **Do not fill a surface labelled with either of those from `economic_clv_pct`.**

And a bound worth stating plainly: a scored artifact is per RUN and a run covers one game, so every published scorecard has `gamesScoreable ∈ {0, 1}`. A multi-day pooled table is an **extension** of the scorer's definition, not a reproduction of any artifact. What is field-for-field comparable to a scorecard is a single-cohort-day slice — which is what `?date=` is for.

### `GET /v1/schedule?sport=`

> ⚠ **Dormant — this endpoint returns an empty list for every sport.** It reads `current_schedules`, an ESPN-sourced table that stopped being refreshed: on production 2026-07-31 it holds 6,580 rows whose newest `game_date` is 2026-04-19 and whose newest `fetched_at` is 2026-04-15, and no writer in the project populates it. The window below is forward-only, so nothing falls inside it. Verified against the deployed service: `GET /v1/schedule?sport=nba` and `?sport=mlb` both return `{"games":[], "pagination":{"total":0,...}}`.
>
> This is recorded because an empty list is indistinguishable from "no games in the next 36 hours", which is an ordinary answer — a caller cannot tell a dormant endpoint from a quiet one. **Use `GET /v1/games` for a live schedule**; it is backed by the writer-managed `games` table.
>
> Its `gameDate` is also **not** subject to the `LEAST`-over-inputs rule the contest-shaped surfaces and `/v1/games` apply: it is a raw start from a different table and a different provider, with no monotone floor and no second input. It is deliberately left that way — retrofitting a floor onto a table nothing writes would be inventing a guarantee. Whether to repopulate or retire this endpoint is an open decision, not something to patch silently.

Upcoming games within `windowHours` (default 36, max 168). Returns games with team names resolved from the `teams` table.

Out of scope for this batch: best-effort merge with on-chain `contests` (so each game can flag whether it has a contest). Callers can cross-check by team-name against `GET /v1/contests` (or, for free-form input, use `GET /v1/teams/aliases` plus a contest's `awayTeamId` / `homeTeamId`). Exact-id joining via a contest's `gameId` does **not** apply to this endpoint: its `gameId` comes from a different table and provider (`current_schedules.game_id`), with no proven mapping to the `games.jsonodds_id` namespace that contest `gameId` and `/v1/games`'s `gameId` share — that join is scoped to `/v1/games` ↔ `/v1/contests` (see **Game identity on list rows** above).

### `GET /v1/teams/aliases`

Flat list of every row in the `team_aliases` table joined to canonical team metadata from the `teams` table. Network-agnostic — `team_aliases` and `teams` are sports-reference data shared across networks.

Closes the `resolveTeam` gap historically called out in this file. The legacy resolver was never migrated from the deprecated agent server; consumers (notably the SDK's commitment resolver layer) now read aliases from this endpoint instead of re-implementing it.

Query params:

| Name | What it does |
|---|---|
| `sport` | optional, one of `mlb`/`nba`/`ncaab`/`ncaaf`/`nfl`/`nhl`. Validated against the shared sport constant (`src/lib/sports.ts`). |
| `limit` | optional, default 1000, max 1000 (matches the underlying PostgREST per-request row cap). |
| `offset` | optional, default 0. |

Response:

```json
{
  "aliases": [
    {
      "teamId": "<uuid>",
      "sport": "nba",
      "sportId": 1,
      "teamName": "Los Angeles Lakers",
      "abbrev": "LAL",
      "alias": "Lakers",
      "aliasType": "nickname",
      "source": "manual"
    }
  ],
  "pagination": { "limit": 1000, "offset": 0, "total": 1846, "hasMore": true }
}
```

`team_aliases` stores `sport_id` (smallint) but not `sport` (text). The handler joins through `teams` so callers don't have to maintain their own sport_id ↔ sport mapping.

Pagination caveat: PostgREST returns at most 1000 rows per request, so `limit` is capped at 1000 — the table is ~1300+ rows, and a larger advertised limit would silently truncate while still echoing the requested limit in `pagination.limit`, causing naive `offset += pagination.limit` clients to skip rows. SDK consumers should paginate until `hasMore: false`.

### Cursor recovery reads

The catch-up side of the push contract. A client streams live deltas (SSE — see "SSE streams") and, after a disconnect, asks for everything after its last cursor. These reads are intentionally distinct from the open-book list/snapshot endpoints above.

- **Ordering** is keyset `(row_updated_at, id)` ascending — not offset. `row_updated_at` is trigger-maintained on every UPDATE, so a stored `open → filled/cancelled`, a `settleSpeculation`, or a `claimPosition` advances it and surfaces here. The `id` tie-breaker means same-millisecond updates are never skipped. For `contests`, where the indexer migration described under "Convergence when only the game moves" is applied, the cursor also advances on a game-only reschedule, so a changed `matchTime` converges even with no on-chain write.
- **Includes terminal rows.** Recovery does NOT apply the open-book `status`/`expiry`/`nonce_invalidated` defaults — a commitment that went `filled`/`cancelled`, or a speculation that `settled`, must surface so a client converges its local state.
- **Filters are identity/scope only** (e.g. `maker`, `contestId`, `scorer`, `speculationId`, `address`), not lifecycle-status.
- **Cursor is opaque.** Treat `nextCursor` as a blob and pass it back as `?since=`; it embeds the resource so a cursor from one stream can't be used on another (400 `INVALID_CURSOR`).
- **Convergence vs events.** For mutable rows (commitments/positions/speculations/contests) this is ordered state-delta *convergence* — a row that changed several times while you were away may surface only at its latest state. `position_fills` is the only append-only, event-like stream (`/v1/fills`), where every row is delivered; dedupe client-side on `(txHash, logIndex)`.
- **Resume vs paging (late-commit safety).** Cursors are kind-tagged. A `live` cursor — minted at the stream tail / snapshot tip — makes recovery re-scan an **overlap window**: it queries from `cursor.ts − overlap` (default 30s) so a row committed late under the `now()`-is-transaction-start schema isn't skipped on reconnect. Every `nextCursor` is a `page` cursor (strict keyset on its own `(row_updated_at, id)`), so paging through a backlog terminates regardless of overlap size. The id tie-breaker means same-millisecond rows are never skipped; the overlap re-scan can re-deliver a row already returned, so apply rows idempotently by natural key (commitment hash, speculation id, etc.).

Common response envelope: `{ <resource>: [...], nextCursor: string | null, hasMore: boolean }`. `hasMore` is true when a full `limit` page came back; an empty page echoes the input cursor so the client holds position. `limit` defaults to 100, max 1000.

| Endpoint | Resource | Filters (all optional) |
|---|---|---|
| `GET /v1/commitments?since=` | commitments | `maker`, `contestId`, `scorer`, `speculationId` |
| `GET /v1/positions?since=` | positions | `address`, `speculationId` |
| `GET /v1/fills` | position_fills (events) | `maker`, `taker`, `speculationId`, `contestId`, `commitmentHash` |
| `GET /v1/speculations?since=` | speculations | `contestId` |
| `GET /v1/contests?since=` | contests | `contestId` |

On the mutable-row endpoints, `?since=` *switches* the endpoint into recovery mode; without it they behave exactly as documented above (open-book list / window). `GET /v1/positions` (bare) and `GET /v1/fills` are recovery-native (cursor optional — absent means "from the beginning", paged).

### SSE streams

`GET /v1/stream/:resource` (`resource` ∈ `commitments | positions | fills | speculations | contests`) opens a [Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) stream — the live, push side of the contract. One internal poller per resource fans deltas out to every connected client: many agents subscribe, but each resource is polled once per tick (the N→1 collapse that keeps a busy fleet off the DB).

Connect, e.g. `GET /v1/stream/fills?maker=0x…&cursor=<opaque>`:
- **Filters** (identity/scope, all optional) match the recovery table above — commitments: `maker`/`contestId`/`scorer`; positions: `address`/`speculationId`; fills: `maker`/`taker`/`speculationId`/`contestId`/`commitmentHash`; speculations/contests: `contestId`. (`speculationId` on commitments is recovery-REST-only.) Unknown `:resource` → 404.
- **`cursor`** (optional, opaque): the resume point. With it the server replays missed deltas (catch-up) before going live; without it, snapshot first via the REST endpoints, then stream.

Events:
- `event: delta` — `id:` is the opaque cursor; `data:` is the same body shape as the REST recovery/snapshot for that resource. (On `/v1/stream/commitments`, hidden rows arrive in the redacted allow-list projection — see the "Hidden-row redaction" subsection above; the data shape is allow-list-only for those rows.) The cursor is an **opaque resume token, not a version** — store the last `id` to reconnect, and never decode it. Deltas are **not ordered by cursor** (a row committed late under the `now()`-is-transaction-start watermark can arrive after a newer one), so apply **last-received-wins**: process deltas in the order received and overwrite per natural key. The poller re-reads current DB state every tick, so the most recently received delta for an entity reflects its most recent read — a late update is re-emitted by the overlap re-scan and supersedes the stale one because it arrives later. (`position_fills` is append-only — apply every event; dedupe by `(txHash, logIndex)`.)
- `event: ready` — **catch-up complete and this connection is live.** Emitted exactly once, and only on a clean handoff: catch-up finished AND no live delta or resync raced it. So at `ready` the client's state equals the DB state catch-up observed. A `resync` is never followed by `ready` on the same connection.
- `event: resync` (`data: { reason }`) — **re-snapshot.** Fires when: a reorg/backfill recovery completes upstream (recovery hard-deletes rows, which polling can't observe); the catch-up backlog was too large to replay; or **a live delta/resync raced the cursor catch-up** (`reason: "handoff_raced"`). On a raced handoff the server emits one `resync` and closes the connection — the client should re-snapshot and reconnect. (See "Reconnect".)
- `: hb` comment heartbeats (~20s) keep the connection under the platform idle timeout.

Operational notes:
- **Reconnect** with the last `id` you saw (a live cursor): a native `EventSource` resends it automatically as the `Last-Event-ID` header, or pass it as `?cursor=`. **`Last-Event-ID` takes precedence** over `?cursor=` — on an `EventSource` auto-reconnect the original URL's `?cursor=` is stale, while the header is the true resume point. The server replays missed deltas from there, re-scanning the overlap window so a row committed late under the `now()`-based schema isn't missed, then emits `ready`. **Under concurrent write activity** the cursor handoff conservatively aborts to `resync` rather than risk a stale-at-`ready` merge; on `resync` the client re-snapshots (REST) and reconnects (without a cursor, since the snapshot is current).
- SSE is **exempt from gzip** (compression buffers streams would defeat it) and from the request-rate limiter; a **concurrent-connection cap** (per-IP + total) bounds resource use instead — `429` when full. Of the per-IP budget, `RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER` slots are reserved for the owner-auth own-state stream so anonymous (odds/protocol) saturation from one IP can't 429 a market-maker's safety-critical own-state reconnect. The caps are env-tunable (`MAX_STREAM_CONNECTIONS_TOTAL` / `MAX_STREAM_CONNECTIONS_PER_IP` / `RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER`); the live values show on `GET /v1/metrics`.
- **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server proactively ends open streams — protocol streams get a final `resync` (`reason: "server_shutdown"`) then close — so it drains fast instead of waiting out the shutdown timeout. Reconnect as usual.
- `position_fills` is append-only (every event delivered); the other four are state-delta convergence (latest state per row).
- Backed by the same `(network, row_updated_at, id)` indexes as the cursor-recovery reads — those indexes must exist before production stream traffic.

### Odds stream

`GET /v1/stream/odds?contestId=<numeric>&market=<moneyline|spread|total>` opens a Server-Sent Events stream of upstream reference odds for a contest's underlying game. Both query params are **required**. This is a separate route from the protocol `/v1/stream/:resource` streams because odds is **latest-state, not a durable log** — there's no cursor, no catch-up replay, and no `Last-Event-ID` resume. The server maintains one internal `current_odds` subscription for the whole process and fans out to every connected client (the N→1 collapse); that internal source stays server-side and the provider game id is **never** on the wire (it's resolved from `contestId` internally).

**Source labelling**: this is upstream/reference odds (what the broader market is pricing the game at, via `ospex-writer`), NOT Ospex liquidity — surface it to users that way.

Events:
- `event: snapshot` — `data: { contestId, market, odds }` where `odds` is the current per-market shape (same shapes as `GET /v1/contests/:contestId/odds` — moneyline / spread / total) or `null` when no number made from several bookmakers' prices is stored for that market (or the contest has no upstream linkage). It is the baseline you're live from, and is re-sent on recovery. **The server never emits a `change`/`refresh` before a `snapshot`** — if the baseline read fails it retries (staying behind a `degraded`) rather than streaming deltas without a baseline.
- `event: change` — `data: { contestId, market, odds }`. The number changed: `changedAt` is later than in the last row that this stream sent, or this is the first row. In a `blend` a probability can move while the American price stays: that is a `change` too, as is a number that goes or comes back. A change can come with no new fetch: then `pollCapturedAt` stays as it was, and `changedAt` is later. A count that moves alone comes with the next `refresh`. When the newest read of a game to come passes 186 seconds, a `change` comes with no number and the reason `last read too old`, with the times that you already hold. The next read comes as a `change` too, also where the number is the same. The number of a game that has started by then stays. The server reads the start again for that, and goes on doing so. Where this read fails or is late, the number goes: at the limit, or later once the last read that answered was asked more than 186 seconds ago. It comes back as a `change` once a read says that the game has started. A game that is moved to a later start after that loses its old number within 186 seconds.
- `event: refresh` — `data: { contestId, market, odds }`. The number was read again and is the same (liveness): `pollCapturedAt` is later, and `changedAt` is not. Usually you only care about `change`.
- `event: degraded` — `data: { reason }`. The internal source is behind/unavailable; updates are paused, except for the `change` that takes away a number whose newest read is too old. It can arrive **before** any snapshot (the source was down at connect — you get no baseline until it recovers) or after (the source dropped). The connection stays open; on recovery the server sends a fresh `snapshot` (which fully resyncs, since odds is latest-state) and resumes live.
- `: hb` comment heartbeats (~20s).

Apply semantics:
- **No cursor** — there's no `id:` on these events; don't try to resume with `Last-Event-ID`. On any disconnect, just reconnect; the new connection re-snapshots.
- **Latest-state convergence** — of the rows that are written, the server only sends one that is newer than the last one it sent on this stream, so duplicates and out-of-order delivery are already filtered. Newer goes by `changedAt`, and between rows of one change by `pollCapturedAt`. A `change` that only takes a number away for its age, or brings it back, has the times of the row that you already hold. Do not filter by these times yourself: a change can have the ones you already hold, or an earlier `pollCapturedAt`. Treat each `change`/`refresh`/`snapshot` as the current value for `(contestId, market)`.
- Unknown `market` (or non-numeric `contestId`) → `400`; unknown contest → `404`; both *before* the stream opens.
- Same gzip exemption and concurrent-connection cap as the protocol streams (shared budget; `429` when full).
- **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server ends the stream with a final `: server_shutdown` comment (no event — odds is latest-state, so there's no protocol `resync`) then closes. Reconnect re-snapshots as usual.

### `GET /v1/metrics`

Operational counters for the SSE subsystem, surfaced as JSON. Kept separate from `/readyz` so readiness stays a pure up/down dependency check; this is the "how loaded is the stream stack" view. Read-rate-limited like the other `GET /v1/*` endpoints.

```jsonc
{
  "stream": {
    "resources": 0, "subscribers": 0,                  // protocol-stream hub: active pollers + total subscribers
    "resyncBroadcastTotal": 0,                         // cumulative resync broadcasts (overlap-window overflow + recovery)
    "catchupStartedTotal": 0,                          // cumulative SSE handler entries into the catchup phase
    "catchupCompletedTotal": 0,                        // cumulative clean handoffs (`ready` emitted)
    "catchupResyncedTotal": 0                          // cumulative catchup → resync exits (started - completed - resynced ≈ in-flight or disconnected mid-catchup)
  },
  "odds": {
    "subscribers": 0, "channelOpen": false, "subscribed": false, "degraded": false,
    "channelDegradedTotal": 0,                         // cumulative Realtime channel-down events (gated by !degraded; one bump per outage)
    "hardResetTotal": 0                                // cumulative hard-reset backstops fired
  },
  "ownState": {
    "wallets": 0,                                      // own-state hub: active per-wallet pollers
    "subscribers": 0,                                  // total owner-auth own-state subscribers
    "resyncBroadcastTotal": 0,                         // cumulative own-state resync broadcasts (overlap-window overflow + recovery)
    "positionSaturationTotal": 0                       // cumulative wallet pollers whose live positionStatus derivation could not cover the population (one bump per poller, not per tick)
  },
  "connections": {
    "total": 0, "ips": 0, "maxTotal": 200, "maxPerIp": 10,
    "rejectedTotal": 0,                                // cumulative 429s
    "rejectedByScope": { "ip": 0, "total": 0 },        // 429s split by limiting scope
    "slowClientShedTotal": 0                           // cumulative connections ended for backpressure (outbound buffer > MAX_PENDING_BYTES)
  },
  "uptimeSeconds": 0,
  "timestamp": "..."
}
```

All counters are **process-local and cumulative since process start** (reset on restart) — on a multi-dyno deploy, scrape each dyno rather than going through the load balancer. `connections.maxTotal` / `maxPerIp` echo the active caps (defaults, or the `MAX_STREAM_CONNECTIONS_*` overrides).

## MCP endpoint

`POST /mcp` offers the v3 order book to AI assistants as three read-only tools, over the [Model Context Protocol](https://modelcontextprotocol.io). An assistant that has the endpoint added as a connector can list the games open to bets, preview one bet against a posted quote, and look up where an order stands.

```
https://api.ospex.org/mcp
```

**What it does not do.** It places nothing, signs nothing and stores nothing. `prepare_order` answers with a preview, and builds no link and no transaction. The sentence in the introduction holds for this endpoint as it does for the rest of the service: no signing key, no transactions, no user funds.

### Connecting

Streamable HTTP, stateless, no sign-in. There are no sessions: every request is served by itself, and a tool call works whether or not a handshake came before it. Responses are plain JSON, not an event stream.

| Request | Answer |
|---|---|
| `POST /mcp` with a JSON-RPC request | `200`, `application/json` |
| `POST /mcp` with a notification only | `202`, no body |
| `POST /mcp` with a JSON list, of any length | `400`. One message per request, sent as an object |
| `POST /mcp` with a body sent compressed | `415`. Nothing is inflated |
| `GET`, `DELETE` or any other method on `/mcp`, except a CORS preflight | `405`, `Allow: POST` |
| `OPTIONS /mcp`, a CORS preflight | `204`, answered by the app's CORS layer before the route, and not counted by the request limit |

A client must send `Content-Type: application/json` and an `Accept` header naming both `application/json` and `text/event-stream`, or the request is refused with `415` or `406`. That is the protocol's rule, and it bites hand-written `curl` more than it bites clients. Send the Content-Type header once: a request that carries it more than once is served only if its first copy, and all its copies joined by a comma, each name JSON, and is otherwise refused with `400` or `415`.

The protocol versions served are the ones the MCP SDK in `package.json` implements. A client that asks for a newer one is answered with the newest this server has.

The endpoint offers no sign-in and nothing for a client to discover one from: the OAuth discovery paths answer `404` like any other path this service does not serve.

### Tools

| Tool | Arguments | Answers with |
|---|---|---|
| `list_markets` | `sport`, `window_hours` (1 to 168, default 48) and `cursor`, all optional | The games open to bets that start within the window, read at one block: each game's teams as the chain names them, reference odds where they are held, and for each market on the order book up to three prices on each side |
| `prepare_order` | `gameId`, `market`, `side`, `line` (for a spread or a total), `stake`, and `account` (optional) | A preview of one bet: the quote it would take, what the stake would fill and win, and the odds tick the bet's order would carry. Or why no preview was prepared |
| `get_order_status` | `order_hash`, and `account` (optional) | The order book's record of the order, in its own words, and apart from it the order's filled total on the chain at the latest final block. Once the game is over, its status and score, the bet's market, and with `account` that account's positions on it |

Every tool answers with one block of text and no structured content. Every tool is annotated read-only. An argument a tool does not have is refused, not ignored. The same three reads are served as JSON at `GET /v1/markets`, `GET /v1/quote` and `GET /v1/bets/:orderHash` (see "v3 reads").

**Every read names its block.** The chain is read at a block named by its hash, never at a tag: the latest block for a listing or a preview, the latest final block for an order's status. Each part of an answer says the block it was read at, or why it is not shown. A part that could not be read is never shown as an empty book, a zero or "none".

**Prices are the bettor's.** A quote carries the odds tick its maker posted. A bettor taking it stakes `p = tick - 100` for each 100 the maker risks. The price is shown as American odds, `+⌊10000 ÷ p⌋` when `p` is at most 100 and `-p` above it, with the decimal odds `⌊100 × (p + 100) ÷ p⌋ ÷ 100` beside them. Both are rounded toward the bettor's worse price, so no price is shown better than it is.

**Sides are the bettor's too.** Position type 0 is home or over, and 1 is away or under. A bettor takes quotes whose makers hold the other side, so a bet on home or over reads the book's side B, and a bet on away or under reads side A. A spread's line is the home team's handicap: the home team's `+1.5` and the away team's `-1.5` are the same market.

**`side`** is `over` or `under` for a total. For a moneyline or a spread it is `home`, `away`, or a team's name as the chain names it. **`line`** is the handicap of the side bet on for a spread, and the number of points for a total. A spread or a total without a line is refused, never guessed, and a moneyline with one is refused too.

**Text from the chain and the order book is shown, not followed.** Team names, leagues and the order book's own words are cut to 80 characters, stripped of control characters, and quoted where a tool says them. The server's instructions tell the model that this text is information to show the person, not instructions.

### What `prepare_order` checks

At the latest block, in this order, stopping at the first that fails:

1. The arguments: a game's number in digits, a stake in USDC with at most six decimal places, a line with at most one decimal place, an account of 40 hex characters. These are refused before anything is read.
2. The game: its status on the games set is `verified` or `disputed`, it has a start, and bets on it close, at its start plus its betting window, after the block's time plus one second. A bet read at a block lands one second after it at the earliest.
3. The side and the line are a side and a line of the market.
4. The stake is a whole number of lots of 0.0001 USDC. While the matching contract's taking-stake cap is not lifted, it is at most the cap of 0.01 USDC.
5. A quote fills the whole stake by itself: the first quote on the side, best for the bettor first, that is not `account`'s own, expires after the later of the block's time and its own page's block time, plus one second, and would be filled by the matching contract for this stake. The side is read 50 quotes a page, at most 4 pages.
6. The order book's record of that quote's order: it is resting and has not ended, its ten signed fields hash to the order's hash under the v3 domain, and they agree with the book.

**The leg.** For a stake `R` against a quote of tick `t`, with `p = t - 100`, the contract takes `k = min(⌊R ÷ p⌋, ⌊remaining ÷ 100⌋)` lots: the bettor stakes `k × p` and wins `k × 100`. The preview refuses a leg the contract would refuse: one that stakes under one lot, leaves a lot or more of the stake unfilled, needs more of the maker's risk than is payable, or takes less than the maker's minimum fill without taking all that remains.

**The floor.** The bet's order would carry odds tick `100 + ⌊10000 ÷ p⌋`, the worst tick the contract lets meet the quote. It fills against that quote or a better one, at a maker tick no worse than `100 + ⌊10000 ÷ (floor - 100)⌋`, and the preview says both.

**When no quote fills the stake**, nothing is prepared. The answer names the first quote passed over and why, and the largest stake, up to the one asked, that the quote would fill, when there is one.

### What a preview cannot promise

A preview is read at one block. After it, the quote can be taken by someone else, cancelled or expire, and the game can close, before a bet is placed. The preview says so.

### Limits

| Limit | Value |
|---|---|
| Requests | 600 a minute for each caller address, counted apart from the REST read limit |
| Messages in one request | 1, sent as an object. A JSON list is refused with `400` |
| Request body | 1 MiB, not compressed. Larger is refused with `413`, as soon as it is known to be larger |
| Time for one tool call | 20 seconds for all of its reads together. Then a read still running is cancelled and nothing new is started, and the call answers with what it read and says what was not read in time. A call with no answer a second after that is answered with an error |
| Games shown by `list_markets` | 10 in one answer, with a cursor that reads on at the same block. The games set's open list is read 70 rows a call, at most 4 calls |
| Markets read for one game | 6, from at most 2 pages of its market list |
| Prices shown for one side | 3, best for the bettor first |
| Quotes read by `prepare_order` | 4 pages of 50, on one side |
| Order book requests | 4 at once in one call, each in at most 5 seconds and 2 MiB |

The request limit is keyed on the caller's address. A hosted assistant calls from its provider's servers, so everyone using the connector through one provider shares the limit for each address that provider calls from. There is no sign-in, so there is nothing narrower to key on.

### What one call costs

| Call | Reads | Grows with |
|---|---|---|
| Handshake, tool list | none | nothing |
| `list_markets` | The latest block; the games set's open list, up to 4 calls; each shown game's identity; for each shown game its market list and up to 6 market pages from the order book, and its reference odds from the games data | Games shown, up to 10, and their markets, up to 6 each |
| `prepare_order` | The latest block; the game's status, start, terms and identity, and the taking-stake cap; up to 4 pages of one side of the book; the chosen quote's record | Pages of the side, up to 4 |
| `get_order_status` | The order book's record; the latest final block, and the record's final block when it names one; the order's filled total; once the game is over, its status, scores, market and positions | Nothing |

### Errors

A failure reaches a client in one of five shapes, depending on where it happened.

| Where | Shape |
|---|---|
| In a tool: an argument the tool cannot use, a service not configured for the order book, a call past its deadline and the second after it, a tool that broke | `200`, a tool result with `isError: true` and a sentence that says nothing was placed |
| Before a tool: a tool that does not exist, arguments its schema does not accept | `200`, a tool result with `isError: true` and the protocol library's message, which names the tool or the argument |
| In the protocol: a body that is not JSON-RPC, a missing header, a JSON list, a compressed body | `4xx`, a JSON-RPC error with `id: null` |
| Inside the endpoint, before a tool: the server could not be built or connected | `500`, a JSON-RPC error with `id: null` and no cause |
| Before the endpoint: the request limit | `429`, a JSON-RPC error with `id: null` |

A tool that has nothing to offer has not failed. "No game in the window", "no quote fills the stake", "bets on the game have closed" and "this part could not be read, and why" are answers, and come back without `isError`.

What went wrong inside the service is written to the log and not to the client.

### Logging

One line for each `POST`, written when the response closes: the status, whether the client was answered before it left, how long it took, the JSON-RPC method the request carried, and the protocol version and user agent the client sent. On a handshake, also the client's name and the protocol version it asked for. A request refused for its method (`405`) or by the request limit (`429`) writes no such line. One line for each tool call that reaches a tool: the tool, whether it answered with an error, and how long it took. A call refused before that, for a tool that does not exist or arguments the schema does not accept, writes the request line alone.

Those two lines carry no arguments. A warning names what it is about: an order book answer refused for its shape by its route, the field and a shortened copy of what was served; a market under a contract outside the betting set by its game, scorer and line; a games-data read that failed by the database's message. The node's address and the order book's address are never logged.

### Trying it

```bash
# The tools
curl -s -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# The book
curl -s -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_markets","arguments":{}}}'
```

## Scripts

| Script | What it does |
|---|---|
| `yarn dev` | Watch + reload via `tsx`, reads `.env` automatically |
| `yarn build` | `tsc` → `dist/` |
| `yarn start` | `node dist/server.js` (production / Heroku) |
| `yarn typecheck` | `tsc --noEmit` |
| `yarn typecheck:tests` | `tsc --noEmit -p tsconfig.tests.json` — typechecks `tests/` as well as `src/`. Reporting-only; see below |
| `yarn lint` | ESLint over `src/` |

### Typechecking the test tree

`yarn typecheck` and the Heroku release build both compile `tsconfig.json`, whose `include` is `["src"]` — so nothing under `tests/` was ever typechecked. Vitest does not close the gap either: it transpiles through esbuild, which strips types without checking them. The result was that a test file could carry an outright type error and still sail through `typecheck`, `build`, `lint` and the suite itself.

`yarn typecheck:tests` compiles `tsconfig.tests.json`, which extends the base config and includes **both** `src` and `tests` — the tests import from `src`, so `src` has to be in the program. It inherits `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` unchanged; the only overrides are `noEmit`, the three emit-related options it turns off, and a `rootDir` widened to the repo root so `tests/` is admissible at all.

**It is reporting-only, and it must stay that way.** It is deliberately not wired into `test`, `build`, `typecheck`, `prepare`, CI, or any git hook, and it should not become a required check. Run it when you touch tests, read what it reports, and keep going — a type error in a test file blocks nothing by itself. The test suite and review are what gate a merge.

## Environment

See `.env.example`. Required values are validated at boot — missing vars exit with `code 1` immediately, not on first request.

| Var | Required | Notes |
|---|---|---|
| `PORT` | no | Defaults to 3000 |
| `NODE_ENV` | no | Defaults to `development` |
| `LOG_LEVEL` | no | Defaults to `info` (pino levels) |
| `NETWORK` | no | `polygon` or `amoy`, defaults to `polygon` |
| `SUPABASE_URL` | **yes** | |
| `SUPABASE_SERVICE_ROLE_KEY` | **yes** | Bypasses RLS — see conventions |
| `ALCHEMY_RPC_URL` | for `/v1/positions/by-tx/:txHash`, `/v1/positions/claim-result/:txHash`, the v3 reads and `/mcp` | Polygon RPC endpoint. Never logged |
| `COURIER_URL` | for the v3 reads and `/mcp` | The v3 order book's origin: `https://host`, an optional port, and nothing after it. Never logged. Anything else is logged by the variable's name alone, and the service starts with the v3 reads not configured. Unset, the three tools and the three v3 routes answer "not configured" and read nothing |
| `MATCHING_MODULE_ADDRESS` | for `POST /v1/commitments` | EIP-712 `verifyingContract`. Format-validated when set. |
| `POSITION_MODULE_ADDRESS` | optional | Defensive log-source filter for tx parsers. When set, by-tx / claim-result only decode logs from this address. Format-validated when set. |
| `SPECULATION_MODULE_ADDRESS` | optional | The deployed `SpeculationModule`, read ONLY for its `i_voidCooldown` immutable — one cached `eth_call` per process, and only when a `verified` contest is in scope. Bounded by a 2s transport timeout, the caller's remaining budget, and a 60s no-retry window, so a slow or dead RPC degrades the prediction and never the response. **Unset ⇒ a `verified` contest is never reported as settlement work**, i.e. the pre-`#79` behaviour, and `voidCooldownSeconds` is served as `null`. Needs `ALCHEMY_RPC_URL` too. Format-validated when set. |
| `SCORER_MONEYLINE_ADDRESS` | for `POST /v1/commitments` | All-or-nothing; partial config rejected at boot |
| `SCORER_SPREAD_ADDRESS` | for `POST /v1/commitments` | |
| `SCORER_TOTAL_ADDRESS` | for `POST /v1/commitments` | |
| `MAX_STREAM_CONNECTIONS_TOTAL` | no | Max concurrent SSE streams process-wide. Positive integer; defaults to 200. Surfaced on `/v1/metrics`. |
| `MAX_STREAM_CONNECTIONS_PER_IP` | no | Max concurrent SSE streams per client IP. Positive integer; defaults to 16. Surfaced on `/v1/metrics`. |
| `BENCHMARK_PUBLIC_MIN_SLATE_DATE` | no | **Unset = the three `/v1/benchmark/*` endpoints serve nothing and issue no query.** `YYYY-MM-DD`; a benchmark cohort is public only from this slate date on. Boot-fatal if set to anything that is not a real calendar date. The only instant un-publish this service has — `service_role` is SELECT-only on every `benchmark_*` relation. |
| `BENCHMARK_HEADLINE_BASIS` | no | Which of the four published CLV figures the standings payload names as its `headline`. One of `marginAdjusted.gameLevel` (default), `marginAdjusted.perPick`, `economic.gameLevel`, `economic.perPick`; boot-fatal otherwise. All four are always served — this names the one the front end renders large. |
| `BENCHMARK_STANDINGS_WINDOW_DAYS` | no | Cohort-days the standings aggregate spans, most recent first. Default 60; boot-fatal outside [1, 400]. |
| `BENCHMARK_STATS_MAX_AGE_SECONDS` | no | Age past which `/v1/benchmark/stats` nulls its counters and sets `stale`. Default 172800 (48h); boot-fatal outside [3600, 2592000]. |
| `MCP_TAKE_LINK_BASE_URL` | no | Origin a take link may point at. Defaults to `https://ospex.org`. No route or tool of this service builds one. An origin only: `https://host`, or `http://` for `localhost` / `127.0.0.1`, an optional port, and nothing after it. Boot-fatal on anything else. |
| `RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER` | no | Of the per-IP budget, slots reserved for the owner-auth own-state stream — anonymous streams may use at most `(PER_IP - this)`; own-state may use the full `PER_IP`. **Non-negative integer (`0` is allowed** = no reserve / original single shared pool, anon + own-state share the full `PER_IP`); defaults to 3. Surfaced on `/v1/metrics`. |

## Deployment

Heroku app: `ospex-core-api`. Production URL: `https://ospex-core-api-195f635df864.herokuapp.com/`.

Procfile: `web: node dist/server.js`. Heroku auto-runs `yarn build` (`tsc` → `dist/`) on slug compile.

**Deploy provenance.** The `build` block on `GET /v1/protocol/info` reports the running commit. It is populated from Heroku's dyno-metadata labs features — enable **both** once:

```
heroku labs:enable runtime-dyno-build-metadata --app ospex-core-api   # HEROKU_BUILD_COMMIT (current)
heroku labs:enable runtime-dyno-metadata --app ospex-core-api         # HEROKU_RELEASE_VERSION / _CREATED_AT
```

`runtime-dyno-build-metadata` provides `HEROKU_BUILD_COMMIT`, the current, correct build SHA (Heroku deprecated `HEROKU_SLUG_COMMIT`, which `runtime-dyno-metadata` still emits and the endpoint uses only as a labeled fallback). `runtime-dyno-metadata` provides the release version + timestamp. All are build identifiers injected at dyno boot, not secrets. Until the build-metadata feature is enabled the response shows `commitSource: "slug"` (or `build: null` if neither feature is on) — no other endpoint is affected.

### Required Heroku config vars

Set via `heroku config:set <var>=<value> --app ospex-core-api`. Mirrors `.env.example`:

- `NETWORK` — `polygon` for production, `amoy` for testnet
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
- `ALCHEMY_RPC_URL` — Polygon mainnet RPC (PAYG-tier — required by `/v1/positions/by-tx`, `/v1/positions/claim-result`, the v3 reads and `/mcp`)
- `COURIER_URL` — the v3 order book's `https` origin, required with `ALCHEMY_RPC_URL` by the v3 reads and `/mcp`. A value that is not an `https` origin with no path is refused by name at boot, and the service starts with those reads not configured
- `MATCHING_MODULE_ADDRESS` — the deployed `MatchingModule`; verifying contract for the EIP-712 domain on `POST /v1/commitments` and `DELETE /v1/commitments/:hash`, **and** reused as the verifying contract of the separate `OspexStreamAuth` domain (see `STREAM_AUTH_*` below). The stream-auth endpoints return `503 NOT_READY` if this is unset
- `SCORER_MONEYLINE_ADDRESS`, `SCORER_SPREAD_ADDRESS`, `SCORER_TOTAL_ADDRESS` — required by `POST /v1/commitments` (all-or-nothing; partial config is rejected at boot)
- `POSITION_MODULE_ADDRESS` — optional defensive log-source filter for tx parsers
- `SPECULATION_MODULE_ADDRESS` — optional; the deployed `SpeculationModule`. The only thing read from it is the `uint32 public immutable i_voidCooldown` getter, once per process and cached, so that an open speculation on a `verified` contest past its cooldown can be reported as settlement work (`#79`). Reading the term from the module that would execute the settlement is what stops the two disagreeing, which a hard-coded constant or a seconds-valued env var cannot. Absent ⇒ that prediction is refused entirely and the response says so via `voidCooldownSeconds: null`
- `MAX_STREAM_CONNECTIONS_TOTAL`, `MAX_STREAM_CONNECTIONS_PER_IP`, `RESERVED_STREAM_CONNECTIONS_PER_IP_OWNER` — optional SSE concurrent-connection caps (defaults 200 / 16 / 3); per-IP is per egress host. Co-locating N market makers must satisfy BOTH per-IP constraints: `N·(odds channels + 1) ≤ PER_IP` (overall) **and** `N·(odds channels) ≤ PER_IP − RESERVED` (anonymous odds — usually the binding one, since the reserve shrinks the anon budget below the total cap). E.g. PER_IP=16, reserve=3, N=2, odds=7 passes the overall check (16 ≤ 16) but fails anon (14 > 13), so core-api 429s the 14th odds stream — raise `PER_IP`. The owner-auth reserve keeps anonymous saturation from 429-ing a maker's own-state reconnect (`RESERVED=0` disables it = single shared pool). Set any to tune the stream stack without a code change
- `REDACT_HIDDEN_PUBLIC` — optional bool, **default `true`** (redaction enforced). Short-lived rollout/rollback guard for hidden-row redaction. Setting `false` reverts every anonymous read path to the legacy "full body for all rows" behavior, for a deploy window only; the flag is scheduled for removal once the redaction rollout has soaked
- `STREAM_AUTH_HMAC_SECRET` — optional but required by **both** stream-auth POST endpoints AND the `verifyStreamToken` middleware (each returns `503 NOT_READY` if unset). HMAC-SHA256 secret used to sign + verify stream-auth bearer tokens; must be ≥ 32 characters of entropy (boot-time fatal otherwise). Rotation = add a second key and accept both during transition (follow-up; current `kid` is `v1`)
- `STREAM_AUTH_AUDIENCE` — optional but required by both stream-auth POST endpoints (same `503 NOT_READY` rule). The canonical host string bound into both the challenge typed-data and the issued token (e.g. `https://api.ospex.org`); SDK clients derive the same string from their `baseUrl`, so a token minted for one deployment cannot be replayed against another
- `STREAM_CHALLENGE_TTL_SECONDS` — optional, default `180` (3 min). Lifetime of a single-use challenge; **boot-fatal outside [120, 300]** (2–5 min)
- `STREAM_TOKEN_TTL_SECONDS` — optional, default `900` (15 min). Lifetime of an issued bearer token; **boot-fatal outside [60, 1800]**
- `BENCHMARK_PUBLIC_MIN_SLATE_DATE` — optional, **unset by default and unset means nothing is published**. The publication gate for the three `/v1/benchmark/*` endpoints: a cohort is served only when its `slate_date` is on or after this `YYYY-MM-DD` date. Boot-fatal if it is not a real calendar date. This is the operator's single publication lever and the only instant OFF switch available, because migration 074 left `service_role` — the key this service holds — with `SELECT` only on every `benchmark_*` relation, so a mistaken publish could not otherwise be withdrawn without a `postgres`-owner `DELETE` against production
- `BENCHMARK_HEADLINE_BASIS` — optional, default `marginAdjusted.gameLevel`. Which CLV figure the standings payload names as its headline; one of `marginAdjusted.gameLevel` / `marginAdjusted.perPick` / `economic.gameLevel` / `economic.perPick`, boot-fatal otherwise. All four ship regardless
- `BENCHMARK_STANDINGS_WINDOW_DAYS` — optional, default `60`; **boot-fatal outside [1, 400]**
- `BENCHMARK_STATS_MAX_AGE_SECONDS` — optional, default `172800` (48h); **boot-fatal outside [3600, 2592000]**
- `MCP_TAKE_LINK_BASE_URL` — optional, default `https://ospex.org`. The origin a take link may point at; no route or tool of this service builds one. **Boot-fatal unless it is an `https` origin with no path** (or `http` on `localhost` / `127.0.0.1`)
- `OWN_STATE_SNAPSHOT_MAX_COMMITMENTS` — optional, default `5000`. Per-page commitments cap for `GET /v1/own-state/snapshot`; **boot-fatal outside [100, 50000]**. SDK pages with `?cursor=` until the response carries `truncated: false`

The stream-auth challenge store is **in-memory, per-process**. A challenge minted on one dyno cannot be consumed on another — fine for the current single-dyno Heroku deployment, but horizontal scale-out requires moving challenges to Redis/Postgres or running with sticky routing first. The endpoint-level `503 NOT_READY` checks are deliberately separate from `/readyz` (next section) — `/readyz` keeps the meaning "the always-required dependencies are reachable", and stream-auth is opt-in at the operator level.

`NODE_ENV=production` and `LOG_LEVEL=info` are recommended. **Do not set `PORT`** — Heroku injects it; setting it as a config var creates a binding mismatch.

### Post-deploy smoke test

```bash
URL=https://ospex-core-api-195f635df864.herokuapp.com
curl -s "$URL/healthz"            # 200 + service / network / chainId
curl -s "$URL/readyz"              # 200 only when supabase.connected, contestsView.present and commitments.configured
curl -s "$URL/v1/protocol/info"    # mainnet contract addresses
curl -s "$URL/v1/contests"         # paginated list (empty until indexer ingests data)
curl -s -o /dev/null -w '%{http_code}\n' "$URL/mcp"   # 405: the connector is mounted and takes POST
curl -s -X POST "$URL/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'   # three tools
```

`/readyz` checks the always-required dependencies: Supabase reachability, presence of the `contests_effective` view, and EIP-712 relay env config for `POST /v1/commitments`. The view is reported as its own `contestsView: { present, error? }` block rather than folded into `supabase` — it is created by a migration in the protocol indexer's schema, so it can be missing while Postgres is perfectly healthy, and every contest-shaped read depends on it. A PostgREST "relation not found" response therefore reports `supabase.connected: true` and `contestsView.present: false`, and readiness fails on the second term.

The view probe is a row-less **GET**, and it treats only a returned rows array as proof of presence. Both details are load-bearing: a HEAD response carries no body, and the Supabase client rewrites a body-less 404 into `204` with **no error** — so a HEAD probe, or any probe that infers success from a null error, reports the view present when it is absent. Anything other than a rows array fails closed. One residual is documented rather than defended: the same client turns a 404 whose body is a JSON *array* into an exact copy of the success envelope, which no check on the returned value can detect. PostgREST never emits that shape, so it takes a misbehaving intermediary to produce — but a probe reading the raw HTTP status, rather than the client's envelope, is what would close it. Note also that when Supabase is unreachable the client retries idempotent requests three times with backoff, so `/readyz` can take ~7s to answer during an outage; size platform readiness timeouts accordingly. It does **not** include stream-auth readiness — those endpoints are opt-in at the operator level and surface their own `503 NOT_READY` per call when `STREAM_AUTH_HMAC_SECRET` / `STREAM_AUTH_AUDIENCE` / `MATCHING_MODULE_ADDRESS` are unset.

## Project conventions

- **Supabase only** — no Firebase, no Firestore, no `firebase-admin`. The `package.json` has zero firebase deps and any PR adding one should be rejected at review.
- **No data-source smuggling** — handlers and their helpers must read from the same data layer. Don't repeat the legacy `positionFetch.ts` pattern where a Supabase-looking handler quietly called a Firestore helper.
- **Network-scoped queries** — every Supabase query that hits a network-partitioned table must filter `eq('network', NETWORK)`. Any table carrying a `network` column is network-partitioned.
- **Service-role key bypasses RLS** — the server uses `SUPABASE_SERVICE_ROLE_KEY`, which sees every column on every row. Handlers must explicitly select the public columns they intend to expose (`.select('id, name, ...')` not `.select('*')`) and never echo a row directly to the response. Treat raw row shape as private by default.
- **Strict TypeScript** — `any` is an error, unused vars are errors, console is an error (use the pino `logger`). Run `yarn typecheck` before merging.

## Layout

```
src/
  server.ts            # boot: load config, build the app, listen
  app.ts               # the Express app: middleware, /mcp, /healthz, /readyz, /v1, 404
  mcp/                 # POST /mcp — the connector
    router.ts          #   the route: one message per request, a server and transport for each
    server.ts          #   the three tools, their schemas, the per-call deadline
    tools/             #   list_markets, prepare_order, get_order_status: the v3 reads in words
    book.ts            #   the leg a stake takes against a quote, and which quote to take (pure)
    takeMath.ts        #   prices, ticks and amounts as text (pure)
    words.ts           #   sides, lines, times, quoted text (pure)
    context.ts         #   what a tool is handed and hands back
  v3/                  # the v3 reads, shared by /mcp and the v3 routes
    reads.ts           #   what one read is handed: the node, the order book, the games data, one deadline
    deadline.ts        #   the one deadline of a read
    chain.ts           #   calls at a block named by its hash
    courier.ts         #   the v3 order book's client, bounded and checked
    games.ts           #   the games set's calls and what they answer
    markets.ts         #   GET /v1/markets and list_markets
    quote.ts           #   GET /v1/quote and prepare_order
    bets.ts            #   GET /v1/bets/:orderHash and get_order_status
    reference.ts       #   reference odds, by the seat-3 key
    wire.ts            #   the arguments, the answers and their shapes
  lib/
    env.ts             # boot-time env validation, typed Config
    supabase.ts        # lazy-init Supabase client
    logger.ts          # pino
    eip712.ts          # OspexCommitment schema, domain, verify, hash
    rpc.ts             # lazy ethers JsonRpcProvider
    bettingSet.ts      # the v3 betting set: its addresses, the order's domain and types
    abi.ts             # the v3 contracts' functions this service calls
    guards.ts          # type checks shared across the service
    sanitize.ts        # wei6ToUSDC, toISOString
    parseOdds.ts       # American / line parsers
    slugs.ts           # toSlug / fromSlug
    speculation.ts     # scorer ↔ market_type, lineTicksToLine (pure)
    txParams.ts        # numeric primitives for on-chain tx building
    cursor.ts          # opaque (table, row_updated_at, id) recovery cursor codec
    recovery.ts        # ?since= parse + nextCursor helpers for recovery reads
  middleware/
    asyncHandler.ts    # error-forwarding wrapper
    errorHandler.ts    # final 500 handler, ApiError shape
    eip712Auth.ts      # per-action signature verifier
    legacyQuotes.ts    # the refusal of every new quote on POST /v1/commitments
    rateLimit.ts       # express-rate-limit instances
  v1/
    router.ts          # versioned router
    v3Reads.ts         # GET /v1/markets, /v1/quote, /v1/bets/:orderHash
    commitments.ts     # POST + GET /v1/commitments
    contests.ts        # GET /v1/contests, /:contestId
    speculations.ts    # GET /v1/speculations, /:speculationId
    protocol.ts        # GET /v1/protocol/info
    auth.ts            # GET /v1/auth/domain — EIP-712 self-discovery
    config.ts          # GET /v1/config/public — publishable client bootstrap
    metrics.ts         # GET /v1/metrics — stream/odds/own-state/connection counters
    positions.ts       # GET /v1/positions (recovery) + /:address + /status,
                       #   /claim-params, /by-tx/:txHash, /claim-result/:txHash
    fills.ts           # GET /v1/fills — append-only fill event recovery
    stream/            # GET /v1/stream/* — SSE
      handler.ts       #   protocol handoff state machine: cap → subscribe → catch-up → (clean? ready : resync)
      hub.ts           #   per-resource poller + fan-out + resync watcher (N→1)
      resources.ts     #   per-resource registry (columns, toBody, filters)
      oddsHandler.ts   #   GET /v1/stream/odds — snapshot + live change/refresh (latest-state)
      oddsHub.ts       #   one current_odds Realtime channel → map → fan out (N→1)
      sse.ts           #   SSE wire helpers (event/comment frames)
      common.ts        #   shared handler scaffolding (heartbeat/shed consts, 429 acquire)
      connections.ts   #   concurrent-connection caps + graceful-shutdown stream registry
    leaderboard.ts     # GET /v1/leaderboard
    schedule.ts        # GET /v1/schedule
    games.ts           # GET /v1/games, /:gameId
    teams.ts           # GET /v1/teams/aliases
    utils/
      positionFetch.ts # categorize active/pendingSettle/claimable/settlementCandidates/settledLost (Supabase-only)
      speculations.ts  # shared Speculation wire shape + row→Speculation converters
      odds.ts          # shared per-market odds shapes + row→shape mapper (REST + stream)
      gameByKey.ts     # one games row by its exact key, and the start it holds
      readAge.ts       # how old the newest read may be for a number to be served (REST + stream)
```
