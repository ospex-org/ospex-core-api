import { afterEach, describe, expect, it, vi } from 'vitest';
import { BETTING_SET } from '../src/lib/bettingSet.js';
import { logger } from '../src/lib/logger.js';
import { MAX_ODDS_TICK, MIN_ODDS_TICK } from '../src/lib/bettingSet.js';
import { courierClient, MAX_BODY_BYTES, REQUEST_TIMEOUT_MS, type CourierTransport, type MarketPageAsk } from '../src/v3/courier.js';
import { deadlineIn } from '../src/v3/deadline.js';
import {
  COURIER_PLACEHOLDER,
  listedBody,
  marketListBody,
  marketPageBody,
  orderRecordBody,
  quoteBody,
  refusalBody,
  sidePageBody,
  startFakeCourier,
  type CourierReply,
  type CourierResponder,
  type FakeCourier,
} from './helpers/fakeCourier.js';
import { bettorDecimal } from './helpers/v3Fixtures.js';
import { L, LF, P, PF } from './helpers/v3World.js';

const O1 = '0xca8b28989738562d503cad5abf6322c632709e93919f4d49dc5f438666e6ff3b';
const O3 = '0x315fc1bff22c27b2ab6362a6d580b7f75ede36b3ed3036b2ee05d6f40b1e7dd9';
const MAKER = '0x1000000000000000000000000000000000000001';
const ML = BETTING_SET.moneylineScorer;
const DEADLINE_MS = 20_000;
const SHORT_DEADLINE_MS = 300;
const SLOW_MS = 100;
const AFTER_DEADLINE_WAIT_MS = 300;
const REQUESTS_PAST_THE_LIMIT = 10;
const TIMER_SLACK_MS = 100;
const LONG_TEST_MS = 10_000;
const IN_FLIGHT = 4;
const WITNESS_DEADLINE_MS = 20;
const TICKS_PER_PAGE = 1000;

const ORDER_O1 = {
  account: MAKER,
  gameId: '470',
  scorer: ML,
  lineTicks: 0,
  positionType: 0 as const,
  oddsTick: 227,
  riskAmount: '20000',
  nonce: '1',
  expiry: '1796428800',
  minFill: '0',
};

const QUOTE_O1 = {
  orderHash: O1,
  account: MAKER,
  positionType: 0 as const,
  oddsTick: 227,
  bettorPrice: '1.78',
  remaining: '20000',
  payable: '20000',
  minFill: '0',
  expiry: '1796428800',
  recordNumber: 7,
};

const ASK_ML: MarketPageAsk = { gameId: 470n, scorer: ML, lineTicks: 0, side: null, after: null, limit: 50 };

const open: FakeCourier[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fake of open.splice(0)) await fake.close();
});

async function courier(respond: CourierResponder): Promise<FakeCourier> {
  const fake = await startFakeCourier(respond);
  open.push(fake);
  return fake;
}

function client(fake: FakeCourier, ms = DEADLINE_MS) {
  return courierClient(COURIER_PLACEHOLDER, fake.transport, deadlineIn(ms));
}

function page(
  sides: Parameters<typeof marketPageBody>[4],
  gameId = '470',
  market: { scorer: string; lineTicks: number } = { scorer: ML, lineTicks: 0 },
) {
  return marketPageBody(gameId, market, P, PF, sides);
}

describe('the courier client: the market list', () => {
  it('asks for the game\'s markets, 100 a page, and reads the list with its anchors', async () => {
    const fake = await courier(() => ({ body: marketListBody('470', L, LF, [listedBody(ML, 0, 1, 0)]) }));
    const read = await client(fake).marketList(470n, null);
    expect(read).toEqual({
      ok: true,
      value: {
        block: L,
        final: LF,
        markets: [{ scorer: ML, lineTicks: 0, live: { A: { live: 1, boundReached: false }, B: { live: 0, boundReached: false } } }],
        more: false,
        next: null,
      },
    });
    expect(fake.requests[0]?.path).toBe('/v1/book');
    expect(Object.fromEntries(fake.requests[0]?.query ?? [])).toEqual({ gameId: '470', limit: '100' });
  });

  it('follows a cursor as the courier writes it', async () => {
    const fake = await courier(() => ({ body: marketListBody('470', L, LF, []) }));
    await client(fake).marketList(470n, { scorer: ML, lineTicks: 0 });
    expect(fake.requests[0]?.query.get('after')).toBe(`${ML}:0`);
  });

  it('refuses a list that answers for game 471 when 470 was asked, and takes the same list for 470', async () => {
    const other = await courier(() => ({ body: marketListBody('471', L, LF, [listedBody(ML, 0, 1, 0)]) }));
    expect(await client(other).marketList(470n, null)).toEqual({ ok: false, why: 'courier-mismatch' });
    const right = await courier(() => ({ body: marketListBody('470', L, LF, [listedBody(ML, 0, 1, 0)]) }));
    expect((await client(right).marketList(470n, null)).ok).toBe(true);
  });

  it('refuses a list that says more without a cursor', async () => {
    const fake = await courier(() => ({ body: { ...marketListBody('470', L, LF, []), more: true } }));
    expect(await client(fake).marketList(470n, null)).toEqual({ ok: false, why: 'courier-malformed' });
  });
});

describe('the courier client: a market page', () => {
  it('asks for both sides with no side, and reads each quote as served', async () => {
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody(QUOTE_O1)], 'book'), B: sidePageBody('B', [], 'book') }) }));
    const read = await client(fake).marketPage(ASK_ML);
    expect(Object.fromEntries(fake.requests[0]?.query ?? [])).toEqual({ gameId: '470', scorer: ML, lineTicks: '0', limit: '50' });
    expect(read).toEqual({
      ok: true,
      value: {
        block: P,
        final: PF,
        sides: {
          A: {
            quotes: [
              {
                orderHash: O1,
                account: MAKER,
                positionType: 0,
                oddsTick: 227,
                perLot: { bettor: 127, maker: 100 },
                bettorPrice: '1.78',
                remaining: 20000n,
                payable: 20000n,
                minFill: 0n,
                expiry: 1796428800n,
                recordNumber: 7,
              },
            ],
            endedBy: 'book',
            next: null,
          },
          B: { quotes: [], endedBy: 'book', next: null },
        },
      },
    });
  });

  it('asks for one side after a quote, as tick:record', async () => {
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [], 'book') }) }));
    await client(fake).marketPage({ ...ASK_ML, side: 'A', after: { oddsTick: 227, recordNumber: 7 } });
    expect(Object.fromEntries(fake.requests[0]?.query ?? [])).toEqual({
      gameId: '470',
      scorer: ML,
      lineTicks: '0',
      side: 'A',
      after: '227:7',
      limit: '50',
    });
  });

  it('refuses a page for game 471 when 470 was asked, the body otherwise valid', async () => {
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody(QUOTE_O1)], 'book'), B: sidePageBody('B', [], 'book') }, '471') }));
    expect(await client(fake).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-mismatch' });
  });

  it('refuses a side-B quote inside a side-A page, and takes it in a side-B page', async () => {
    const quoteB = quoteBody({ ...QUOTE_O1, positionType: 1 });
    const wrong = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteB], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect(await client(wrong).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-mismatch' });
    const right = await courier(() => ({ body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [quoteB], 'book') }) }));
    expect((await client(right).marketPage(ASK_ML)).ok).toBe(true);
  });

  it('refuses a page for another market or another line', async () => {
    const sides = { A: sidePageBody('A', [quoteBody(QUOTE_O1)], 'book'), B: sidePageBody('B', [], 'book') };
    const spread = await courier(() => ({ body: page(sides, '470', { scorer: BETTING_SET.spreadScorer, lineTicks: 0 }) }));
    expect(await client(spread).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-mismatch' });
    const line = await courier(() => ({ body: page(sides, '470', { scorer: ML, lineTicks: 15 }) }));
    expect(await client(line).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-mismatch' });
  });

  it('refuses a side it did not ask for', async () => {
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect(await client(fake).marketPage({ ...ASK_ML, side: 'A' })).toEqual({ ok: false, why: 'courier-mismatch' });
  });

  it('refuses payable 150, not a whole number of lots, and takes payable 100', async () => {
    const bad = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody({ ...QUOTE_O1, payable: '150' })], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect(await client(bad).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-malformed' });
    const good = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody({ ...QUOTE_O1, payable: '100' })], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect((await client(good).marketPage(ASK_ML)).ok).toBe(true);
  });

  it('refuses a per-lot figure that does not match the tick, and payable above remaining', async () => {
    const lot = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody({ ...QUOTE_O1, perLot: { bettor: 100, maker: 100 } })], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect(await client(lot).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-malformed' });
    const over = await courier(() => ({ body: page({ A: sidePageBody('A', [quoteBody({ ...QUOTE_O1, payable: '20100' })], 'book'), B: sidePageBody('B', [], 'book') }) }));
    expect(await client(over).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-malformed' });
  });

  it('carries the bound markers as served: bound with no quotes, and a next page', async () => {
    const fake = await courier(() => ({
      body: page({ A: sidePageBody('A', [], 'bound', { oddsTick: 300, recordNumber: 90 }), B: sidePageBody('B', [quoteBody({ ...QUOTE_O1, positionType: 1 })], null, { oddsTick: 227, recordNumber: 7 }) }),
    }));
    const read = await client(fake).marketPage(ASK_ML);
    expect(read.ok && read.value.sides.A).toEqual({ quotes: [], endedBy: 'bound', next: { oddsTick: 300, recordNumber: 90 } });
    expect(read.ok && read.value.sides.B?.next).toEqual({ oddsTick: 227, recordNumber: 7 });
  });
});

describe('the courier client: failures are not shown, never empty', () => {
  const cases: [string, CourierReply, string][] = [
    ['503 CHAIN_UNREACHABLE', { status: 503, body: refusalBody('CHAIN_UNREACHABLE', 'The chain could not be read, twice.') }, 'courier-chain-unreachable'],
    ['503 DATABASE_UNREADABLE', { status: 503, body: refusalBody('DATABASE_UNREADABLE', 'The database could not be read.') }, 'courier-database-unreadable'],
    ['429', { status: 429, body: refusalBody('RATE_LIMIT_EXCEEDED', 'The address\'s minute.') }, 'courier-busy'],
    ['500', { status: 500, body: refusalBody('INTERNAL_ERROR', 'The courier failed.') }, 'courier-error'],
    ['malformed JSON', { raw: '{"gameId": "470", "markets": [' }, 'courier-malformed'],
    ['a body over 2 MiB, declared', { bytes: MAX_BODY_BYTES + 1 }, 'courier-too-large'],
    ['a body over 2 MiB, not declared', { bytes: MAX_BODY_BYTES + 1, declareLength: false }, 'courier-too-large'],
    ['a redirect, not followed', { status: 302, headers: { location: '/v1/book?gameId=470' }, raw: '' }, 'courier-error'],
  ];
  for (const [name, reply, why] of cases) {
    it(`answers ${why} for ${name}`, async () => {
      const fake = await courier(() => reply);
      expect(await client(fake).marketPage(ASK_ML)).toEqual({ ok: false, why });
      expect(fake.requests).toHaveLength(1);
    });
  }

  it('reads a body of exactly 2 MiB', async () => {
    const body = JSON.stringify(page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }));
    const fake = await courier(() => ({ raw: body + ' '.repeat(MAX_BODY_BYTES - Buffer.byteLength(body)) }));
    expect((await client(fake).marketPage(ASK_ML)).ok).toBe(true);
  });

  it('answers courier-unreachable where nothing answers', async () => {
    const fake = await courier(() => ({ body: {} }));
    await fake.close();
    expect(await client(fake).marketPage(ASK_ML)).toEqual({ ok: false, why: 'courier-unreachable' });
  });

  it('never logs the courier\'s address', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }, '471') }));
    await client(fake).marketPage(ASK_ML);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('courier.invalid');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('127.0.0.1');
  });
});

describe('the courier client: an order\'s record', () => {
  it('reads a resting quote\'s record', async () => {
    const fake = await courier(() => ({ body: orderRecordBody(O1, 'rest', 'resting', ORDER_O1, 7) }));
    expect(await client(fake).order(O1)).toEqual({
      ok: true,
      value: { kind: 'order', orderHash: O1, role: 'rest', state: 'resting', recordNumber: 7, order: ORDER_O1, ended: null },
    });
    expect(fake.requests[0]?.path).toBe(`/v1/orders/${O1}`);
  });

  it('tells the courier\'s 404 apart: it holds no order of this hash', async () => {
    const fake = await courier(() => ({ status: 404, body: refusalBody('UNKNOWN_ORDER', 'The courier holds no order of this hash.') }));
    expect(await client(fake).order(O1)).toEqual({ ok: false, why: 'unknown-order' });
  });

  it('reads a hash stopped ahead of its order, which carries no order', async () => {
    const fake = await courier(() => ({ body: { orderHash: O1, state: 'stopped ahead', stoppedAt: '2026-12-04T12:16:00.000Z' } }));
    expect(await client(fake).order(O1)).toEqual({
      ok: true,
      value: { kind: 'stopped-ahead', orderHash: O1, state: 'stopped ahead', stoppedAt: '2026-12-04T12:16:00.000Z' },
    });
  });

  it('refuses a record served for another hash', async () => {
    const fake = await courier(() => ({ body: orderRecordBody(O3, 'rest', 'resting', ORDER_O1, 7) }));
    expect(await client(fake).order(O1)).toEqual({ ok: false, why: 'courier-mismatch' });
  });

  it('answers not shown for a failed read, never unknown-order', async () => {
    const fake = await courier(() => ({ status: 503, body: refusalBody('DATABASE_UNREADABLE', 'The database could not be read.') }));
    expect(await client(fake).order(O1)).toEqual({ ok: false, why: 'courier-database-unreadable' });
  });
});

describe('the courier client: four at once, and the deadline', () => {
  it('holds at most four requests in flight, and reads all ten', async () => {
    const fake = await courier(() => ({ body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }), delayMs: SLOW_MS }));
    const c = client(fake);
    const reads = await Promise.all(Array.from({ length: REQUESTS_PAST_THE_LIMIT }, () => c.marketPage(ASK_ML)));
    expect(reads.every((r) => r.ok)).toBe(true);
    expect(fake.requests).toHaveLength(REQUESTS_PAST_THE_LIMIT);
    expect(fake.mostInFlight()).toBe(4);
  });

  it('cancels the four in flight at the deadline, and starts none of the six waiting, then or later', async () => {
    const fake = await courier(() => ({ hang: true }));
    const c = client(fake, SHORT_DEADLINE_MS);
    const reads = await Promise.all(Array.from({ length: REQUESTS_PAST_THE_LIMIT }, () => c.marketPage(ASK_ML)));
    expect(reads.every((r) => !r.ok && r.why === 'not-read-in-time')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEADLINE_WAIT_MS));
    expect(fake.requests).toHaveLength(4);
    expect(fake.requests.every((r) => r.aborted)).toBe(true);
    expect(await c.order(O1)).toEqual({ ok: false, why: 'not-read-in-time' });
    expect(fake.requests).toHaveLength(4);
  });

  it('keeps what was read before the deadline', async () => {
    let n = 0;
    const fake = await courier(() => {
      n += 1;
      return n === 1 ? { body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }) } : { hang: true };
    });
    const c = client(fake, SHORT_DEADLINE_MS);
    const first = await c.marketPage(ASK_ML);
    const second = await c.marketPage(ASK_ML);
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, why: 'not-read-in-time' });
  });

  it('gives one request no more than five seconds, though the operation has more', async () => {
    const fake = await courier(() => ({ hang: true }));
    const started = Date.now();
    expect(await client(fake).marketPage(ASK_ML)).toEqual({ ok: false, why: 'not-read-in-time' });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(REQUEST_TIMEOUT_MS - TIMER_SLACK_MS);
    expect(took).toBeLessThan(DEADLINE_MS);
  }, LONG_TEST_MS);
});

describe('the courier client: a waiting read and the clock', () => {
  it('starts no waiting read once the clock has passed the deadline, while the abort has not yet been delivered', async () => {
    const fake = await courier((_, index) => (index === 0 ? { body: page({ A: sidePageBody('A', [], 'book'), B: sidePageBody('B', [], 'book') }) } : { hang: true }));
    const started: string[] = [];
    const counted: CourierTransport = (target, init) => {
      started.push(target);
      return fake.transport(target, init);
    };
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const deadline = deadlineIn(WITNESS_DEADLINE_MS);
    vi.useRealTimers();
    const c = courierClient(COURIER_PLACEHOLDER, counted, deadline);
    const reads = Array.from({ length: IN_FLIGHT + 1 }, () => c.marketPage(ASK_ML));
    expect(started, 'requests started before the deadline').toHaveLength(IN_FLIGHT);
    clock.mockReturnValue(start + WITNESS_DEADLINE_MS + 1);
    const answers = await Promise.all(reads);
    expect(deadline.signal.aborted).toBe(false);
    expect(started, 'requests started by the end').toHaveLength(IN_FLIGHT);
    expect(answers[IN_FLIGHT]).toEqual({ ok: false, why: 'not-read-in-time' });
  });
});

describe("the courier client: a quote's price is its tick's", () => {
  it('takes, for every allowed tick, the decimal price written by the rule, two places, rounded down', async () => {
    const ticks = Array.from({ length: MAX_ODDS_TICK - MIN_ODDS_TICK + 1 }, (_, i) => MIN_ODDS_TICK + i);
    const pages: number[][] = [];
    for (let i = 0; i < ticks.length; i += TICKS_PER_PAGE) pages.push(ticks.slice(i, i + TICKS_PER_PAGE));
    const fake = await courier((_, index) => ({
      body: page({ A: sidePageBody('A', (pages[index] ?? []).map((tick) => quoteBody({ ...QUOTE_O1, oddsTick: tick, bettorPrice: bettorDecimal(tick) })), 'book') }),
    }));
    const c = client(fake);
    let taken = 0;
    for (let n = 0; n < pages.length; n += 1) {
      const read = await c.marketPage({ ...ASK_ML, side: 'A' });
      expect(read, `page ${String(n)}`).toMatchObject({ ok: true });
      taken += read.ok ? (read.value.sides.A?.quotes.length ?? 0) : 0;
    }
    expect(taken).toBe(ticks.length);
  }, LONG_TEST_MS);

  it("refuses the price 101.00 on tick 210 as the courier's malformed answer, and takes 1.90", async () => {
    const tick210 = (bettorPrice: string) => ({ body: page({ A: sidePageBody('A', [quoteBody({ ...QUOTE_O1, oddsTick: 210, bettorPrice })], 'book') }) });
    expect(await client(await courier(() => tick210('101.00'))).marketPage({ ...ASK_ML, side: 'A' })).toEqual({ ok: false, why: 'courier-malformed' });
    const taken = await client(await courier(() => tick210('1.90'))).marketPage({ ...ASK_ML, side: 'A' });
    expect(taken.ok && taken.value.sides.A?.quotes[0]?.bettorPrice).toBe('1.90');
  });
});
