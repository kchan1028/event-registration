import { useEffect, useRef, useState } from 'react';
import type { BulkWithdrawalPreview, BulkWithdrawalResult } from '../../server/withdrawalRequests';
import { formatDollars } from '../../shared/format';
import { api, type ApiError, type WithdrawalPolicyPreview, type WithdrawalRequest } from '../api';
import { formatDateTime } from '../format';
import { ReasonForm } from '../ui';
import { RiderEmailDeliveryPanel } from './RiderEmailDeliveryPanel';
import { moveTargetLabel } from '../WithdrawalRequest';
import { useLoad } from '../useLoad';

/** For a category change: the target's price when the rider asked and who owes the difference. Nothing is charged here. */
function differenceAtRequest(p: WithdrawalPolicyPreview): string {
  const t = p.transfer!;
  const d = t.differenceCents;
  const owed = d > 0 ? `${formatDollars(d)} owed by the rider` : d < 0 ? `${formatDollars(-d)} due to the rider` : 'no difference';
  return `Paid ${formatDollars(p.amountPaidCents)}. On ${p.onDate}, ${moveTargetLabel(t)} cost ${formatDollars(t.newPriceCents)}: ${owed}.`;
}

/** What the accepted policy said the rider would get back when they asked, in the organizer's words. */
export function policyAtRequest(p: WithdrawalPolicyPreview): string {
  if (p.transfer) return differenceAtRequest(p);
  const paid = formatDollars(p.amountPaidCents);
  const e = p.entitlement;
  if (!e) return `Paid ${paid}. No automatic refund amount applies to this order.`;
  if (e.amountCents === 0) return `Paid ${paid}. The policy returned nothing on ${p.onDate}.`;
  const as = e.returnAs === 'cash' ? 'a refund' : e.returnAs === 'credit' ? 'credit' : 'a refund or credit, the rider’s choice';
  return `Paid ${paid}. On ${p.onDate} the policy returned ${formatDollars(e.amountCents)} (${e.percent}%) as ${as}.`;
}

/**
 * Riders' requests to withdraw a paid entry. Approving runs the usual withdrawal; it never refunds,
 * so any refund the policy allows is sent separately from the order's refunds.
 */
export function WithdrawalRequests({ eventId, refreshKey, onChanged }: { eventId: string; refreshKey: unknown; onChanged: () => unknown }) {
  const { data: items, setData: setItems, error, reload } = useLoad(() => api.withdrawalRequests(eventId), [eventId, refreshKey]);
  if (!items || items.length === 0) return error ? <p className="alert alert--error">{error}</p> : null;
  const open = items.filter((i) => i.status === 'open');
  const done = items.filter((i) => i.status !== 'open');
  const decided = async (updated: WithdrawalRequest) => {
    setItems((list) => list?.map((i) => (i.id === updated.id ? updated : i)) ?? list);
    await reload();
    await onChanged();
  };
  return (
    <section className="settings__section" aria-labelledby="withdrawal-requests-title">
      <h3 id="withdrawal-requests-title">Withdrawal requests{open.length > 0 ? ` (${open.length})` : ''}</h3>
      <p className="muted small">Riders who asked to withdraw a paid entry or move it to another category. Approving runs the withdrawal or the move; it never charges or refunds. Send any refund from the order’s refunds.</p>
      {open.length === 0 && <p className="note note--ok">No requests are waiting.</p>}
      <BulkWithdrawalApproval key={eventId} eventId={eventId} items={open.filter((item) => item.kind === 'withdraw')}
        onChanged={async () => { await reload(); await onChanged(); }} />
      <ul className="orders">
        {open.map((i) => <RequestRow key={i.id} eventId={eventId} item={i} onDecided={decided} />)}
      </ul>
      {done.length > 0 && (
        <details>
          <summary className="small">Decided ({done.length})</summary>
          <ul className="small">
            {done.map((i) => (
              <li key={i.id}>
                {i.riderName} · {i.policy.categoryName}: {i.kind === 'transfer'
                  ? (i.status === 'approved' ? `Moved to ${i.policy.transfer ? moveTargetLabel(i.policy.transfer) : 'another category'}` : `Declined move to ${i.policy.transfer ? moveTargetLabel(i.policy.transfer) : 'another category'}: ${i.decisionReason}`)
                  : (i.status === 'approved' ? 'Withdrawn' : `Declined: ${i.decisionReason}`)}
                {/* The rider is emailed about a decline; approvals use the entry change email on the order. */}
                {i.status === 'declined' && <RiderEmailDeliveryPanel eventId={eventId} recordId={i.id} kind="decline" />}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function BulkWithdrawalApproval({ eventId, items, onChanged }: { eventId: string; items: WithdrawalRequest[]; onChanged: () => Promise<void> }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<BulkWithdrawalPreview[] | null>(null);
  const [results, setResults] = useState<BulkWithdrawalResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviewTarget = useRef<HTMLDivElement>(null);
  const resultTarget = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) {
      (results ? resultTarget : reviewTarget).current?.focus();
    }
  }, [preview, results]);
  const currentSelection = items.filter((item) => selected.includes(item.id)).map((item) => item.id);
  const ready = preview?.filter((row) => 'fingerprint' in row) ?? [];
  const label = (id: string) => {
    const row = preview?.find((item) => item.id === id);
    const request = row && 'request' in row ? row.request : items.find((item) => item.id === id);
    return request ? `${request.riderName}, ${request.policy.categoryName}` : id;
  };

  async function review() {
    setBusy(true);
    setError(null);
    try {
      setPreview(await api.previewBulkWithdrawals(eventId, currentSelection));
      setResults(null);
    } catch (err) {
      setError((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      setResults(await api.approveBulkWithdrawals(eventId, ready.map(({ id, fingerprint }) => ({ id, fingerprint }))));
      setSelected([]);
      await onChanged();
    } catch (err) {
      setError((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  if (!items.length && !preview) return null;
  return (
    <details>
      <summary>Approve withdrawals together</summary>
      {!preview && (
        <fieldset className="subfields" disabled={busy}>
          <legend>Select withdrawal requests</legend>
          {items.map((item) => (
            <label className="check" key={item.id}>
              <input type="checkbox" checked={currentSelection.includes(item.id)}
                disabled={!currentSelection.includes(item.id) && currentSelection.length >= 50}
                onChange={(event) => setSelected(event.target.checked ? [...currentSelection, item.id] : currentSelection.filter((id) => id !== item.id))} />
              {label(item.id)}
            </label>
          ))}
          <button type="button" className="btn btn--small" disabled={!currentSelection.length} onClick={() => void review()}>
            {busy ? 'Loading preview…' : 'Preview selected withdrawals'}
          </button>
        </fieldset>
      )}
      {preview && !results && (
        <div ref={reviewTarget} tabIndex={-1} role="region" aria-label="Withdrawal approval preview">
          <p className="small" role="status">Approval withdraws the entry and releases its place. Refunds are handled separately.</p>
          <ul className="small">
            {preview.map((row) => (
              <li key={row.id}>
                {label(row.id)}. {'error' in row ? row.error : <>Ready to withdraw. {row.request.reason} {policyAtRequest(row.policy)}</>}
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn--small" disabled={!ready.length || busy} onClick={() => void approve()}>
            {busy ? 'Approving…' : `Approve ${ready.length} ${ready.length === 1 ? 'withdrawal' : 'withdrawals'}`}
          </button>
        </div>
      )}
      {results && (
        <ul ref={resultTarget} tabIndex={-1} aria-label="Withdrawal approval results" aria-live="polite" className="small">
          {results.map((row) => <li key={row.id}>{label(row.id)}. {'error' in row ? row.error : 'Withdrawn.'}</li>)}
        </ul>
      )}
      {preview && <button type="button" className="btn btn--ghost btn--small" disabled={busy}
        onClick={() => { setPreview(null); setResults(null); setError(null); }}>Back to selection</button>}
      {error && <p role="alert" className="text-error small">{error}</p>}
    </details>
  );
}

function RequestRow({ eventId, item, onDecided }: { eventId: string; item: WithdrawalRequest; onDecided: (r: WithdrawalRequest) => Promise<void> }) {
  const [mode, setMode] = useState<'none' | 'approve' | 'decline'>('none');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const who = `${item.riderName}, ${item.policy.categoryName}`;
  const to = item.kind === 'transfer' ? (item.policy.transfer ? moveTargetLabel(item.policy.transfer) : 'another category') : null;
  // The action named on every control, so an organizer never confirms a withdrawal for a move or the reverse.
  const action = to ? `move to ${to}` : 'withdrawal';
  const approve = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onDecided(await api.approveWithdrawalRequest(eventId, item.id));
    } catch (e) {
      setErr((e as ApiError).message);
      setBusy(false);
    }
  };
  return (
    <li className="order">
      <div className="order__head">
        <p className="order__name">
          {item.riderName} <span className="muted">· {item.policy.categoryName} · asked <time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time></span>
        </p>
        <span className="status status--needs_review">{to ? `Move to ${to}` : 'Withdraw'} · waiting</span>
      </div>
      <p className="small">Reason: {item.reason}</p>
      <p className="small muted">{policyAtRequest(item.policy)}</p>
      {mode === 'none' && (
        <span className="order__entry-actions">
          <button type="button" className="btn btn--secondary btn--small" aria-label={`Approve ${action} for ${who}`} onClick={() => setMode('approve')}>Approve</button>
          <button type="button" className="btn btn--ghost btn--small" aria-label={`Decline ${action} for ${who}`} onClick={() => setMode('decline')}>Decline</button>
        </span>
      )}
      {mode === 'approve' && (
        <div className="review-form" role="group" aria-label={`Confirm ${action} for ${who}`}>
          <span className="small">{to ? `This moves the entry to ${to} now. The difference is recorded; nothing is charged or refunded.` : 'This withdraws the entry now. No refund is sent.'}</span>
          <button type="button" className="btn btn--primary btn--small" disabled={busy} onClick={() => void approve()}>{busy ? (to ? 'Moving…' : 'Withdrawing…') : (to ? 'Move entry' : 'Withdraw entry')}</button>
          {/* Once sent, the server may still withdraw the entry, so the approval cannot be cancelled from here. */}
          <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => { setMode('none'); setErr(null); }}>Cancel</button>
          {err && <span className="text-error small" role="alert">{err}</span>}
        </div>
      )}
      {mode === 'decline' && (
        <ReasonForm
          variant="inline"
          label={`Decline ${action} for ${who}`}
          reasonLabel="Why the entry stays"
          placeholder="Reason, for example: withdrawals closed after the start list was sent"
          submitLabel="Decline request"
          missing="Write why the entry stays."
          onSubmit={async (reason) => onDecided(await api.declineWithdrawalRequest(eventId, item.id, reason))}
          onCancel={() => setMode('none')}
        />
      )}
    </li>
  );
}
