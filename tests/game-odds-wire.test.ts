import { createServer, type Server } from 'node:http';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/lib/env.js';
import {
  applyFilters,
  applyPage,
  expectReached,
  startFakePostgrest,
  type CapturedRequest,
  type FakePostgrest,
  type FakeReply,
} from './helpers/fakePostgrest.js';
import { tableOf } from './helpers/mcpBook.js';
import { BLEND_COLUMNS, HELD_BACK_TEAM_BLEND, HELD_BACK_TOTAL_BLEND, ONE_FEED_COLUMNS, TEAM_BLEND, TOTAL_BLEND } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';

type Row = Record<string, unknown>;
type Tables = Record<string, readonly Row[]>;
type Failure = (request: CapturedRequest) => FakeReply | undefined;
type ReadAs = (request: CapturedRequest) => CapturedRequest;

interface Stamps {
  upstream: string;
  polled: string;
  changed: string;
}

interface Running {
  url: string;
  fake: FakePostgrest;
  unplanted: string[];
}

interface Prices {
  line: number | null;
  away: number | null;
  home: number | null;
}

interface Answer {
  status: number;
  body: unknown;
  headers: Headers;
}

const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY_AMOY_ONLY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const KEY_UNKNOWN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY_SPACED = 'Café Key 7';
const KEY_WITH_QUERY_SYNTAX = `${KEY_A},network.eq.amoy`;
const NUL = '\u0000';
const TILDE = '~';
const KEY_A_NULL_LETTERS = `${KEY_A}${NUL}xy`;
const REACHED_THE_LOOKUP = 'a key holding a null character reached the lookup';
const GAMES_SET_NUMBER = '105';
const SLUG_A = 'bos-mil-2026-12-09';
const THIRD_FEED_ID = 'third-feed-made-up-id';
const UNPLANTED = 'selected columns that no planted row names';
const CLOCK = '2026-12-09T23:42:00.000Z';
const FIRST_ADDRESS = '198.18.0.1';
const SECOND_ADDRESS = '198.18.0.2';
const THIRD_ADDRESS = '198.18.0.3';
const READ_LIMIT = 600;
const LIMITER_CASE_MS = 60_000;
const FIRST_IMPORT_MS = 60_000;

const GAMES_READ_COLUMNS = ['jsonodds_id', 'match_time'];
const ODDS_READ_COLUMNS = [
  'away_odds_american',
  'away_p_market',
  'away_p_novig',
  'changed_at',
  'home_odds_american',
  'home_p_market',
  'home_p_novig',
  'jsonodds_id',
  'line',
  'market',
  'no_number_reason',
  'poll_captured_at',
  'source',
  'sources_at_line',
  'sources_counted',
  'upstream_last_updated',
];
const FILTERED_READ_PARAMS = ['jsonodds_id', 'network', 'select'];

const MADE_UP_FAILURE: FakeReply = {
  status: 500,
  body: { message: 'a made-up database failure', code: 'XX000' },
};

const NOT_PLANTED: FakeReply = {
  status: 400,
  body: { message: 'a selected column is not planted', code: '42703' },
};

const NOT_FOUND = (key: string): { error: string; code: string } => ({
  error: `Game not found: ${key}`,
  code: 'NOT_FOUND',
});

const BASE_CONFIG: Config = {
  port: 0,
  nodeEnv: 'test',
  network: 'polygon',
  chainId: 137,
  supabaseUrl: 'http://127.0.0.1:9',
  supabaseServiceRoleKey: 'a-made-up-key',
  redactHiddenPublic: true,
  streamChallengeTtlSec: 60,
  streamTokenTtlSec: 3600,
  ownStateSnapshotMaxCommitments: 1000,
  benchmarkHeadlineBasis: 'marginAdjusted.gameLevel',
  benchmarkStandingsWindowDays: 30,
  benchmarkStatsMaxAgeSeconds: 60,
  mcpTakeLinkBaseUrl: 'https://example.invalid',
};

const A_MONEYLINE: Stamps = {
  upstream: '2026-12-09T23:41:12+00:00',
  polled: '2026-12-09T23:41:30.412873+00:00',
  changed: '2026-12-09T22:58:30.118204+00:00',
};
const A_SPREAD: Stamps = {
  upstream: '2026-12-09T23:41:12+00:00',
  polled: '2026-12-09T23:41:30.412873+00:00',
  changed: '2026-12-09T21:12:00.604310+00:00',
};
const A_TOTAL: Stamps = {
  upstream: '2026-12-09T23:41:12+00:00',
  polled: '2026-12-09T23:41:30.412873+00:00',
  changed: '2026-12-09T23:05:30.990001+00:00',
};
const B_STAMPS: Stamps = {
  upstream: '2026-12-09T23:40:00+00:00',
  polled: '2026-12-09T23:40:30.000001+00:00',
  changed: '2026-12-09T20:00:00.000002+00:00',
};
const AMOY_STAMPS: Stamps = {
  upstream: '2026-12-09T22:00:00+00:00',
  polled: '2026-12-09T22:00:30+00:00',
  changed: '2026-12-09T21:00:00+00:00',
};

const TEAMS: readonly Row[] = [
  { id: 'team-mil', name: 'Milwaukee Bucks', abbrev: 'MIL' },
  { id: 'team-bos', name: 'Boston Celtics', abbrev: 'BOS' },
  { id: 'team-den', name: 'Denver Nuggets', abbrev: 'DEN' },
  { id: 'team-lal', name: 'Los Angeles Lakers', abbrev: 'LAL' },
];

function gameRow(network: string, key: string, over: Row = {}): Row {
  return {
    network,
    jsonodds_id: key,
    sportspage_id: 'seat-2-made-up-id',
    rundown_id: THIRD_FEED_ID,
    sport: 'nba',
    match_time: '2026-12-10T01:00:00+00:00',
    earliest_match_time: '2026-12-10T01:00:00+00:00',
    rundown_match_time: null,
    sportspage_match_time: null,
    status: 'upcoming',
    home_team_id: 'team-mil',
    away_team_id: 'team-bos',
    has_odds: true,
    contest_created: false,
    contest_id: null,
    slug: SLUG_A,
    home_probable_pitcher: null,
    away_probable_pitcher: null,
    ...over,
  };
}

function oddsRow(network: string, key: string, market: string, prices: Prices, stamps: Stamps, blend: Row = BLEND_COLUMNS): Row {
  return {
    network,
    jsonodds_id: key,
    market,
    line: prices.line,
    away_odds_american: prices.away,
    home_odds_american: prices.home,
    upstream_last_updated: stamps.upstream,
    poll_captured_at: stamps.polled,
    changed_at: stamps.changed,
    ...blend,
  };
}

const GAME_B: Row = gameRow('polygon', KEY_B, {
  slug: 'lal-den-2026-12-09',
  home_team_id: 'team-den',
  away_team_id: 'team-lal',
  match_time: '2026-12-10T03:00:00+00:00',
  earliest_match_time: '2026-12-10T03:00:00+00:00',
});

const BOOK: Tables = {
  games: [
    gameRow('polygon', KEY_A),
    GAME_B,
    gameRow('amoy', KEY_A),
    gameRow('amoy', KEY_AMOY_ONLY, { slug: 'nyk-bkn-2026-12-09' }),
  ],
  current_odds: [
    oddsRow('polygon', KEY_A, 'moneyline', { line: null, away: 130, home: -150 }, A_MONEYLINE),
    oddsRow('polygon', KEY_A, 'spread', { line: -3.5, away: -110, home: -110 }, A_SPREAD),
    oddsRow('polygon', KEY_A, 'total', { line: 224.5, away: -115, home: -105 }, A_TOTAL),
    oddsRow('polygon', KEY_B, 'moneyline', { line: null, away: 130, home: -150 }, B_STAMPS),
    oddsRow('polygon', KEY_B, 'spread', { line: -3.5, away: -105, home: -115 }, B_STAMPS),
    oddsRow('polygon', KEY_B, 'total', { line: 224.5, away: -115, home: -105 }, B_STAMPS),
    oddsRow('amoy', KEY_A, 'moneyline', { line: null, away: 170, home: -200 }, AMOY_STAMPS),
    oddsRow('amoy', KEY_A, 'spread', { line: -5.5, away: -108, home: -112 }, AMOY_STAMPS),
    oddsRow('amoy', KEY_A, 'total', { line: 230.5, away: -120, home: 100 }, AMOY_STAMPS),
    oddsRow('amoy', KEY_AMOY_ONLY, 'moneyline', { line: null, away: 120, home: -140 }, AMOY_STAMPS),
  ],
  contests: [{ network: 'polygon', contest_id: 105, jsonodds_id: KEY_A }],
  teams: TEAMS,
};

const ODDS_A = {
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
      changedAt: '2026-12-09T21:12:00.604310+00:00',
      blend: TEAM_BLEND,
      market: 'spread',
      awayLine: 3.5,
      homeLine: -3.5,
      awayOddsAmerican: -110,
      homeOddsAmerican: -110,
    },
    total: {
      upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
      pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
      changedAt: '2026-12-09T23:05:30.990001+00:00',
      blend: TOTAL_BLEND,
      market: 'total',
      line: 224.5,
      overOddsAmerican: -115,
      underOddsAmerican: -105,
    },
  },
};

const ODDS_B = {
  gameId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  odds: {
    moneyline: {
      upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
      pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
      changedAt: '2026-12-09T20:00:00.000002+00:00',
      blend: TEAM_BLEND,
      market: 'moneyline',
      awayOddsAmerican: 130,
      homeOddsAmerican: -150,
    },
    spread: {
      upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
      pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
      changedAt: '2026-12-09T20:00:00.000002+00:00',
      blend: TEAM_BLEND,
      market: 'spread',
      awayLine: 3.5,
      homeLine: -3.5,
      awayOddsAmerican: -105,
      homeOddsAmerican: -115,
    },
    total: {
      upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
      pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
      changedAt: '2026-12-09T20:00:00.000002+00:00',
      blend: TOTAL_BLEND,
      market: 'total',
      line: 224.5,
      overOddsAmerican: -115,
      underOddsAmerican: -105,
    },
  },
};

const HELD_MONEYLINE = {
  upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
  pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
  changedAt: '2026-12-09T20:00:00.000002+00:00',
  blend: TEAM_BLEND,
  market: 'moneyline',
  awayOddsAmerican: 110,
  homeOddsAmerican: -130,
};

const servers: Server[] = [];
const fakes: FakePostgrest[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Answers a read as the database would: the planted rows its filters and page
 * select, each with exactly the selected columns and no other. A selected
 * column that a planted row of that table does not name is added to
 * `unplanted` and answered with an error, so no value is ever made up.
 */
function answerRead(tables: Tables, request: CapturedRequest, unplanted: string[]): FakeReply {
  const table = tableOf(request);
  const planted = tables[table] ?? [];
  const columns = selectedColumns(request);
  const missing = columns.filter((column) => planted.some((row) => !(column in row)));
  if (missing.length > 0) {
    unplanted.push(...missing.map((column) => `${table}.${column}`));
    return NOT_PLANTED;
  }
  const filtered = applyFilters(planted, request.params);
  const page = applyPage(filtered, request.params)
    .filter(isRecord)
    .map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
  const prefer = request.headers['prefer'];
  if (typeof prefer === 'string' && prefer.includes('count=exact')) {
    const range = page.length === 0 ? '*' : `0-${String(page.length - 1)}`;
    return { body: page, contentRange: `${range}/${String(filtered.length)}` };
  }
  return { body: page };
}

const asSent: ReadAs = (request) => request;

/**
 * Reads each request with every value cut at its first `mark`. Live, a real
 * key followed by a null and letters was answered with the real key's row;
 * `cutAt(NUL)` answers that key the same way, so its 404 here cannot come from
 * this stand-in failing to match it.
 */
function cutAt(mark: string): ReadAs {
  return (request) => {
    const params = new URLSearchParams();
    for (const [name, value] of request.params) params.append(name, value.split(mark)[0] ?? '');
    return { ...request, params };
  };
}

async function startApp(tables: Tables, failure?: Failure, readAs: ReadAs = asSent): Promise<Running> {
  const unplanted: string[] = [];
  const fake = await startFakePostgrest(
    (request) => failure?.(request) ?? answerRead(tables, readAs(request), unplanted),
  );
  fakes.push(fake);
  const config: Config = { ...BASE_CONFIG, supabaseUrl: fake.url };
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
  vi.resetModules();
  vi.doMock('../src/lib/env.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/lib/env.js')>()),
    loadConfig: () => config,
  }));
  vi.doMock('../src/lib/logger.js', () => ({ logger: log, formatError: String }));
  const { buildApp } = await import('../src/app.js');
  const server = createServer(buildApp(config));
  server.on('connection', (socket) => socket.unref());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  server.unref();
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the app is not listening on a port');
  return { url: `http://127.0.0.1:${String(address.port)}`, fake, unplanted };
}

/**
 * Reads one path from the app, and fails the test, naming the columns, if any
 * read behind it selected a column that no planted row names.
 */
async function read(running: Running, path: string, forwardedFor?: string): Promise<Answer> {
  const init: RequestInit = forwardedFor === undefined ? {} : { headers: { 'x-forwarded-for': forwardedFor } };
  const response = await fetch(`${running.url}${path}`, init);
  const answer = { status: response.status, body: await response.json(), headers: response.headers };
  expect(running.unplanted, UNPLANTED).toEqual([]);
  return answer;
}

function oneMarket(market: string, prices: Prices, stamps: Stamps): Tables {
  return {
    games: [gameRow('polygon', KEY_A)],
    current_odds: [oddsRow('polygon', KEY_A, market, prices, stamps)],
  };
}

function totalWithLine(line: number | null): Tables {
  return oneMarket('total', { line, away: -105, home: -115 }, A_TOTAL);
}

function bothGames(market: string, pricesA: Prices, pricesB: Prices): Tables {
  return {
    games: [gameRow('polygon', KEY_A), GAME_B],
    current_odds: [
      oddsRow('polygon', KEY_A, market, pricesA, A_MONEYLINE),
      oddsRow('polygon', KEY_B, market, pricesB, B_STAMPS),
    ],
  };
}

function expectedTotal(line: number | null): Row {
  return {
    gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    odds: {
      moneyline: null,
      spread: null,
      total: {
        upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
        pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
        changedAt: '2026-12-09T23:05:30.990001+00:00',
        blend: TOTAL_BLEND,
        market: 'total',
        line,
        overOddsAmerican: -105,
        underOddsAmerican: -115,
      },
    },
  };
}

function oddsPath(key: string): string {
  return `/v1/games/${encodeURIComponent(key)}/odds`;
}

function detailPath(key: string): string {
  return `/v1/games/${encodeURIComponent(key)}`;
}

function selectedColumns(request: CapturedRequest | undefined): string[] {
  return (request?.params.get('select') ?? '')
    .split(',')
    .map((column) => column.trim())
    .filter((column) => column !== '')
    .sort();
}

function expectFilteredRead(
  request: CapturedRequest | undefined,
  table: string,
  key: string,
  columns: readonly string[],
): void {
  expect(request?.method).toBe('GET');
  expect(request?.path).toBe(`/rest/v1/${table}`);
  expect([...(request?.params.keys() ?? [])].sort()).toEqual(FILTERED_READ_PARAMS);
  expect(request?.params.getAll('network')).toEqual(['eq.polygon']);
  expect(request?.params.getAll('jsonodds_id')).toEqual([`eq.${key}`]);
  expect(selectedColumns(request)).toEqual(columns);
}

/**
 * The acceptance beside a 404: the same key, held by a games row on this
 * network with one odds row of its own, is answered 200 with that row's
 * numbers on the odds route, and 200 on the detail route.
 */
async function expectHeldKeyAnswered(key: string): Promise<void> {
  const held = await startApp({
    ...BOOK,
    games: [...(BOOK['games'] ?? []), gameRow('polygon', key)],
    current_odds: [
      ...(BOOK['current_odds'] ?? []),
      oddsRow('polygon', key, 'moneyline', { line: null, away: 110, home: -130 }, B_STAMPS),
    ],
  });
  const odds = await read(held, oddsPath(key));
  expect(odds.status).toBe(200);
  expect(odds.body).toEqual({ gameId: key, odds: { moneyline: HELD_MONEYLINE, spread: null, total: null } });
  expect((await read(held, detailPath(key))).status).toBe(200);
}

/**
 * Sends the stand-in the read that `request` sent for `from`, for `to` instead,
 * and returns the rows it answers: what the stand-in does with a key the app
 * may never send it.
 */
async function askStandIn(
  running: Running,
  request: CapturedRequest | undefined,
  from: string,
  to: string,
): Promise<unknown> {
  const params = new URLSearchParams();
  for (const [name, value] of request?.params ?? []) params.append(name, value === `eq.${from}` ? `eq.${to}` : value);
  const response = await fetch(`${running.fake.url}${request?.path ?? ''}?${params.toString()}`);
  return response.json();
}

function sentWholeKey(request: CapturedRequest | undefined, key: string): boolean {
  return [...(request?.params.values() ?? [])].includes(`eq.${key}`);
}

beforeAll(async () => {
  await import('../src/app.js');
  vi.resetModules();
}, FIRST_IMPORT_MS);

beforeEach(() => setClock(CLOCK));

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fake of fakes.splice(0)) await fake.close();
  vi.doUnmock('../src/lib/env.js');
  vi.doUnmock('../src/lib/logger.js');
  vi.resetModules();
});

describe('GET /v1/games/:gameId/odds — whose numbers it serves', () => {
  it("serves a known game's numbers exactly as stored, from one games read and one odds read on this network", async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expectReached(running.fake, 2);
    expect(running.fake.tables()).toEqual(['games', 'current_odds']);
    expectFilteredRead(running.fake.requests[0], 'games', KEY_A, GAMES_READ_COLUMNS);
    expectFilteredRead(running.fake.requests[1], 'current_odds', KEY_A, ODDS_READ_COLUMNS);
    expect(answer.body).toEqual(ODDS_A);
  });

  it("serves another game's numbers as that game's", async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(KEY_B));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(ODDS_B);
  });

  it('answers 404 for a key held only on the other network, and 200 once this network holds it', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(KEY_AMOY_ONLY));
    expect(answer.status).toBe(404);
    expect(answer.body).toEqual(NOT_FOUND('cccccccc-cccc-4ccc-8ccc-cccccccccccc'));
    await expectHeldKeyAnswered(KEY_AMOY_ONLY);
  });

  it("answers 404 for a games-set number linked to a game's contest and never reads contests, and 200 once a row holds that exact key", async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(GAMES_SET_NUMBER));
    expect(answer.status).toBe(404);
    expect(answer.body).toEqual(NOT_FOUND('105'));
    expectReached(running.fake);
    expect(running.fake.tables()).toEqual(['games']);
    await expectHeldKeyAnswered(GAMES_SET_NUMBER);
  });

  it("answers 404 for a game's slug, and 200 once a row holds that exact key", async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(SLUG_A));
    expect(answer.status).toBe(404);
    expect(answer.body).toEqual(NOT_FOUND('bos-mil-2026-12-09'));
    await expectHeldKeyAnswered(SLUG_A);
  });

  it('answers 404 for an unknown key, and 200 for a known one', async () => {
    const running = await startApp(BOOK);
    const unknown = await read(running, oddsPath(KEY_UNKNOWN));
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual(NOT_FOUND('dddddddd-dddd-4ddd-8ddd-dddddddddddd'));
    const known = await read(running, oddsPath(KEY_A));
    expect(known.status).toBe(200);
    expect(known.body).toEqual(ODDS_A);
  });

  it('sends a key holding query syntax as one literal value and answers 404, and 200 once a row holds that exact key', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(KEY_WITH_QUERY_SYNTAX));
    expect(answer.status).toBe(404);
    expect(answer.body).toEqual(NOT_FOUND('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa,network.eq.amoy'));
    expectReached(running.fake);
    expect(running.fake.tables()).toEqual(['games']);
    expect(running.fake.requests[0]?.params.getAll('jsonodds_id')).toEqual([
      'eq.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa,network.eq.amoy',
    ]);
    expect(running.fake.requests[0]?.params.getAll('network')).toEqual(['eq.polygon']);
    await expectHeldKeyAnswered(KEY_WITH_QUERY_SYNTAX);
  });

  it('answers 404 on both routes for an absent key with a space and a non-ASCII letter, and 200 once a row holds that exact key', async () => {
    const absent = await startApp(BOOK);
    const absentOdds = await read(absent, oddsPath(KEY_SPACED));
    expect(absentOdds.status).toBe(404);
    expect(absentOdds.body).toEqual(NOT_FOUND('Café Key 7'));
    expect(absent.fake.requests[0]?.params.getAll('jsonodds_id')).toEqual(['eq.Café Key 7']);
    expect((await read(absent, detailPath(KEY_SPACED))).status).toBe(404);
    await expectHeldKeyAnswered(KEY_SPACED);
  });

  it('answers the same status on the detail route as on the odds route, for every key', async () => {
    const running = await startApp(BOOK);
    const expected: ReadonlyArray<[string, number]> = [
      [KEY_A, 200],
      [KEY_B, 200],
      [KEY_AMOY_ONLY, 404],
      [GAMES_SET_NUMBER, 404],
      [SLUG_A, 404],
      [KEY_UNKNOWN, 404],
      [KEY_WITH_QUERY_SYNTAX, 404],
      [KEY_SPACED, 404],
    ];
    for (const [key, status] of expected) {
      expect([key, (await read(running, oddsPath(key))).status]).toEqual([key, status]);
      expect([key, (await read(running, detailPath(key))).status]).toEqual([key, status]);
    }
  });
});

describe('GET /v1/games/:gameId and /odds — a key answers only for itself', () => {
  it('answers 404 on both routes for a real key followed by an encoded null and letters, and reads nothing for it', async () => {
    const running = await startApp(BOOK, undefined, cutAt(NUL));
    const detail = await read(running, '/v1/games/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%00xy');
    expect(detail.status).toBe(404);
    expect(detail.body).toEqual(NOT_FOUND('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\u0000xy'));
    const odds = await read(running, '/v1/games/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%00xy/odds');
    expect(odds.status).toBe(404);
    expect(odds.body).toEqual(NOT_FOUND('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\u0000xy'));
    expect(running.fake.tables(), REACHED_THE_LOOKUP).toEqual([]);

    const real = await read(running, oddsPath(KEY_A));
    expect(real.status).toBe(200);
    expect(real.body).toEqual(ODDS_A);
    expect((await read(running, detailPath(KEY_A))).status).toBe(200);

    // The stand-in, asked directly, answers that key with the real game's row, as the live system did.
    const asked = running.fake.requests[0];
    const handed = await askStandIn(running, asked, KEY_A, KEY_A_NULL_LETTERS);
    expect(handed).toHaveLength(1);
    expect(handed).toEqual(await askStandIn(running, asked, KEY_A, KEY_A));
  });

  it('answers 404 on both routes for every key holding a null character, wherever it sits, and reads nothing for any of them', async () => {
    const running = await startApp(BOOK, undefined, cutAt(NUL));
    const keys = [
      `${KEY_A}${NUL}`,
      `${KEY_A}${NUL}${NUL}zz`,
      `${KEY_A}${NUL}${KEY_B}`,
      `${KEY_B}${NUL}xy`,
      `${KEY_A.slice(0, 8)}${NUL}${KEY_A.slice(8)}`,
      `${NUL}${KEY_A}`,
    ];
    for (const key of keys) {
      const detail = await read(running, detailPath(key));
      expect([key, detail.status, detail.body]).toEqual([key, 404, NOT_FOUND(key)]);
      const odds = await read(running, oddsPath(key));
      expect([key, odds.status, odds.body]).toEqual([key, 404, NOT_FOUND(key)]);
    }
    expect(running.fake.tables(), REACHED_THE_LOOKUP).toEqual([]);

    const real = await read(running, oddsPath(KEY_B));
    expect(real.status).toBe(200);
    expect(real.body).toEqual(ODDS_B);
    expect((await read(running, detailPath(KEY_B))).status).toBe(200);
  });

  it("answers 404 on both routes when the database hands back another key's row, and 200 for the key that row holds", async () => {
    const running = await startApp(BOOK, undefined, cutAt(TILDE));
    const real = await read(running, oddsPath(KEY_A));
    expect(real.status).toBe(200);
    expect(real.body).toEqual(ODDS_A);
    expect((await read(running, detailPath(KEY_A))).status).toBe(200);
    expect((await read(running, oddsPath(KEY_B))).status).toBe(200);
    expect((await read(running, detailPath(KEY_B))).status).toBe(200);
    const asked = running.fake.requests[0];

    const aliases: ReadonlyArray<[string, string]> = [
      [`${KEY_A}${TILDE}xy`, KEY_A],
      [`${KEY_A}${TILDE}`, KEY_A],
      [`${KEY_A}${TILDE}${KEY_B}`, KEY_A],
      [`${KEY_B}${TILDE}xy`, KEY_B],
    ];
    for (const [key, holder] of aliases) {
      const reads = running.fake.requests.length;
      const detail = await read(running, detailPath(key));
      expect([key, detail.status, detail.body]).toEqual([key, 404, NOT_FOUND(key)]);
      const odds = await read(running, oddsPath(key));
      expect([key, odds.status, odds.body]).toEqual([key, 404, NOT_FOUND(key)]);

      // Each route read the games row once, with the whole key, and read no odds after it.
      const sent = running.fake.requests.slice(reads);
      expect([key, running.fake.tables().slice(reads)]).toEqual([key, ['games', 'games']]);
      expect([key, sent.map((request) => sentWholeKey(request, key))]).toEqual([key, [true, true]]);

      // What the stand-in handed back for that key is the row of the real game it starts with.
      const handed = await askStandIn(running, asked, KEY_A, key);
      expect([key, handed]).toEqual([key, await askStandIn(running, asked, KEY_A, holder)]);
      expect(handed).toHaveLength(1);
    }
  });

  it('still answers 404 on both routes for an unknown key, a number, a key with query syntax, an encoded slash and a bare null, and 200 for a real key alone', async () => {
    const running = await startApp(BOOK, undefined, cutAt(NUL));
    const expected: ReadonlyArray<[string, string, number]> = [
      ['/v1/games/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 200],
      ['/v1/games/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 200],
      ['/v1/games/dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 404],
      ['/v1/games/105', '105', 404],
      [
        '/v1/games/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%2Cnetwork.eq.amoy',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa,network.eq.amoy',
        404,
      ],
      ['/v1/games/%2F', '/', 404],
      ['/v1/games/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%2Fxy', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/xy', 404],
      ['/v1/games/%00', '\u0000', 404],
    ];
    for (const [path, key, status] of expected) {
      for (const route of [path, `${path}/odds`]) {
        const answer = await read(running, route);
        const body = status === 200 ? expect.objectContaining({ gameId: key }) : NOT_FOUND(key);
        expect([route, answer.status, answer.body]).toEqual([route, status, body]);
      }
    }
  });
});

describe('GET /v1/games/:gameId/odds — each number on its own side', () => {
  it('serves home and away, over and under, and the spread sign each from its own stored value', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, oddsPath(KEY_B));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      odds: {
        moneyline: { awayOddsAmerican: 130, homeOddsAmerican: -150 },
        spread: { homeLine: -3.5, awayLine: 3.5, awayOddsAmerican: -105, homeOddsAmerican: -115 },
        total: { line: 224.5, overOddsAmerican: -115, underOddsAmerican: -105 },
      },
    });
  });

  it('serves a home underdog spread with the home line positive and the away line negative', async () => {
    const running = await startApp(oneMarket('spread', { line: 3.5, away: -125, home: 105 }, A_SPREAD));
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: null,
        spread: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T21:12:00.604310+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: -3.5,
          homeLine: 3.5,
          awayOddsAmerican: -125,
          homeOddsAmerican: 105,
        },
        total: null,
      },
    });
  });

  it("serves a pick'em spread with both lines zero", async () => {
    const running = await startApp(oneMarket('spread', { line: 0, away: -108, home: -112 }, A_SPREAD));
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: null,
        spread: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T21:12:00.604310+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: 0,
          homeLine: 0,
          awayOddsAmerican: -108,
          homeOddsAmerican: -112,
        },
        total: null,
      },
    });
  });
});

describe('GET /v1/games/:gameId/odds — a number made from several bookmakers', () => {
  const blend = (over: Row): Row => ({ ...ONE_FEED_COLUMNS, source: 'ospex_blend', ...over });
  const facts = { sources_at_line: 5, sources_counted: 3 };

  it('serves both chances to the last stored place, each on its own side, and the two counts', async () => {
    const team = { away_p_novig: 0.3221585756, home_p_novig: 0.6778414244, away_p_market: 0.3447204969, home_p_market: 0.7004033457, ...facts };
    const total = { away_p_novig: 0.4891304348, home_p_novig: 0.5108695652, away_p_market: 0.5116959064, home_p_market: 0.5334350368, ...facts };
    const running = await startApp({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'moneyline', { line: null, away: 190, home: -234 }, A_MONEYLINE, blend(team)),
        oddsRow('polygon', KEY_A, 'spread', { line: -1.5, away: 190, home: -234 }, A_SPREAD, blend(team)),
        oddsRow('polygon', KEY_A, 'total', { line: 6, away: -105, home: -115 }, A_TOTAL, blend(total)),
      ],
    });
    const answer = await read(running, oddsPath(KEY_A));
    const served = { awayFairProbability: 0.3221585756, homeFairProbability: 0.6778414244, awayMarketProbability: 0.3447204969, homeMarketProbability: 0.7004033457 };
    const counts = { sourcesAtLine: 5, sourcesCounted: 3, noNumberReason: null };
    const { moneyline, spread, total: overUnder } = (answer.body as { odds: Record<string, Row> }).odds;
    expect(moneyline?.['blend']).toEqual({ ...served, ...counts });
    expect(spread?.['blend']).toEqual({ ...served, ...counts });
    expect(overUnder).toMatchObject({ line: 6, overOddsAmerican: -105, underOddsAmerican: -115 });
    expect(overUnder?.['blend']).toEqual({
      overFairProbability: 0.4891304348,
      underFairProbability: 0.5108695652,
      overMarketProbability: 0.5116959064,
      underMarketProbability: 0.5334350368,
      ...counts,
    });
  });

  it('serves a market without a number with its reason and no price, beside a market that has one', async () => {
    const none = { sources_at_line: 2, sources_counted: 0, no_number_reason: 'too few at one line' };
    const even = { away_p_novig: 0.5, home_p_novig: 0.5, away_p_market: 0.5238095238, home_p_market: 0.5238095238, ...facts };
    const running = await startApp({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'spread', { line: null, away: null, home: null }, A_SPREAD, blend(none)),
        oddsRow('polygon', KEY_A, 'total', { line: 5.5, away: -110, home: -110 }, A_TOTAL, blend(even)),
      ],
    });
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.body).toMatchObject({
      odds: {
        moneyline: null,
        spread: {
          awayLine: null,
          homeLine: null,
          awayOddsAmerican: null,
          homeOddsAmerican: null,
          blend: {
            awayFairProbability: null,
            homeFairProbability: null,
            awayMarketProbability: null,
            homeMarketProbability: null,
            sourcesAtLine: 2,
            sourcesCounted: 0,
            noNumberReason: 'too few at one line',
          },
        },
        total: { line: 5.5, overOddsAmerican: -110, underOddsAmerican: -110, blend: { overFairProbability: 0.5, sourcesCounted: 3, noNumberReason: null } },
      },
    });
  });
});

describe('GET /v1/games/:gameId/odds — the age of the newest read', () => {
  const [LAST_MOMENT, TOO_OLD, LAST_BEFORE_THE_START, AT_THE_START] = [
    '2026-12-09T23:44:36.412Z',
    '2026-12-09T23:44:36.413Z',
    '2026-12-10T00:59:59.999Z',
    '2026-12-10T01:00:00.000Z',
  ];
  const { moneyline, spread, total } = ODDS_A.odds;
  const HELD_BACK = {
    moneyline: { ...moneyline, awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND },
    spread: { ...spread, awayLine: null, homeLine: null, awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND },
    total: { ...total, line: null, overOddsAmerican: null, underOddsAmerican: null, blend: HELD_BACK_TOTAL_BLEND },
  };

  it('serves the numbers for 186 seconds, then the reason and the time of that read, and the stored numbers again from the start', async () => {
    const running = await startApp(BOOK);
    const seen: unknown[] = [];
    for (const moment of [LAST_MOMENT, TOO_OLD, LAST_BEFORE_THE_START, AT_THE_START]) {
      setClock(moment);
      seen.push((await read(running, oddsPath(KEY_A))).body);
    }
    const heldBack = { gameId: KEY_A, odds: HELD_BACK };
    expect(seen).toEqual([ODDS_A, heldBack, heldBack, ODDS_A]);
  });

  it('holds back the market whose read is old and no other, and gives the number of the next read', async () => {
    const later = { ...A_TOTAL, polled: '2026-12-09T23:44:30.000000+00:00' };
    const tables = (stamps: Stamps): Tables => ({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'spread', { line: -3.5, away: -110, home: -110 }, stamps),
        oddsRow('polygon', KEY_A, 'total', { line: 224.5, away: -115, home: -105 }, later),
      ],
    });
    setClock(TOO_OLD);
    const fresh = { ...total, pollCapturedAt: later.polled };
    const old = await read(await startApp(tables(A_SPREAD)), oddsPath(KEY_A));
    expect(old.body).toEqual({ gameId: KEY_A, odds: { moneyline: null, spread: HELD_BACK.spread, total: fresh } });
    const next = await read(await startApp(tables({ ...A_SPREAD, polled: later.polled })), oddsPath(KEY_A));
    expect(next.body).toEqual({ gameId: KEY_A, odds: { moneyline: null, spread: { ...spread, pollCapturedAt: later.polled }, total: fresh } });
  });
});

describe("GET /v1/games/:gameId/odds — one feed's price", () => {
  it('is not served: its market is null, beside a market with a number made from several bookmakers', async () => {
    const running = await startApp({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'moneyline', { line: null, away: 130, home: -150 }, A_MONEYLINE, ONE_FEED_COLUMNS),
        oddsRow('polygon', KEY_A, 'spread', { line: -3.5, away: -110, home: -110 }, A_SPREAD),
        oddsRow('polygon', KEY_A, 'total', { line: 224.5, away: -115, home: -105 }, A_TOTAL, ONE_FEED_COLUMNS),
      ],
    });
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: KEY_A,
      odds: { moneyline: null, spread: ODDS_A.odds.spread, total: null },
    });
  });
});

describe('GET /v1/games/:gameId/odds — missing numbers and failed reads', () => {
  it("serves a part-filled game's stored nulls as null, and a market with no row as null", async () => {
    const running = await startApp({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'moneyline', { line: null, away: 130, home: -150 }, A_MONEYLINE),
        oddsRow('polygon', KEY_A, 'spread', { line: null, away: null, home: null }, A_SPREAD),
      ],
    });
    const answer = await read(running, oddsPath(KEY_A));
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
          changedAt: '2026-12-09T21:12:00.604310+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: null,
          homeLine: null,
          awayOddsAmerican: null,
          homeOddsAmerican: null,
        },
        total: null,
      },
    });
  });

  it('answers a known game with no odds rows with three null markets', async () => {
    const running = await startApp({ games: [gameRow('polygon', KEY_A)], current_odds: [] });
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: { moneyline: null, spread: null, total: null },
    });
  });

  it('serves a spread with no stored line with both lines null and its prices as stored', async () => {
    const running = await startApp(oneMarket('spread', { line: null, away: -102, home: -118 }, A_SPREAD));
    const answer = await read(running, oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: null,
        spread: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T21:12:00.604310+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: null,
          homeLine: null,
          awayOddsAmerican: -102,
          homeOddsAmerican: -118,
        },
        total: null,
      },
    });
  });

  it('serves a moneyline whose two stored prices are null with both prices null, beside a game whose prices are stored', async () => {
    const running = await startApp(
      bothGames('moneyline', { line: null, away: null, home: null }, { line: null, away: 130, home: -150 }),
    );
    const missing = await read(running, oddsPath(KEY_A));
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T22:58:30.118204+00:00',
          blend: TEAM_BLEND,
          market: 'moneyline',
          awayOddsAmerican: null,
          homeOddsAmerican: null,
        },
        spread: null,
        total: null,
      },
    });
    const stored = await read(running, oddsPath(KEY_B));
    expect(stored.status).toBe(200);
    expect(stored.body).toEqual({
      gameId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      odds: {
        moneyline: {
          upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
          pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
          changedAt: '2026-12-09T20:00:00.000002+00:00',
          blend: TEAM_BLEND,
          market: 'moneyline',
          awayOddsAmerican: 130,
          homeOddsAmerican: -150,
        },
        spread: null,
        total: null,
      },
    });
  });

  it('serves a total whose two stored prices are null with both prices null, beside a game whose prices are stored', async () => {
    const running = await startApp(
      bothGames('total', { line: 224.5, away: null, home: null }, { line: 224.5, away: -115, home: -105 }),
    );
    const missing = await read(running, oddsPath(KEY_A));
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({
      gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      odds: {
        moneyline: null,
        spread: null,
        total: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T22:58:30.118204+00:00',
          blend: TOTAL_BLEND,
          market: 'total',
          line: 224.5,
          overOddsAmerican: null,
          underOddsAmerican: null,
        },
      },
    });
    const stored = await read(running, oddsPath(KEY_B));
    expect(stored.status).toBe(200);
    expect(stored.body).toEqual({
      gameId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      odds: {
        moneyline: null,
        spread: null,
        total: {
          upstreamLastUpdated: '2026-12-09T23:40:00+00:00',
          pollCapturedAt: '2026-12-09T23:40:30.000001+00:00',
          changedAt: '2026-12-09T20:00:00.000002+00:00',
          blend: TOTAL_BLEND,
          market: 'total',
          line: 224.5,
          overOddsAmerican: -115,
          underOddsAmerican: -105,
        },
      },
    });
  });

  it('serves one missing price on each market as null and the other price as stored', async () => {
    const running = await startApp({
      games: [gameRow('polygon', KEY_A)],
      current_odds: [
        oddsRow('polygon', KEY_A, 'moneyline', { line: null, away: 130, home: null }, A_MONEYLINE),
        oddsRow('polygon', KEY_A, 'spread', { line: -3.5, away: null, home: -115 }, A_SPREAD),
        oddsRow('polygon', KEY_A, 'total', { line: 224.5, away: -115, home: null }, A_TOTAL),
      ],
    });
    const answer = await read(running, oddsPath(KEY_A));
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
          homeOddsAmerican: null,
        },
        spread: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T21:12:00.604310+00:00',
          blend: TEAM_BLEND,
          market: 'spread',
          awayLine: 3.5,
          homeLine: -3.5,
          awayOddsAmerican: null,
          homeOddsAmerican: -115,
        },
        total: {
          upstreamLastUpdated: '2026-12-09T23:41:12+00:00',
          pollCapturedAt: '2026-12-09T23:41:30.412873+00:00',
          changedAt: '2026-12-09T23:05:30.990001+00:00',
          blend: TOTAL_BLEND,
          market: 'total',
          line: 224.5,
          overOddsAmerican: -115,
          underOddsAmerican: null,
        },
      },
    });
  });

  it('serves a total with no stored line as a total with a null line', async () => {
    const answer = await read(await startApp(totalWithLine(null)), oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(expectedTotal(null));
  });

  it('serves a stored total line of zero as zero', async () => {
    const answer = await read(await startApp(totalWithLine(0)), oddsPath(KEY_A));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(expectedTotal(0));
  });

  it('answers 500 when the odds read fails, never 200 with null markets', async () => {
    let failing = false;
    const running = await startApp(BOOK, (request) =>
      failing && tableOf(request) === 'current_odds' ? MADE_UP_FAILURE : undefined,
    );
    const served = await read(running, oddsPath(KEY_A));
    expect(served.status).toBe(200);
    expect(served.body).toEqual(ODDS_A);
    failing = true;
    const failed = await read(running, oddsPath(KEY_A));
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'Failed to fetch odds.', code: 'INTERNAL_ERROR' });
  });

  it('answers 500 when the games read fails, and reads no odds after it', async () => {
    let failing = false;
    const running = await startApp(BOOK, (request) =>
      failing && tableOf(request) === 'games' ? MADE_UP_FAILURE : undefined,
    );
    const served = await read(running, oddsPath(KEY_A));
    expect(served.status).toBe(200);
    expect(served.body).toEqual(ODDS_A);
    failing = true;
    const failed = await read(running, oddsPath(KEY_A));
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'Failed to fetch game.', code: 'INTERNAL_ERROR' });
    expect(running.fake.tables()).toEqual(['games', 'current_odds', 'games']);
  });
});

describe('GET /v1/games/:gameId/odds — the read limit', () => {
  it(
    'answers 600 reads in one minute from one address, refuses the 601st with 429, and still answers another address',
    async () => {
      const running = await startApp(BOOK);
      const statuses: number[] = [];
      for (let sent = 0; sent < READ_LIMIT; sent += 1) {
        statuses.push((await read(running, oddsPath(KEY_A), FIRST_ADDRESS)).status);
      }
      expect(statuses.filter((status) => status !== 200)).toEqual([]);

      const refused = await read(running, oddsPath(KEY_A), FIRST_ADDRESS);
      expect(refused.status).toBe(429);
      expect(refused.body).toEqual({
        error: 'Too many requests from this IP, please slow down.',
        code: 'RATE_LIMIT_EXCEEDED',
      });
      expect(refused.headers.get('ratelimit-policy')).toBe('600;w=60');
      expect(refused.headers.get('ratelimit')).toBe('limit=600, remaining=0, reset=60');

      const other = await read(running, oddsPath(KEY_A), SECOND_ADDRESS);
      expect(other.status).toBe(200);
      expect(other.body).toEqual(ODDS_A);
    },
    LIMITER_CASE_MS,
  );

  it(
    'counts the odds route, the detail route and the games list against one budget per address',
    async () => {
      const running = await startApp(BOOK);
      const statuses: number[] = [];
      for (let sent = 0; sent < READ_LIMIT / 2; sent += 1) {
        statuses.push((await read(running, oddsPath(KEY_A), THIRD_ADDRESS)).status);
        statuses.push((await read(running, detailPath(KEY_A), THIRD_ADDRESS)).status);
      }
      expect(statuses).toHaveLength(600);
      expect(statuses.filter((status) => status !== 200)).toEqual([]);

      const list = await read(running, '/v1/games', THIRD_ADDRESS);
      expect(list.status).toBe(429);
      expect(list.body).toEqual({
        error: 'Too many requests from this IP, please slow down.',
        code: 'RATE_LIMIT_EXCEEDED',
      });
    },
    LIMITER_CASE_MS,
  );
});
