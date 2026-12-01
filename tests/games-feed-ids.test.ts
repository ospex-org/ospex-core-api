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

type Row = Record<string, unknown>;
type Tables = Record<string, readonly Row[]>;

interface Running {
  url: string;
  fake: FakePostgrest;
  unplanted: string[];
}

interface Answer {
  status: number;
  body: unknown;
}

const KEY_SEATED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_NO_SEAT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY_EMPTY_SEAT_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const KEY_FRESH_SNAPSHOT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY_STALE_SNAPSHOT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const KEY_RAW_START_FIRST = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const KEY_LOW_FLOOR = '11111111-1111-4111-8111-111111111111';
const KEY_SECOND_SNAPSHOT = '22222222-2222-4222-8222-222222222222';
const SEAT_2_ID = '  Seat-2 Made-Up 7 ';
const THIRD_FEED_ID = 'third-feed-made-up-id';
const CLOCK = '2026-12-09T23:45:00.000Z';
const FIRST_IMPORT_MS = 60_000;
const ALL_ROWS = '/v1/games?availableOnly=false';
const UNPLANTED = 'selected columns that no planted row names';

const NOT_PLANTED: FakeReply = {
  status: 400,
  body: { message: 'a selected column is not planted', code: '42703' },
};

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

const TEAMS: readonly Row[] = [
  { id: 'team-mil', name: 'Milwaukee Bucks', abbrev: 'MIL' },
  { id: 'team-bos', name: 'Boston Celtics', abbrev: 'BOS' },
  { id: 'team-den', name: 'Denver Nuggets', abbrev: 'DEN' },
  { id: 'team-lal', name: 'Los Angeles Lakers', abbrev: 'LAL' },
  { id: 'team-nyk', name: 'New York Knicks', abbrev: 'NYK' },
  { id: 'team-bkn', name: 'Brooklyn Nets', abbrev: 'BKN' },
];

const SEATED_ROW: Row = {
  network: 'polygon',
  jsonodds_id: KEY_SEATED,
  sportspage_id: SEAT_2_ID,
  rundown_id: THIRD_FEED_ID,
  sport: 'nba',
  match_time: '2026-12-10T01:00:00+00:00',
  earliest_match_time: '2026-12-10T00:30:00+00:00',
  rundown_match_time: '2026-12-10T01:20:00+00:00',
  sportspage_match_time: '2026-12-10T01:40:00+00:00',
  status: 'upcoming',
  home_team_id: 'team-mil',
  away_team_id: 'team-bos',
  has_odds: true,
  contest_created: false,
  contest_id: null,
  slug: 'bos-mil-2026-12-09',
  home_probable_pitcher: null,
  away_probable_pitcher: null,
};

const NO_SEAT_2_ROW: Row = {
  ...SEATED_ROW,
  jsonodds_id: KEY_NO_SEAT_2,
  sportspage_id: null,
  match_time: '2026-12-10T02:00:00+00:00',
  earliest_match_time: '2026-12-10T02:00:00+00:00',
  rundown_match_time: null,
  sportspage_match_time: null,
  home_team_id: 'team-den',
  away_team_id: 'team-lal',
  slug: 'lal-den-2026-12-09',
};

const EMPTY_SEAT_2_ROW: Row = {
  ...SEATED_ROW,
  jsonodds_id: KEY_EMPTY_SEAT_2,
  sportspage_id: '',
  match_time: '2026-12-10T03:00:00+00:00',
  earliest_match_time: '2026-12-10T03:00:00+00:00',
  rundown_match_time: null,
  sportspage_match_time: null,
  home_team_id: 'team-bkn',
  away_team_id: 'team-nyk',
  has_odds: false,
  slug: 'nyk-bkn-2026-12-09',
};

const LISTED_ROWS: readonly Row[] = [SEATED_ROW, NO_SEAT_2_ROW, EMPTY_SEAT_2_ROW];

const BOOK: Tables = {
  games: [...LISTED_ROWS, { ...SEATED_ROW, network: 'amoy' }],
  teams: TEAMS,
};

const START_TIME_BOOK: Tables = {
  games: [
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_FRESH_SNAPSHOT,
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      rundown_match_time: '2026-12-10T00:30:00+00:00',
      sportspage_match_time: null,
    },
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_STALE_SNAPSHOT,
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      rundown_match_time: '2026-12-09T23:30:00+00:00',
      sportspage_match_time: null,
    },
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_RAW_START_FIRST,
      match_time: '2026-12-10T00:30:00+00:00',
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      rundown_match_time: '2026-12-10T00:45:00+00:00',
      sportspage_match_time: null,
    },
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_LOW_FLOOR,
      earliest_match_time: '2026-12-09T23:30:00+00:00',
      rundown_match_time: null,
      sportspage_match_time: null,
    },
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_SECOND_SNAPSHOT,
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      rundown_match_time: null,
      sportspage_match_time: '2026-12-10T00:30:00+00:00',
    },
  ],
  teams: TEAMS,
};

const SEATED_WHOLE: Row = {
  gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  slug: 'bos-mil-2026-12-09',
  sport: 'nba',
  matchTime: '2026-12-10T00:30:00+00:00',
  gameMatchTime: '2026-12-10T01:00:00+00:00',
  earliestMatchTime: '2026-12-10T00:30:00+00:00',
  rundownMatchTime: '2026-12-10T01:20:00+00:00',
  sportspageMatchTime: '2026-12-10T01:40:00+00:00',
  status: 'upcoming',
  homeTeam: { name: 'Milwaukee Bucks', abbreviation: 'MIL' },
  awayTeam: { name: 'Boston Celtics', abbreviation: 'BOS' },
  hasOdds: true,
  contestCreated: false,
  contestId: null,
  canCreateContest: true,
  externalIds: {
    jsonodds: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sportspage: '  Seat-2 Made-Up 7 ',
    rundown: 'third-feed-made-up-id',
  },
  probablePitchers: { home: null, away: null },
  feedIds: { seat2: '  Seat-2 Made-Up 7 ', seat3: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
};

const NO_SEAT_2_WHOLE: Row = {
  gameId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  slug: 'lal-den-2026-12-09',
  sport: 'nba',
  matchTime: '2026-12-10T02:00:00+00:00',
  gameMatchTime: '2026-12-10T02:00:00+00:00',
  earliestMatchTime: '2026-12-10T02:00:00+00:00',
  rundownMatchTime: null,
  sportspageMatchTime: null,
  status: 'upcoming',
  homeTeam: { name: 'Denver Nuggets', abbreviation: 'DEN' },
  awayTeam: { name: 'Los Angeles Lakers', abbreviation: 'LAL' },
  hasOdds: true,
  contestCreated: false,
  contestId: null,
  canCreateContest: false,
  externalIds: {
    jsonodds: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    sportspage: null,
    rundown: 'third-feed-made-up-id',
  },
  probablePitchers: { home: null, away: null },
  feedIds: { seat2: null, seat3: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
};

const EMPTY_SEAT_2_WHOLE: Row = {
  gameId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  slug: 'nyk-bkn-2026-12-09',
  sport: 'nba',
  matchTime: '2026-12-10T03:00:00+00:00',
  gameMatchTime: '2026-12-10T03:00:00+00:00',
  earliestMatchTime: '2026-12-10T03:00:00+00:00',
  rundownMatchTime: null,
  sportspageMatchTime: null,
  status: 'upcoming',
  homeTeam: { name: 'Brooklyn Nets', abbreviation: 'BKN' },
  awayTeam: { name: 'New York Knicks', abbreviation: 'NYK' },
  hasOdds: false,
  contestCreated: false,
  contestId: null,
  canCreateContest: false,
  externalIds: {
    jsonodds: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    sportspage: '',
    rundown: 'third-feed-made-up-id',
  },
  probablePitchers: { home: null, away: null },
  feedIds: { seat2: '', seat3: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
};

const servers: Server[] = [];
const fakes: FakePostgrest[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectedColumns(select: string | null): string[] {
  return (select ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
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
  const columns = selectedColumns(request.params.get('select'));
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

async function startApp(tables: Tables): Promise<Running> {
  const unplanted: string[] = [];
  const fake = await startFakePostgrest((request) => answerRead(tables, request, unplanted));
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
async function read(running: Running, path: string): Promise<Answer> {
  const response = await fetch(`${running.url}${path}`);
  const answer = { status: response.status, body: await response.json() };
  expect(running.unplanted, UNPLANTED).toEqual([]);
  return answer;
}

function detailPath(key: string): string {
  return `/v1/games/${encodeURIComponent(key)}`;
}

function gamesOf(body: unknown): unknown[] {
  if (!isRecord(body) || !Array.isArray(body['games'])) throw new Error('the answer carries no games list');
  return body['games'];
}

beforeAll(async () => {
  await import('../src/app.js');
  vi.resetModules();
}, FIRST_IMPORT_MS);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(CLOCK));
});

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

describe('feedIds on GET /v1/games/:gameId', () => {
  it('serves the second seat id byte for byte, outer spaces and case kept, and the key as the third', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_SEATED));
    expect(answer.status).toBe(200);
    expectReached(running.fake);
    expect(answer.body).toMatchObject({
      feedIds: { seat2: '  Seat-2 Made-Up 7 ', seat3: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
  });

  it('serves a missing second seat id as null while the other feed id is set', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_NO_SEAT_2));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ feedIds: { seat2: null, seat3: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } });
    expect(answer.body).toEqual(NO_SEAT_2_WHOLE);
  });

  it('serves an empty stored second seat id as stored', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_EMPTY_SEAT_2));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ feedIds: { seat2: '', seat3: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' } });
  });

  it('serves the whole detail body unchanged apart from the added feedIds', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_SEATED));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(SEATED_WHOLE);
  });
});

describe('feedIds on GET /v1/games', () => {
  it('serves the second seat id byte for byte on the default list', async () => {
    const running = await startApp({ games: [SEATED_ROW], teams: TEAMS });
    const answer = await read(running, '/v1/games');
    expect(answer.status).toBe(200);
    const games = gamesOf(answer.body);
    expect(games).toHaveLength(1);
    expect(games[0]).toMatchObject({
      feedIds: { seat2: '  Seat-2 Made-Up 7 ', seat3: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
  });

  it('serves the whole list unchanged apart from feedIds on every row, missing and empty ids kept', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, ALL_ROWS);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      sport: null,
      windowHours: 168,
      availableOnly: false,
      games: [SEATED_WHOLE, NO_SEAT_2_WHOLE, EMPTY_SEAT_2_WHOLE],
      pagination: { limit: 100, offset: 0, total: 3, hasMore: false },
    });
  });

  it("serves each seat's id equal to the planted row's id for that seat, on every row", async () => {
    const running = await startApp(BOOK);
    const games = gamesOf((await read(running, ALL_ROWS)).body);
    expect(games.map((game) => (isRecord(game) ? game['feedIds'] : undefined))).toEqual(
      LISTED_ROWS.map((row) => ({ seat2: row['sportspage_id'], seat3: row['jsonodds_id'] })),
    );
  });
});

describe('the detail route keeps its two start times distinct', () => {
  it('serves a floor under the raw start as matchTime, and the raw start as gameMatchTime', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_SEATED));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T00:30:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves a fresh provider snapshot half an hour under the raw start as matchTime, and the raw start as gameMatchTime', async () => {
    const running = await startApp(START_TIME_BOOK);
    const answer = await read(running, detailPath(KEY_FRESH_SNAPSHOT));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T00:30:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
      earliestMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves the raw start as matchTime when the provider snapshot is more than an hour under it', async () => {
    const running = await startApp(START_TIME_BOOK);
    const answer = await read(running, detailPath(KEY_STALE_SNAPSHOT));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T01:00:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves the raw start for both when the inputs are equal', async () => {
    const running = await startApp(BOOK);
    const answer = await read(running, detailPath(KEY_NO_SEAT_2));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T02:00:00+00:00',
      gameMatchTime: '2026-12-10T02:00:00+00:00',
    });
  });

  it('serves the raw start for both when it is earlier than the floor and than a fresh provider snapshot', async () => {
    const running = await startApp(START_TIME_BOOK);
    const answer = await read(running, detailPath(KEY_RAW_START_FIRST));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T00:30:00+00:00',
      gameMatchTime: '2026-12-10T00:30:00+00:00',
      earliestMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves a floor more than an hour under the raw start as matchTime, and the raw start as gameMatchTime', async () => {
    const running = await startApp(START_TIME_BOOK);
    const answer = await read(running, detailPath(KEY_LOW_FLOOR));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-09T23:30:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves a fresh second provider snapshot as matchTime when the first is empty, and the raw start as gameMatchTime', async () => {
    const running = await startApp(START_TIME_BOOK);
    const answer = await read(running, detailPath(KEY_SECOND_SNAPSHOT));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T00:30:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });
});
