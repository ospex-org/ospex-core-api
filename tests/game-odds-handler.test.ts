import express from 'express';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLEND_COLUMNS, TEAM_BLEND, TOTAL_BLEND } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';

interface StoredAnswer {
  data: unknown;
  error: { message: string } | null;
}

interface StandIn {
  reads: string[];
  from: (table: string) => Record<string, unknown>;
}

const supabaseMock = vi.hoisted(() => ({ getSupabase: vi.fn() }));
const logMock = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  formatError: String,
}));

vi.mock('../src/lib/supabase.js', () => supabaseMock);
vi.mock('../src/lib/env.js', () => ({ loadConfig: () => ({ network: 'polygon' }) }));
vi.mock('../src/lib/logger.js', () => logMock);

const { getGameOddsHandler } = await import('../src/v1/gameOdds.js');

const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAMPS = {
  upstream_last_updated: '2026-12-09T23:41:12+00:00',
  poll_captured_at: '2026-12-09T23:41:30.412873+00:00',
  changed_at: '2026-12-09T22:58:30.118204+00:00',
  ...BLEND_COLUMNS,
};
const GAME_ROW: StoredAnswer = { data: { jsonodds_id: KEY, match_time: '2026-12-10T01:00:00+00:00' }, error: null };
const NO_GAME_ROW: StoredAnswer = { data: null, error: null };
const NO_ODDS_ROWS: StoredAnswer = { data: [], error: null };
const MADE_UP_FAILURE = { message: 'a made-up database failure' };

let server: Server;
let base = '';

function standIn(answers: Record<string, StoredAnswer>): StandIn {
  const reads: string[] = [];
  return {
    reads,
    from(table: string): Record<string, unknown> {
      reads.push(table);
      const answer = answers[table] ?? NO_GAME_ROW;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: () => Promise.resolve(answer),
        then: (resolve: (value: StoredAnswer) => unknown) => Promise.resolve(answer).then(resolve),
      };
      return builder;
    },
  };
}

function use(answers: Record<string, StoredAnswer>): StandIn {
  const db = standIn(answers);
  supabaseMock.getSupabase.mockReturnValue(db);
  return db;
}

async function call(path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  const app = express();
  app.get('/no-key', (req, res) => getGameOddsHandler(req, res));
  app.get(
    '/empty/:gameId',
    (req, _res, next) => {
      req.params.gameId = '';
      next();
    },
    (req, res) => getGameOddsHandler(req, res),
  );
  app.get('/odds/:gameId', (req, res) => getGameOddsHandler(req, res));
  server = createServer(app);
  server.on('connection', (socket) => socket.unref());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the test app is not listening on a port');
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  setClock('2026-12-09T23:42:00Z');
  supabaseMock.getSupabase.mockReset();
  logMock.logger.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getGameOddsHandler — the key', () => {
  it('refuses a request with no key with 400 and reads nothing, and answers the same game by its key', async () => {
    const refusedDb = use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    const refused = await call('/no-key');
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'gameId is required.', code: 'INVALID_PARAM' });
    expect(refusedDb.reads).toEqual([]);

    use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    expect((await call(`/odds/${KEY}`)).status).toBe(200);
  });

  it('refuses an empty key with 400 and reads nothing, and answers a non-empty one', async () => {
    const refusedDb = use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    const refused = await call('/empty/anything');
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'gameId is required.', code: 'INVALID_PARAM' });
    expect(refusedDb.reads).toEqual([]);

    use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    expect((await call(`/odds/${KEY}`)).status).toBe(200);
  });
});

describe('getGameOddsHandler — the games read', () => {
  it('answers 500 when the games read fails, logs the key, and reads no odds; answers 200 when it succeeds', async () => {
    const failedDb = use({ games: { data: null, error: MADE_UP_FAILURE }, current_odds: NO_ODDS_ROWS });
    const failed = await call(`/odds/${KEY}`);
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'Failed to fetch game.', code: 'INTERNAL_ERROR' });
    expect(failedDb.reads).toEqual(['games']);
    expect(logMock.logger.error).toHaveBeenCalledWith(
      { err: 'a made-up database failure', gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'game odds: games query failed',
    );

    const servedDb = use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    expect((await call(`/odds/${KEY}`)).status).toBe(200);
    expect(servedDb.reads).toEqual(['games', 'current_odds']);
  });

  it('answers 404 with the key when no games row holds it, and reads no odds; answers 200 when one does', async () => {
    const missingDb = use({ games: NO_GAME_ROW, current_odds: NO_ODDS_ROWS });
    const missing = await call(`/odds/${KEY}`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: 'Game not found: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      code: 'NOT_FOUND',
    });
    expect(missingDb.reads).toEqual(['games']);

    use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    expect((await call(`/odds/${KEY}`)).status).toBe(200);
  });
});

describe('getGameOddsHandler — the odds read', () => {
  it('answers 500 when the odds read fails and logs the key; answers 200 when it succeeds', async () => {
    use({ games: GAME_ROW, current_odds: { data: null, error: MADE_UP_FAILURE } });
    const failed = await call(`/odds/${KEY}`);
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'Failed to fetch odds.', code: 'INTERNAL_ERROR' });
    expect(logMock.logger.error).toHaveBeenCalledWith(
      { err: 'a made-up database failure', gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'game odds: current_odds query failed',
    );

    use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    expect((await call(`/odds/${KEY}`)).status).toBe(200);
  });

  it('answers a known game with no odds rows with three null markets', async () => {
    use({ games: GAME_ROW, current_odds: NO_ODDS_ROWS });
    const answer = await call(`/odds/${KEY}`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: { moneyline: null, spread: null, total: null },
    });
  });

  it('places each row under its own market whatever their order, and skips a market it does not know', async () => {
    use({
      games: GAME_ROW,
      current_odds: {
        data: [
          { market: 'total', line: 224.5, away_odds_american: -115, home_odds_american: -105, ...STAMPS },
          { market: 'futures', line: null, away_odds_american: 400, home_odds_american: -600, ...STAMPS },
          { market: 'spread', line: -3.5, away_odds_american: -105, home_odds_american: -115, ...STAMPS },
          { market: 'moneyline', line: null, away_odds_american: 130, home_odds_american: -150, ...STAMPS },
        ],
        error: null,
      },
    });
    const answer = await call(`/odds/${KEY}`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T22:58:30.118204+00:00',
          blend: TEAM_BLEND,
          market: 'moneyline',
          awayOddsAmerican: 130,
          homeOddsAmerican: -150,
        },
        spread: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T22:58:30.118204+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: 3.5,
          homeLine: -3.5,
          awayOddsAmerican: -105,
          homeOddsAmerican: -115,
        },
        total: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T22:58:30.118204+00:00',
          blend: TOTAL_BLEND,
          market: 'total',
          line: 224.5,
          overOddsAmerican: -115,
          underOddsAmerican: -105,
        },
      },
    });
  });
});
