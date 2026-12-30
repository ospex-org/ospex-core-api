/**
 * The close that `GET /v1/benchmark/pick/...` and `GET /v1/benchmark/ledger` show with a pick.
 *
 * Both routes are asked over HTTP, through the real router and the real database client, against a server that filters
 * its rows by the query it gets. So each case asserts the JSON that a reader gets.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyFilters,
  applyPage,
  startFakePostgrest,
  type CapturedRequest,
  type FakePostgrest,
  type FakeReply,
} from './helpers/fakePostgrest.js';

type Row = Record<string, unknown>;

const LEDGER = 'benchmark_pick_ledger';
const CLOSES = 'closing_lines';
const PARTICIPANT = 'arm-one';
const FEEDS_GAME = '017495e7-241b-47fd-877f-34a44347c3e4';
const OUR_GAME = '9f2c1d84-77aa-4b31-8e05-1c6b0a2f5d33';
const FEEDS_CLOSE_AT = '2026-08-27T22:39:25.807123+00:00';
const OUR_CLOSE_AT = '2026-12-29T23:58:11.204518+00:00';
const FEEDS_CLOSING_PRICE = 1.89286;
const OUR_CLOSING_PRICE = 1.86957;
const FEEDS_CLOSING_PRICE_AMERICAN = -112;
const OUR_CLOSING_PRICE_AMERICAN = -115;
const HELD_BACK = {
  line: null,
  awayLine: null,
  homeLine: null,
  priceDecimal: null,
  priceAmerican: null,
  noNumberReason: 'not known to come from several bookmakers',
};

/** A pick of the summer's run, with the close that its ledger row copied from the one feed. */
function feedsPick(over: Row = {}): Row {
  return {
    participant_id: PARTICIPANT,
    participant_name: 'Arm One',
    lab_id: 'lab',
    cohort_id: 'cohort-2026-08-27',
    network: 'polygon',
    slate_date: '2026-08-27',
    game_id: FEEDS_GAME,
    away_team_name: 'New York Yankees',
    away_team_abbreviation: 'NYY',
    home_team_name: 'Toronto Blue Jays',
    home_team_abbreviation: 'TOR',
    start_time: '2026-08-27T22:40:00+00:00',
    game_status: 'final',
    away_score: 8,
    home_score: 2,
    sport: 'mlb',
    market: 'moneyline',
    selection: 'New York Yankees',
    line: null,
    pick_price_decimal: 1.95238,
    closing_line: null,
    closing_price_decimal: FEEDS_CLOSING_PRICE,
    closing_captured_at: FEEDS_CLOSE_AT,
    clv_pct: -1.4022,
    margin_adjusted_clv_pct: 2.9812,
    unscored_reason: null,
    scoring_policy_version: 'scoring-v0.6.2',
    clv_scored_at: '2026-08-31T15:26:53.778+00:00',
    held_out_of_primary: false,
    primary_axis: null,
    axis_valuation: null,
    axis_trend: null,
    axis_consensus: null,
    axis_news: null,
    axis_softness: null,
    primary_expectation: null,
    fill_tx_hash: null,
    filled_at: null,
    stake_usdc: null,
    fill_price_decimal: null,
    result: 'no_fill',
    net_usdc: 0,
    settlement_tx_hash: null,
    claim_tx_hash: null,
    as_of: '2026-09-06T07:30:00+00:00',
    source_decision_id: 101,
    run_id: 'run-1',
    forecast_digest: null,
    rationale_digest: null,
    seal_source_sha256: null,
    reveal_source_sha256: null,
    ...over,
  };
}

/** A pick whose close is made from several bookmakers' prices. */
function ourPick(over: Row = {}): Row {
  return feedsPick({
    game_id: OUR_GAME,
    slate_date: '2026-12-29',
    closing_price_decimal: OUR_CLOSING_PRICE,
    closing_captured_at: OUR_CLOSE_AT,
    source_decision_id: 202,
    ...over,
  });
}

function closeRow(over: Row = {}): Row {
  return {
    network: 'polygon',
    jsonodds_id: FEEDS_GAME,
    market: 'moneyline',
    source: 'one-feed',
    value_captured_at: FEEDS_CLOSE_AT,
    ...over,
  };
}

function ourCloseRow(over: Row = {}): Row {
  return closeRow({ jsonodds_id: OUR_GAME, source: 'ospex_blend', value_captured_at: OUR_CLOSE_AT, ...over });
}

let tables: Record<string, Row[]>;
let failing: string | null;
let database: FakePostgrest;
let api: Server;

function answer(req: CapturedRequest): FakeReply {
  const table = req.path.replace('/rest/v1/', '');
  if (table === failing) return { status: 500, body: { code: 'XX000', message: 'the read failed' } };
  return { body: applyPage(applyFilters(tables[table] ?? [], req.params), req.params) };
}

async function get(path: string): Promise<{ status: number; body: Row }> {
  const { port } = api.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${String(port)}/v1${path}`);
  return { status: res.status, body: (await res.json()) as Row };
}

async function servedPick(game: string, market: string): Promise<Row> {
  const { status, body } = await get(`/benchmark/pick/${PARTICIPANT}/${game}/${market}`);
  expect(status).toBe(200);
  expect(body.state).toBe('published');
  return body.pick as Row;
}

async function servedRows(): Promise<Row[]> {
  const { status, body } = await get(`/benchmark/ledger?participantId=${PARTICIPANT}`);
  expect(status).toBe(200);
  return body.rows as Row[];
}

const ROUTES: Array<[string, (game: string, market?: string) => Promise<Row | undefined>]> = [
  ['the pick', (game, market = 'moneyline') => servedPick(game, market)],
  [
    'the ledger',
    async (game, market = 'moneyline') => (await servedRows()).find((r) => (r.game as Row).gameId === game && r.market === market),
  ],
];

/** Each market that has a line, with the pick's own line, the line of its close, and the form that the close is served in. */
const LINES: Array<[string, Row, Row]> = [
  ['spread', { line: -1.5, closing_line: -2.5 }, { line: null, awayLine: 2.5, homeLine: -2.5 }],
  ['total', { selection: 'over', line: 8.5, closing_line: 9 }, { line: 9, awayLine: null, homeLine: null }],
];

beforeEach(async () => {
  failing = null;
  tables = {
    [LEDGER]: [feedsPick(), ourPick()],
    [CLOSES]: [closeRow(), ourCloseRow()],
    benchmark_pick_ledger_conflicts: [],
    benchmark_pick_writeups: [],
    benchmark_decisions: [],
  };
  database = await startFakePostgrest(answer);
  vi.resetModules();
  vi.doMock('../src/lib/env.js', async (load) => ({
    ...(await load<object>()),
    loadConfig: () => ({
      supabaseUrl: database.url,
      supabaseServiceRoleKey: 'a-made-up-value',
      network: 'polygon',
      benchmarkPublicMinSlateDate: '2026-08-15',
    }),
  }));
  vi.doMock('../src/lib/logger.js', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    formatError: String,
  }));
  const { getBenchmarkPickHandler } = await import('../src/v1/benchmark/pick.js');
  const { getBenchmarkLedgerHandler } = await import('../src/v1/benchmark/ledger.js');
  const app = express();
  app.get('/v1/benchmark/pick/:participantId/:gameId/:market', getBenchmarkPickHandler);
  app.get('/v1/benchmark/ledger', getBenchmarkLedgerHandler);
  api = createServer(app);
  await new Promise<void>((resolve) => {
    api.listen(0, '127.0.0.1', resolve);
  });
});

afterEach(async () => {
  await new Promise((resolve) => {
    api.close(resolve);
    api.closeAllConnections();
  });
  await database.close();
  vi.doUnmock('../src/lib/env.js');
  vi.doUnmock('../src/lib/logger.js');
  vi.resetModules();
});

describe.each(ROUTES)('the close that %s shows', (_route, served) => {
  it("is without its price where it is one feed's own, and the pick keeps its side, its price and its grade", async () => {
    const pick = await served(FEEDS_GAME);
    expect(pick?.closing).toEqual({ ...HELD_BACK, capturedAt: FEEDS_CLOSE_AT, ready: true });
    expect(pick).toMatchObject({
      selection: 'New York Yankees',
      selectionLabel: 'New York Yankees -105',
      selectionSide: 'away',
      priceDecimal: 1.95238,
      priceAmerican: -105,
      clv: { pct: -1.4022, marginAdjustedPct: 2.9812, unscoredReason: null, scoringPolicyVersion: 'scoring-v0.6.2' },
    });
  });

  it('has its price where the close is made from several bookmakers\' prices', async () => {
    expect((await served(OUR_GAME))?.closing).toEqual({
      line: null,
      awayLine: null,
      homeLine: null,
      priceDecimal: OUR_CLOSING_PRICE,
      priceAmerican: OUR_CLOSING_PRICE_AMERICAN,
      noNumberReason: null,
      capturedAt: OUR_CLOSE_AT,
      ready: true,
    });
  });

  it.each(LINES)("is without its line on a %s where it is one feed's own, and the pick keeps its own line", async (market, lines) => {
    tables[LEDGER] = [feedsPick({ market, ...lines })];
    tables[CLOSES] = [closeRow({ market })];
    const pick = await served(FEEDS_GAME, market);
    expect(pick?.closing).toEqual({ ...HELD_BACK, capturedAt: FEEDS_CLOSE_AT, ready: true });
    expect(pick?.homeLine ?? pick?.line).toBe(lines.line);
  });

  it.each(LINES)("has its line on a %s where the close is made from several bookmakers' prices", async (market, lines, form) => {
    tables[LEDGER] = [ourPick({ market, ...lines })];
    tables[CLOSES] = [ourCloseRow({ market })];
    expect((await served(OUR_GAME, market))?.closing).toMatchObject({ ...form, priceDecimal: OUR_CLOSING_PRICE, noNumberReason: null });
  });

  it('is without its price, and says why, where the ledger has no time for it', async () => {
    tables[LEDGER] = [feedsPick({ closing_captured_at: null })];
    tables[CLOSES] = [closeRow({ value_captured_at: null })];
    expect((await served(FEEDS_GAME))?.closing).toEqual({ ...HELD_BACK, capturedAt: null, ready: false });
  });

  it('is without its price where the close was taken again after the ledger copied it', async () => {
    tables[CLOSES] = [closeRow({ source: 'ospex_blend', value_captured_at: OUR_CLOSE_AT })];
    expect((await served(FEEDS_GAME))?.closing).toMatchObject(HELD_BACK);
  });

  it.each([
    ['no close is stored for the game', []],
    ['only another market of the game has one of ours', [ourCloseRow({ market: 'total' })]],
    ['only another network has one of ours', [ourCloseRow({ network: 'amoy' })]],
    ['the stored close has no time', [ourCloseRow({ value_captured_at: null })]],
  ])('is without its price where %s', async (_why, closes) => {
    tables[CLOSES] = closes;
    expect((await served(OUR_GAME))?.closing).toMatchObject(HELD_BACK);
  });

  it('says why also where the ledger has the time of a close alone', async () => {
    tables[LEDGER] = [feedsPick({ closing_price_decimal: null })];
    expect((await served(FEEDS_GAME))?.closing).toEqual({ ...HELD_BACK, capturedAt: FEEDS_CLOSE_AT, ready: true });
  });

  it('gives no reason where no close was taken', async () => {
    tables[LEDGER] = [ourPick({ closing_price_decimal: null, closing_captured_at: null, clv_pct: null, unscored_reason: 'close_missing' })];
    expect((await served(OUR_GAME))?.closing).toEqual({ ...HELD_BACK, noNumberReason: null, capturedAt: null, ready: false });
  });
});

describe('the ledger', () => {
  it('serves each pick of a page by its own close', async () => {
    tables[LEDGER] = [
      feedsPick(),
      ourPick(),
      ourPick({ market: 'total', selection: 'over', line: 8.5, closing_line: 8.5, source_decision_id: 203 }),
      feedsPick({ market: 'total', selection: 'over', line: 8.5, closing_line: 9, source_decision_id: 102 }),
    ];
    tables[CLOSES] = [closeRow(), closeRow({ market: 'total' }), ourCloseRow(), ourCloseRow({ market: 'total' })];
    const rows = await servedRows();
    expect(rows.map((r) => [r.decisionId, (r.closing as Row).priceAmerican])).toEqual([
      [203, OUR_CLOSING_PRICE_AMERICAN],
      [202, OUR_CLOSING_PRICE_AMERICAN],
      [102, null],
      [101, null],
    ]);
  });
});

describe('both routes', () => {
  const PATHS = [`/benchmark/pick/${PARTICIPANT}/${FEEDS_GAME}/moneyline`, `/benchmark/ledger?participantId=${PARTICIPANT}`];

  it.each(PATHS)("have the feed's price nowhere in the answer: %s", async (path) => {
    const { body } = await get(path);
    const numbers = JSON.stringify(body).match(/-?\d+(\.\d+)?/g)?.map(Number);
    expect(numbers).toContain(1.95238);
    expect(numbers).not.toContain(FEEDS_CLOSING_PRICE);
    expect(numbers).not.toContain(FEEDS_CLOSING_PRICE_AMERICAN);
  });

  it.each(PATHS)('say how the grade was worked: %s', async (path) => {
    const { METHODOLOGY } = await import('../src/v1/benchmark/standingsProject.js');
    const { economicClvPct, marginAdjustedClvPct, devigMethod } = METHODOLOGY;
    expect((await get(path)).body.methodology).toEqual({ economicClvPct, marginAdjustedClvPct, devigMethod });
  });

  it.each(PATHS)('answer an error, and no pick, where the closes cannot be read: %s', async (path) => {
    failing = CLOSES;
    const { status, body } = await get(path);
    expect(status).toBe(500);
    expect(body).toEqual({ error: 'Failed to read the benchmark projection.', code: 'INTERNAL_ERROR' });
  });

  it.each(PATHS)('only read the database: %s', async (path) => {
    await get(path);
    expect(database.requests.length).toBeGreaterThan(1);
    expect(new Set(database.requests.map((r) => r.method))).toEqual(new Set(['GET']));
  });
});
