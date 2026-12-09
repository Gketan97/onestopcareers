/**
 * Runs fn over items with at most `limit` calls in flight. Results come back in the order of items,
 * whatever order the calls finish in.
 */
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

/**
 * Like mapPool, but polite to a platform that may push back: it starts one call at a time and opens
 * one more slot after each success, up to `max`; a refusal drops it back to one (additive increase,
 * multiplicative decrease, as TCP does). `fn` resolves to 'ok' or 'refused'. `shouldStop()` is
 * checked before every new call, so a paused platform or a spent time budget stops new work at once.
 */
export function adaptivePool(items, max, fn, shouldStop = () => false) {
  return new Promise((resolve) => {
    let slots = 1;
    let active = 0;
    let next = 0;
    const pump = () => {
      while (active < slots && next < items.length && !shouldStop()) {
        const item = items[next++];
        active += 1;
        Promise.resolve()
          .then(() => fn(item))
          .catch(() => 'refused')
          .then((outcome) => {
            active -= 1;
            slots = outcome === 'refused' ? 1 : Math.min(max, slots + 1);
            pump();
          });
      }
      if (active === 0 && (next >= items.length || shouldStop())) resolve();
    };
    pump();
  });
}
