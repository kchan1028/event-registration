import { useState } from 'react';
import { formatDate } from '../../shared/format';
import { api } from '../api';
import { Field } from '../ui';
import { useLoad } from '../useLoad';

function Comparison({ eventId, priorId }: { eventId: string; priorId: string }) {
  const { data, error } = useLoad(() => api.registrationPace(eventId, priorId), [eventId, priorId]);
  if (error) return <p role="alert" className="alert alert--error">{error}</p>;
  if (!data) return <p role="status">Loading registration pace…</p>;

  const current = new Map(data.current.days.map((day) => [day.dayOffset, day.cumulativeConfirmedOrders]));
  const prior = new Map(data.prior.days.map((day) => [day.dayOffset, day.cumulativeConfirmedOrders]));
  const offsets = [...new Set([...current.keys(), ...prior.keys()])].sort((a, b) => a - b);
  let currentTotal = 0;
  let priorTotal = 0;
  return (
    <>
      <p className="muted small">As of <time dateTime={data.generatedAt}>{new Date(data.generatedAt).toLocaleString()}</time>.</p>
      <p className="muted small">Totals count confirmed orders, including orders later withdrawn or refunded. Day 0 is the first race day of each event.</p>
      {!offsets.length ? <p>No confirmed orders in either event.</p> : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Registration pace comparison">
          <table className="table">
            <caption>Confirmed orders through each day</caption>
            <thead><tr>
              <th scope="col">Day relative to event</th>
              <th scope="col">{data.current.name}{data.current.demo ? ' (demo)' : ''}</th>
              <th scope="col">{data.prior.name}{data.prior.demo ? ' (demo)' : ''}</th>
            </tr></thead>
            <tbody>{offsets.map((day) => {
              currentTotal = current.get(day) ?? currentTotal;
              priorTotal = prior.get(day) ?? priorTotal;
              return <tr key={day}><th scope="row">{day}</th><td>{day > data.current.asOfDayOffset ? 'Upcoming' : currentTotal}</td><td>{day > data.prior.asOfDayOffset ? 'Upcoming' : priorTotal}</td></tr>;
            })}</tbody>
          </table>
        </div>
      )}
    </>
  );
}

function PaceOptions({ eventId }: { eventId: string }) {
  const { data: options, error } = useLoad(() => api.registrationPaceOptions(eventId), [eventId]);
  const [priorId, setPriorId] = useState('');
  if (error) return <p role="alert" className="alert alert--error">{error}</p>;
  if (!options) return <p role="status">Loading comparison events…</p>;
  if (options.length === 0) return <p>No published events from last year in this organization.</p>;
  return (
    <>
      <Field label="Compare with last year">{(id) => (
        <select id={id} className="input" value={priorId} onChange={(event) => setPriorId(event.target.value)}>
          <option value="">Choose an event</option>
          {options.map((event) => (
            <option key={event.id} value={event.id}>{event.name} · {formatDate(event.firstDay)}{event.demo ? ' (demo)' : ''}</option>
          ))}
        </select>
      )}</Field>
      {priorId && <Comparison key={priorId} eventId={eventId} priorId={priorId} />}
    </>
  );
}

export function RegistrationPace({ eventId }: { eventId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="settings__section" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="lookup-toggle">Registration pace</summary>
      {open && <PaceOptions eventId={eventId} />}
    </details>
  );
}
