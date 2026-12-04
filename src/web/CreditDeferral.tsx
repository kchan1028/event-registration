import { useEffect, useState } from 'react';
import { formatDate, formatDollars } from '../shared/format';
import { api, ApiError, type CreditDeferralStatus } from './api';

/**
 * A fictional rider asks to defer one paid, standalone entry as credit (project-owner terms, December 4, 2026): the
 * credit equals what they paid for the entry, can be spent at this organizer's later events, expires 12 months after
 * the organizer approves, and reserves no place. The rider must tick that acknowledgement; the organizer decides.
 */
export function CreditDeferralControl({ entryId, categoryName, amountPaidCents, canRequest }: { entryId: string; categoryName: string; amountPaidCents: number; canRequest: boolean }) {
  const [status, setStatus] = useState<CreditDeferralStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api.creditDeferralStatus(entryId)
      .then((s) => { if (active) { setStatus(s); setLoaded(true); } })
      // A failed or refused read hides the control; the receipt never offers an action it cannot confirm.
      .catch(() => undefined);
    return () => { active = false; };
  }, [entryId]);

  if (!loaded || !status) return null;
  if (status.status !== 'none') {
    return (
      <p className="note small" role="status">
        {status.status === 'requested' && <>You asked to defer {categoryName} as credit. The organizer has not decided yet{canRequest ? ', and this entry still races until they do' : ''}.</>}
        {status.status === 'approved' && <>Deferred as credit: {formatDollars(status.entryCents)} toward a later event by this organizer{status.creditExpiresAt ? `, usable until ${formatDate(status.creditExpiresAt.slice(0, 10))} UTC` : ''}.</>}
        {status.status === 'declined' && <>The organizer declined your request to defer {categoryName} as credit.</>}
      </p>
    );
  }
  // Offer the action only when the server says submission would succeed; a withdrawn entry only shows earlier outcomes.
  // The empty marker records that eligibility loaded, so an absent button is a decision, not a page still loading.
  if (!canRequest || !status.eligible || amountPaidCents <= 0) {
    return error ? <p className="small text-error" role="alert" data-credit-deferral="unavailable">{error}</p> : <span hidden data-credit-deferral="unavailable" />;
  }
  if (!open) {
    return (
      <button type="button" className="btn btn--ghost btn--small" aria-label={`Ask to defer ${categoryName} as credit`} onClick={() => setOpen(true)}>
        Defer as credit
      </button>
    );
  }
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const sent = await api.requestCreditDeferral(entryId, amountPaidCents);
      // The request is saved: show it as waiting from this response, then refresh quietly if the read works.
      setStatus({ id: sent.id, status: 'requested', entryCents: sent.entryCents, requestedAt: new Date().toISOString(), decisionAt: null, creditId: null, creditExpiresAt: null });
      api.creditDeferralStatus(entryId).then(setStatus).catch(() => undefined);
    } catch (e) {
      // The request may have been saved even though its response was lost: show any saved request instead of an error.
      const fresh = await api.creditDeferralStatus(entryId).catch(() => null);
      if (fresh && fresh.status !== 'none') setStatus(fresh);
      else {
        // A now-ineligible entry (for example, checked in meanwhile) stops offering the request; the error says why.
        if (fresh && !fresh.eligible) setStatus(fresh);
        setError((e as ApiError).message);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="note small" role="group" aria-label={`Defer ${categoryName} as credit`}>
      <p>
        <strong>{categoryName}.</strong> If the organizer approves, this entry is withdrawn and you receive {formatDollars(amountPaidCents)} in credit
        (what you paid for this entry) toward a later event by this organizer. The credit expires 12 months after approval.
      </p>
      <label>
        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />{' '}
        I understand this credit does not reserve a place in a later event.
      </label>
      {error && <p className="text-error" role="alert">{error}</p>}
      <span className="order__entry-actions">
        <button type="button" className="btn btn--primary btn--small" disabled={!acknowledged || busy} onClick={() => void send()}>
          {busy ? 'Sending…' : 'Send request'}
        </button>
        <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => { setOpen(false); setAcknowledged(false); setError(null); }}>
          Cancel
        </button>
      </span>
    </div>
  );
}
