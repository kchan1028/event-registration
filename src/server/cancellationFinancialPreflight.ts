import { orderHasApprovedDeferral } from './deferralSettlement';
import { hasOrderCredit } from './creditReservations';
import type { CancellationFinancialPreflight } from '../shared/cancellations';
import type { createCancellationConfirmations } from './cancellationConfirmations';
import type { Db } from './db';
import { eventLock, HttpError } from './repo';
import { simulatedPaymentEvidence } from './simulatedPaymentEvidence';

/** A standalone result authorizes nothing; the executor must obtain fresh checks inside its transaction. */
export function createCancellationFinancialPreflight(db: Db, confirmations: ReturnType<typeof createCancellationConfirmations>, clock: () => Date) {
  return {
    async assess(eventId: string, confirmationId: string): Promise<CancellationFinancialPreflight> {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const plan = await confirmations.get(eventId, confirmationId);
        const blockers: CancellationFinancialPreflight['blockers'] = [];
        const result: CancellationFinancialPreflight = { confirmationId, eventId, assessedAt: clock().toISOString(), status: 'blocked', executionAvailable: false, blockers, entries: [], simulatedCashCents: null };
        let current;
        try { current = await confirmations.preview(eventId, plan.selection); }
        catch (error) {
          if (!(error instanceof HttpError) || ![404, 409, 422].includes(error.status)) throw error;
          blockers.push({ code: 'impact_unreviewable' }); return result;
        }
        if (current.fingerprint !== plan.previewFingerprint) blockers.push({ code: 'plan_changed' });
        const orderIds = [...new Set(current.preview.entries.map((e) => e.orderId))].sort();
        // Refund requests use these locks, not the event lock. Keep a stable order across an event.
        for (const id of orderIds) await db.lock(`refunds:${id}`);
        for (const entry of current.preview.financial.entries) {
          const cash = entry.policy?.returnAs === 'cash' ? entry.policy.amountCents : null;
          result.entries.push({ entryId: entry.entryId, orderId: entry.orderId, acceptedEntryCents: entry.acceptedEntryCents, nominalCashCents: cash });
          if (cash === null) blockers.push({ code: 'unsupported_policy', orderId: entry.orderId, entryId: entry.entryId });
          // Placement changes are an explicit review requirement, not permission to silently reinterpret a purchase.
          if (entry.reviewReasons.length) blockers.push({ code: 'allocation_review', orderId: entry.orderId, entryId: entry.entryId });
        }
        for (const orderId of orderIds) {
          const order = await db.get<{ status: string; total_cents: number }>('SELECT status,total_cents FROM orders WHERE id=$1 AND event_id=$2', [orderId, eventId]);
          if (!order || order.status !== 'confirmed' || current.preview.entries.some((e) => e.orderId === orderId && e.entryStatus !== 'confirmed')) blockers.push({ code: 'unsettled_order', orderId });
          if (await orderHasApprovedDeferral(db, orderId)) blockers.push({ code: 'allocation_review', orderId });
          const evidence = await simulatedPaymentEvidence(db, orderId, order?.total_cents ?? 0);
          if (evidence.providerEvidence) blockers.push({ code: 'provider_payment', orderId });
          if (!order || !evidence.recordedTotal || await hasOrderCredit(db, orderId, true)) blockers.push({ code: 'payment_reconciliation', orderId });
          if (evidence.hasRefundHistory) blockers.push({ code: 'refund_history', orderId });
          const nominal = result.entries.filter((e) => e.orderId === orderId).reduce((sum, e) => sum + (e.nominalCashCents ?? 0), 0);
          if (order && nominal > order.total_cents && !blockers.some((b) => b.code === 'payment_reconciliation' && b.orderId === orderId)) blockers.push({ code: 'payment_reconciliation', orderId });
        }
        if (!blockers.length) { result.status = 'financially_eligible_for_simulation'; result.simulatedCashCents = result.entries.reduce((sum, e) => sum + e.nominalCashCents!, 0); }
        return result;
      });
    },
  };
}
