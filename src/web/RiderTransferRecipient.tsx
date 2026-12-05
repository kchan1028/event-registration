import { useEffect, useState, type FormEvent } from 'react';
import { checkExtras } from '../shared/categoryExtras';
import { riderDetailsSchema, waiverAcceptanceSchema } from '../shared/checkout';
import { COLLEGIATE_DIVISIONS, COMPETITION_CLASSES, LICENSE_CATEGORIES, LICENSE_TYPES } from '../shared/schema';
import { api, ApiError, type PublicEvent, type RiderTransferPreview } from './api';
import { useSession } from './auth';

export function RiderTransferRecipient({ token }: { token: string }) {
  const { email, signInIdentity } = useSession();
  return <RecipientOffer key={signInIdentity} token={token} email={email} />;
}

function RecipientOffer({ token, email }: { token: string; email: string | null }) {
  const [load, setLoad] = useState<{ preview: RiderTransferPreview; event: PublicEvent | null } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    async function loadOffer() {
      try {
        const preview = await api.riderTransferPreview(token);
        const event = preview.status === 'open' ? await api.publicEvent(preview.eventId) : null;
        if (event && (event.publishedVersion !== preview.publishedVersion || event.config.registration.waiverVersion !== preview.waiverVersion)) {
          throw new Error('The organizer updated the event. Reload the offer to review the current terms.');
        }
        if (active) setLoad({ preview, event });
      } catch (failure) {
        if (active) setLoadError(failure instanceof Error ? failure.message : 'The offer could not load.');
      }
    }
    void loadOffer();
    return () => { active = false; };
  }, [token, attempt]);

  function reload() {
    setLoad(null);
    setLoadError('');
    setAttempt((value) => value + 1);
  }

  return (
    <main className="reg">
      <section className="receipt" aria-labelledby="transfer-recipient-title">
        <h1 id="transfer-recipient-title">Registration transfer</h1>
        {loadError && <><p role="alert">{loadError}</p><button type="button" className="btn btn--ghost" onClick={reload}>Reload offer</button></>}
        {!load && !loadError && <p role="status">Loading transfer offer…</p>}
        {load && <h2>{load.preview.eventName}</h2>}
        {load && !load.event && <p>This offer is {load.preview.status}. <a href="#/my-registrations">My registrations</a></p>}
        {load?.event && email && <AcceptTransfer token={token} preview={load.preview} event={load.event} email={email} reload={reload} />}
      </section>
    </main>
  );
}

function AcceptTransfer({ token, preview, event, email, reload }: {
  token: string; preview: RiderTransferPreview; event: PublicEvent; email: string; reload: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const config = event.config;
  const categoryIds = preview.categories.map(({ id }) => id);
  const categories = config.categories.filter(({ id }) => categoryIds.includes(id));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '');
    const rider = riderDetailsSchema.safeParse({
      firstName: text('firstName'), lastName: text('lastName'), email, team: text('team'),
      racingAge: Number(text('age')), licenseCategory: text('licenseCategory') || null,
      licenseType: text('licenseType') || null, competitionClass: text('competitionClass') || null,
      collegiateDivision: text('collegiateDivision') || null, licenseNumber: text('licenseNumber'), guardian: null,
      emergencyContact: { name: text('emergencyName'), phone: text('emergencyPhone') },
    });
    const waiver = waiverAcceptanceSchema.safeParse({
      version: preview.waiverVersion, read: form.has('read'), agreed: form.has('agreed'), signatureName: text('signature'), signerRole: 'rider',
    });
    const acceptedTerms = categories.flatMap((category) => category.addendum && form.has(`addendum-${category.id}`)
      ? [{ categoryId: category.id, title: category.addendum.title, text: category.addendum.text }] : []);
    const extras = {
      answers: Object.fromEntries(categories.map((category) => [category.id,
        Object.fromEntries((category.questions ?? []).map(({ id }) => [id, text(`q-${category.id}-${id}`)]))])),
      addenda: acceptedTerms.map(({ categoryId }) => categoryId), acceptedTerms,
    };
    if (!rider.success || !waiver.success) {
      setError((!rider.success ? rider.error : !waiver.success ? waiver.error : null)?.issues[0]?.message ?? 'Check your details.');
      return;
    }
    const problem = checkExtras(config, categoryIds, extras)[0];
    if (problem) { setError(problem.message); return; }

    setBusy(true);
    setError('');
    try {
      const result = await api.acceptRiderTransfer(token, { rider: rider.data, waiver: waiver.data, extras, categoryIds, reviewedVersion: preview.publishedVersion });
      window.location.hash = `#/orders/${encodeURIComponent(result.orderId)}`;
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'Acceptance could not be confirmed. Reload the offer to check its status.');
    } finally {
      setBusy(false);
    }
  }

  if (categories.length === 0 || categories.length !== categoryIds.length) return <p>These entries are unavailable. Contact the organizer.</p>;
  return (
    <form onSubmit={(event) => void submit(event)}>
      <p>Accepting moves these entries to your account without a new charge.</p>
      <ul>{preview.categories.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
      <fieldset className="subfields" disabled={busy}>
        <legend>Your details</legend>
        <p>Signed in as {email}</p>
        <div className="form-row"><TransferInput name="firstName" label="First name" required maxLength={60} /><TransferInput name="lastName" label="Last name" required maxLength={60} /></div>
        <div className="form-row"><TransferInput name="age" label="Racing age" type="number" min={19} max={120} required /><TransferInput name="team" label="Team (optional)" maxLength={80} /></div>
        <div className="form-row"><TransferSelect name="licenseCategory" label="License category" values={LICENSE_CATEGORIES} /><TransferSelect name="licenseType" label="License type" values={LICENSE_TYPES} /></div>
        <div className="form-row"><TransferSelect name="competitionClass" label="Competition class" values={COMPETITION_CLASSES} /><TransferSelect name="collegiateDivision" label="Collegiate division" values={COLLEGIATE_DIVISIONS} /></div>
        <TransferInput name="licenseNumber" label="License number (optional)" maxLength={30} />
        <div className="form-row"><TransferInput name="emergencyName" label="Emergency contact name" required maxLength={120} /><TransferInput name="emergencyPhone" label="Emergency contact phone" type="tel" required maxLength={24} /></div>
      </fieldset>
      <fieldset className="subfields" disabled={busy}>
        <legend>Waiver and race terms</legend>
        <div className="waiver" tabIndex={0} aria-label="Waiver text">{config.registration.waiverText || 'The organizer has not added waiver text.'}</div>
        <label className="check"><input type="checkbox" name="read" required /> I have read the whole waiver.</label>
        <label className="check"><input type="checkbox" name="agreed" required /> I agree to the waiver.</label>
        {categories.map((category) => (
          <div key={category.id}>
            {(category.questions ?? []).map((question) => question.options.length
              ? <TransferSelect key={question.id} name={`q-${category.id}-${question.id}`} label={`${category.name} · ${question.label}`} values={question.options} required={question.required} />
              : <TransferInput key={question.id} name={`q-${category.id}-${question.id}`} label={`${category.name} · ${question.label}`} maxLength={500} required={question.required} />)}
            {category.addendum && <>
              <h3>{category.name} · {category.addendum.title}</h3>
              <div className="waiver" tabIndex={0} aria-label={category.addendum.title}>{category.addendum.text}</div>
              <label className="check"><input type="checkbox" name={`addendum-${category.id}`} required /> I agree to the additional waiver for {category.name}.</label>
            </>}
          </div>
        ))}
        <TransferInput name="signature" label="Type your full name to sign" required maxLength={120} />
      </fieldset>
      {error && <p role="alert" className="text-error">{error}</p>}
      <div className="row-actions">
        <button className="btn btn--primary" disabled={busy} type="submit">{busy ? 'Accepting…' : 'Accept registration transfer'}</button>
        {error && <button className="btn btn--ghost" disabled={busy} type="button" onClick={reload}>Reload offer</button>}
      </div>
    </form>
  );
}

function TransferInput({ label, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <label>{label}<input className="input" {...props} /></label>;
}

function TransferSelect({ name, label, values, required }: { name: string; label: string; values: readonly string[]; required?: boolean }) {
  return <label>{label}<select className="input" name={name} required={required}>
    <option value="">{required ? 'Choose…' : 'Not specified'}</option>
    {values.map((value) => <option key={value} value={value}>{value === 'one_day' ? 'One-day' : value}</option>)}
  </select></label>;
}
