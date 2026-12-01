import { createServer, type Server } from 'node:http';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/lib/env.js';
import { applyFilters, applyPage, expectReached, startFakePostgrest, type FakePostgrest } from './helpers/fakePostgrest.js';
import { tableOf } from './helpers/mcpBook.js';

type Row = Record<string, unknown>;
type Tables = Record<string, readonly Row[]>;

interface Running {
  url: string;
  fake: FakePostgrest;
}

interface Answer {
  status: number;
  body: unknown;
}

interface WholeRow {
  named: Row;
  unnamed: readonly unknown[];
  externalIdValues: readonly unknown[];
}

const KEY_SEATED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_NO_SEAT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY_EMPTY_SEAT_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SEAT_2_ID = '  Seat-2 Made-Up 7 ';
const MADE_UP_ID = 'made-up-feed-id';
const CLOCK = '2026-12-09T23:45:00.000Z';
const FIRST_IMPORT_MS = 60_000;
const EXTERNAL_IDS = 'externalIds';
const ALL_ROWS = '/v1/games?availableOnly=false';
const SNAPSHOTS = 'snapshots';
const ID_SUFFIX = '_id';
const START_TIME_SUFFIX = '_match_time';
const KEY_FRESH_SNAPSHOT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY_STALE_SNAPSHOT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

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
  sport: 'nba',
  match_time: '2026-12-10T01:00:00+00:00',
  earliest_match_time: '2026-12-10T00:30:00+00:00',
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
  home_team_id: 'team-bkn',
  away_team_id: 'team-nyk',
  has_odds: false,
  slug: 'nyk-bkn-2026-12-09',
};

const BOOK: Tables = {
  games: [SEATED_ROW, NO_SEAT_2_ROW, EMPTY_SEAT_2_ROW, { ...SEATED_ROW, network: 'amoy' }],
  teams: TEAMS,
};

const SNAPSHOT_BOOK: Tables = {
  games: [
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_FRESH_SNAPSHOT,
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      [SNAPSHOTS]: ['2026-12-10T00:30:00+00:00'],
    },
    {
      ...SEATED_ROW,
      jsonodds_id: KEY_STALE_SNAPSHOT,
      earliest_match_time: '2026-12-10T01:00:00+00:00',
      [SNAPSHOTS]: ['2026-12-09T23:30:00+00:00'],
    },
  ],
  teams: TEAMS,
};

const SEATED_WHOLE: WholeRow = {
  named: {
    gameId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    slug: 'bos-mil-2026-12-09',
    sport: 'nba',
    matchTime: '2026-12-10T00:30:00+00:00',
    gameMatchTime: '2026-12-10T01:00:00+00:00',
    earliestMatchTime: '2026-12-10T00:30:00+00:00',
    status: 'upcoming',
    homeTeam: { name: 'Milwaukee Bucks', abbreviation: 'MIL' },
    awayTeam: { name: 'Boston Celtics', abbreviation: 'BOS' },
    hasOdds: true,
    contestCreated: false,
    contestId: null,
    canCreateContest: true,
    probablePitchers: { home: null, away: null },
    feedIds: { seat2: '  Seat-2 Made-Up 7 ', seat3: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  },
  unnamed: [null, null],
  externalIdValues: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '  Seat-2 Made-Up 7 ', 'made-up-feed-id'],
};

const NO_SEAT_2_WHOLE: WholeRow = {
  named: {
    gameId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    slug: 'lal-den-2026-12-09',
    sport: 'nba',
    matchTime: '2026-12-10T02:00:00+00:00',
    gameMatchTime: '2026-12-10T02:00:00+00:00',
    earliestMatchTime: '2026-12-10T02:00:00+00:00',
    status: 'upcoming',
    homeTeam: { name: 'Denver Nuggets', abbreviation: 'DEN' },
    awayTeam: { name: 'Los Angeles Lakers', abbreviation: 'LAL' },
    hasOdds: true,
    contestCreated: false,
    contestId: null,
    canCreateContest: false,
    probablePitchers: { home: null, away: null },
    feedIds: { seat2: null, seat3: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  },
  unnamed: [null, null],
  externalIdValues: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null, 'made-up-feed-id'],
};

const EMPTY_SEAT_2_WHOLE: WholeRow = {
  named: {
    gameId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    slug: 'nyk-bkn-2026-12-09',
    sport: 'nba',
    matchTime: '2026-12-10T03:00:00+00:00',
    gameMatchTime: '2026-12-10T03:00:00+00:00',
    earliestMatchTime: '2026-12-10T03:00:00+00:00',
    status: 'upcoming',
    homeTeam: { name: 'Brooklyn Nets', abbreviation: 'BKN' },
    awayTeam: { name: 'New York Knicks', abbreviation: 'NYK' },
    hasOdds: false,
    contestCreated: false,
    contestId: null,
    canCreateContest: false,
    probablePitchers: { home: null, away: null },
    feedIds: { seat2: '', seat3: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
  },
  unnamed: [null, null],
  externalIdValues: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc', '', 'made-up-feed-id'],
};

const servers: Server[] = [];
const fakes: FakePostgrest[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Serves each selected column a row does not name: an id column as a made-up
 * id, a start-time column as the row's next listed provider snapshot (null once
 * the list is spent), and any other column as null. A row read through the
 * handler's own select is then complete, as the database would answer it.
 */
function completeRow(row: Row, select: string | null): Row {
  const { [SNAPSHOTS]: snapshots, ...named } = row;
  const queue: unknown[] = Array.isArray(snapshots) ? [...snapshots] : [];
  const out: Row = { ...named };
  for (const column of (select ?? '').split(',').map((name) => name.trim())) {
    if (column === '' || column in out) continue;
    if (column.endsWith(ID_SUFFIX)) out[column] = MADE_UP_ID;
    else if (column.endsWith(START_TIME_SUFFIX)) out[column] = queue.length > 0 ? queue.shift() : null;
    else out[column] = null;
  }
  return out;
}

async function startApp(tables: Tables): Promise<Running> {
  const fake = await startFakePostgrest((request) => {
    const select = request.params.get('select');
    const rows = (tables[tableOf(request)] ?? []).map((row) => completeRow(row, select));
    const filtered = applyFilters(rows, request.params);
    const page = applyPage(filtered, request.params);
    const prefer = request.headers['prefer'];
    if (typeof prefer === 'string' && prefer.includes('count=exact')) {
      const range = page.length === 0 ? '*' : `0-${String(page.length - 1)}`;
      return { body: page, contentRange: `${range}/${String(filtered.length)}` };
    }
    return { body: page };
  });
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
  return { url: `http://127.0.0.1:${String(address.port)}`, fake };
}

async function read(running: Running, path: string): Promise<Answer> {
  const response = await fetch(`${running.url}${path}`);
  return { status: response.status, body: await response.json() };
}

function detailPath(key: string): string {
  return `/v1/games/${encodeURIComponent(key)}`;
}

function gamesOf(body: unknown): unknown[] {
  if (!isRecord(body) || !Array.isArray(body['games'])) throw new Error('the answer carries no games list');
  return body['games'];
}

/**
 * Pins a whole games row: every key that names no feed by its name and value,
 * and the fields named for feeds by their count and their values in the
 * mapper's order.
 */
function expectWholeRow(actual: unknown, expected: WholeRow): void {
  expect(isRecord(actual)).toBe(true);
  if (!isRecord(actual)) return;
  const keys = Object.keys(actual);
  expect(keys).toHaveLength(Object.keys(expected.named).length + 1 + expected.unnamed.length);
  const named = Object.fromEntries(keys.filter((key) => key in expected.named).map((key) => [key, actual[key]]));
  expect(named).toEqual(expected.named);
  const others = keys.filter((key) => !(key in expected.named) && key !== EXTERNAL_IDS).map((key) => actual[key]);
  expect(others).toEqual(expected.unnamed);
  const externalIds = actual[EXTERNAL_IDS];
  expect(isRecord(externalIds) ? Object.values(externalIds) : externalIds).toEqual(expected.externalIdValues);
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
    expectWholeRow(answer.body, NO_SEAT_2_WHOLE);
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
    expectWholeRow(answer.body, SEATED_WHOLE);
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
    expect(isRecord(answer.body) ? { ...answer.body, games: [] } : answer.body).toEqual({
      sport: null,
      windowHours: 168,
      availableOnly: false,
      games: [],
      pagination: { limit: 100, offset: 0, total: 3, hasMore: false },
    });
    const games = gamesOf(answer.body);
    expect(games).toHaveLength(3);
    expectWholeRow(games[0], SEATED_WHOLE);
    expectWholeRow(games[1], NO_SEAT_2_WHOLE);
    expectWholeRow(games[2], EMPTY_SEAT_2_WHOLE);
  });

  it("serves each seat's id equal to the id the row already serves for that seat's feed, on every row", async () => {
    const running = await startApp(BOOK);
    const games = gamesOf((await read(running, ALL_ROWS)).body);
    expect(games).toHaveLength(3);
    for (const game of games) {
      const feedIds = isRecord(game) ? game['feedIds'] : undefined;
      const external = isRecord(game) && isRecord(game[EXTERNAL_IDS]) ? Object.values(game[EXTERNAL_IDS]) : [];
      expect(isRecord(feedIds) ? [feedIds['seat3'], feedIds['seat2']] : []).toEqual(external.slice(0, 2));
    }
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
    const running = await startApp(SNAPSHOT_BOOK);
    const answer = await read(running, detailPath(KEY_FRESH_SNAPSHOT));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      matchTime: '2026-12-10T00:30:00+00:00',
      gameMatchTime: '2026-12-10T01:00:00+00:00',
      earliestMatchTime: '2026-12-10T01:00:00+00:00',
    });
  });

  it('serves the raw start as matchTime when the provider snapshot is more than an hour under it', async () => {
    const running = await startApp(SNAPSHOT_BOOK);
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
});
