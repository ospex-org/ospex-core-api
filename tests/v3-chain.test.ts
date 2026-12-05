import type { Result } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import { GAMES_ABI, MARKETS_ABI, MATCHING_ABI, POSITIONS_ABI } from '../src/lib/abi.js';
import { BETTING_SET, GAMES_SET } from '../src/lib/bettingSet.js';
import { v3ProviderFor } from '../src/lib/rpc.js';
import { chainReader, type Call, type CallRead } from '../src/v3/chain.js';
import { deadlineIn } from '../src/v3/deadline.js';
import { startFakeNode, type FakeNode, type NodeWorld } from './helpers/fakeNode.js';
import { H, F, readsAt } from './helpers/v3World.js';

const BETTOR = '0x4000000000000000000000000000000000000004';
const O2 = '0xdfef835788f59c6df680cba571498b4f5aaf3f473ea5ea32f014d060867de476';
const AT_H = { blockHash: H.hash, requireCanonical: true };
const DEADLINE_MS = 20_000;
const SHORT_DEADLINE_MS = 200;

const open: FakeNode[] = [];
afterEach(async () => {
  for (const node of open.splice(0)) await node.close();
});

async function node(world: NodeWorld): Promise<FakeNode> {
  const fake = await startFakeNode(world);
  open.push(fake);
  return fake;
}

function decoded(read: CallRead): Result {
  if (!read.ok) throw new Error(`a read was not shown: ${read.why}`);
  return read.value;
}

function games(fn: string, args: readonly unknown[]): Call {
  return { to: GAMES_SET, abi: GAMES_ABI, fn, args };
}

describe('the chain reader: headers', () => {
  it('reads the latest header in one batch with the chain id, and sends nothing else', async () => {
    const fake = await node({ latest: H });
    const deadline = deadlineIn(DEADLINE_MS);
    const read = await chainReader(v3ProviderFor(fake.url), deadline).head('latest');
    deadline.release();
    expect(read).toEqual({ ok: true, value: H });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.batch).toBe(true);
    expect(fake.calls().map((c) => [c.method, c.params])).toEqual([
      ['eth_chainId', []],
      ['eth_getBlockByNumber', ['latest', false]],
    ]);
  });

  it('reads the finalized header by its tag', async () => {
    const fake = await node({ finalized: F });
    const read = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).head('finalized');
    expect(read).toEqual({ ok: true, value: F });
    expect(fake.calls()[1]?.params).toEqual(['finalized', false]);
  });

  it('refuses a node that is not on Polygon, and accepts the same header on Polygon', async () => {
    const other = await node({ chainId: '0x1', latest: H });
    expect(await chainReader(v3ProviderFor(other.url), deadlineIn(DEADLINE_MS)).head('latest')).toEqual({
      ok: false,
      why: 'not-polygon',
    });
    const polygon = await node({ chainId: '0x89', latest: H });
    expect(await chainReader(v3ProviderFor(polygon.url), deadlineIn(DEADLINE_MS)).head('latest')).toEqual({ ok: true, value: H });
  });

  it('says not shown for a failed header and a malformed one, never a block', async () => {
    const failed = await node({ latest: 'fail' });
    expect(await chainReader(v3ProviderFor(failed.url), deadlineIn(DEADLINE_MS)).head('latest')).toEqual({
      ok: false,
      why: 'node-failed',
    });
    const malformed = await node({ latest: { raw: { number: '0x5de4e77', hash: '0x12', timestamp: '0x6b1325c4' } } });
    expect(await chainReader(v3ProviderFor(malformed.url), deadlineIn(DEADLINE_MS)).head('latest')).toEqual({
      ok: false,
      why: 'node-answer-malformed',
    });
  });

  it('reads a header by its height, and answers null for a height the node does not have', async () => {
    const fake = await node({ byNumber: { [F.number]: F } });
    const reader = chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS));
    expect(await reader.blockAt(BigInt(F.number))).toEqual({ ok: true, value: F });
    expect(await reader.blockAt(BigInt(F.number) + 1n)).toEqual({ ok: true, value: null });
    expect(fake.calls().map((c) => c.params[0])).toEqual(['0x5de4a18', '0x5de4a19']);
  });
});

describe('the chain reader: contract reads at a block named by its hash', () => {
  it('sends every call at { blockHash, requireCanonical: true }, and decodes cast\'s encodings', async () => {
    const fake = await node({
      calls: readsAt(H, {
        'games.getOpenGames(0,70)': 'open.three',
        'games.getGameIdentity(470)': 'identity.470',
        'games.getGameStatus(470)': 'status.verified',
        'games.getGameStart(470)': 'start.1796428800',
        'games.getGameTerms(470)': 'terms.86400',
        'games.getGameScores(470)': 'scores.112-108',
        'matching.s_takingStakeCapLifted()': 'cap.not-lifted',
        'matching.s_filledRisk(O2)': 'filled.9906',
        'markets.getMarketId(470,moneyline,0)': 'marketId.1',
        'markets.getMarket(1)': 'market.1.closed-away',
        'positions.getPosition(1,bettor,1)': 'position.away-9906',
      }),
    });
    const reads = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).call(H, [
      games('getOpenGames', [0, 70]),
      games('getGameIdentity', [470]),
      games('getGameStatus', [470]),
      games('getGameStart', [470]),
      games('getGameTerms', [470]),
      games('getGameScores', [470]),
      { to: BETTING_SET.matching, abi: MATCHING_ABI, fn: 's_takingStakeCapLifted', args: [] },
      { to: BETTING_SET.matching, abi: MATCHING_ABI, fn: 's_filledRisk', args: [O2] },
      { to: BETTING_SET.markets, abi: MARKETS_ABI, fn: 'getMarketId', args: [470, BETTING_SET.moneylineScorer, 0] },
      { to: BETTING_SET.markets, abi: MARKETS_ABI, fn: 'getMarket', args: [1] },
      { to: BETTING_SET.positions, abi: POSITIONS_ABI, fn: 'getPosition', args: [1, BETTOR, 1] },
    ]);

    expect(fake.requests).toHaveLength(1);
    expect(fake.ethCalls()).toHaveLength(11);
    for (const call of fake.ethCalls()) expect(call.block).toEqual(AT_H);

    const [open3, identity, status, start, terms, scores, cap, filled, marketId, market, position] = reads.map(decoded);
    expect(open3?.[1]).toBe(3n);
    expect(
      [...open3?.[0]].map((r: Result) => [r[0], Number(r[1]), r[2], r[3], r[6]]),
    ).toEqual([
      [470n, 2, 1796428800n, 86400n, 'nba'],
      [472n, 2, 1796428800n, 86400n, 'nhl'],
      [473n, 2, 1796432400n, 86400n, 'nhl'],
    ]);
    expect([identity?.[0], identity?.[1], identity?.[2], identity?.[3]]).toEqual([
      'nba',
      'Atlanta Hawks',
      'Philadelphia 76ers',
      1796428800n,
    ]);
    expect([...identity?.[4]].map((h: Result) => [Number(h[0]), h[1]])).toEqual([
      [2, '349456'],
      [3, '56e30121-85e5-4578-aa19-f9e1b29ba158'],
    ]);
    expect(Number(status?.[0])).toBe(2);
    expect(start?.[0]).toBe(1796428800n);
    expect([...terms?.[0]]).toEqual([86400n, 604800n, 2592000n, 0n]);
    expect([...(scores ?? [])]).toEqual([112n, 108n]);
    expect(cap?.[0]).toBe(false);
    expect(filled?.[0]).toBe(9906n);
    expect(marketId?.[0]).toBe(1n);
    expect([...market?.[0]]).toEqual([470n, BETTING_SET.moneylineScorer, 0n, 1n, 1n]);
    expect([...position?.[0]]).toEqual([9906n, 7800n, 1n, false]);
  });

  it('sends 150 calls as two batches, of 100 and 50', async () => {
    const fake = await node({ calls: readsAt(H, { 'games.getGameStatus(470)': 'status.verified' }) });
    const calls = Array.from({ length: 150 }, () => games('getGameStatus', [470]));
    const reads = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).call(H, calls);
    expect(reads.every((r) => r.ok)).toBe(true);
    expect(fake.requests.map((r) => r.calls.length)).toEqual([100, 50]);
  });

  it('tells a contract\'s refusal from the node\'s failure and from a malformed answer', async () => {
    const fake = await node({
      calls: readsAt(H, {
        'games.getGameStatus(470)': { revert: '0x' },
        'games.getGameStart(470)': { error: 'header for hash not found' },
        'games.getGameTerms(470)': { result: '0x' },
        'games.getGameIdentity(470)': 'identity.470',
      }),
    });
    const reads = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).call(H, [
      games('getGameStatus', [470]),
      games('getGameStart', [470]),
      games('getGameTerms', [470]),
      games('getGameIdentity', [470]),
    ]);
    expect(reads.map((r) => (r.ok ? 'ok' : r.why))).toEqual(['reverted', 'node-failed', 'node-answer-malformed', 'ok']);
  });

  it('finds nothing for a call at a block the node holds no answers for', async () => {
    const fake = await node({ calls: readsAt(H, { 'games.getGameStatus(470)': 'status.verified' }) });
    const reads = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).call(F, [games('getGameStatus', [470])]);
    expect(reads).toEqual([{ ok: false, why: 'node-failed' }]);
    expect(fake.ethCalls()[0]?.block).toEqual({ blockHash: F.hash, requireCanonical: true });
  });

  it('says not shown for every call of a batch the node answers with an HTTP failure, and does not try again', async () => {
    const fake = await node({ httpStatus: () => 429, calls: readsAt(H, { 'games.getGameStatus(470)': 'status.verified' }) });
    const reads = await chainReader(v3ProviderFor(fake.url), deadlineIn(DEADLINE_MS)).call(H, [
      games('getGameStatus', [470]),
      games('getGameStatus', [470]),
    ]);
    expect(reads).toEqual([
      { ok: false, why: 'node-failed' },
      { ok: false, why: 'node-failed' },
    ]);
    expect(fake.requests).toHaveLength(1);
  });
});

describe('the chain reader: the deadline', () => {
  it('answers not read in time for a node that hangs, and sends nothing after the deadline', async () => {
    const fake = await node({ latest: 'hang', calls: readsAt(H, { 'games.getGameStatus(470)': 'status.verified' }) });
    const deadline = deadlineIn(SHORT_DEADLINE_MS);
    const reader = chainReader(v3ProviderFor(fake.url), deadline);
    expect(await reader.head('latest')).toEqual({ ok: false, why: 'not-read-in-time' });
    expect(deadline.passed()).toBe(true);
    const sent = fake.calls().length;
    expect(await reader.call(H, [games('getGameStatus', [470])])).toEqual([{ ok: false, why: 'not-read-in-time' }]);
    expect(await reader.blockAt(1n)).toEqual({ ok: false, why: 'not-read-in-time' });
    expect(fake.calls()).toHaveLength(sent);
  });

  it('reads the same call before the deadline', async () => {
    const fake = await node({ calls: readsAt(H, { 'games.getGameStatus(470)': 'status.verified' }) });
    const deadline = deadlineIn(SHORT_DEADLINE_MS);
    const reads = await chainReader(v3ProviderFor(fake.url), deadline).call(H, [games('getGameStatus', [470])]);
    deadline.release();
    expect(reads[0]?.ok).toBe(true);
  });
});
