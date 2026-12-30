import { createClient } from '@supabase/supabase-js';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setClock } from './helpers/clock.js';
import { applyFilters, applyPage, startFakePostgrest, type FakePostgrest } from './helpers/fakePostgrest.js';

const supabaseMock = vi.hoisted(() => ({ getSupabase: vi.fn() }));
vi.mock('../src/lib/supabase.js', () => supabaseMock);
vi.mock('../src/lib/env.js', () => ({ loadConfig: () => ({ network: 'polygon' }) }));
vi.mock('../src/lib/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const { getOddsHistoryHandler } = await import('../src/v1/analytics.js');

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const GAME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONTESTS: Row[] = [
  { network: 'polygon', contest_id: 105, jsonodds_id: GAME },
  { network: 'polygon', contest_id: 106, jsonodds_id: null },
];
const at = (clock: string): string => `2026-12-28T${clock}:00+00:00`;

const GAMES: Row[] = [{ network: 'polygon', jsonodds_id: GAME, match_time: at('23:00') }];

let fake: FakePostgrest | undefined;
beforeEach(() => setClock(at('18:03')));
afterEach(async () => {
  vi.useRealTimers();
  await fake?.close();
  fake = undefined;
});

function first(clock: string, market: string, line: number | null, away: number | null, home: number | null, source = 'ospex_blend'): Row {
  return { jsonodds_id: GAME, market, line, away_odds_american: away, home_odds_american: home, source, captured_at: at(clock) };
}

function standing(clock: string, market: string, line: number | null, away: number | null, home: number | null, over: Row = {}): Row {
  const row = { network: 'polygon', jsonodds_id: GAME, market, line, away_odds_american: away, home_odds_american: home, source: 'ospex_blend' };
  return { ...row, poll_captured_at: at(clock), ...over };
}

/** A row as the database answers it: only the selected columns, each under its alias. */
function selected(row: Row, select: string): Row {
  return Object.fromEntries(
    select.split(',').map((column) => {
      const [alias, name = alias] = column.trim().split(':');
      if (alias === undefined || name === undefined || !(name in row)) throw new Error(`no such column planted: ${column}`);
      return [alias, row[name]];
    }),
  );
}

async function ask(tables: Tables, contestId = '105', broken?: string): Promise<{ status: number; body: Row }> {
  fake = await startFakePostgrest(({ path, params }) => {
    const table = path.split('/').at(-1) ?? '';
    if (table === broken) return { status: 500, body: { message: 'a made-up database failure', code: 'XX000' } };
    const rows = applyPage(applyFilters({ contests: CONTESTS, games: GAMES, ...tables }[table] ?? [], params), params) as Row[];
    return { body: rows.map((row) => selected(row, params.get('select') ?? '')) };
  });
  supabaseMock.getSupabase.mockReturnValue(createClient(fake.url, 'a-made-up-key'));
  const answer = { status: 0, body: {} as Row };
  const res = {
    status(code: number) {
      answer.status = code;
      return res;
    },
    json(body: unknown) {
      answer.body = JSON.parse(JSON.stringify(body)) as Row;
      return res;
    },
  };
  await getOddsHistoryHandler({ params: { contestId } } as unknown as Request, res as unknown as Response);
  return answer;
}

describe('GET /v1/analytics/odds-history/:contestId', () => {
  it("serves each market's first blend, the one that stands, and how far the lines moved", async () => {
    const { status, body } = await ask({
      odds_history: [
        first('13:30', 'spread', -3.5, -105, -115),
        first('13:00', 'spread', -3, -108, -112),
        first('14:00', 'spread', -4, -110, -110),
        first('15:00', 'spread', -4.5, -110, -110),
        first('12:00', 'total', 224.5, -110, -110),
        first('12:30', 'moneyline', null, 130, -150),
      ],
      current_odds: [
        standing('18:05', 'spread', -4.5, -110, -110),
        standing('18:00', 'total', 226, -105, -115),
        standing('18:05', 'moneyline', null, 147, -175),
      ],
    });
    expect(status).toBe(200);
    expect(body).toEqual({
      contestId: '105',
      jsonoddsId: GAME,
      opener: {
        capturedAt: at('12:00'),
        moneyline: { awayOdds: 2.3, homeOdds: 1.66666 },
        spread: { homeLine: -3, awayLine: 3, awayOdds: 1.92592, homeOdds: 1.89285 },
        total: { line: 224.5, overOdds: 1.90909, underOdds: 1.90909 },
      },
      current: {
        capturedAt: at('18:00'),
        moneyline: { awayOdds: 2.47, homeOdds: 1.57142 },
        spread: { homeLine: -4.5, awayLine: 4.5, awayOdds: 1.90909, homeOdds: 1.90909 },
        total: { line: 226, overOdds: 1.95238, underOdds: 1.86956 },
      },
      lineMovement: {
        spread: { home: { opened: -3, current: -4.5, moved: -1.5 }, away: { opened: 3, current: 4.5, moved: 1.5 } },
        total: { opened: 224.5, current: 226, moved: 1.5 },
      },
    });
  });

  it("never serves another source's row, whichever is older or newer, nor another network's", async () => {
    const { status, body } = await ask({
      odds_history: [
        first('10:00', 'spread', -9.5, -101, -119, 'an-older-source'),
        first('19:00', 'total', 199.5, -102, -118, 'another-source'),
        first('12:00', 'moneyline', null, 130, -150),
      ],
      current_odds: [
        standing('18:00', 'spread', -9.5, -101, -119, { source: 'an-older-source' }),
        standing('18:00', 'total', 199.5, -102, -118, { network: 'amoy' }),
        standing('18:00', 'moneyline', null, 130, -150),
      ],
    });
    const moneyline = { awayOdds: 2.3, homeOdds: 1.66666 };
    expect(status).toBe(200);
    expect(body).toMatchObject({
      opener: { capturedAt: at('12:00'), moneyline },
      current: { capturedAt: at('18:00'), moneyline },
      lineMovement: {},
    });
    expect([Object.keys(body['opener'] as Row), Object.keys(body['current'] as Row)]).toEqual([
      ['capturedAt', 'moneyline'],
      ['capturedAt', 'moneyline'],
    ]);
  });

  it('leaves out each standing market that has no number, and keeps the first one', async () => {
    const { body } = await ask({
      odds_history: [first('12:00', 'total', null, null, null), first('13:00', 'total', 6, -112, -108)],
      current_odds: ['moneyline', 'spread', 'total'].map((market) => standing('18:00', market, null, null, null)),
    });
    expect(body).toMatchObject({
      opener: { capturedAt: at('13:00'), total: { line: 6, overOdds: 1.89285, underOdds: 1.92592 } },
      current: { capturedAt: null },
      lineMovement: {},
    });
    expect(body['current']).toEqual({ capturedAt: null });
  });

  it('answers a contest whose game has no blend with two empty snapshots', async () => {
    const { status, body } = await ask({ odds_history: [], current_odds: [] });
    expect(status).toBe(200);
    expect(body).toEqual({ contestId: '105', jsonoddsId: GAME, opener: { capturedAt: null }, current: { capturedAt: null }, lineMovement: {} });
  });

  it('leaves out the standing number of a game to come once its newest read is more than 186 seconds old, and never the first one', async () => {
    const tables = {
      odds_history: [first('12:00', 'total', 224.5, -110, -110), first('12:30', 'moneyline', null, 130, -150)],
      current_odds: [standing('18:00', 'total', 226, -105, -115), standing('18:05', 'moneyline', null, 147, -175)],
    };
    const wanted = (current: Row, lineMovement: Row): Row => ({
      contestId: '105',
      jsonoddsId: GAME,
      opener: { capturedAt: at('12:00'), moneyline: { awayOdds: 2.3, homeOdds: 1.66666 }, total: { line: 224.5, overOdds: 1.90909, underOdds: 1.90909 } },
      current: { moneyline: { awayOdds: 2.47, homeOdds: 1.57142 }, ...current },
      lineMovement,
    });
    const both = wanted(
      { capturedAt: at('18:00'), total: { line: 226, overOdds: 1.95238, underOdds: 1.86956 } },
      { total: { opened: 224.5, current: 226, moved: 1.5 } },
    );
    const seen: unknown[] = [];
    for (const moment of ['2026-12-28T18:03:06.000Z', '2026-12-28T18:03:06.001Z', '2026-12-28T23:00:00.000Z']) {
      setClock(moment);
      seen.push((await ask(tables)).body);
      await fake?.close();
    }
    expect(seen).toEqual([both, wanted({ capturedAt: at('18:05') }, {}), both]);
  });

  it.each(['contests', 'games', 'odds_history', 'current_odds'])('answers 500 when the read of %s fails, and never an empty snapshot', async (broken) => {
    const { status, body } = await ask({ odds_history: [], current_odds: [] }, '105', broken);
    expect([status, body['code']]).toEqual([500, 'INTERNAL_ERROR']);
  });

  it.each([
    ['abc', 400, 'INVALID_PARAM'],
    ['-1', 400, 'INVALID_PARAM'],
    ['107', 404, 'NOT_FOUND'],
    ['106', 404, 'NOT_FOUND'],
  ])('refuses contest %s with %i', async (contestId, expected, code) => {
    const { status, body } = await ask({}, contestId);
    expect([status, body['code']]).toEqual([expected, code]);
  });
});
