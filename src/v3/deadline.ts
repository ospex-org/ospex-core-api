/** How long one v3 read may take, end to end: the same 20 seconds as a tool call. */
export const OPERATION_DEADLINE_MS = 20_000;

/** One operation's deadline. Its signal aborts when the time is up; nothing new starts once the clock reaches it, aborted or not. */
export interface Deadline {
  readonly signal: AbortSignal;
  remainingMs(): number;
  passed(): boolean;
}

/** A deadline `ms` from now, and the call that releases its timer once the operation has answered. */
export function deadlineIn(ms: number = OPERATION_DEADLINE_MS): Deadline & { release(): void } {
  const endsAt = Date.now() + ms;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref();
  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, endsAt - Date.now()),
    passed: () => controller.signal.aborted || Date.now() >= endsAt,
    release: () => clearTimeout(timer),
  };
}

/** What `work` settles to, or `late` once the deadline passes first. A rejection after that is held, not left unhandled. */
export async function beforeDeadline<T, L>(work: Promise<T>, deadline: Deadline, late: L): Promise<T | L> {
  if (deadline.passed()) {
    work.catch(() => undefined);
    return late;
  }
  let onAbort: (() => void) | undefined;
  const lateAnswer = new Promise<L>((resolve) => {
    onAbort = () => resolve(late);
    deadline.signal.addEventListener('abort', onAbort, { once: true });
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, lateAnswer]);
  } finally {
    if (onAbort !== undefined) deadline.signal.removeEventListener('abort', onAbort);
  }
}
