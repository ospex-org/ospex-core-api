/**
 * Handler-level tests for GET /v1/contests/:contestId/odds. Mocks
 * loadConfig + getSupabase so the test never touches a real network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { BLEND_COLUMNS, HELD_BACK_TOTAL_BLEND, TEAM_BLEND, TOTAL_BLEND } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';
import { answerOf } from './helpers/routeAnswer.js';

const supabaseMock = vi.hoisted(() => ({ getSupabase: vi.fn() }));
const envMock = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({
    network: 'polygon',
    chainId: 137,
    scorers: {
      moneyline: '0x1111111111111111111111111111111111111111',
      spread: '0x2222222222222222222222222222222222222222',
      total: '0x3333333333333333333333333333333333333333',
    },
  })),
}));

vi.mock('../src/lib/supabase.js', () => supabaseMock);
vi.mock('../src/lib/env.js', () => envMock);

const { getCurrentOddsHandler } = await import('../src/v1/odds.js');

interface FakeRes {
  statusCode?: number;
  body?: unknown;
  status: (code: number) => FakeRes;
  json: (body: unknown) => FakeRes;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
}

function makeReq(params: Record<string, string> = {}): Request {
  return { params, query: {} } as unknown as Request;
}

interface MockResponse {
  data: unknown;
  error: unknown;
  count?: number;
}

function makeSupabase(tables: Record<string, MockResponse | MockResponse[]>): {
  from: (table: string) => unknown;
} {
  const callCounts = new Map<string, number>();
  return {
    from(table: string): unknown {
      const responses = tables[table];
      const arr = Array.isArray(responses) ? responses : responses ? [responses] : [];
      const count = callCounts.get(table) ?? 0;
      callCounts.set(table, count + 1);
      const response: MockResponse = arr[Math.min(count, arr.length - 1)] ?? {
        data: null,
        error: null,
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        gt: () => builder,
        gte: () => builder,
        lte: () => builder,
        order: () => builder,
        range: () => builder,
        limit: () => builder,
        maybeSingle: () => Promise.resolve(response),
        single: () => Promise.resolve(response),
        then: (resolve: (v: unknown) => void) => resolve(response),
      };
      return builder;
    },
  };
}

beforeEach(() => setClock('2026-05-08T22:01:00Z'));
afterEach(() => {
  vi.useRealTimers();
});

describe('GET /v1/contests/:contestId/odds and the age of the newest read', () => {
  const [LAST_MOMENT, TOO_OLD, START] = ['2026-05-08T22:03:36.000Z', '2026-05-08T22:03:36.001Z', '2026-05-08T23:05:00.000Z'];
  const TIMES = { upstreamLastUpdated: '2026-05-08T22:00:00Z', pollCapturedAt: '2026-05-08T22:00:30Z', changedAt: '2026-05-08T21:40:00Z' };
  const SERVED = { ...TIMES, market: 'total', line: 8.5, overOddsAmerican: -105, underOddsAmerican: -115, blend: TOTAL_BLEND };
  const HELD_BACK = { ...TIMES, market: 'total', line: null, overOddsAmerican: null, underOddsAmerican: null, blend: HELD_BACK_TOTAL_BLEND };
  const TOTAL_ROW = {
    jsonodds_id: 'jo-abc',
    market: 'total',
    line: 8.5,
    away_odds_american: -105,
    home_odds_american: -115,
    upstream_last_updated: TIMES.upstreamLastUpdated,
    poll_captured_at: TIMES.pollCapturedAt,
    changed_at: TIMES.changedAt,
    ...BLEND_COLUMNS,
  };

  async function ask(moment: string, games: MockResponse): Promise<{ status: number; body: unknown }> {
    setClock(moment);
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({ contests: { data: { jsonodds_id: 'jo-abc' }, error: null }, games, current_odds: { data: [TOTAL_ROW], error: null } }),
    );
    return answerOf('/v1/contests/:contestId/odds', getCurrentOddsHandler, '/v1/contests/42/odds');
  }
  const GAME: MockResponse = { data: { jsonodds_id: 'jo-abc', match_time: START }, error: null };

  it.each([
    ['the number at 186 seconds', LAST_MOMENT, GAME, SERVED],
    ['no number after that, with the reason and the time of the read', TOO_OLD, GAME, HELD_BACK],
    ['the stored number from the start of the game', START, GAME, SERVED],
    ['the number at 186 seconds for a game without a row', LAST_MOMENT, { data: null, error: null }, SERVED],
    ['no number after that for a game without a row', TOO_OLD, { data: null, error: null }, HELD_BACK],
  ])('serves %s', async (_name, moment, games, total) => {
    const answer = await ask(moment, games);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ contestId: '42', jsonoddsId: 'jo-abc', odds: { moneyline: null, spread: null, total } });
  });

  it('answers 500 when the start of the game cannot be read, and never a number of an unknown age', async () => {
    const answer = await ask(LAST_MOMENT, { data: null, error: { message: 'a made-up database failure' } });
    expect(answer.status).toBe(500);
    expect(answer.body).toEqual({ error: 'Failed to fetch odds.', code: 'INTERNAL_ERROR' });
  });
});

describe('GET /v1/contests/:contestId/odds', () => {
  it('returns 400 when contestId is non-numeric', async () => {
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: 'abc' }), res as unknown as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_PARAM' });
  });

  it('returns 404 when the contest does not exist', async () => {
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: null, error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '999' }), res as unknown as Response);
    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns 200 with all-null markets when the contest has no jsonoddsId linkage', async () => {
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: null }, error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '7' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      contestId: '7',
      jsonoddsId: null,
      odds: { moneyline: null, spread: null, total: null },
    });
  });

  it('returns 200 with all-null markets when current_odds has no rows for this game', async () => {
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '7' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      contestId: '7',
      jsonoddsId: 'jo-abc',
      odds: { moneyline: null, spread: null, total: null },
    });
  });

  it('moneyline market: exposes per-side American odds (no line)', async () => {
    const moneyline = {
      jsonodds_id: 'jo-abc',
      market: 'moneyline',
      line: null,
      away_odds_american: 145,
      home_odds_american: -180,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [moneyline], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const body = res.body as { odds: { moneyline: Record<string, unknown> | null } };
    expect(body.odds.moneyline).toEqual({
      market: 'moneyline',
      awayOddsAmerican: 145,
      homeOddsAmerican: -180,
      upstreamLastUpdated: '2026-05-08T22:00:00Z',
      pollCapturedAt: '2026-05-08T22:00:30Z',
      changedAt: '2026-05-08T22:00:30Z',
      blend: TEAM_BLEND,
    });
    // Spec says: moneyline has no `line` field at all.
    expect(body.odds.moneyline).not.toHaveProperty('line');
    expect(body.odds.moneyline).not.toHaveProperty('homeLine');
    expect(body.odds.moneyline).not.toHaveProperty('awayLine');
  });

  it('spread market: exposes both awayLine and homeLine (= -homeLine) explicitly', async () => {
    const spread = {
      jsonodds_id: 'jo-abc',
      market: 'spread',
      line: -3.5, // raw current_odds.line is the home team's spread
      away_odds_american: -110,
      home_odds_american: -110,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [spread], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const body = res.body as { odds: { spread: Record<string, unknown> | null } };
    expect(body.odds.spread).toEqual({
      market: 'spread',
      awayLine: 3.5, // away is the negation of home
      homeLine: -3.5, // raw column value
      awayOddsAmerican: -110,
      homeOddsAmerican: -110,
      upstreamLastUpdated: '2026-05-08T22:00:00Z',
      pollCapturedAt: '2026-05-08T22:00:30Z',
      changedAt: '2026-05-08T22:00:30Z',
      blend: TEAM_BLEND,
    });
    // Spec: spread does NOT carry a generic `line` to avoid the side-ambiguity
    // that prompted this design.
    expect(body.odds.spread).not.toHaveProperty('line');
  });

  it('spread market with null line: both awayLine and homeLine are null', async () => {
    const spread = {
      jsonodds_id: 'jo-abc',
      market: 'spread',
      line: null,
      away_odds_american: -110,
      home_odds_american: -110,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [spread], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    const body = res.body as { odds: { spread: Record<string, unknown> | null } };
    expect(body.odds.spread).toMatchObject({
      market: 'spread',
      awayLine: null,
      homeLine: null,
    });
  });

  it('total market: exposes overOddsAmerican / underOddsAmerican (NOT away/home)', async () => {
    // Writer stores Over → away_odds_american and Under → home_odds_american.
    // Endpoint must hide that storage convention from consumers.
    const total = {
      jsonodds_id: 'jo-abc',
      market: 'total',
      line: 8.5,
      away_odds_american: -105, // raw column = OVER odds in writer convention
      home_odds_american: -115, // raw column = UNDER odds in writer convention
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [total], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    const body = res.body as { odds: { total: Record<string, unknown> | null } };
    expect(body.odds.total).toEqual({
      market: 'total',
      line: 8.5,
      overOddsAmerican: -105,
      underOddsAmerican: -115,
      upstreamLastUpdated: '2026-05-08T22:00:00Z',
      pollCapturedAt: '2026-05-08T22:00:30Z',
      changedAt: '2026-05-08T22:00:30Z',
      blend: TOTAL_BLEND,
    });
    // Spec: total uses over/under naming exclusively. away/home naming
    // would leak the writer's storage convention.
    expect(body.odds.total).not.toHaveProperty('awayOddsAmerican');
    expect(body.odds.total).not.toHaveProperty('homeOddsAmerican');
  });

  it('returns 200 with all three markets populated when all three rows exist', async () => {
    const moneyline = {
      jsonodds_id: 'jo-abc',
      market: 'moneyline',
      line: null,
      away_odds_american: 145,
      home_odds_american: -180,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    const spread = {
      jsonodds_id: 'jo-abc',
      market: 'spread',
      line: -3.5,
      away_odds_american: -110,
      home_odds_american: -110,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    const total = {
      jsonodds_id: 'jo-abc',
      market: 'total',
      line: 8.5,
      away_odds_american: -105,
      home_odds_american: -115,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [moneyline, spread, total], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const body = res.body as {
      contestId: string;
      jsonoddsId: string;
      odds: Record<string, unknown>;
    };
    expect(body.contestId).toBe('42');
    expect(body.jsonoddsId).toBe('jo-abc');
    expect(body.odds.moneyline).toMatchObject({ market: 'moneyline' });
    expect(body.odds.spread).toMatchObject({ market: 'spread', homeLine: -3.5, awayLine: 3.5 });
    expect(body.odds.total).toMatchObject({ market: 'total', line: 8.5, overOddsAmerican: -105 });
  });

  it('returns 200 with partial-market coverage (missing markets stay null)', async () => {
    const moneyline = {
      jsonodds_id: 'jo-abc',
      market: 'moneyline',
      line: null,
      away_odds_american: 200,
      home_odds_american: -250,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [moneyline], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const body = res.body as { odds: Record<string, unknown> };
    expect(body.odds.moneyline).toMatchObject({ market: 'moneyline' });
    expect(body.odds.spread).toBeNull();
    expect(body.odds.total).toBeNull();
  });

  it('returns 500 when the contests query errors', async () => {
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: null, error: { message: 'db down' } },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '7' }), res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('returns 500 when the current_odds query errors', async () => {
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: null, error: { message: 'odds query failed' } },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '7' }), res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('ignores unknown market values defensively (future market types)', async () => {
    const validMoneyline = {
      jsonodds_id: 'jo-abc',
      market: 'moneyline',
      line: null,
      away_odds_american: 100,
      home_odds_american: -120,
      upstream_last_updated: '2026-05-08T22:00:00Z',
      poll_captured_at: '2026-05-08T22:00:30Z',
      changed_at: '2026-05-08T22:00:30Z',
      ...BLEND_COLUMNS,
    };
    const futureMarket = {
      ...validMoneyline,
      market: 'futures', // hypothetical new market type
    };
    supabaseMock.getSupabase.mockReturnValue(
      makeSupabase({
        contests: { data: { jsonodds_id: 'jo-abc' }, error: null },
        current_odds: { data: [validMoneyline, futureMarket], error: null },
      }),
    );
    const res = makeRes();
    await getCurrentOddsHandler(makeReq({ contestId: '42' }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const body = res.body as { odds: Record<string, unknown> };
    expect(body.odds.moneyline).toMatchObject({ market: 'moneyline' });
    // Unknown market type should not appear in response or crash
    expect(body.odds).not.toHaveProperty('futures');
  });
});
