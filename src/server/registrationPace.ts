import { todayIn } from '../shared/pricing';
import type { Db } from './db';
import type { EventConfig } from '../shared/schema';

export function paceEvent(id: string, config: EventConfig) {
  return {
    id,
    name: config.event.name,
    demo: config.event.isDemo,
    firstDay: config.days.map((day) => day.date).sort()[0],
    timeZone: config.event.timeZone,
  };
}

type PaceEvent = ReturnType<typeof paceEvent>;

export async function registrationPace(db: Db, current: PaceEvent, prior: PaceEvent, generatedAt: string) {
  // Use each event's local calendar and count payment confirmations, including orders later
  // withdrawn or refunded. The series measures when orders came in, independent of current entries.
  const rows = await db.all<{ id: string; dayOffset: number; confirmedOrders: number }>(
    `WITH events_to_compare(id, first_day, time_zone) AS (
       VALUES ($1::text, $2::date, $3::text), ($4::text, $5::date, $6::text)
     )
     SELECT event.id, (orders.confirmed_at AT TIME ZONE event.time_zone)::date - event.first_day AS "dayOffset",
            count(*)::int AS "confirmedOrders"
     FROM events_to_compare event
     JOIN orders ON orders.event_id = event.id
     WHERE orders.confirmed_at <= $7::timestamptz
     GROUP BY event.id, "dayOffset" ORDER BY "dayOffset"`,
    [current.id, current.firstDay, current.timeZone, prior.id, prior.firstDay, prior.timeZone, generatedAt],
  );
  function series(event: PaceEvent) {
    let cumulative = 0;
    const days = rows.filter((row) => row.id === event.id).map(({ dayOffset, confirmedOrders }) => {
      cumulative += confirmedOrders;
      return { dayOffset, confirmedOrders, cumulativeConfirmedOrders: cumulative };
    });
    const today = todayIn(event.timeZone, new Date(generatedAt));
    const asOfDayOffset = (Date.parse(today) - Date.parse(event.firstDay)) / 86_400_000;
    return { ...event, asOfDayOffset, days };
  }
  return { generatedAt, current: series(current), prior: series(prior) };
}

export function priorPaceEvents(db: Db, organizationId: string, priorYear: number) {
  return db.all<{ id: string; name: string; firstDay: string; demo: boolean }>(
    `SELECT e.id, v.config_json #>> '{event,name}' AS name, first_day.value AS "firstDay",
            (v.config_json #>> '{event,isDemo}') = 'true' AS demo
     FROM events e JOIN event_versions v ON v.event_id = e.id AND v.version = e.published_version
     CROSS JOIN LATERAL (
       SELECT min(day ->> 'date') AS value FROM jsonb_array_elements(v.config_json -> 'days') day
     ) first_day
     WHERE e.organization_id = $1 AND left(first_day.value, 4) = $2
     ORDER BY "firstDay" DESC, name, e.id`,
    [organizationId, String(priorYear)],
  );
}
