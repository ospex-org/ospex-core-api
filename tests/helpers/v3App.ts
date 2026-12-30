import { createServer, type Server } from 'node:http';
import { vi } from 'vitest';
import type { Config } from '../../src/lib/env.js';
import { isRecord } from '../../src/lib/guards.js';
import { GAME_KEY_COLUMN } from '../../src/v1/utils/gameByKey.js';
import { COURIER_PLACEHOLDER, startFakeCourier, type CourierResponder, type FakeCourier } from './fakeCourier.js';
import { startFakeNode, type FakeNode, type NodeWorld } from './fakeNode.js';
import type { FakePostgrest, FakeReply, CapturedRequest, Hold } from './fakePostgrest.js';
import { startBook, type Row, type Tables } from './mcpBook.js';
import { BLEND_COLUMNS } from './blendRow.js';

export interface V3Setup {
  node: NodeWorld;
  courier: CourierResponder;
  /** The games data a v3 read finds its reference odds in: the games row by its seat-3 key, the teams, the current odds. */
  reference?: Tables;
  /** Answers a games-data request itself when it returns a reply. */
  referenceOverride?: (request: CapturedRequest, index: number) => FakeReply | undefined;
  /** What the answer to a games-data request waits for. */
  referenceHold?: Hold;
  /** Leaves the courier's or the node's address out of the configuration. */
  notConfigured?: 'courier' | 'node';
  /** Values of the app's configuration that the test sets, over the ones that this helper sets. */
  config?: Partial<Config>;
}

export interface Log {
  error: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  fatal: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
}

export interface ToolCall {
  text: string;
  isError: boolean;
}

export interface V3App {
  url: string;
  node: FakeNode;
  courier: FakeCourier;
  database: FakePostgrest;
  log: Log;
  /** A GET of `path` from the app: its status and its parsed body. */
  get(path: string): Promise<{ status: number; body: unknown }>;
  /** One `tools/call` through `/mcp`, as one JSON-RPC message: the tool's text and whether it is an error. */
  tool(name: string, args: Record<string, unknown>): Promise<ToolCall>;
  close(): Promise<void>;
}

/** The made-up game key and teams of the games data's game 470 row, as the games set names them. */
export const KEY_470 = '56e30121-85e5-4578-aa19-f9e1b29ba158';
export const HAWKS = 'Atlanta Hawks';
export const SIXERS = 'Philadelphia 76ers';
const HAWKS_ID = 'team-hawks';
const SIXERS_ID = 'team-76ers';
const NETWORK = 'polygon';
const GAMES_START = '2026-12-05T00:00:00+00:00';

/** Game 470's games-data rows: its games row, its two teams and its three markets' odds, as they were served on 12/4. */
export function reference470(): Tables {
  const stamps = (poll: string, changed: string): Row => ({
    upstream_last_updated: '2026-12-04T12:10:52+00:00',
    poll_captured_at: poll,
    changed_at: changed,
  });
  const odds = (market: string, line: number | null, away: number, home: number, stamped: Row): Row => ({
    network: NETWORK,
    [GAME_KEY_COLUMN]: KEY_470,
    market,
    line,
    away_odds_american: away,
    home_odds_american: home,
    ...stamped,
    ...BLEND_COLUMNS,
  });
  return {
    games: [{ network: NETWORK, [GAME_KEY_COLUMN]: KEY_470, match_time: GAMES_START, sport: 'nba', home_team_id: HAWKS_ID, away_team_id: SIXERS_ID }],
    teams: [
      { id: HAWKS_ID, name: HAWKS, abbrev: 'ATL' },
      { id: SIXERS_ID, name: SIXERS, abbrev: 'PHI' },
    ],
    current_odds: [
      odds('moneyline', null, -122, 102, stamps('2026-12-04T12:18:27.511+00:00', '2026-12-04T06:25:17.134+00:00')),
      odds('spread', 1.5, -110, -110, stamps('2026-12-04T12:18:27.599+00:00', '2026-12-04T10:09:24.089+00:00')),
      odds('total', 227, -110, -110, stamps('2026-12-04T12:18:27.672+00:00', '2026-12-04T05:55:16.371+00:00')),
    ],
  };
}

/** The made-up game key and teams of the games data's game 472 row, as the games set names them. */
export const KEY_472 = '19c59cc8-6013-4ace-8a9c-fb918e249949';
export const ISLANDERS = 'New York Islanders';
export const SHARKS = 'San Jose Sharks';

/**
 * Game 472's games-data rows, made up for a test: the home team the favourite by 1.5, and on the spread and the total
 * each side's odds different from the other's. A spread's line is the home team's, and a total's over is in the away column.
 */
export function reference472(): Tables {
  const stamped: Row = {
    upstream_last_updated: '2026-12-04T12:10:52+00:00',
    poll_captured_at: '2026-12-04T12:18:28.001+00:00',
    changed_at: '2026-12-04T09:00:00.000+00:00',
  };
  const odds = (market: string, line: number | null, away: number, home: number): Row => ({
    network: NETWORK,
    [GAME_KEY_COLUMN]: KEY_472,
    market,
    line,
    away_odds_american: away,
    home_odds_american: home,
    ...stamped,
    ...BLEND_COLUMNS,
  });
  return {
    games: [{ network: NETWORK, [GAME_KEY_COLUMN]: KEY_472, match_time: GAMES_START, sport: 'nhl', home_team_id: 'team-islanders', away_team_id: 'team-sharks' }],
    teams: [
      { id: 'team-islanders', name: ISLANDERS, abbrev: 'NYI' },
      { id: 'team-sharks', name: SHARKS, abbrev: 'SJ' },
    ],
    current_odds: [odds('moneyline', null, 154, -176), odds('spread', -1.5, -105, -115), odds('total', 6.5, -112, -108)],
  };
}

const JSON_RPC_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

function toolCallOf(body: unknown): ToolCall {
  const result = isRecord(body) ? body['result'] : undefined;
  if (!isRecord(result)) throw new Error(`the tool call was not answered with a result: ${JSON.stringify(body)}`);
  const content = result['content'];
  const first = Array.isArray(content) ? content[0] : undefined;
  if (!isRecord(first) || typeof first['text'] !== 'string') throw new Error('the tool call answered no text');
  return { text: first['text'], isError: result['isError'] === true };
}

/** A whole configuration for the app under test, its games data at `databaseUrl`, with any value set by `over`. */
export function testConfig(databaseUrl: string, over: Partial<Config> = {}): Config {
  return {
    port: 0,
    nodeEnv: 'test',
    network: NETWORK,
    chainId: 137,
    supabaseUrl: databaseUrl,
    supabaseServiceRoleKey: 'a-made-up-key',
    redactHiddenPublic: true,
    streamChallengeTtlSec: 60,
    streamTokenTtlSec: 3600,
    ownStateSnapshotMaxCommitments: 1000,
    benchmarkHeadlineBasis: 'marginAdjusted.gameLevel',
    benchmarkStandingsWindowDays: 30,
    benchmarkStatsMaxAgeSeconds: 60,
    mcpTakeLinkBaseUrl: 'https://example.invalid',
    ...over,
  };
}

/**
 * The real app on a socket, with its node, its courier and its games data fakes of their own. The courier is configured at
 * the placeholder address, which only the fake's transport reaches; the node and the database are on loopback.
 */
export async function startV3App(setup: V3Setup): Promise<V3App> {
  const node = await startFakeNode(setup.node);
  const courier = await startFakeCourier(setup.courier);
  const tables: Tables = { ...setup.reference };
  const database = await startBook(tables, setup.referenceOverride, setup.referenceHold);
  const config = testConfig(database.url, {
    ...(setup.notConfigured === 'node' ? {} : { alchemyRpcUrl: node.url }),
    ...(setup.notConfigured === 'courier' ? {} : { courierUrl: COURIER_PLACEHOLDER }),
    ...setup.config,
  });
  const log: Log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
  vi.resetModules();
  vi.doMock('../../src/lib/env.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/lib/env.js')>()),
    loadConfig: () => config,
  }));
  vi.doMock('../../src/lib/logger.js', () => ({ logger: log, formatError: String }));
  const { buildApp } = await import('../../src/app.js');
  const server: Server = createServer(buildApp(config, courier.transport));
  server.on('connection', (socket) => socket.unref());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the app is not listening on a port');
  const url = `http://127.0.0.1:${String(address.port)}`;
  let id = 0;

  return {
    url,
    node,
    courier,
    database,
    log,
    get: async (path) => {
      const response = await fetch(`${url}${path}`);
      return { status: response.status, body: await response.json() };
    },
    tool: async (name, args) => {
      id += 1;
      const response = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: JSON_RPC_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      return toolCallOf(await response.json());
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([node.close(), courier.close(), database.close()]);
      vi.doUnmock('../../src/lib/env.js');
      vi.doUnmock('../../src/lib/logger.js');
      vi.resetModules();
    },
  };
}
