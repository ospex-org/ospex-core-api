import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isRecord } from '../../src/lib/guards.js';
import type { Block } from '../../src/v3/wire.js';

/** One JSON-RPC call as the node received it. */
export interface RpcCall {
  id: unknown;
  method: string;
  params: unknown[];
}

/** One HTTP request as the node received it: a single call, or a batch. */
export interface NodeRequest {
  batch: boolean;
  calls: RpcCall[];
}

/** One `eth_call` as the node received it: its contract, its calldata and its block parameter, verbatim. */
export interface EthCall {
  to: string;
  data: string;
  block: unknown;
}

/** What the node answers one contract read with. */
export type CallAnswer = { result: string } | { revert: string } | { error: string } | 'hang';

/** What the node answers a header read with: the header, no block (null), a raw answer, a failure, or nothing at all. */
export type HeaderAnswer = Block | null | { raw: unknown } | 'fail' | 'hang';

/** The chain the fake node serves. Contract reads are keyed by `callKey`, so an unnamed or wrong block finds nothing. */
export interface NodeWorld {
  chainId?: string;
  latest?: HeaderAnswer;
  finalized?: HeaderAnswer;
  /** Headers by their decimal number. A number not here is a block the node does not have, answered null. */
  byNumber?: Record<string, HeaderAnswer>;
  calls?: Record<string, CallAnswer>;
  /** An HTTP status to answer a request with, by its 0-based index, in place of its calls' answers. */
  httpStatus?: (requestIndex: number) => number | undefined;
}

export interface FakeNode {
  url: string;
  requests: NodeRequest[];
  calls: () => RpcCall[];
  ethCalls: () => EthCall[];
  close: () => Promise<void>;
}

/** The node's code for a contract's refusal, as a node answers `eth_call` with one. */
export const REVERT_CODE = 3;
/** The code the fake answers a call it holds nothing for with: a node's own failure, never a refusal. */
export const NO_ANSWER_CODE = -32000;
const METHOD_NOT_FOUND_CODE = -32601;
const PARSE_ERROR_CODE = -32700;
const HANG = Symbol('hang');

/** The key a contract read is answered by: the block's hash, the contract and the calldata, in lower case. */
export function callKey(blockHash: string, to: string, data: string): string {
  return `${blockHash.toLowerCase()}|${to.toLowerCase()}|${data.toLowerCase()}`;
}

function hex(decimal: string): string {
  return `0x${BigInt(decimal).toString(16)}`;
}

function header(block: Block): Record<string, string> {
  return { number: hex(block.number), hash: block.hash, timestamp: hex(block.time), parentHash: `0x${'00'.repeat(32)}` };
}

function asCall(raw: unknown): RpcCall {
  if (!isRecord(raw)) return { id: null, method: '', params: [] };
  return {
    id: raw['id'] ?? null,
    method: typeof raw['method'] === 'string' ? raw['method'] : '',
    params: Array.isArray(raw['params']) ? raw['params'] : [],
  };
}

function errorOf(id: unknown, code: number, message: string, data?: string): object {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function headerAnswer(id: unknown, answer: HeaderAnswer | undefined): object | typeof HANG {
  if (answer === 'hang') return HANG;
  if (answer === 'fail') return errorOf(id, NO_ANSWER_CODE, 'fake node: header not served');
  if (answer === undefined || answer === null) return { jsonrpc: '2.0', id, result: null };
  if ('raw' in answer) return { jsonrpc: '2.0', id, result: answer.raw };
  return { jsonrpc: '2.0', id, result: header(answer) };
}

function answer(world: NodeWorld, call: RpcCall): object | typeof HANG {
  if (call.method === 'eth_chainId') return { jsonrpc: '2.0', id: call.id, result: world.chainId ?? '0x89' };
  if (call.method === 'eth_getBlockByNumber') {
    const tag = call.params[0];
    if (tag === 'latest') return headerAnswer(call.id, world.latest);
    if (tag === 'finalized') return headerAnswer(call.id, world.finalized);
    if (typeof tag === 'string' && /^0x[0-9a-f]+$/i.test(tag)) {
      return headerAnswer(call.id, world.byNumber?.[BigInt(tag).toString()]);
    }
    return errorOf(call.id, NO_ANSWER_CODE, 'fake node: block tag not served');
  }
  if (call.method === 'eth_call') {
    const [tx, block] = call.params;
    if (!isRecord(tx) || !isRecord(block) || typeof block['blockHash'] !== 'string') {
      return errorOf(call.id, NO_ANSWER_CODE, 'fake node: a call not at a block hash');
    }
    const to = typeof tx['to'] === 'string' ? tx['to'] : '';
    const data = typeof tx['data'] === 'string' ? tx['data'] : '';
    const held = world.calls?.[callKey(block['blockHash'], to, data)];
    if (held === undefined) return errorOf(call.id, NO_ANSWER_CODE, 'fake node: no answer held for this call');
    if (held === 'hang') return HANG;
    if ('result' in held) return { jsonrpc: '2.0', id: call.id, result: held.result };
    if ('revert' in held) return errorOf(call.id, REVERT_CODE, 'execution reverted', held.revert);
    return errorOf(call.id, NO_ANSWER_CODE, held.error);
  }
  return errorOf(call.id, METHOD_NOT_FOUND_CODE, `fake node: ${call.method} is not served`);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** A JSON-RPC node on 127.0.0.1 at a free port, serving `world` and recording every request and batch it receives. */
export async function startFakeNode(world: NodeWorld): Promise<FakeNode> {
  const requests: NodeRequest[] = [];

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const text = await readBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(errorOf(null, PARSE_ERROR_CODE, 'fake node: body is not JSON')));
      return;
    }
    const batch = Array.isArray(parsed);
    const bodies: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    const calls = bodies.map(asCall);
    const index = requests.length;
    requests.push({ batch, calls });

    const status = world.httpStatus?.(index);
    if (status !== undefined) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'fake node: an HTTP failure' }));
      return;
    }
    const answers = calls.map((call) => answer(world, call));
    if (answers.some((a) => a === HANG)) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(batch ? answers : answers[0]));
  };

  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  server.on('connection', (socket) => socket.unref());
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    calls: () => requests.flatMap((r) => r.calls),
    ethCalls: () =>
      requests
        .flatMap((r) => r.calls)
        .filter((c) => c.method === 'eth_call')
        .map((c) => {
          const [tx, block] = c.params;
          const to = isRecord(tx) && typeof tx['to'] === 'string' ? tx['to'] : '';
          const data = isRecord(tx) && typeof tx['data'] === 'string' ? tx['data'] : '';
          return { to, data, block };
        }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
