import { readFileSync } from 'node:fs';
import { BETTING_SET, GAMES_SET } from '../../src/lib/bettingSet.js';
import type { Block } from '../../src/v3/wire.js';
import { callKey, type CallAnswer } from './fakeNode.js';

interface Encoded {
  calls: Record<string, { command: string; output: string }>;
  results: Record<string, { source: string; command: string; output: string }>;
}

const ENCODED: Encoded = JSON.parse(readFileSync(new URL('../fixtures/v3/encoded.json', import.meta.url), 'utf8'));
const HEX_DIGITS_PER_BYTE = 2;
const INVALID_UTF8_BYTE_HEX = 'ff';

/** The block the games' values were read at, live. */
export const H: Block = {
  number: '98454007',
  hash: '0xe57b248322f7256753af79a5bf33e719a33af010a365bd54f171398376f4f45e',
  time: '1796386500',
};

/** Made-up blocks: a market list, a market page, their final blocks, the final block F, and a Cross's blocks. */
export const L: Block = { number: '98454009', hash: `0x${'b1'.repeat(32)}`, time: '1796386504' };
export const LF: Block = { number: '98453975', hash: `0x${'f1'.repeat(32)}`, time: '1796386436' };
export const P: Block = { number: '98454010', hash: `0x${'b2'.repeat(32)}`, time: '1796386506' };
export const PF: Block = { number: '98453976', hash: `0x${'f2'.repeat(32)}`, time: '1796386438' };
export const F: Block = { number: '98454040', hash: `0x${'d4'.repeat(32)}`, time: '1796386570' };
export const CF: Block = { number: '98454030', hash: `0x${'c3'.repeat(32)}`, time: '1796386550' };
export const CROSS_BLOCK: Block = { number: '98454020', hash: `0x${'a5'.repeat(32)}`, time: '1796386530' };

const CONTRACTS: Record<string, string> = {
  games: GAMES_SET,
  matching: BETTING_SET.matching,
  markets: BETTING_SET.markets,
  positions: BETTING_SET.positions,
};

/** A call's calldata as cast wrote it, by its name in the fixture. */
export function calldata(name: string): string {
  const call = ENCODED.calls[name];
  if (call === undefined) throw new Error(`no calldata named ${name} in encoded.json`);
  return call.output;
}

/** A return value as cast wrote it, by its name in the fixture. */
export function encoded(name: string): string {
  const result = ENCODED.results[name];
  if (result === undefined) throw new Error(`no result named ${name} in encoded.json`);
  return result.output;
}

/** `name`'s answer with the last byte of `text`, which it holds once, made a byte that is not UTF-8. */
export function invalidUtf8(name: string, text: string): CallAnswer {
  const good = Buffer.from(text, 'utf8').toString('hex');
  const output = encoded(name);
  if (output.split(good).length !== 2) throw new Error(`${name} does not hold ${text} once`);
  return { result: output.replace(good, `${good.slice(0, -HEX_DIGITS_PER_BYTE)}${INVALID_UTF8_BYTE_HEX}`) };
}

/** The contract a call's name starts with: `games.`, `matching.`, `markets.` or `positions.`. */
export function contractOf(name: string): string {
  const role = name.slice(0, name.indexOf('.'));
  const address = CONTRACTS[role];
  if (address === undefined) throw new Error(`no contract for the call ${name}`);
  return address;
}

/** The node's answers at one block: each named call answered by a named result, or by a refusal, failure or hang. */
export function readsAt(block: Block, answers: Record<string, string | CallAnswer>): Record<string, CallAnswer> {
  const held: Record<string, CallAnswer> = {};
  for (const [name, answer] of Object.entries(answers)) {
    held[callKey(block.hash, contractOf(name), calldata(name))] = typeof answer === 'string' ? { result: encoded(answer) } : answer;
  }
  return held;
}
