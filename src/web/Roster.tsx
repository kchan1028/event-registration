import { useEffect, useState } from 'react';
import { formatDate, formatTime } from '../shared/format';
import { buildRoster, type RosterRow } from '../shared/roster';
import { api, ApiError, type CheckInList } from './api';
import { href } from './App';
import { formatDateTime } from './format';
import { Icon } from './ui';

/**
 * Printable race-day fallback roster and exception checklist, one race day per
 * printed section. For when check-in cannot be restored quickly; it is a
 * snapshot, so each day shows its timestamp and recording limits. No contact, license, or payment details.
 */
export function Roster({ eventId }: { eventId: string }) {
  const [days, setDays] = useState<CheckInList[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [printedAt] = useState(() => new Date());

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const first = await api.checkInList(eventId, null, '');
        const rest = await Promise.all(first.days.filter((d) => d.id !== first.dayId).map((d) => api.checkInList(eventId, d.id, '')));
        const all = [first, ...rest].sort((a, b) => first.days.findIndex((d) => d.id === a.dayId) - first.days.findIndex((d) => d.id === b.dayId));
        if (live) setDays(all);
      } catch (e) {
        if (live) setError((e as ApiError).message);
      }
    })();
    return () => {
      live = false;
    };
  }, [eventId]);

  const stamp = formatDateTime(printedAt);

  return (
    <main className="roster">
      <header className="roster__bar no-print">
        <a className="btn btn--ghost btn--small" href={href({ page: 'checkin', eventId })}>
          <Icon name="arrow-left" /> Check-in
        </a>
        <p className="roster__bar-note">Print this before race morning and keep it at the registration desk. It shows the list as of {stamp}.</p>
        <button type="button" className="btn btn--primary btn--small" onClick={() => window.print()} disabled={!days}>
          Print roster
        </button>
      </header>

      {error && (
        <p className="ci__error" role="alert">
          {error}
        </p>
      )}
      {!days && !error && <div className="skeleton skeleton--page" />}

      {days?.map((d, i) => {
        const day = d.days.find((x) => x.id === d.dayId);
        const roster = buildRoster(d.riders);
        const title = `${d.eventName} · ${day ? formatDate(day.date) : 'Race day'}`;
        return (
          <section key={d.dayId} className={`roster__day ${i > 0 ? 'roster__day--break' : ''}`} aria-label={`Roster for ${day?.label ?? 'race day'}`}>
            <header className="roster__head">
              <h1>{title}</h1>
              <p className="roster__stamp">
                Fallback roster printed {stamp}. Changes after this time are not shown.
              </p>
              <p className="roster__hint">
                <strong>Reference only.</strong> This snapshot does not authorize offline registration, payment, waiver clearance or check-in.
                Paper bib issuance requires an approved event contingency and never applies to cancelled races. Without one, pause issuance and contact the registration lead.
                After service returns, the lead must reconcile notes with current records before normal issuance resumes.
              </p>
              {(d.cancellation.eventCancelled || d.cancellation.dayCancelled || d.cancellation.races.length > 0) && <section className="roster__cancellation" aria-label={`Cancellation notice for ${day?.label ?? d.dayId}`}>
                <h2>{d.cancellation.eventCancelled ? 'Event cancelled' : d.cancellation.dayCancelled ? 'Race day cancelled' : 'Cancelled races on this day'}</h2>
                {d.cancellation.races.length > 0 && <ul>{d.cancellation.races.map((r) => <li key={r.id}>{r.name}: cancelled</li>)}</ul>}
                <p>Do not issue bibs or clear riders for cancelled races. This notice reflects the records loaded for this day; later changes are not shown. It does not confirm refunds or other financial settlement.</p>
              </section>}
              {d.isDemo && <p className="roster__demo">Example data: fictional riders.</p>}
              <p className="roster__counts">
                {roster.counts.riders} riders · {roster.counts.checkedIn} checked in · {roster.counts.ready} ready · {roster.counts.blocked} not ready
              </p>
            </header>

            {roster.rows.length === 0 ? (
              <p>No registered riders for this day.</p>
            ) : (
              <>
              <h2 className="sr-only roster__phone-only">Riders</h2>
              <ul className="roster__cards roster__phone-only" role="list" aria-label={`Riders, ${day?.label ?? 'race day'}`}>
                {roster.rows.map((r) => (
                  <li key={r.orderId}>
                    <h3 className="roster__rider-name">{r.name}</h3>
                    <dl className="roster__rider-meta">
                      <div className="roster__rider-wide"><dt>Snapshot status</dt><dd><Status row={r} /></dd></div>
                      <div><dt>Recorded bib</dt><dd>{r.bib ?? 'Not assigned'}</dd></div>
                      <div><dt>Racing age</dt><dd>{r.racingAge}</dd></div>
                      <div className="roster__rider-wide"><dt>Team</dt><dd>{r.team || 'No team'}</dd></div>
                      <div className="roster__rider-wide"><dt>Races</dt><dd><RosterRaces entries={r.entries} /></dd></div>
                      {r.blockers.length > 0 && <div className="roster__rider-wide"><dt>Next step</dt><dd><RosterActions blockers={r.blockers} /></dd></div>}
                    </dl>
                  </li>
                ))}
              </ul>
              <div className="roster__scroll" role="region" aria-label={`Riders, ${day?.label ?? 'race day'}`} tabIndex={0}>
              <table className="roster__table">
                <thead>
                  <tr>
                    <th scope="col">Rider</th>
                    <th scope="col">Team</th>
                    <th scope="col" className="roster__num">Age</th>
                    <th scope="col">Races</th>
                    <th scope="col">Snapshot status</th>
                    <th scope="col" className="roster__bib">Recorded bib</th>
                  </tr>
                </thead>
                <tbody>
                  {roster.rows.map((r) => (
                    <tr key={r.orderId} className={r.status === 'blocked' ? 'is-blocked' : undefined}>
                      <td className="roster__name">{r.name}</td>
                      <td>{r.team || '·'}</td>
                      <td className="roster__num">{r.racingAge}</td>
                      <td>
                        <RosterRaces entries={r.entries} />
                      </td>
                      <td>
                        <Status row={r} />
                      </td>
                      <td className="roster__bib">{r.bib ?? 'Not assigned'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              </>
            )}

            <div className="roster__table-only">
            <h2 className="roster__sub">Exception checklist</h2>
            {roster.exceptions.length === 0 ? (
              <p>No riders are blocked for this day.</p>
            ) : (
              <>
                <p className="roster__hint">Do not issue a bib while requirements remain unresolved. Send these riders to the registration desk for review by the registration lead; notes on this sheet do not clear requirements.</p>
                <table className="roster__table">
                  <thead>
                    <tr>
                      <th scope="col">Rider</th>
                      <th scope="col">What is missing</th>
                      <th scope="col">What to do</th>
                      <th scope="col" className="roster__resolve">Lead review notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {roster.exceptions.map((r) => (
                      <tr key={r.orderId}>
                        <td className="roster__name">{r.name}</td>
                        <td>{r.blockers.map((b) => b.label).join('; ')}</td>
                        <td><RosterActions blockers={r.blockers} /></td>
                        <td className="roster__resolve" />
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            </div>

            <h2 className="roster__sub roster__table-only">Riders not on this list</h2>
            <p className="roster__hint roster__table-only">Send riders to the registration lead. Record lookup questions only; adding a name to the printed sheet does not create an entry, reserve capacity or authorize a bib.</p>
            <h2 className="roster__sub roster__phone-only">Rider not shown?</h2>
            <p className="roster__hint roster__phone-only">Ask the registration lead to check the current record. Notes do not clear requirements, create an entry, reserve capacity or authorize a bib.</p>
            <table className="roster__table roster__table--blank roster__table-only">
              <thead>
                <tr>
                  <th scope="col">Rider</th>
                  <th scope="col">Race</th>
                  <th scope="col">Question for registration lead</th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: 6 }, (_, k) => (
                  <tr key={k}>
                    <td />
                    <td />
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
    </main>
  );
}

function RosterRaces({ entries }: { entries: RosterRow['entries'] }) {
  return <>{entries.map((e) => (
    <span key={e.code} className="roster__race">
      {formatTime(e.startTime)} <code>{e.code}</code> {e.categoryName}
    </span>
  ))}</>;
}

function RosterActions({ blockers }: { blockers: RosterRow['blockers'] }) {
  return <>{[...new Set(blockers.map((b) => b.action))].join(' ')}</>;
}

function Status({ row }: { row: RosterRow }) {
  if (row.status === 'checked_in') return <>Checked in</>;
  if (row.status === 'ready') return <>Ready</>;
  return (
    <strong className="roster__blocked">
      NOT READY: {row.blockers.map((b) => b.label).join('; ')}. Do not issue a bib.
    </strong>
  );
}
