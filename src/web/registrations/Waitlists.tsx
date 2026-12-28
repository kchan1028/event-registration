import { useEffect, useRef, useState } from 'react';
import { OFFER_HOURS } from '../../shared/waitlist';
import { api, type ApiError, type WaitlistEntryView } from '../api';
import { href } from '../App';
import type { Draft } from '../Builder';
import { formatDateTime } from '../format';
import { useLoad } from '../useLoad';
import { RiderEmailDeliveryPanel } from './RiderEmailDeliveryPanel';

const WL_LABEL: Record<WaitlistEntryView['status'], string> = { waiting: 'Waiting', offered: 'Offer open', expired: 'Offer expired', accepted: 'Registered', removed: 'Removed' };

/** Organizer-managed waitlists: offer freed places in order. The organizer can copy the offer link to the rider. */
/** `onChanged`: called after an offer or removal, so the page can refresh what depends on the waitlist. */
export function Waitlists({ draft, onChanged }: { draft: Draft; onChanged: () => void }) {
  const eventId = draft.data.id;
  const { data, error, setError, reload } = useLoad(() => api.waitlist(eventId), [eventId]);
  const entries = data?.entries ?? null;
  const [confirming, setConfirming] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmBox = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (confirming) confirmBox.current?.focus(); }, [confirming]);
  // Keeping the rider puts focus back on the button that opened the question.
  useEffect(() => {
    if (!returnTo) return;
    document.getElementById(`wl-remove-${returnTo}`)?.focus();
    setReturnTo(null);
  }, [returnTo]);
  // One change at a time, so an offer and a removal cannot cross. The button used may be gone afterwards, so focus moves to the heading.
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reload();
      onChanged();
    } catch (e) {
      setError((e as ApiError).message);
    }
    setBusy(false);
    setConfirming(null);
    heading.current?.focus();
  };
  if (!entries || entries.length === 0) return error ? <p className="alert alert--error">{error}</p> : null;
  const byCat = new Map<string, WaitlistEntryView[]>();
  for (const e of entries) byCat.set(e.categoryId, [...(byCat.get(e.categoryId) ?? []), e]);
  const name = (id: string) => draft.config.categories.find((c) => c.id === id)?.name ?? 'Removed category';
  const link = (token: string) => `${window.location.origin}/${href({ page: 'register', eventId })}?offer=${token}`;
  return (
    <section className="settings__section" aria-labelledby="wl-title">
      <h3 id="wl-title" tabIndex={-1} ref={heading}>Waitlists</h3>
      <p className="muted small">Freed places go to waiting riders first. Offer them in order; an offer holds the place for {OFFER_HOURS} hours. Copy the link to share an offer. If test email is configured, the app also queues the offer for email.</p>
      {error && (
        <p className="alert alert--error" role="alert">
          {error}
        </p>
      )}
      {[...byCat].map(([catId, list]) => (
        <div key={catId}>
          <h4>{name(catId)}</h4>
          <ol className="orders">
            {list.map((w) => (
              <li key={w.id} className="order">
                <div className="order__head">
                  <p className="order__name">
                    {w.position ? `${w.position}. ` : ''}
                    {w.firstName} {w.lastName}
                    <span className="muted"> · {w.email} · racing age {w.racingAge}</span>
                  </p>
                  <span className="status status--muted">{WL_LABEL[w.status]}</span>
                </div>
                {w.status === 'offered' && w.offerToken && (
                  <p className="small">
                    Offer link (until {formatDateTime(w.offerExpiresAt!)}): <code className="code">{link(w.offerToken)}</code>
                  </p>
                )}
                {w.offeredAt && <RiderEmailDeliveryPanel eventId={eventId} recordId={w.id} kind="offer" />}
                <p className="order__entry-actions">
                  {w.status === 'waiting' && (
                    <button className="btn btn--primary btn--small" disabled={busy || confirming === w.id} onClick={() => act(() => api.offerWaitlistPlace(eventId, w.id))}>
                      Offer a place
                    </button>
                  )}
                  {(w.status === 'waiting' || w.status === 'offered' || w.status === 'expired') && confirming !== w.id && (
                    <button id={`wl-remove-${w.id}`} className="btn btn--ghost btn--small" aria-label={`Remove ${w.firstName} ${w.lastName}`} disabled={busy} onClick={() => setConfirming(w.id)}>
                      Remove
                    </button>
                  )}
                </p>
                {confirming === w.id && (
                  <div role="group" aria-label={`Remove ${w.firstName} ${w.lastName} from the waitlist`} tabIndex={-1} ref={confirmBox}>
                    <p className="small">
                      {w.firstName} {w.lastName} loses their place in line{w.status === 'offered' ? ', and the offer link stops working' : ''}. You cannot undo this. To wait again, they join at the end.
                    </p>
                    <p className="order__entry-actions">
                      <button
                        className="btn btn--primary btn--small"
                        disabled={busy}
                        onClick={() => act(() => api.removeFromWaitlist(eventId, w.id))}
                      >
                        Remove from the waitlist
                      </button>
                      <button className="btn btn--ghost btn--small" disabled={busy} onClick={() => { setConfirming(null); setReturnTo(w.id); }}>
                        Keep on the waitlist
                      </button>
                    </p>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </div>
      ))}
    </section>
  );
}
