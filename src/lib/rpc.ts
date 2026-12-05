import { FetchRequest, JsonRpcProvider, Network } from 'ethers';
import { CHAIN_ID } from './bettingSet.js';
import { loadConfig } from './env.js';
import { OPERATION_DEADLINE_MS } from '../v3/deadline.js';

let provider: JsonRpcProvider | undefined;

/**
 * Lazy-init ethers JsonRpcProvider. Throws if `ALCHEMY_RPC_URL` is unset
 * — handlers that need RPC (e.g. tx-receipt parsers) catch this and
 * return 500 with `INTERNAL_ERROR` so the operator gets a clear signal
 * to set the env var.
 */
export function getProvider(): JsonRpcProvider {
  if (provider) return provider;
  const { alchemyRpcUrl } = loadConfig();
  if (!alchemyRpcUrl) {
    throw new Error('ALCHEMY_RPC_URL is not configured — required for tx-receipt parsing');
  }
  provider = new JsonRpcProvider(alchemyRpcUrl);
  return provider;
}

const V3_BATCH_MAX_COUNT = 100;
const V3_ATTEMPTS = 1;

/**
 * The provider the v3 reads use, on the same node setting: at most 100 calls in one batch, Polygon named up front so
 * no chain id is read unseen (the reader checks it itself), a throttled request not tried again, and no request
 * left open past one operation's deadline.
 */
export function v3ProviderFor(url: string): JsonRpcProvider {
  const connection = new FetchRequest(url);
  connection.setThrottleParams({ maxAttempts: V3_ATTEMPTS });
  connection.timeout = OPERATION_DEADLINE_MS;
  return new JsonRpcProvider(connection, Network.from(CHAIN_ID), {
    batchMaxCount: V3_BATCH_MAX_COUNT,
    staticNetwork: true,
  });
}
