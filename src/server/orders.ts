import { hasOrderCredit, reserveDemoCredit, settleDemoCredit } from './creditReservations';
import { recordEntryChangeNotice, recordRegistrationConfirmation, recordRegistrationReceipt } from './email';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { isResearchExample, RESEARCH_REGISTRATION_MESSAGE } from '../shared/researchExamples';
import { randomInt } from 'node:crypto';
import { canAdmit, remainingForCategory, type LimitUsage } from '../shared/capacity';
import { evaluateCategory } from '../shared/eligibility';
import { checkSelection, checkSignature, enforcesWindows, findConflicts, localNow, missingBundleRaces, needsGuardian, newRiderDetailsSchema, profileOf, readiness, riderDetailsSchema, waiverAcceptanceSchema, windowState, type RiderDetails, type WaiverAcceptance, type WaiverEvidence } from '../shared/checkout';
import type { OrderStatus, ReservationLookupResult, ReservationStatus } from '../shared/checkout';
import { demoRider } from '../shared/fixtures';
import { newId } from '../shared/factory';
import { termsOf } from '../shared/coupons';
import type { RefundStatus } from '../shared/refunds';
import { formatOrderNumber, applyCorrection, matchesRegistration, type FieldChange, type RiderCorrection } from '../shared/lookup';
import { quote, todayIn, type Quote } from '../shared/pricing';
import { checkExtras, describeAnswers, EMPTY_EXTRAS, orderExtrasSchema, pruneExtras, type OrderExtras } from '../shared/categoryExtras';
import type { EventConfig } from '../shared/schema';
import { blocksPublicSale, effectiveWaitlistStatus, type StoredWaitlistStatus } from '../shared/waitlist';
import { refundPolicyLines } from '../shared/refundPolicy';
import type { Coupons } from './coupons';
import { juniorViewerSql, orderManagerSql, type Juniors } from './juniors';
import type { RegistrationAccess } from '../shared/juniors';
import type { Db } from './db';
import { cancellationClosed, publicCancellationStatus, requireCancellationOpen } from './cancellationClosure';
import { eventLock, HttpError, type Repo } from './repo';
import { DUPLICATE_RIDER_ENTRY, hasLiveRiderEntry } from './liveRiderEntry';

/**
 * Checkout: atomic holds, payment fulfillment, and organizer review.
 * Payment is simulated, or Stripe test mode (src/server/payments.ts) where configured.
 */

export type { OrderStatus };

/** success/failure from the simulated button or a provider; mismatch: a provider reported money that does not match the order total. */
type PaymentOutcome = 'success' | 'failure' | 'mismatch';

/** Where a payment attempt came from, kept with the attempt for reconciliation. */
export interface PaymentSource {
  provider: 'simulated' | 'stripe_test';
  /** The provider's payment reference (a Stripe PaymentIntent ID), when there is one. */
  ref: string | null;
  amountCents: number | null;
}

interface OrderRow {
  id: string;
  /** ISO time of the last change to the order row; a correction sets it to its own time. */
  updated_at: string;
  event_id: string;
  published_version: number;
  client_request_id: string;
  status: OrderStatus;
  rider_json: RiderDetails;
  waiver_json: WaiverAcceptance;
  waiver_evidence_json: WaiverEvidence | null;
  self_registration_account_id: string | null;
  quote_json: Quote;
  total_cents: number;
  hold_expires_at: string;
  staff_released_at: string | null;
  stripe_checkout_started_at: string | null;
  stripe_checkout_tracked: boolean;
  check_in_code: string | null;
  created_at: string;
  confirmed_at: string | null;
  extras_json: OrderExtras | null;
  coupon_id: string | null;
  account_id: string | null;
  junior_profile_id: string | null;
}

type ReservationRow = Pick<OrderRow, 'id' | 'published_version' | 'status' | 'hold_expires_at' | 'staff_released_at' | 'stripe_checkout_started_at' | 'stripe_checkout_tracked'>;

interface ChangeRow {
  id: string;
  order_id: string;
  entry_id: string;
  kind: 'transfer' | 'withdraw';
  from_category_id: string;
  to_category_id: string | null;
  amount_paid_cents: number;
  new_price_cents: number | null;
  difference_cents: number | null;
  reason: string;
  created_at: string;
}

interface CorrectionRow {
  order_id: string;
  changes_json: FieldChange[];
  cleared_reviews_json: { categoryId: string; note: string | null; reviewedAt: string | null }[] | null;
  reason: string;
  corrected_by_email: string | null;
  created_at: string;
}

interface EntryRow {
  id: string;
  order_id: string;
  category_id: string;
  rider_ref: string;
  status: 'held' | 'confirmed' | 'released' | 'withdrawn' | 'cancelled';
  original_category_id: string | null;
  withdrawn_at: string | null;
  cancelled_at: string | null;
  license_reviewed: boolean;
  license_review_note: string | null;
  license_reviewed_at: string | null;
  walk_up_marked_at: string | null;
}

/** Rows grouped by their order, keeping each order's rows in the order given. */
export function groupByOrder<T extends { order_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(r.order_id);
    if (list) list.push(r);
    else out.set(r.order_id, [r]);
  }
  return out;
}

/** A live order still matters to organizers and race day: anything but a cancelled order or a hold that ran out. */
export function isLiveOrder(o: { status: OrderStatus }): boolean {
  return o.status !== 'cancelled' && o.status !== 'expired';
}

/** The quote line an entry was bought on. A transferred entry keeps the line of the category it was bought in. */
export function paidLine(q: Quote, entry: { category_id: string; original_category_id: string | null }) {
  return q.lines.find((l) => l.categoryId === (entry.original_category_id ?? entry.category_id));
}

function fullMessage(name: string, limit: LimitUsage): string {
  return `${name} is full (${limit.name}: ${limit.used} of ${limit.limit}).`;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Opaque check-in code: identifies the order, contains no rider details, hard to guess. */
export function checkInCode(): string {
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

export function createOrders(db: Db, repo: Repo, clock: () => Date, holdMinutes: number, coupons: Coupons, juniors: Juniors, confirmationSender?: string) {
  const nowIso = () => clock().toISOString();
  const orderRow = (id: string) => db.get<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [id]);
  const entryRows = (orderId: string) => db.all<EntryRow>(`SELECT * FROM order_entries WHERE order_id = $1 ORDER BY seq`, [orderId]);

  /** Inside a transaction: take the event lock of the order or entry that `sql` finds, if it exists. */
  async function lockEventOf(sql: string, id: string) {
    const row = await db.get<{ event_id: string }>(sql, [id]);
    if (row) await db.lock(eventLock(row.event_id));
  }

  /** Effective status: holds that ran out read as expired without a background job. */
  function effectiveStatus(row: Pick<OrderRow, 'status' | 'hold_expires_at'>): OrderStatus {
    if ((row.status === 'held' || row.status === 'payment_failed') && row.hold_expires_at <= nowIso()) return 'expired';
    return row.status;
  }

  async function reservationOrder(eventId: string, clientRequestId: string) {
    return db.get<ReservationRow>(
      'SELECT id, published_version, status, hold_expires_at, staff_released_at, stripe_checkout_started_at, stripe_checkout_tracked FROM orders WHERE event_id = $1 AND client_request_id = $2',
      [eventId, clientRequestId],
    );
  }

  async function reservationStatus(eventId: string, row: ReservationRow): Promise<ReservationStatus> {
    const config = await repo.getVersion(eventId, row.published_version);
    const status = effectiveStatus(row);
    return {
      orderNumber: formatOrderNumber(row.id, config.event.isDemo),
      status,
      holdExpiresAt: status === 'held' || status === 'payment_failed' ? row.hold_expires_at : null,
      releasedByStaff: row.staff_released_at !== null,
    };
  }

  async function hasReservationPaymentEvidence(row: ReservationRow) {
    if (row.stripe_checkout_started_at) return true;
    return Boolean(await db.get(`
      SELECT 1 FROM payment_attempts WHERE order_id = $1 AND (outcome <> 'failure' OR provider <> 'simulated' OR provider_ref IS NOT NULL)
      UNION ALL SELECT 1 FROM payment_sessions WHERE order_id = $1
      UNION ALL SELECT 1 FROM provider_events WHERE order_id = $1
      UNION ALL SELECT 1 FROM refunds WHERE order_id = $1
      LIMIT 1`, [row.id]));
  }

  async function releaseHeldPlaces(eventId: string, orderId: string, staff?: { accountId: string; reason: string }) {
    const releasedAt = nowIso();
    await db.run(`UPDATE orders SET status = 'cancelled', updated_at = $1,
      staff_released_at = $3, staff_released_by = $4, staff_release_reason = $5 WHERE id = $2`,
      [releasedAt, orderId, staff ? releasedAt : null, staff?.accountId ?? null, staff?.reason ?? null]);
    await db.run(`UPDATE order_entries SET status = 'released' WHERE order_id = $1`, [orderId]);
    if (await hasOrderCredit(db, orderId)) await settleDemoCredit(db, eventId, orderId, 'release', clock);
    return releasedAt;
  }

  /**
   * Views for many orders with a fixed number of queries: one per event for its versions, then
   * every entry and change of the orders at once. Same result as building each order alone.
   */
  async function viewsOf(rows: OrderRow[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const configs = new Map<string, EventConfig>();
    const latestByEvent = new Map<string, number | null>();
    for (const eventId of new Set(rows.map((r) => r.event_id))) {
      const latest = (await repo.getEvent(eventId)).publishedVersion;
      latestByEvent.set(eventId, latest);
      const wanted = rows.filter((r) => r.event_id === eventId).map((r) => r.published_version);
      if (latest) wanted.push(latest);
      for (const [v, cfg] of await repo.getVersions(eventId, wanted)) configs.set(`${eventId}:${v}`, cfg);
    }
    const entries = groupByOrder(await db.all<EntryRow>(`SELECT * FROM order_entries WHERE order_id = ANY($1) ORDER BY seq`, [ids]));
    const changes = groupByOrder(
      await db.all<ChangeRow>(
        `SELECT id, order_id, entry_id, kind, from_category_id, to_category_id, amount_paid_cents, new_price_cents, difference_cents,
           -- A reason written before a rider transfer can hold the previous rider's details; the transfer record keeps it.
           CASE WHEN EXISTS (SELECT 1 FROM rider_transfers t WHERE t.order_id = c.order_id AND t.previous_json -> 'entryChanges' @> jsonb_build_array(jsonb_build_object('id', c.id)))
             THEN '' ELSE reason END AS reason, created_at
         FROM entry_changes c WHERE order_id = ANY($1) ORDER BY created_at, seq`,
        [ids],
      ),
    );
    const corrections = groupByOrder(
      await db.all<CorrectionRow>(
        `SELECT c.order_id, c.changes_json, c.cleared_reviews_json, c.reason, a.email AS corrected_by_email, c.created_at
         FROM rider_corrections c LEFT JOIN accounts a ON a.id = c.corrected_by WHERE c.order_id = ANY($1)
           -- Corrections of a rider who handed the order on hold that person's details. Acceptance copies them, by ID, into
           -- the transfer record for organizers; no order view shows those, and the rows stay stored.
           AND NOT EXISTS (SELECT 1 FROM rider_transfers t WHERE t.order_id = c.order_id AND t.previous_json -> 'corrections' @> jsonb_build_array(jsonb_build_object('id', c.id)))
         ORDER BY c.created_at, c.seq`,
        [ids],
      ),
    );
    // A transferred order's addenda are the terms its current rider accepted, not those of the original sale.
    const transferTerms = new Map((await db.all<{ order_id: string; accepted_terms_json: { addenda: { categoryId: string; title: string }[] } }>(
      `SELECT DISTINCT ON (order_id) order_id, accepted_terms_json FROM rider_transfers WHERE order_id = ANY($1) AND accepted_at IS NOT NULL ORDER BY order_id, seq DESC`,
      [ids],
    )).map((r) => [r.order_id, r.accepted_terms_json.addenda]));
    // How each paid order was paid: the simulated button or Stripe test mode.
    const paidWith = new Map(
      (
        await db.all<{ order_id: string; provider: PaymentSource['provider'] }>(
          `SELECT DISTINCT ON (order_id) order_id, provider FROM payment_attempts WHERE order_id = ANY($1) AND outcome = 'success' ORDER BY order_id, created_at DESC`,
          [ids],
        )
      ).map((r) => [r.order_id, r.provider]),
    );
    const orderCredits = new Map((await db.all<{ order_id: string; reserved: string; redeemed: string; reserved_until: string | null; restored: string }>(`
      SELECT e.order_id,
        MIN(r.expires_at) FILTER (WHERE r.released_at IS NULL AND r.redeemed_at IS NULL AND r.expires_at > $2) AS reserved_until,
        COALESCE(SUM(r.reserved_cents) FILTER (WHERE r.released_at IS NULL AND r.redeemed_at IS NULL AND r.expires_at > $2), 0)::text AS reserved,
        COALESCE(SUM(r.reserved_cents) FILTER (WHERE r.released_at IS NULL AND r.redeemed_at IS NOT NULL), 0)::text AS redeemed,
        COALESCE(SUM(s.restored_cents) FILTER (WHERE r.released_at IS NULL AND r.redeemed_at IS NOT NULL), 0)::text AS restored
      FROM rider_credit_reservations r
      JOIN order_entries e ON e.id = r.entry_id
      LEFT JOIN LATERAL (
        SELECT SUM(returns.restored_cents) AS restored_cents FROM rider_credit_restorations returns
        WHERE returns.credit_id = r.credit_id AND returns.entry_id = r.entry_id
      ) s ON true
      WHERE e.order_id = ANY($1)
      GROUP BY e.order_id
    `, [ids, nowIso()])).map((row) => [row.order_id, row]));
    // Refunds, without the organizer's reason or who asked: the rider sees this view too.
    const refunds = groupByOrder(
      await db.all<{ order_id: string; id: string; entry_id: string | null; amount_cents: number; status: RefundStatus; created_at: string; duplicate_charge: boolean }>(
        `SELECT r.order_id, r.id, r.entry_id, r.amount_cents, r.status, r.created_at,
                EXISTS (SELECT 1 FROM provider_events pe WHERE pe.order_id = r.order_id AND pe.result = 'duplicate_charge' AND pe.payment_ref = r.payment_ref) AS duplicate_charge
           FROM refunds r WHERE r.order_id = ANY($1) ORDER BY r.created_at`,
        [ids],
      ),
    );
    // Active bibs only. Registration search matches these numbers; a released bib stays in history.
    const activeBibs = groupByOrder(
      await db.all<{ order_id: string; bib: number }>(
        `SELECT order_id, bib FROM bib_assignments WHERE order_id = ANY($1) AND released_at IS NULL ORDER BY bib, seq`,
        [ids],
      ),
    );
    // Time trials: each rider's own start time from the race's current lock (owner decision: riders see it only after
    // the start list is locked). Read from the locked snapshot, so the time shown is the one that was sent.
    const lockedStarts = new Map<string, string | null>();
    const lockedRaces = new Set<string>();
    // Keyed by event and race: race ids are only unique within an event.
    for (const r of await db.all<{ event_id: string; race_id: string; rows_json: { entryId: string; startTime: string | null }[] }>(
      `SELECT l.event_id, l.race_id, s.rows_json FROM (
         SELECT DISTINCT ON (event_id, race_id) event_id, race_id, snapshot_version FROM start_list_locks
         WHERE event_id = ANY($1) ORDER BY event_id, race_id, locked_at DESC, seq DESC
       ) l JOIN start_list_snapshots s ON s.event_id = l.event_id AND s.race_id = l.race_id AND s.version = l.snapshot_version`,
      [[...new Set(rows.map((r) => r.event_id))]],
    )) {
      lockedRaces.add(`${r.event_id}:${r.race_id}`);
      for (const row of r.rows_json) lockedStarts.set(row.entryId, row.startTime);
    }
    return rows.map((row) => {
      const config = configs.get(`${row.event_id}:${row.published_version}`)!;
      // A transfer can move an entry to a category added in a later published version.
      const latestVersion = latestByEvent.get(row.event_id);
      const latest = latestVersion ? configs.get(`${row.event_id}:${latestVersion}`)! : config;
      const appliedCredit = orderCredits.get(row.id);
      const activeCredit = appliedCredit && (Number(appliedCredit.reserved) + Number(appliedCredit.redeemed) > 0);
      const creditAllocation = activeCredit ? {
        reservedCents: Number(appliedCredit.reserved),
        redeemedCents: Number(appliedCredit.redeemed),
        ...(Number(appliedCredit.restored) > 0 && { restoredCents: Number(appliedCredit.restored) }),
        cashPortionCents: row.total_cents - Number(appliedCredit.reserved) - Number(appliedCredit.redeemed),
        // The reservation can end before the hold when the credit itself expires first.
        ...(appliedCredit.reserved_until && { reservedUntil: appliedCredit.reserved_until }),
      } : undefined;
      return { ...buildView(row, config, latest, entries.get(row.id) ?? [], changes.get(row.id) ?? [], // A correction made after this row was read belongs to a later snapshot (possibly another rider's).
        (corrections.get(row.id) ?? []).filter((c) => Date.parse(c.created_at) <= Date.parse(row.updated_at)), lockedStarts, lockedRaces, transferTerms.get(row.id)), paidWith: paidWith.get(row.id) ?? null,
        ...(creditAllocation && { creditAllocation }),
        // A credit order whose credit was released or expired takes no further payment (see pay()); the rider starts again.
        // Includes failed credit orders saved before a decline cancelled them: pay() refuses any credit order not held.
        ...(appliedCredit && row.status !== 'confirmed' && (!activeCredit || row.status !== 'held') && { creditCheckoutEnded: true }),
        refunds: (refunds.get(row.id) ?? []).map((r) => ({ id: r.id, entryId: r.entry_id, amountCents: r.amount_cents, status: r.status, at: r.created_at, duplicateCharge: r.duplicate_charge })),
        bibs: [...new Set((activeBibs.get(row.id) ?? []).map((b) => b.bib))],
      };
    });
  }

  async function view(id: string) {
    const row = await orderRow(id);
    if (!row) throw new HttpError(404, 'Order not found.');
    return (await viewsOf([row]))[0];
  }

  async function checkoutView(id: string, selfRegistrationAccountId: string | null) {
    const order = await view(id);
    return selfRegistrationAccountId === null ? order : { ...order, selfRegistrationConfirmed: true };
  }

  function buildView(row: OrderRow, config: EventConfig, latest: EventConfig, rows: EntryRow[], changes: ChangeRow[], corrections: CorrectionRow[], lockedStarts: Map<string, string | null>, lockedRaces: Set<string>, transferAddenda?: { categoryId: string; title: string }[]) {
    const findCat = (id: string) => config.categories.find((c) => c.id === id) ?? latest.categories.find((c) => c.id === id);
    const rider = row.rider_json;
    const waiver = row.waiver_json;
    const q = row.quote_json;
    const extras: OrderExtras = row.extras_json ?? EMPTY_EXTRAS;
    const status = effectiveStatus(row);
    const guardianRequired = needsGuardian(config, rows.map((e) => e.category_id), rider.racingAge);
    const entries = rows.map((e) => {
      const cat = findCat(e.category_id);
      const cfg = config.categories.some((c) => c.id === e.category_id) ? config : latest;
      const race = cfg.races.find((r) => r.id === cat?.raceId);
      const dayIndex = race ? cfg.days.findIndex((d) => d.id === race.dayId) : -1;
      const day = dayIndex >= 0 ? cfg.days[dayIndex] : undefined;
      const sg = cfg.startGroups.find((g) => g.id === cat?.startGroupId);
      const paid = paidLine(q, e);
      return {
        id: e.id,
        categoryId: e.category_id,
        categoryName: cat?.name ?? 'Removed category',
        code: cat?.classifications[0]?.code || cat?.timingCode || '',
        raceName: race?.name ?? '',
        raceId: race?.id ?? '',
        dayId: race?.dayId ?? '',
        /** Published day label. Blank when that day is no longer in this configuration. */
        dayName: day?.label ?? '',
        /** Position in the published day list. A missing day sorts after the days that remain. */
        dayIndex: dayIndex >= 0 ? dayIndex : cfg.days.length,
        /** True for an individual time trial: `startTime` is then the rider's own, set only once the start list is locked. */
        timeTrial: race?.discipline === 'time_trial',
        /** The race's start list is locked. A time trial entry can still have no time: past midnight or added after the lock. */
        startListLocked: race ? lockedRaces.has(`${row.event_id}:${race.id}`) : false,
        startTime: race?.discipline === 'time_trial' ? (lockedStarts.get(e.id) ?? null) : (sg?.startTime ?? null),
        status: e.status === 'held' && status === 'expired' ? 'released' : e.status,
        licenseReviewed: e.license_reviewed,
        walkUp: e.walk_up_marked_at !== null,
        licenseReviewNote: e.license_review_note,
        /** What the rider paid for this entry at purchase (after discounts). Never changed by a transfer or withdrawal. */
        amountPaidCents: paid?.totalCents ?? 0,
        purchaseCategoryId: paid?.categoryId,
        /** The discount accepted on this entry at purchase, and why (bundle, additional race, or coupon). */
        discountCents: paid?.discountCents ?? 0,
        discountReason: paid?.discountReason ?? null,
        withdrawnAt: e.withdrawn_at,
        cancelledAt: e.cancelled_at,
        changes: changes
          .filter((c) => c.entry_id === e.id)
          .map((c) => ({
            id: c.id,
            kind: c.kind,
            fromCategoryName: findCat(c.from_category_id)?.name ?? 'Removed category',
            toCategoryName: c.to_category_id ? (findCat(c.to_category_id)?.name ?? 'Removed category') : null,
            amountPaidCents: c.amount_paid_cents,
            newPriceCents: c.new_price_cents,
            differenceCents: c.difference_cents,
            reason: c.reason,
            at: c.created_at,
          })),
        readiness: readiness({
          licenseReviewed: e.license_reviewed,
          licenseSimulated: !!e.license_review_note?.startsWith('Simulated'),
          signerName: waiver.signatureName,
          guardianRequired: needsGuardian(cfg, [e.category_id], rider.racingAge),
          guardianSigned: waiver.signerRole === 'guardian',
        }),
      };
    });
    return {
      id: row.id,
      /** Shown to riders. */
      orderNumber: formatOrderNumber(row.id, config.event.isDemo),
      eventId: row.event_id,
      eventName: config.event.name,
      isDemo: config.event.isDemo,
      publishedVersion: row.published_version,
      status,
      rider,
      waiver,
      waiverEvidence: row.waiver_evidence_json,
      guardianRequired,
      quote: q,
      /** Coupon code accepted with the order, or null. */
      couponCode: q.coupon && q.coupon.discountCents > 0 ? q.coupon.terms.code : null,
      totalCents: row.total_cents,
      holdExpiresAt: row.hold_expires_at,
      releasedByStaff: row.staff_released_at !== null,
      checkInCode: status === 'confirmed' ? row.check_in_code : null,
      createdAt: row.created_at,
      confirmedAt: row.confirmed_at,
      /** The refund rules and notes of the version this order was sold under, as sentences. */
      refundPolicy: refundPolicyLines(config),
      /** Answers to per-category questions and accepted category waiver addenda. */
      extras,
      answers: describeAnswers(latest, extras),
      addenda: extras.addenda.map((id) => ({ categoryId: id, title: transferAddenda?.find((t) => t.categoryId === id)?.title ?? findCat(id)?.addendum?.title ?? 'Category waiver addendum' })),
      entries,
      /** Organizer corrections to rider details, oldest first. Each has its reason, before/after values, and who made it (null before that was recorded). */
      corrections: corrections.map((c) => ({
        changes: c.changes_json,
        licenseReviewsCleared: c.cleared_reviews_json?.length ?? 0,
        reason: c.reason,
        by: c.corrected_by_email,
        at: c.created_at,
      })),
    };
  }

  /**
   * Waitlist rows that keep a category off public sale (waiting riders and live offers),
   * per category. Only categories with the waitlist turned on count.
   */
  async function waitlistBlockers(config: EventConfig, eventId: string): Promise<Map<string, { id: string; status: 'waiting' | 'offered' }[]>> {
    const enabled = new Set(config.categories.filter((c) => c.waitlistEnabled).map((c) => c.id));
    const out = new Map<string, { id: string; status: 'waiting' | 'offered' }[]>();
    if (enabled.size === 0) return out;
    const rows = await db.all<{ id: string; category_id: string; status: StoredWaitlistStatus; offer_expires_at: string | null }>(
      `SELECT id, category_id, status, offer_expires_at FROM waitlist_entries WHERE event_id = $1 AND status IN ('waiting', 'offered') ORDER BY created_at, seq`,
      [eventId],
    );
    for (const r of rows) {
      if (!enabled.has(r.category_id)) continue;
      const status = effectiveWaitlistStatus(r.status, r.offer_expires_at, nowIso());
      if (!blocksPublicSale(status)) continue;
      out.set(r.category_id, [...(out.get(r.category_id) ?? []), { id: r.id, status: status as 'waiting' | 'offered' }]);
    }
    return out;
  }

  /** Re-check and take places for every entry of an order, all or nothing. `excludeEntryIds` drops a redeemed offer's own reservation. */
  async function admitAll(
    config: EventConfig,
    eventId: string,
    categoryIds: string[],
    riderRef: string,
    excludeEntryIds: readonly string[] = [],
  ): Promise<{ ok: true } | { ok: false; message: string; categoryId: string }> {
    const current = (await repo.entries(eventId)).filter((e) => !excludeEntryIds.includes(e.id));
    for (const categoryId of categoryIds) {
      const r = canAdmit(config, current, categoryId, riderRef);
      const name = config.categories.find((c) => c.id === categoryId)?.name ?? 'A category';
      if (!r.ok) {
        const message = r.reason === 'full' ? fullMessage(name, r.blockedBy) : r.reason === 'closed' ? `${name} is closed to new entries.` : `${name} cannot be entered.`;
        return { ok: false, message, categoryId };
      }
      current.push({ id: `pending-${categoryId}`, categoryId, riderRef });
    }
    return { ok: true };
  }

  /**
   * Every check a category transfer must pass, read-only: the entry is paid and active, the target is open, eligible,
   * not a duplicate or schedule conflict, has no waitlist and has room. Returns the paid amount and the target's price today.
   * The organizer transfer and a rider's transfer preview use the same checks.
   */
  async function transferCheck(entryId: string, toCategoryId: string) {
    const e = await db.get<EntryRow & { event_id: string }>(`SELECT * FROM order_entries WHERE id = $1`, [entryId]);
    if (!e) throw new HttpError(404, 'Entry not found.');
    const row = (await orderRow(e.order_id))!;
    if (effectiveStatus(row) !== 'confirmed' || e.status !== 'confirmed') throw new HttpError(409, 'Only a paid, active entry can be transferred.');
    // The original purchase funds a deferred entry, so this order's zeroed quote cannot price a transfer.
    if (await orderHasApprovedDeferral(db, e.order_id)) throw new HttpError(409, 'This entry was moved from an earlier purchase. Withdraw it and settle it through the linked deferral instead.');
    if (e.category_id === toCategoryId) throw new HttpError(422, 'Choose a different category.');
    const { config } = await repo.getPublished(e.event_id);
    await requireCancellationOpen(db, e.event_id, config, [toCategoryId]);
    const target = config.categories.find((c) => c.id === toCategoryId);
    if (!target || target.status !== 'active') throw new HttpError(422, 'That category is not open for entries.');
    const others = (await entryRows(e.order_id)).filter((x) => x.id !== e.id && x.status === 'confirmed');
    if (others.some((x) => x.category_id === target.id)) throw new HttpError(409, `This rider is already entered in ${target.name}.`);

    const rider = row.rider_json;
    const waiver = row.waiver_json;
    const elig = evaluateCategory(target, profileOf(rider));
    if (elig.status === 'ineligible') throw new HttpError(422, `Not eligible for ${target.name}: ${elig.reasons.join('; ')}.`);
    if (needsGuardian(config, [target.id], rider.racingAge) && waiver.signerRole !== 'guardian') throw new HttpError(422, `${target.name} needs a waiver signed by a parent or guardian. Register the rider again with a guardian instead.`);
    const block = findConflicts(config, [...others.map((x) => x.category_id), target.id]).find((c) => c.level === 'block');
    if (block) throw new HttpError(409, block.message);
    if ((await waitlistBlockers(config, e.event_id)).has(target.id)) throw new HttpError(409, `${target.name} has riders on its waitlist. Offer the place through the waitlist instead.`);
    const room = canAdmit(config, (await repo.entries(e.event_id)).filter((x) => x.id !== e.id), target.id, await repo.riderRef(e.order_id));
    if (!room.ok) throw new HttpError(409, room.reason === 'full' ? fullMessage(target.name, room.blockedBy) : `${target.name} cannot take this entry.`);

    const paid = paidLine(row.quote_json, e)?.totalCents ?? 0;
    const newPrice = quote(config, [target.id], todayIn(config.event.timeZone, clock()), null, profileOf(rider)).lines[0].priceCents;
    const fromName = config.categories.find((c) => c.id === e.category_id)?.name ?? 'the previous category';
    return { e, config, target, paid, newPrice, fromName };
  }

  return {
    async publicEvent(eventId: string) {
      return db.transaction(async () => {
        // Read-only: a shared lock keeps the snapshot consistent with writers without queueing public reads behind each other.
        await db.lockShared(eventLock(eventId));
        const { config, version, organizationName } = await repo.getPublished(eventId);
        const entries = await repo.entries(eventId);
        const blockers = await waitlistBlockers(config, eventId);
        const remaining: Record<string, number | null> = {};
        // A category with riders waiting is not on public sale, so it reads as full.
        for (const c of config.categories) remaining[c.id] = blockers.has(c.id) ? 0 : remainingForCategory(config, entries, c.id);
        const waitlist: Record<string, { waiting: number }> = {};
        for (const c of config.categories) if (c.waitlistEnabled) waitlist[c.id] = { waiting: blockers.get(c.id)?.length ?? 0 };
        return {
          eventId,
          cancellation: await publicCancellationStatus(db, eventId, config),
          waitlist,
          publishedVersion: version,
          organizationName,
          config,
          remaining,
          today: todayIn(config.event.timeZone, clock()),
          nowLocal: localNow(config.event.timeZone, clock()),
          enforceWindows: enforcesWindows(config),
          holdMinutes,
        };
      });
    },

    /**
     * Validate the order and hold every place in one transaction under the event lock.
     * Either all entries are held or none are. A repeated request with the
     * same client request ID returns the first order instead of a duplicate.
     */
    async createOrder(
      eventId: string,
      input: { clientRequestId: string; categoryIds: string[]; selfRegistrationConfirmed?: boolean; creditId?: string; bundleIntent?: string | null; rider?: unknown; waiver?: unknown; extras?: unknown; offerToken?: string | null; couponCode?: string | null },
      /** The signed-in rider's account; null only for orders the demo seeders place. */
      accountId: string | null,
    ) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const existing = await db.get<{ id: string; account_id: string | null; junior_profile_id: string | null; self_registration_account_id: string | null }>(`SELECT id, account_id, junior_profile_id, self_registration_account_id FROM orders WHERE event_id = $1 AND client_request_id = $2`, [
          eventId,
          input.clientRequestId,
        ]);
        // A retried request returns its first order, but never another account's order.
        if (existing && existing.account_id !== accountId) throw new HttpError(409, 'This checkout request was already used. Start checkout again.');
        if (existing) {
          if (existing.junior_profile_id) {
            await juniors.lockProfiles();
            if (!(await db.get(`SELECT 1 FROM orders o LEFT JOIN junior_profiles j ON j.id = o.junior_profile_id WHERE o.id = $1 AND ${orderManagerSql('$2')}`, [existing.id, accountId]))) throw new HttpError(404, 'Order not found.');
          }
          return checkoutView(existing.id, existing.self_registration_account_id);
        }

        const { config, version } = await repo.getPublished(eventId);
        await requireCancellationOpen(db, eventId, config, input.categoryIds);
        if (isResearchExample(config)) throw new HttpError(409, RESEARCH_REGISTRATION_MESSAGE);
        const rider = newRiderDetailsSchema.parse(input.rider);
        const waiver = waiverAcceptanceSchema.parse(input.waiver);
        if (waiver.version !== config.registration.waiverVersion) throw new HttpError(409, 'The waiver changed while you were registering. Read the current version and accept it again.');
        // Events published before publishing enforced one text per version: such a signature cannot name its text.
        if (await repo.waiverVersionHasOtherText(eventId, config)) {
          throw new HttpError(409, 'Registration is paused: this waiver version was published with more than one text. Ask the event organizer to publish a waiver version that has only one text.');
        }

        // Registration windows are checked when places are held; a hold taken while open may be paid within its time.
        const check = checkSelection(config, input.categoryIds, profileOf(rider), { nowLocal: localNow(config.event.timeZone, clock()) });
        if (!check.ok) throw new HttpError(422, check.problems[0], check.problems);
        if (input.bundleIntent) {
          const bundle = config.registration.bundles.find((candidate) => candidate.id === input.bundleIntent);
          if (!bundle) throw new HttpError(409, 'Your selected package is no longer available. Review your race selection. Nothing was held.');
          if (missingBundleRaces(config, input.categoryIds, bundle).length > 0) {
            throw new HttpError(422, `The ${bundle.name} needs an entry in every included race. Review your race selection. Nothing was held.`);
          }
        }
        if (check.needsGuardian && !rider.guardian) throw new HttpError(422, 'Riders with a racing age of 18 or under need a parent or guardian. Enter their name.');
        const signatureProblem = checkSignature(rider, waiver, check.needsGuardian);
        if (signatureProblem) throw new HttpError(422, signatureProblem);
        if (input.selfRegistrationConfirmed && (!accountId || rider.racingAge === null || check.needsGuardian || rider.guardian)) {
          throw new HttpError(422, 'Self-registration can only be confirmed for a signed-in adult registering without a guardian. Nothing was held.');
        }
        const selfRegistrationAccountId = input.selfRegistrationConfirmed ? accountId : null;
        if (await hasLiveRiderEntry(db, {
          eventId, categoryIds: input.categoryIds, at: nowIso(), accountId: selfRegistrationAccountId, placedByAccountId: accountId, rider,
        })) throw new HttpError(409, DUPLICATE_RIDER_ENTRY);
        // Per-category questions and waiver addenda (product.md 1a).
        const submitted = orderExtrasSchema.parse(input.extras ?? {});
        const extraProblems = checkExtras(config, input.categoryIds, submitted);
        if (extraProblems.length > 0) throw new HttpError(422, extraProblems[0].message, extraProblems);
        const extras = pruneExtras(config, input.categoryIds, submitted);

        // A waitlist offer lets its rider take the reserved place in that one category.
        let offer: { id: string; category_id: string } | null = null;
        if (input.offerToken) {
          const row = await db.get<{ id: string; category_id: string; status: StoredWaitlistStatus; offer_expires_at: string | null }>(
            `SELECT id, category_id, status, offer_expires_at FROM waitlist_entries WHERE offer_token = $1 AND event_id = $2 AND account_id = $3`,
            [input.offerToken, eventId, accountId],
          );
          const status = row ? effectiveWaitlistStatus(row.status, row.offer_expires_at, nowIso()) : null;
          if (!row || status === 'removed') throw new HttpError(404, 'This waitlist offer was not found or was withdrawn.');
          if (status === 'expired') throw new HttpError(409, 'This waitlist offer has expired. Ask the organizer whether a place is still open.');
          if (status === 'accepted') throw new HttpError(409, 'This waitlist offer has already been used.');
          if (!input.categoryIds.includes(row.category_id)) throw new HttpError(422, 'Include the category you were offered a place in.');
          offer = row;
        }
        // Waitlist first: while riders are waiting, freed places are not sold to the public.
        const blockers = await waitlistBlockers(config, eventId);
        for (const categoryId of input.categoryIds) {
          if (offer && categoryId === offer.category_id) continue;
          if (blockers.has(categoryId)) {
            const name = config.categories.find((c) => c.id === categoryId)?.name ?? 'A category';
            throw new HttpError(409, `${name} is full and has a waitlist. Places go to riders on the waitlist first. Nothing was held.`, { categoryId });
          }
        }

        const id = newId('ord');
        const riderRef = `rider-${id}`;
        const admitted = await admitAll(config, eventId, input.categoryIds, riderRef, offer ? [offer.id] : []);
        if (!admitted.ok) throw new HttpError(409, `${admitted.message} Nothing was held. Choose another race and try again.`, { categoryId: admitted.categoryId });

        // A coupon is checked and counted under the same lock that takes the places, so the cap holds.
        const coupon = input.couponCode
          ? await coupons.redeemable(eventId, input.couponCode, config.event.timeZone, rider).catch((err: unknown) => {
              if (err instanceof HttpError) throw new HttpError(err.status, `${err.message} Go back to Choose races and remove the code to continue. Nothing was held.`);
              throw err;
            })
          : null;
        const q = quote(config, input.categoryIds, todayIn(config.event.timeZone, clock()), coupon ? termsOf(coupon) : null, profileOf(rider), input.bundleIntent);
        if (input.bundleIntent && q.bundle?.id !== input.bundleIntent) {
          throw new HttpError(422, 'The selected package does not apply to these entries at their current prices. Review your race selection or clear the package choice. Nothing was held.');
        }
        if (q.coupon?.unappliedReason) throw new HttpError(422, `${q.coupon.unappliedReason} Go back to Choose races and remove the code to continue. Nothing was held.`);
        if (accountId && rider.guardian) await juniors.requireRegistrationAllowed(accountId, rider);
        let adultHistoryClaimId: string | null = null;
        if (selfRegistrationAccountId) {
          await juniors.lockProfiles();
          const claims = await db.all<{ id: string }>(
            `SELECT c.id FROM junior_profile_claims c JOIN junior_profiles j ON j.id = c.junior_profile_id
             WHERE c.rider_account_id = $1 AND j.merged_into_id IS NULL LIMIT 2`,
            [selfRegistrationAccountId],
          );
          // More than one claim requires support resolution. Checkout can proceed with adult evidence alone.
          if (claims.length === 1) adultHistoryClaimId = claims[0].id;
        }
        const t = nowIso();
        const expires = new Date(clock().getTime() + holdMinutes * 60_000).toISOString();
        await db.run(
          `INSERT INTO orders (id, event_id, published_version, client_request_id, status, rider_json, waiver_json, quote_json, total_cents, hold_expires_at, created_at, updated_at, extras_json, coupon_id, account_id, waiver_evidence_json, stripe_checkout_tracked, self_registration_account_id, adult_history_claim_id)
           VALUES ($1, $2, $3, $4, 'held', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, true, $16, $17)`,
          [id, eventId, version, input.clientRequestId, JSON.stringify(rider), JSON.stringify(waiver), JSON.stringify(q), q.totalCents, expires, t, t, JSON.stringify(extras), coupon?.id ?? null, accountId, JSON.stringify({ signerAccountId: accountId, riderRacingAge: rider.racingAge, acceptedAt: t } satisfies WaiverEvidence), selfRegistrationAccountId, adultHistoryClaimId],
        );
        // A guardian's junior order links to the explicitly managed profile; placing account and waiver remain provenance.
        if (accountId && rider.guardian) await juniors.adopt(accountId);
        // Demo riders on demo events carry a simulated license result from the fixtures; everyone else needs review.
        const fixture = config.event.isDemo ? demoRider(rider.demoRiderId) : undefined;
        const simulatedValid = !!fixture && fixture.licenseCheck === 'simulated_valid' && fixture.licenseNumber === rider.licenseNumber;
        for (const categoryId of input.categoryIds) {
          await db.run(
            `INSERT INTO order_entries (id, order_id, event_id, category_id, rider_ref, status, license_reviewed, license_review_note, license_reviewed_at) VALUES ($1, $2, $3, $4, $5, 'held', $6, $7, $8)`,
            [newId('oe'), id, eventId, categoryId, riderRef, simulatedValid, simulatedValid ? 'Simulated license check: valid (demo fixture)' : null, simulatedValid ? t : null],
          );
        }
        if (input.creditId) await reserveDemoCredit(db, eventId, id, input.creditId, clock);
        if (offer) await db.run(`UPDATE waitlist_entries SET order_id = $1, updated_at = $2 WHERE id = $3`, [id, t, offer.id]);
        return checkoutView(id, selfRegistrationAccountId);
      });
    },

    /** Finalizes a hold inside the caller's deferral transaction without initiating a payment. */
    async confirmDeferredHold(orderId: string, acceptedAt: string) {
      const row = await orderRow(orderId);
      if (!row || row.status !== 'held') throw new HttpError(409, 'The destination hold is no longer available.');
      const t = nowIso();
      const deferredQuote: Quote = {
        ...row.quote_json,
        lines: row.quote_json.lines.map((line) => ({ ...line, priceCents: 0, discountCents: 0, totalCents: 0 })),
        subtotalCents: 0, discountCents: 0, entriesTotalCents: 0, totalCents: 0,
      };
      await db.run(`
        UPDATE orders SET status = 'confirmed', quote_json = $2, total_cents = 0, check_in_code = $3,
          confirmed_at = $4, updated_at = $4,
          waiver_evidence_json = jsonb_set(waiver_evidence_json, '{acceptedAt}', to_jsonb($5::text))
        WHERE id = $1
      `, [orderId, JSON.stringify(deferredQuote), checkInCode(), t, acceptedAt]);
      await db.run(`UPDATE order_entries SET status = 'confirmed', license_reviewed = false,
        license_review_note = NULL, license_reviewed_at = NULL WHERE order_id = $1`, [orderId]);
      await recordRegistrationConfirmation(db, orderId, t, confirmationSender);
    },

    getOrder: view,

    /** Several orders in one batch of queries, keyed by order ID. An unknown ID is left out. */
    async getOrders(ids: readonly string[]) {
      const unique = [...new Set(ids)];
      const views = unique.length ? await viewsOf(await db.all<OrderRow>(`SELECT * FROM orders WHERE id = ANY($1)`, [unique])) : [];
      return new Map(views.map((v) => [v.id, v]));
    },

    /**
     * Process a payment notification (simulated, or a verified Stripe event) exactly once per attempt ID.
     * A success after the hold expired confirms only if every place is still
     * free; otherwise the order goes to the organizer's exception queue.
     */
    async requireCheckoutOpen(orderId: string) {
      return db.transaction(async () => {
        await lockEventOf('SELECT event_id FROM orders WHERE id=$1', orderId);
        const row = await orderRow(orderId);
        if (!row) throw new HttpError(404, 'Order not found.');
        if (await hasOrderCredit(db, orderId)) throw new HttpError(409, 'This order uses local credit and cannot open provider checkout.');
        await requireCancellationOpen(db, row.event_id, (await repo.getPublished(row.event_id)).config, (await entryRows(orderId)).map((e) => e.category_id));
      });
    },
    async pay(orderId: string, attemptId: string, outcome: PaymentOutcome, source: PaymentSource = { provider: 'simulated', ref: null, amountCents: null }) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM orders WHERE id = $1`, orderId);
        const seen = await db.get<{ order_id: string }>(`SELECT order_id FROM payment_attempts WHERE id = $1`, [attemptId]);
        if (seen) {
          if (seen.order_id !== orderId) throw new HttpError(409, 'This payment attempt belongs to another order.');
          return view(orderId);
        }
        const row = await orderRow(orderId);
        if (!row) throw new HttpError(404, 'Order not found.');
        // Both sides of an approved deferral settle through the original payment; neither takes a new one.
        if (await orderHasApprovedDeferral(db, orderId)) {
          throw new HttpError(409, 'This purchase is linked to an approved deferral and takes no new payment.');
        }
        const status = effectiveStatus(row);
        // A stale simulated payment click can display the staff release without recording an attempt.
        if (status === 'cancelled' && row.staff_released_at && source.provider === 'simulated') return view(orderId);
        const t = nowIso();
        const usesCredit = await hasOrderCredit(db, orderId);
        if (usesCredit && (source.provider !== 'simulated' || outcome === 'mismatch')) {
          throw new HttpError(409, 'Provider payment is unavailable for an order using local credit.');
        }
        if (usesCredit && status === 'confirmed') return view(orderId);
        if (usesCredit && status !== 'held') throw new HttpError(409, 'This credit order is no longer held. Start checkout again.');
        let redeemedCredit = 0;
        let next: OrderStatus = status;

        const categoryIds = (await entryRows(orderId)).map((entry) => entry.category_id);
        const closed = await cancellationClosed(db, row.event_id, (await repo.getPublished(row.event_id)).config, categoryIds);
        if (usesCredit && closed && outcome === 'success') throw new HttpError(409, 'A selected race was cancelled. Cancel this order to release your credit.');
        if (outcome !== 'failure' && status !== 'confirmed' && closed) {
          next = 'needs_attention'; // A late payment never reopens an organizer-cancelled scope.
        } else if (status === 'confirmed' || status === 'needs_attention') {
          next = status; // duplicate or late notification: nothing changes
        } else if (outcome === 'mismatch') {
          // Money arrived but not the amount this order was priced at: a person decides, never a silent confirmation.
          next = 'needs_attention';
        } else if (outcome === 'failure') {
          next = status === 'held' ? 'payment_failed' : status;
        } else if (status === 'held' || status === 'payment_failed') {
          next = 'confirmed';
        } else if (status === 'cancelled') {
          // The rider walked away; money arriving now goes to a person, never a silent re-entry.
          next = 'needs_attention';
        } else {
          // expired: try to take the places again, all or nothing.
          const config = await repo.getVersion(row.event_id, row.published_version);
          const riderRef = await repo.riderRef(orderId);
          // The hold ended, so the order needs places again: windows must still be open and every place free.
          const nowLocal = localNow(config.event.timeZone, clock());
          const windowsOpen =
            !enforcesWindows(config) || categoryIds.every((id) => { const c = config.categories.find((x) => x.id === id); return !c || windowState(c, nowLocal) === 'open'; });
          // A live offer behind this order reserves its own place; don't count it against the rider.
          const ownOffer = (await db.all<{ id: string }>(`SELECT id FROM waitlist_entries WHERE order_id = $1`, [orderId])).map((r) => r.id);
          // The coupon's reservation ended with the hold; it confirms only if the cap and the rider's limit still have room.
          // The price accepted at the hold is kept, so a code turned off or past its window is still honored.
          const couponRow = row.coupon_id
            ? await db.get<{ max_redemptions: number | null; max_per_rider: number | null }>(`SELECT max_redemptions, max_per_rider FROM coupons WHERE id = $1`, [row.coupon_id])
            : undefined;
          const couponRoom =
            !couponRow ||
            ((couponRow.max_redemptions === null || (await coupons.usedCount(row.coupon_id!)) < couponRow.max_redemptions) &&
              (couponRow.max_per_rider === null || (await coupons.riderUsedCount(row.coupon_id!, row.rider_json, orderId)) < couponRow.max_per_rider));
          next = windowsOpen && couponRoom && (await admitAll(config, row.event_id, categoryIds, riderRef, ownOffer)).ok ? 'confirmed' : 'needs_attention';
        }

        if (next === 'confirmed' && status !== 'confirmed' && await hasLiveRiderEntry(db, {
          eventId: row.event_id, orderId, categoryIds, at: t, accountId: row.self_registration_account_id, placedByAccountId: row.account_id, rider: row.rider_json,
        })) {
          if (source.provider === 'simulated') throw new HttpError(409, DUPLICATE_RIDER_ENTRY);
          next = 'needs_attention';
        }

        if (next !== row.status) {
          if (next === 'confirmed') {
            await db.run(`UPDATE orders SET status = 'confirmed', check_in_code = $1, confirmed_at = $2, updated_at = $3 WHERE id = $4`, [checkInCode(), t, t, orderId]);
            await db.run(`UPDATE order_entries SET status = 'confirmed' WHERE order_id = $1`, [orderId]);
            if (usesCredit) redeemedCredit = await settleDemoCredit(db, row.event_id, orderId, 'redeem', clock);
            await recordRegistrationConfirmation(db, orderId, t, confirmationSender);
            await recordRegistrationReceipt(db, orderId, t, confirmationSender);
            await db.run(`UPDATE waitlist_entries SET status = 'accepted', updated_at = $1 WHERE order_id = $2 AND status = 'offered'`, [t, orderId]);
          } else if (usesCredit && next === 'payment_failed') {
            // A declined credit payment is final: cancel now so the places and the credit are both free for a new checkout.
            await releaseHeldPlaces(row.event_id, orderId);
            next = 'cancelled';
          } else {
            await db.run(`UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3`, [next, t, orderId]);
            if (next === 'needs_attention') await db.run(`UPDATE order_entries SET status = 'released' WHERE order_id = $1`, [orderId]);
          }
        }
        await db.run(
          `INSERT INTO payment_attempts (id, order_id, outcome, result_status, created_at, provider, provider_ref, amount_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [attemptId, orderId, outcome, next, t, source.provider, source.ref, redeemedCredit ? row.total_cents - redeemedCredit : source.amountCents],
        );
        return view(orderId);
      });
    },

    /** The rider leaves before paying: release the held places now. */
    async cancel(orderId: string) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM orders WHERE id = $1`, orderId);
        const row = await orderRow(orderId);
        if (!row) throw new HttpError(404, 'Order not found.');
        const status = effectiveStatus(row);
        if (status === 'held' || status === 'payment_failed' || status === 'expired') {
          await releaseHeldPlaces(row.event_id, orderId);
        }
        return view(orderId);
      });
    },

    /** Adult orders placed by this account, explicitly managed juniors, and read-only junior viewing. */
    async listForAccount(account: { id: string; email: string }) {
      // One snapshot for the access filter and every detail read: a rider transfer may commit between statements.
      return db.transaction(async () => {
        await db.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const rows = await db.all<OrderRow & { can_manage: boolean | null }>(
          `SELECT o.*,${orderManagerSql('$1')} AS can_manage FROM orders o LEFT JOIN junior_profiles j ON j.id = o.junior_profile_id WHERE ${orderManagerSql('$1')} OR ${juniorViewerSql('$2')} ORDER BY o.created_at DESC, o.seq DESC`,
          [account.id, account.email.toLowerCase()],
        );
        const views = await viewsOf(rows);
        return views.map((v, i) => {
          const row = rows[i];
          const placedByYou = row.account_id === account.id;
          const canManage = row.can_manage === true;
          const canViewParticipantHistory = placedByYou && canManage && row.self_registration_account_id === account.id && v.status === 'confirmed';
          return { ...v, placedByYou, canManage, ...(canViewParticipantHistory && { canViewParticipantHistory: true }) } satisfies RegistrationAccess;
        });
      });
    },

    /** The adult order selects a saved history group; current order authority still controls every result. */
    async participantHistory(orderId: string, accountId: string) {
      const orders = await db.all<{ orderId: string; eventId: string }>(
        `WITH anchor AS (
           SELECT adult_history_claim_id FROM orders
           WHERE id = $1 AND account_id = $2 AND self_registration_account_id = $2 AND status = 'confirmed'
         )
         SELECT o.id AS "orderId", o.event_id AS "eventId"
         FROM anchor
         LEFT JOIN junior_profile_claims c ON c.id = anchor.adult_history_claim_id AND c.rider_account_id = $2
         JOIN orders o ON (
           (o.account_id = $2 AND o.self_registration_account_id = $2
             AND o.adult_history_claim_id IS NOT DISTINCT FROM anchor.adult_history_claim_id)
           OR o.junior_profile_id = c.junior_profile_id
         )
         LEFT JOIN junior_profiles j ON j.id = o.junior_profile_id
         WHERE o.status = 'confirmed' AND ${orderManagerSql('$2')}
         ORDER BY o.created_at DESC, o.seq DESC`,
        [orderId, accountId],
      );
      if (orders.length === 0) throw new HttpError(404, 'Registration history not found.');
      return { orders };
    },

    /** Look up a committed reservation by its exact rider request reference, within one event. */
    async lookupReservation(eventId: string, clientRequestId: string): Promise<ReservationLookupResult> {
      const row = await reservationOrder(eventId, clientRequestId);
      const order = row ? await reservationStatus(eventId, row) : null;
      const active = order?.status === 'held' || order?.status === 'payment_failed';
      const releaseEnabled = active && row?.stripe_checkout_tracked === true && !await hasReservationPaymentEvidence(row);
      return { order, releaseEnabled };
    },

    async releaseReservation(eventId: string, clientRequestId: string, staff: { accountId: string; reason: string; authorize: () => Promise<unknown> }) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        await staff.authorize();
        const row = await reservationOrder(eventId, clientRequestId);
        if (!row) throw new HttpError(404, 'No saved order matches this reference. Ask the rider to retry the same reservation.');
        if (row.staff_released_at) return reservationStatus(eventId, row);
        const status = effectiveStatus(row);
        if (status !== 'held' && status !== 'payment_failed') {
          throw new HttpError(409, 'Only an active unpaid hold can be released. Check the order status before continuing.');
        }
        if (!row.stripe_checkout_tracked) throw new HttpError(409, 'This hold predates payment tracking. Ask the treasurer to review it.');
        if (await hasReservationPaymentEvidence(row)) throw new HttpError(409, 'This reservation has payment activity that needs review. Ask the treasurer to check it.');
        const releasedAt = await releaseHeldPlaces(eventId, row.id, staff);
        return reservationStatus(eventId, { ...row, status: 'cancelled', staff_released_at: releasedAt });
      });
    },

    /** Every order of the event, newest first. With `query`, only registrations it finds (see `matchesRegistration`). */
    async listOrders(eventId: string, query = '') {
      await repo.getEvent(eventId);
      const views = await viewsOf(await db.all<OrderRow>(`SELECT * FROM orders WHERE event_id = $1 ORDER BY created_at DESC, seq`, [eventId]));
      return query ? views.filter((o) => matchesRegistration(o, query)) : views;
    },

    /**
     * Organizer corrects rider details with a reason. Only contact and identity fields change
     * (see CORRECTABLE_FIELDS); the price, entries, and waiver signature never do. Each correction
     * is appended to rider_corrections with the account that made it. A new license number clears earlier license reviews,
     * because the review was of the old number.
     */
    async correctRider(orderId: string, patch: RiderCorrection, reason: string, by: string) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM orders WHERE id = $1`, orderId);
        const row = await orderRow(orderId);
        if (!row) throw new HttpError(404, 'Order not found.');
        const { rider, changes } = applyCorrection(row.rider_json, patch);
        if (changes.length === 0) throw new HttpError(422, 'Nothing changed. Edit a field before saving.');
        const parsed = riderDetailsSchema.safeParse(rider);
        if (!parsed.success) throw new HttpError(422, parsed.error.issues[0].message, parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
        const t = nowIso();
        // A shared junior's name change may merge profiles across events: take the family lock before touching any order row.
        const juniorRename = !!row.junior_profile_id && changes.some((c) => c.field === 'firstName' || c.field === 'lastName');
        // Read the profile link again under the lock: a concurrent correction may have merged it into another profile.
        const profileId = juniorRename ? (await juniors.lockProfiles(), (await orderRow(orderId))!.junior_profile_id) : null;
        let cleared: { categoryId: string; note: string | null; reviewedAt: string | null }[] = [];
        if (changes.some((c) => c.field === 'licenseNumber')) {
          cleared = (await entryRows(orderId)).filter((e) => e.license_reviewed).map((e) => ({ categoryId: e.category_id, note: e.license_review_note, reviewedAt: e.license_reviewed_at }));
          if (cleared.length > 0) await db.run(`UPDATE order_entries SET license_reviewed = false, license_review_note = NULL, license_reviewed_at = NULL WHERE order_id = $1`, [orderId]);
        }
        await db.run(`UPDATE orders SET rider_json = $1, updated_at = $2 WHERE id = $3`, [JSON.stringify(parsed.data), t, orderId]);
        // A corrected junior name follows to the guardian's profile, so the next registration finds it.
        if (profileId) await juniors.renamed(profileId, parsed.data, by);
        await db.run(
          `INSERT INTO rider_corrections (id, event_id, order_id, changes_json, cleared_reviews_json, reason, corrected_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [newId('cor'), row.event_id, orderId, JSON.stringify(changes), cleared.length > 0 ? JSON.stringify(cleared) : null, reason, by, t],
        );
        return view(orderId);
      });
    },

    /**
     * Organizer moves a paid entry to another category. Eligibility, capacity, the waitlist,
     * schedule conflicts, and the guardian waiver are rechecked. The price paid is kept; any
     * difference is recorded for the organizer to settle (money back goes through a refund, see
     * src/server/refunds.ts; the app does not collect a difference owed).
     */
    transferCheck,

    /** `expectedNewPriceCents`: a rider-agreed price; the move is refused if the price it would record differs. */
    async transferEntry(entryId: string, toCategoryId: string, reason: string, opts: { expectedNewPriceCents?: number } = {}) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM order_entries WHERE id = $1`, entryId);
        const { e, target, paid, newPrice, fromName } = await transferCheck(entryId, toCategoryId);
        if (opts.expectedNewPriceCents !== undefined && newPrice !== opts.expectedNewPriceCents) {
          throw new HttpError(409, 'The price of the requested category changed after the rider asked. Decline this request and check with the rider.');
        }
        const t = nowIso();
        const changeId = newId('chg');
        await db.run(`UPDATE order_entries SET original_category_id = COALESCE(original_category_id, category_id), category_id = $1 WHERE id = $2`, [target.id, e.id]);
        await db.run(
          `INSERT INTO entry_changes (id, event_id, order_id, entry_id, kind, from_category_id, to_category_id, amount_paid_cents, new_price_cents, difference_cents, reason, created_at) VALUES ($1, $2, $3, $4, 'transfer', $5, $6, $7, $8, $9, $10, $11)`,
          [changeId, e.event_id, e.order_id, e.id, e.category_id, target.id, paid, newPrice, newPrice - paid, reason, t],
        );
        await recordEntryChangeNotice(db, changeId, t, `moved from ${fromName} to ${target.name}`, confirmationSender);
        return view(e.order_id);
      });
    },

    /** Organizer withdraws a paid entry. The place is freed and the amount paid is recorded. A withdrawal never refunds; a refund is a separate step (src/server/refunds.ts). */
    async withdrawEntry(entryId: string, reason: string) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM order_entries WHERE id = $1`, entryId);
        const e = await db.get<EntryRow & { event_id: string }>(`SELECT * FROM order_entries WHERE id = $1`, [entryId]);
        if (!e) throw new HttpError(404, 'Entry not found.');
        const row = (await orderRow(e.order_id))!;
        if (effectiveStatus(row) !== 'confirmed' || e.status !== 'confirmed') throw new HttpError(409, 'Only a paid, active entry can be withdrawn.');
        const paid = paidLine(row.quote_json, e)?.totalCents ?? 0;
        const t = nowIso();
        const fromName = (await repo.getPublished(e.event_id)).config.categories.find((c) => c.id === e.category_id)?.name ?? 'the previous category';
        const changeId = newId('chg');
        await db.run(`UPDATE order_entries SET status = 'withdrawn', withdrawn_at = $1 WHERE id = $2`, [t, e.id]);
        await db.run(
          `INSERT INTO entry_changes (id, event_id, order_id, entry_id, kind, from_category_id, to_category_id, amount_paid_cents, new_price_cents, difference_cents, reason, created_at) VALUES ($1, $2, $3, $4, 'withdraw', $5, NULL, $6, NULL, NULL, $7, $8)`,
          [changeId, e.event_id, e.order_id, e.id, e.category_id, paid, reason, t],
        );
        await recordEntryChangeNotice(db, changeId, t, `withdrawn from ${fromName}`, confirmationSender);
        return view(e.order_id);
      });
    },

    /** Organizer marks a license as reviewed and records the time. A supplied note replaces the previous note. */
    /** `expectedRider`: the rider an organizer's page showed (the route requires it). Demo seeders review their own fresh orders and omit it. */
    async reviewLicense(entryId: string, note: string | null, expectedRider?: { firstName: string; lastName: string; licenseNumber: string; racingAge: number | null }) {
      return db.transaction(async () => {
        await lockEventOf(`SELECT event_id FROM order_entries WHERE id = $1`, entryId);
        const row = await db.get<{ order_id: string; status: EntryRow['status'] }>(`SELECT order_id, status FROM order_entries WHERE id = $1`, [entryId]);
        if (!row) throw new HttpError(404, 'Entry not found.');
        if (row.status === 'withdrawn') throw new HttpError(409, 'This entry was withdrawn, so its license cannot be reviewed.');
        if (row.status === 'cancelled') throw new HttpError(409, 'This entry was cancelled, so its license cannot be reviewed.');
        if (expectedRider) {
          // Under the event lock: the review is of the rider the page showed, not whoever holds the entry now.
          const current = (await db.get<{ rider_json: { firstName: string; lastName: string; licenseNumber?: string; racingAge: number | null } }>('SELECT rider_json FROM orders WHERE id = $1', [row.order_id]))!.rider_json;
          if (current.firstName !== expectedRider.firstName || current.lastName !== expectedRider.lastName
            || (current.licenseNumber ?? '') !== expectedRider.licenseNumber || current.racingAge !== expectedRider.racingAge) {
            throw new HttpError(409, "This rider's details changed since you opened this page. Reload and review the license again.");
          }
        }
        await db.run(`UPDATE order_entries SET license_reviewed = true, license_review_note = COALESCE($1, license_review_note), license_reviewed_at = $2 WHERE id = $3`, [note, nowIso(), entryId]);
        return view(row.order_id);
      });
    },
  };
}

export type Orders = ReturnType<typeof createOrders>;
export type OrderView = Awaited<ReturnType<Orders['getOrder']>>;
