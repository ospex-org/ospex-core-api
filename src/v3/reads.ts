import { v3ProviderFor } from '../lib/rpc.js';
import { chainReader, type ChainReader } from './chain.js';
import { courierClient, type CourierClient, type CourierTransport } from './courier.js';
import type { Deadline } from './deadline.js';
import { referenceReader, type ReferenceReader } from './reference.js';
import type { ChainWhy } from './wire.js';

/** What a v3 read is given for one operation: the chain, the courier and the games data, all bound to the operation's deadline. */
export interface V3Reads {
  chain: ChainReader;
  courier: CourierClient;
  reference: ReferenceReader;
  deadline: Deadline;
}

/** A contract's refusal where the read expects an answer is the node's answer contradicting itself: not shown, never a value. */
export function chainWhy(why: ChainWhy | 'reverted'): ChainWhy {
  return why === 'reverted' ? 'node-answer-malformed' : why;
}

/** Starts one operation's reads, bound to its deadline, or answers null when the service has no courier or no node configured. */
export type OpenReads = (deadline: Deadline) => V3Reads | null;

/**
 * The reads of a service configured with `config`: the node at `alchemyRpcUrl`, the courier at `courierUrl` reached through
 * `transport` (`fetch`, outside the tests), and the games data. Without a courier or a node, every operation answers null.
 */
export function readsOpener(
  config: { network: string; courierUrl?: string; alchemyRpcUrl?: string },
  transport: CourierTransport,
): OpenReads {
  const { courierUrl, alchemyRpcUrl, network } = config;
  if (courierUrl === undefined || alchemyRpcUrl === undefined) return () => null;
  const provider = v3ProviderFor(alchemyRpcUrl);
  const reference = referenceReader(network);
  return (deadline) => ({
    chain: chainReader(provider, deadline),
    courier: courierClient(courierUrl, transport, deadline),
    reference,
    deadline,
  });
}
