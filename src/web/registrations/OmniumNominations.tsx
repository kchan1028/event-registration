import { useRef, useState } from 'react';
import { api, type OmniumNomination } from '../api';
import { formatDateTime } from '../format';
import { ReasonForm } from '../ui';
import { useLoad } from '../useLoad';

/**
 * Omnium nominations from package purchases (product.md "Omnium and stage-race setup"). An owner or registration
 * manager accepts or declines each with a reason. A review is its own record: it changes no payment, readiness or
 * entry, and a later entry change only flags the nomination for another look. No points or results are worked out.
 */
export function OmniumNominations({ eventId, refreshKey }: { eventId: string; refreshKey: unknown }) {
  const { data: items, setData: setItems, error } = useLoad(() => api.omniumNominations(eventId), [eventId, refreshKey]);
  // After a review is saved the list is read again. Reviews on different rows can finish in any order, but a read
  // started later sees every review saved before it began, so only the most recently started read is shown.
  const reads = useRef(0);
  // Once the review is saved the form is done, even if reading the list again fails: then the list the save returned
  // is shown, so a retry never records the same review twice.
  const review = async (orderId: string, decision: 'accepted' | 'declined', reason: string) => {
    const saved = await api.reviewOmniumNomination(eventId, orderId, decision, reason);
    const mine = ++reads.current;
    const list = await api.omniumNominations(eventId).catch(() => saved);
    if (mine === reads.current) setItems(list);
  };
  if (!items || items.length === 0) return error ? <p className="alert alert--error">{error}</p> : null;
  const waiting = items.filter((n) => n.needsReview).length;
  return (
    <section className="settings__section" aria-labelledby="omnium-nominations-title">
      <h3 id="omnium-nominations-title">Omnium nominations{waiting > 0 ? ` (${waiting} to review)` : ''}</h3>
      <p className="muted small">
        Riders nominated by buying a package with a podium nomination. Accept or decline each with a reason. This is separate from payment and race
        readiness and changes no entry; no points or results are worked out here.
      </p>
      <ul className="orders">
        {items.map((n) => <NominationRow key={n.orderId} item={n} review={review} />)}
      </ul>
    </section>
  );
}

function NominationRow({ item, review }: { item: OmniumNomination; review: (orderId: string, decision: 'accepted' | 'declined', reason: string) => Promise<void> }) {
  const [mode, setMode] = useState<'none' | 'accepted' | 'declined'>('none');
  const who = `${item.riderName}, order ${item.orderNumber}`;
  const status = !item.review ? 'Awaiting review' : item.review.decision === 'accepted' ? 'Accepted' : 'Declined';
  return (
    <li className="order">
      <div className="order__head">
        <p className="order__name">
          {item.riderName} <span className="muted">· {item.orderNumber} · {item.label}</span>
        </p>
        <span className={`status ${item.review?.decision === 'accepted' ? 'status--confirmed' : 'status--needs_review'}`}>{status}</span>
      </div>
      {!item.entriesActive && (
        <p className={item.needsReview ? 'small text-error' : 'small muted'}>
          A nominated race entry is no longer active.{item.needsReview ? ' Review this nomination again.' : ' Reviewed since that change.'}
        </p>
      )}
      {item.review && (
        <p className="small muted">
          {item.review.decision === 'accepted' ? 'Accepted' : 'Declined'} by {item.review.reviewedBy} on{' '}
          <time dateTime={item.review.reviewedAt}>{formatDateTime(item.review.reviewedAt)}</time>: {item.review.reason}
        </p>
      )}
      {mode === 'none' && (
        <span className="order__entry-actions">
          <button type="button" className="btn btn--secondary btn--small" aria-label={`Accept the nomination for ${who}`} onClick={() => setMode('accepted')}>Accept</button>
          <button type="button" className="btn btn--ghost btn--small" aria-label={`Decline the nomination for ${who}`} onClick={() => setMode('declined')}>Decline</button>
        </span>
      )}
      {mode !== 'none' && (
        <ReasonForm
          variant="inline"
          label={`${mode === 'accepted' ? 'Accept' : 'Decline'} the nomination for ${who}`}
          reasonLabel="Reason"
          placeholder={mode === 'accepted' ? 'For example: entered both races in the masters field' : 'For example: withdrew from the criterium'}
          submitLabel={mode === 'accepted' ? 'Accept nomination' : 'Decline nomination'}
          missing="Write a reason of at least 3 characters."
          onSubmit={async (reason) => {
            await review(item.orderId, mode, reason);
            setMode('none');
          }}
          onCancel={() => setMode('none')}
        />
      )}
      {item.history.length > 1 && (
        <details>
          <summary className="small">Earlier reviews ({item.history.length - 1})</summary>
          <ul className="small">
            {item.history.slice(0, -1).reverse().map((h) => (
              <li key={h.reviewedAt}>
                {h.decision === 'accepted' ? 'Accepted' : 'Declined'} by {h.reviewedBy} on <time dateTime={h.reviewedAt}>{formatDateTime(h.reviewedAt)}</time>: {h.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}
