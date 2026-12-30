/**
 * GET /v1/stream/odds?contestId=&market= — the odds SSE connect handler.
 *
 * Odds is latest-state, not a durable log, so this is a simpler model than the
 * protocol stream (no cursor, no catch-up replay). The contract:
 *
 *   - `snapshot {contestId, market, odds}` — the current per-market odds (or
 *     `null`). Sent only once the internal live source is confirmed active
 *     (`onActive` ⇒ Realtime SUBSCRIBED), and re-sent after a reconnect. The
 *     client is live with this baseline. ALWAYS the first data the client acts
 *     on — we never emit a delta before a snapshot.
 *   - `change` / `refresh {contestId, market, odds}` — live deltas, classified
 *     server-side; only after a snapshot.
 *   - `degraded {reason}` — the live source is behind/unavailable; updates are
 *     paused. May arrive before any snapshot (source down at connect → the
 *     client gets no baseline until recovery) or after (source dropped). On
 *     recovery a fresh `snapshot` resyncs (latest-state).
 *
 * Why snapshot-on-`onActive` and not eagerly: Realtime only delivers changes
 * that occur after SUBSCRIBED, and that handshake is async. Snapshotting before
 * the channel is live could miss an update committed in between (in neither the
 * snapshot nor a delta). So the hub signals readiness and the snapshot is taken
 * then; live deltas that arrive while the snapshot query is in flight are
 * buffered (coalesced) and flushed after.
 *
 * Convergence/dedup is a watermark of two times: a delta is emitted only when it
 * is newer than the last row emitted for this (contestId, market). Newer goes by
 * `changed_at`, when the row's number changed, and between rows of one change by
 * `poll_captured_at`, when it was fetched. The fetch time alone is not enough: a
 * number can change, go or come back with no new fetch. The writer gives each
 * change of a row a `changed_at` later than the row had. The buffer holds at most
 * one (coalesced latest) delta — odds is latest-state and single-market, so an
 * older buffered delta is always superseded — keeping per-connection memory
 * bounded even if a snapshot read stalls during active updates.
 */

import type { Request, Response } from 'express';
import { loadConfig } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';
import { getSupabase } from '../../lib/supabase.js';
import type { ApiError } from '../../middleware/errorHandler.js';
import { readGameStart } from '../utils/gameByKey.js';
import {
  fetchMarketSnapshot,
  isOddsMarket,
  resolveContestJsonoddsId,
  type MarketOdds,
  type OddsMarket,
} from '../utils/odds.js';
import { hasStarted, msUntilTooOld, READ_TOO_OLD, servedAt, tooOldFrom } from '../utils/readAge.js';
import { registerStream, release } from './connections.js';
import { HEARTBEAT_MS, acquireStreamSlot, makeShedIfSlow } from './common.js';
import { getOddsHub, type OddsSubscriber } from './oddsHub.js';
import { initSse, writeComment, writeEvent } from './sse.js';

/** How long after a failed read of the baseline snapshot, or of a game's start, it is tried again. */
const READ_RETRY_MS = 2_000;

/** How long before a number's limit, or the end of what it stands on after that, its game's start is read again, so that the answer is there in time. */
const START_READ_LEAD_MS = 10_000;

/** How long a read of a game's start may go unanswered until another one is begun. */
const START_READ_PATIENCE_MS = 10_000;

type LiveKind = 'change' | 'refresh';

/** When a row's number last changed and when the row was fetched, each in milliseconds. */
interface RowTimes {
  changed: number;
  fetched: number;
}

const BEFORE_ANY_ROW: RowTimes = { changed: Number.NEGATIVE_INFINITY, fetched: Number.NEGATIVE_INFINITY };

function timesOf(odds: MarketOdds): RowTimes {
  return { changed: Date.parse(odds.changedAt), fetched: Date.parse(odds.pollCapturedAt) };
}

/** Whether a row is the newest one again or an older one: by its change, and between rows of one change by its fetch. */
function isLate(row: RowTimes, newest: RowTimes): boolean {
  return row.changed < newest.changed || (row.changed === newest.changed && row.fetched <= newest.fetched);
}

function newerOf(newest: RowTimes, row: RowTimes): RowTimes {
  return isLate(row, newest) ? newest : row;
}

/**
 * Opens the stream of one market of a contest.
 *
 * The number of a game to come is withdrawn once its newest read is too old (`MAX_READ_AGE_SECONDS`), and no row changes
 * at that moment. So a timer is set with each number that is sent. At the limit it sends the same row as a `change` without
 * its number, also while the stream is `degraded`. The watermark stays at the row, and the next read of it brings the number
 * back as a `change`, though the row itself is only read again.
 *
 * Where the game's start will have passed by the limit, the start is read again shortly before. The number stays only where
 * such a read has answered by the limit, and says that the game has started. A read that fails or has not answered counts as
 * not started: it is tried again until it answers, and the number of a game that has started then comes back as a `change`.
 *
 * Past the limit a read of the start is good for as long as a read of a number is, from when it was asked, since a start can
 * still be moved to later. The next one is begun before that ends. Where none has answered by then, the number is withdrawn.
 */
export async function getOddsStreamHandler(req: Request, res: Response): Promise<void> {
  const contestId = String(req.query.contestId ?? '');
  if (!/^\d+$/.test(contestId)) {
    res.status(400).json({ error: 'contestId is required and must be a numeric string.', code: 'INVALID_PARAM' } satisfies ApiError);
    return;
  }
  const marketRaw = String(req.query.market ?? '');
  if (!isOddsMarket(marketRaw)) {
    res.status(400).json({ error: 'market is required and must be one of: moneyline, spread, total.', code: 'INVALID_PARAM' } satisfies ApiError);
    return;
  }
  const market: OddsMarket = marketRaw;

  const ip = acquireStreamSlot(req, res);
  if (ip === null) return;

  // A slot is held from here — attach cleanup early so a disconnect during the
  // pre-stream resolve still releases it (and unsubscribes if we got that far).
  let sub: OddsSubscriber | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  // Set once the stream is open (after initSse); a graceful shutdown invokes it
  // to end the response. No-op until then, so a disconnect during the pre-stream
  // resolve is harmless.
  let deregisterStream: () => void = () => {};
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    if (retryTimer) clearTimeout(retryTimer);
    clearTimeout(limitTimer);
    clearTimeout(startTimer);
    if (sub) getOddsHub().unsubscribe(sub);
    release(ip);
    deregisterStream();
  };
  res.on('close', cleanup);
  res.on('error', cleanup);

  const sb = getSupabase();
  const net = loadConfig().network;

  let jsonoddsId: string | null;
  try {
    const linkage = await resolveContestJsonoddsId(sb, net, contestId);
    if (closed) return;
    if (!linkage.found) {
      res.status(404).json({ error: `Contest not found: ${contestId}`, code: 'NOT_FOUND' } satisfies ApiError);
      cleanup();
      return;
    }
    jsonoddsId = linkage.jsonoddsId;
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err), contestId }, 'odds stream: contest resolve failed');
    if (!res.headersSent) res.status(500).json({ error: 'Failed to resolve contest.', code: 'INTERNAL_ERROR' } satisfies ApiError);
    cleanup();
    return;
  }

  // ── Open the stream ──────────────────────────────────────────────────────
  initSse(res);
  writeComment(res, 'connected');
  heartbeat = setInterval(() => writeComment(res, 'hb'), HEARTBEAT_MS);
  heartbeat.unref?.();
  // Stream is open — register the graceful-shutdown closer. Odds is latest-state
  // with no protocol `resync` event, so we send a final comment (no wire-contract
  // change) and end; the client reconnects and re-snapshots.
  deregisterStream = registerStream(() => {
    if (closed) return;
    writeComment(res, 'server_shutdown');
    res.end();
  });

  // No upstream linkage: there's nothing to stream. Send an empty snapshot so
  // the client has a definitive "no odds for this contest" answer, then idle
  // (heartbeats only). We resolved jsonoddsId once at connect, so we couldn't
  // observe a later linkage anyway — a reconnect picks one up.
  if (jsonoddsId === null || jsonoddsId === '') {
    writeEvent(res, 'snapshot', { contestId, market, odds: null });
    return;
  }
  const jid: string = jsonoddsId;

  // ── state ─────────────────────────────────────────────────────────────────
  let live = false; // a baseline snapshot has been sent at least once
  let snapshotInFlight = false;
  let needsResnapshot = false;
  let clientDegraded = false; // told the client it's behind (deduped); gates delivery
  let emitted = BEFORE_ANY_ROW; // watermark = the times of the newest row emitted
  // Coalesced live buffer (≤1 slot): the newest odds seen while not deliverable,
  // plus the times of the newest *change* row — so the kind is decided against
  // the snapshot watermark at flush time, not eagerly (a stale buffered change
  // must not taint a newer refresh).
  let bufferedOdds: MarketOdds | undefined;
  let buffered = BEFORE_ANY_ROW;
  let bufferedChange = BEFORE_ANY_ROW;
  let sentRow: MarketOdds | null = null;
  let sentHeldBack = false;
  let startsAt: string | null = null;
  let startReadAt = Number.NEGATIVE_INFINITY;
  let startReads = 0;
  let newestAnswered = 0;
  let nextStartReadAt = Number.NEGATIVE_INFINITY;

  const shedIfSlow = makeShedIfSlow(res, (pending) =>
    logger.warn({ contestId, market, pending }, 'odds stream: shedding slow client (backpressure)'),
  );

  const markDegraded = (reason: string): void => {
    if (clientDegraded || closed) return; // deduped: one degraded per outage
    clientDegraded = true;
    writeEvent(res, 'degraded', { reason });
  };

  const send = (event: 'snapshot' | LiveKind, row: MarketOdds | null): void => {
    const odds = row === null ? null : servedNow(row, Date.now());
    const heldBack = odds !== null && isWithdrawn(odds);
    const goesOrComesBack = heldBack !== sentHeldBack;
    sentRow = row;
    sentHeldBack = heldBack;
    writeEvent(res, event === 'refresh' && goesOrComesBack ? 'change' : event, { contestId, market, odds });
    setAgeTimers();
    shedIfSlow();
  };

  const msOfStartFor = (row: MarketOdds, now: number): number =>
    startReadAt < tooOldFrom(row.pollCapturedAt) - START_READ_LEAD_MS ? 0 : msUntilTooOld(startReadAt, now);
  const servedNow = (row: MarketOdds, now: number): MarketOdds => servedAt(row, msOfStartFor(row, now) > 0 ? startsAt : null, now);
  const isWithdrawn = (odds: MarketOdds): boolean => odds.blend.noNumberReason === READ_TOO_OLD;

  const setAgeTimers = (): void => {
    clearTimeout(limitTimer);
    clearTimeout(startTimer);
    if (sentRow === null || sentRow.blend.noNumberReason !== null) return;
    const now = Date.now();
    const [ofNumber, ofStart] = [msUntilTooOld(sentRow.pollCapturedAt, now), msOfStartFor(sentRow, now)];
    const left = ofNumber > 0 ? ofNumber : ofStart;
    if (left > 0) {
      limitTimer = setTimeout(judgeAgain, left);
      limitTimer.unref?.();
    }
    if (!hasStarted(startsAt, now + left)) return;
    const wait = Math.max(ofNumber, ofStart) - START_READ_LEAD_MS;
    startTimer = setTimeout(() => void readStartAgain(), Math.max(wait, nextStartReadAt - now, 0));
    startTimer.unref?.();
  };

  const judgeAgain = (): void => {
    if (closed || sentRow === null) return;
    if (isWithdrawn(servedNow(sentRow, Date.now())) === sentHeldBack) setAgeTimers();
    else send('change', sentRow);
  };

  const readStart = async (): Promise<void> => {
    startReads += 1;
    const [thisRead, askedAt] = [startReads, Date.now()];
    const start = await readGameStart(net, jid);
    if (!start.ok) throw new Error(start.message);
    if (thisRead < newestAnswered) return;
    [startsAt, startReadAt, newestAnswered] = [start.startsAt, askedAt, thisRead];
    nextStartReadAt = Number.NEGATIVE_INFINITY;
  };

  const readStartAgain = async (): Promise<void> => {
    nextStartReadAt = Date.now() + START_READ_PATIENCE_MS;
    setAgeTimers();
    try {
      await readStart();
    } catch (err) {
      nextStartReadAt = Date.now() + READ_RETRY_MS;
      logger.warn({ err: err instanceof Error ? err.message : String(err), contestId, market }, 'odds stream: game start query failed');
    }
    judgeAgain();
  };

  // Emit a live delta iff it's newer than the last thing we emitted — the
  // convergence + dedup guard.
  const emitLive = (kind: LiveKind, odds: MarketOdds): void => {
    const times = timesOf(odds);
    if (isLate(times, emitted)) return;
    emitted = times;
    send(kind, odds);
  };

  // Coalesce into the single buffer slot: keep the newest odds, and separately
  // track the times of the newest change row. The change-vs-refresh decision is
  // deferred to flush (against the snapshot watermark).
  const bufferDelta = (kind: LiveKind, odds: MarketOdds): void => {
    const times = timesOf(odds);
    if (bufferedOdds === undefined || !isLate(times, buffered)) {
      bufferedOdds = odds;
      buffered = times;
    }
    if (kind === 'change') bufferedChange = newerOf(bufferedChange, times);
  };

  // Invariant: a live delta is emitted ONLY across a valid baseline — a
  // snapshot has been sent (`live`), we're not behind (`!clientDegraded`, set on
  // degraded and cleared ONLY by a *clean* recovery snapshot: source healthy
  // across the whole query, no flap), and no snapshot is mid-flight. Otherwise
  // the delta coalesces into the buffer and flushes after the next clean snapshot.
  const deliver = (kind: LiveKind, odds: MarketOdds): void => {
    if (live && !clientDegraded && !snapshotInFlight) emitLive(kind, odds);
    else bufferDelta(kind, odds);
  };

  const flushPending = (): void => {
    const odds = bufferedOdds;
    const change = bufferedChange;
    bufferedOdds = undefined;
    buffered = BEFORE_ANY_ROW;
    bufferedChange = BEFORE_ANY_ROW;
    if (odds === undefined) return;
    // It's a genuine change only if a change row landed *after* the baseline we
    // just took; otherwise it's a refresh (and emitLive drops it if not newer).
    const kind: LiveKind = isLate(change, emitted) ? 'refresh' : 'change';
    emitLive(kind, odds);
  };

  const scheduleRetry = (): void => {
    if (closed || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void runSnapshot();
    }, READ_RETRY_MS);
    retryTimer.unref?.();
  };

  // Take (or refresh) the baseline. Only runs when the live source is active —
  // if it's degraded we wait for onActive (recovery), so we never publish a
  // baseline the stream can't keep current.
  const runSnapshot = async (): Promise<void> => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (snapshotInFlight) {
      needsResnapshot = true; // fold concurrent requests into the in-flight one
      return;
    }
    if (getOddsHub().isDegraded()) return; // source down — onActive will retrigger

    snapshotInFlight = true;
    let ok = true;
    try {
      do {
        needsResnapshot = false;
        ok = true;
        let odds: MarketOdds | null = null;
        try {
          [, odds] = await Promise.all([readStart(), fetchMarketSnapshot(sb, net, jid, market)]);
        } catch (err) {
          ok = false;
          logger.error({ err: err instanceof Error ? err.message : String(err), contestId, market }, 'odds stream: snapshot query failed');
        }
        if (closed) return;
        if (ok) {
          // Advance the watermark only on a snapshot that carries odds, and
          // never backward. A null (odds-absent) or stale recovery snapshot must
          // NOT reset it — otherwise flushPending would treat a buffered older
          // row as newer than the (reset) watermark and resurrect it, breaking
          // the latest-state contract.
          if (odds) emitted = newerOf(emitted, timesOf(odds));
          send('snapshot', odds);
          live = true;
          // "Clean" recovery = the source stayed healthy across this whole
          // snapshot: not degraded now AND no flap raised `needsResnapshot`
          // mid-query. A flap means this baseline spans an unstable interval, so
          // emit it but stay gated until the follow-up resnapshot lands a clean
          // one — only a clean snapshot reopens delivery and flushes the buffer.
          if (!getOddsHub().isDegraded() && !needsResnapshot) {
            clientDegraded = false;
            flushPending();
          } else if (getOddsHub().isDegraded()) {
            markDegraded('channel_error');
          }
        } else {
          // Stay pre-baseline (no deltas emitted without a snapshot) and retry,
          // so the documented snapshot-first contract holds.
          markDegraded('snapshot_failed');
          scheduleRetry();
        }
        // Loop only to service a flap's resnapshot while the source is healthy;
        // if it's degraded, stop and wait for the next onActive (recovery).
      } while (needsResnapshot && !closed && ok && !getOddsHub().isDegraded());
    } finally {
      snapshotInFlight = false;
    }
  };

  sub = getOddsHub().subscribe(jid, market, {
    onChange: (odds) => deliver('change', odds),
    onRefresh: (odds) => deliver('refresh', odds),
    onDegraded: (reason) => markDegraded(reason),
    onActive: () => {
      void runSnapshot();
    },
  });
}
