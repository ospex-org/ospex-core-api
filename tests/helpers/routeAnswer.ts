import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';

/** What a handler on `route` answers to one GET of `path` over HTTP: its status and its parsed body. */
export async function answerOf(route: string, handler: RequestHandler, path: string): Promise<{ status: number; body: unknown }> {
  const server = createServer(express().get(route, handler));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the route is not listening on a port');
    const response = await fetch(`http://127.0.0.1:${String(address.port)}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
