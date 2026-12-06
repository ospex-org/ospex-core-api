import { fitsOrderTypes, LOT, orderHash, SCORERS, TAKING_STAKE_CAP } from '../lib/bettingSet.js';
import { chooseQuote, LANDING_DELAY, largest, largestStake, type Choice } from '../mcp/book.js';
import { bettorPrice, floorOddsTick, worstMakerTick } from '../mcp/takeMath.js';
import { cleanName, formatLine, marketLineTicks, positionOfSide, resolveSide, teamsOf } from '../mcp/words.js';
import type { BookQuote, BookSide, CourierOrder } from './courier.js';
import {
  decoded,
  flagOf,
  gamesCall,
  identityOf,
  isOpenStatus,
  matchingCall,
  referenceKeyOf,
  statusOf,
  uintOf,
  windowOf,
} from './games.js';
import { chainWhy, type V3Reads } from './reads.js';
import type { Anchors, Block, GameHead, PassedOverQuote, QuoteAnswer, QuoteRefusal, QuoteRequest, RecordWhy } from './wire.js';

/** A preview reads at most this many pages of the quotes' side. */
export const MAX_QUOTE_PAGES = 4;
/** A page of one side holds at most this many quotes. */
export const QUOTES_PER_SIDE_PAGE = 50;

interface Read {
  quote: BookQuote;
  page: Anchors;
}

function refused(refusal: QuoteRefusal, block?: Block, game?: GameHead): QuoteAnswer {
  return { prepared: false, ...(block === undefined ? {} : { block }), ...(game === undefined ? {} : { game }), refusal };
}

function passedOver(at: NonNullable<Choice['better']>): PassedOverQuote {
  return { makerOddsTick: at.quote.oddsTick, price: bettorPrice(at.quote.oddsTick), why: at.why };
}

/**
 * Why the chosen quote's record does not stand behind it, or null when it does: the courier's resting order of the same
 * hash, not ended, its ten fields hashing to that hash under the v3 domain, and the eight the page shows equal to the page's.
 */
export function recordRefusal(record: CourierOrder, quote: BookQuote, market: { gameId: bigint; scorer: string; lineTicks: number }): RecordWhy | null {
  if (record.kind === 'stopped-ahead') return 'stopped-ahead';
  if (record.role !== 'rest') return 'not-resting';
  if (record.ended !== null) return 'ended';
  if (record.orderHash !== quote.orderHash) return 'hash-differs';
  const order = record.order;
  if (!fitsOrderTypes(order)) return 'amounts-invalid';
  if (orderHash(order) !== quote.orderHash) return 'digest-differs';
  const same =
    order.account.toLowerCase() === quote.account.toLowerCase() &&
    order.gameId === market.gameId.toString() &&
    order.scorer.toLowerCase() === market.scorer.toLowerCase() &&
    order.lineTicks === market.lineTicks &&
    order.positionType === quote.positionType &&
    order.oddsTick === quote.oddsTick &&
    order.expiry === quote.expiry.toString() &&
    order.minFill === quote.minFill.toString();
  if (!same) return 'field-differs';
  if (quote.payable > quote.remaining || quote.remaining > BigInt(order.riskAmount) || quote.payable % LOT !== 0n) return 'amounts-invalid';
  return null;
}

/**
 * The preview of one bet: the game at H, the market the bettor's side and line name, and the first quote on the book, best
 * for the bettor first, that fills the whole stake alone, its record read and its hash recomputed. Nothing is prepared
 * when a check refuses, or a read it needs is not shown.
 */
export async function readQuote(request: QuoteRequest, reads: V3Reads): Promise<QuoteAnswer> {
  const head = await reads.chain.head('latest');
  if (!head.ok) return refused({ code: 'NOT_SHOWN', what: 'game', why: head.why });
  const at = head.value;
  const gameId = request.gameId;
  const [statusRead, startRead, termsRead, identityRead, capRead] = await reads.chain.call(at, [
    gamesCall('getGameStatus', [gameId]),
    gamesCall('getGameStart', [gameId]),
    gamesCall('getGameTerms', [gameId]),
    gamesCall('getGameIdentity', [gameId]),
    matchingCall('s_takingStakeCapLifted', []),
  ]);

  const status = decoded(statusRead, statusOf);
  if (!status.ok) {
    return status.why === 'reverted'
      ? refused({ code: 'NOT_A_GAME', gameId: gameId.toString() }, at)
      : refused({ code: 'NOT_SHOWN', what: 'game', why: chainWhy(status.why) }, at);
  }
  if (!isOpenStatus(status.value)) return refused({ code: 'GAME_NOT_OPEN', status: status.value }, at);
  const start = decoded(startRead, uintOf);
  if (!start.ok && start.why === 'reverted') return refused({ code: 'NO_START' }, at);
  if (!start.ok) return refused({ code: 'NOT_SHOWN', what: 'game', why: chainWhy(start.why) }, at);
  if (start.value === 0n) return refused({ code: 'NO_START' }, at);
  const window = decoded(termsRead, windowOf);
  const identity = decoded(identityRead, identityOf);
  if (!window.ok) return refused({ code: 'NOT_SHOWN', what: 'game', why: chainWhy(window.why) }, at);
  if (!identity.ok) return refused({ code: 'NOT_SHOWN', what: 'game', why: chainWhy(identity.why) }, at);

  const teams = teamsOf({ awayTeam: identity.value.away, homeTeam: identity.value.home });
  const key = referenceKeyOf(identity.value);
  const closesAt = start.value + window.value;
  const game: GameHead = {
    gameId: gameId.toString(),
    league: cleanName(identity.value.league),
    home: teams.home,
    away: teams.away,
    ...(key === undefined ? {} : { referenceKey: cleanName(key) }),
    status: status.value,
    start: start.value.toString(),
    closesAt: closesAt.toString(),
  };
  const chainTime = BigInt(at.time);
  if (closesAt <= chainTime + LANDING_DELAY) {
    return refused({ code: 'GAME_CLOSED', closesAt: closesAt.toString(), chainTimePlusOne: (chainTime + LANDING_DELAY).toString() }, at, game);
  }

  const side = resolveSide(request.side, request.market, teams);
  if (!side.ok) return refused({ code: 'SIDE_NOT_FOUND', reason: side.reason }, at, game);
  const line = marketLineTicks(request.market, side.side, request.lineTicks);
  if (!line.ok) {
    return line.refusal === 'TOTAL_NEGATIVE'
      ? refused({ code: 'TOTAL_NEGATIVE', line: formatLine(line.lineTicks) }, at, game)
      : refused({ code: line.refusal }, at, game);
  }
  const scorer = SCORERS[request.market];
  const lineTicks = line.lineTicks;
  const positionType = positionOfSide(side.side);
  const quoteSide: BookSide = positionType === 0 ? 'B' : 'A';

  const stake = request.stake;
  if (stake % LOT !== 0n) return refused({ code: 'STAKE_NOT_IN_LOTS', stake: stake.toString(), lot: LOT.toString() }, at, game);
  const capLifted = decoded(capRead, flagOf);
  if (!capLifted.ok) return refused({ code: 'NOT_SHOWN', what: 'cap', why: chainWhy(capLifted.why) }, at, game);
  if (!capLifted.value && stake > TAKING_STAKE_CAP) {
    return refused({ code: 'STAKE_ABOVE_CAP', stake: stake.toString(), cap: TAKING_STAKE_CAP.toString() }, at, game);
  }

  const seen: Read[] = [];
  let after: { oddsTick: number; recordNumber: number } | null = null;
  let choice: Choice = { chosen: null, better: null, best: null };
  let pagesRead = 0;
  let complete = false;
  while (pagesRead < MAX_QUOTE_PAGES) {
    const read = await reads.courier.marketPage({ gameId, scorer, lineTicks, side: quoteSide, after, limit: QUOTES_PER_SIDE_PAGE });
    if (!read.ok) return refused({ code: 'NOT_SHOWN', what: 'book', why: read.why }, at, game);
    pagesRead += 1;
    const served = read.value.sides[quoteSide];
    if (served === undefined) return refused({ code: 'NOT_SHOWN', what: 'book', why: 'courier-malformed' }, at, game);
    for (const quote of served.quotes) seen.push({ quote, page: { block: read.value.block, final: read.value.final } });
    choice = chooseQuote(
      seen.map((s) => ({ quote: s.quote, pageTime: BigInt(s.page.block.time) })),
      stake,
      request.account,
      chainTime,
    );
    complete = served.endedBy === 'book';
    if (choice.chosen !== null || complete || served.next === null) break;
    after = served.next;
  }

  const chosen = choice.chosen;
  if (chosen === null) {
    const best = choice.best;
    const suggestion = best === null ? null : largestStake(stake, best.quote);
    return refused(
      {
        code: 'NO_QUOTE_FILLS',
        ...(suggestion === null ? {} : { suggestion: { stake: suggestion.stake.toString(), fill: suggestion.fill.toString() } }),
        ...(best === null ? {} : { better: passedOver(best) }),
        pagesRead,
        complete,
      },
      at,
      game,
    );
  }

  const record = await reads.courier.order(chosen.quote.orderHash);
  if (!record.ok) {
    if (record.why === 'unknown-order') return refused({ code: 'RECORD_REFUSED', orderHash: chosen.quote.orderHash, why: 'unknown-order' }, at, game);
    if (record.why === 'courier-mismatch') return refused({ code: 'RECORD_REFUSED', orderHash: chosen.quote.orderHash, why: 'hash-differs' }, at, game);
    return refused({ code: 'NOT_SHOWN', what: 'record', why: record.why }, at, game);
  }
  const why = recordRefusal(record.value, chosen.quote, { gameId, scorer, lineTicks });
  if (why !== null || record.value.kind !== 'order') {
    return refused({ code: 'RECORD_REFUSED', orderHash: chosen.quote.orderHash, why: why ?? 'stopped-ahead' }, at, game);
  }

  const quote = chosen.quote;
  const page = seen.find((s) => s.quote === quote)?.page;
  if (page === undefined) return refused({ code: 'NOT_SHOWN', what: 'book', why: 'courier-malformed' }, at, game);
  const floor = floorOddsTick(quote.oddsTick);
  const { leg } = chosen;
  const better = choice.better;
  return {
    prepared: true,
    block: at,
    game,
    market: { market: request.market, scorer, lineTicks },
    side: side.side,
    positionType,
    ...(side.side === 'home' ? { team: teams.home } : side.side === 'away' ? { team: teams.away } : {}),
    quote: {
      orderHash: quote.orderHash,
      order: record.value.order,
      observed: {
        remaining: quote.remaining.toString(),
        payable: quote.payable.toString(),
        recordNumber: quote.recordNumber,
        bettorPrice: quote.bettorPrice,
        perLot: quote.perLot,
      },
      page,
    },
    preview: {
      stake: stake.toString(),
      fill: leg.fill.toString(),
      win: leg.win.toString(),
      left: leg.left.toString(),
      priceNow: bettorPrice(quote.oddsTick),
      floorOddsTick: floor,
      worstPrice: bettorPrice(worstMakerTick(floor)),
      acceptedFrom: largest(LOT, stake - LOT + 1n).toString(),
      acceptedTo: stake.toString(),
      minFill: stake.toString(),
    },
    ...(better === null ? {} : { better: passedOver(better) }),
    pagesRead,
    complete: true,
  };
}
