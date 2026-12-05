import type { Request, Response } from 'express';
import type { ApiError } from '../middleware/errorHandler.js';
import { readBet } from '../v3/bets.js';
import { deadlineIn } from '../v3/deadline.js';
import { readMarkets } from '../v3/markets.js';
import { readQuote } from '../v3/quote.js';
import type { OpenReads, V3Reads } from '../v3/reads.js';
import { betQuery, marketsQuery, quoteQuery, type Parsed } from '../v3/wire.js';

type Handler = (req: Request, res: Response) => Promise<void>;

const ANSWERED = 200;
const ARGUMENT_REFUSED = 400;
const NOT_CONFIGURED_STATUS = 503;

const NOT_CONFIGURED: ApiError = { error: 'This service is not configured to read the order book.', code: 'NOT_CONFIGURED' };

function pathHash(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

function route<R, A>(open: OpenReads, parse: (req: Request) => Parsed<R>, read: (request: R, reads: V3Reads) => Promise<A>): Handler {
  return async (req, res) => {
    const parsed = parse(req);
    if (!parsed.ok) {
      res.status(ARGUMENT_REFUSED).json({ error: `${parsed.refusal.argument} ${parsed.refusal.why}`, code: 'INVALID_PARAM' } satisfies ApiError);
      return;
    }
    const deadline = deadlineIn();
    try {
      const reads = open(deadline);
      if (reads === null) {
        res.status(NOT_CONFIGURED_STATUS).json(NOT_CONFIGURED);
        return;
      }
      res.status(ANSWERED).json(await read(parsed.value, reads));
    } finally {
      deadline.release();
    }
  };
}

/**
 * The v3 reads' handlers, each the same object its MCP tool says in words: 400 `INVALID_PARAM` for an argument refused,
 * 503 `NOT_CONFIGURED` without a courier or a node, otherwise 200 with the answer, whatever it shows or does not.
 */
export function v3Handlers(open: OpenReads): { markets: Handler; quote: Handler; bet: Handler } {
  return {
    markets: route(open, (req) => marketsQuery(req.query), readMarkets),
    quote: route(open, (req) => quoteQuery(req.query), readQuote),
    bet: route(open, (req) => betQuery(pathHash(req.params['orderHash']), req.query), readBet),
  };
}
