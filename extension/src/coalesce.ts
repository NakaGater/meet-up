/** Collapse bursts of calls (MutationObserver fires constantly on Notion) into one run per `ms`. */
export function coalesce(run: () => void, ms: number, setTimer: (callback: () => void, ms: number) => unknown): () => void {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    setTimer(() => {
      scheduled = false;
      run();
    }, ms);
  };
}
