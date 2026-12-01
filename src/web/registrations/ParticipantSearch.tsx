import { useState, type FormEvent } from 'react';
import { href } from '../App';
import { api, type ApiError } from '../api';
import { Field } from '../ui';

export function ParticipantSearch({ eventId }: { eventId: string }) {
  const [value, setValue] = useState('');
  const [byTeam, setByTeam] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.searchParticipantOrders>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function search(event: FormEvent) {
    event.preventDefault();
    if (busy || value.trim().length < 3) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(await api.searchParticipantOrders(eventId, byTeam ? { team: value.trim() } : { name: value.trim() }));
    } catch (failure) {
      setError((failure as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="settings__section">
      <summary className="lookup-toggle">Search participants across events</summary>
      <form className="form-row" onSubmit={search}>
        <Field label="Search by">{(id) => (
          <select id={id} className="input" value={byTeam ? 'team' : 'name'} disabled={busy} onChange={(event) => {
            setByTeam(event.target.value === 'team');
            setValue('');
            setResult(null);
            setError('');
          }}>
            <option value="name">Rider name</option>
            <option value="team">Team</option>
          </select>
        )}</Field>
        <Field label={byTeam ? 'Team name' : 'Rider name'} hint="Enter at least three characters. Searches confirmed orders in this organization.">
          {(id, description) => (
            <input id={id} aria-describedby={description} className="input" type="search"
              value={value} onChange={(event) => setValue(event.target.value)} disabled={busy} maxLength={100} />
          )}
        </Field>
        <button className="btn btn--secondary" type="submit" disabled={busy || value.trim().length < 3}>Search participants</button>
      </form>
      {error && <p className="alert alert--error" role="alert">{error}</p>}
      {busy && <p role="status">Searching participants…</p>}
      {result && (
        <>
          <p role="status">{result.more ? `Showing the newest 25 orders. Use more of the ${byTeam ? 'team name' : 'rider name'} to narrow your search.`
            : result.orders.length === 0 ? 'No confirmed orders matched.' : `Found ${result.orders.length} confirmed ${result.orders.length === 1 ? 'order' : 'orders'}.`}</p>
          {result.orders.length > 0 && (
            <ul aria-label="Matching orders" className="order__entries">
              {result.orders.map((order) => (
                <li key={order.orderId}>
                  <strong>{order.riderName}</strong>{order.team && <> · {order.team}</>} · {order.orderNumber} ·{' '}
                  <a href={href({ page: 'event', eventId: order.eventId, view: 'registrations' })}>{order.eventName}</a>
                  {order.eventDemo && <span className="tag tag--demo">Demo</span>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </details>
  );
}
