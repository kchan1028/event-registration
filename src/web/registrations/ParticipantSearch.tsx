import { useState, type FormEvent } from 'react';
import { href } from '../App';
import { api, type ApiError } from '../api';
import { Field } from '../ui';

const searchLabels = { name: 'Rider name', team: 'Team name', eventName: 'Event name', categoryName: 'Category name', orderNumber: 'Order reference', bib: 'Bib number', licenseNumber: 'License number' } as const;

export function ParticipantSearch({ eventId }: { eventId: string }) {
  const [value, setValue] = useState('');
  const [field, setField] = useState<keyof typeof searchLabels>('name');
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.searchParticipantOrders>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const term = value.trim();
  const canSearch = field === 'bib' ? /^\d{1,5}$/.test(term) && Number(term) > 0 : field === 'licenseNumber' ? /[a-z0-9]/i.test(term) : term.length >= 3;

  async function search(event: FormEvent) {
    event.preventDefault();
    if (busy || !canSearch) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const query = field === 'bib' ? { bib: Number(term) } : field === 'licenseNumber' ? { licenseNumber: term }
        : field === 'orderNumber' ? { orderNumber: term } : field === 'eventName' ? { eventName: term }
        : field === 'categoryName' ? { categoryName: term } : field === 'team' ? { team: term } : { name: term };
      setResult(await api.searchParticipantOrders(eventId, query));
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
          <select id={id} className="input" value={field} disabled={busy} onChange={(event) => {
            setField(event.target.value as keyof typeof searchLabels);
            setValue('');
            setResult(null);
            setError('');
          }}>
            <option value="name">Rider name</option>
            <option value="team">Team</option>
            <option value="eventName">Event name</option>
            <option value="categoryName">Category name</option>
            <option value="orderNumber">Order reference</option>
            <option value="bib">Bib number</option>
            <option value="licenseNumber">License number</option>
          </select>
        )}</Field>
        <Field label={searchLabels[field]} hint={field === 'orderNumber'
          ? 'Enter the full reference, including CR- or DEMO-.'
          : field === 'bib' ? 'Enter the exact active bib number.'
          : field === 'licenseNumber' ? 'Enter the full license number.'
          : 'Enter at least three characters. Searches confirmed orders in this organization.'}>
          {(id, description) => (
            <input id={id} aria-describedby={description} className="input" type="search" inputMode={field === 'bib' ? 'numeric' : undefined}
              value={value} onChange={(event) => setValue(event.target.value)} disabled={busy} maxLength={field === 'licenseNumber' ? 30 : 100} />
          )}
        </Field>
        <button className="btn btn--secondary" type="submit" disabled={busy || !canSearch}>Search participants</button>
      </form>
      {error && <p className="alert alert--error" role="alert">{error}</p>}
      {busy && <p role="status">Searching participants…</p>}
      {result && (
        <>
          <p role="status">{result.more ? field === 'bib' || field === 'licenseNumber' ? `Showing the newest 25 orders with this ${searchLabels[field].toLowerCase()}.` : `Showing the newest 25 orders. Use more of the ${searchLabels[field].toLowerCase()} to narrow your search.`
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
