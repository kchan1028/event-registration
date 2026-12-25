/**
 * Counts requests per network address in fixed time windows, in this server's memory only. Addresses are never
 * written to the database, and all counts clear on the first request after a window ends or when the server restarts. Each server instance counts separately.
 */
export function createAddressLimit(max: number, windowMs: number, clock: () => Date) {
  const counts = new Map<string, number>();
  let windowEnds = 0;

  /** Counts one request. Returns 0 when it is allowed, otherwise the seconds until the address may try again. */
  return (address: string): number => {
    const now = clock().getTime();
    if (now >= windowEnds) {
      counts.clear();
      windowEnds = now + windowMs;
    }
    const used = counts.get(address) ?? 0;
    if (used >= max) return Math.ceil((windowEnds - now) / 1000);
    counts.set(address, used + 1);
    return 0;
  };
}
