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
import { BLEND_COLUMNS, HELD_BACK_TOTAL_BLEND, ONE_FEED_COLUMNS, TEAM_BLEND, TOTAL_BLEND } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';

const T1 = '2026-05-20T12:00:00.000Z';
const T2 = '2026-05-20T12:00:30.000Z';
const T3 = '2026-05-20T12:01:00.000Z';
const [LONG_AGO, BEFORE_T3] = ['2026-05-20T11:59:00.000Z', '2026-05-20T12:00:45.000Z'];

// Mutable Supabase responses the handler reads via getSupabase().
const sbMock = vi.hoisted(() => {
  const state: {
    contest: { data: unknown; error: unknown };
    odds: { data: unknown; error: unknown };
    oddsGate: Promise<void> | undefined;
    game: { data: unknown; error: unknown };
    gameGate: Promise<void> | undefined;
    gameReads: number;
    writes: number;
  } = {
    contest: { data: null, error: null },
    odds: { data: null, error: null },
    oddsGate: undefined,
    game: { data: null, error: null },
    gameGate: undefined,
    gameReads: 0,
    writes: 0,
  };
  const write = (): never => {
    state.writes += 1;
    throw new Error('the stream wrote to the database');
  };
  const client = {
    from(table: string) {
      const b: Record<string, unknown> = { insert: write, update: write, upsert: write, delete: write };
      b['select'] = () => b;
      b['eq'] = () => b;
      b['maybeSingle'] = async () => {
        if (table === 'contests') return state.contest;
        if (table === 'games') {
          state.gameReads += 1;
          const { game, gameGate } = state;
          if (gameGate) await gameGate;
          return game;
        }
        if (state.oddsGate) await state.oddsGate;
        return state.odds;
      };
      return b;
    },
    rpc: write,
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

const gameStarting = (iso: string): { data: unknown; error: unknown } => ({ data: { jsonodds_id: 'jo-1', match_time: iso }, error: null });

let fake: FakeHub;
beforeEach(() => {
  setClock('2026-05-20T12:01:10.000Z');
  __resetConnections();
  fake = makeFakeHub();
  __setOddsHubForTest(fake.hub);
  sbMock.state.contest = { data: null, error: null };
  sbMock.state.odds = { data: null, error: null };
  sbMock.state.oddsGate = undefined;
  sbMock.state.game = gameStarting('2026-05-20T17:00:00+00:00');
  sbMock.state.gameGate = undefined;
  sbMock.state.gameReads = 0;
  sbMock.state.writes = 0;
});
afterEach(() => {
  vi.useRealTimers();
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

type Row = Record<string, unknown>;

/** What an update's old row holds where the table logs the key alone. */
const keyOf = ({ network, jsonodds_id, market }: Row): Row => ({ network, jsonodds_id, market });

interface RealStream {
  res: FakeRes;
  /** One change of the table, as the channel gives it. */
  update: (from: Row, to: Row) => void;
  /** One status of the channel. */
  status: (status: string) => void;
}

/** The stream of a client on the real hub, whose channel is a stand-in. */
async function openOnRealHub(market: OddsMarket, baseline: Row | null): Promise<RealStream> {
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
  await getOddsStreamHandler(makeReq({ contestId: '1', market }), res as unknown as Response);
  return {
    res,
    update: (from, to) => onEvent({ eventType: 'UPDATE', old: from, new: to }),
    status: (status) => onStatus(status),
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

    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T3, changedAt: T3, awayOddsAmerican: -120 }));
    expect(frames(res).filter((f) => f.event === 'change')).toHaveLength(1);

    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T1 })); // older than T3 → dropped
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
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: LONG_AGO, changedAt: LONG_AGO }));
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: BEFORE_T3, changedAt: BEFORE_T3, awayOddsAmerican: -115 }));
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T3, changedAt: T3, awayOddsAmerican: -120 }));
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
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T3, changedAt: T3, awayOddsAmerican: -120 }));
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

    // Live rows arrive before the recovery snapshot succeeds — they must NOT emit.
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: BEFORE_T3 }));
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T3, changedAt: T3, awayOddsAmerican: -120 }));
    expect(eventsOf(res)).not.toContain('refresh');
    expect(eventsOf(res)).not.toContain('change');
    expect(frames(res).filter((f) => f.event === 'snapshot')).toHaveLength(1); // still only the initial

    // Recovery snapshot finally succeeds → fresh baseline, then live resumes.
    sbMock.state.odds = { data: oddsRow({ poll_captured_at: '2026-05-20T12:01:30.000Z', changed_at: T3, away_odds_american: -120 }), error: null };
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
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: tNewer })); // buffers (gated)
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
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: LONG_AGO, changedAt: LONG_AGO })); // older than the baseline → stale
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T3, awayOddsAmerican: -115 })); // T3 > T2, and the baseline's change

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
    fake.captured?.cb.onRow(spreadOdds({ pollCapturedAt: T1 })); // T1 < T2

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
  const NEXT_FETCH = '2026-05-20T12:10:30.000Z';
  const A_LATER_FETCH = '2026-05-20T12:11:00.000Z';
  const AN_EARLIER_FETCH = '2026-05-20T12:09:00.000Z';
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
  beforeEach(() => setClock('2026-05-20T12:10:30.000Z'));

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

  async function open(baseline: Row | null): Promise<{ update: RealStream['update']; ready: () => void; sent: () => unknown[] }> {
    const { res, update, status } = await openOnRealHub('spread', baseline);
    return {
      update,
      ready: () => status('SUBSCRIBED'),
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

  const REPLACED: Array<[name: string, old: (row: Row) => Row]> = [
    ['the whole of', (row) => row],
    ['the key alone of', keyOf],
    ['nothing of', () => ({})],
  ];
  it.each(REPLACED)('tells a change from a new read of the same number where the event has %s the row that it replaces', async (_name, old) => {
    const stream = await open(FIRST);
    stream.ready();
    await flush();
    const readAgain = { ...FIRST, poll_captured_at: NEXT_FETCH };
    const otherCounts = { ...readAgain, sources_at_line: 6, sources_counted: 4, poll_captured_at: A_LATER_FETCH };
    const moved = { ...MOVED, poll_captured_at: A_LATER_FETCH };
    stream.update(old(FIRST), readAgain);
    stream.update(old(readAgain), readAgain);
    stream.update(old(readAgain), otherCounts);
    stream.update(old(otherCounts), moved);
    const again = ['refresh', SEEN.first[1]];
    expect(stream.sent()).toEqual([SEEN.first, again, again, SEEN.moved]);
  });

  it('sends the first number of a market as a change, and the next read of it as a refresh', async () => {
    const stream = await open(null);
    stream.ready();
    await flush();
    stream.update({}, FIRST);
    stream.update(keyOf(FIRST), { ...FIRST, poll_captured_at: NEXT_FETCH });
    expect(stream.sent()).toEqual([['snapshot', null], ['change', SEEN.first[1]], ['refresh', SEEN.first[1]]]);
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

const heldBack = (event: string, readAt: string): unknown => [event, readAt, null, null, HELD_BACK_TOTAL_BLEND];

/** Goes on to a moment, and to every timer before it. */
async function until(iso: string): Promise<void> {
  await vi.advanceTimersByTimeAsync(Date.parse(iso) - Date.now());
}

/** Each event of the stream with the read's time, the line, the over's price and the blend. */
function sent({ res }: RealStream): unknown[] {
  return frames(res).flatMap(({ event, data }) => {
    const odds = data?.['odds'] as Row | null | undefined;
    if (event === undefined) return [];
    return [odds ? [event, odds['pollCapturedAt'], odds['line'], odds['overOddsAmerican'], odds['blend']] : [event, data?.['reason'] ?? null]];
  });
}

/** The time of the last change in each of the stream's events that holds a market. */
function changedAtOf({ res }: RealStream): unknown[] {
  return frames(res).flatMap(({ data }) => {
    const odds = data?.['odds'] as Row | null | undefined;
    return odds ? [odds['changedAt']] : [];
  });
}

/** Lets each read of a game's start that begins now wait until the returned function is called. It answers with what is stored now. */
function holdStartReads(): () => void {
  let release: () => void = () => undefined;
  sbMock.state.gameGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

describe('GET /v1/stream/odds and the age of the newest read', () => {
  const [FIRST_READ, OPENED, START] = ['2026-12-30T01:40:00.000Z', '2026-12-30T01:40:05.000Z', '2026-12-30T03:00:00.000Z'];
  const CHANGED = '2026-12-30T01:12:00.000Z';
  const LIMIT_MS = 186_000;
  const MINUTE_MS = 60_000;
  const HOUR_MS = 3_600_000;

  const totalRead = (readAt: string, line = 223.5, over: Row = {}): Row =>
    oddsRow({ network: 'polygon', market: 'total', line, poll_captured_at: readAt, changed_at: CHANGED, ...over });
  const after = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();
  const number = (event: string, readAt: string, line = 223.5): unknown => [event, readAt, line, -110, TOTAL_BLEND];

  async function openAt(iso: string, baseline: Row, startsAt = START): Promise<RealStream> {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(iso) });
    sbMock.state.game = gameStarting(startsAt);
    const stream = await openOnRealHub('total', baseline);
    stream.status('SUBSCRIBED');
    await flush();
    return stream;
  }

  it('sends nothing more at the start of a game whose number is held back, and gives the stored number to the next client', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    await until(START);
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), heldBack('change', FIRST_READ)]);
    expect(sent(await openAt(START, totalRead(FIRST_READ)))).toEqual([number('snapshot', FIRST_READ)]);
  });

  it('sends a change without the number once the last read is more than 186 seconds old, and a change with the number of the next read', async () => {
    const [LIMIT, NEXT_READ] = [after(FIRST_READ, LIMIT_MS), '2026-12-30T02:05:02.000Z'];
    const first = totalRead(FIRST_READ);
    const stream = await openAt(OPENED, first);
    await until(LIMIT);
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ)]);
    await until(after(LIMIT, 1));
    const gone = [number('snapshot', FIRST_READ), heldBack('change', FIRST_READ)];
    expect(sent(stream)).toEqual(gone);
    await until(NEXT_READ);
    expect(sent(stream)).toEqual(gone);
    stream.update(first, totalRead(NEXT_READ, 220, { changed_at: NEXT_READ }));
    expect(sent(stream)).toEqual([...gone, number('change', NEXT_READ, 220)]);
    expect(sbMock.state.gameReads).toBe(1);
  });

  it('sends the same number as a change when the next read brings it back, and as a refresh with each read after that', async () => {
    const first = totalRead(FIRST_READ);
    const stream = await openAt(OPENED, first);
    const [back, again] = [after(FIRST_READ, HOUR_MS / 2), after(FIRST_READ, HOUR_MS / 2 + MINUTE_MS)];
    await until(back);
    stream.update(first, totalRead(back));
    await until(again);
    stream.update(totalRead(back), totalRead(again));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), heldBack('change', FIRST_READ), number('change', back), number('refresh', again)]);
  });

  it('sends a number that goes for its age as a change, though the time of its last change stays', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    const again = after(FIRST_READ, MINUTE_MS);
    await until(again);
    stream.update(keyOf(totalRead(FIRST_READ)), totalRead(again));
    await until(after(again, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), number('refresh', again), heldBack('change', again)]);
    expect(changedAtOf(stream)).toEqual([CHANGED, CHANGED, CHANGED]);
  });

  it('sends a number that a new read brings back as a change, though the time of its last change stays, and the read after it as a refresh', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    const [back, again] = [after(FIRST_READ, HOUR_MS / 2), after(FIRST_READ, HOUR_MS / 2 + MINUTE_MS)];
    for (const readAt of [back, again]) {
      await until(readAt);
      stream.update(keyOf(totalRead(FIRST_READ)), totalRead(readAt));
    }
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), heldBack('change', FIRST_READ), number('change', back), number('refresh', again)]);
    expect(changedAtOf(stream)).toEqual([CHANGED, CHANGED, CHANGED, CHANGED]);
  });

  it('moves the limit with each read, and holds the number back 186 seconds after the last one', async () => {
    let row = totalRead(FIRST_READ);
    const stream = await openAt(OPENED, row);
    const reads = Array.from({ length: 30 }, (_, i) => after(FIRST_READ, (i + 1) * MINUTE_MS));
    for (const readAt of reads) {
      await until(readAt);
      const next = totalRead(readAt);
      stream.update(row, next);
      row = next;
    }
    const fresh = [number('snapshot', FIRST_READ), ...reads.map((readAt) => number('refresh', readAt))];
    const last = reads.at(-1) ?? '';
    expect(vi.getTimerCount()).toBe(1);
    await until(after(last, LIMIT_MS));
    expect(sent(stream)).toEqual(fresh);
    await until(after(last, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([...fresh, heldBack('change', last)]);
  });

  it('opens with no number where the last read is too old already, and with the stored one where the game has started', async () => {
    const late = after(FIRST_READ, LIMIT_MS + 1);
    const toCome = await openAt(late, totalRead(FIRST_READ));
    const started = await openAt(late, totalRead(FIRST_READ), late);
    await until(after(late, HOUR_MS));
    expect(sent(toCome)).toEqual([heldBack('snapshot', FIRST_READ)]);
    expect(sent(started)).toEqual([number('snapshot', FIRST_READ)]);
  });

  const LAST_READ = after(START, -MINUTE_MS);
  const [LIMIT, GONE] = [after(LAST_READ, LIMIT_MS), after(LAST_READ, LIMIT_MS + 1)];
  const MOVED_START = after(START, 2 * HOUR_MS);
  const [START_READ, READ_AGAIN_MS] = [after(GONE, -10_000), LIMIT_MS + 1 - 10_000];
  const [STANDS, STANDS_NO_MORE] = [after(START_READ, LIMIT_MS), after(START_READ, LIMIT_MS + 1)];
  const FAILED = { data: null, error: { message: 'a made-up database failure' } };
  const failStartReads = (): void => {
    sbMock.state.game = FAILED;
  };
  const openBeforeTheStart = (): Promise<RealStream> => openAt(after(LAST_READ, 1_000), totalRead(LAST_READ));
  const [SHOWN, WITHDRAWN] = [number('snapshot', LAST_READ), heldBack('change', LAST_READ)];

  it('keeps the number of a game that has started by the limit, and sends nothing for it', async () => {
    const stream = await openBeforeTheStart();
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN]);
  });

  it('reads the start again ten seconds before the limit, and then ten seconds before each such read stands no more', async () => {
    await openBeforeTheStart();
    const reads: number[] = [];
    for (const ms of [0, READ_AGAIN_MS, 2 * READ_AGAIN_MS]) {
      for (const early of [-1, 0]) {
        await until(after(START_READ, ms + early));
        reads.push(sbMock.state.gameReads);
      }
    }
    expect(reads).toEqual([1, 2, 2, 3, 3, 4]);
  });

  it('holds the number back at the limit where the start was moved to later', async () => {
    const stream = await openBeforeTheStart();
    sbMock.state.game = gameStarting(MOVED_START);
    await until(LIMIT);
    expect(sent(stream)).toEqual([SHOWN]);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    expect(sbMock.state.gameReads).toBe(2);
  });

  it.each([
    ['fails', failStartReads],
    ['has not answered', holdStartReads],
  ] satisfies Array<[string, () => unknown]>)('holds the number back at the limit where the read of the start %s, with no update of the odds', async (_name, disturb) => {
    const stream = await openBeforeTheStart();
    disturb();
    await until(LIMIT);
    expect(sent(stream)).toEqual([SHOWN]);
    await until(GONE);
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
  });

  it.each([
    ['has started', START, [SHOWN, WITHDRAWN, number('change', LAST_READ)]],
    ['was moved to later', MOVED_START, [SHOWN, WITHDRAWN]],
  ])('asks for the start until it is read, and shows the number again only where the game %s', async (_name, start, wanted) => {
    const stream = await openBeforeTheStart();
    failStartReads();
    await until(after(LIMIT, 30_000));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    sbMock.state.game = gameStarting(start);
    await until(after(LIMIT, 32_000));
    expect(sent(stream)).toEqual(wanted);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual(wanted);
  });

  it('keeps the number where the read of the start fails once, and answers two seconds later', async () => {
    const stream = await openBeforeTheStart();
    failStartReads();
    await until(after(LIMIT, -9_000));
    sbMock.state.game = gameStarting(START);
    await until(after(LIMIT, -7_000));
    expect(sbMock.state.gameReads).toBe(3);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN]);
  });

  it('asks again where two reads of the start never answer, and takes the first answer', async () => {
    const stream = await openBeforeTheStart();
    holdStartReads();
    await until(after(LIMIT, 5_000));
    expect(sbMock.state.gameReads).toBe(3);
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    sbMock.state.gameGate = undefined;
    await until(after(LIMIT, 11_000));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN, number('change', LAST_READ)]);
  });

  it('holds a number back again within 186 seconds where the start is moved to later after the limit', async () => {
    const stream = await openBeforeTheStart();
    await until(after(LIMIT, 1_000));
    sbMock.state.game = gameStarting(MOVED_START);
    await until(after(LIMIT, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
  });

  it.each([
    ['has started', START, [SHOWN]],
    ['was moved to later', MOVED_START, [SHOWN, WITHDRAWN]],
  ])('asks every two seconds where a later read of the start fails, and goes by the answer in time that the game %s', async (_name, start, wanted) => {
    const stream = await openBeforeTheStart();
    await until(after(LIMIT, 1_000));
    failStartReads();
    await until(after(STANDS, -5_000));
    expect(sent(stream)).toEqual([SHOWN]);
    sbMock.state.game = gameStarting(start);
    await until(after(STANDS, -3_000));
    expect(sent(stream)).toEqual(wanted);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual(wanted);
  });

  it.each([
    ['fail', failStartReads],
    ['do not answer', holdStartReads],
  ] satisfies Array<[string, () => unknown]>)('takes the number away 186 seconds after the last read of the start that answered, where the later ones %s, until one answers', async (_name, disturb) => {
    const stream = await openBeforeTheStart();
    await until(after(LIMIT, 1_000));
    disturb();
    await until(STANDS);
    expect(sent(stream)).toEqual([SHOWN]);
    await until(STANDS_NO_MORE);
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    await until(after(STANDS_NO_MORE, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    sbMock.state.gameGate = undefined;
    sbMock.state.game = gameStarting(START);
    await until(after(STANDS_NO_MORE, HOUR_MS + 10_000));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN, number('change', LAST_READ)]);
  });

  it('brings the number back with a late answer that the game has started, and goes by it for 186 seconds from when it was asked', async () => {
    const [stream, asked] = [await openBeforeTheStart(), after(START_READ, READ_AGAIN_MS)];
    await until(after(LIMIT, 1_000));
    const release = holdStartReads();
    await until(asked);
    sbMock.state.gameGate = undefined;
    failStartReads();
    await until(after(asked, MINUTE_MS));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN]);
    release();
    await until(after(asked, LIMIT_MS));
    const back = [SHOWN, WITHDRAWN, number('change', LAST_READ)];
    expect(sent(stream)).toEqual(back);
    await until(after(asked, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([...back, WITHDRAWN]);
  });

  it('sends a change that arrives past its limit with its number only while a read of the start stands', async () => {
    const stream = await openBeforeTheStart();
    const [moved, movedAgain] = [224.5, 225.5].map((line, i) => totalRead(LAST_READ, line, { changed_at: after(LAST_READ, i + 1) }));
    await until(after(LIMIT, MINUTE_MS));
    failStartReads();
    stream.update(totalRead(LAST_READ), moved ?? {});
    const shown = [SHOWN, number('change', LAST_READ, 224.5)];
    await until(STANDS);
    expect(sent(stream)).toEqual(shown);
    await until(STANDS_NO_MORE);
    expect(sent(stream)).toEqual([...shown, WITHDRAWN]);
    stream.update(moved ?? {}, movedAgain ?? {});
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([...shown, WITHDRAWN, WITHDRAWN]);
  });

  it('holds a read that arrives after its own limit back for as long as no read of the start answers', async () => {
    const [stream, late] = [await openBeforeTheStart(), after(LAST_READ, 30_000)];
    await until(after(LIMIT, MINUTE_MS));
    failStartReads();
    stream.update(totalRead(LAST_READ), totalRead(late));
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN, heldBack('change', late)]);
  });

  it('keeps the number of a game that has started where the timer of the start read ends a millisecond early', async () => {
    const stream = await openBeforeTheStart();
    await until(after(LIMIT, -20_000));
    vi.setSystemTime(Date.now() - 1);
    await until(after(LIMIT, -9_000));
    expect(sbMock.state.gameReads).toBe(3);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN]);
  });

  it('does not go by an answer that a later read has overtaken', async () => {
    const stream = await openBeforeTheStart();
    const release = holdStartReads();
    await until(GONE);
    sbMock.state.gameGate = undefined;
    sbMock.state.game = gameStarting(MOVED_START);
    stream.status('CHANNEL_ERROR');
    stream.status('SUBSCRIBED');
    await flush();
    const wanted = [SHOWN, WITHDRAWN, ['degraded', 'channel_error'], heldBack('snapshot', LAST_READ)];
    expect(sent(stream)).toEqual(wanted);
    release();
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual(wanted);
  });

  it('sends a number that is read after the limit as a change, and holds it back 186 seconds after its own read', async () => {
    const [stream, next] = [await openBeforeTheStart(), after(LIMIT, 1_000)];
    const release = holdStartReads();
    sbMock.state.game = gameStarting(MOVED_START);
    await until(next);
    stream.update(totalRead(LAST_READ), totalRead(next));
    release();
    const fresh = [SHOWN, WITHDRAWN, number('change', next)];
    await until(after(next, LIMIT_MS));
    expect(sent(stream)).toEqual(fresh);
    await until(after(next, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([...fresh, heldBack('change', next)]);
  });

  it('holds a read that arrives after its own limit back until the start is read once more', async () => {
    const [stream, late] = [await openBeforeTheStart(), after(LAST_READ, 30_000)];
    await until(after(LIMIT, MINUTE_MS));
    stream.update(totalRead(LAST_READ), totalRead(late));
    expect(sent(stream)).toEqual([SHOWN, heldBack('change', late)]);
    await until(after(LIMIT, MINUTE_MS + 1));
    expect(sent(stream)).toEqual([SHOWN, heldBack('change', late), number('change', late)]);
  });

  it('writes nothing to the database, with a number that goes and one that comes back', async () => {
    const stream = await openBeforeTheStart();
    failStartReads();
    await until(GONE);
    sbMock.state.game = gameStarting(START);
    await until(after(START, HOUR_MS));
    expect(sent(stream)).toEqual([SHOWN, WITHDRAWN, number('change', LAST_READ)]);
    expect(sbMock.state.writes).toBe(0);
  });

  it('holds the number back while the source is down, and opens again with what the table then has', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    stream.status('CHANNEL_ERROR');
    const recovered = after(FIRST_READ, HOUR_MS / 2);
    await until(recovered);
    const down = [number('snapshot', FIRST_READ), ['degraded', 'channel_error'], heldBack('change', FIRST_READ)];
    expect(sent(stream)).toEqual(down);
    sbMock.state.odds = { data: totalRead(recovered), error: null };
    stream.status('SUBSCRIBED');
    await flush();
    expect(sent(stream)).toEqual([...down, number('snapshot', recovered)]);
  });

  it('goes by the clock where that is set back before the limit', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    vi.setSystemTime(Date.now() - MINUTE_MS);
    await until(after(FIRST_READ, LIMIT_MS));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ)]);
    await until(after(FIRST_READ, LIMIT_MS + 1));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), heldBack('change', FIRST_READ)]);
  });

  it('sends a read that is too old when it arrives without its number', async () => {
    const [arrives, read] = [after(FIRST_READ, 300_000), after(FIRST_READ, MINUTE_MS)];
    const first = totalRead(FIRST_READ);
    const stream = await openAt(OPENED, first);
    await until(arrives);
    stream.update(first, totalRead(read));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ), heldBack('change', FIRST_READ), heldBack('refresh', read)]);
  });

  it('sends nothing at the limit for a market that is stored without a number', async () => {
    const stored = { ...totalRead(FIRST_READ), ...ONE_FEED_COLUMNS, source: 'ospex_blend', line: null, away_odds_american: null, home_odds_american: null, no_number_reason: 'no sources for this sport' };
    const stream = await openAt(OPENED, stored);
    await until(after(FIRST_READ, HOUR_MS));
    expect(sent(stream)).toEqual([['snapshot', FIRST_READ, null, null, { ...HELD_BACK_TOTAL_BLEND, noNumberReason: 'no sources for this sport' }]]);
  });

  it('gives no first number where the start cannot be read, and tries again', async () => {
    sbMock.state.gameGate = undefined;
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(OPENED) });
    failStartReads();
    const stream = await openOnRealHub('total', totalRead(FIRST_READ));
    stream.status('SUBSCRIBED');
    await flush();
    expect(sent(stream)).toEqual([['degraded', 'snapshot_failed']]);
    sbMock.state.game = gameStarting(START);
    await until(after(OPENED, 2_000));
    expect(sent(stream)).toEqual([['degraded', 'snapshot_failed'], number('snapshot', FIRST_READ)]);
  });

  it('leaves no timer behind when the client leaves', async () => {
    const stream = await openAt(OPENED, totalRead(FIRST_READ));
    expect(vi.getTimerCount()).toBe(1);
    stream.res.emitClose();
    expect(vi.getTimerCount()).toBe(0);
    await until(after(FIRST_READ, HOUR_MS));
    expect(sent(stream)).toEqual([number('snapshot', FIRST_READ)]);
  });

  it('leaves no timer behind when the client leaves while the start is read again', async () => {
    const stream = await openBeforeTheStart();
    const release = holdStartReads();
    await until(after(LIMIT, -5_000));
    stream.res.emitClose();
    release();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(sent(stream)).toEqual([SHOWN]);
  });
});
