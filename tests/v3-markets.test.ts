import { readFileSync } from 'node:fs';
import { AbiCoder } from 'ethers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BETTING_SET } from '../src/lib/bettingSet.js';
import { GAME_KEY_COLUMN } from '../src/v1/utils/gameByKey.js';
import type { Game, MarketsAnswer, MarketsListing } from '../src/v3/wire.js';
import { HELD_BACK_TEAM_BLEND, HELD_BACK_TOTAL_BLEND } from './helpers/blendRow.js';
import { setClock } from './helpers/clock.js';
import { refusalBody, sidePageBody, type CourierReply, type QuoteFixture } from './helpers/fakeCourier.js';
import { callKey, type CallAnswer } from './helpers/fakeNode.js';
import { HAWKS, ISLANDERS, KEY_470, reference470, reference472, SHARKS, SIXERS, startV3App, type V3App } from './helpers/v3App.js';
import { booksCourier, nodeAt, quoteOf, type BookFixture } from './helpers/v3Fixtures.js';
import type { Tables } from './helpers/mcpBook.js';
import { calldata, contractOf, H, invalidUtf8 } from './helpers/v3World.js';

const EXAMPLE: { request: string; answer: MarketsAnswer } = JSON.parse(
  readFileSync(new URL('./fixtures/v3/markets-470.json', import.meta.url), 'utf8'),
);
const ML = { scorer: BETTING_SET.moneylineScorer, lineTicks: 0 };
const SPREAD_470 = { scorer: BETTING_SET.spreadScorer, lineTicks: 15 };
const TOTAL_470 = { scorer: BETTING_SET.totalScorer, lineTicks: 2270 };
const SPREAD_472 = { scorer: BETTING_SET.spreadScorer, lineTicks: -15 };
const TOTAL_472 = { scorer: BETTING_SET.totalScorer, lineTicks: 65 };
const FIRST_IMPORT_MS = 60_000;
const OPEN_ROW = '(uint256,uint8,uint64,uint64,uint64,uint64,string,uint64)';
const VERIFIED = 2;
const WINDOW = 86_400;
const START = 1_796_428_800;
const SELECTOR_LENGTH = 10;
const OPEN_PAGE = 70;
const SHOWN = 10;
const FIRST_PAGED_GAME = 600;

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

const book470: BookFixture = { gameId: '470', sides: [{ market: ML, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-227')] }] };

/** The node at H with the open list `open` and game 470's identity, and `more` reads beside them. */
function listNode(open: string, more: Record<string, string | CallAnswer> = {}) {
  return nodeAt(H, { 'games.getOpenGames(0,70)': open, 'games.getGameIdentity(470)': 'identity.470', ...more });
}

async function start(setup: Parameters<typeof startV3App>[0]): Promise<V3App> {
  const app = await startV3App(setup);
  running.push(app);
  return app;
}

async function listing(app: V3App, query = 'sport=nba'): Promise<MarketsListing> {
  const answer = await app.get(`/v1/markets?${query}`);
  expect(answer.status).toBe(200);
  const body = answer.body as MarketsAnswer;
  if (!body.shown) throw new Error(`not shown: ${body.why}`);
  return body.value;
}

function decoyed(): Tables {
  const tables = reference470();
  return { ...tables, games: [...(tables.games ?? []), { network: 'polygon', [GAME_KEY_COLUMN]: '470', sport: 'nba', home_team_id: 'team-hawks', away_team_id: 'team-76ers' }] };
}

describe('GET /v1/markets and list_markets: the example', () => {
  it('answers the example request with the example answer, byte for byte', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: decoyed() });
    const answer = await app.get('/v1/markets?sport=nba');
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.body)).toBe(JSON.stringify(EXAMPLE.answer));
  });

  it('reads the games set at H by its hash, the book for the game shown only, and the games row by its seat-3 key', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: decoyed() });
    await listing(app);
    for (const call of app.node.ethCalls()) expect(call.block).toEqual({ blockHash: H.hash, requireCanonical: true });
    expect(app.courier.requests.map((r) => r.query.get('gameId'))).toEqual(['470', '470']);
    const gamesReads = app.database.requests.filter((r) => r.path === '/rest/v1/games');
    expect(gamesReads).toHaveLength(1);
    expect(gamesReads[0]?.params.get(GAME_KEY_COLUMN)).toBe(`eq.${KEY_470}`);
    expect(gamesReads[0]?.params.get('network')).toBe('eq.polygon');
  });

  it('says the listing in words through /mcp, its prices for the bettor, its teams quoted', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: reference470() });
    const said = await app.tool('list_markets', { sport: 'nba' });
    expect(said.isError).toBe(false);
    expect(said.text).toContain(`Game 470 ("nba"): away "${SIXERS}" at home "${HAWKS}".`);
    expect(said.text).toContain(`"${SIXERS}" (away) to win: -127 (1.78) fill bound 0.0254 USDC, smallest stake by this read 0.0002 USDC (1 live).`);
    expect(said.text).toContain(`"${HAWKS}" (home) to win: no quote posted (0 live).`);
    expect(said.text).toContain('Not listed: 2 of another sport.');
  });
});

describe('no game is listed at or after its close; other states are counted, never listed', () => {
  it("leaves out a game closing at H's time + 1, and lists one closing at + 2", async () => {
    const closed = await listing(await start({ node: listNode('open.470-close-h-plus-1'), courier: booksCourier(book470) }));
    expect(closed.games).toEqual([]);
    expect(closed.notListed).toEqual({ closed: 1 });
    const open = await listing(await start({ node: listNode('open.470-close-h-plus-2'), courier: booksCourier(book470) }));
    expect(open.games.map((g) => g.gameId)).toEqual(['470']);
    expect(open.games[0]?.closesAt).toBe('1796386502');
  });

  it('counts each reason a row is not listed, and lists the verified and the disputed', async () => {
    const app = await start({
      node: listNode('open.reasons', {
        'games.getGameIdentity(482)': 'identity.482',
        'games.getGameIdentity(484)': 'identity.484',
        'games.getGameIdentity(486)': 'identity.486',
      }),
      courier: booksCourier(book470),
    });
    const read = await listing(app);
    expect(read.games.map((g) => [g.gameId, g.status])).toEqual([
      ['470', 'verified'],
      ['482', 'verified'],
      ['484', 'verified'],
      ['486', 'disputed'],
    ]);
    expect(read.notListed).toEqual({ 'other-sport': 1, 'no-start': 1, closed: 1, 'outside-window': 1, 'not-open': 1 });
    expect(read.openTotal).toBe('9');
    expect(read.rowsRead).toBe(9);
  });
});

describe('the game id is never the games-table key', () => {
  const identityCases: [string, string][] = [
    ['identity.470.no-seat-3', 'no-seat-3-key'],
    ['identity.470.two-seat-3', 'no-seat-3-key'],
    ['identity.470.empty-seat-3', 'no-seat-3-key'],
    ['identity.470.unknown-key', 'no-row'],
  ];
  for (const [identity, why] of identityCases) {
    it(`gives reference "${why}" for ${identity}, and keeps the game with its chain names`, async () => {
      const app = await start({
        node: listNode('open.three', { 'games.getGameIdentity(470)': identity }),
        courier: booksCourier(book470),
        reference: decoyed(),
      });
      const game = (await listing(app)).games[0];
      expect(game?.reference).toEqual({ shown: false, why });
      expect(game?.identity).toMatchObject({ shown: true, value: { home: HAWKS, away: SIXERS } });
      for (const read of app.database.requests.filter((r) => r.path === '/rest/v1/games')) {
        expect(read.params.get(GAME_KEY_COLUMN)).not.toBe('eq.470');
      }
    });
  }

  it('gives "no-row" for a games row whose stored key is null', async () => {
    const tables = reference470();
    const app = await start({
      node: listNode('open.three'),
      courier: booksCourier(book470),
      reference: { ...tables, games: [{ ...tables.games?.[0], [GAME_KEY_COLUMN]: null }] },
    });
    expect((await listing(app)).games[0]?.reference).toEqual({ shown: false, why: 'no-row' });
  });

  it('gives "names-differ" for a row whose teams are the chain\'s swapped, and shows the right row', async () => {
    const tables = reference470();
    const swapped = { ...tables, games: [{ ...tables.games?.[0], home_team_id: 'team-76ers', away_team_id: 'team-hawks' }] };
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: swapped });
    expect((await listing(app)).games[0]?.reference).toEqual({ shown: false, why: 'names-differ' });
    const right = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: tables });
    expect((await listing(right)).games[0]?.reference.shown).toBe(true);
  });

  it('keeps a reference market with a null line null, and gives "read-failed" when the odds cannot be read', async () => {
    const tables = reference470();
    const nullLine = { ...tables, current_odds: (tables.current_odds ?? []).map((row) => (row['market'] === 'spread' ? { ...row, line: null } : row)) };
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: nullLine });
    expect((await listing(app)).games[0]?.reference).toMatchObject({ shown: true, value: { spread: { homeLine: null, awayLine: null } } });
    const failing = await start({
      node: listNode('open.three'),
      courier: booksCourier(book470),
      reference: tables,
      referenceOverride: (request) => (request.path === '/rest/v1/current_odds' ? { status: 500, body: { message: 'a made-up failure', code: 'XX000' } } : undefined),
    });
    expect((await listing(failing)).games[0]?.reference).toEqual({ shown: false, why: 'read-failed' });
  });

  it('gives each reference market without its number once its newest read is more than 186 seconds old, and as it is stored from the start', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), reference: reference470() });
    const stored = EXAMPLE.answer.shown ? EXAMPLE.answer.value.games[0]?.reference : undefined;
    if (stored?.shown !== true) throw new Error('the example answer shows no reference');
    const { moneyline, spread, total } = stored.value;
    const none = { moneyline: { ...moneyline, awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND } };
    const seen: unknown[] = [];
    for (const moment of ['2026-12-04T12:21:33.511Z', '2026-12-04T12:21:33.512Z', '2026-12-04T12:21:33.673Z', '2026-12-05T00:00:00.000Z']) {
      setClock(moment);
      seen.push((await listing(app)).games[0]?.reference);
    }
    expect(seen).toEqual([
      stored,
      { shown: true, value: { ...stored.value, ...none } },
      {
        shown: true,
        value: {
          ...none,
          spread: { ...spread, awayLine: null, homeLine: null, awayOddsAmerican: null, homeOddsAmerican: null, blend: HELD_BACK_TEAM_BLEND },
          total: { ...total, line: null, overOddsAmerican: null, underOddsAmerican: null, blend: HELD_BACK_TOTAL_BLEND },
        },
      },
      stored,
    ]);
    setClock('2026-12-04T12:21:33.673Z');
    expect((await app.tool('list_markets', { sport: 'nba' })).text).toContain('moneyline away not set, home not set; spread home not set at not set, away at not set; total not set,');
  });
});

describe('a failed or bounded read is never an empty book, a zero or none', () => {
  const pageFailures: [string, CourierReply, string][] = [
    ['503 CHAIN_UNREACHABLE', { status: 503, body: refusalBody('CHAIN_UNREACHABLE', 'no chain') }, 'courier-chain-unreachable'],
    ['503 DATABASE_UNREADABLE', { status: 503, body: refusalBody('DATABASE_UNREADABLE', 'no database') }, 'courier-database-unreadable'],
    ['429', { status: 429, body: refusalBody('RATE_LIMITED', 'slow down') }, 'courier-busy'],
    ['a body over 2 MiB', { bytes: 2 * 1024 * 1024 + 1 }, 'courier-too-large'],
    ['malformed JSON', { raw: '{"gameId": ' }, 'courier-malformed'],
  ];
  for (const [name, reply, why] of pageFailures) {
    it(`shows a market page's ${name} as not shown, never as no quote posted`, async () => {
      const app = await start({
        node: listNode('open.three'),
        courier: (req, index) => (req.query.get('scorer') !== null ? reply : booksCourier(book470)(req, index)),
      });
      const market = (await listing(app)).games[0]?.markets;
      expect(market).toMatchObject({ shown: true, value: { markets: [{ page: { shown: false, why } }] } });
      if (market?.shown !== true) throw new Error('markets not shown');
      for (const side of Object.values(market.value.markets[0]?.sides ?? {})) {
        expect(side.levels).toEqual({ shown: false, why });
        expect(side.complete).toBe(false);
        expect(side.incomplete).toBe('quotes-not-shown');
      }
      const said = await app.tool('list_markets', { sport: 'nba' });
      expect(said.text).toContain(`quotes not shown (${why})`);
      expect(said.text).not.toContain('no quote posted');
    });
  }

  it('shows the market list\'s failure as markets not shown', async () => {
    const app = await start({ node: listNode('open.three'), courier: () => ({ status: 503, body: refusalBody('CHAIN_UNREACHABLE', 'no chain') }) });
    expect((await listing(app)).games[0]?.markets).toEqual({ shown: false, why: 'courier-chain-unreachable' });
  });

  it('shows a side that ended at the bound with no quotes as more quotes not read; the true empty book alone as complete', async () => {
    const bound = await start({
      node: listNode('open.three'),
      courier: (req, index) => {
        const reply = booksCourier(book470)(req, index);
        if (req.query.get('scorer') === null || typeof reply.body !== 'object' || reply.body === null) return reply;
        return { body: { ...reply.body, sides: { A: sidePageBody('A', [], 'bound'), B: sidePageBody('B', [], 'book') } } };
      },
    });
    const sides = (await listing(bound)).games[0]?.markets;
    if (sides?.shown !== true) throw new Error('markets not shown');
    expect(sides.value.markets[0]?.sides.away).toMatchObject({ levels: { shown: true, value: [] }, complete: false, incomplete: 'more-quotes-not-read' });
    expect(sides.value.markets[0]?.sides.home).toMatchObject({ levels: { shown: true, value: [] }, complete: true });
    expect(sides.value.markets[0]?.sides.home).not.toHaveProperty('incomplete');
  });

  it('says the market list was read only in part when it says more', async () => {
    const app = await start({
      node: listNode('open.three'),
      courier: (req, index) => {
        const reply = booksCourier(book470)(req, index);
        if (req.query.get('scorer') !== null || typeof reply.body !== 'object' || reply.body === null) return reply;
        return { body: { ...reply.body, more: true, next: { scorer: ML.scorer, lineTicks: 0 } } };
      },
    });
    const markets = (await listing(app)).games[0]?.markets;
    expect(markets).toMatchObject({ shown: true, value: { listComplete: false } });
    expect(app.courier.requests.filter((r) => r.query.get('scorer') === null)).toHaveLength(2);
  });

  it("shows the open list's failure as the listing not shown", async () => {
    const app = await start({ node: nodeAt(H, {}), courier: booksCourier(book470) });
    expect((await app.get('/v1/markets?sport=nba')).body).toEqual({ shown: false, why: 'node-failed' });
    const said = await app.tool('list_markets', { sport: 'nba' });
    expect(said.text).toBe('The games were not shown (node-failed).');
  });

  it("shows an identity's failure as the identity not shown, and its reference as read-failed, the game still listed", async () => {
    const app = await start({ node: nodeAt(H, { 'games.getOpenGames(0,70)': 'open.three' }), courier: booksCourier(book470) });
    const game = (await listing(app)).games[0];
    expect(game).toMatchObject({ gameId: '470', identity: { shown: false, why: 'node-failed' }, reference: { shown: false, why: 'read-failed' } });
  });
});

describe('the sides follow the chain, and a side shows what a bettor can stake, not what the maker pays', () => {
  it('names each side of 470 and 472 by position type: 0 is home or over, and reads its quotes on the other side', async () => {
    const app = await start({
      reference: reference470(),
      node: listNode('open.three', { 'games.getGameIdentity(472)': 'identity.472' }),
      courier: booksCourier(
        {
          gameId: '470',
          sides: [
            { market: ML, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-227')] },
            { market: SPREAD_470, side: 'B', quotes: [quoteOf('maker-470-spread-76ers-minus-1.5-191')] },
            { market: TOTAL_470, side: 'A', quotes: [] },
          ],
        },
        {
          gameId: '472',
          sides: [
            { market: SPREAD_472, side: 'A', quotes: [] },
            { market: TOTAL_472, side: 'A', quotes: [quoteOf('maker-472-total-over-6.5-210')] },
          ],
        },
      ),
    });
    const read = await listing(app, 'window_hours=48');
    const sides = read.games.map((g) => {
      if (!g.markets.shown) throw new Error('markets not shown');
      return g.markets.value.markets.map((m) => [g.gameId, m.market, m.lineTicks, Object.entries(m.sides).map(([name, s]) => [name, s.positionType, s.quotes.live])]);
    });
    expect(sides).toEqual([
      [
        ['470', 'moneyline', 0, [['home', 0, 0], ['away', 1, 1]]],
        ['470', 'spread', 15, [['home', 0, 1], ['away', 1, 0]]],
        ['470', 'total', 2270, [['over', 0, 0], ['under', 1, 0]]],
      ],
      [
        ['472', 'spread', -15, [['home', 0, 0], ['away', 1, 0]]],
        ['472', 'total', 65, [['over', 0, 0], ['under', 1, 1]]],
      ],
      [],
    ]);
    const said = await app.tool('list_markets', {});
    expect(said.text).toContain(`Spread, home +1.5, the book at block 98454010`);
    expect(said.text).toContain(`"${HAWKS}" (home) +1.5: +109 (2.09) fill bound 0.0455 USDC`);
    expect(said.text).toContain('Under 6.5: -110 (1.90) fill bound 0.033 USDC');
    expect(said.text).toContain('"San Jose Sharks" (away) +1.5: no quote posted (0 live).');
    expect(said.text).toContain('spread home 1.5 at -110, away at -110');
  });

  it('gives bettor capacity 127 for payable 100 at tick 227, and 25,400 for payable 20,000', async () => {
    const small = { gameId: '470', sides: [{ market: ML, side: 'A' as const, quotes: [quoteOf('maker-470-moneyline-hawks-227', { payable: '100' })] }] };
    const level = async (book: BookFixture) => {
      const markets = (await listing(await start({ node: listNode('open.three'), courier: booksCourier(book) }))).games[0]?.markets;
      if (markets?.shown !== true) throw new Error('markets not shown');
      const away = markets.value.markets[0]?.sides.away;
      if (away?.levels.shown !== true) throw new Error('levels not shown');
      return away.levels.value[0];
    };
    expect(await level(small)).toMatchObject({ bettorCapacity: '127', minStake: '200' });
    expect(await level(book470)).toMatchObject({ bettorCapacity: '25400', minStake: '200' });
  });
});

describe('the listing in pages', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const OPEN_SELECTOR = calldata('games.getOpenGames(0,70)').slice(0, SELECTOR_LENGTH);
  const IDENTITY_SELECTOR = calldata('games.getGameIdentity(470)').slice(0, SELECTOR_LENGTH);
  const GAMES = contractOf('games.getGameStatus(470)');
  const openPage = (ids: number[], total: number): CallAnswer => ({
    result: coder.encode([`${OPEN_ROW}[]`, 'uint256'], [ids.map((id) => [id, VERIFIED, START, WINDOW, 0, 0, 'nba', START]), total]),
  });
  const openCall = (offset: number): string => `${OPEN_SELECTOR}${coder.encode(['uint256', 'uint256'], [offset, OPEN_PAGE]).slice(2)}`;
  const identityOf = (id: number): CallAnswer => ({
    result: coder.encode(['string', 'string', 'string', 'uint64', '(uint8,string)[]'], ['nba', `Home ${String(id)}`, `Away ${String(id)}`, START, []]),
  });
  const identityCall = (id: number): string => `${IDENTITY_SELECTOR}${coder.encode(['uint256'], [id]).slice(2)}`;

  it('shows ten games, counts the rest, and continues at the eleventh at the same block', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => FIRST_PAGED_GAME + i);
    const calls: Record<string, CallAnswer> = {
      [callKey(H.hash, GAMES, openCall(0))]: openPage(ids, ids.length),
      [callKey(H.hash, GAMES, openCall(SHOWN))]: openPage(ids.slice(SHOWN), ids.length),
    };
    for (const id of ids) calls[callKey(H.hash, GAMES, identityCall(id))] = identityOf(id);
    const app = await start({ node: { latest: H, byNumber: { [H.number]: H }, calls }, courier: booksCourier() });
    const first = await listing(app);
    expect(first.games.map((g) => g.gameId)).toEqual(ids.slice(0, SHOWN).map(String));
    expect(first.gamesNotShown).toBe(ids.length - SHOWN);
    expect(first.next).toBe(`v3.${H.number}.${H.hash}.${String(SHOWN)}.nba.48`);
    expect(app.courier.requests.filter((r) => r.query.get('scorer') === null)).toHaveLength(SHOWN);
    const second = await listing(app, `cursor=${first.next ?? ''}`);
    expect(second.position).toBe(SHOWN);
    expect(second.block).toEqual(H);
    expect(second.games.map((g) => g.gameId)).toEqual(ids.slice(SHOWN).map(String));
    expect(second).not.toHaveProperty('next');
    const said = await app.tool('list_markets', { sport: 'nba' });
    expect(said.text).toContain('Showing 10 of 12 games listed; ask for one sport or the next page.');
    expect(said.text).toContain(`Next page, at the same block: cursor ${first.next ?? ''}`);
  });
});

describe('the arguments and the setting', () => {
  it('refuses an argument with 400 and reads nothing', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470) });
    expect(await app.get('/v1/markets?sport=cricket')).toEqual({
      status: 400,
      body: { error: 'sport must be one of: mlb, nba, ncaab, ncaaf, nfl, nhl', code: 'INVALID_PARAM' },
    });
    expect(await app.get('/v1/markets?window_hours=1.5')).toEqual({
      status: 400,
      body: { error: 'window_hours must be a whole number from 1 to 168', code: 'INVALID_PARAM' },
    });
    expect(app.node.requests).toEqual([]);
  });

  it('refuses a cursor whose block the node no longer has at its height', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470) });
    const gone = `v3.${H.number}.0x${'ee'.repeat(32)}.0.nba.48`;
    expect((await app.get(`/v1/markets?cursor=${gone}`)).body).toEqual({ shown: false, why: 'continuation-block-gone' });
  });

  it('answers 503 NOT_CONFIGURED without a node', async () => {
    const app = await start({ node: listNode('open.three'), courier: booksCourier(book470), notConfigured: 'node' });
    expect((await app.get('/v1/markets')).status).toBe(503);
    expect(app.courier.requests).toEqual([]);
  });
});

const OUTSIDE = { scorer: '0x7777777777777777777777777777777777777777', lineTicks: 0 };
const HEADER =
  "Open games on Ospex, read at block 98454007 (Fri Dec 4, 7:15:00 am ET). Prices are for the bettor, in American odds with the decimal odds beside them, both rounded toward the bettor's worse price. At each price, both amounts are for the largest single quote. A later bet may not fill.";
const GAME_470 =
  'Game 470 ("nba"): away "Philadelphia 76ers" at home "Atlanta Hawks". Starts Fri Dec 4, 7:00 pm ET. Each quote has its own end time. Fills end Sat Dec 5, 7:00 pm ET, or once the game is scored.';
const REFERENCE_470 =
  '  Reference odds, from outside Ospex and not quotes on it: moneyline away -122, home +102; spread home 1.5 at -110, away at -110; total 227, over -110, under -110.';
const MONEYLINE_PAGE = '  Moneyline, the book at block 98454010 (Fri Dec 4, 7:15:06 am ET):';
const NOT_LISTED_NBA = 'Not listed: 2 of another sport.';
const REFERENCE_472 =
  '  Reference odds, from outside Ospex and not quotes on it: moneyline away +154, home -176; spread home -1.5 at -115, away at -105; total 6.5, over -112, under -108.';
const SPREAD_472_SAID = [
  '  Spread, home -1.5, the book at block 98454010 (Fri Dec 4, 7:15:06 am ET):',
  `    "${SHARKS}" (away) +1.5: -125 (1.80) fill bound 0.025 USDC, smallest stake by this read 0.0002 USDC (1 live).`,
  `    "${ISLANDERS}" (home) -1.5: +109 (2.09) fill bound 0.0182 USDC, smallest stake by this read 0.0002 USDC (1 live).`,
].join('\n');

/** The one game listed for nba at H, 470, with its book `book` and its reference rows. */
async function only470(book: Omit<BookFixture, 'gameId'>): Promise<{ game: Game | undefined; text: string }> {
  const app = await start({ node: listNode('open.three'), courier: booksCourier({ gameId: '470', ...book }), reference: reference470() });
  const game = (await listing(app)).games[0];
  return { game, text: (await app.tool('list_markets', { sport: 'nba' })).text };
}

describe("a chain answer whose field cannot be read is the game's identity not shown, and the rest is kept", () => {
  const cases: [string, string][] = [
    ['a team name', HAWKS],
    ["a hint's id", KEY_470],
  ];
  for (const [what, text] of cases) {
    it(`lists game 470 with its identity not shown when it holds ${what} that is not UTF-8, the other games whole; and the unchanged one shown`, async () => {
      const more = { 'games.getGameIdentity(470)': invalidUtf8('identity.470', text), 'games.getGameIdentity(472)': 'identity.472', 'games.getGameIdentity(473)': 'identity.473' };
      const app = await start({ node: listNode('open.three', more), courier: booksCourier(book470) });
      const answer = await app.get('/v1/markets?window_hours=48');
      expect(answer.status).toBe(200);
      const body = answer.body as MarketsAnswer;
      if (!body.shown) throw new Error(`not shown: ${body.why}`);
      const games = body.value.games;
      expect(games.map((g) => g.gameId)).toEqual(['470', '472', '473']);
      expect(games[0]).toMatchObject({ identity: { shown: false, why: 'node-answer-malformed' }, markets: { shown: true } });
      expect(games[1]?.identity).toMatchObject({ shown: true, value: { home: 'New York Islanders', away: 'San Jose Sharks' } });
      expect(games[2]?.identity).toMatchObject({ shown: true, value: { home: 'St. Louis Blues', away: 'Chicago Blackhawks' } });
      const unchanged = await start({ node: listNode('open.three', { 'games.getGameIdentity(472)': 'identity.472', 'games.getGameIdentity(473)': 'identity.473' }), courier: booksCourier(book470) });
      expect((await listing(unchanged, 'window_hours=48')).games[0]?.identity).toMatchObject({ shown: true, value: { home: HAWKS, away: SIXERS } });
    });
  }
});

describe('the fill bound and the smallest stake by this read, said apart', () => {
  it('says tick 227 with 100 remaining and a minimum of 100 as a fill bound of 0.000127 USDC and a smallest stake of 0.0002 USDC', async () => {
    const { game, text } = await only470({ sides: [{ market: ML, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-227-minfill-100')] }] });
    expect(game?.markets).toMatchObject({ shown: true, value: { markets: [{ sides: { away: { levels: { shown: true, value: [{ makerOddsTick: 227, bettorCapacity: '127', minStake: '200' }] } } } }] } });
    expect(text.split('\n')[0]).toBe(HEADER);
    expect(text).toContain('"Philadelphia 76ers" (away) to win: -127 (1.78) fill bound 0.000127 USDC, smallest stake by this read 0.0002 USDC (1 live).');
  });
});

describe('no quote is said to be posted unless the page read to its end held none', () => {
  it('says a live quote too small for any stake is not a quote a stake can take, not that none is posted', async () => {
    const { game, text } = await only470({ sides: [{ market: ML, side: 'A', quotes: [quoteOf('maker-470-moneyline-hawks-150', { remaining: '100', payable: '100' })] }] });
    expect(game?.markets).toMatchObject({
      shown: true,
      value: { markets: [{ sides: { away: { quotes: { live: 1 }, levels: { shown: true, value: [] }, untakeable: 1, complete: true } } }] },
    });
    expect(text).toBe(
      [
        HEADER,
        GAME_470,
        REFERENCE_470,
        MONEYLINE_PAGE,
        '    "Philadelphia 76ers" (away) to win: no quote a stake can take on the page read; 1 too small for any stake (1 live).',
        '    "Atlanta Hawks" (home) to win: no quote posted (0 live).',
        NOT_LISTED_NBA,
      ].join('\n'),
    );
  });

  it('says no market of the betting set was read when the only market is under an outside contract', async () => {
    const { game, text } = await only470({ sides: [{ market: OUTSIDE, side: 'A', quotes: [] }] });
    expect(game?.markets).toMatchObject({ shown: true, value: { markets: [], marketsNotRead: 0, listComplete: true, otherScorers: [OUTSIDE] } });
    expect(text).toBe(
      [HEADER, GAME_470, REFERENCE_470, '  No market of the betting set was read.', '  1 markets under a contract outside the betting set, not read.', NOT_LISTED_NBA].join('\n'),
    );
  });

  it('says no quote is posted on the fully read markets only, beside a market under an outside contract', async () => {
    const { game, text } = await only470({ sides: [{ market: ML, side: 'A', quotes: [] }, { market: OUTSIDE, side: 'A', quotes: [] }] });
    expect(game?.markets).toMatchObject({
      shown: true,
      value: { markets: [{ market: 'moneyline', sides: { away: { levels: { shown: true, value: [] }, untakeable: 0, complete: true } } }], otherScorers: [OUTSIDE] },
    });
    expect(text).toBe(
      [
        HEADER,
        GAME_470,
        REFERENCE_470,
        '  No quote posted on the fully read markets of the betting set.',
        MONEYLINE_PAGE,
        '    "Philadelphia 76ers" (away) to win: no quote posted (0 live).',
        '    "Atlanta Hawks" (home) to win: no quote posted (0 live).',
        '  1 markets under a contract outside the betting set, not read.',
        NOT_LISTED_NBA,
      ].join('\n'),
    );
  });
});

describe("a home favourite's spread, its reference odds different by side, and its two sides' different quotes", () => {
  it("lists game 472's spread with the Islanders -1.5 at home, each side's own quote, and the reference odds by side", async () => {
    const book: BookFixture = {
      gameId: '472',
      sides: [
        { market: SPREAD_472, side: 'A', quotes: [quoteOf('maker-472-spread-islanders-minus-1.5-225')] },
        { market: SPREAD_472, side: 'B', quotes: [quoteOf('maker-472-spread-sharks-plus-1.5-191')] },
      ],
    };
    const more = { 'games.getGameIdentity(472)': 'identity.472', 'games.getGameIdentity(473)': 'identity.473' };
    const app = await start({ node: listNode('open.three', more), courier: booksCourier(book470, book), reference: reference472() });
    const game = (await listing(app, 'window_hours=48')).games.find((g) => g.gameId === '472');
    expect(game?.reference).toMatchObject({
      shown: true,
      value: {
        spread: { homeLine: -1.5, awayLine: 1.5, homeOddsAmerican: -115, awayOddsAmerican: -105 },
        total: { line: 6.5, overOddsAmerican: -112, underOddsAmerican: -108 },
      },
    });
    expect(game?.markets).toMatchObject({
      shown: true,
      value: {
        markets: [
          {
            market: 'spread',
            lineTicks: -15,
            sides: {
              home: { positionType: 0, levels: { shown: true, value: [{ makerOddsTick: 191, priceAmerican: '+109', bettorCapacity: '18200', minStake: '200' }] } },
              away: { positionType: 1, levels: { shown: true, value: [{ makerOddsTick: 225, priceAmerican: '-125', bettorCapacity: '25000', minStake: '200' }] } },
            },
          },
        ],
      },
    });
    const text = (await app.tool('list_markets', {})).text;
    expect(text).toContain(REFERENCE_472);
    expect(text).toContain(SPREAD_472_SAID);
  });
});

/** A made-up quote at tick 166 with `risk` remaining and payable, under a made-up hash: the listing reads no record. */
function at166(orderHash: string, risk: string, recordNumber: number): QuoteFixture {
  return { ...quoteOf('maker-470-moneyline-hawks-166'), orderHash, remaining: risk, payable: risk, recordNumber };
}

describe('a level is its largest single quote, never a sum', () => {
  const SMALL = `0x${'a1'.repeat(32)}`;
  const MIDDLE = `0x${'a3'.repeat(32)}`;

  it('shows the three best of four takeable prices, the largest single quote of three at one tick, and the untakeable count', async () => {
    const quotes = [
      quoteOf('maker-470-moneyline-hawks-150', { remaining: '100', payable: '100', recordNumber: 6 }),
      at166(SMALL, '1000', 7),
      quoteOf('maker-470-moneyline-hawks-166', { minFill: '1000', recordNumber: 8 }),
      at166(MIDDLE, '5000', 9),
      quoteOf('maker-470-moneyline-hawks-200-minfill-1000'),
      quoteOf('maker-470-moneyline-hawks-227'),
      quoteOf('maker-470-moneyline-hawks-250'),
    ];
    const { game, text } = await only470({ sides: [{ market: ML, side: 'A', quotes }] });
    expect(game?.markets).toMatchObject({
      shown: true,
      value: {
        markets: [
          {
            sides: {
              away: {
                quotes: { live: 7 },
                levels: {
                  shown: true,
                  value: [
                    { makerOddsTick: 166, quotes: 3, bettorCapacity: '9966', minStake: '700', priceAmerican: '+151', priceDecimal: '2.51' },
                    { makerOddsTick: 200, quotes: 1, bettorCapacity: '20000', minStake: '1000', priceAmerican: '+100', priceDecimal: '2.00' },
                    { makerOddsTick: 227, quotes: 1, bettorCapacity: '25400', minStake: '200', priceAmerican: '-127', priceDecimal: '1.78' },
                  ],
                },
                untakeable: 1,
                complete: true,
              },
            },
          },
        ],
      },
    });
    expect(text).toContain(
      '"Philadelphia 76ers" (away) to win: +151 (2.51) fill bound 0.009966 USDC, smallest stake by this read 0.0007 USDC; +100 (2.00) fill bound 0.02 USDC, smallest stake by this read 0.001 USDC; -127 (1.78) fill bound 0.0254 USDC, smallest stake by this read 0.0002 USDC; 1 too small for any stake (7 live).',
    );
  });
});

describe("an open list whose field cannot be read is the open list's malformed answer", () => {
  it('answers 200 with the listing not shown when a league of the open list is not UTF-8, and shows the unchanged list', async () => {
    const app = await start({ node: listNode('open.three', { 'games.getOpenGames(0,70)': invalidUtf8('open.three', 'nba') }), courier: booksCourier(book470) });
    const answer = await app.get('/v1/markets?window_hours=48');
    expect(answer).toEqual({ status: 200, body: { shown: false, why: 'node-answer-malformed' } });
    const unchanged = await start({ node: listNode('open.three'), courier: booksCourier(book470) });
    expect((await listing(unchanged)).games.map((g) => g.gameId)).toEqual(['470']);
  });
});
