import { useEffect, useRef, useState } from 'react';
import { href } from './App';
import { api, type ApiError, type WaitlistPlace } from './api';
import { formatDateTime } from './format';

/**
 * The waitlist places the signed-in account holds, each with its position or open offer and a way to give it up.
 * `onLeft` runs after a place is given up, once this list may already be empty, so the page can move focus and reload.
 */
export function WaitlistPlaces({ places, showEvent = false, onLeft }: { places: WaitlistPlace[]; showEvent?: boolean; onLeft: () => void }) {
  return (
    <ul className={showEvent ? 'orders' : 'waitlist-places'} aria-label="Your waitlist places">
      {places.map((place) => <Place key={place.id} place={place} showEvent={showEvent} onLeft={onLeft} />)}
    </ul>
  );
}

function Place({ place, showEvent, onLeft }: { place: WaitlistPlace; showEvent: boolean; onLeft: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const question = useRef<HTMLDivElement>(null);
  const leaveButton = useRef<HTMLButtonElement>(null);
  const kept = useRef(false);
  useEffect(() => {
    if (asking) question.current?.focus();
    else if (kept.current) leaveButton.current?.focus();
    kept.current = false;
  }, [asking]);
  const rider = `${place.firstName} ${place.lastName}`;
  const offered = place.status === 'offered';
  // The page can stay open past the deadline, so the offer ends here too.
  const hasEnded = () => offered && Date.now() >= new Date(place.offerExpiresAt!).getTime();
  const [ended, setEnded] = useState(hasEnded);
  useEffect(() => {
    setEnded(hasEnded());
    const timer = offered ? window.setInterval(() => setEnded(hasEnded()), 1000) : undefined;
    return () => window.clearInterval(timer);
  }, [offered, place.offerExpiresAt]);
  const leave = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.leaveWaitlist(place.id);
      onLeft();
    } catch (e) {
      setError((e as ApiError).message);
      setBusy(false);
    }
  };
  return (
    <li className="waitlist-place">
      <div className="waitlist-place__who">
        <span className="my-reg__event">{showEvent ? place.eventName : rider}</span>
        {showEvent && <span className="muted small">{rider} · {place.categoryName}</span>}
      </div>
      <span className={`status status--${offered && !ended ? 'eligible' : 'muted'}`}>
        {ended ? `Offer ended ${formatDateTime(place.offerExpiresAt!)}` : offered ? `Place offered until ${formatDateTime(place.offerExpiresAt!)}` : `Number ${place.position} on the waitlist`}
      </span>
      {!asking && !ended && (
        <div className="order__entry-actions">
          {offered && <a className="btn btn--primary btn--small" href={`${href({ page: 'register', eventId: place.eventId })}?offer=${place.offerToken}`}>Register {place.firstName}</a>}
          <button ref={leaveButton} type="button" className="btn btn--ghost btn--small" aria-label={`Leave the waitlist: ${rider}, ${place.categoryName}`} onClick={() => setAsking(true)}>
            Leave the waitlist
          </button>
        </div>
      )}
      {asking && !ended && (
        <div className="waitlist-place__ask" role="group" aria-label={`Leave the waitlist: ${rider}, ${place.categoryName}`} tabIndex={-1} ref={question}>
          <p className="small">
            {offered ? `${place.firstName} gives up the offered place, and it can go to the next rider.` : `${place.firstName} loses this place in line.`} You cannot undo this. To wait again, join at the end.
          </p>
          {error && <p className="text-error small" role="alert">{error}</p>}
          <div className="order__entry-actions">
            <button type="button" className="btn btn--primary btn--small" disabled={busy} onClick={leave}>{busy ? 'Leaving…' : 'Leave the waitlist'}</button>
            <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => { kept.current = true; setError(null); setAsking(false); }}>Keep this place</button>
          </div>
        </div>
      )}
    </li>
  );
}
