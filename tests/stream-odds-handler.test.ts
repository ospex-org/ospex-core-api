/**
 * Odds SSE connect-handler tests: param/contest guards, onActive-driven
 * snapshot (no pre-readiness eager snapshot), the order of rows by their fetch
 * and change times, coalesced buffering, the snapshot-first contract on query
 * failure, degraded/recovery passthrough, and disconnect cleanup. A hoisted
 * Supabase double serves the contest-resolve + snapshot reads; an injected fake
 * OddsHub lets the test drive readiness/live callbacks. The cases of changes
 * with no new fetch run the real OddsHub on a stand-in channel, so they go from
 * the table's event to the frames that the client reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { OddsHub, OddsSubscriber, OddsSubscriberCallbacks } from '../src/v1/stream/oddsHub.js';
import type { MarketOdds, OddsMarket } from '../src/v1/utils/odds.js';
import { BLEND_COLUMNS, ONE_FEED_COLUMNS, TEAM_BLEND } from './helpers/blendRow.js';

const T1 = '2026-05-20T12:00:00.000Z';
const T2 = '2026-05-20T12:00:30.000Z';
const T3 = '2026-05-20T12:01:00.000Z';

// Mutable Supabase responses the handler reads via getSupabase().
const sbMock = vi.hoisted(() => {
  const state: {
    contest: { data: unknown; error: unknown };
    odds: { data: unknown; error: unknown };
    oddsGate: Promise<void> | undefined;
  } = {
    contest: { data: null, error: null },
    odds: { data: null, error: null },
    oddsGate: undefined,
  };
  const client = {
    from(table: string) {
      const b: Record<string, unknown> = {};
      b['select'] = () => b;
      b['eq'] = () => b;
      b['maybeSingle'] = async () => {
        if (table === 'contests') return state.contest;
        if (state.oddsGate) await state.oddsGate;
        return state.odds;
      };
      return b;
    },
  };
  return { state, getSupabase: () => client };
});
vi.mock('../src/lib/supabase.js', () => ({ getSupabase: sbMock.getSupabase }));
vi.mock('../src/lib/env.js', () => ({ loadConfig: () => ({ network: 'polygon', chainId: 137 }) }));

const { getOddsStreamHandler } = await import('../src/v1/stream/oddsHandler.js');
const { OddsHub: RealOddsHub, __setOddsHubForTest } = await import('../src/v1/stream/oddsHub.js');
const { __resetConnections, acquire, closeAllStreams, connectionStats } = await import('../src/v1/stream/connections.js');

interface FakeHub {
  hub: OddsHub;
  captured?: { jid: string; market: OddsMarket; cb: OddsSubscriberCallbacks };
  subscribeCalls: number;
  unsub: ReturnType<typeof vi.fn>;
  setDegraded: (d: boolean) => void;
}
function makeFakeHub(): FakeHub {
  let degraded = false;
  const f: FakeHub = {
    hub: undefined as unknown as OddsHub,
    subscribeCalls: 0,
    unsub: vi.fn(),
    setDegraded: (d) => {
      degraded = d;
    },
  };
  f.hub = {
    subscribe(jid: string, market: OddsMarket, cb: OddsSubscriberCallbacks): OddsSubscriber {
      f.captured = { jid, market, cb };
      f.subscribeCalls += 1;
      return { jsonoddsId: jid, market, ...cb };
    },
    unsubscribe: f.unsub,
    isDegraded: () => degraded,
  } as unknown as OddsHub;
  return f;
}

let fake: FakeHub;
beforeEach(() => {
  __resetConnections();
  fake = makeFakeHub();
  __setOddsHubForTest(fake.hub);
  sbMock.state.contest = { data: null, error: null };
  sbMock.state.odds = { data: null, error: null };
  sbMock.state.oddsGate = undefined;
});
afterEach(() => {
  __setOddsHubForTest(undefined);
  __resetConnections();
  vi.restoreAllMocks();
});

interface FakeRes {
  statusCode: number;
  body?: unknown;
  writableEnded: boolean;
  writableLength: number;
  headersSent: boolean;
  headers: Record<string, unknown>;
  written: string[];
  closeHandlers: Array<() => void>;
  setHeader: (k: string, v: unknown) => void;
  flushHeaders: () => void;
  write: (s: string) => boolean;
  end: () => void;
  on: (ev: string, cb: () => void) => FakeRes;
  status: (c: number) => FakeRes;
  json: (b: unknown) => FakeRes;
  emitClose: () => void;
  flush: () => void;
}
function makeRes(): FakeRes {
  return {
    statusCode: 0,
    writableEnded: false,
    writableLength: 0,
    headersSent: false,
    headers: {},
    written: [],
    closeHandlers: [],
    setHeader(k, v) {
      this.headers[k] = v;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(s) {
      this.written.push(s);
      return true;
    },
    end() {
      this.writableEnded = true;
      this.emitClose();
    },
    on(ev, cb) {
      if (ev === 'close') this.closeHandlers.push(cb);
      return this;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    emitClose() {
      for (const h of this.closeHandlers) h();
    },
    flush() {},
  };
}
function makeReq(opts: { contestId?: string; market?: string; ip?: string }): Request {
  const query: Record<string, string> = {};
  if (opts.contestId !== undefined) query.contestId = opts.contestId;
  if (opts.market !== undefined) query.market = opts.market;
  return {
    query,
    ip: opts.ip ?? '9.9.9.9',
    header: () => undefined,
  } as unknown as Request;
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};
interface Frame {
  event?: string;
  data?: Record<string, unknown>;
  comment?: string;
}
function frames(res: FakeRes): Frame[] {
  return res.written
    .join('')
    .split('\n\n')
    .filter((b) => b.length > 0)
    .map((block) => {
      const out: Frame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) out.event = line.slice('event:'.length).trim();
        else if (line.startsWith('data:')) out.data = JSON.parse(line.slice('data:'.length).trim()) as Record<string, unknown>;
        else if (line.startsWith(':')) out.comment = line.slice(1).trim();
      }
      return out;
    });
}
const eventsOf = (res: FakeRes): string[] => frames(res).flatMap((f) => (f.event ? [f.event] : []));

function spreadOdds(o: Partial<MarketOdds> = {}): MarketOdds {
  return {
    market: 'spread',
    awayLine: 3.5,
    homeLine: -3.5,
    awayOddsAmerican: -110,
    homeOddsAmerican: -110,
    upstreamLastUpdated: T1,
    pollCapturedAt: T1,
    changedAt: T1,
    blend: TEAM_BLEND,
    ...o,
  } as MarketOdds;
}
function oddsRow(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jsonodds_id: 'jo-1',
    market: 'spread',
    line: -3.5,
    away_odds_american: -110,
    home_odds_american: -110,
    upstream_last_updated: T1,
    poll_captured_at: T2, // baseline watermark
    changed_at: T1,
    ...BLEND_COLUMNS,
    ...o,
  };
}

describe('GET /v1/stream/odds guards', () => {
  it('400s a non-numeric contestId and holds no slot', async () => {
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: 'abc', market: 'spread' }), res as unknown as Response);
    expect(res.statusCode).toBe(400);
    expect(connectionStats().total).toBe(0);
  });

  it('400s an invalid market', async () => {
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'parlay' }), res as unknown as Response);
    expect(res.statusCode).toBe(400);
    expect(connectionStats().total).toBe(0);
  });

  it('429s when the per-IP cap is full', async () => {
    const ip = '5.5.5.5';
    // Anonymous odds stream → anon per-IP budget = maxPerIp - reservedPerIpOwner = 16 - 3 = 13 (defaults).
    for (let i = 0; i < 13; i += 1) expect(acquire(ip).ok).toBe(true);
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread', ip }), res as unknown as Response);
    expect(res.statusCode).toBe(429);
  });

  it('404s an unknown contest and releases the slot', async () => {
    sbMock.state.contest = { data: null, error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '999', market: 'spread' }), res as unknown as Response);
    expect(res.statusCode).toBe(404);
    expect(connectionStats().total).toBe(0);
    expect(fake.subscribeCalls).toBe(0);
  });

  it('500s on a contest lookup error and releases the slot', async () => {
    sbMock.state.contest = { data: null, error: { message: 'boom' } };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(connectionStats().total).toBe(0);
  });
});

describe('GET /v1/stream/odds snapshot + live', () => {
  it('a contest with no upstream linkage gets an empty snapshot and no hub subscription', async () => {
    sbMock.state.contest = { data: { jsonodds_id: null }, error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    const snap = frames(res).find((f) => f.event === 'snapshot');
    expect(snap?.data).toMatchObject({ contestId: '1', market: 'spread', odds: null });
    expect(fake.subscribeCalls).toBe(0);
    expect(connectionStats().total).toBe(1); // stays open
  });

  it('does not snapshot until the live source is active (onActive)', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);

    expect(fake.subscribeCalls).toBe(1);
    expect(eventsOf(res)).not.toContain('snapshot'); // not before readiness

    fake.captured?.cb.onActive();
    await flush();
    const snap = frames(res).find((f) => f.event === 'snapshot');
    expect(snap?.data).toMatchObject({ contestId: '1', market: 'spread' });
    expect(snap?.data?.odds).toMatchObject({ market: 'spread', homeLine: -3.5, awayLine: 3.5 });
    expect(snap?.data?.odds).not.toHaveProperty('jsonoddsId');
  });

  it('forwards a newer change but drops one older than the snapshot watermark', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // baseline poll_captured_at = T2
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();

    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -120 }));
    expect(frames(res).filter((f) => f.event === 'change')).toHaveLength(1);

    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T1 })); // older than T3 → dropped
    expect(frames(res).filter((f) => f.event === 'change')).toHaveLength(1);
  });

  it('buffers + coalesces live deltas during the snapshot query, then flushes the latest (snapshot first)', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // baseline poll_captured_at = T2
    let releaseGate: () => void = () => undefined;
    sbMock.state.oddsGate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive(); // triggers the (gated) snapshot
    await flush();

    // Three deltas arrive while snapshotting: one stale, two newer. They must
    // coalesce to a single latest delta (bounded buffer).
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: '2026-05-20T11:59:00.000Z' }));
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: '2026-05-20T12:00:45.000Z', awayOddsAmerican: -115 }));
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -120 }));
    expect(eventsOf(res)).not.toContain('snapshot'); // nothing emitted yet

    releaseGate();
    await flush();

    const ev = eventsOf(res);
    expect(ev.indexOf('snapshot')).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf('snapshot')).toBeLessThan(ev.indexOf('change')); // snapshot first
    const changes = frames(res).filter((f) => f.event === 'change');
    expect(changes).toHaveLength(1); // coalesced
    expect(changes[0]?.data?.odds).toMatchObject({ awayOddsAmerican: -120 }); // the newest
  });

  it("opens with no odds where the market holds one feed's price", async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(ONE_FEED_COLUMNS), error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).find((f) => f.event === 'snapshot')?.data).toMatchObject({ odds: null });
  });

  it('passes through a degraded signal and re-snapshots on recovery (onActive)', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();

    fake.captured?.cb.onDegraded('channel_error');
    expect(frames(res).find((f) => f.event === 'degraded')?.data).toMatchObject({ reason: 'channel_error' });

    sbMock.state.odds = { data: oddsRow({ poll_captured_at: '2026-05-20T12:02:00.000Z', away_odds_american: -200 }), error: null };
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(2);
  });

  it('on a snapshot query failure stays pre-baseline (no deltas without a snapshot), then recovers', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: null, error: { message: 'odds boom' } }; // fetchMarketSnapshot throws
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();

    expect(frames(res).find((f) => f.event === 'degraded')?.data).toMatchObject({ reason: 'snapshot_failed' });
    expect(eventsOf(res)).not.toContain('snapshot');

    // A delta now must NOT be emitted — there's no baseline yet (it buffers).
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -120 }));
    expect(eventsOf(res)).not.toContain('change');

    // Recovery: the read succeeds → baseline, then the buffered delta flushes.
    sbMock.state.odds = { data: oddsRow(), error: null }; // poll_captured_at = T2
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1);
    expect(frames(res).filter((f) => f.event === 'change')).toHaveLength(1); // T3 > T2
  });

  it('does not resume live deltas after a FAILED recovery snapshot until a successful one (recovery gate)', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // initial baseline T2
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1);

    // Source drops, then "recovers" but the recovery snapshot query fails.
    fake.captured?.cb.onDegraded('channel_error');
    sbMock.state.odds = { data: null, error: { message: 'still flaky' } };
    fake.captured?.cb.onActive();
    await flush();

    // A live row arrives before the recovery snapshot succeeds — it must NOT emit
    // (the missed move during the outage might be classified only as a refresh).
    fake.captured?.cb.onRefresh(spreadOdds({ pollCapturedAt: T3 }));
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -120 }));
    expect(eventsOf(res)).not.toContain('refresh');
    expect(eventsOf(res)).not.toContain('change');
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1); // still only the initial

    // Recovery snapshot finally succeeds → fresh baseline, then live resumes.
    sbMock.state.odds = { data: oddsRow({ poll_captured_at: '2026-05-20T12:01:30.000Z' }), error: null };
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(2);
    // The buffered row (T3) predates the recovery snapshot (12:01:30) → dropped.
    expect(eventsOf(res)).toEqual(['snapshot', 'degraded', 'snapshot']);
  });

  it('stays gated through a source flap during an in-flight recovery snapshot until a clean resnapshot', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // initial baseline T2
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1);

    // Source drops → degraded.
    fake.captured?.cb.onDegraded('channel_error');

    // The recovery snapshot is held in flight while the source flaps down→up
    // (an onActive arrives mid-query, raising needsResnapshot), and a live
    // refresh — newer than the recovery baseline — buffers. (Newer so the
    // watermark wouldn't drop it: the bug is a premature flush, not a drop.)
    const tNewer = '2026-05-20T12:02:00.000Z';
    sbMock.state.odds = { data: oddsRow({ poll_captured_at: '2026-05-20T12:01:30.000Z' }), error: null };
    let releaseGate: () => void = () => undefined;
    sbMock.state.oddsGate = new Promise<void>((r) => {
      releaseGate = r;
    });
    fake.captured?.cb.onActive(); // recovery — runSnapshot awaits the gate
    await flush();
    fake.captured?.cb.onRefresh(spreadOdds({ pollCapturedAt: tNewer })); // buffers (gated)
    fake.captured?.cb.onDegraded('channel_error'); // flap down (already degraded → no-op)
    fake.captured?.cb.onActive(); // flap up → needsResnapshot during the in-flight snapshot

    releaseGate();
    await flush();

    // The first (flapped) recovery snapshot must NOT flush. A live delta may
    // only resume AFTER the clean follow-up snapshot — never between the two
    // recovery snapshots. (Without the fix the buffered refresh leaks between
    // them: snapshot, degraded, snapshot, refresh, snapshot.)
    const ev = eventsOf(res);
    expect(ev.filter((e) => e === 'snapshot')).toHaveLength(3); // initial + 2 recovery
    const lastSnapshot = ev.lastIndexOf('snapshot');
    const firstDelta = ev.findIndex((e) => e === 'change' || e === 'refresh');
    expect(firstDelta === -1 || firstDelta > lastSnapshot).toBe(true);
  });

  it('does not emit a false change when a stale buffered change coalesces with a newer refresh', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // baseline poll_captured_at = T2
    let releaseGate: () => void = () => undefined;
    sbMock.state.oddsGate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive(); // gated snapshot
    await flush();

    // A stale change (older than the baseline) and a newer refresh coalesce.
    fake.captured?.cb.onChange(spreadOdds({ pollCapturedAt: T1 })); // T1 < T2 baseline → stale
    fake.captured?.cb.onRefresh(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -115 })); // T3 > T2

    releaseGate();
    await flush();

    // The only post-baseline row is a refresh; the stale change must not make it a change.
    expect(frames(res).filter((f) => f.event === 'change')).toHaveLength(0);
    const refreshes = frames(res).filter((f) => f.event === 'refresh');
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]?.data?.odds).toMatchObject({ awayOddsAmerican: -115 });
  });

  it('does not resurrect a stale buffered row after a null recovery snapshot (watermark preserved)', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null }; // initial baseline, poll_captured_at = T2
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1);

    // Source drops; the recovery snapshot returns null (current_odds absent) and
    // is held in flight.
    fake.captured?.cb.onDegraded('channel_error');
    sbMock.state.odds = { data: null, error: null };
    let releaseGate: () => void = () => undefined;
    sbMock.state.oddsGate = new Promise<void>((r) => {
      releaseGate = r;
    });
    fake.captured?.cb.onActive(); // recovery — runSnapshot awaits the gate
    await flush();

    // A stale/duplicate live row (older than the T2 baseline) buffers while gated.
    fake.captured?.cb.onRefresh(spreadOdds({ pollCapturedAt: T1 })); // T1 < T2

    releaseGate();
    await flush();

    // The recovery snapshot is null; the watermark stays at T2, so the stale T1
    // row is dropped — a stream that emitted T2 must not resurrect older odds.
    expect(eventsOf(res)).toEqual(['snapshot', 'degraded', 'snapshot']);
  });

  it('unsubscribes and releases the slot when the client disconnects', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(connectionStats().total).toBe(1);

    res.emitClose();
    expect(fake.unsub).toHaveBeenCalledTimes(1);
    expect(connectionStats().total).toBe(0);
  });

  it('on server shutdown, emits a server_shutdown comment, ends the stream, and cleans up', async () => {
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: oddsRow(), error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    fake.captured?.cb.onActive();
    await flush();
    expect(connectionStats().total).toBe(1);

    closeAllStreams();

    // Odds has no protocol resync event — shutdown sends a final comment, not an event.
    expect(frames(res).some((f) => f.comment === 'server_shutdown')).toBe(true);
    expect(eventsOf(res)).not.toContain('resync');
    expect(res.writableEnded).toBe(true);
    expect(fake.unsub).toHaveBeenCalledTimes(1);
    expect(connectionStats().total).toBe(0);
  });
});

describe('GET /v1/stream/odds and changes with no new fetch', () => {
  const FETCHED = '2026-05-20T12:10:00.000Z';
  const NEXT_FETCH = '2026-05-20T12:15:00.000Z';
  const AN_EARLIER_FETCH = '2026-05-20T12:05:00.000Z';
  const NO_NUMBER = {
    line: null,
    away_odds_american: null,
    home_odds_american: null,
    away_p_novig: null,
    home_p_novig: null,
    away_p_market: null,
    home_p_market: null,
    sources_at_line: 2,
    sources_counted: 0,
    no_number_reason: 'too few at one line',
  };
  type Row = Record<string, unknown>;

  /** A row whose number changed so many seconds after the fetch. */
  const changedAfter = (seconds: number, o: Row = {}): Row =>
    oddsRow({
      network: 'polygon',
      source: 'ospex_blend',
      away_p_novig: 0.5,
      home_p_novig: 0.5,
      away_p_market: 0.5238095238,
      home_p_market: 0.5238095238,
      sources_at_line: 5,
      sources_counted: 3,
      no_number_reason: null,
      poll_captured_at: FETCHED,
      changed_at: new Date(Date.parse(FETCHED) + seconds * 1_000).toISOString(),
      ...o,
    });
  const [FIRST, MOVED, GONE, BACK] = [
    changedAfter(1),
    changedAfter(2, { away_p_novig: 0.4999, home_p_novig: 0.5001 }),
    changedAfter(3, NO_NUMBER),
    changedAfter(4, { away_odds_american: -115 }),
  ];

  /** The stream of a client on the real hub: the table's events go in, and the frames after the first snapshot come out. */
  async function open(baseline: Row | null): Promise<{ update: (from: Row, to: Row) => void; ready: () => void; sent: () => unknown[] }> {
    let onEvent: (payload: unknown) => void = () => undefined;
    let onStatus: (status: string) => void = () => undefined;
    const channel = {
      on: (_event: string, _filter: unknown, listener: typeof onEvent) => {
        onEvent = listener;
        return channel;
      },
      subscribe: (listener: typeof onStatus) => {
        onStatus = listener;
        return channel;
      },
    };
    const client = { channel: () => channel, removeChannel: async () => 'ok' } as unknown as SupabaseClient;
    __setOddsHubForTest(new RealOddsHub({ getClient: () => client, getNetwork: () => 'polygon' }));
    sbMock.state.contest = { data: { jsonodds_id: 'jo-1' }, error: null };
    sbMock.state.odds = { data: baseline, error: null };
    const res = makeRes();
    await getOddsStreamHandler(makeReq({ contestId: '1', market: 'spread' }), res as unknown as Response);
    return {
      update: (from, to) => onEvent({ eventType: 'UPDATE', old: from, new: to }),
      ready: () => onStatus('SUBSCRIBED'),
      sent: () =>
        frames(res).flatMap(({ event, data }) => {
          const odds = data?.['odds'] as { awayOddsAmerican: number | null; blend: { awayFairProbability: number | null; noNumberReason: string | null } } | null;
          return event === undefined ? [] : [[event, odds && [odds.awayOddsAmerican, odds.blend.awayFairProbability, odds.blend.noNumberReason]]];
        }),
    };
  }
  const SEEN = {
    first: ['snapshot', [-110, 0.5, null]],
    moved: ['change', [-110, 0.4999, null]],
    gone: ['change', [null, null, 'too few at one line']],
    back: ['change', [-115, 0.5, null]],
  };

  it('sends a chance that moves, a number that goes and one that comes back, and no row again that is late or sent', async () => {
    const stream = await open(FIRST);
    stream.ready();
    await flush();
    const path = [FIRST, MOVED, GONE, BACK] as const;
    const wanted = [SEEN.first, SEEN.moved, SEEN.gone, SEEN.back];
    for (let at = 1; at < path.length; at += 1) {
      stream.update(path[at - 1]!, path[at]!);
      expect(stream.sent()).toEqual(wanted.slice(0, at + 1));
      for (let late = 1; late <= at; late += 1) stream.update(path[late - 1]!, path[late]!);
      stream.update(GONE, FIRST);
      expect(stream.sent()).toEqual(wanted.slice(0, at + 1));
    }
  });

  it('goes on with the next fetch: the same number is a refresh, and another one is a change', async () => {
    const stream = await open(FIRST);
    stream.ready();
    await flush();
    stream.update(FIRST, GONE);
    const again = { ...GONE, poll_captured_at: NEXT_FETCH };
    stream.update(GONE, again);
    stream.update(again, { ...BACK, poll_captured_at: NEXT_FETCH });
    expect(stream.sent()).toEqual([SEEN.first, SEEN.gone, ['refresh', SEEN.gone[1]], SEEN.back]);
  });

  it('goes by the change first: one from an earlier fetch is sent, and an older one is not, whatever its fetch', async () => {
    const stream = await open(FIRST);
    stream.ready();
    await flush();
    const back = { ...BACK, poll_captured_at: AN_EARLIER_FETCH };
    stream.update(FIRST, back);
    stream.update(FIRST, MOVED);
    stream.update(MOVED, { ...GONE, poll_captured_at: NEXT_FETCH });
    expect(stream.sent()).toEqual([SEEN.first, SEEN.back]);
    stream.update(back, BACK);
    expect(stream.sent()).toEqual([SEEN.first, SEEN.back, ['refresh', SEEN.back[1]]]);
  });

  const DURING_THE_FIRST_READ: Array<[name: string, baseline: Row, events: Array<[Row, Row]>, wanted: unknown[]]> = [
    ['the newest of the changes that arrive during the first read', FIRST, [[FIRST, MOVED], [MOVED, GONE]], [SEEN.first, SEEN.gone]],
    ['the newest of them, though a late one arrives after it', FIRST, [[MOVED, GONE], [FIRST, MOVED]], [SEEN.first, SEEN.gone]],
    ['the newest as a change, though the first read has the late one', MOVED, [[MOVED, GONE], [FIRST, MOVED]], [['snapshot', SEEN.moved[1]], SEEN.gone]],
    ['nothing after a first read that has the newest', GONE, [[FIRST, MOVED], [MOVED, GONE]], [['snapshot', SEEN.gone[1]]]],
    [
      'the newest change, though an older one of a later fetch arrives after it',
      FIRST,
      [[MOVED, GONE], [FIRST, { ...MOVED, poll_captured_at: NEXT_FETCH }]],
      [SEEN.first, SEEN.gone],
    ],
    [
      'nothing after a first read that has the newest change, though an older one has a later fetch',
      GONE,
      [[FIRST, { ...MOVED, poll_captured_at: NEXT_FETCH }]],
      [['snapshot', SEEN.gone[1]]],
    ],
    [
      'a refresh where the first read has the change and the next fetch finds the same',
      GONE,
      [[MOVED, GONE], [GONE, { ...GONE, poll_captured_at: NEXT_FETCH }]],
      [['snapshot', SEEN.gone[1]], ['refresh', SEEN.gone[1]]],
    ],
  ];
  it.each(DURING_THE_FIRST_READ)('sends %s', async (_name, baseline, events, wanted) => {
    let release: () => void = () => undefined;
    sbMock.state.oddsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = await open(baseline);
    stream.ready();
    await flush();
    for (const [from, to] of events) stream.update(from, to);
    expect(stream.sent()).toEqual([]);
    release();
    await flush();
    expect(stream.sent()).toEqual(wanted);
  });
});
