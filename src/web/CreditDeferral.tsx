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
      // No request yet (404) is the normal starting point; other refusals hide the control.
      .catch((e: ApiError) => { if (active) setLoaded(e.status === 404); });
    return () => { active = false; };
  }, [entryId]);

  if (!loaded) return null;
  if (status) {
    return (
      <p className="note small" role="status">
        {status.status === 'requested' && <>You asked to defer {categoryName} as credit. The organizer has not decided yet, and this entry still races until they do.</>}
        {status.status === 'approved' && <>Deferred as credit: {formatDollars(status.entryCents)} toward a later event by this organizer{status.creditExpiresAt ? `, usable until ${formatDate(status.creditExpiresAt)}` : ''}.</>}
        {status.status === 'declined' && <>The organizer declined your request to defer {categoryName} as credit.</>}
      </p>
    );
  }
  // A withdrawn entry only shows the outcome of an earlier request; it cannot start a new one.
  if (!canRequest || amountPaidCents <= 0) return null;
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
      setError((e as ApiError).message);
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
