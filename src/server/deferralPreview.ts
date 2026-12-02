import { checkSelection, fullCategoryGuidance, profileOf, type RiderDetails } from '../shared/checkout';
import { quote, type Quote } from '../shared/pricing';
import type { Db } from './db';
import { paidLine, type Orders } from './orders';
import { HttpError, type Repo } from './repo';

type SourceEntry = {
  event_id: string;
  organization_id: string;
  published_version: number;
  category_id: string;
  original_category_id: string | null;
  quote_json: Quote;
  rider_json: RiderDetails;
};

export async function previewDemoDeferral(db: Db, repo: Repo, orders: Orders, accountId: string, entryId: string, target: {
  eventId: string;
  categoryId: string;
  racingAge: number;
}) {
  const source = await db.get<SourceEntry>(`
    SELECT e.event_id, ev.organization_id, o.published_version, e.category_id, e.original_category_id, o.quote_json, o.rider_json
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
  if (live.cancellation.categoryIds.includes(category.id)) problems.push('This destination category was cancelled.');
  if (live.remaining[category.id] === 0) problems.push(fullCategoryGuidance(Boolean(live.waitlist[category.id])));
  return {
    sourceEntryCents: accepted.totalCents,
    destination: { eventId: target.eventId, categoryId: category.id, categoryName: category.name, date: day.date },
    destinationQuoteCents: quote(live.config, [category.id], live.today, null, rider).totalCents,
    destinationAvailable: problems.length === 0,
    problems,
    requiresNewWaiver: true,
    requiresGuardian: check.needsGuardian,
    requiresLicenseReview: true,
  };
}
