import { marketOfScorer } from '../lib/bettingSet.js';
import { logger } from '../lib/logger.js';
import { LANDING_DELAY, levelsOf } from '../mcp/book.js';
import { cleanName, sideOfPosition } from '../mcp/words.js';
import type { AnswerAt } from '../v1/utils/readAge.js';
import type { CourierClient, CourierRead, ListedMarket, MarketList, MarketPage } from './courier.js';
import { beforeDeadline } from './deadline.js';
import {
  decoded,
  gamesCall,
  identityOf,
  isOpenStatus,
  OPEN_GAMES_PAGE,
  openPageOf,
  referenceKeyOf,
  type ChainIdentity,
  type Decoded,
  type OpenRow,
} from './games.js';
import { chainWhy, type V3Reads } from './reads.js';
import {
  writeCursor,
  type Anchors,
  type Block,
  type ChainWhy,
  type CourierWhy,
  type Game,
  type GameMarkets,
  type Identity,
  type Market,
  type MarketName,
  type MarketSide,
  type MarketsAnswer,
  type MarketsListing,
  type MarketsRequest,
  type NotListedWhy,
  type Reference,
  type ReferenceWhy,
  type Shown,
  type SideName,
} from './wire.js';

/** A listing reads at most this many pages of the open list. */
export const MAX_OPEN_PAGES = 4;
/** A listing shows at most this many games. */
export const MAX_GAMES_SHOWN = 10;
/** A game's market list is read at most this many pages. */
export const MAX_LIST_PAGES = 2;
/** At most this many of a game's markets are read. */
export const MAX_MARKETS_READ = 6;
/** A market's page holds at most this many quotes a side. */
export const QUOTES_PER_PAGE = 50;

const SECONDS_PER_HOUR = 3_600n;
const LATE = Symbol('late');

interface Placed {
  row: OpenRow;
  index: bigint;
}

interface OpenScan {
  total: bigint;
  rows: Placed[];
  next: bigint;
  stopped?: ChainWhy;
}

/** Why an open row is not listed, or null for a row that is. */
function notListedWhy(row: OpenRow, request: MarketsRequest, chainTime: bigint): NotListedWhy | null {
  if (!isOpenStatus(row.status) && row.status !== 'unverified') return 'not-open';
  if (request.sport !== null && row.league !== request.sport) return 'other-sport';
  if (row.status === 'unverified' || row.start === 0n) return 'no-start';
  if (row.start + row.window <= chainTime + LANDING_DELAY) return 'closed';
  if (row.start > chainTime + BigInt(request.windowHours) * SECONDS_PER_HOUR) return 'outside-window';
  return null;
}

async function anchorOf(request: MarketsRequest, reads: V3Reads): Promise<Shown<Block, ChainWhy | 'continuation-block-gone'>> {
  if (request.from === null) {
    const head = await reads.chain.head('latest');
    return head.ok ? { shown: true, value: head.value } : { shown: false, why: head.why };
  }
  const at = await reads.chain.blockAt(BigInt(request.from.blockNumber));
  if (!at.ok) return { shown: false, why: at.why };
  if (at.value === null || at.value.hash !== request.from.blockHash) return { shown: false, why: 'continuation-block-gone' };
  return { shown: true, value: at.value };
}

async function scanOpenList(at: Block, position: bigint, reads: V3Reads): Promise<Shown<OpenScan, ChainWhy>> {
  const rows: Placed[] = [];
  let total: bigint | null = null;
  let offset = position;
  for (let page = 0; page < MAX_OPEN_PAGES && (total === null || offset < total); page += 1) {
    const [read] = await reads.chain.call(at, [gamesCall('getOpenGames', [offset, OPEN_GAMES_PAGE])]);
    const open = decoded(read, openPageOf);
    if (!open.ok) {
      if (total === null) return { shown: false, why: chainWhy(open.why) };
      return { shown: true, value: { total, rows, next: offset, stopped: chainWhy(open.why) } };
    }
    total = open.value.total;
    open.value.rows.forEach((row, i) => rows.push({ row, index: offset + BigInt(i) }));
    offset += BigInt(open.value.rows.length);
    if (open.value.rows.length === 0) break;
  }
  return { shown: true, value: { total: total ?? 0n, rows, next: offset } };
}

function identityShown(identity: ChainIdentity): Identity {
  const key = referenceKeyOf(identity);
  return {
    home: cleanName(identity.home),
    away: cleanName(identity.away),
    ...(key === undefined ? {} : { referenceKey: cleanName(key) }),
  };
}

async function referenceOf(identity: Decoded<ChainIdentity>, reads: V3Reads): Promise<Shown<AnswerAt<Reference>, ReferenceWhy>> {
  if (!identity.ok) return { shown: false, why: 'read-failed' };
  const key = referenceKeyOf(identity.value);
  if (key === undefined) return { shown: false, why: 'no-seat-3-key' };
  if (reads.deadline.passed()) return { shown: false, why: 'read-failed' };
  const { home, away, league } = identity.value;
  const read = await beforeDeadline(reads.reference(key, { home, away, league }), reads.deadline, LATE);
  return read === LATE ? { shown: false, why: 'read-failed' } : read;
}

function sideOf(
  market: MarketName,
  bettor: 0 | 1,
  listed: ListedMarket,
  list: Anchors,
  read: CourierRead<MarketPage>,
): [SideName, MarketSide] {
  const quoteSide = bettor === 0 ? 'B' : 'A';
  const name = sideOfPosition(market, bettor);
  const quotes = { live: listed.live[quoteSide].live, boundReached: listed.live[quoteSide].boundReached, ...list };
  if (!read.ok) {
    return [name, { positionType: bettor, quotes, levels: { shown: false, why: read.why }, untakeable: 0, complete: false, incomplete: 'quotes-not-shown' }];
  }
  const served = read.value.sides[quoteSide];
  if (served === undefined) {
    return [name, { positionType: bettor, quotes, levels: { shown: false, why: 'courier-malformed' }, untakeable: 0, complete: false, incomplete: 'quotes-not-shown' }];
  }
  const { levels, untakeable } = levelsOf(served.quotes);
  const complete = served.endedBy === 'book';
  return [
    name,
    {
      positionType: bettor,
      quotes,
      levels: { shown: true, value: levels },
      untakeable,
      complete,
      ...(complete ? {} : { incomplete: 'more-quotes-not-read' as const }),
    },
  ];
}

async function marketOf(gameId: bigint, market: MarketName, listed: ListedMarket, list: Anchors, courier: CourierClient): Promise<Market> {
  const read = await courier.marketPage({ gameId, scorer: listed.scorer, lineTicks: listed.lineTicks, side: null, after: null, limit: QUOTES_PER_PAGE });
  const sides: Market['sides'] = {};
  for (const bettor of [0, 1] as const) {
    const [name, side] = sideOf(market, bettor, listed, list, read);
    sides[name] = side;
  }
  return {
    market,
    scorer: listed.scorer,
    lineTicks: listed.lineTicks,
    page: read.ok ? { shown: true, value: { block: read.value.block, final: read.value.final } } : { shown: false, why: read.why },
    sides,
  };
}

async function marketsOf(gameId: bigint, courier: CourierClient): Promise<Shown<GameMarkets, CourierWhy>> {
  const lists: MarketList[] = [];
  let after: MarketList['next'] = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const read = await courier.marketList(gameId, after);
    if (!read.ok) {
      if (page === 0) return { shown: false, why: read.why };
      break;
    }
    lists.push(read.value);
    if (!read.value.more) break;
    after = read.value.next;
  }
  const ours: { market: MarketName; listed: ListedMarket; list: Anchors }[] = [];
  const otherScorers: GameMarkets['otherScorers'] = [];
  for (const list of lists) {
    for (const listed of list.markets) {
      const market = marketOfScorer(listed.scorer);
      if (market === null) {
        logger.warn({ gameId: gameId.toString(), scorer: listed.scorer, lineTicks: listed.lineTicks }, 'v3 markets: a market under a contract outside the betting set');
        otherScorers.push({ scorer: listed.scorer, lineTicks: listed.lineTicks });
        continue;
      }
      ours.push({ market, listed, list: { block: list.block, final: list.final } });
    }
  }
  const read = ours.slice(0, MAX_MARKETS_READ);
  const markets = await Promise.all(read.map((m) => marketOf(gameId, m.market, m.listed, m.list, courier)));
  return {
    shown: true,
    value: {
      list: lists.map((list) => ({ block: list.block, final: list.final })),
      markets,
      marketsNotRead: ours.length - read.length,
      listComplete: lists.at(-1)?.more === false,
      otherScorers,
    },
  };
}

async function gameOf(row: OpenRow, identity: Decoded<ChainIdentity>, reads: V3Reads): Promise<AnswerAt<Game>> {
  const [reference, markets] = await Promise.all([referenceOf(identity, reads), marketsOf(row.gameId, reads.courier)]);
  return (now) => ({
    gameId: row.gameId.toString(),
    league: cleanName(row.league),
    status: row.status,
    start: row.start.toString(),
    closesAt: (row.start + row.window).toString(),
    identity: identity.ok ? { shown: true, value: identityShown(identity.value) } : { shown: false, why: chainWhy(identity.why) },
    reference: reference.shown ? { shown: true, value: reference.value(now) } : reference,
    markets,
  });
}

/**
 * The open games at one block, H, and each shown game's markets from the courier's book. H is the latest block, or the
 * cursor's, which must still have its hash. At most four pages of the open list are read and ten games shown; what is
 * past them is counted, with the cursor that reads it at the same H. The age of the reference odds is judged once every
 * read is done.
 */
export async function readMarkets(request: MarketsRequest, reads: V3Reads): Promise<MarketsAnswer> {
  const anchor = await anchorOf(request, reads);
  if (!anchor.shown) return anchor;
  const at = anchor.value;
  const position = BigInt(request.from?.position ?? 0);
  const scan = await scanOpenList(at, position, reads);
  if (!scan.shown) return scan;
  const { total, rows, next, stopped } = scan.value;

  const chainTime = BigInt(at.time);
  const notListed: MarketsListing['notListed'] = {};
  const listed: Placed[] = [];
  for (const placed of rows) {
    const why = notListedWhy(placed.row, request, chainTime);
    if (why === null) listed.push(placed);
    else notListed[why] = (notListed[why] ?? 0) + 1;
  }
  const shown = listed.slice(0, MAX_GAMES_SHOWN);
  const rowsNotRead = total > position + BigInt(rows.length) ? total - position - BigInt(rows.length) : 0n;

  const identities = shown.length === 0 ? [] : await reads.chain.call(at, shown.map((g) => gamesCall('getGameIdentity', [g.row.gameId])));
  const gamesAt = await Promise.all(shown.map((g, i) => gameOf(g.row, decoded(identities[i], identityOf), reads)));

  const now = Date.now();
  const firstNotShown = listed[MAX_GAMES_SHOWN];
  const continueAt = firstNotShown !== undefined ? firstNotShown.index : next < total ? next : null;
  const listing: MarketsListing = {
    block: at,
    sport: request.sport,
    windowHours: request.windowHours,
    position: Number(position),
    openTotal: total.toString(),
    rowsRead: rows.length,
    notListed,
    games: gamesAt.map((gameAt) => gameAt(now)),
    gamesNotShown: listed.length - shown.length,
    rowsNotRead: Number(rowsNotRead),
    ...(stopped === undefined ? {} : { stopped }),
    ...(continueAt === null
      ? {}
      : {
          next: writeCursor({
            blockNumber: at.number,
            blockHash: at.hash,
            position: Number(continueAt),
            sport: request.sport,
            windowHours: request.windowHours,
          }),
        }),
  };
  return { shown: true, value: listing };
}
