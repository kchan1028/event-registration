import { isResearchExample, RESEARCH_REGISTRATION_MESSAGE } from './researchExamples';
import { z } from 'zod';
import { evaluateCategory, type EligibilityResult, type RiderProfile } from './eligibility';
import { formatTime } from './format';
import { normalizeText } from './lookup';
import { COLLEGIATE_DIVISIONS, COMPETITION_CLASSES, LICENSE_CATEGORIES, LICENSE_TYPES, type Bundle, type Category, type EventConfig } from './schema';

/**
 * Rider checkout rules shared by the browser and the server:
 * which selections are allowed, which start times conflict, and what a rider
 * still needs before they are cleared to race.
 */

/** Shared validation messages for rider details and sample waiver acceptance. */
export const MESSAGES = {
  firstName: 'Enter your first name.',
  lastName: 'Enter your last name.',
  email: 'Enter an email address, like name@example.com.',
  emailFormat: 'This email address is missing an @ or a domain. Check it and try again.',
  emergencyName: "Enter an emergency contact's name.",
  emergencyPhone: "Enter an emergency contact's phone number.",
  phoneFormat: 'Enter a phone number with 10 digits.',
  guardianName: "Enter the parent or guardian's name.",
  entry: 'Choose at least one race to continue.',
  waiverRead: 'Read the waiver to the end before signing.',
  waiverSignature: 'Type your full name to sign the waiver.',
  waiverAgree: 'Check the box to confirm you agree to the waiver.',
  signatureMismatch: "The typed name must match the rider's name (or the guardian's, for a minor).",
  ineligible: "This category does not match the rider's age or license category.",
} as const;

/**
 * What a rider can do when a category has no places left.
 * `waitlistAvailable` is true only when this category's waitlist is turned on.
 * A held offer is a reserved place for that rider, handled separately.
 * Package availability is a different check. The published event has no contact
 * path, so this does not tell the rider to contact the organizer.
 */
export function fullCategoryGuidance(waitlistAvailable: boolean): string {
  if (waitlistAvailable) {
    return 'This category is full. Join the waitlist on this category. Joining is not an entry and is not a charge. It does not hold a place or reserve a package.';
  }
  return 'This category is full. There is no online waitlist for this category. Choose another category.';
}

/** A rider detail with a length limit. The message names the field because checkout also lists it above the form. */
const detail = (label: string, max: number) => z.string().trim().max(max, `${label}: use ${max} characters or fewer.`);

const digits = (s: string) => s.replace(/\D/g, '');
/** Something before an @, then a domain with a dot. Used wherever a rider types an email. */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const optionalPhone = (label: string) =>
  detail(label, 24)
    .default('')
    .refine((v) => v === '' || digits(v).length === 10, MESSAGES.phoneFormat);

/** The rider facts eligibility is checked against (see `RiderProfile`), as a rider enters them at checkout or on a waitlist. */
export const riderProfileFields = {
  racingAge: z.number().int().min(5).max(110),
  licenseCategory: z.enum(LICENSE_CATEGORIES).nullable(),
  licenseType: z.enum(LICENSE_TYPES).nullable(),
  competitionClass: z.enum(COMPETITION_CLASSES).nullable(),
  collegiateDivision: z.enum(COLLEGIATE_DIVISIONS).nullable(),
};

export const riderDetailsSchema = z
  .object({
    firstName: detail('First name', 60).min(1, MESSAGES.firstName),
    lastName: detail('Last name', 60).min(1, MESSAGES.lastName),
    email: detail('Email', 120).default(''),
    phone: optionalPhone('Phone'),
    team: detail('Team', 80).default(''),
    ...riderProfileFields,
    licenseNumber: detail('License number', 30).default(''),
    demoRiderId: z.string().max(40).nullable().default(null),
    emergencyContact: z.object({
      name: detail('Emergency contact name', 120).min(1, MESSAGES.emergencyName),
      phone: detail('Emergency contact phone', 24)
        .min(1, MESSAGES.emergencyPhone)
        .refine((v) => digits(v).length === 10, MESSAGES.phoneFormat),
    }),
    guardian: z
      .object({
        name: detail('Guardian name', 120).min(1, MESSAGES.guardianName),
        relationship: detail('Relationship', 40).default(''),
        email: detail('Guardian email', 120).default(''),
        phone: optionalPhone('Guardian phone'),
      })
      .nullable(),
  })
  .superRefine((d, ctx) => {
    // A minor's contact can go through the guardian; someone must have an email for the receipt.
    const target = d.guardian && !d.email ? ['guardian', 'email'] : ['email'];
    const value = d.guardian && !d.email ? d.guardian.email : d.email;
    if (!value) ctx.addIssue({ code: 'custom', path: target, message: MESSAGES.email });
    else if (!EMAIL_PATTERN.test(value)) ctx.addIssue({ code: 'custom', path: target, message: MESSAGES.emailFormat });
  });
export type RiderDetails = z.infer<typeof riderDetailsSchema>;

/**
 * Details for a new registration: a guardian's email must also be usable when the rider has their own.
 * Not part of `riderDetailsSchema`, because an organizer correcting an older order cannot edit the guardian's email.
 */
export const newRiderDetailsSchema = riderDetailsSchema.superRefine((d, ctx) => {
  if (d.email && d.guardian?.email && !EMAIL_PATTERN.test(d.guardian.email)) ctx.addIssue({ code: 'custom', path: ['guardian', 'email'], message: MESSAGES.emailFormat });
});

/** Typed-name signature plus confirmation (fixtures: typed_name_plus_checkbox). */
export const waiverAcceptanceSchema = z.object({
  version: z.string().max(60),
  read: z.literal(true, { error: MESSAGES.waiverRead }),
  agreed: z.literal(true, { error: MESSAGES.waiverAgree }),
  signatureName: detail('Signature', 120).min(1, MESSAGES.waiverSignature),
  signerRole: z.enum(['rider', 'guardian']),
});
export type WaiverAcceptance = z.infer<typeof waiverAcceptanceSchema>;

/**
 * Racing age is the rider's age on December 31 of the season, so a rider with racing age 18 can still be 17 on race day.
 * A parent or guardian signs for every rider with racing age 18 or under, in any category (project owner, November 15, 2026).
 * The federation's minor-signature policy is still open (product.md open question 9).
 */
export const GUARDIAN_MAX_RACING_AGE = 18;

export function mayBeMinor(racingAge: number | null): boolean {
  return racingAge !== null && racingAge <= GUARDIAN_MAX_RACING_AGE;
}

/** A guardian signs when the rider may be a minor or any chosen category asks for one. */
export function needsGuardian(config: EventConfig, categoryIds: readonly string[], racingAge: number | null): boolean {
  return mayBeMinor(racingAge) || categoryIds.some((id) => config.categories.find((c) => c.id === id)?.eligibility.guardianRequired);
}

/** The signer is the guardian when any entry needs one, otherwise the rider; the typed name must match. */
export function checkSignature(rider: Pick<RiderDetails, 'firstName' | 'lastName' | 'guardian'>, waiver: Pick<WaiverAcceptance, 'signatureName' | 'signerRole'>, needsGuardian: boolean): string | null {
  const role = needsGuardian ? 'guardian' : 'rider';
  if (waiver.signerRole !== role) return needsGuardian ? 'A parent or guardian must sign for this entry.' : MESSAGES.signatureMismatch;
  const expected = role === 'guardian' ? (rider.guardian?.name ?? '') : `${rider.firstName} ${rider.lastName}`;
  return normalizeText(waiver.signatureName) === normalizeText(expected) && expected.trim() ? null : MESSAGES.signatureMismatch;
}

export function profileOf(d: Pick<RiderDetails, 'racingAge' | 'licenseCategory' | 'licenseType' | 'competitionClass' | 'collegiateDivision'>): RiderProfile {
  return {
    racingAge: d.racingAge,
    licenseCategory: d.licenseCategory,
    licenseType: d.licenseType,
    competitionClass: d.competitionClass,
    collegiateDivision: d.collegiateDivision,
  };
}

export interface StartWindow {
  dayId: string;
  start: number; // minutes after midnight
  end: number | null; // null when the length is a distance or laps (finish time unknown)
}

export function startWindow(config: EventConfig, cat: Category): StartWindow | null {
  const sg = config.startGroups.find((g) => g.id === cat.startGroupId);
  const race = config.races.find((r) => r.id === cat.raceId);
  if (!sg?.startTime || !race) return null;
  const [h, m] = sg.startTime.split(':').map(Number);
  const start = h * 60 + m;
  // Criterium laps after the clock runs out take a few minutes; 3 minutes per lap is a planning estimate.
  const end = cat.length.kind === 'duration' ? start + cat.length.minutes + (cat.length.plusLaps ?? 0) * 3 : null;
  return { dayId: race.dayId, start, end };
}

export interface Conflict {
  a: string;
  b: string;
  level: 'block' | 'warn';
  message: string;
}

/** Overlapping starts block; tight recovery and unknown finish times warn (product.md, Rider-facing behavior). */
export function findConflicts(config: EventConfig, categoryIds: readonly string[]): Conflict[] {
  const cats = categoryIds.map((id) => config.categories.find((c) => c.id === id)).filter((c): c is Category => !!c);
  const out: Conflict[] = [];
  const recovery = config.registration.recoveryMinutes;
  for (let i = 0; i < cats.length; i++) {
    for (let j = i + 1; j < cats.length; j++) {
      let [a, b] = [cats[i], cats[j]];
      if (a.startGroupId && a.startGroupId === b.startGroupId) {
        out.push({ a: a.id, b: b.id, level: 'block', message: `${a.name} and ${b.name} start together. You can only ride one of them.` });
        continue;
      }
      let wa = startWindow(config, a);
      let wb = startWindow(config, b);
      if (!wa || !wb || wa.dayId !== wb.dayId) continue;
      if (wb.start < wa.start) [a, b, wa, wb] = [b, a, wb, wa];
      if (wa.end === null) {
        if (wb.start - wa.start < 180) out.push({ a: a.id, b: b.id, level: 'warn', message: `${a.name} has no fixed finish time. Check that you can finish it before ${b.name} starts.` });
        continue;
      }
      if (wb.start < wa.end) out.push({ a: a.id, b: b.id, level: 'block', message: `${b.name} starts before ${a.name} is expected to finish.` });
      else if (wb.start < wa.end + recovery) out.push({ a: a.id, b: b.id, level: 'warn', message: `Only ${wb.start - wa.end} minutes between ${a.name} and ${b.name}. The event suggests at least ${recovery}.` });
    }
  }
  return out;
}

/* Registration windows ---------------------------------------------------- */

/** Current wall-clock time in the event's time zone as "YYYY-MM-DDTHH:MM", the format windows are stored in. */
export function localNow(timeZone: string, now: Date = new Date()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export type WindowState = 'open' | 'not_yet' | 'closed';

/** Open from `from` (inclusive) until `until` (exclusive), all in local event time. A missing side does not limit. */
export function timeWindowState(from: string | null, until: string | null, nowLocal: string): WindowState {
  if (from && nowLocal < from) return 'not_yet';
  if (until && nowLocal >= until) return 'closed';
  return 'open';
}

/** A category's registration window: open from opensAt (inclusive) until closesAt (exclusive). */
export function windowState(cat: Pick<Category, 'registration'>, nowLocal: string): WindowState {
  return timeWindowState(cat.registration.opensAt, cat.registration.closesAt, nowLocal);
}

/** Real events always enforce windows; a demo event can let testers try registration at any time. */
export function enforcesWindows(config: Pick<EventConfig, 'event' | 'registration'>): boolean {
  return !(config.event.isDemo && config.registration.demoIgnoreWindows);
}

/** "Mar 1, 2027, 9:00 AM" from a stored local date-time. */
export function formatLocalDateTime(local: string): string {
  const [d, t] = local.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return `${date}, ${formatTime(t)}`;
}

export function windowMessage(cat: Pick<Category, 'registration' | 'name'>, state: WindowState, timeZoneLabel = ''): string | null {
  const tz = timeZoneLabel ? ` (${timeZoneLabel})` : '';
  if (state === 'not_yet' && cat.registration.opensAt) return `Registration for ${cat.name} opens ${formatLocalDateTime(cat.registration.opensAt)}${tz}.`;
  if (state === 'closed' && cat.registration.closesAt) return `Registration for ${cat.name} closed ${formatLocalDateTime(cat.registration.closesAt)}${tz}.`;
  return null;
}

export interface SelectionCheck {
  ok: boolean;
  problems: string[];
  eligibility: Record<string, EligibilityResult>;
  conflicts: Conflict[];
  needsGuardian: boolean;
}

export function missingBundleRaces(config: EventConfig, categoryIds: readonly string[], bundle: Bundle): string[] {
  const selectedIds = new Set(categoryIds);
  const selectedRaces = new Set(config.categories.filter((category) => selectedIds.has(category.id)).map((category) => category.raceId));
  return bundle.raceIds.filter((raceId) => !selectedRaces.has(raceId));
}

/** Server-side gate for an order; the browser uses the same rules to explain them early. */
export function checkSelection(config: EventConfig, categoryIds: readonly string[], profile: RiderProfile, opts: { nowLocal?: string } = {}): SelectionCheck {
  if (isResearchExample(config)) return { ok: false, problems: [RESEARCH_REGISTRATION_MESSAGE], eligibility: {}, conflicts: [], needsGuardian: false };
  const problems: string[] = [];
  const eligibility: Record<string, EligibilityResult> = {};
  if (categoryIds.length === 0) problems.push('Choose at least one race.');
  if (new Set(categoryIds).size !== categoryIds.length) problems.push('A category was chosen twice.');
  for (const id of categoryIds) {
    const cat = config.categories.find((c) => c.id === id);
    if (!cat || cat.status === 'archived') {
      problems.push('A chosen category is no longer offered.');
      continue;
    }
    if (cat.status === 'closed') problems.push(`${cat.name} is closed to new entries.`);
    if (opts.nowLocal && enforcesWindows(config)) {
      const msg = windowMessage(cat, windowState(cat, opts.nowLocal), config.event.timeZone);
      if (msg) problems.push(msg);
    }
    const result = evaluateCategory(cat, profile);
    eligibility[id] = result;
    if (result.status === 'ineligible') problems.push(`You are not eligible for ${cat.name}: ${result.reasons.join('; ')}.`);
  }
  const conflicts = findConflicts(config, categoryIds);
  for (const c of conflicts) if (c.level === 'block') problems.push(c.message);
  return { ok: problems.length === 0, problems, eligibility, conflicts, needsGuardian: needsGuardian(config, categoryIds, profile.racingAge) };
}

/** A paid entry still racing that no organizer has reviewed the license for. A withdrawn entry can never be reviewed. */
export function awaitsLicenseReview(orderStatus: string, entry: { status: string; licenseReviewed: boolean }): boolean {
  return orderStatus === 'confirmed' && entry.status === 'confirmed' && !entry.licenseReviewed;
}

/** The rider's request key, matched exactly as sent. Narrowing this would stop a saved hold from being retried. */
export const reservationReferenceSchema = z
  .string()
  .min(8, 'A reservation reference has at least 8 characters. Copy the whole reference from the rider’s checkout.')
  .max(64, 'A reservation reference has at most 64 characters. Copy only the reference from the rider’s checkout.');

/** Staff lookup also refuses the two things PostgreSQL text cannot store exactly: NUL and an unpaired surrogate. */
export const reservationLookupSchema = reservationReferenceSchema.regex(/^[^\0\p{Cs}]*$/u, 'The reference has a character that cannot be saved. Copy it again from the rider’s checkout.');

export type OrderStatus = 'held' | 'payment_failed' | 'confirmed' | 'expired' | 'cancelled' | 'needs_attention';

/** What staff see for a reservation reference. */
export interface ReservationStatus {
  orderNumber: string;
  status: OrderStatus;
  holdExpiresAt: string | null;
  releasedByStaff: boolean;
}

export interface ReservationLookupResult {
  order: ReservationStatus | null;
  /** The hold can be released and the caller's role may release it. */
  releaseEnabled: boolean;
}

/** Accepted account and declared racing age, not proof of legal age or federation approval. */
export interface WaiverEvidence {
  signerAccountId: string | null;
  riderRacingAge: number;
  acceptedAt: string;
}

export type ReadinessItem = { key: 'license' | 'waiver' | 'guardian'; label: string; state: 'done' | 'needs_review' | 'missing' };

/** What a rider still needs before they are cleared to race. Paying never clears a rider by itself. */
/** `licenseSimulated`: the review came from the demo's simulated license check, not from a person. */
export function readiness(opts: { licenseReviewed: boolean; licenseSimulated: boolean; signerName: string | null; guardianRequired: boolean; guardianSigned: boolean }): ReadinessItem[] {
  const items: ReadinessItem[] = [
    {
      key: 'license',
      label: opts.licenseReviewed ? (opts.licenseSimulated ? 'License: simulated check valid (demo)' : 'License reviewed by the organizer') : 'License needs review: not verified yet. Bring your license to the registration desk before you race.',
      state: opts.licenseReviewed ? 'done' : 'needs_review',
    },
    { key: 'waiver', label: opts.signerName ? `Waiver signed by ${opts.signerName}` : 'Waiver not signed', state: opts.signerName ? 'done' : 'missing' },
  ];
  if (opts.guardianRequired) items.push({ key: 'guardian', label: opts.guardianSigned ? 'Guardian signature recorded' : 'Guardian must sign the waiver', state: opts.guardianSigned ? 'done' : 'missing' });
  return items;
}
