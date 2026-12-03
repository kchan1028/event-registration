import type { Db } from './db';

export async function simulatedPaymentEvidence(db: Db, orderId: string, totalCents: number) {
  const attempts = await db.all<{
    provider: string;
    outcome: string;
    result_status: string;
    amount_cents: number | null;
    provider_ref: string | null;
  }>(
    'SELECT provider, outcome, result_status, amount_cents, provider_ref FROM payment_attempts WHERE order_id = $1',
    [orderId],
  );
  const providerEvidence = attempts.some((attempt) => attempt.provider !== 'simulated' || attempt.provider_ref !== null)
    || Boolean(await db.get(`
      SELECT 1 FROM payment_sessions WHERE order_id = $1
      UNION ALL SELECT 1 FROM provider_events WHERE order_id = $1
      LIMIT 1
    `, [orderId]));
  // Earlier simulated confirmations recorded a null amount for the full order total.
  const settled = attempts.filter((attempt) => attempt.outcome === 'success' && attempt.result_status === 'confirmed');
  const recordedTotal = settled.length > 0 && settled.every((attempt) => attempt.amount_cents === null || attempt.amount_cents === totalCents)
    && !attempts.some((attempt) => attempt.outcome === 'mismatch' || attempt.result_status === 'needs_attention');
  const hasRefundHistory = Boolean(await db.get('SELECT 1 FROM refunds WHERE order_id = $1 LIMIT 1', [orderId]));
  return { providerEvidence, recordedTotal, hasRefundHistory };
}
