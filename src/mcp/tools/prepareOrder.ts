import type { z } from 'zod';
import { LOT } from '../../lib/bettingSet.js';
import { readQuote } from '../../v3/quote.js';
import {
  quoteRequest,
  type GameHead,
  type PassedOver,
  type PassedOverQuote,
  type PREPARE_ORDER_ARGS,
  type QuoteAnswer,
  type QuotePrepared,
  type QuoteRefusal,
  type RecordWhy,
} from '../../v3/wire.js';
import { answer, argumentRefused, NOT_CONFIGURED, refusal, type ToolAnswer, type ToolContext } from '../context.js';
import { usdc } from '../takeMath.js';
import { betLabel, blockText, fillsEndText, formatLine, priceText, quoted, secondsText } from '../words.js';

const NOTHING_PLACED = 'Nothing was placed.';

const PASSED_OVER: Record<PassedOver, string> = {
  'leg-under-one-lot': 'it would take less than one lot of the stake',
  'leaves-a-lot': 'it cannot take the whole stake: a lot or more would be left over',
  'over-payable': 'it has less left to pay than the stake needs',
  'under-maker-min-fill': "the stake is under its maker's minimum fill",
};

const RECORD_REFUSED: Record<RecordWhy, string> = {
  'unknown-order': 'the order book holds no record of it',
  'not-resting': 'its record is not a resting quote',
  ended: 'its record says it has ended',
  'hash-differs': "its record is for another order's hash",
  'digest-differs': 'its signed terms do not hash to its hash',
  'field-differs': 'its signed terms differ from what the book showed',
  'amounts-invalid': 'its amounts do not add up',
  'stopped-ahead': 'the order book stopped reading it ahead of its record',
};

function gameLine(game: GameHead): string {
  return `Game ${game.gameId} (${quoted(game.league)}): away ${quoted(game.away)} at home ${quoted(game.home)}, starts ${secondsText(game.start)}. ${fillsEndText(game.closesAt)}`;
}

function passedOverLine(passed: PassedOverQuote): string {
  return `A better price was passed over: ${priceText(passed.price)}, because ${PASSED_OVER[passed.why]}.`;
}

function refusalLine(refusal: QuoteRefusal): string {
  switch (refusal.code) {
    case 'NOT_A_GAME':
      return `There is no game ${refusal.gameId} on Ospex.`;
    case 'GAME_NOT_OPEN':
      return `The game is ${refusal.status}, not open to bets.`;
    case 'NO_START':
      return 'The game has no start time yet, so it is not open to bets.';
    case 'GAME_CLOSED':
      return `Bets on the game closed at ${secondsText(refusal.closesAt)}; a bet now would land after that.`;
    case 'LINE_NOT_TAKEN':
      return 'A moneyline has no line: leave line out.';
    case 'LINE_REQUIRED':
      return 'A spread or a total needs its line: list_markets shows the lines on the book.';
    case 'TOTAL_NEGATIVE':
      return `A total of ${refusal.line} points is not a line.`;
    case 'SIDE_NOT_FOUND':
      return refusal.reason === 'not_a_side_of_this_market'
        ? 'That is not a side of this market: a total takes over or under; a moneyline or a spread takes home, away or a team.'
        : refusal.reason === 'both_teams_match'
          ? 'That name fits both teams: say home or away.'
          : 'No team of this game has that name: say home or away, or a team as list_markets names it.';
    case 'STAKE_NOT_IN_LOTS':
      return `The stake ${usdc(refusal.stake)} is not a whole number of lots of ${usdc(refusal.lot)}.`;
    case 'STAKE_ABOVE_CAP':
      return `The stake ${usdc(refusal.stake)} is over the most one bet can stake for now, ${usdc(refusal.cap)}.`;
    case 'NO_QUOTE_FILLS': {
      const lines = [`No single quote on the book fills the whole stake (${String(refusal.pagesRead)} pages read${refusal.complete ? ', the whole side' : ', not the whole side'}).`];
      if (refusal.suggestion !== undefined) {
        lines.push(`The best quote takes a stake of ${usdc(refusal.suggestion.stake)}, filling ${usdc(refusal.suggestion.fill)} of it.`);
      }
      if (refusal.better !== undefined) lines.push(passedOverLine(refusal.better));
      return lines.join(' ');
    }
    case 'RECORD_REFUSED':
      return `The quote chosen, order ${refusal.orderHash}, was not prepared: ${RECORD_REFUSED[refusal.why]}.`;
    case 'NOT_SHOWN':
      return `The ${refusal.what} could not be read (${refusal.why}).`;
  }
}

function preparedText(prepared: QuotePrepared): string[] {
  const { game, preview, quote } = prepared;
  const label = betLabel(prepared.market.market, prepared.side, prepared.market.lineTicks, { away: game.away, home: game.home });
  const line = prepared.market.market === 'moneyline' ? '' : `, line ${formatLine(prepared.market.lineTicks)}`;
  const lines = [
    `Prepared, not placed: ${label}, a stake of ${usdc(preview.stake)}, read at ${blockText(prepared.block)}.`,
    gameLine(game),
    `Market: ${prepared.market.market}${line}. The bettor's position type is ${String(prepared.positionType)}.`,
    `The quote: order ${quote.orderHash}, from the book at ${blockText(quote.page.block)}, ${usdc(quote.observed.remaining)} of its stake left.`,
    `Price now: ${priceText(preview.priceNow)}. If it fills as read: ${usdc(preview.fill)} staked to win ${usdc(preview.win)}, ${usdc(preview.left)} of the stake left unfilled.`,
    `The bet's order would carry odds tick ${String(preview.floorOddsTick)} and a minimum fill of ${usdc(preview.minFill)}: it cannot fill at a price worse than ${priceText(preview.worstPrice)}, and a fill takes from ${usdc(preview.acceptedFrom)} to ${usdc(preview.acceptedTo)} of the stake.`,
    `A fill may end under that minimum only when less than one lot, ${usdc(LOT.toString())}, of the stake is left.`,
  ];
  if (prepared.better !== undefined) lines.push(passedOverLine(prepared.better));
  lines.push(`${NOTHING_PLACED} This preview is as of ${blockText(prepared.block)}: the quote can be taken by someone else, cancelled or expire before a bet is placed.`);
  return lines;
}

/** The preview as the tool says it, from the same object `GET /v1/quote` answers. */
export function quoteText(quote: QuoteAnswer): string[] {
  if (quote.prepared) return preparedText(quote);
  const lines = [`Not prepared: ${refusalLine(quote.refusal)}`];
  if (quote.game !== undefined) lines.push(gameLine(quote.game));
  if (quote.block !== undefined) lines.push(`Read at ${blockText(quote.block)}.`);
  lines.push(NOTHING_PLACED);
  return lines;
}

/** `prepare_order`: the arguments checked, the quote chosen and its record checked, and the preview said. Nothing is placed. */
export async function prepareOrder(args: z.infer<typeof PREPARE_ORDER_ARGS>, context: ToolContext): Promise<ToolAnswer> {
  const request = quoteRequest(args);
  if (!request.ok) return argumentRefused(request.refusal.argument, request.refusal.why);
  const reads = context.open();
  if (reads === null) return refusal([NOT_CONFIGURED]);
  return answer(quoteText(await readQuote(request.value, reads)));
}
