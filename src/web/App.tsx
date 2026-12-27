import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { SecondFactorNotice } from './SecondFactorNotice';
import { MyRegistrations } from './MyRegistrations';
import { kioskEventId, RequireSignIn, TEST_MODE } from './auth';
import { KioskRegistration } from './KioskRegistration';
import { Builder } from './Builder';
import { CheckIn } from './CheckIn';
import { Home } from './Home';
import { leavesUnsavedWork, openDraft, saveBeforeLeaving } from './leaveGuard';
import { OrderPage, PageNotFound, Register, RegisterIndex } from './Register';
import { RiderTransferRecipient } from './RiderTransferRecipient';
import { Roster } from './Roster';
import { RiderHelpPage } from './RiderHelp';

export type Route =
  | { page: 'home' }
  | { page: 'unknown' }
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
  let parts: string[];
  try {
    parts = hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return { page: 'unknown' }; // A cut-off or mistyped "%" code in the address.
  }
  if (parts[0] === 'register' && parts[1]) return { page: 'register', eventId: parts[1] };
  if (parts[0] === 'register') return { page: 'events' };
  if (parts[0] === 'help') return { page: 'help' };
  if (parts[0] === 'orders' && parts[1]) return { page: 'order', orderId: parts[1] };
  if (parts[0] === 'rider-transfers' && parts[1]) return { page: 'rider-transfer', token: parts[1] };
  if (parts[0] === 'my-registrations') return { page: 'my-registrations' };
  if (parts.length === 0 || (parts[0] === 'events' && !parts[1])) return { page: 'home' };
  if (parts[0] !== 'events') return { page: 'unknown' };
  const eventId = parts[1];
  const view = parts[2];
  if (view === 'check-in') return { page: 'checkin', eventId };
  if (view === 'roster') return { page: 'roster', eventId };
  if (view === 'setup' || view === 'pools' || view === 'publish' || view === 'preview' || view === 'registrations' || view === 'reports' || view === 'import' || view === 'startlists') return { page: 'event', eventId, view };
  return { page: 'event', eventId, view: 'race', raceId: view === 'race' ? (parts[3] ?? null) : null };
}

export function href(route: Route): string {
  if (route.page === 'home' || route.page === 'unknown') return '#/';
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
  unknown: 'Page not found',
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
    // The address of the page on screen, which stays put while a page change waits for an answer.
    let shown = window.location.hash;
    let asking = false;
    const show = () => {
      shown = window.location.hash;
      // Now rather than on the next render, so nothing can be typed between the check for unsaved edits and the change of page.
      flushSync(() => setRoute(parseHash(window.location.hash)));
    };
    /** Whether going to `hash` would drop edits the open event editor has not saved. */
    const leaving = (hash: string) => {
      const next = parseHash(hash);
      return leavesUnsavedWork(next.page === 'event' ? next.eventId : undefined);
    };
    /** Puts the editor's address back after Back or a typed address was refused. It becomes the newest history entry. */
    const stay = () => {
      if (window.location.hash !== shown) window.location.hash = shown;
    };
    // A link is checked before it is followed: following it would drop the pages ahead of this one in the history.
    // Until then its address waits here. The last place asked for wins, whether by link, Back or typed address.
    let link: string | null = null;
    const wanted = () => link ?? window.location.hash;
    /** Saves the open edits, asks if any would still be lost, then goes to the wanted page or stays. */
    const settle = async () => {
      asking = true;
      let tried = openDraft();
      let outcome = await saveBeforeLeaving();
      // An edit made while that save was on its way needs a save of its own. It may also correct what the save was refused for.
      while (outcome !== 'pending' && leaving(wanted()) && (outcome === 'saved' || openDraft() !== tried)) {
        tried = openDraft();
        outcome = await saveBeforeLeaving();
      }
      asking = false;
      const target = wanted();
      link = null;
      if (leaving(target) && !window.confirm(outcome === 'pending'
        ? 'Saving is taking a while, and your latest changes to this event may be lost if you leave now. Leave this page anyway?'
        : 'Your latest changes to this event are not saved. Leave this page and lose them?')) return stay();
      if (target !== window.location.hash) window.location.hash = target;
      show();
    };
    const onClick = (e: MouseEvent) => {
      const anchor = e.target instanceof Element ? e.target.closest('a') : null;
      const hash = anchor?.getAttribute('href');
      if (!anchor || !hash?.startsWith('#') || (anchor.target && anchor.target !== '_self') || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (!leaving(hash)) {
        // A link within the event is the newer choice, even to the page already shown, which changes no address.
        link = null;
        return;
      }
      e.preventDefault();
      link = hash;
      if (!asking) void settle();
    };
    const onHash = () => {
      link = null;
      if (!leaving(window.location.hash)) return show();
      if (!asking) void settle();
    };
    document.addEventListener('click', onClick, true);
    window.addEventListener('hashchange', onHash);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('hashchange', onHash);
    };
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
  if (route.page === 'unknown') return <PageNotFound />;
  return (
    <RequireSignIn>
      <SecondFactorNotice />
      {signedInPage(route)}
    </RequireSignIn>
  );
}

function signedInPage(route: Exclude<Route, { page: 'unknown' } | { page: 'register' } | { page: 'events' } | { page: 'help' }>) {
  if (route.page === 'home') return <Home />;
  if (route.page === 'order') return <OrderPage key={route.orderId} orderId={route.orderId} />;
  if (route.page === 'my-registrations') return <MyRegistrations />;
  if (route.page === 'rider-transfer') return <RiderTransferRecipient key={route.token} token={route.token} />;
  if (route.page === 'checkin') return <CheckIn key={route.eventId} eventId={route.eventId} />;
  if (route.page === 'roster') return <Roster key={route.eventId} eventId={route.eventId} />;
  return <Builder key={route.eventId} route={route} />;
}
