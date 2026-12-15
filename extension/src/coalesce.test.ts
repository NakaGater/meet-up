import { expect, it } from 'vitest';
import { coalesce } from './coalesce.js';

it('runs once per delay window however many times it is triggered, then can be triggered again', () => {
  const timers: Array<{ callback: () => void; ms: number }> = [];
  let runs = 0;
  const trigger = coalesce(
    () => runs++,
    250,
    (callback, ms) => timers.push({ callback, ms }),
  );

  trigger();
  trigger();
  trigger();
  expect(runs).toBe(0);
  expect(timers.map((timer) => timer.ms)).toEqual([250]);

  timers[0]!.callback();
  expect(runs).toBe(1);

  trigger();
  trigger();
  expect(timers).toHaveLength(2);
  timers[1]!.callback();
  expect(runs).toBe(2);
});
