import { isError, type Interface, type JsonRpcProvider, type Result } from 'ethers';
import { BYTES32_PATTERN, CHAIN_ID } from '../lib/bettingSet.js';
import { isRecord } from '../lib/guards.js';
import { beforeDeadline, type Deadline } from './deadline.js';
import type { Block, ChainWhy } from './wire.js';

/** A chain read: its value, or why it is not shown. */
export type ChainRead<T> = { ok: true; value: T } | { ok: false; why: ChainWhy };

/** A contract read: its decoded result, why it is not shown, or that the contract refused it. */
export type CallRead = { ok: true; value: Result } | { ok: false; why: ChainWhy | 'reverted' };

/** One contract read: the contract, its ABI, the function and its arguments. */
export interface Call {
  to: string;
  abi: Interface;
  fn: string;
  args: readonly unknown[];
}

/** The chain as the v3 reads see it: headers by tag or number, and contract reads at a block named by its hash. */
export interface ChainReader {
  /** The latest or the finalized header, read in one batch with the chain id, which must be Polygon's. */
  head(tag: 'latest' | 'finalized'): Promise<ChainRead<Block>>;
  /** The canonical header at a height, or null where the node has none. */
  blockAt(number: bigint): Promise<ChainRead<Block | null>>;
  /** Each call at `{ blockHash, requireCanonical: true }`, sent together so the provider batches them. */
  call(at: Block, calls: readonly Call[]): Promise<CallRead[]>;
}

const POLYGON_CHAIN_ID_HEX = `0x${CHAIN_ID.toString(16)}`;
const HEX_QUANTITY = /^0x[0-9a-f]{1,64}$/i;
const REVERT_CODE = 3;
const REVERT_WORDS = /revert/i;
const LATE = Symbol('late');

type Sent = { ok: true; value: unknown } | { ok: false; why: ChainWhy | 'reverted' };

/** A header as the node served it, or null where it is not one. */
function blockOf(raw: unknown): Block | null {
  if (!isRecord(raw)) return null;
  const { number, hash, timestamp } = raw;
  if (typeof number !== 'string' || !HEX_QUANTITY.test(number)) return null;
  if (typeof hash !== 'string' || !BYTES32_PATTERN.test(hash)) return null;
  if (typeof timestamp !== 'string' || !HEX_QUANTITY.test(timestamp)) return null;
  return { number: BigInt(number).toString(), hash: hash.toLowerCase(), time: BigInt(timestamp).toString() };
}

/** Whether a failed call is the contract's refusal, as the node words it, and not the node's own failure. */
function isRevert(err: unknown): boolean {
  if (!isError(err, 'CALL_EXCEPTION')) return false;
  const answered = err.info?.['error'];
  if (!isRecord(answered)) return false;
  const message = answered['message'];
  return answered['code'] === REVERT_CODE || (typeof message === 'string' && REVERT_WORDS.test(message));
}

/** The chain reader over one provider, for one operation: nothing is sent once its deadline has passed. */
export function chainReader(provider: JsonRpcProvider, deadline: Deadline): ChainReader {
  const send = async (method: string, params: unknown[]): Promise<Sent> => {
    if (deadline.passed()) return { ok: false, why: 'not-read-in-time' };
    try {
      const value = await beforeDeadline(provider.send(method, params), deadline, LATE);
      if (value === LATE) return { ok: false, why: 'not-read-in-time' };
      return { ok: true, value };
    } catch (err) {
      return { ok: false, why: method === 'eth_call' && isRevert(err) ? 'reverted' : 'node-failed' };
    }
  };

  const asChain = (sent: Sent): ChainRead<unknown> =>
    sent.ok ? sent : { ok: false, why: sent.why === 'reverted' ? 'node-failed' : sent.why };

  return {
    async head(tag) {
      const [chain, header] = await Promise.all([send('eth_chainId', []), send('eth_getBlockByNumber', [tag, false])]);
      const id = asChain(chain);
      if (!id.ok) return id;
      if (typeof id.value !== 'string' || id.value.toLowerCase() !== POLYGON_CHAIN_ID_HEX) return { ok: false, why: 'not-polygon' };
      const read = asChain(header);
      if (!read.ok) return read;
      const block = blockOf(read.value);
      return block === null ? { ok: false, why: 'node-answer-malformed' } : { ok: true, value: block };
    },

    async blockAt(number) {
      const read = asChain(await send('eth_getBlockByNumber', [`0x${number.toString(16)}`, false]));
      if (!read.ok) return read;
      if (read.value === null) return { ok: true, value: null };
      const block = blockOf(read.value);
      return block === null ? { ok: false, why: 'node-answer-malformed' } : { ok: true, value: block };
    },

    async call(at, calls) {
      const blockParam = { blockHash: at.hash, requireCanonical: true };
      const sent = await Promise.all(
        calls.map((c) => send('eth_call', [{ to: c.to, data: c.abi.encodeFunctionData(c.fn, c.args) }, blockParam])),
      );
      return sent.map((answer, i): CallRead => {
        if (!answer.ok) return answer;
        const c = calls[i];
        if (c === undefined || typeof answer.value !== 'string') return { ok: false, why: 'node-answer-malformed' };
        try {
          return { ok: true, value: c.abi.decodeFunctionResult(c.fn, answer.value) };
        } catch {
          return { ok: false, why: 'node-answer-malformed' };
        }
      });
    },
  };
}
