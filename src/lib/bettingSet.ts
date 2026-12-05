import { TypedDataEncoder } from 'ethers';
import type { MarketName, OrderFields } from '../v3/wire.js';

/** Polygon's chain id: the betting set's chain, checked before any of the addresses below is trusted. */
export const CHAIN_ID = 137;

/** The signpost, and the entry on it that names the betting set. */
export const SIGNPOST = '0x6A487d62aA9D803cF465F3d8fcF363d6cEb1602A';
export const BETTING_SET_ENTRY = 2;

/** The betting set's eight contracts, in the signpost entry's order. */
export const BETTING_SET = {
  core: '0xC6AF9A48d56E2E58cD6331Cf0D665aBDdc99ffC1',
  markets: '0xc1Ba7Fa900974f806051CBa9F9047a53a18b9A62',
  positions: '0x305bD997C2F9780Ed2cb46Ab7d46A7cEdC545aca',
  matching: '0x313A01816Be4c56537B054FD7343145030AC0Ce2',
  moneylineScorer: '0x04cd55E6B929DE48F2CE29CeeD1D86C3920bC0bC',
  spreadScorer: '0x25aF853CC156722D8df37832C8968C7170e6e48A',
  totalScorer: '0x7F3941756F1333385782bbFfFdB360836E576cd6',
  relay: '0x65b448b2664b3a4bF0233254e9Ab30485Efcc7fc',
} as const;

/** The games set the betting set reads its games from, and the coin its bets are held in. */
export const GAMES_SET = '0x1b424d0dDB5C4aa4551845898093ae8D58052fD3';
export const USDC = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';

/** The three markets, in the order they are listed. */
export const MARKETS: readonly MarketName[] = ['moneyline', 'spread', 'total'];

/** Each market's scorer contract. */
export const SCORERS: Readonly<Record<MarketName, string>> = {
  moneyline: BETTING_SET.moneylineScorer,
  spread: BETTING_SET.spreadScorer,
  total: BETTING_SET.totalScorer,
};

/** The market a scorer contract scores, in any letter case, or null for a contract outside the betting set. */
export function marketOfScorer(scorer: string): MarketName | null {
  const asked = scorer.toLowerCase();
  return MARKETS.find((market) => SCORERS[market].toLowerCase() === asked) ?? null;
}

/** The matching contract's constants: a lot of resting stake, the odds scale, the odds range and the taking stake's cap until it is lifted. */
export const LOT = 100n;
export const ODDS_SCALE = 100;
export const MIN_ODDS_TICK = 101;
export const MAX_ODDS_TICK = 10_100;
export const MAX_LINE_TICKS = 1_000_000;
export const TAKING_STAKE_CAP = 10_000n;

/** The largest value of the order's unsigned 256-bit fields. */
export const UINT256_MAX = 2n ** 256n - 1n;
const INT32_BOUND = 2 ** 31;
/** An address as text: 0x and 40 hex digits. */
export const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** A 32-byte value as text, such as an order's hash or a block's: 0x and 64 hex digits. */
export const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const UINT256_TEXT = /^[0-9]{1,78}$/;

/** The signed order's EIP-712 domain: name "Ospex", version "3", Polygon, the matching contract. */
export const ORDER_DOMAIN = {
  name: 'Ospex',
  version: '3',
  chainId: CHAIN_ID,
  verifyingContract: BETTING_SET.matching,
} as const;

/** The signed order's ten fields, in the matching contract's order. */
export const ORDER_TYPES = {
  OspexOrder: [
    { name: 'account', type: 'address' },
    { name: 'gameId', type: 'uint256' },
    { name: 'scorer', type: 'address' },
    { name: 'lineTicks', type: 'int32' },
    { name: 'positionType', type: 'uint8' },
    { name: 'oddsTick', type: 'uint16' },
    { name: 'riskAmount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'expiry', type: 'uint256' },
    { name: 'minFill', type: 'uint256' },
  ],
};

/** An order's hash under the order domain: what the matching contract's `getOrderHash` returns for the same ten fields. */
export function orderHash(order: OrderFields): string {
  return TypedDataEncoder.hash(ORDER_DOMAIN, ORDER_TYPES, order).toLowerCase();
}

/** Whether text is an unsigned 256-bit integer in decimal digits. */
export function fitsUint256(value: string): boolean {
  return UINT256_TEXT.test(value) && BigInt(value) <= UINT256_MAX;
}

/** Whether an order's ten fields fit the types the matching contract hashes them as, and its tick and line the contract's ranges. */
export function fitsOrderTypes(order: OrderFields): boolean {
  return (
    ADDRESS_PATTERN.test(order.account) &&
    ADDRESS_PATTERN.test(order.scorer) &&
    fitsUint256(order.gameId) &&
    Number.isInteger(order.lineTicks) &&
    order.lineTicks >= -INT32_BOUND &&
    order.lineTicks < INT32_BOUND &&
    Math.abs(order.lineTicks) <= MAX_LINE_TICKS &&
    Number.isInteger(order.oddsTick) &&
    order.oddsTick >= MIN_ODDS_TICK &&
    order.oddsTick <= MAX_ODDS_TICK &&
    fitsUint256(order.riskAmount) &&
    fitsUint256(order.nonce) &&
    fitsUint256(order.expiry) &&
    fitsUint256(order.minFill)
  );
}
