import { checkSelection, checkSignature, fullCategoryGuidance, profileOf, type RiderDetails, type WaiverAcceptance } from '../shared/checkout';
import { checkExtras, EMPTY_EXTRAS } from '../shared/categoryExtras';
import { isResearchExample, RESEARCH_REGISTRATION_MESSAGE } from '../shared/researchExamples';
import { quote, type Quote } from '../shared/pricing';
import { newId } from '../shared/factory';
import type { Db } from './db';
import { paidLine, type Orders } from './orders';
import { eventLock, HttpError, type Repo } from './repo';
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
  target: DeferralTarget & { expectedEntryCents: number; waiver: WaiverAcceptance }) {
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
      (id, source_entry_id, source_event_id, destination_event_id, destination_category_id, destination_version, requested_by, racing_age, entry_cents, waiver_json)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (source_entry_id) DO NOTHING
    `, [id, entryId, source.event_id, target.eventId, target.categoryId, live.publishedVersion, accountId, target.racingAge,
      target.expectedEntryCents, JSON.stringify(target.waiver)]);
    if (!inserted) throw new HttpError(409, 'A request already exists for this entry.');
    return { id, status: 'requested' as const };
  });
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
  const sourcePaymentChecksPassed = evidence.recordedTotal && !evidence.providerEvidence && !evidence.hasRefundHistory;

  return {
    destination: preview.destination,
    destinationChecksPassed: problems.length === 0,
    sourcePaymentChecksPassed,
    problems,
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
