import { hasOrderCredit } from './creditReservations';
import { checkSelection, checkSignature, fullCategoryGuidance, profileOf, type RiderDetails, type WaiverAcceptance } from '../shared/checkout';
import { checkExtras, EMPTY_EXTRAS } from '../shared/categoryExtras';
import { isResearchExample, RESEARCH_REGISTRATION_MESSAGE } from '../shared/researchExamples';
import { quote, type Quote } from '../shared/pricing';
import { newId } from '../shared/factory';
import type { Db } from './db';
import { paidLine, type Orders } from './orders';
import { eventLock, HttpError, type Repo } from './repo';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { simulatedPaymentEvidence } from './simulatedPaymentEvidence';

type SourceEntry = {
  event_id: string;
  order_id: string;
  total_cents: number;
  organization_id: string;
  published_version: number;
  category_id: string;
  original_category_id: string | null;
  quote_json: Quote;
  rider_json: RiderDetails;
};

type DeferralTarget = {
  eventId: string;
  categoryId: string;
  racingAge: number;
};

async function checkDestination(db: Db, repo: Repo, orders: Orders, accountId: string, entryId: string, target: DeferralTarget) {
  const source = await db.get<SourceEntry>(`
    SELECT e.event_id, o.id AS order_id, o.total_cents, ev.organization_id, o.published_version, e.category_id, e.original_category_id, o.quote_json, o.rider_json
    FROM order_entries e
    JOIN orders o ON o.id = e.order_id
    JOIN events ev ON ev.id = e.event_id
    WHERE e.id = $1 AND o.account_id = $2 AND o.self_registration_account_id = $2
      AND e.status = 'confirmed' AND o.status = 'confirmed'
  `, [entryId, accountId]);
  if (!source) throw new HttpError(404, 'No confirmed self-registration entry was found.');
  if (target.eventId === source.event_id) throw new HttpError(422, 'Choose a separate future event.');
  const accepted = paidLine(source.quote_json, source);
  const sourceConfig = await repo.getVersion(source.event_id, source.published_version);
  if (!sourceConfig.event.isDemo || !accepted) throw new HttpError(404, 'No fictional source entry was found.');

  const destination = await repo.getEvent(target.eventId);
  if (destination.organizationId !== source.organization_id) throw new HttpError(404, 'Destination not found.');
  const live = await orders.publicEvent(target.eventId);
  if (!live.config.event.isDemo) throw new HttpError(404, 'Destination not found.');
  const category = live.config.categories.find((candidate) => candidate.id === target.categoryId && candidate.status !== 'archived');
  const race = live.config.races.find((candidate) => candidate.id === category?.raceId);
  const day = live.config.days.find((candidate) => candidate.id === race?.dayId);
  if (!category || !day) throw new HttpError(404, 'Destination category not found.');
  const sourceDay = sourceConfig.days.find((candidate) => candidate.id === accepted.dayId);
  if (!sourceDay || day.date <= sourceDay.date || day.date <= live.today) throw new HttpError(422, 'The destination race must be in the future and after the original race day.');

  const rider = profileOf({ ...source.rider_json, racingAge: target.racingAge });
  const check = checkSelection(live.config, [category.id], rider, { nowLocal: live.nowLocal });
  const problems = [...check.problems];
  if (isResearchExample(live.config)) problems.push(RESEARCH_REGISTRATION_MESSAGE);
  if (checkExtras(live.config, [category.id], EMPTY_EXTRAS).length > 0) {
    problems.push('This destination requires additional answers or terms. Direct deferral cannot collect them yet.');
  }
  if (await repo.waiverVersionHasOtherText(target.eventId, live.config)) {
    problems.push('The destination waiver version was used for different waiver text.');
  }
  if (live.cancellation.categoryIds.includes(category.id)) problems.push('This destination category was cancelled.');
  // The live snapshot reports 0 remaining whenever waitlistBlockers() finds riders waiting, the same rule createOrder applies.
  if (live.remaining[category.id] === 0) problems.push(fullCategoryGuidance(Boolean(live.waitlist[category.id])));
  const destinationQuote = quote(live.config, [category.id], live.today, null, rider);
  const preview = {
    sourceEntryCents: accepted.totalCents,
    destination: { eventId: target.eventId, categoryId: category.id, categoryName: category.name, date: day.date },
    destinationQuoteCents: destinationQuote.totalCents,
    samePrice: destinationQuote.entriesTotalCents === accepted.totalCents && destinationQuote.fees.length === 0,
    requiresStaffApproval: true,
    destinationAvailable: problems.length === 0,
    problems,
    requiresNewWaiver: true,
    requiresGuardian: check.needsGuardian,
    requiresLicenseReview: true,
  };
  return { source, sourceConfig, live, preview };
}

export async function previewDemoDeferral(db: Db, repo: Repo, orders: Orders, accountId: string, entryId: string, target: DeferralTarget) {
  const { preview } = await checkDestination(db, repo, orders, accountId, entryId, target);
  return preview;
}

export async function requestDemoDeferral(db: Db, repo: Repo, orders: Orders, accountId: string, entryId: string,
  target: DeferralTarget & { expectedEntryCents: number; waiver: WaiverAcceptance }, requestedAt: string) {
  return db.transaction(async () => {
    const entry = await db.get<{ event_id: string }>(`
      SELECT e.event_id FROM order_entries e JOIN orders o ON o.id = e.order_id
      WHERE e.id = $1 AND o.account_id = $2 AND o.self_registration_account_id = $2
    `, [entryId, accountId]);
    if (!entry) throw new HttpError(404, 'No self-registration entry was found.');
    for (const eventId of [...new Set([entry.event_id, target.eventId])].sort()) await db.lock(eventLock(eventId));
    const { source, sourceConfig, live, preview } = await checkDestination(db, repo, orders, accountId, entryId, target);
    if (!sourceConfig.registration.directDeferralsEnabled) throw new HttpError(422, 'The original registration did not allow direct deferrals.');
    if (source.rider_json.racingAge <= 18 || preview.requiresGuardian) throw new HttpError(422, 'This workflow is available for adult self-registrations.');
    if (!preview.destinationAvailable) throw new HttpError(409, preview.problems.join(' '));
    if (!preview.samePrice || target.expectedEntryCents !== preview.sourceEntryCents) {
      throw new HttpError(409, 'Choose a destination with the same entry price and no additional fees.');
    }
    if (target.waiver.version !== live.config.registration.waiverVersion || !live.config.registration.waiverText.trim()) {
      throw new HttpError(409, 'Read and accept the current destination waiver.');
    }
    const signatureProblem = checkSignature(source.rider_json, target.waiver, false);
    if (signatureProblem) throw new HttpError(422, signatureProblem);
    const id = newId('deferral');
    const inserted = await db.run(`
      INSERT INTO direct_deferral_requests
      (id, source_entry_id, source_event_id, destination_event_id, destination_category_id, destination_version, requested_by, racing_age, entry_cents, waiver_json, requested_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (source_entry_id) DO NOTHING
    `, [id, entryId, source.event_id, target.eventId, target.categoryId, live.publishedVersion, accountId, target.racingAge,
      target.expectedEntryCents, JSON.stringify(target.waiver), requestedAt]);
    if (!inserted) throw new HttpError(409, 'A request already exists for this entry.');
    return { id, status: 'requested' as const };
  });
}

export async function riderDemoDeferral(db: Db, accountId: string, entryId: string) {
  const request = await db.get<{
    id: string; requested_at: string; declined_at: string | null; approved_at: string | null;
    destination_event_id: string; destination_category_id: string; destination_order_id: string | null;
  }>(`
    SELECT d.id, d.requested_at, d.declined_at, d.approved_at, d.destination_event_id, d.destination_category_id,
      destination.order_id AS destination_order_id
    FROM direct_deferral_requests d
    JOIN order_entries source ON source.id = d.source_entry_id
    JOIN orders purchase ON purchase.id = source.order_id
    LEFT JOIN order_entries destination ON destination.id = d.destination_entry_id
    WHERE d.source_entry_id = $1 AND d.requested_by = $2
      AND purchase.account_id = $2 AND purchase.self_registration_account_id = $2
  `, [entryId, accountId]);
  if (!request) throw new HttpError(404, 'Deferral request not found.');
  return {
    id: request.id,
    status: request.approved_at ? 'approved' : request.declined_at ? 'declined' : 'requested',
    requestedAt: request.requested_at,
    decisionAt: request.approved_at ?? request.declined_at,
    destinationEventId: request.destination_event_id,
    destinationCategoryId: request.destination_category_id,
    destinationOrderId: request.destination_order_id,
  };
}

type CheckedDestination = Awaited<ReturnType<typeof checkDestination>>;

/** What this first local approval cannot move. Staff preflight shows the same list approval enforces. */
async function approvalRestrictions(db: Db, sourceEntryId: string, source: CheckedDestination['source'], sourceConfig: CheckedDestination['sourceConfig'], entryCents: number) {
  const reasons: string[] = [];
  if (!sourceConfig.registration.directDeferralsEnabled || source.quote_json.lines.length !== 1 || source.quote_json.bundle
    || source.total_cents !== entryCents || source.original_category_id || !source.rider_json.email.toLowerCase().endsWith('.test')) {
    reasons.push('This purchase needs manual review before it can be moved.');
  }
  if (sourceConfig.registration.refundRules?.returnAs !== 'cash') reasons.push('This local approval needs an original cash refund policy.');
  if (await db.get('SELECT 1 FROM check_ins WHERE order_id = $1 LIMIT 1', [source.order_id])) reasons.push('The original entry has already been checked in.');
  if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND status = 'open'`, [sourceEntryId])) {
    reasons.push('The rider has an open withdrawal or transfer request for the original entry. Resolve it first.');
  }
  return reasons;
}

export async function reviewDemoDeferral(db: Db, repo: Repo, orders: Orders, eventId: string, requestId: string,
  authorizeDestination: (id: string) => Promise<unknown>) {
  const request = await db.get<{
    source_entry_id: string;
    requested_by: string;
    destination_event_id: string;
    destination_category_id: string;
    destination_version: number;
    racing_age: number;
    entry_cents: number;
  }>(`
    SELECT source_entry_id, requested_by, destination_event_id, destination_category_id,
      destination_version, racing_age, entry_cents
    FROM direct_deferral_requests WHERE source_event_id = $1 AND id = $2 AND declined_at IS NULL AND approved_at IS NULL
  `, [eventId, requestId]);
  if (!request) throw new HttpError(404, 'Deferral request not found.');
  await authorizeDestination(request.destination_event_id);
  const { live, preview, source, sourceConfig } = await checkDestination(db, repo, orders, request.requested_by, request.source_entry_id, {
    eventId: request.destination_event_id,
    categoryId: request.destination_category_id,
    racingAge: request.racing_age,
  });
  const problems = [...preview.problems];
  if (live.publishedVersion !== request.destination_version) problems.push('The destination was republished after the rider accepted it.');
  if (!preview.samePrice || preview.sourceEntryCents !== request.entry_cents) problems.push('The prices no longer match.');
  if (preview.requiresGuardian) problems.push('The destination needs a guardian waiver.');
  const evidence = await simulatedPaymentEvidence(db, source.order_id, source.total_cents);
  const sourcePaymentChecksPassed = evidence.recordedTotal && !evidence.providerEvidence && !evidence.hasRefundHistory && !await hasOrderCredit(db, source.order_id, true);

  return {
    destination: preview.destination,
    destinationChecksPassed: problems.length === 0,
    sourcePaymentChecksPassed,
    problems,
    approvalRestrictions: await approvalRestrictions(db, request.source_entry_id, source, sourceConfig, request.entry_cents),
    originalPurchaseRefundPolicy: {
      eventId: source.event_id,
      publishedVersion: source.published_version,
      rules: sourceConfig.registration.refundRules,
      notes: sourceConfig.registration.refundPolicy,
    },
  };
}

export async function declineDemoDeferral(db: Db, eventId: string, requestId: string, accountId: string, reason: string,
  time: string, authorize: () => Promise<unknown>) {
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    await authorize();
    const request = await db.get<{ declined_by: string | null; decline_reason: string | null; approved_at: string | null }>(`
      SELECT declined_by, decline_reason, approved_at FROM direct_deferral_requests WHERE source_event_id = $1 AND id = $2
    `, [eventId, requestId]);
    if (!request) throw new HttpError(404, 'Deferral request not found.');
    if (request.approved_at) throw new HttpError(409, 'This request was already approved.');
    if (request.declined_by) {
      if (request.declined_by !== accountId || request.decline_reason !== reason) {
        throw new HttpError(409, 'This request has already been declined.');
      }
    } else {
      await db.run(`
        UPDATE direct_deferral_requests SET declined_by = $3, declined_at = $4, decline_reason = $5
        WHERE source_event_id = $1 AND id = $2
      `, [eventId, requestId, accountId, time, reason]);
    }
    return { id: requestId, status: 'declined' as const };
  });
}

/** Local approval for a standalone simulated purchase. The source and destination commit together. */
export async function approveDemoDeferral(db: Db, repo: Repo, orders: Orders, eventId: string, requestId: string,
  accountId: string, time: string, authorize: (eventId: string) => Promise<unknown>) {
  return db.transaction(async () => {
    const target = await db.get<{ destination_event_id: string }>(
      'SELECT destination_event_id FROM direct_deferral_requests WHERE source_event_id = $1 AND id = $2',
      [eventId, requestId]);
    if (!target) throw new HttpError(404, 'Deferral request not found.');
    const eventIds = [eventId, target.destination_event_id].sort();
    for (const id of eventIds) await db.lock(eventLock(id));
    for (const id of eventIds) await authorize(id);
    const request = await db.get<{
      source_entry_id: string; requested_by: string; destination_category_id: string; destination_version: number;
      racing_age: number; entry_cents: number; waiver_json: WaiverAcceptance; requested_at: string;
      declined_at: string | null; destination_entry_id: string | null;
    }>('SELECT * FROM direct_deferral_requests WHERE source_event_id = $1 AND id = $2', [eventId, requestId]);
    if (!request) throw new HttpError(404, 'Deferral request not found.');
    if (request.declined_at) throw new HttpError(409, 'This request was already declined.');
    if (request.destination_entry_id) return { id: requestId, status: 'approved' as const, destinationEntryId: request.destination_entry_id };
    const { source, sourceConfig, live, preview } = await checkDestination(db, repo, orders, request.requested_by, request.source_entry_id, {
      eventId: target.destination_event_id, categoryId: request.destination_category_id, racingAge: request.racing_age,
    });
    if (!preview.destinationAvailable || preview.requiresGuardian || !preview.samePrice || preview.sourceEntryCents !== request.entry_cents
      || live.publishedVersion !== request.destination_version) throw new HttpError(409, 'The destination changed after the rider requested this move.');
    const restrictions = await approvalRestrictions(db, request.source_entry_id, source, sourceConfig, request.entry_cents);
    if (restrictions.length) throw new HttpError(409, restrictions[0]);
    await db.lock(`refunds:${source.order_id}`);
    const evidence = await simulatedPaymentEvidence(db, source.order_id, source.total_cents);
    if (!evidence.recordedTotal || evidence.providerEvidence || evidence.hasRefundHistory || await hasOrderCredit(db, source.order_id, true) || await orderHasApprovedDeferral(db, source.order_id)) {
      throw new HttpError(409, 'Reconcile the original payment before moving this entry.');
    }
    const destination = await orders.createOrder(target.destination_event_id, {
      clientRequestId: newId('deferral'),
      categoryIds: [request.destination_category_id],
      selfRegistrationConfirmed: true,
      rider: { ...source.rider_json, racingAge: request.racing_age },
      waiver: request.waiver_json,
    }, request.requested_by);
    if (destination.totalCents !== request.entry_cents) throw new HttpError(409, 'The destination price changed.');
    await orders.confirmDeferredHold(destination.id, request.requested_at);
    await orders.withdrawEntry(request.source_entry_id, 'Approved direct deferral to a later event');
    const destinationEntryId = destination.entries[0].id;
    await db.run(`
      UPDATE direct_deferral_requests SET destination_entry_id = $3, approved_by = $4, approved_at = $5
      WHERE id = $1 AND source_event_id = $2
    `, [requestId, eventId, destinationEntryId, accountId, time]);
    return { id: requestId, status: 'approved' as const, destinationEntryId };
  });
}
