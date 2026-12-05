import { fitsOrderTypes, orderHash } from '../lib/bettingSet.js';
import type { CourierOrder, CourierRead, CrossFacts } from './courier.js';
import {
  decoded,
  gamesCall,
  marketOf,
  marketsCall,
  matchingCall,
  positionOf,
  positionsCall,
  scoresOf,
  statusOf,
  uintOf,
  type Decoded,
} from './games.js';
import { chainWhy, type V3Reads } from './reads.js';
import type {
  AfterGame,
  BetAnswer,
  BetRequest,
  Block,
  ChainAtFinal,
  CourierRecord,
  FillState,
  FinalWhy,
  GameStatusName,
  Leg,
  OrderFields,
  Shown,
} from './wire.js';

const SIDE_A_HOME_OR_OVER = 0;
const SIDE_B_AWAY_OR_UNDER = 1;

interface RecordRead {
  courier: BetAnswer['courier'];
  terms: OrderFields | null;
  cross: CrossFacts | null;
}

function recordOf(read: CourierRead<CourierOrder> | { ok: false; why: 'unknown-order' }, hash: string): RecordRead {
  if (!read.ok) return { courier: { shown: false, why: read.why }, terms: null, cross: null };
  const record = read.value;
  if (record.kind === 'stopped-ahead') {
    return { courier: { shown: true, value: { kind: 'stopped-ahead', stoppedAt: record.stoppedAt, says: { state: record.state } } }, terms: null, cross: null };
  }
  if (record.orderHash !== hash || !fitsOrderTypes(record.order) || orderHash(record.order) !== hash) {
    return { courier: { shown: false, why: 'record-invalid' }, terms: null, cross: null };
  }
  const value: CourierRecord = {
    kind: 'order',
    role: record.role,
    order: record.order,
    recordNumber: record.recordNumber,
    ended: record.ended,
    says: {
      state: record.state,
      ...(record.turn === undefined ? {} : { turn: record.turn }),
      ...(record.verdict === undefined ? {} : { verdict: record.verdict }),
      ...(record.cross === undefined ? {} : { cross: record.cross }),
    },
  };
  return { courier: { shown: true, value }, terms: record.order, cross: record.crossFacts ?? null };
}

function legsOf(record: RecordRead): Shown<Leg[], 'no-cross' | 'no-record'> {
  if (!record.courier.shown) return { shown: false, why: 'no-record' };
  const legs = record.cross?.legs ?? null;
  return legs === null ? { shown: false, why: 'no-cross' } : { shown: true, value: legs };
}

function fillStateOf(filled: bigint, risk: bigint): FillState {
  if (filled === 0n) return 'none';
  return filled === risk ? 'full' : 'part';
}

/** Whether the node's block at `block`'s height is `block`: false where it has another, or none. */
async function stillAt(block: Block, reads: V3Reads): Promise<Shown<boolean, FinalWhy>> {
  const read = await reads.chain.blockAt(BigInt(block.number));
  if (!read.ok) return { shown: false, why: read.why };
  return { shown: true, value: read.value !== null && read.value.hash === block.hash };
}

async function afterGameOf(
  final: Block,
  terms: OrderFields,
  account: string | null,
  status: Decoded<GameStatusName>,
  marketIdRead: Decoded<bigint>,
  reads: V3Reads,
): Promise<Shown<AfterGame, FinalWhy>> {
  if (!status.ok) return { shown: false, why: chainWhy(status.why) };
  const gameId = BigInt(terms.gameId);
  const marketId = marketIdRead.ok ? marketIdRead.value : null;
  const drawn = marketId !== null && marketId !== 0n;
  const scored = status.value === 'scored';
  const calls = [
    ...(scored ? [gamesCall('getGameScores', [gameId])] : []),
    ...(drawn ? [marketsCall('getMarket', [marketId])] : []),
    ...(drawn && account !== null
      ? [
          positionsCall('getPosition', [marketId, account, SIDE_A_HOME_OR_OVER]),
          positionsCall('getPosition', [marketId, account, SIDE_B_AWAY_OR_UNDER]),
        ]
      : []),
  ];
  const answers = calls.length === 0 ? [] : await reads.chain.call(final, calls);
  let answered = 0;
  const take = (): (typeof answers)[number] | undefined => answers[answered++];

  let scores: AfterGame['scores'] = { shown: false, why: 'not-scored' };
  if (scored) {
    const read = decoded(take(), scoresOf);
    scores = read.ok ? { shown: true, value: read.value } : { shown: false, why: chainWhy(read.why) };
  }

  let market: AfterGame['market'];
  let positions: AfterGame['positions'];
  if (!marketIdRead.ok) {
    market = { shown: false, why: chainWhy(marketIdRead.why) };
    positions = account === null ? { shown: false, why: 'no-account' } : { shown: false, why: chainWhy(marketIdRead.why) };
  } else if (!drawn || marketId === null) {
    market = { shown: false, why: 'not-drawn' };
    positions = account === null ? { shown: false, why: 'no-account' } : { shown: false, why: 'not-drawn' };
  } else {
    const read = decoded(take(), marketOf(marketId));
    market = read.ok ? { shown: true, value: read.value } : { shown: false, why: chainWhy(read.why) };
    if (account === null) {
      positions = { shown: false, why: 'no-account' };
    } else {
      const homeOrOver = decoded(take(), positionOf);
      const awayOrUnder = decoded(take(), positionOf);
      positions = !homeOrOver.ok
        ? { shown: false, why: chainWhy(homeOrOver.why) }
        : !awayOrUnder.ok
          ? { shown: false, why: chainWhy(awayOrUnder.why) }
          : { shown: true, value: { account, homeOrOver: homeOrOver.value, awayOrUnder: awayOrUnder.value } };
    }
  }
  return { shown: true, value: { final, status: status.value, scores, market, positions, claimable: 'not yet established' } };
}

/**
 * One bet: the courier's record of it, carried as its own words, and the chain's filled total at the finalized block F,
 * named by its hash, kept apart from it. Where the record has a Cross's final block, the node must have the same block at
 * its height and F must be at or above it; the read closes by checking that F's height still has F's hash. After the game,
 * the game's status, its scores when scored, the bet's market when one is drawn, and the account's positions on it.
 */
export async function readBet(request: BetRequest, reads: V3Reads): Promise<BetAnswer> {
  const hash = request.orderHash;
  const [courierRead, finalRead] = await Promise.all([reads.courier.order(hash), reads.chain.head('finalized')]);
  const record = recordOf(courierRead, hash);
  const legs = legsOf(record);
  const answer = (chain: BetAnswer['chain'], afterGame: BetAnswer['afterGame']): BetAnswer => ({
    orderHash: hash,
    courier: record.courier,
    chain,
    legs,
    afterGame,
  });
  const noTerms = { shown: false, why: 'no-order-terms' } as const;
  const withheld = (why: FinalWhy): BetAnswer => answer({ shown: false, why }, record.terms === null ? noTerms : { shown: false, why });

  if (!finalRead.ok) return withheld(finalRead.why);
  const final = finalRead.value;

  const crossFinal = record.cross?.final ?? null;
  if (crossFinal !== null) {
    if (BigInt(final.number) < BigInt(crossFinal.number)) return withheld('final-disagrees');
    const same = await stillAt(crossFinal, reads);
    if (!same.shown) return withheld(same.why);
    if (!same.value) return withheld('final-disagrees');
  }

  const terms = record.terms;
  const atFinal = await reads.chain.call(final, [
    matchingCall('s_filledRisk', [hash]),
    ...(terms === null
      ? []
      : [gamesCall('getGameStatus', [terms.gameId]), marketsCall('getMarketId', [terms.gameId, terms.scorer, terms.lineTicks])]),
  ]);
  const filled = decoded(atFinal[0], uintOf);
  const status = decoded(atFinal[1], statusOf);
  const marketId = decoded(atFinal[2], uintOf);

  let chain: Shown<ChainAtFinal, FinalWhy>;
  if (!filled.ok) {
    chain = { shown: false, why: chainWhy(filled.why) };
  } else if (terms !== null && filled.value > BigInt(terms.riskAmount)) {
    chain = { shown: false, why: 'node-answer-malformed' };
  } else {
    chain = {
      shown: true,
      value: {
        final,
        filled: filled.value.toString(),
        fillState: terms === null ? noTerms : { shown: true, value: fillStateOf(filled.value, BigInt(terms.riskAmount)) },
        expiredAtFinal: terms === null ? noTerms : { shown: true, value: BigInt(final.time) >= BigInt(terms.expiry) },
      },
    };
  }

  const afterGame: BetAnswer['afterGame'] =
    terms === null ? noTerms : await afterGameOf(final, terms, request.account, status, marketId, reads);

  const still = await stillAt(final, reads);
  if (!still.shown) return withheld(still.why);
  if (!still.value) return withheld('final-disagrees');
  return answer(chain, afterGame);
}

