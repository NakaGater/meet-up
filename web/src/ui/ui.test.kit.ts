/** Test kit for the design system's components (not a test file, not mutated): jsdom cleanup and a small render helper. */
import { cleanup, render } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import type { JSX } from 'preact';
import { afterAll, afterEach } from 'vitest';

// Vitest globals are off, so testing-library cannot register its own cleanup.
afterEach(() => cleanup());
// Preact schedules effects with a 35 ms fallback timer; let the last one fire before jsdom is torn down.
afterAll(() => new Promise<void>((resolve) => void setTimeout(resolve, 50)));

export const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup();

/** Renders `ui` and returns its first element. */
export function mount(ui: JSX.Element): HTMLElement {
  return render(ui).container.firstElementChild as HTMLElement;
}
export { render };
