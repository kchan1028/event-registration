import { createHash } from 'node:crypto';
import { newId } from '../shared/factory';
import { todayIn } from '../shared/pricing';
import { refundPolicyEntitlement } from '../shared/refundPolicy';
import type { Quote } from '../shared/pricing';
import type { Db } from './db';
import { recordWithdrawalDeclineNotice } from './email';
import { paidLine, type Orders } from './orders';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { orderWasTransferred } from './riderTransfers';
import { eventLock, HttpError, type Repo } from './repo';

/**
 * Rider-requested entry changes (product.md "Rider self-service"). A rider asks to withdraw one paid entry, seeing
 * what the accepted refund policy would return, or to move it to another category, seeing the new price and the
 * difference. An organizer approves (the existing organizer withdrawal or transfer runs, with all its checks) or
 * declines with a reason. Nothing here charges or refunds: money stays a separate finance step.
 */

export type WithdrawalReturn = 'cash' | 'credit' | 'rider_choice';

/** A category the entry could move to now, with its price today and the difference from what was paid (owed if positive). */
export interface TransferOption {
  categoryId: string;
  categoryName: string;
  /** The code shown on the receipt (first classification, else timing code) and the race, so same-named categories differ. */
  code: string;
  raceName: string;
  newPriceCents: number;
  differenceCents: number;
}

export interface WithdrawalPolicyPreview {
  entryId: string;
  categoryId: string;
  categoryName: string;
  amountPaidCents: number;
  onDate: string;
  /** Null when the order was sold without structured refund rules, and always null for a transfer request. */
  entitlement: { returnAs: WithdrawalReturn; percent: number; amountCents: number } | null;
  /** Set only for a transfer request: the target the rider saw. */
  transfer?: TransferOption;
}

export interface WithdrawalRequest {
  id: string;
  eventId: string;
  orderId: string;
  entryId: string;
  riderName: string;
  kind: 'withdraw' | 'transfer';
  reason: string;
  policy: WithdrawalPolicyPreview;
  status: 'open' | 'approved' | 'declined';
  decisionReason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

interface EntryFacts {
  event_id: string;
  order_id: string;
  entry_status: string;
  order_status: string;
  category_id: string;
  original_category_id: string | null;
  published_version: number;
  quote_json: Quote;
}

interface Row {
  id: string; event_id: string; order_id: string; entry_id: string; category_id: string; client_request_id: string; reason: string;
  kind: WithdrawalRequest['kind']; to_category_id: string | null;
  policy_json: WithdrawalPolicyPreview; status: WithdrawalRequest['status']; decision_reason: string | null;
  created_at: string; decided_at: string | null; rider_name: string;
}

const SELECT = `SELECT w.*, concat_ws(' ', o.rider_json->>'firstName', o.rider_json->>'lastName') AS rider_name
  FROM withdrawal_requests w JOIN orders o ON o.id = w.order_id`;

const toView = (r: Row): WithdrawalRequest => ({
  id: r.id, eventId: r.event_id, orderId: r.order_id, entryId: r.entry_id, riderName: r.rider_name, kind: r.kind, reason: r.reason,
  policy: r.policy_json, status: r.status, decisionReason: r.decision_reason,
  createdAt: new Date(r.created_at).toISOString(), decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
});

export type BulkWithdrawalPreview =
  | { id: string; request: WithdrawalRequest; policy: WithdrawalPolicyPreview; fingerprint: string }
  | { id: string; error: string };

export type BulkWithdrawalResult = { id: string; approved: true } | { id: string; error: string };

export function createWithdrawalRequests(db: Db, repo: Repo, orders: Orders, clock: () => Date, senderAddress?: string) {
  async function facts(entryId: string) {
    const e = await db.get<EntryFacts>(
      `SELECT o.event_id, e.order_id, e.status AS entry_status, o.status AS order_status, e.category_id, e.original_category_id,
              o.published_version, o.quote_json
       FROM order_entries e JOIN orders o ON o.id = e.order_id WHERE e.id = $1`, [entryId],
    );
    if (!e) throw new HttpError(404, 'Entry not found.');
    return e;
  }

  /** What the accepted policy would return for this one paid, active entry today. Read-only; reserves nothing. */
  /** `forTransfer`: a category change, which drops the refund entitlement, so refund limits do not apply. */
  async function preview(entryId: string, forTransfer = false): Promise<WithdrawalPolicyPreview> {
    const e = await facts(entryId);
    if (e.order_status !== 'confirmed' || e.entry_status !== 'confirmed') throw new HttpError(409, 'Only a paid, active entry can be withdrawn.');
    // A deferred entry's refund terms come from the original purchase; the organizer settles it through the linked workflow.
    if (await orderHasApprovedDeferral(db, e.order_id)) {
      throw new HttpError(409, 'This entry was moved from an earlier purchase. Ask the organizer to withdraw it under your original refund terms.');
    }
    const config = await repo.getVersion(e.event_id, e.published_version);
    const amountPaidCents = paidLine(e.quote_json, e)?.totalCents ?? 0;
    const onDate = todayIn(config.event.timeZone, clock());
    const firstDay = config.days.map((d) => d.date).sort()[0];
    const entitlement = refundPolicyEntitlement(config.registration.refundRules, firstDay, onDate, amountPaidCents, 'withdrawal');
    // Money stays with whoever paid: a handed-over registration is never returned as credit, so do not offer a request staff
    // cannot fulfil. (Withdrawal terms return cash or credit; rider's choice exists only for organizer cancellation.)
    if (!forTransfer && entitlement?.returnAs === 'credit' && await orderWasTransferred(db, e.order_id)) {
      throw new HttpError(409, 'This registration was transferred to you, and its refund terms return credit, which a transferred registration cannot receive. Ask the organizer.');
    }
    return {
      entryId,
      categoryId: e.category_id,
      // An organizer may have moved the entry into a category added after purchase, so fall back to the published version.
      categoryName: config.categories.find((c) => c.id === e.category_id)?.name
        ?? (await repo.getPublished(e.event_id)).config.categories.find((c) => c.id === e.category_id)?.name
        ?? 'This entry',
      amountPaidCents,
      onDate,
      entitlement,
    };
  }

  async function one(id: string) {
    const row = await db.get<Row>(`${SELECT} WHERE w.id = $1`, [id]);
    if (!row) throw new HttpError(404, 'Withdrawal request not found.');
    return row;
  }

  async function approvalRow(eventId: string, id: string, withdrawalOnly = false) {
    const row = await one(id);
    if (row.event_id !== eventId) throw new HttpError(404, 'Withdrawal request not found.');
    if (withdrawalOnly && row.kind !== 'withdraw') throw new HttpError(409, 'Review category changes individually.');
    if (row.status !== 'open') throw new HttpError(409, `This request was already ${row.status}.`);
    // The rider asked about one category and has not asked to leave a different one.
    if ((await facts(row.entry_id)).category_id !== row.category_id) {
      throw new HttpError(409, 'This entry moved to another category after the rider asked. Decline this request and check with the rider.');
    }
    return row;
  }

  async function bulkPreviewRow(eventId: string, id: string): Promise<BulkWithdrawalPreview> {
    try {
      const row = await approvalRow(eventId, id, true);
      const request = toView(row);
      const policy = await preview(row.entry_id);
      const fingerprint = createHash('sha256').update(JSON.stringify({ request, policy })).digest('hex');
      return { id, request, policy, fingerprint };
    } catch (error) {
      if (!(error instanceof HttpError) || ![404, 409].includes(error.status)) throw error;
      return { id, error: error.message };
    }
  }

  const requests = {
    async previewBulk(eventId: string, ids: string[]) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const results: BulkWithdrawalPreview[] = [];
        for (const id of ids) results.push(await bulkPreviewRow(eventId, id));
        return results;
      });
    },

    async approveBulk(eventId: string, accountId: string, selection: { id: string; fingerprint: string }[]): Promise<BulkWithdrawalResult[]> {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const results: BulkWithdrawalResult[] = [];
        for (const { id, fingerprint } of selection) {
          const current = await bulkPreviewRow(eventId, id);
          if ('error' in current) {
            results.push(current);
          } else if (current.fingerprint !== fingerprint) {
            results.push({ id, error: 'This request changed after the preview. Review it again.' });
          } else {
            try {
              await requests.approve(eventId, id, accountId);
              results.push({ id, approved: true });
            } catch (error) {
              if (!(error instanceof HttpError) || ![404, 409].includes(error.status)) throw error;
              results.push({ id, error: error.message });
            }
          }
        }
        return results;
      });
    },
    preview,

    /** The open request for an entry, if any, so the rider sees it is waiting. */
    async openFor(entryId: string): Promise<WithdrawalRequest | null> {
      const row = await db.get<Row>(`${SELECT} WHERE w.entry_id = $1 AND w.status = 'open'`, [entryId]);
      return row ? toView(row) : null;
    },

    /** A rider asks to withdraw a paid, active entry. One open request per entry; an exact retry returns the same request. */
    async request(
      entryId: string,
      accountId: string,
      body: { clientRequestId: string; reason: string; expectedCategoryId: string; expectedReturnAs: WithdrawalReturn | null; expectedAmountCents: number | null },
    ): Promise<WithdrawalRequest> {
      return db.transaction(async () => {
        const { event_id } = await facts(entryId);
        await db.lock(eventLock(event_id));
        // A retry is answered only to the account that sent it: after a rider transfer the entry has a new owner.
        if (await db.get('SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND client_request_id = $2 AND requested_by IS DISTINCT FROM $3', [entryId, body.clientRequestId, accountId])) {
          throw new HttpError(409, 'This request ID was already used. Reload the page and try again.');
        }
        const same = await db.get<Row>(`${SELECT} WHERE w.entry_id = $1 AND w.client_request_id = $2`, [entryId, body.clientRequestId]);
        if (same) {
          // An exact retry only: the same reason and the terms the rider saw.
          if (same.reason !== body.reason || same.kind !== 'withdraw' || same.policy_json.categoryId !== body.expectedCategoryId
            || (same.policy_json.entitlement?.returnAs ?? null) !== body.expectedReturnAs || (same.policy_json.entitlement?.amountCents ?? null) !== body.expectedAmountCents) {
            throw new HttpError(409, 'This request id was already used for a different request.');
          }
          return toView(same);
        }
        const e = await facts(entryId);
        if (e.order_status !== 'confirmed' || e.entry_status !== 'confirmed') throw new HttpError(409, 'Only a paid, active entry can be withdrawn.');
        if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND status = 'open'`, [entryId])) {
          throw new HttpError(409, 'A request for this entry is already waiting for the organizer.');
        }
        // The rider confirms the amount they were shown; if the policy step changed since (a deadline passed), they review it again.
        const policy = await preview(entryId);
        if (policy.categoryId !== body.expectedCategoryId) {
          throw new HttpError(409, 'This entry moved to another category since you looked. Review it and send your request again.');
        }
        if ((policy.entitlement?.returnAs ?? null) !== body.expectedReturnAs || (policy.entitlement?.amountCents ?? null) !== body.expectedAmountCents) {
          throw new HttpError(409, 'What withdrawing returns has changed since you looked. Review the new amount and send your request again.');
        }
        const id = newId('wdr');
        await db.run(
          `INSERT INTO withdrawal_requests (id, event_id, order_id, entry_id, category_id, requested_by, client_request_id, reason, policy_json, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10)`,
          [id, e.event_id, e.order_id, entryId, e.category_id, accountId, body.clientRequestId, body.reason, JSON.stringify(policy), clock().toISOString()],
        );
        return toView(await one(id));
      });
    },

    /** Categories this paid entry could move to now, each passing every organizer transfer check. Read-only. */
    async transferOptions(entryId: string): Promise<{ from: WithdrawalPolicyPreview; options: TransferOption[] }> {
      const from = { ...(await preview(entryId, true)), entitlement: null };
      const { config } = await repo.getPublished((await facts(entryId)).event_id);
      const options: TransferOption[] = [];
      for (const c of config.categories) {
        if (c.status !== 'active' || c.id === from.categoryId) continue;
        try {
          const check = await orders.transferCheck(entryId, c.id);
          options.push({
            categoryId: c.id, categoryName: c.name, code: c.classifications[0]?.code || c.timingCode, raceName: config.races.find((r) => r.id === c.raceId)?.name ?? '',
            newPriceCents: check.newPrice, differenceCents: check.newPrice - check.paid,
          });
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
        }
      }
      return { from, options };
    },

    /** A rider asks to move a paid entry to another category. The same rules as a withdrawal request apply, plus the target's checks. */
    async requestTransfer(
      entryId: string,
      accountId: string,
      body: { clientRequestId: string; reason: string; toCategoryId: string; expectedCategoryId: string; expectedNewPriceCents: number },
    ): Promise<WithdrawalRequest> {
      return db.transaction(async () => {
        const { event_id } = await facts(entryId);
        await db.lock(eventLock(event_id));
        // A retry is answered only to the account that sent it: after a rider transfer the entry has a new owner.
        if (await db.get('SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND client_request_id = $2 AND requested_by IS DISTINCT FROM $3', [entryId, body.clientRequestId, accountId])) {
          throw new HttpError(409, 'This request ID was already used. Reload the page and try again.');
        }
        const same = await db.get<Row>(`${SELECT} WHERE w.entry_id = $1 AND w.client_request_id = $2`, [entryId, body.clientRequestId]);
        if (same) {
          // An exact retry only: the same reason, target and the terms the rider saw.
          if (same.reason !== body.reason || same.kind !== 'transfer' || same.to_category_id !== body.toCategoryId
            || same.policy_json.categoryId !== body.expectedCategoryId || same.policy_json.transfer?.newPriceCents !== body.expectedNewPriceCents) {
            throw new HttpError(409, 'This request id was already used for a different request.');
          }
          return toView(same);
        }
        const from = { ...(await preview(entryId, true)), entitlement: null };
        if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND status = 'open'`, [entryId])) {
          throw new HttpError(409, 'A request for this entry is already waiting for the organizer.');
        }
        if (from.categoryId !== body.expectedCategoryId) {
          throw new HttpError(409, 'This entry moved to another category since you looked. Review it and send your request again.');
        }
        const check = await orders.transferCheck(entryId, body.toCategoryId);
        if (check.newPrice !== body.expectedNewPriceCents) {
          throw new HttpError(409, `The price of ${check.target.name} has changed since you looked. Review it and send your request again.`);
        }
        const transfer: TransferOption = {
          categoryId: check.target.id, categoryName: check.target.name, code: check.target.classifications[0]?.code || check.target.timingCode,
          raceName: check.config.races.find((r) => r.id === check.target.raceId)?.name ?? '',
          newPriceCents: check.newPrice, differenceCents: check.newPrice - check.paid,
        };
        const id = newId('wdr');
        await db.run(
          `INSERT INTO withdrawal_requests (id, event_id, order_id, entry_id, category_id, requested_by, client_request_id, reason, policy_json, status, created_at, kind, to_category_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10, 'transfer', $11)`,
          [id, check.e.event_id, check.e.order_id, entryId, from.categoryId, accountId, body.clientRequestId, body.reason, JSON.stringify({ ...from, transfer }), clock().toISOString(), check.target.id],
        );
        return toView(await one(id));
      });
    },

    async list(eventId: string): Promise<WithdrawalRequest[]> {
      const rows = await db.all<Row>(`${SELECT} WHERE w.event_id = $1 ORDER BY (w.status = 'open') DESC, w.created_at DESC, w.seq DESC`, [eventId]);
      return rows.map(toView);
    },

    /** The organizer withdraws or moves the entry through the existing organizer action, which records the change and the rider notice. */
    async approve(eventId: string, id: string, accountId: string): Promise<WithdrawalRequest> {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const row = await approvalRow(eventId, id);
        // The existing organizer action rechecks everything; if the move is no longer possible, the request stays open.
        // The rider agreed to a price, so the transfer is refused if the price it records (worked out once, inside it) differs.
        if (row.kind === 'transfer') {
          await orders.transferEntry(row.entry_id, row.to_category_id!, `Rider request: ${row.reason}`.slice(0, 300), { expectedNewPriceCents: row.policy_json.transfer?.newPriceCents ?? -1 });
        }
        else await orders.withdrawEntry(row.entry_id, `Rider request: ${row.reason}`.slice(0, 300));
        const change = await db.get<{ id: string }>(
          `SELECT id FROM entry_changes WHERE entry_id = $1 AND kind = $2 ORDER BY seq DESC LIMIT 1`, [row.entry_id, row.kind],
        );
        await db.run(
          `UPDATE withdrawal_requests SET status = 'approved', decided_by = $2, decided_at = $3, entry_change_id = $4 WHERE id = $1`,
          [id, accountId, clock().toISOString(), change?.id ?? null],
        );
        return toView(await one(id));
      });
    },

    /** The organizer keeps the entry and says why. The entry, payment and readiness are unchanged. */
    async decline(eventId: string, id: string, accountId: string, reason: string): Promise<WithdrawalRequest> {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const row = await one(id);
        if (row.event_id !== eventId) throw new HttpError(404, 'Withdrawal request not found.');
        if (row.status !== 'open') throw new HttpError(409, `This request was already ${row.status}.`);
        await db.run(
          `UPDATE withdrawal_requests SET status = 'declined', decided_by = $2, decided_at = $3, decision_reason = $4 WHERE id = $1`,
          [id, accountId, clock().toISOString(), reason],
        );
        await recordWithdrawalDeclineNotice(db, id, clock().toISOString(), senderAddress);
        return toView(await one(id));
      });
    },
  };
  return requests;
}

export type WithdrawalRequests = ReturnType<typeof createWithdrawalRequests>;
