/**
 * Rider identity across orders. A rider may buy in several orders; the organizer links
 * them so check-in, bibs, and start lists treat them as one rider. Policy (decided by the
 * project owner, November 14, 2026): the app only suggests likely matches; the organizer
 * confirms each link. Nothing is merged automatically, so two real riders who share a name
 * are never combined by mistake (product.md: flag duplicates without preventing entries).
 */

import { normalizeText } from './lookup';

/** The rider details the same-rider rule compares. */
export interface IdentityRider {
  firstName: string;
  lastName: string;
  email: string;
  licenseNumber: string;
}

export interface IdentityOrder extends IdentityRider {
  id: string;
  createdAt: string;
  /** Categories a rider who may be a minor currently holds a place in. Empty for everyone else. */
  juniorCategoryIds?: readonly string[];
}

export interface MatchSuggestion {
  a: string;
  b: string;
  reasons: string[];
  /** The organizer marked this pair as different riders, and a reason they had not seen appeared since. */
  dismissedBefore?: true;
}

/** License number as compared between orders: case, spaces, and hyphens do not matter. */
export const normLicense = (s: string) => s.trim().toUpperCase().replace(/[\s-]/g, '');

/**
 * Checkout cannot tell one junior entered by two guardians from two juniors with one name when they share no email,
 * license number, or linked profile. It accepts the entry, and this reason sends the pair to the organizer.
 */
export const SAME_JUNIOR_NAME = 'Same junior name in the same category';

/** Stable key for a pair of orders, independent of order. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

type RiderName = Pick<IdentityRider, 'firstName' | 'lastName'>;
/** Same first and last name, ignoring case and extra spaces. */
export const sameName = (a: RiderName, b: RiderName) => normalizeText(a.firstName) === normalizeText(b.firstName) && normalizeText(a.lastName) === normalizeText(b.lastName);

/** Why two sets of rider details look like the same rider: same license number, or same full name and email. Empty when they do not. */
export function sameRiderReasons(a: IdentityRider, b: IdentityRider): string[] {
  const reasons: string[] = [];
  const la = normLicense(a.licenseNumber);
  if (la && la === normLicense(b.licenseNumber)) reasons.push('Same license number');
  if (sameName(a, b) && normalizeText(a.email) && normalizeText(a.email) === normalizeText(b.email)) reasons.push('Same name and email');
  return reasons;
}

/** Every reason to suggest a pair: `sameRiderReasons`, and juniors with one name in one category (see `SAME_JUNIOR_NAME`). */
export function matchReasons(a: IdentityOrder, b: IdentityOrder): string[] {
  const reasons = sameRiderReasons(a, b);
  if (a.juniorCategoryIds?.some((id) => b.juniorCategoryIds?.includes(id)) && sameName(a, b)) reasons.push(SAME_JUNIOR_NAME);
  return reasons;
}

/** What the organizer's page showed for a pair, in the order the order IDs are sent. A link or dismissal is refused when it no longer holds. */
export interface ShownPair {
  names: [string, string];
  reasons: string[];
}

/**
 * Likely same-rider pairs (see `sameRiderReasons`), and juniors with one name in one category (see `SAME_JUNIOR_NAME`).
 * Pairs already in one rider (same key) are skipped. So is a pair the organizer dismissed, until a reason they did not see appears;
 * `dismissed` holds the reasons seen for each pair key, or null when a dismissal did not record them.
 */
export function suggestMatches(orders: readonly IdentityOrder[], keyOf: (orderId: string) => string, dismissed: ReadonlyMap<string, readonly string[] | null>): MatchSuggestion[] {
  const out: MatchSuggestion[] = [];
  const sorted = [...orders].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      if (keyOf(a.id) === keyOf(b.id)) continue;
      const reasons = matchReasons(a, b);
      if (reasons.length === 0) continue;
      const seen = dismissed.get(pairKey(a.id, b.id));
      if (seen === null || (seen && reasons.every((r) => seen.includes(r)))) continue;
      out.push({ a: a.id, b: b.id, reasons, ...(seen ? { dismissedBefore: true as const } : {}) });
    }
  }
  return out;
}
