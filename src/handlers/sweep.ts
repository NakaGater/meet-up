import type { App } from '../app/app.js';
import { getApp } from './bootstrap.js';

/** EventBridge schedule -> look for meetings the webhook missed. */
export function makeSweepHandler(app: () => Promise<Pick<App, 'sweep'>>) {
  return async (): Promise<{ created: number }> => {
    const created = await (await app()).sweep();
    return { created: created.length };
  };
}

export const handler = makeSweepHandler(getApp);
