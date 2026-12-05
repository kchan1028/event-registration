import { useState, type FormEvent } from 'react';
import { api, type AdultReportingLinkPreview } from '../api';

export function AdultReportingLinks({ eventId, onChanged }: { eventId: string; onChanged: () => void }) {
  const [orderNumbers, setOrderNumbers] = useState<[string, string]>(['', '']);
  const [preview, setPreview] = useState<AdultReportingLinkPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (!preview) {
        setPreview(await api.previewAdultReportingLink(eventId, orderNumbers));
      } else {
        const result = await api.changeAdultReportingLink(eventId, orderNumbers, preview.review, preview.linked ? 'unlink' : 'link');
        setPreview(null);
        setMessage(result.linked ? 'Riders linked for reporting.' : 'Reporting link removed.');
        onChanged();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The reporting link could not be saved.');
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings__section" aria-labelledby="adult-reporting-links-title">
      <h3 id="adult-reporting-links-title">Duplicate adult riders</h3>
      <p className="small">Link two adult rider accounts for organization reports. Each rider keeps their orders, payment records, and race-day details.</p>
      <form onSubmit={(event) => void submit(event)}>
        <div className="form-row">
          {([0, 1] as const).map((index) => (
            <label key={index}>
              {index === 0 ? 'First order reference' : 'Second order reference'}
              <input className="input" value={orderNumbers[index]} required maxLength={13} disabled={busy} onChange={(event) => {
                const value = event.currentTarget.value;
                setOrderNumbers(([first, second]) => index === 0 ? [value, second] : [first, value]);
                setPreview(null);
                setMessage('');
                setError('');
              }} />
            </label>
          ))}
        </div>
        {preview && (
          <ul aria-label="Reviewed riders">
            {preview.riders.map((rider) => <li key={rider.orderNumber}>{rider.riderName} · {rider.eventName} · {rider.orderNumber}</li>)}
          </ul>
        )}
        <button className="btn btn--secondary btn--small" type="submit" disabled={busy}>
          {preview ? preview.linked ? 'Remove reporting link' : 'Confirm reporting link' : 'Review rider records'}
        </button>
        {message && <p role="status">{message}</p>}
        {error && <p role="alert" className="text-error">{error}</p>}
      </form>
    </section>
  );
}
