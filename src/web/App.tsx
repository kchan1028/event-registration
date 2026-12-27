import { useEffect, useState } from 'react';
import { SecondFactorNotice } from './SecondFactorNotice';
import { MyRegistrations } from './MyRegistrations';
import { kioskEventId, RequireSignIn, TEST_MODE } from './auth';
import { KioskRegistration } from './KioskRegistration';
import { Builder } from './Builder';
import { CheckIn } from './CheckIn';
import { Home } from './Home';
import { historyPosition, leavesUnsavedWork, saveBeforeLeaving } from './leaveGuard';
import { OrderPage, Register, RegisterIndex } from './Register';
import { RiderTransferRecipient } from './RiderTransferRecipient';
import { Roster } from './Roster';
import { RiderHelpPage } from './RiderHelp';

export type Route =
  | { page: 'home' }
  | { page: 'register'; eventId: string }
  | { page: 'events' }
  | { page: 'help' }
  | { page: 'order'; orderId: string }
  | { page: 'my-registrations' }
  | { page: 'rider-transfer'; token: string }
  | { page: 'checkin'; eventId: string }
  | { page: 'roster'; eventId: string }
  | { page: 'event'; eventId: string; view: 'race'; raceId: string | null }
  | { page: 'event'; eventId: string; view: 'setup' | 'pools' | 'publish' | 'preview' | 'registrations' | 'reports' | 'import' | 'startlists' };

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'register' && parts[1]) return { page: 'register', eventId: parts[1] };
  if (parts[0] === 'register') return { page: 'events' };
  if (parts[0] === 'help') return { page: 'help' };
  if (parts[0] === 'orders' && parts[1]) return { page: 'order', orderId: parts[1] };
  if (parts[0] === 'rider-transfers' && parts[1]) return { page: 'rider-transfer', token: parts[1] };
  if (parts[0] === 'my-registrations') return { page: 'my-registrations' };
  if (parts[0] !== 'events' || !parts[1]) return { page: 'home' };
  const eventId = parts[1];
  const view = parts[2];
  if (view === 'check-in') return { page: 'checkin', eventId };
  if (view === 'roster') return { page: 'roster', eventId };
  if (view === 'setup' || view === 'pools' || view === 'publish' || view === 'preview' || view === 'registrations' || view === 'reports' || view === 'import' || view === 'startlists') return { page: 'event', eventId, view };
  return { page: 'event', eventId, view: 'race', raceId: view === 'race' ? (parts[3] ?? null) : null };
}

export function href(route: Route): string {
  if (route.page === 'home') return '#/';
  if (route.page === 'register') return `#/register/${route.eventId}`;
  if (route.page === 'events') return '#/register';
  if (route.page === 'help') return '#/help';
  if (route.page === 'order') return `#/orders/${route.orderId}`;
  if (route.page === 'my-registrations') return '#/my-registrations';
  if (route.page === 'rider-transfer') return `#/rider-transfers/${encodeURIComponent(route.token)}`;
  if (route.page === 'checkin') return `#/events/${route.eventId}/check-in`;
  if (route.page === 'roster') return `#/events/${route.eventId}/roster`;
  if (route.view === 'race') return `#/events/${route.eventId}${route.raceId ? `/race/${route.raceId}` : ''}`;
  return `#/events/${route.eventId}/${route.view}`;
}

export function navigate(route: Route): void {
  window.location.hash = href(route);
}

const pageTitles = {
  home: 'Organizer workspace',
  register: 'Race registration',
  events: 'Find a race',
  help: 'Rider help',
  order: 'Registration confirmation',
  'my-registrations': 'My registrations',
  'rider-transfer': 'Registration transfer',
  checkin: 'Check-in',
  roster: 'Fallback roster',
};

const organizerTitles = {
  race: 'Category builder',
  setup: 'Event setup',
  pools: 'Capacity pools',
  publish: 'Publish event',
  preview: 'Registration preview',
  registrations: 'Registrations',
  reports: 'Reports',
  import: 'Import categories',
  startlists: 'Start lists',
};

export function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    let { position } = historyPosition(null);
    // The history entry of the page on screen, which stays put while a page change waits for an answer.
    let shown = { position, hash: window.location.hash, replaced: false };
    let asking = false;
    const show = () => {
      shown = { position, hash: window.location.hash, replaced: false };
      setRoute(parseHash(window.location.hash));
    };
    /** Whether the page now in the address bar would drop edits the open event editor has not saved. */
    const leaving = () => {
      const next = parseHash(window.location.hash);
      return leavesUnsavedWork(next.page === 'event' ? next.eventId : undefined);
    };
    const onHash = async () => {
      const entry = historyPosition(position);
      position = entry.position;
      if (entry.added && position <= shown.position) shown.replaced = true;
      if (asking) return;
      if (!leaving()) return show();
      asking = true;
      const outcome = await saveBeforeLeaving();
      asking = false;
      const question = outcome === 'pending'
        ? 'Your latest changes to this event are still being saved, and may not finish. Leave this page anyway?'
        : 'Your latest changes to this event are not saved. Leave this page and lose them?';
      if (outcome === 'saved' || !leaving() || window.confirm(question)) return show();
      // Stay: step back to the editor's own history entry, so Back and Forward still work as before.
      // Going back and then following a link while the save was pending drops that entry, so it gets a new one.
      if (shown.replaced) window.location.hash = shown.hash;
      else window.history.go(shown.position - position);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const kiosk = kioskEventId();
  const title = kiosk !== null
    ? TEST_MODE && kiosk ? 'Test registration kiosk' : 'Test kiosk unavailable'
    : route.page === 'event' ? organizerTitles[route.view] : pageTitles[route.page];
  const eventId = 'eventId' in route ? route.eventId : undefined;
  useEffect(() => {
    document.title = `${title} | CycleReg`;
  }, [title, eventId]);

  if (kiosk !== null) return TEST_MODE && kiosk
    ? <KioskRegistration key={kiosk} eventId={kiosk} />
    : <main className="state-page"><h1>Test kiosk unavailable</h1><p>Ask staff for the public registration address.</p></main>;

  // The open event list and rider event pages are public; Register asks riders to sign in before checkout.
  if (route.page === 'register') return <Register key={route.eventId} eventId={route.eventId} />;
  if (route.page === 'events') return <RegisterIndex />;
  if (route.page === 'help') return <RiderHelpPage />;
  return (
    <RequireSignIn>
      <SecondFactorNotice />
      {signedInPage(route)}
    </RequireSignIn>
  );
}

function signedInPage(route: Exclude<Route, { page: 'register' } | { page: 'events' } | { page: 'help' }>) {
  if (route.page === 'home') return <Home />;
  if (route.page === 'order') return <OrderPage key={route.orderId} orderId={route.orderId} />;
  if (route.page === 'my-registrations') return <MyRegistrations />;
  if (route.page === 'rider-transfer') return <RiderTransferRecipient key={route.token} token={route.token} />;
  if (route.page === 'checkin') return <CheckIn key={route.eventId} eventId={route.eventId} />;
  if (route.page === 'roster') return <Roster key={route.eventId} eventId={route.eventId} />;
  return <Builder key={route.eventId} route={route} />;
}
