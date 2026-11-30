/*
  How a pool's slots are shared, worked out in the page: the same arithmetic
  as the server's `pools.room_for` on an empty pool, so a page can draw the
  split for a pool somebody has only just switched on or chosen, before it is
  saved. Guarantees are percentages, in priority order.
*/

/**
 * What each kind is always given in a pool of `size`, and the most it can
 * reach when slots are free: what the guarantees above it leave.
 */
export function shareExample(guarantees, size) {
  let above = 0;
  return guarantees.map(({ kind, percent }) => {
    const always = Math.floor(((percent || 0) * size) / 100);
    const upTo = Math.max(0, size - above);
    above += always;
    return { kind, always, upTo };
  });
}

/** The guarantees a pool is shared by: its own, or the default. */
export function sharingFor(name, sharing) {
  const own = sharing && sharing.byPool && sharing.byPool[name];
  return { guarantees: own || (sharing && sharing.guarantees) || [], own: !!own };
}
