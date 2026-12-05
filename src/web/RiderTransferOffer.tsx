import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type RiderTransferStatus } from './api';

export function RiderTransferOfferControl({ orderId }: { orderId: string }) {
  const [status, setStatus] = useState<RiderTransferStatus | null>(null);
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    api.riderTransferStatus(orderId).then((result) => {
      if (active) setStatus(result);
    }).catch((failure: unknown) => {
      if (active && !(failure instanceof ApiError && [403, 404, 409].includes(failure.status))) {
        setError('Transfer options could not load.');
        setReadFailed(true);
      }
    });
    return () => { active = false; };
  }, [orderId]);

  async function refreshStatus() {
    try {
      setStatus(await api.riderTransferStatus(orderId));
      setReadFailed(false);
    } catch {
      setReadFailed(true);
      setError('Transfer options could not load. Try checking the offer again.');
    }
  }

  async function retryStatus() {
    setPending(true);
    setError(null);
    await refreshStatus();
    setPending(false);
  }

  async function updateOffer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!status || pending || readFailed) return;
    setPending(true);
    setError(null);
    try {
      if (status.offer) {
        await api.cancelRiderTransfer(orderId, status.offer.id);
        setStatus(null);
        await refreshStatus();
      } else {
        const offer = await api.offerRiderTransfer(orderId, email);
        setStatus({ offer, canOffer: false, reasons: [] });
        setEmail('');
      }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'The result could not be confirmed.');
      await refreshStatus();
    } finally {
      setPending(false);
    }
  }

  if (!error && !readFailed && (!status || (!status.offer && !status.canOffer))) return null;

  return (
    <section className="receipt" aria-label="Transfer registration">
      <h2>Transfer registration</h2>
      {status && !readFailed && (
        <form onSubmit={(event) => void updateOffer(event)}>
          {status.offer ? (
            <>
              <p role="status">Offer open for {status.offer.recipientEmail}.</p>
              <p>Share this private link with the named rider.</p>
              <input
                className="input"
                aria-label="Private transfer link"
                readOnly
                value={new URL(`#/rider-transfers/${encodeURIComponent(status.offer.token)}`, window.location.href).href}
                onFocus={(event) => event.currentTarget.select()}
              />
              <div className="row-actions">
                <button type="submit" className="btn btn--ghost btn--small" disabled={pending}>Cancel transfer offer</button>
              </div>
            </>
          ) : (
            <>
              <p>The other rider takes over every entry in this registration when they accept.</p>
              <label>
                Email the other rider signs in with
                <input className="input" type="email" value={email} maxLength={254} required onChange={(event) => setEmail(event.target.value)} />
              </label>
              <label className="check">
                <input type="checkbox" required />
                I agree to hand over this registration when the other rider accepts.
              </label>
              <button type="submit" className="btn btn--ghost btn--small" disabled={pending}>Create transfer offer</button>
            </>
          )}
        </form>
      )}
      {error && <p className="small text-error" role="alert">{error}</p>}
      {readFailed && <button type="button" className="btn btn--ghost btn--small" disabled={pending} onClick={() => void retryStatus()}>Check transfer offer again</button>}
    </section>
  );
}
