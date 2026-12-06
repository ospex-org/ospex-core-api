import type { z } from 'zod';
import { readBet } from '../../v3/bets.js';
import {
  betRequest,
  type AfterGame,
  type BetAnswer,
  type ChainAtFinal,
  type CourierRecord,
  type GET_ORDER_STATUS_ARGS,
  type Leg,
  type Position,
} from '../../v3/wire.js';
import { answer, argumentRefused, NOT_CONFIGURED, refusal, type ToolAnswer, type ToolContext } from '../context.js';
import { usdc } from '../takeMath.js';
import { blockText, quoted, secondsText } from '../words.js';

const FILL_STATE = { none: 'nothing filled', part: 'part filled', full: 'filled in full' } as const;

function courierLines(record: CourierRecord): string[] {
  if (record.kind === 'stopped-ahead') {
    return [`The order book stopped reading this order ahead of its record, at ${quoted(record.stoppedAt)}; it says ${quoted(record.says.state)}.`];
  }
  const { order } = record;
  const lines = [
    `The order book's record, in its own words: ${quoted(record.says.state)}${record.says.turn === undefined ? '' : `, turn ${quoted(record.says.turn)}`}.`,
    `Signed terms: account ${order.account}, game ${order.gameId}, position type ${String(order.positionType)}, odds tick ${String(order.oddsTick)}, stake ${usdc(order.riskAmount)}, minimum fill ${usdc(order.minFill)}, expires ${secondsText(order.expiry)}.`,
  ];
  if (record.ended !== null) lines.push(`The record says it ended: ${quoted(record.ended)}.`);
  return lines;
}

function chainLines(chain: ChainAtFinal): string[] {
  const state = chain.fillState.shown ? `, ${FILL_STATE[chain.fillState.value]}` : '';
  const expired = !chain.expiredAtFinal.shown
    ? ''
    : chain.expiredAtFinal.value
      ? ' The order had expired by then.'
      : ' The order had not expired by then.';
  return [`On the chain, at final ${blockText(chain.final)}: ${usdc(chain.filled)} of the order filled${state}.${expired}`];
}

function legLine(leg: Leg): string {
  const taken = `leg ${String(leg.position)}: order ${leg.orderHash} of ${leg.account} at odds tick ${String(leg.oddsTick)}, ${usdc(leg.makerRisk)} against ${usdc(leg.takerRisk)}`;
  return leg.skipped === undefined ? `  ${taken}.` : `  ${taken}, skipped: ${quoted(leg.skipped)}.`;
}

function positionText(position: Position): string {
  return `${usdc(position.risk)} at risk to win ${usdc(position.profit)}${position.claimed ? ', claimed' : ''}`;
}

function afterGameLines(after: AfterGame): string[] {
  const lines = [`After the game, at final ${blockText(after.final)}: the game is ${after.status}.`];
  if (after.scores.shown) lines.push(`Score: home ${String(after.scores.value.home)}, away ${String(after.scores.value.away)}.`);
  else if (after.scores.why !== 'not-scored') lines.push(`The score could not be read (${after.scores.why}).`);
  if (after.market.shown) lines.push(`The bet's market is ${after.market.value.status}, its outcome ${after.market.value.outcome}.`);
  else lines.push(after.market.why === 'not-drawn' ? "The bet's market has not been drawn." : `The bet's market could not be read (${after.market.why}).`);
  if (after.positions.shown) {
    const { account, homeOrOver, awayOrUnder } = after.positions.value;
    lines.push(`Account ${account} on the market, all its bets together: home or over ${positionText(homeOrOver)}; away or under ${positionText(awayOrUnder)}.`);
  } else if (after.positions.why !== 'no-account' && after.positions.why !== 'not-drawn') {
    lines.push(`The account's positions could not be read (${after.positions.why}).`);
  }
  lines.push('What can be claimed is not yet established here.');
  return lines;
}

/** A bet as the tool says it, from the same object `GET /v1/bets/:orderHash` answers. The order book's words stay its own. */
export function betText(bet: BetAnswer): string[] {
  const lines = [`Order ${bet.orderHash}.`];
  if (bet.courier.shown) lines.push(...courierLines(bet.courier.value));
  else lines.push(bet.courier.why === 'unknown-order' ? 'The order book holds no record of this order.' : `The order book's record could not be read (${bet.courier.why}).`);
  if (bet.chain.shown) lines.push(...chainLines(bet.chain.value));
  else lines.push(`The chain's part could not be read (${bet.chain.why}).`);
  if (bet.legs.shown) {
    lines.push(`The order book's legs for it, in its own figures:`);
    lines.push(...bet.legs.value.map(legLine));
  }
  if (bet.afterGame.shown) lines.push(...afterGameLines(bet.afterGame.value));
  else if (bet.afterGame.why !== 'no-order-terms') lines.push(`The game could not be read after it (${bet.afterGame.why}).`);
  return lines;
}

/** `get_order_status`: the arguments checked, the bet read, and the answer said. */
export async function getOrderStatus(args: z.infer<typeof GET_ORDER_STATUS_ARGS>, context: ToolContext): Promise<ToolAnswer> {
  const request = betRequest(args);
  if (!request.ok) return argumentRefused(request.refusal.argument, request.refusal.why);
  const reads = context.open();
  if (reads === null) return refusal([NOT_CONFIGURED]);
  return answer(betText(await readBet(request.value, reads)));
}
