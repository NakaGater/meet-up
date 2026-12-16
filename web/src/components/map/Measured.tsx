/** A box whose height is reported to the layout (through the environment seam) now and whenever it changes. */
import type { ComponentChildren, JSX } from 'preact';
import { useRef } from 'preact/hooks';
import { useMount } from '../../hooks.js';
import type { MapEnv } from './env.js';

/** Receives the measured height of the box registered under `id`. */
export type Report = (id: string, height: number) => void;

export interface MeasuredProps {
  env: MapEnv;
  /** What is measured (a card id, an issue id). Fixed for the lifetime of the box. */
  id: string;
  /** Must be stable: it is bound when the box mounts. */
  report: Report;
  children?: ComponentChildren;
  class: string;
  style?: Record<string, string | number>;
  /** State attributes of the box (data-*). */
  [data: `data-${string}`]: string | boolean | undefined;
}

export function Measured({ env, id, report, children, ...rest }: MeasuredProps): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  useMount(() => env.watchSize(box.current as HTMLDivElement, (size) => report(id, size.h)));
  return (
    <div ref={box} {...rest}>
      {children}
    </div>
  );
}
