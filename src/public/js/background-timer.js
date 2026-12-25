/**
 * @file background-timer.js
 * An interval that keeps its pace while the page is hidden. Browsers slow setInterval() of a hidden page to one call per
 * second; messages from a worker are not slowed.
 */

export function startBackgroundInterval(callback, intervalMs) {
  if (typeof Worker === 'undefined') {
    const timer = setInterval(callback, intervalMs);
    return { stop: () => clearInterval(timer) };
  }
  const source = `setInterval(() => postMessage(0), ${Number(intervalMs)});`;
  const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  worker.onmessage = callback;
  return { stop: () => worker.terminate() };
}
