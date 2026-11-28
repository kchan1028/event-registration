import { useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './auth';
import { useLoad } from './useLoad';

/**
 * Organizer roles need a session with a verified second factor (product.md "Sign-in and account security"). When this
 * session has none, every organizer request is refused, so the page says why and how to fix it before anything fails.
 * Riders and guardians never see it: the server reports it only for an account that holds an organizer role.
 */
export function SecondFactorNotice() {
  const session = useSession();
  // Checked again on every page change, so a role granted or removed during the session shows or hides the notice
  // before an organizer page is refused.
  const [page, setPage] = useState(window.location.hash);
  useEffect(() => {
    const onHash = () => setPage(window.location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const { data } = useLoad(() => api.currentAccount(), [session.signInIdentity, page]);
  if (!data?.secondFactorRequired) return null;
  return (
    <div className="pending" role="status">
      <p>
        <strong>Turn on two-step verification to use your organizer roles.</strong> Organizer pages stay closed until you add an authenticator app to your account as
        two-step verification and sign in again. Your own registrations still work.
      </p>
      <p className="row-actions">
        {session.openAccountSettings && (
          <button type="button" className="btn btn--primary btn--small" onClick={session.openAccountSettings}>
            Turn on two-step verification
          </button>
        )}
        <button type="button" className="btn btn--ghost btn--small" onClick={session.signOut}>
          Sign out to sign in again
        </button>
      </p>
    </div>
  );
}
