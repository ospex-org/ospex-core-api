import { vi } from 'vitest';

/** Sets the time that `Date` gives, also where it is set already, and leaves every timer real. `vi.useRealTimers()` ends it. */
export function setClock(iso: string): void {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}
