import { useState } from 'react';
import { formatTime } from '../shared/format';
import { FIELD_LABELS, type StartListDiff } from '../shared/startlist';
import { api, ApiError } from './api';
import type { Draft } from './Builder';
import { formatDateTime } from './format';
import { useLoad } from './useLoad';
import { EmergencyContactLookup } from './EmergencyContact';
import { DownloadLink, Pending } from './ui';

/** Start lists per race, timestamped snapshots, and the sample timer CSV. */
export function StartLists({ draft }: { draft: Draft }) {
  const eventId = draft.data.id;
  const { data, error, setError, reload: load } = useLoad(() => api.startLists(eventId), [eventId]);
  const [raceId, setRaceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const race = data?.races.find((r) => r.raceId === raceId) ?? data?.races[0] ?? null;

  async function snapshot() {
    if (!race) return;
    setBusy(true);
    try {
      const s = await api.snapshotStartList(eventId, race.raceId);
      setNotice(`Saved snapshot v${s.version} of ${race.raceName} with ${s.riders} ${s.riders === 1 ? 'rider' : 'riders'}.`);
      load();
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  // Before the lock, a time trial's riders can move within their start group; the server saves the group's order.
  const canReorder = Boolean(race?.timeTrial && !race.lock);
  async function move(entryId: string, by: -1 | 1) {
    if (!race) return;
    const row = race.rows.find((r) => r.entryId === entryId)!;
    const shown = race.rows.filter((r) => r.startGroupId === row.startGroupId).map((r) => r.entryId);
    const group = [...shown];
    const at = group.indexOf(entryId);
    const to = at + by;
    if (to < 0 || to >= group.length) return;
    [group[at], group[to]] = [group[to], group[at]];
    setBusy(true);
    try {
      await api.setTimeTrialOrder(eventId, race.raceId, row.startGroupId!, group, shown);
      await load();
    } catch (e) {
      setError((e as ApiError).message);
      // Someone else changed the order (or the list): show the current one.
      if ((e as ApiError).status === 409) await load();
    } finally {
      setBusy(false);
    }
  }

  async function lock() {
    if (!race) return;
    setBusy(true);
    try {
      const l = await api.lockStartList(eventId, race.raceId);
      setNotice(`Locked ${race.raceName} at snapshot v${l.version} (${l.riders} ${l.riders === 1 ? 'rider' : 'riders'}). Send that version to the timer; later changes show below as revisions.`);
      load();
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings settings--wide">
      <h2 className="page-title">Start lists and timer export</h2>
      <p className="lede">Confirmed entries per race, in start order, with bibs from check-in. Save a snapshot when you send a list to the timer; later changes show against it.</p>
      <div className="pending-stack">
        <Pending>Sample CSV format for discussion with the timer and officials. It is not an agreed format and has not been round-tripped through timing software.</Pending>
      </div>

      {error && (
        <p className="text-error" role="alert">
          {error}
        </p>
      )}

      {data && race && (
        <>
          {data.races.length > 1 && (
            <div className="segmented sl-races" role="radiogroup" aria-label="Race">
              {data.races.map((r) => (
                <label key={r.raceId} className={`segmented__opt ${r.raceId === race.raceId ? 'is-on' : ''}`}>
                  <input
                    type="radio"
                    name="sl-race"
                    checked={r.raceId === race.raceId}
                    onChange={() => {
                      setRaceId(r.raceId);
                      setNotice(null);
                    }}
                  />
                  {r.raceName}
                </label>
              ))}
            </div>
          )}

          <div className="sl-actions">
            <DownloadLink className="btn btn--primary" href={api.startListCsvUrl(eventId, race.raceId)}>
              Download {race.raceName} CSV
            </DownloadLink>
            <button type="button" className="btn btn--secondary" onClick={snapshot} disabled={busy}>
              Save snapshot
            </button>
            <button type="button" className="btn btn--secondary" onClick={lock} disabled={busy}>
              {race.lock ? 'Lock again at current list' : 'Lock start list'}
            </button>
            {data.races.length > 1 && (
              <DownloadLink className="btn btn--ghost" href={api.startListCsvUrl(eventId, 'all')}>
                All races in one CSV
              </DownloadLink>
            )}
          </div>
          {notice && (
            <p className="small text-ok" role="status">
              {notice}
            </p>
          )}

          {race.lock && (
            <div className="note" role="status">
              <span>
              <strong>Locked</strong> at snapshot v{race.lock.snapshotVersion} on {formatDateTime(race.lock.lockedAt)}.{' '}
              <DownloadLink href={api.startListCsvUrl(eventId, race.raceId, race.lock.snapshotVersion)}>
                Download the locked list
              </DownloadLink>
              . Changes are still allowed; each one appears below as a revision for the timer.
              {race.changesSinceLock && summary(race.changesSinceLock) === 'no changes' && ' No revisions yet.'}
              </span>
            </div>
          )}
          {race.lock && race.changesSinceLock && summary(race.changesSinceLock) !== 'no changes' && (
            <Changes title={`Revisions since the lock (v${race.lock.snapshotVersion})`} diff={race.changesSinceLock} />
          )}
          {race.changesSinceLastSnapshot && race.snapshots[0] && (!race.lock || race.snapshots[0].version !== race.lock.snapshotVersion) && (
            <Changes title={`Changes since snapshot v${race.snapshots[0].version}`} diff={race.changesSinceLastSnapshot} />
          )}

          <h3 className="sl-subhead">
            {race.raceName} · {race.rows.length} {race.rows.length === 1 ? 'rider' : 'riders'}
          </h3>
          {race.timeTrial && race.rows.length > 0 && (
            <p className="muted small">
              {race.lock
                ? 'Time trial: the start order is fixed now that the list is locked. Riders see their locked start times.'
                : 'Time trial: riders start one at a time. Move a rider earlier or later within their start group before you lock; after the lock the order stays fixed.'}
            </p>
          )}
          {race.rows.length === 0 ? (
            <p className="note">No confirmed entries in this race yet.</p>
          ) : (
            <div className="table-wrap" role="region" aria-label={`${race.raceName} start list`} tabIndex={0}>
              <table className="mini-table sl-table">
                <thead>
                  <tr>
                    <th scope="col">Start</th>
                    <th scope="col">Code</th>
                    <th scope="col">Category</th>
                    <th scope="col">Length</th>
                    <th scope="col">Bib</th>
                    <th scope="col">Rider</th>
                    <th scope="col">Team</th>
                    <th scope="col">License</th>
                    <th scope="col">Checked in</th>
                    {canReorder && <th scope="col">Order</th>}
                  </tr>
                </thead>
                <tbody>
                  {race.rows.map((r) => (
                    <tr key={r.entryId}>
                      <td className="sl-num">{formatTime(r.startTime)}</td>
                      <td>
                        <code>{r.classificationCode}</code>
                      </td>
                      <td>{r.categoryName}</td>
                      <td>{r.raceLength}</td>
                      <td className="sl-num">{r.bib ?? <span className="muted">none</span>}</td>
                      <td>
                        {r.lastName}, {r.firstName}
                        <EmergencyContactLookup eventId={eventId} riderName={`${r.firstName} ${r.lastName}`} entryId={r.entryId} />
                      </td>
                      <td>{r.team || <span className="muted">none</span>}</td>
                      <td>{r.licenseStatus === 'reviewed' ? 'Reviewed' : <span className="sl-review">Needs review</span>}</td>
                      <td>{r.checkedIn ? 'Yes' : 'No'}</td>
                      {canReorder && (
                        <td className="sl-order">
                          {(() => {
                            const group = race.rows.filter((x) => x.startGroupId === r.startGroupId);
                            const at = group.findIndex((x) => x.entryId === r.entryId);
                            const who = `${r.firstName} ${r.lastName}`;
                            return (
                              <>
                                <button type="button" className="btn btn--ghost btn--small" disabled={busy || at === 0} aria-label={`Move ${who} earlier`} onClick={() => void move(r.entryId, -1)}>Earlier</button>
                                <button type="button" className="btn btn--ghost btn--small" disabled={busy || at === group.length - 1} aria-label={`Move ${who} later`} onClick={() => void move(r.entryId, 1)}>Later</button>
                              </>
                            );
                          })()}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="sl-subhead">Snapshots</h3>
          {race.snapshots.length === 0 ? (
            <p className="note">No snapshots yet. Save one when you send this list to the timer.</p>
          ) : (
            <ul className="sl-snaps">
              {race.snapshots.map((s) => (
                <li key={s.version}>
                  <div>
                    <strong>v{s.version}</strong> · {formatDateTime(s.createdAt)} · {s.riders} {s.riders === 1 ? 'rider' : 'riders'}
                    <span className="muted small"> · schedule version {s.publishedVersion}</span>
                    {s.changesFromPrevious && <span className="small"> · {summary(s.changesFromPrevious)} from v{s.version - 1}</span>}
                  </div>
                  <DownloadLink className="btn btn--ghost btn--small" href={api.startListCsvUrl(eventId, race.raceId, s.version)}>
                    Download v{s.version}
                  </DownloadLink>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function summary(d: StartListDiff): string {
  const parts = [d.added.length && `${d.added.length} added`, d.removed.length && `${d.removed.length} removed`, d.changed.length && `${d.changed.length} changed`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no changes';
}

function Changes({ title, diff }: { title: string; diff: StartListDiff }) {
  const none = !diff.added.length && !diff.removed.length && !diff.changed.length;
  return (
    <section className={`sl-changes ${none ? 'is-none' : ''}`} aria-label={title}>
      <h3>{title}</h3>
      {none ? (
        <p className="small">No changes. The timer's copy is current.</p>
      ) : (
        <ul>
          {diff.added.map((r) => (
            <li key={`a${r.entryId}`}>
              <strong>Added</strong> {r.firstName} {r.lastName} · {r.classificationCode}
              {r.bib !== null ? ` · bib ${r.bib}` : ''}
            </li>
          ))}
          {diff.removed.map((r) => (
            <li key={`r${r.entryId}`}>
              <strong>Removed</strong> {r.firstName} {r.lastName} · {r.classificationCode}
              {r.bib !== null ? ` · bib ${r.bib}` : ''}
            </li>
          ))}
          {diff.changed.map((c) => (
            <li key={`c${c.after.entryId}`}>
              <strong>Changed</strong> {c.after.firstName} {c.after.lastName}: {c.fields.map((f) => `${FIELD_LABELS[f] ?? f} ${String(c.before[f] ?? 'none')} → ${String(c.after[f] ?? 'none')}`).join('; ')}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
