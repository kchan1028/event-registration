import { createHash } from 'node:crypto';
import { newId } from '../shared/factory';
import type { Db } from './db';
import { HttpError } from './repo';

type AdultOrder = { id: string; accountId: string; riderName: string };

export function createAdultReportingLinks(db: Db, clock: () => Date) {
  async function organization(eventId: string) {
    const row = await db.get<{ organization_id: string }>('SELECT organization_id FROM events WHERE id = $1', [eventId]);
    if (!row) throw new HttpError(404, 'Event not found.');
    return row.organization_id;
  }

  async function inspect(org: string, orderIds: [string, string], lock = false) {
    const rows = await db.all<AdultOrder>(`
      SELECT o.id, o.self_registration_account_id AS "accountId",
        concat_ws(' ', o.rider_json ->> 'firstName', o.rider_json ->> 'lastName') AS "riderName"
      FROM orders o JOIN events e ON e.id = o.event_id
      WHERE e.organization_id = $1 AND o.id = ANY($2::text[]) AND o.status = 'confirmed'
        AND o.self_registration_account_id IS NOT NULL AND o.junior_profile_id IS NULL
        AND CASE WHEN jsonb_typeof(o.rider_json -> 'racingAge') = 'number'
          THEN (o.rider_json ->> 'racingAge')::numeric > 18 ELSE false END
      ORDER BY o.id ${lock ? 'FOR UPDATE OF o' : ''}
    `, [org, orderIds]);
    if (rows.length !== 2) throw new HttpError(404, 'Choose two confirmed adult self-registrations in this organization.');
    if (rows[0].accountId === rows[1].accountId) throw new HttpError(409, 'These orders already use the same rider account.');
    const accounts = rows.map(({ accountId }) => accountId).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const link = await db.get<{ id: string }>(`
      SELECT id FROM adult_rider_reporting_links
      WHERE organization_id = $1 AND first_account_id = $2 AND second_account_id = $3 AND unlinked_at IS NULL
    `, [org, ...accounts]);
    const review = createHash('sha256').update(JSON.stringify([org, rows, link?.id ?? null])).digest('hex');
    return { accounts, linkId: link?.id ?? null, review, rows };
  }

  return {
    async preview(eventId: string, orderIds: [string, string]) {
      const { linkId, review, rows } = await inspect(await organization(eventId), orderIds);
      return { linked: linkId !== null, review, riders: rows.map(({ id, riderName }) => ({ id, riderName })) };
    },

    async change(eventId: string, orderIds: [string, string], review: string, action: 'link' | 'unlink', actor: string) {
      return db.transaction(async () => {
        const org = await organization(eventId);
        await db.lock(`adult-reporting-links:${org}`);
        const current = await inspect(org, orderIds, true);
        if (current.review !== review || (action === 'link') !== (current.linkId === null)) {
          throw new HttpError(409, 'The rider records or link changed. Review them again.');
        }
        const at = clock().toISOString();
        if (action === 'link') {
          await db.run(`
            INSERT INTO adult_rider_reporting_links (id, organization_id, first_account_id, second_account_id, linked_at, linked_by)
            VALUES ($1, $2, $3, $4, $5, $6)
          `, [newId('arl'), org, ...current.accounts, at, actor]);
        } else {
          await db.run('UPDATE adult_rider_reporting_links SET unlinked_at = $2, unlinked_by = $3 WHERE id = $1', [current.linkId, at, actor]);
        }
        return { linked: action === 'link' };
      });
    },

    async keyOf(eventId: string, fallback: (orderId: string) => string) {
      const rows = await db.all<{ id: string; key: string }>(`
        WITH RECURSIVE edges AS (
          SELECT first_account_id AS a, second_account_id AS b FROM adult_rider_reporting_links
          WHERE organization_id = (SELECT organization_id FROM events WHERE id = $1) AND unlinked_at IS NULL
          UNION ALL
          SELECT second_account_id, first_account_id FROM adult_rider_reporting_links
          WHERE organization_id = (SELECT organization_id FROM events WHERE id = $1) AND unlinked_at IS NULL
        ), related(root, member) AS (
          SELECT DISTINCT o.self_registration_account_id, o.self_registration_account_id
          FROM orders o JOIN edges ON edges.a = o.self_registration_account_id
          WHERE o.event_id = $1 AND o.status = 'confirmed'
          UNION
          SELECT related.root, edges.b FROM related JOIN edges ON edges.a = related.member
        ), groups AS (
          SELECT root, min(member COLLATE "C") AS key FROM related GROUP BY root
        )
        SELECT o.id, groups.key
        FROM orders o JOIN groups ON groups.root = o.self_registration_account_id
        WHERE o.event_id = $1 AND o.status = 'confirmed' AND o.junior_profile_id IS NULL
      `, [eventId]);
      const keys = new Map<string, string>();
      function root(id: string): string {
        while (keys.has(id)) id = keys.get(id)!;
        return id;
      }
      for (const { id, key } of rows) {
        const eventKey = root(fallback(id));
        const reportKey = root(`adult-reporting:${key}`);
        if (eventKey !== reportKey) keys.set(eventKey, reportKey);
      }
      return (id: string) => root(fallback(id));
    },
  };
}
