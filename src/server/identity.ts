import { mayBeMinor } from '../shared/checkout';
import { formatOrderNumber } from '../shared/lookup';
import { matchReasons, pairKey, suggestMatches, type IdentityOrder, type MatchSuggestion, type ShownPair } from '../shared/riderIdentity';
import type { Db } from './db';
import { isLiveOrder, type Orders, type OrderView } from './orders';
import { eventLock, HttpError } from './repo';

/**
 * Organizer-confirmed rider identity across orders (policy in shared/riderIdentity.ts).
 * Linked orders share a rider key: the earliest order in the group. Check-in and start
 * lists use the key, so a linked rider has one card, one bib, and one rider ID.
 */
export function createIdentity(db: Db, orders: Orders, clock: () => Date) {
  const nowIso = () => clock().toISOString();

  /** order ID -> rider key for every linked order in the event. Unlinked orders are their own key. */
  async function keyMap(eventId: string): Promise<Map<string, string>> {
    const rows = await db.all<{ order_id: string; rider_key: string }>(`SELECT order_id, rider_key FROM rider_links WHERE event_id = $1 ORDER BY linked_at, order_id`, [eventId]);
    return new Map(rows.map((r) => [r.order_id, r.rider_key]));
  }

  async function keyOf(eventId: string): Promise<(orderId: string) => string> {
    const m = await keyMap(eventId);
    return (id) => m.get(id) ?? id;
  }

  /** Every order ID that belongs to the same rider as this key (including the key itself). */
  async function groupOf(eventId: string, key: string): Promise<string[]> {
    const members = (await db.all<{ order_id: string }>(`SELECT order_id FROM rider_links WHERE event_id = $1 AND rider_key = $2 ORDER BY linked_at, order_id`, [eventId, key])).map(
      (r) => r.order_id,
    );
    return [...new Set([key, ...members])];
  }

  async function holdsRaceDayState(eventId: string, ids: string[]): Promise<boolean> {
    for (const id of ids) {
      const bib = await db.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM bib_assignments WHERE event_id = $1 AND order_id = $2 AND released_at IS NULL`, [eventId, id]);
      const chk = await db.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM check_ins WHERE event_id = $1 AND order_id = $2`, [eventId, id]);
      if ((bib?.n ?? 0) > 0 || (chk?.n ?? 0) > 0) return true;
    }
    return false;
  }

  async function liveOrders(eventId: string): Promise<OrderView[]> {
    return (await orders.listOrders(eventId)).filter(isLiveOrder);
  }

  const riderName = (o: OrderView) => `${o.rider.firstName} ${o.rider.lastName}`;

  function comparable(o: OrderView): IdentityOrder {
    return { id: o.id, createdAt: o.createdAt, firstName: o.rider.firstName, lastName: o.rider.lastName, email: o.rider.email ?? '', licenseNumber: o.rider.licenseNumber ?? '',
      juniorCategoryIds: isLiveOrder(o) && mayBeMinor(o.rider.racingAge) ? o.entries.filter((e) => e.status === 'held' || e.status === 'confirmed').map((e) => e.categoryId) : [] };
  }

  /** Call under the event lock: the organizer decided about the names and match reasons the page showed, not whatever the orders hold now (#716). */
  async function requireShownPair(eventId: string, a: string, b: string, shown: ShownPair): Promise<void> {
    const oa = await orders.getOrder(a);
    const ob = await orders.getOrder(b);
    if (oa.eventId !== eventId || ob.eventId !== eventId) throw new HttpError(404, 'Both orders must belong to this event.');
    const reasons = matchReasons(comparable(oa), comparable(ob));
    if (riderName(oa) !== shown.names[0] || riderName(ob) !== shown.names[1] || JSON.stringify(reasons) !== JSON.stringify(shown.reasons)) {
      throw new HttpError(409, 'These registrations changed since you opened this page. Reload and compare them again.');
    }
  }

  function label(o: OrderView) {
    return { orderId: o.id, name: riderName(o), orderNumber: o.orderNumber, team: o.rider.team, status: o.status };
  }

  async function overview(eventId: string) {
    const live = await liveOrders(eventId);
    const byId = new Map(live.map((o) => [o.id, o]));
    const dismissed = new Map(
      (await db.all<{ order_a: string; order_b: string; reasons: string[] | null }>(`SELECT order_a, order_b, reasons FROM rider_link_dismissals WHERE event_id = $1`, [eventId])).map((r) => [pairKey(r.order_a, r.order_b), r.reasons]),
    );
    const suggestions: (MatchSuggestion & { orders: ReturnType<typeof label>[] })[] = suggestMatches(
      live.map(comparable),
      await keyOf(eventId),
      dismissed,
    ).map((s) => ({ ...s, orders: [label(byId.get(s.a)!), label(byId.get(s.b)!)] }));
    const groups = new Map<string, string[]>();
    for (const [orderId, key] of await keyMap(eventId)) groups.set(key, [...new Set([...(groups.get(key) ?? [key]), orderId])]);
    return {
      suggestions,
      groups: [...groups].map(([key, ids]) => ({ key, orders: ids.map((id) => byId.get(id)).filter((o): o is OrderView => !!o).map(label) })),
    };
  }

  return {
    /**
     * Group by junior profile or explicit adult self-registration before considering event-local links.
     * A checkout can be placed on someone else's behalf, so the purchaser alone
     * does not establish adult rider identity.
     */
    async participantGroups(eventId: string) {
      return db.all<{ orderIds: string[] }>(
        `WITH participant_orders AS (
           SELECT o.id, o.seq, CASE
             WHEN o.junior_profile_id IS NOT NULL THEN 'junior:' || o.junior_profile_id
             WHEN o.self_registration_account_id IS NOT NULL THEN 'adult:' || o.self_registration_account_id
             ELSE 'order:' || COALESCE(l.rider_key, o.id) END AS participant_key
           FROM orders o
           LEFT JOIN rider_links l ON l.order_id = o.id AND l.event_id = o.event_id
           WHERE o.event_id = $1 AND o.status = 'confirmed'
         )
         SELECT array_agg(id ORDER BY seq, id) AS "orderIds"
         FROM participant_orders
         GROUP BY participant_key
         ORDER BY min(seq), min(id)`,
        [eventId],
      );
    },

    async searchParticipantOrders(eventId: string, query: { name?: string; team?: string; orderNumber?: string; eventName?: string; categoryName?: string; bib?: number; licenseNumber?: string }) {
      const words = (query.categoryName ?? query.eventName ?? query.team ?? query.name)?.split(/\s+/u) ?? [];
      const field = query.categoryName !== undefined ? 'category' : query.eventName !== undefined ? 'event' : query.team !== undefined ? 'team' : 'name';
      // The order reference uses the same saved-version prefix and ID slice as formatOrderNumber.
      const rows = await db.all<{
        orderId: string; eventId: string; eventName: string; riderName: string; team: string | null; eventDemo: boolean; orderDemo: boolean;
      }>(
        `SELECT o.id AS "orderId", e.id AS "eventId", v.config_json #>> '{event,name}' AS "eventName",
                concat_ws(' ', o.rider_json ->> 'firstName', o.rider_json ->> 'lastName') AS "riderName",
                CASE WHEN $3::text = 'team' THEN o.rider_json ->> 'team' END AS team,
                (v.config_json #>> '{event,isDemo}') = 'true' AS "eventDemo",
                (ov.config_json #>> '{event,isDemo}') = 'true' AS "orderDemo"
         FROM orders o
         JOIN events e ON e.id = o.event_id
         JOIN event_versions v ON v.event_id = e.id AND v.version = e.published_version
         JOIN event_versions ov ON ov.event_id = e.id AND ov.version = o.published_version
         WHERE e.organization_id = (SELECT organization_id FROM events WHERE id = $1)
           AND o.status = 'confirmed'
           AND ($4::text IS NULL OR $4 = (
             CASE WHEN ov.config_json #>> '{event,isDemo}' = 'true' THEN 'DEMO-' ELSE 'CR-' END
             || upper(substr(o.id, 5, 8))
           ))
           AND ($5::integer IS NULL OR EXISTS (
             SELECT 1 FROM bib_assignments assignment
             WHERE assignment.event_id = o.event_id AND assignment.order_id = o.id
               AND assignment.bib = $5 AND assignment.released_at IS NULL
           ))
           AND ($6::text IS NULL OR $6 = upper(regexp_replace(o.rider_json ->> 'licenseNumber', '[^a-zA-Z0-9]', '', 'g')))
           AND CASE WHEN $3::text = 'category' THEN EXISTS (
             SELECT 1
             FROM order_entries entry
             JOIN LATERAL jsonb_array_elements(v.config_json -> 'categories') category
               ON category ->> 'id' = entry.category_id
             WHERE entry.order_id = o.id
               AND entry.status = 'confirmed'
               AND NOT EXISTS (
                 SELECT 1 FROM unnest($2::text[]) AS term(word)
                 WHERE strpos(lower(category ->> 'name'), lower(term.word)) = 0
               )
           ) ELSE NOT EXISTS (
             SELECT 1 FROM unnest($2::text[]) AS term(word)
             WHERE strpos(lower(CASE $3::text
               WHEN 'team' THEN coalesce(o.rider_json ->> 'team', '')
               WHEN 'event' THEN v.config_json #>> '{event,name}'
               ELSE concat_ws(' ', o.rider_json ->> 'firstName', o.rider_json ->> 'lastName') END), lower(term.word)) = 0
           ) END
         ORDER BY o.created_at DESC, o.seq DESC, o.id
         LIMIT 26`,
        [eventId, words, field, query.orderNumber ?? null, query.bib ?? null, query.licenseNumber ?? null],
      );
      return {
        more: rows.length > 25,
        orders: rows.slice(0, 25).map(({ orderDemo, team, ...row }) => ({
          ...row, ...(team ? { team } : {}), orderNumber: formatOrderNumber(row.orderId, orderDemo),
        })),
      };
    },

    /**
     * History follows the claim saved with the order. Participant counts group adult
     * self-registrations by account. Other events are limited to the same organization.
     */
    async eventParticipantHistory(eventId: string, orderId: string) {
      const history = await db.all<{ orderId: string; eventId: string; createdAt: string; eventName: string; startDate: string | null; demo: boolean; orderDemo: boolean }>(
        `WITH org_history AS (
           SELECT o.id, o.event_id, o.created_at, o.seq, o.published_version, CASE
             WHEN COALESCE(o.junior_profile_id, c.junior_profile_id) IS NOT NULL
               THEN 'junior:' || COALESCE(o.junior_profile_id, c.junior_profile_id)
             WHEN o.self_registration_account_id IS NOT NULL THEN 'adult:' || o.self_registration_account_id
             ELSE 'order:' || COALESCE(l.rider_key, o.id)
           END AS history_key
           FROM orders o
           JOIN events e ON e.id = o.event_id
           LEFT JOIN junior_profile_claims c ON c.id = o.adult_history_claim_id AND c.rider_account_id = o.self_registration_account_id
           LEFT JOIN rider_links l ON l.order_id = o.id AND l.event_id = o.event_id
           WHERE e.organization_id = (SELECT organization_id FROM events WHERE id = $1)
             AND o.status = 'confirmed'
         )
         SELECT related.id AS "orderId", related.event_id AS "eventId", related.created_at AS "createdAt",
                v.config_json #>> '{event,name}' AS "eventName",
                (SELECT min(d ->> 'date') FROM jsonb_array_elements(v.config_json -> 'days') d) AS "startDate",
                (v.config_json #>> '{event,isDemo}') = 'true' AS demo,
                (ov.config_json #>> '{event,isDemo}') = 'true' AS "orderDemo"
         FROM org_history anchor
         JOIN org_history related USING (history_key)
         JOIN events ev ON ev.id = related.event_id
         JOIN event_versions v ON v.event_id = ev.id AND v.version = ev.published_version
         JOIN event_versions ov ON ov.event_id = related.event_id AND ov.version = related.published_version
         WHERE anchor.id = $2 AND anchor.event_id = $1
         ORDER BY related.created_at DESC, related.seq DESC, related.id`,
        [eventId, orderId],
      );
      if (history.length === 0) throw new HttpError(404, 'Registration history not found.');
      const otherEvents = new Map<string, { name: string; startDate: string; demo: boolean; orders: { orderId: string; orderNumber: string; createdAt: string }[] }>();
      const orderIds: string[] = [];
      for (const row of history) {
        if (row.eventId === eventId) orderIds.push(row.orderId);
        else {
          const group = otherEvents.get(row.eventId) ?? { name: row.eventName, startDate: row.startDate ?? '', demo: row.demo, orders: [] };
          group.orders.push({
            orderId: row.orderId,
            orderNumber: formatOrderNumber(row.orderId, row.orderDemo),
            createdAt: row.createdAt,
          });
          otherEvents.set(row.eventId, group);
        }
      }
      return {
        orderIds,
        // Newest event first by its first race day (owner decision, November 27, 2026); id breaks ties.
        otherEvents: [...otherEvents].sort(([a, x], [b, y]) => y.startDate.localeCompare(x.startDate) || a.localeCompare(b)).map(([id, group]) => ({
          eventId: id,
          name: group.name,
          demo: group.demo,
          orders: group.orders,
        })),
      };
    },

    keyOf,
    groupOf,
    overview,

    /** Link two orders as one rider. Refused if both already hold a bib or a check-in. */
    async link(eventId: string, a: string, b: string, shown: ShownPair) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        await requireShownPair(eventId, a, b, shown);
        const k = await keyOf(eventId);
        const ka = k(a);
        const kb = k(b);
        if (ka === kb) return overview(eventId);
        const ga = await groupOf(eventId, ka);
        const gb = await groupOf(eventId, kb);
        if ((await holdsRaceDayState(eventId, ga)) && (await holdsRaceDayState(eventId, gb))) {
          throw new HttpError(409, 'Both orders already have a bib or a check-in. Undo one check-in or change one bib first, then link them.');
        }
        // The earliest order becomes the rider key. A bib or check-in held only by the other group moves to the key.
        const created = async (id: string) => (await orders.getOrder(id)).createdAt;
        const [key, other] = (await created(ka)) <= (await created(kb)) ? [ka, kb] : [kb, ka];
        const t = nowIso();
        if (await holdsRaceDayState(eventId, await groupOf(eventId, other))) {
          await db.run(`UPDATE bib_assignments SET order_id = $1 WHERE event_id = $2 AND order_id = $3`, [key, eventId, other]);
          await db.run(`UPDATE check_ins SET order_id = $1 WHERE event_id = $2 AND order_id = $3`, [key, eventId, other]);
        }
        for (const id of [...ga, ...gb]) {
          if (id === key) continue;
          await db.run(
            `INSERT INTO rider_links (order_id, event_id, rider_key, linked_at) VALUES ($1, $2, $3, $4) ON CONFLICT (order_id) DO UPDATE SET rider_key = excluded.rider_key, linked_at = excluded.linked_at`,
            [id, eventId, key, t],
          );
        }
        await db.run(`DELETE FROM rider_links WHERE order_id = $1`, [key]);
        return overview(eventId);
      });
    },

    /** Split a linked rider back into separate orders. Any bib or check-in stays with the earliest order. */
    async unlink(eventId: string, orderId: string) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const key = (await keyOf(eventId))(orderId);
        await db.run(`DELETE FROM rider_links WHERE event_id = $1 AND rider_key = $2`, [eventId, key]);
        return overview(eventId);
      });
    },

    /** The organizer says a suggested pair are different riders; don't suggest it again unless a reason they have not seen appears. */
    async dismiss(eventId: string, a: string, b: string, shown: ShownPair) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        await requireShownPair(eventId, a, b, shown);
        const [x, y] = a < b ? [a, b] : [b, a];
        // A second dismissal adds to the reasons already seen. Null (reasons not recorded) stays null.
        await db.run(
          `INSERT INTO rider_link_dismissals AS d (event_id, order_a, order_b, dismissed_at, reasons) VALUES ($1, $2, $3, $4, $5::text[])
           ON CONFLICT (event_id, order_a, order_b) DO UPDATE SET dismissed_at = excluded.dismissed_at,
             reasons = CASE WHEN d.reasons IS NULL THEN NULL ELSE ARRAY(SELECT DISTINCT unnest(d.reasons || excluded.reasons)) END`,
          [eventId, x, y, nowIso(), shown.reasons],
        );
        return overview(eventId);
      });
    },
  };
}

export type Identity = ReturnType<typeof createIdentity>;
