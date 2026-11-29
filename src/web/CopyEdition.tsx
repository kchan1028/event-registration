import { useEffect, useRef, useState } from 'react';
import type { EventConfig } from '../shared/schema';
import { api, type ApiError } from './api';
import { navigate } from './App';
import type { Draft } from './Builder';
import { Field } from './ui';

/**
 * Where a copied event came from and what to review before publishing (product.md "Reusable organizer templates").
 * Season values were copied only as starting values; the list says which ones to set or confirm.
 */
export function CopiedFromChecklist({ config }: { config: EventConfig }) {
  const from = config.event.copiedFrom;
  if (!from) return null;
  return (
    <section className="pending" aria-labelledby="copied-from-heading">
      <h3 id="copied-from-heading">Review this copy before publishing</h3>
      <p className="small">
        {from.template ? `Started from the template “${from.template.name}”, version ${from.template.version}, saved from ` : 'Copied from '}
        {from.eventName}
        {from.version === null ? ' (its unpublished draft)' : ` (published version ${from.version})`} on {new Date(from.copiedAt).toLocaleDateString()}. No riders,
        registrations, payments or signatures were copied.
      </p>
      <ul className="small">
        {from.review.map((item) => <li key={item}>{item}</li>)}
      </ul>
    </section>
  );
}

/** Starts the next edition from this event's published setup (or its saved draft, if never published). */
export function CopyAsNextEdition({ draft }: { draft: Draft }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // False once this section leaves the screen. Coming back later shows a new section, so an answer to an earlier
  // request never moves the organizer.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const copy = async () => {
    setBusy(true);
    setError(null);
    // Open the copy only if the organizer never left this page: still on the same address (checked at once, before
    // the screen catches up with a page change) and still the same section (so leaving and coming back does not
    // count). The copy is saved either way and appears with the organization's events.
    const startedOn = window.location.hash;
    try {
      const created = await api.copyEvent(draft.data.id, name.trim());
      if (!shown.current || window.location.hash !== startedOn) return;
      navigate({ page: 'event', eventId: created.id, view: 'setup' });
    } catch (e) {
      if (!shown.current) return;
      setError((e as ApiError).message);
      setBusy(false);
    }
  };
  return (
    <section className="settings__section">
      <h3>Start the next edition</h3>
      <p className="muted">
        Creates a new unpublished event in this organization with the same days, races, starts, categories, limits and packages. It copies the{' '}
        {draft.data.publishedVersion === null ? 'saved draft' : 'published version'}, not unsaved changes. Riders, registrations, payments and signatures stay
        with this event. Registration windows are cleared, and the new event lists what to review.
      </p>
      <div className="form-row">
        <Field label="Name of the new event">
          {(id) => <input id={id} className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />}
        </Field>
      </div>
      <button type="button" className="btn btn--secondary btn--small" disabled={busy || !name.trim()} onClick={() => void copy()}>
        {busy ? 'Copying…' : 'Copy as next edition'}
      </button>
      {error && <p className="field__error" role="alert">{error}</p>}
    </section>
  );
}
