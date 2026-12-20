import type { Request, Response } from 'express';
import type { ApiError } from './errorHandler.js';

/** The status of the answer to a new signed quote on `POST /v1/commitments`. */
export const LEGACY_QUOTES_CLOSED_STATUS = 403;

/** The body of the answer to a new signed quote on `POST /v1/commitments`: the post is closed, and cancels and reads go on. */
export const LEGACY_QUOTES_CLOSED: ApiError = {
  error: 'New quotes are closed on this API; you can still read or cancel existing quotes.',
  code: 'LEGACY_QUOTES_CLOSED',
};

/**
 * Answers every request with `LEGACY_QUOTES_CLOSED` and passes none on. On the quote route it stands after the rate
 * limit and before the authentication, so a refused post has no signature read and nothing stored. Taking it off the
 * route opens the post again: nothing else holds it closed.
 */
export function refuseLegacyQuote(_req: Request, res: Response): void {
  res.status(LEGACY_QUOTES_CLOSED_STATUS).json(LEGACY_QUOTES_CLOSED);
}
