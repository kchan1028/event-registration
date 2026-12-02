import type { Db } from './db';

/** Both sides belong to one purchase. Ordinary refunds must not settle either side independently. */
export async function orderHasApprovedDeferral(db: Db, orderId: string): Promise<boolean> {
  return Boolean(await db.get(`
    SELECT 1 FROM order_entries e
    JOIN direct_deferral_requests d ON d.source_entry_id = e.id
    WHERE e.order_id = $1 AND d.approved_at IS NOT NULL
    UNION ALL
    SELECT 1 FROM order_entries e
    JOIN direct_deferral_requests d ON d.destination_entry_id = e.id
    WHERE e.order_id = $1
    LIMIT 1
  `, [orderId]));
}
