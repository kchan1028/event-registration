import { api, type ApiError, type RiderIdentityOverview } from '../api';
import { useLoad } from '../useLoad';
import { SAME_JUNIOR_NAME } from '../../shared/riderIdentity';

type OrderLabel = RiderIdentityOverview['groups'][number]['orders'][number];
const isUnpaid = (o: OrderLabel) => o.status === 'held' || o.status === 'payment_failed';

/** What to do when the pair is one junior. The advice depends on payment, so the junior keeps a paid place and any race that only one order has. */
function juniorAdvice(orders: OrderLabel[]): string {
  if (orders.every((o) => o.status === 'confirmed')) {
    return 'If this is one junior, withdraw one entry in each category the orders share and settle the refund. The pair leaves this list when no shared category remains. If both orders still have races to keep, link them first. Linking does not remove an entry.';
  }
  if (orders.every(isUnpaid)) {
    return 'If this is one junior, ask the guardians to pay only for the order that has every race to keep; the other ends when its hold expires. If each order has races the other lacks, both need to be paid before you withdraw any duplicate entry. Do not link them yet: a linked rider cannot check in while either order is unpaid.';
  }
  return 'If this is one junior, keep the paid entry. If the unpaid order has other races to keep, it needs to be paid before you withdraw any duplicate entry; otherwise let it end when its hold expires. Do not link them yet: a linked rider cannot check in while either order is unpaid.';
}

/**
 * Rider identity across orders: likely matches are suggested; the organizer confirms each link.
 * Linked orders become one rider at check-in, on start lists, and on the fallback roster.
 */
export function SameRider({ eventId, refreshKey, onChanged }: { eventId: string; refreshKey: unknown; onChanged: () => void }) {
  const { data, setData, error, setError } = useLoad(() => api.riderIdentity(eventId), [eventId, refreshKey]);
  const act = async (fn: () => Promise<RiderIdentityOverview>) => {
    setError(null);
    try {
      setData(await fn());
      onChanged();
    } catch (e) {
      setError((e as ApiError).message);
    }
  };
  if (!data || (data.suggestions.length === 0 && data.groups.length === 0)) return error ? <p className="alert alert--error">{error}</p> : null;
  const who = (o: OrderLabel) => `${o.name}${o.team ? ` · ${o.team}` : ''} · order ${o.orderNumber}${isUnpaid(o) ? ' · not paid' : ''}`;
  return (
    <section className="settings__section" aria-labelledby="same-rider-title">
      <h3 id="same-rider-title">Same rider?</h3>
      <p className="muted small">Orders that may belong to one rider. Linking makes them one rider at check-in (one bib, one check-in), on start lists, and on the roster. Nothing is linked unless you choose to.</p>
      {error && (
        <p className="alert alert--error" role="alert">
          {error}
        </p>
      )}
      {data.suggestions.length > 0 && (
        <ul className="orders">
          {data.suggestions.map((s) => (
            <li key={`${s.a}-${s.b}`} className="order">
              <p className="order__name">{s.reasons.join(' · ')}</p>
              <ul className="small">
                {s.orders.map((o) => (
                  <li key={o.orderId}>{who(o)}</li>
                ))}
              </ul>
              {s.dismissedBefore && <p className="small">These orders were marked as different riders before. They are listed again because a new match appeared.</p>}
              {s.reasons.includes(SAME_JUNIOR_NAME) && (
                <p className="small">Check with both guardians. {juniorAdvice(s.orders)}</p>
              )}
              <p className="order__entry-actions">
                <button className="btn btn--primary btn--small" onClick={() => act(() => api.linkRiders(eventId, s))}>
                  Link as one rider
                </button>
                <button className="btn btn--ghost btn--small" onClick={() => act(() => api.dismissRiderMatch(eventId, s))}>
                  Not the same rider
                </button>
              </p>
            </li>
          ))}
        </ul>
      )}
      {data.groups.length > 0 && (
        <>
          <h4>Linked riders</h4>
          <ul className="orders">
            {data.groups.map((g) => (
              <li key={g.key} className="order">
                <ul className="small">
                  {g.orders.map((o) => (
                    <li key={o.orderId}>{who(o)}</li>
                  ))}
                </ul>
                <p className="order__entry-actions">
                  <button className="btn btn--ghost btn--small" onClick={() => act(() => api.unlinkRider(eventId, g.key))}>
                    Unlink
                  </button>
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
