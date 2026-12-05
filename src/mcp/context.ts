import type { V3Reads } from '../v3/reads.js';

/** What every tool is handed: the start of its call's reads, bound to the call's deadline. A tool reads, never writes. */
export interface ToolContext {
  /** The call's reads, or null when the service has no courier or no node configured. */
  open(): V3Reads | null;
}

/** A tool's text, and whether the call could not be served: bad arguments, or a service not configured. */
export interface ToolAnswer {
  text: string;
  isError: boolean;
}

export function answer(lines: readonly string[]): ToolAnswer {
  return { text: lines.join('\n'), isError: false };
}

export function refusal(lines: readonly string[]): ToolAnswer {
  return { text: lines.join('\n'), isError: true };
}

/** Said when the service has no courier or no node configured. */
export const NOT_CONFIGURED = 'This Ospex service is not configured to read the order book. Nothing was read and nothing was placed.';

/** Said when an argument is refused before anything is read. */
export function argumentRefused(argument: string, why: string): ToolAnswer {
  return refusal([`The argument ${argument} ${why}. Nothing was read and nothing was placed.`]);
}
