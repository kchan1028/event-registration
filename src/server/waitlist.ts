import { randomBytes } from 'node:crypto';
import { canAdmit } from '../shared/capacity';
import { checkSelection, localNow, needsGuardian, profileOf } from '../shared/checkout';
import { newId } from '../shared/factory';
import { sameName } from '../shared/riderIdentity';
import type { EventConfig } from '../shared/schema';
import { blocksPublicSale, effectiveWaitlistStatus, OFFER_HOURS, waitlistJoinSchema, type StoredWaitlistStatus, type WaitlistJoin, type WaitlistStatus } from '../shared/waitlist';
import { workerErrorDetails } from './automaticBibs';
import type { Db } from './db';
import { recordWaitlistOfferEmail } from './email';
import { hasLiveRiderEntry } from './liveRiderEntry';
import { cancellationClosed, requireCancellationOpen } from './cancellationClosure';
import { eventLock, HttpError, type Repo } from './repo';

/**
 * Organizer-managed waitlists. Riders join a full category that has a waitlist;
 * the organizer offers places in order; an offer reserves the place for
 * OFFER_HOURS and is redeemed through a private link at checkout. The organizer can copy the link to the rider. A configured test sender can email it. Policy is in shared/waitlist.ts.
 */

interface Row {
  id: string;
  event_id: string;
  category_id: string;
  rider_json: WaitlistJoin;
  status: StoredWaitlistStatus;
  offer_token: string | null;
  offered_at: string | null;
  offer_expires_at: string | null;
  order_id: string | null;
  created_at: string;
  account_id: string | null;
}

export function createWaitlist(db: Db, repo: Repo, clock: () => Date, email?: { address: string; appUrl: string }) {
  const nowIso = () => clock().toISOString();
  const byId = (id: string, eventId: string) => db.get<Row>(`SELECT * FROM waitlist_entries WHERE id = $1 AND event_id = $2`, [id, eventId]);
  const byCategory = (eventId: string, categoryId: string) =>
    db.all<Row>(`SELECT * FROM waitlist_entries WHERE event_id = $1 AND category_id = $2 ORDER BY created_at, seq`, [eventId, categoryId]);

  const published = async (eventId: string): Promise<EventConfig> => (await repo.getPublished(eventId)).config;

  function status(r: Row): WaitlistStatus {
    return effectiveWaitlistStatus(r.status, r.offer_expires_at, nowIso());
  }

  /**
   * Position among riders still in line (waiting or holding a live offer), 1-based; null once out of line.
   * `sameCategory` is the category's rows, oldest first.
   */
  function position(r: Row, sameCategory: Row[]): number | null {
    const i = sameCategory.filter((x) => blocksPublicSale(status(x))).findIndex((x) => x.id === r.id);
    return i === -1 ? null : i + 1;
  }

  /** `sameCategory`: the category's rows when the caller already has them, so a list does not query once per row. */
  async function view(r: Row, sameCategory?: Row[]) {
    const rider = r.rider_json;
    return {
      id: r.id,
      categoryId: r.category_id,
      firstName: rider.firstName,
      lastName: rider.lastName,
      email: rider.email,
      racingAge: rider.racingAge,
      status: status(r),
      position: position(r, sameCategory ?? (await byCategory(r.event_id, r.category_id))),
      joinedAt: r.created_at,
      offeredAt: r.offered_at,
      offerExpiresAt: r.offer_expires_at,
      offerToken: status(r) === 'offered' ? r.offer_token : null,
      orderId: r.order_id,
    };
  }

  /** What a rider sees about their own place. */
  async function riderView(r: Row, config: EventConfig) {
    const { id, categoryId, firstName, lastName, status, position, offerExpiresAt, offerToken } = await view(r);
    return {
      id,
      eventId: r.event_id,
      eventName: config.event.name,
      categoryId,
      categoryName: config.categories.find((c) => c.id === categoryId)?.name ?? 'Removed category',
      firstName,
      lastName,
      status,
      position,
      offerExpiresAt,
      offerToken,
    };
  }

  /** Takes a row out of line. An open offer is withdrawn, so its place is free again. Caller holds the event lock. */
  async function takeOff(row: Row, alreadyRegistered: string): Promise<Row> {
    if (status(row) === 'accepted') throw new HttpError(409, alreadyRegistered);
    await db.run(`UPDATE waitlist_entries SET status = 'removed', updated_at = $1 WHERE id = $2`, [nowIso(), row.id]);
    return (await byId(row.id, row.event_id))!;
  }

  /** Offers `row` a place when one is free: reserves it for OFFER_HOURS and records the offer email. Caller holds the event lock. */
  async function offerIfRoom(config: EventConfig, row: Row) {
    if (!canAdmit(config, await repo.entries(row.event_id), row.category_id, `waitlist-${row.id}`).ok) return false;
    const t = nowIso();
    const expires = new Date(clock().getTime() + OFFER_HOURS * 3_600_000).toISOString();
    const token = randomBytes(18).toString('base64url');
    await db.run(`UPDATE waitlist_entries SET status = 'offered', offer_token = $1, offered_at = $2, offer_expires_at = $3, updated_at = $4 WHERE id = $5`, [token, t, expires, t, row.id]);
    await recordWaitlistOfferEmail(db, row.id, row.event_id, token, t, expires, email);
    return true;
  }

  return {
    /** A rider joins the waitlist of a full category that has the waitlist turned on. */
    async join(eventId: string, input: unknown, accountId: string | null) {
      return db.transaction(async () => {
          await db.lock(eventLock(eventId));
          const config = await published(eventId);
          const body = waitlistJoinSchema.parse(input);
          await requireCancellationOpen(db, eventId, config, [body.categoryId]);
          const cat = config.categories.find((c) => c.id === body.categoryId);
          if (!cat || cat.status === 'archived') throw new HttpError(404, 'That category is no longer offered.');
          if (!cat.waitlistEnabled) throw new HttpError(409, `${cat.name} does not have a waitlist.`);

          const rows = await byCategory(eventId, cat.id);
          const inLine = rows.filter((r) => blocksPublicSale(status(r)));
          const full = !canAdmit(config, await repo.entries(eventId), cat.id, `waitlist-check-${newId('x')}`).ok;
          if (!full && inLine.length === 0) throw new HttpError(409, `${cat.name} still has places. Register for it instead of joining the waitlist.`);

          // Same eligibility and registration-window rules as checkout; capacity is the reason they are here.
          const check = checkSelection(config, [cat.id], profileOf(body), { nowLocal: localNow(config.event.timeZone, clock()) });
          if (!check.ok) throw new HttpError(422, check.problems[0], check.problems);

          const email = body.email.toLowerCase();
          const sameEmail = inLine.filter((r) => r.rider_json.email.toLowerCase() === email);
          // Another account using that email learns nothing about whose place it is.
          if (sameEmail.some((r) => r.account_id !== accountId)) throw new HttpError(409, 'A rider with this email is already on the waitlist for this category.');
          // The same rider joining again sees their place. A family can share one email, so a different name is a different rider.
          const already = sameEmail.find((r) => sameName(r.rider_json, body));
          if (already) return view(already);

          // Checkout refuses a second entry in one category, so an offer to this rider could never be used.
          const guardian = needsGuardian(config, [cat.id], body.racingAge) ? { name: '', relationship: '', email: body.email, phone: '' } : null;
          // The account may be registering someone else, so its own entry is matched on rider details only.
          if (await hasLiveRiderEntry(db, { eventId, categoryIds: [cat.id], at: nowIso(), accountId: null, placedByAccountId: accountId, rider: { ...body, licenseNumber: '', guardian } })) {
            throw new HttpError(409, `This rider already has an entry or checkout hold in ${cat.name}. Check My registrations or contact the organizer.`);
          }

          const id = newId('wl');
          const t = nowIso();
          await db.run(`INSERT INTO waitlist_entries (id, event_id, category_id, rider_json, status, created_at, updated_at, account_id) VALUES ($1, $2, $3, $4, 'waiting', $5, $6, $7)`, [
            id,
            eventId,
            cat.id,
            JSON.stringify(body),
            t,
            t,
            accountId,
          ]);
          return view((await byId(id, eventId))!);
      });
    },

    /** The current status of every waitlist entry for the event, for counts that show no rider details. */
    async statuses(eventId: string): Promise<WaitlistStatus[]> {
      const rows = await db.all<Pick<Row, 'status' | 'offer_expires_at'>>(`SELECT status, offer_expires_at FROM waitlist_entries WHERE event_id = $1`, [eventId]);
      return rows.map((r) => effectiveWaitlistStatus(r.status, r.offer_expires_at, nowIso()));
    },

    /** Every waitlist entry for the event, grouped by category, oldest first. */
    async list(eventId: string) {
      await repo.getEvent(eventId);
      const rows = await db.all<Row>(`SELECT * FROM waitlist_entries WHERE event_id = $1 ORDER BY created_at, seq`, [eventId]);
      const byCat = new Map<string, Row[]>();
      for (const r of rows) byCat.set(r.category_id, [...(byCat.get(r.category_id) ?? []), r]);
      const entries = [];
      for (const r of rows) entries.push(await view(r, byCat.get(r.category_id)));
      return { offerHours: OFFER_HOURS, entries };
    },

    /** Offer the rider a place. Needs a free place, which the offer then reserves for OFFER_HOURS. */
    async offer(eventId: string, entryId: string) {
      return db.transaction(async () => {
          await db.lock(eventLock(eventId));
          const config = await published(eventId);
          const row = await byId(entryId, eventId);
          if (!row) throw new HttpError(404, 'Waitlist entry not found.');
          await requireCancellationOpen(db, eventId, config, [row.category_id]);
          if (status(row) !== 'waiting') throw new HttpError(409, 'Only a rider who is still waiting can be offered a place.');
          const name = config.categories.find((c) => c.id === row.category_id)?.name ?? 'This category';
          // The rider goes through checkout, so an offer it would refuse only blocks the place.
          const check = checkSelection(config, [row.category_id], profileOf(row.rider_json), { nowLocal: localNow(config.event.timeZone, clock()) });
          if (!check.ok) {
            const eligibility = check.eligibility[row.category_id];
            const why = eligibility?.status === 'ineligible' ? `The rider is no longer eligible for ${name}: ${eligibility.reasons.join('; ')}.` : check.problems[0];
            throw new HttpError(409, `This rider could not use an offer now. ${why}`);
          }
          if (!(await offerIfRoom(config, row))) throw new HttpError(409, `${name} has no free place to offer. Raise its limit or wait until a place frees up.`);
          return view((await byId(row.id, eventId))!);
      });
    },

    /**
     * Offers freed places to the next riders in line in every category with automatic offers on, in join order,
     * with the same 24-hour hold and offer email as an organizer's offer. Never skips anyone: a category stops at
     * the first rider who cannot be offered now (closed scope, registration closed, no longer eligible), and the
     * organizer decides. Returns the number of offers made. Run by the server's minute worker.
     */
    async autoOfferDue() {
      const events = await db.all<{ event_id: string }>(`SELECT DISTINCT event_id FROM waitlist_entries WHERE status = 'waiting' ORDER BY event_id`);
      let offered = 0;
      const failures: ({ eventId: string } & ReturnType<typeof workerErrorDetails>)[] = [];
      for (const { event_id: eventId } of events) {
        try {
          // Skip the event lock for events with no automatic category, so the worker does not queue their checkouts.
          // An event with no published version (HttpError) has nothing to offer; any other failure is reported.
          const current = await published(eventId).catch((error: unknown) => {
            if (error instanceof HttpError) return null;
            throw error;
          });
          if (!current?.categories.some((c) => c.waitlistEnabled && c.waitlistAutoOffer)) continue;
          offered += await db.transaction(async () => {
            await db.lock(eventLock(eventId));
            const config = await published(eventId);
            let made = 0;
            for (const cat of config.categories) {
              if (!cat.waitlistEnabled || !cat.waitlistAutoOffer || cat.status === 'archived') continue;
              if (await cancellationClosed(db, eventId, config, [cat.id])) continue;
              const rows = await byCategory(eventId, cat.id);
              // A live offer ahead in line already holds its place; offer behind it only while room remains.
              for (const row of rows.filter((r) => status(r) === 'waiting')) {
                const check = checkSelection(config, [cat.id], profileOf(row.rider_json), { nowLocal: localNow(config.event.timeZone, clock()) });
                if (!check.ok || !(await offerIfRoom(config, row))) break;
                made++;
              }
            }
            return made;
          });
        } catch (error) {
          failures.push({ eventId, ...workerErrorDetails(error) });
        }
      }
      if (failures.length) throw new AggregateError(failures, `Automatic waitlist offers failed for ${failures.length} event(s).`);
      return offered;
    },

    /** Take a rider off the list (they found another race, or asked to be removed). An open offer is withdrawn. */
    async remove(eventId: string, entryId: string) {
      return db.transaction(async () => {
        // The event lock: a payment confirming this rider's offer cannot land between the check and the update.
        await db.lock(eventLock(eventId));
        const row = await byId(entryId, eventId);
        if (!row) throw new HttpError(404, 'Waitlist entry not found.');
        return view(await takeOff(row, 'This rider already registered from the waitlist.'));
      });
    },

    /** The places this account still holds in line or on offer, for events that are not over. One account may hold several riders' places. */
    async listForAccount(accountId: string) {
      const rows = await db.all<Row>(`SELECT * FROM waitlist_entries WHERE account_id = $1 AND status IN ('waiting', 'offered') ORDER BY created_at, seq`, [accountId]);
      const configs = new Map<string, EventConfig>();
      const places = [];
      for (const row of rows.filter((r) => blocksPublicSale(status(r)))) {
        const config = configs.get(row.event_id) ?? (await published(row.event_id));
        configs.set(row.event_id, config);
        const today = localNow(config.event.timeZone, clock()).slice(0, 10);
        if (config.days.every((day) => day.date < today)) continue;
        places.push(await riderView(row, config));
      }
      return places;
    },

    /** A rider gives up a place their account holds. Another account's place looks the same as one that does not exist. */
    async leave(entryId: string, accountId: string) {
      const own = () => db.get<Row>(`SELECT * FROM waitlist_entries WHERE id = $1 AND account_id = $2`, [entryId, accountId]);
      return db.transaction(async () => {
        const found = await own();
        if (!found) throw new HttpError(404, 'Waitlist place not found.');
        await db.lock(eventLock(found.event_id));
        // Read again under the lock: a payment may have used the offer while this waited.
        const row = (await own())!;
        return riderView(await takeOff(row, 'This place was already used to register. See My registrations.'), await published(row.event_id));
      });
    },

    /** What a rider sees when opening an offer link. Only the account that joined can read it. */
    async offerByToken(token: string, accountId: string) {
      const row = await db.get<Row>(`SELECT * FROM waitlist_entries WHERE offer_token = $1 AND account_id = $2`, [token, accountId]);
      if (!row) throw new HttpError(404, 'This waitlist offer was not found.');
      const config = await published(row.event_id);
      const rider = row.rider_json;
      return {
        eventId: row.event_id,
        categoryId: row.category_id,
        categoryName: config.categories.find((c) => c.id === row.category_id)?.name ?? 'Removed category',
        status: status(row),
        offerExpiresAt: row.offer_expires_at,
        rider,
      };
    },
  };
}

export type Waitlist = ReturnType<typeof createWaitlist>;
