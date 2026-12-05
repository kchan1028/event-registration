import { can, type Role } from '../shared/roles';
import { FinanceDownloads } from './registrations/FinanceDownloads';
import { RegistrationPace } from './registrations/RegistrationPace';
import { Summary } from './registrations/Summary';

export function Reports({ eventId, published, roles }: { eventId: string; published: boolean; roles: readonly Role[] }) {
  return (
    <div className="settings settings--wide">
      <h2 className="page-title">Reports</h2>
      {published ? (
        <>
          <Summary eventId={eventId} refreshKey={null} />
          <RegistrationPace eventId={eventId} />
          {can(roles, 'export.ledger') && <FinanceDownloads eventId={eventId} />}
        </>
      ) : (
        <p className="note">Reports are available after the event is published.</p>
      )}
    </div>
  );
}
