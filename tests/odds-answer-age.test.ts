import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BETTING_SET } from '../src/lib/bettingSet.js';
import { isRecord } from '../src/lib/guards.js';
import { GAME_KEY_COLUMN } from '../src/v1/utils/gameByKey.js';
import { BLEND_COLUMNS } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';
import type { CourierResponder } from './helpers/fakeCourier.js';
import type { CapturedRequest } from './helpers/fakePostgrest.js';
import type { Row, Tables } from './helpers/mcpBook.js';
import { KEY_470, reference470, startV3App, type V3App } from './helpers/v3App.js';
import { booksCourier, nodeAt, quoteOf } from './helpers/v3Fixtures.js';
import { H } from './helpers/v3World.js';

const FIRST_IMPORT_MS = 60_000;
/** Game 470's three markets were read from 12:18:27.511 to 12:18:27.672: 185 seconds old at the first moment, and 187 two seconds later. */
const [READ, TWO_SECONDS_LATER] = ['2026-12-04T12:21:32.500Z', '2026-12-04T12:21:34.500Z'];
/** Longer than the app needs to take an answer of the database that is on its way. */
const TAKEN_MS = 150;
const ODDS_TABLE = 'current_odds';

/** Makes a wait of the server: held until the clock is at `then`, some time after `from` settles. */
function heldUntil(then: string, from: Promise<void>): Promise<void> {
  return from.then(() => new Promise((resolve) => setTimeout(resolve, TAKEN_MS))).then(() => setClock(then));
}

function at(body: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((held, name) => (isRecord(held) ? held[name] : undefined), body);
}

const linesOf = (odds: unknown): unknown[] => [
  at(odds, 'moneyline', 'awayOddsAmerican'),
  at(odds, 'spread', 'homeLine'),
  at(odds, 'total', 'line'),
  at(odds, 'total', 'blend', 'noNumberReason'),
];
const NUMBERS = [-122, 1.5, 227, null];
const HELD_BACK = [null, null, null, 'last read too old'];

interface Way {
  name: string;
  /** What the server waits for last on this way: a table of the games data, or the order book. */
  last: string;
  ask: (app: V3App) => Promise<unknown>;
  numbers: unknown;
  none: unknown;
}

const ORDER_BOOK = 'the order book';
const WAYS: Way[] = [
  {
    name: "a game's odds",
    last: ODDS_TABLE,
    ask: async (app) => linesOf(at((await app.get(`/v1/games/${KEY_470}/odds`)).body, 'odds')),
    numbers: NUMBERS,
    none: HELD_BACK,
  },
  {
    name: "a contest's odds",
    last: ODDS_TABLE,
    ask: async (app) => linesOf(at((await app.get('/v1/contests/470/odds')).body, 'odds')),
    numbers: NUMBERS,
    none: HELD_BACK,
  },
  {
    name: 'the reference odds of the markets',
    last: ORDER_BOOK,
    ask: async (app) => {
      const games = at((await app.get('/v1/markets?sport=nba')).body, 'value', 'games');
      return linesOf(at(Array.isArray(games) ? games[0] : undefined, 'reference', 'value'));
    },
    numbers: NUMBERS,
    none: HELD_BACK,
  },
  {
    name: 'the tool that lists the markets',
    last: ORDER_BOOK,
    ask: async (app) => /moneyline away (not set|[-+]?\d+).*; total (not set|\d+),/.exec((await app.tool('list_markets', { sport: 'nba' })).text)?.slice(1),
    numbers: ['-122', '227'],
    none: ['not set', 'not set'],
  },
  {
    name: 'the standing number of the odds history',
    last: 'odds_history',
    ask: async (app) => {
      const { body } = await app.get('/v1/analytics/odds-history/470');
      return [at(body, 'opener', 'total', 'line'), at(body, 'current', 'moneyline', 'homeOdds'), at(body, 'current', 'spread', 'homeLine'), at(body, 'current', 'total', 'line')];
    },
    numbers: [224.5, 2.02, 1.5, 227],
    none: [224.5, undefined, undefined, undefined],
  },
];

/** The games data of game 470, with its contest and the first number of its total. */
function gamesData(): Tables {
  const { [ODDS_TABLE]: standing = [], ...tables } = reference470();
  const first: Row = { [GAME_KEY_COLUMN]: KEY_470, market: 'total', line: 224.5, away_odds_american: -110, home_odds_american: -110, captured_at: '2026-12-04T06:00:00+00:00', ...BLEND_COLUMNS };
  return {
    ...tables,
    contests: [{ network: 'polygon', contest_id: 470, [GAME_KEY_COLUMN]: KEY_470 }],
    odds_history: [first],
    [ODDS_TABLE]: standing.map((row) => ({ ...row, captured_at: row['poll_captured_at'] })),
  };
}

const running: V3App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of running.splice(0)) await app.close();
  vi.restoreAllMocks();
});

beforeAll(async () => {
  await import('../src/app.js');
  vi.resetModules();
}, FIRST_IMPORT_MS);

/** The app with its clock at {@link READ}. A last wait ends once the numbers are read and the clock is at `then`. */
async function startApp(held?: { last: string; then: string }): Promise<V3App> {
  setClock(READ);
  let oddsAreRead: () => void = () => undefined;
  const read = new Promise<void>((resolve) => (oddsAreRead = resolve));
  const wait = held === undefined ? undefined : heldUntil(held.then, read);
  const tableOf = ({ path }: CapturedRequest): string => path.split('/').at(-1) ?? '';
  const book = booksCourier({ gameId: '470', sides: [{ market: { scorer: BETTING_SET.moneylineScorer, lineTicks: 0 }, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-227')] }] });
  const courier: CourierResponder = (request, index) => ({
    ...book(request, index),
    ...(wait !== undefined && held?.last === ORDER_BOOK ? { after: wait } : {}),
  });
  const app = await startV3App({
    node: nodeAt(H, { 'games.getOpenGames(0,70)': 'open.three', 'games.getGameIdentity(470)': 'identity.470' }),
    courier,
    reference: gamesData(),
    referenceHold: (request) => {
      if (tableOf(request) === ODDS_TABLE) oddsAreRead();
      return tableOf(request) === held?.last ? wait : undefined;
    },
  });
  running.push(app);
  return app;
}

describe('the age of a number on each way that answers at once', () => {
  it.each(WAYS)('is judged after the last wait, for $name', async ({ last, ask, numbers, none }) => {
    expect(await ask(await startApp({ last, then: READ }))).toEqual(numbers);
    expect(await ask(await startApp({ last, then: TWO_SECONDS_LATER }))).toEqual(none);
  });

  it('is judged with no write to the database, with the numbers and without them', async () => {
    const app = await startApp();
    const answered: unknown[] = [];
    for (const moment of [READ, TWO_SECONDS_LATER]) {
      setClock(moment);
      for (const { ask } of WAYS) answered.push(await ask(app));
    }
    expect(answered).toEqual([...WAYS.map(({ numbers }) => numbers), ...WAYS.map(({ none }) => none)]);
    expect(app.database.requests.filter(({ method }) => method !== 'GET')).toEqual([]);
  });
});
