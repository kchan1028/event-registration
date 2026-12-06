import { href } from './App';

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
