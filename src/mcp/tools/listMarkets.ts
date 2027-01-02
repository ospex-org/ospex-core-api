import type { z } from 'zod';
import { readMarkets } from '../../v3/markets.js';
import {
  marketsRequest,
  type Game,
  type LIST_MARKETS_ARGS,
  type Market,
  type MarketsAnswer,
  type MarketSide,
  type NotListedWhy,
  type Reference,
  type SideName,
} from '../../v3/wire.js';
import { answer, argumentRefused, NOT_CONFIGURED, refusal, type ToolAnswer, type ToolContext } from '../context.js';
import { usdc } from '../takeMath.js';
import { betLabel, blockText, formatHandicap, formatLine, quoted, secondsText, type Teams } from '../words.js';

const NOT_LISTED: Record<NotListedWhy, string> = {
  'not-open': 'no longer open',
  'other-sport': 'of another sport',
  'no-start': 'with no start time yet',
  closed: 'closed to bets',
  'outside-window': 'starting outside the window',
};
const NOT_LISTED_ORDER: readonly NotListedWhy[] = ['not-open', 'other-sport', 'no-start', 'closed', 'outside-window'];
const SIDE_ORDER: readonly SideName[] = ['away', 'home', 'over', 'under'];

function american(odds: number | null): string {
  if (odds === null) return 'not set';
  return odds > 0 ? `+${String(odds)}` : String(odds);
}

function referenceText(reference: Reference): string {
  const parts: string[] = [];
  const { moneyline, spread, total } = reference;
  if (moneyline !== null) parts.push(`moneyline away ${american(moneyline.awayOddsAmerican)}, home ${american(moneyline.homeOddsAmerican)}`);
  if (spread !== null) {
    parts.push(`spread home ${spread.homeLine === null ? 'not set' : String(spread.homeLine)} at ${american(spread.homeOddsAmerican)}, away at ${american(spread.awayOddsAmerican)}`);
  }
  if (total !== null) {
    parts.push(`total ${total.line === null ? 'not set' : String(total.line)}, over ${american(total.overOddsAmerican)}, under ${american(total.underOddsAmerican)}`);
  }
  return parts.length === 0 ? 'none held' : parts.join('; ');
}

/** Whether a side's page was read to the end of the book and held no quote at all. */
function provenEmpty(side: MarketSide): boolean {
  return side.levels.shown && side.levels.value.length === 0 && side.untakeable === 0 && side.complete;
}

function sideText(market: Market, name: SideName, side: MarketSide, teams: Teams): string {
  const label = betLabel(market.market, name, market.lineTicks, teams);
  const count = `${String(side.quotes.live)}${side.quotes.boundReached ? ' or more' : ''} live`;
  if (!side.levels.shown) return `${label}: quotes not shown (${side.levels.why}).`;
  const levels = side.levels.value;
  const parts = provenEmpty(side)
    ? ['no quote posted']
    : levels.length === 0 && side.untakeable > 0
      ? ['no quote a stake can take on the page read']
      : levels.map((level) => `${level.priceAmerican} (${level.priceDecimal}) fill bound ${usdc(level.bettorCapacity)}, smallest stake by this read ${usdc(level.minStake)}`);
  if (!side.complete) parts.push('more quotes not read');
  if (side.untakeable > 0) parts.push(`${String(side.untakeable)} too small for any stake`);
  return `${label}: ${parts.join('; ')} (${count}).`;
}

function heading(market: Market): string {
  if (market.market === 'moneyline') return 'Moneyline';
  if (market.market === 'total') return `Total ${formatLine(market.lineTicks)}`;
  return `Spread, home ${formatHandicap(market.lineTicks)}`;
}

function gameText(game: Game): string[] {
  const lines: string[] = [];
  const teams: Teams = game.identity.shown
    ? { away: game.identity.value.away, home: game.identity.value.home }
    : { away: 'Away team', home: 'Home team' };
  const names = game.identity.shown
    ? `away ${quoted(teams.away)} at home ${quoted(teams.home)}`
    : `its teams not shown (${game.identity.why})`;
  lines.push(
    `Game ${game.gameId} (${quoted(game.league)}): ${names}. Starts ${secondsText(game.start)}. ` +
      `Each quote has its own end time. Fills end ${secondsText(game.closesAt)}, or once the game is scored.`,
  );
  lines.push(
    game.reference.shown
      ? `  Reference odds, from outside Ospex and not quotes on it: ${referenceText(game.reference.value)}.`
      : `  Reference odds not shown (${game.reference.why}).`,
  );
  if (!game.markets.shown) {
    lines.push(`  Markets not shown (${game.markets.why}).`);
    return lines;
  }
  const markets = game.markets.value;
  const fullyRead = markets.markets.filter((market) => market.page.shown && Object.values(market.sides).every((side) => side.complete));
  if (!markets.markets.some((market) => market.page.shown)) lines.push('  No market of the betting set was read.');
  else if (fullyRead.length > 0 && fullyRead.every((market) => Object.values(market.sides).every(provenEmpty))) {
    lines.push('  No quote posted on the fully read markets of the betting set.');
  }
  for (const market of markets.markets) {
    const page = market.page.shown ? `the book at ${blockText(market.page.value.block)}` : `the book not shown (${market.page.why})`;
    lines.push(`  ${heading(market)}, ${page}:`);
    for (const name of SIDE_ORDER) {
      const side = market.sides[name];
      if (side !== undefined) lines.push(`    ${sideText(market, name, side, teams)}`);
    }
  }
  if (markets.marketsNotRead > 0) lines.push(`  ${String(markets.marketsNotRead)} more markets not read.`);
  if (!markets.listComplete) lines.push('  More markets not read: the market list was read only in part.');
  if (markets.otherScorers.length > 0) lines.push(`  ${String(markets.otherScorers.length)} markets under a contract outside the betting set, not read.`);
  return lines;
}

/** The games listing as the tool says it, from the same object `GET /v1/markets` answers. */
export function marketsText(answer: MarketsAnswer): string[] {
  if (!answer.shown) return [`The games were not shown (${answer.why}).`];
  const listing = answer.value;
  const lines = [
    `Open games on Ospex, read at ${blockText(listing.block)}. Prices are for the bettor, in American odds with the decimal odds beside them, both rounded toward the bettor's worse price. At each price, both amounts are for the largest single quote. A later bet may not fill.`,
  ];
  if (listing.games.length === 0) lines.push('No game in the rows read is open to bets in this window.');
  for (const game of listing.games) lines.push(...gameText(game));
  const notListed = NOT_LISTED_ORDER.flatMap((why) => {
    const count = listing.notListed[why];
    return count === undefined ? [] : [`${String(count)} ${NOT_LISTED[why]}`];
  });
  if (notListed.length > 0) lines.push(`Not listed: ${notListed.join('; ')}.`);
  if (listing.gamesNotShown > 0) {
    lines.push(`Showing ${String(listing.games.length)} of ${String(listing.games.length + listing.gamesNotShown)} games listed; ask for one sport or the next page.`);
  }
  if (listing.rowsNotRead > 0) lines.push(`${String(listing.rowsNotRead)} more games not read.`);
  if (listing.stopped !== undefined) lines.push(`Reading stopped early (${listing.stopped}).`);
  if (listing.next !== undefined) lines.push(`Next page, at the same block: cursor ${listing.next}`);
  return lines;
}

/** `list_markets`: the arguments checked, the games read, and the answer said. */
export async function listMarkets(args: z.infer<typeof LIST_MARKETS_ARGS>, context: ToolContext): Promise<ToolAnswer> {
  const request = marketsRequest(args);
  if (!request.ok) return argumentRefused(request.refusal.argument, request.refusal.why);
  const reads = context.open();
  if (reads === null) return refusal([NOT_CONFIGURED]);
  return answer(marketsText(await readMarkets(request.value, reads)));
}
