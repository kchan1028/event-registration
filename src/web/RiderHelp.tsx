import { useRef, useState } from 'react';
import { href } from './App';

type Guide = 'checkout-recovery' | 'race-day-readiness' | 'junior-registration';

function HelpFeedback({ guide }: { guide: Guide }) {
  const submitted = useRef(false);
  const [status, setStatus] = useState<'ready' | 'sending' | 'saved' | 'unknown'>('ready');

  async function submit(helpful: boolean) {
    if (submitted.current) return;
    submitted.current = true;
    setStatus('sending');
    try {
      const response = await fetch('/api/public/rider-help-feedback', {
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guide, helpful }),
      });
      setStatus(response.ok ? 'saved' : 'unknown');
    } catch {
      setStatus('unknown');
    }
  }

  return (
    <div role="group" aria-label="Was this helpful?">
      <p>Was this helpful?</p>
      <div className="form-actions">
        <button className="btn btn--secondary" type="button" disabled={status !== 'ready'} onClick={() => { void submit(true); }}>Yes</button>
        <button className="btn btn--secondary" type="button" disabled={status !== 'ready'} onClick={() => { void submit(false); }}>No</button>
      </div>
      <span role="status">{status === 'sending' ? 'Sending feedback…' : status === 'saved' ? 'Thanks for your feedback.' : status === 'unknown' ? 'Feedback could not be confirmed.' : ''}</span>
    </div>
  );
}

export function CheckoutRecoveryHelp({ onRegistrationsPage = false }: { onRegistrationsPage?: boolean }) {
  return (
    <details className="note small">
      <summary>Help with an interrupted checkout</summary>
      <p>{onRegistrationsPage ? 'Open your registration below to check its status before starting another checkout.' : 'Check the status of your existing registration before starting another one.'}</p>
      <ul>
        <li>If you see <strong>Retry reservation</strong>, use it from the same signed-in account. It checks whether your original request already held places.</li>
        <li>If a payment was declined and the payment button is still available, retry from that order. If payment is still being confirmed, wait for the confirmation screen to update.</li>
        {!onRegistrationsPage && <li>If you left checkout, open <a href="#/my-registrations">My registrations</a> to check the order.</li>}
        <li>If a payment appears to have gone through but your entry is still missing, contact the event organizer before paying again.</li>
      </ul>
      <p>If you need help, use the organizer’s contact details in the event announcement. Share the reservation reference or order number if you have it.</p>
      <HelpFeedback guide="checkout-recovery" />
    </details>
  );
}

export function RaceDayReadinessHelp({ onHelpPage = false }: { onHelpPage?: boolean }) {
  return (
    <details className="note small">
      <summary>Help getting ready for race day</summary>
      <p>Check the readiness list for each entry {onHelpPage ? 'on your registration receipt' : 'on this page'} before you race.</p>
      <ul>
        <li>If your license needs review, bring your license to the registration desk and ask staff to review it.</li>
        <li>If a waiver or guardian signature is missing, ask the organizer how to complete it before check-in.</li>
        <li>Bring the check-in code {onHelpPage ? 'from your receipt' : 'shown above'} so staff can find your registration.</li>
      </ul>
      <p>If you are unsure what to bring, use the organizer’s contact details in the event announcement and include your order number.</p>
      <HelpFeedback guide="race-day-readiness" />
    </details>
  );
}

export function JuniorRegistrationHelp() {
  return (
    <details className="note small">
      <summary>Help registering a junior rider</summary>
      <p>Enter the junior’s rider details. The parent or guardian fills in their own contact details and signs the waiver.</p>
      <ul>
        <li>Use the junior’s name in <strong>Racer details</strong> and the guardian’s name and email in <strong>Parent or guardian</strong>.</li>
        <li>The guardian reads the waiver and any extra race terms, then types their own full name as entered in <strong>Guardian name</strong>.</li>
        <li>After checkout, check the entry on the receipt for <strong>Guardian signature recorded</strong>.</li>
      </ul>
      <p>If you need help, use the organizer’s contact details in the event announcement.</p>
      <HelpFeedback guide="junior-registration" />
    </details>
  );
}

export function RiderHelpPage() {
  return (
    <div className="reg">
      <main className="reg__main reg__main--narrow">
        <a className="link small" href={href({ page: 'events' })}>All events</a>
        <h1 className="done__title">Rider help</h1>
        <CheckoutRecoveryHelp />
        <RaceDayReadinessHelp onHelpPage />
        <JuniorRegistrationHelp />
      </main>
    </div>
  );
}
