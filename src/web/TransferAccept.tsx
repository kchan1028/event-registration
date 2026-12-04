import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatDate } from '../shared/format';
import { COLLEGIATE_DIVISIONS, COMPETITION_CLASSES, LICENSE_CATEGORIES, LICENSE_TYPES, type EventConfig } from '../shared/schema';
import { api, ApiError, type TransferOfferView, type TransferStatus } from './api';
import { href, navigate } from './App';
import { useSession } from './auth';
import { Field } from './ui';

/**
 * The recipient's side of a rider transfer (product.md, Rider transfer to another person): the person the rider named
 * signs in, gives their own details, accepts each category's terms and signs the waiver, then takes over the
 * registration. Nothing is charged; the server rechecks everything under the event lock.
 */
export function TransferAccept({ token }: { token: string }) {
  const session = useSession();
  const [view, setView] = useState<TransferOfferView | null>(null);
  const [config, setConfig] = useState<EventConfig | null>(null);
  // The publication whose waiver, questions and addenda this page shows; acceptance names it.
  const [shownVersion, setShownVersion] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    firstName: '', lastName: '', phone: '', team: '', licenseNumber: '', racingAge: '',
    licenseCategory: '', licenseType: '', competitionClass: '', collegiateDivision: '',
    contactName: '', contactPhone: '', signatureName: '', agreed: false,
  });
  const [answers, setAnswers] = useState<Record<string, Record<string, string>>>({});
  const [addenda, setAddenda] = useState<string[]>([]);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  useEffect(() => {
    let active = true;
    setLoadError(null);
    setLoading(true);
    api.transferOffer(token)
      .then(async (offer) => {
        const event = offer.status === 'open' ? await api.publicEvent(offer.eventId) : null;
        if (!active) return;
        // The offer and the terms must come from one publication; a republish in between reads both again.
        if (event && event.publishedVersion !== offer.publishedVersion) {
          if (reload < 3) setReload((n) => n + 1);
          else setLoadError('The organizer is updating this event. Reload the page in a moment.');
          return;
        }
        setView(offer);
        setConfig(event?.config ?? null);
        setLoading(false);
        setShownVersion((previous) => {
          // New terms need a fresh signature: consent given to other text does not carry over.
          if (previous !== null && event && event.publishedVersion !== previous) {
            setForm((f) => ({ ...f, agreed: false, signatureName: '' }));
            setAddenda([]);
            setAnswers({}); // a question may have changed under the same ID
          }
          return event?.publishedVersion ?? null;
        });
      })
      .catch((e: ApiError) => { if (active) { setLoadError(e.message); setLoading(false); } });
    return () => { active = false; };
  }, [token, reload]);

  if (loadError) return <main className="state-page"><h1>Transfer offer</h1><p role="alert">{loadError}</p></main>;
  if (!view) return <main className="state-page"><p role="status">Loading the transfer offer…</p></main>;
  if (view.status !== 'open' || !config) {
    const why = view.status === 'accepted' ? 'This transfer was already accepted.' : view.status === 'expired' ? 'This transfer offer expired.' : 'This transfer offer was withdrawn.';
    return (
      <main className="state-page">
        <h1>Transfer offer</h1>
        <p role="status">{why} Ask the rider to send a new one if you still want the place.</p>
        <p><a href={href({ page: 'my-registrations' })}>My registrations</a></p>
      </main>
    );
  }

  const categories = view.categories.map((c) => config.categories.find((x) => x.id === c.id)).filter((c): c is NonNullable<typeof c> => !!c);
  const setAnswer = (catId: string, qId: string, value: string) => setAnswers((a) => ({ ...a, [catId]: { ...(a[catId] ?? {}), [qId]: value } }));
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const rider = {
        firstName: form.firstName, lastName: form.lastName, email: session.email ?? '', phone: form.phone, team: form.team,
        racingAge: form.racingAge === '' ? null : Number(form.racingAge),
        licenseCategory: form.licenseCategory || null, licenseType: form.licenseType || null,
        competitionClass: form.competitionClass || null, collegiateDivision: form.collegiateDivision || null,
        licenseNumber: form.licenseNumber, demoRiderId: null,
        emergencyContact: { name: form.contactName, phone: form.contactPhone }, guardian: null,
      };
      const acceptedTerms = categories.filter((c) => c.addendum && addenda.includes(c.id)).map((c) => ({ categoryId: c.id, title: c.addendum!.title, text: c.addendum!.text }));
      const done = await api.acceptTransfer(token, {
        rider,
        waiver: { version: config.registration.waiverVersion, read: true, agreed: form.agreed, signatureName: form.signatureName, signerRole: 'rider' },
        extras: { answers, addenda, acceptedTerms },
        categoryIds: view.categories.map((c) => c.id),
        reviewedVersion: shownVersion,
      });
      navigate({ page: 'order', orderId: done.orderId });
    } catch (e) {
      const failure = e as ApiError;
      setError(failure.message);
      // The event or races changed since this page loaded: show the current offer to review again.
      if (failure.status === 409) setReload((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  const select = (id: string, value: string, onChange: (v: string) => void, options: [string, string][]) => (
    <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
    </select>
  );

  return (
    <main className="reg">
      <h1>Take over a registration</h1>
      <p>
        A rider is transferring their paid registration for <strong>{view.eventName}</strong> to you. There is no fee and nothing is charged.
        The offer is open until {formatDate(view.expiresAt.slice(0, 10))} UTC.
      </p>
      <ul aria-label="Races on this registration">{categories.map((c) => <li key={c.id}>{c.name}</li>)}</ul>
      <form className="reg__form" onSubmit={(e) => { e.preventDefault(); void accept(); }}>
        <h2>Your details</h2>
        <p className="muted small">Signed in as {session.email}. That is the rider email on the registration.</p>
        <Field label="First name (required)">{(id) => <input id={id} className="input" value={form.firstName} onChange={(e) => set({ firstName: e.target.value })} />}</Field>
        <Field label="Last name (required)">{(id) => <input id={id} className="input" value={form.lastName} onChange={(e) => set({ lastName: e.target.value })} />}</Field>
        <Field label="Racing age (required)" hint="Your age on December 31 of the race year.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={form.racingAge} onChange={(e) => set({ racingAge: e.target.value.replace(/\D/g, '') })} />}
        </Field>
        <Field label="License category">{(id) => select(id, form.licenseCategory, (v) => set({ licenseCategory: v }), [['', 'No license'], ...LICENSE_CATEGORIES.map((c): [string, string] => [c, c === 'PRO' ? 'Pro' : `Cat ${c}`])])}</Field>
        <Field label="License type">{(id) => select(id, form.licenseType, (v) => set({ licenseType: v }), [['', 'Not known'], ...LICENSE_TYPES.map((t): [string, string] => [t, t === 'annual' ? 'Annual' : 'One-day'])])}</Field>
        <Field label="Competition class">{(id) => select(id, form.competitionClass, (v) => set({ competitionClass: v }), [['', 'Not given'], ...COMPETITION_CLASSES.map((c): [string, string] => [c, c === 'women' ? 'Women' : c === 'men' ? 'Men' : 'Other'])])}</Field>
        <Field label="Collegiate division">{(id) => select(id, form.collegiateDivision, (v) => set({ collegiateDivision: v }), [['', 'Not collegiate'], ...COLLEGIATE_DIVISIONS.map((c): [string, string] => [c, `Division ${c}`])])}</Field>
        <Field label="License number (optional)" hint="Not checked against USA Cycling.">{(id, d) => <input id={id} aria-describedby={d} className="input" value={form.licenseNumber} onChange={(e) => set({ licenseNumber: e.target.value })} />}</Field>
        <Field label="Phone (optional)">{(id) => <input id={id} className="input" inputMode="tel" value={form.phone} onChange={(e) => set({ phone: e.target.value })} />}</Field>
        <Field label="Team (optional)">{(id) => <input id={id} className="input" value={form.team} onChange={(e) => set({ team: e.target.value })} />}</Field>
        <h3>Emergency contact</h3>
        <Field label="Contact name">{(id) => <input id={id} className="input" value={form.contactName} onChange={(e) => set({ contactName: e.target.value })} />}</Field>
        <Field label="Contact phone" hint="10 digits.">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="tel" value={form.contactPhone} onChange={(e) => set({ contactPhone: e.target.value })} />}</Field>

        {categories.flatMap((cat) => (cat.questions ?? []).map((q) => (
          <Field key={`${cat.id}-${q.id}`} label={`${cat.name}: ${q.label}${q.required ? ' (required)' : ' (optional)'}`}>
            {(id) => q.options.length > 0
              ? select(id, answers[cat.id]?.[q.id] ?? '', (v) => setAnswer(cat.id, q.id, v), [['', 'Choose one'], ...q.options.map((o): [string, string] => [o, o])])
              : <input id={id} className="input" value={answers[cat.id]?.[q.id] ?? ''} onChange={(e) => setAnswer(cat.id, q.id, e.target.value)} />}
          </Field>
        )))}

        {categories.filter((c) => c.addendum).map((cat) => (
          <div key={cat.id} className="note small">
            <p><strong>{cat.addendum!.title}</strong> ({cat.name})</p>
            <p>{cat.addendum!.text}</p>
            <label>
              <input type="checkbox" checked={addenda.includes(cat.id)} onChange={(e) => setAddenda((a) => e.target.checked ? [...a, cat.id] : a.filter((x) => x !== cat.id))} />{' '}
              I accept {cat.addendum!.title}.
            </label>
          </div>
        ))}

        <h2>Waiver</h2>
        <div className="note small">{config.registration.waiverText}</div>
        <label>
          <input type="checkbox" checked={form.agreed} onChange={(e) => set({ agreed: e.target.checked })} />{' '}
          I have read and agree to the waiver.
        </label>
        <Field label="Type your full name to sign">{(id) => <input id={id} className="input" value={form.signatureName} onChange={(e) => set({ signatureName: e.target.value })} />}</Field>

        {error && <p className="text-error" role="alert">{error}</p>}
        {/* While the current terms are reloading (after a refusal), accepting would send the old ones. */}
        <button type="submit" className="btn btn--primary" disabled={busy || loading || !form.agreed}>
          {busy ? 'Taking over…' : 'Take over this registration'}
        </button>
      </form>
    </main>
  );
}

/**
 * The managing rider's side, on the receipt: name the other rider's email, confirm the handover, and share the private
 * link (shown here; the server also stores it for the recipient). Hidden unless the server says an offer could be made.
 */
export function TransferOfferControl({ orderId }: { orderId: string }) {
  const [status, setStatus] = useState<TransferStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  // Each read and each action takes a number; only the newest one may change what is shown.
  const latest = useRef(0);
  const refresh = () => {
    const mine = ++latest.current;
    return api.transferStatus(orderId)
      .then((s) => {
        if (mine !== latest.current) return;
        setStatus(s);
        setReadFailed(false);
        // An offer saved by a create whose answer was lost: show it instead of the form.
        if (s.offer) setOpen(false);
      })
      .catch(() => { if (mine === latest.current) setReadFailed(true); });
  };
  const retry = readFailed ? (
    <p className="small" role="alert">
      Could not check this registration's transfer status.{' '}
      <button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()}>Try again</button>
    </p>
  ) : null;
  const withRetry = (body: ReactNode) => <>{body}{retry}</>;
  useEffect(() => { void refresh(); }, [orderId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A failed read always offers a retry; the state the last action returned stays on screen beside it.
  if (!status) return retry;
  if (status.offer) {
    const link = `${window.location.origin}${window.location.pathname}${href({ page: 'transfer', token: status.offer.token })}`;
    const cancel = async () => {
      setBusy(true);
      setError(null);
      try {
        await api.cancelTransfer(orderId, status.offer!.id);
        // Withdrawn: stop showing the link at once (overriding any read still in flight), then read whether a new offer can be made.
        latest.current++;
        setStatus({ ...status, offer: null, canOffer: false });
        void refresh();
      } catch (e) {
        setError((e as ApiError).message);
        // The withdrawal may have happened even though its answer was lost: read the current state.
        void refresh();
      } finally { setBusy(false); }
    };
    return withRetry(
      <div className="note small" role="group" aria-label="Transfer offer">
        <p>
          You offered this registration to <strong>{status.offer.recipientEmail}</strong> until {formatDate(status.offer.expiresAt.slice(0, 10))} UTC.
          Send them this private link; they sign in with that email to take it over.
        </p>
        <p><input className="input" readOnly aria-label="Private transfer link" value={link} onFocus={(e) => e.currentTarget.select()} /></p>
        {error && <p className="text-error" role="alert">{error}</p>}
        <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void cancel()}>Withdraw offer</button>
      </div>,
    );
  }
  if (!status.canOffer) return withRetry(<span hidden data-rider-transfer="unavailable" />);
  if (!open) return withRetry(<button type="button" className="btn btn--ghost btn--small" onClick={() => { setConfirmed(false); setError(null); setOpen(true); }}>Transfer to another rider</button>);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const offer = await api.offerTransfer(orderId, email);
      // Show the saved offer and its link from this response; a read still in flight cannot replace it.
      latest.current++;
      setStatus({ offer, canOffer: false, reasons: [] });
      setOpen(false);
      setConfirmed(false);
      void refresh();
    } catch (e) {
      setError((e as ApiError).message);
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="note small" aria-label="Transfer to another rider" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <p>
        The other rider takes over this whole registration with their own details and a new waiver. There is no fee, and no price difference is
        charged or refunded. Any refund stays with the original payment, and this registration can no longer be turned into credit.
      </p>
      <Field label="Their email (the one they sign in with)">{(id) => <input id={id} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
      <label>
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{' '}
        I understand they take over this registration and I lose it once they accept.
      </label>
      {error && <p className="text-error" role="alert">{error}</p>}
      {retry}
      <span className="order__entry-actions">
        <button type="submit" className="btn btn--primary btn--small" disabled={!confirmed || busy || !email.trim()}>{busy ? 'Sending…' : 'Create transfer link'}</button>
        <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => { setOpen(false); setConfirmed(false); setError(null); }}>Cancel</button>
      </span>
    </form>
  );
}
