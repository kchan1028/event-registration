import type { RiderDetails } from '../shared/checkout';
import { normLicense } from '../shared/riderIdentity';
import type { Db } from './db';
import { juniorManagerSql } from './juniors';
import { liveEntrySql } from './repo';

export const DUPLICATE_RIDER_ENTRY = 'You already have an entry or checkout hold in one of these categories. Check My registrations or contact the organizer.';

export async function hasLiveRiderEntry(
  db: Db,
  { eventId, orderId = null, categoryIds, at, accountId, placedByAccountId, rider }: {
    eventId: string;
    orderId?: string | null;
    categoryIds: string[];
    at: string;
    /** The rider's own account, when they confirmed they registered themselves. */
    accountId: string | null;
    /** The account placing the order, whose linked juniors are compared. Null when no guardian is involved. */
    placedByAccountId: string | null;
    rider: Pick<RiderDetails, 'email' | 'firstName' | 'lastName' | 'licenseNumber' | 'guardian'>;
  },
) {
  return Boolean(await db.get(
    `SELECT 1 FROM order_entries oe JOIN orders o ON o.id = oe.order_id
      WHERE o.event_id = $1 AND o.id IS DISTINCT FROM $2 AND oe.category_id = ANY($3::text[])
        AND ${liveEntrySql('$4')}
        AND (o.self_registration_account_id = $5 OR (
          lower(o.rider_json ->> 'email') = NULLIF($6, '')
          AND (
            (NOT $7::boolean AND jsonb_typeof(o.rider_json -> 'guardian') IS DISTINCT FROM 'object')
            OR (lower(o.rider_json ->> 'firstName') = $8 AND lower(o.rider_json ->> 'lastName') = $9)
          )
        ) OR (
          -- A junior may have no email of their own, so two guardian registrations match on the name plus
          -- a shared contact email, the same license number, or a junior profile this account manages. A name alone never matches.
          $7::boolean AND jsonb_typeof(o.rider_json -> 'guardian') = 'object'
          AND lower(o.rider_json ->> 'firstName') = $8 AND lower(o.rider_json ->> 'lastName') = $9
          AND (
            ARRAY[lower(o.rider_json ->> 'email'), lower(o.rider_json -> 'guardian' ->> 'email')] && $10::text[]
            OR upper(regexp_replace(o.rider_json ->> 'licenseNumber', '[[:space:]-]', '', 'g')) = NULLIF($11, '')
            OR EXISTS (SELECT 1 FROM junior_profiles j WHERE j.id = o.junior_profile_id AND ${juniorManagerSql('$12')})
          )
        ))
      LIMIT 1`,
    [
      eventId, orderId, categoryIds, at, accountId, (rider.email ?? '').toLowerCase(),
      Boolean(rider.guardian), rider.firstName.toLowerCase(), rider.lastName.toLowerCase(),
      [rider.email, rider.guardian?.email].filter(Boolean).map((email) => email!.toLowerCase()),
      normLicense(rider.licenseNumber ?? ''), placedByAccountId,
    ],
  ));
}
