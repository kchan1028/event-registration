import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type ApiError, type OrgTemplate } from './api';
import { navigate } from './App';
import type { Draft } from './Builder';
import { Field } from './ui';

/**
 * Organization templates (product.md "Reusable organizer templates"): save an event's published setup for the
 * organization, and start a new draft from one. A template is a frozen snapshot; saving the same name again adds a
 * new version, so events already made from it never change.
 */
export function SaveAsTemplate({ draft }: { draft: Draft }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const published = draft.data.publishedVersion !== null;
  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const saved = await api.saveTemplate(draft.data.id, name.trim());
      setMessage({ ok: true, text: `Saved “${saved.name}” as version ${saved.version}, from published version ${saved.sourceVersion}.` });
      setName('');
    } catch (e) {
      setMessage({ ok: false, text: (e as ApiError).message });
    }
    setBusy(false);
  };
  return (
    <section className="settings__section">
      <h3>Save as organization template</h3>
      <p className="muted">
        {published
          ? `Saves published version ${draft.data.publishedVersion} for your organization's editors to start new events from. Riders, registrations, payments and signatures are never saved. Saving the same name again adds a new version.`
          : 'Publish the event first. Only a published setup, which has passed review, can be saved as a template.'}
      </p>
      {published && (
        <>
          <div className="form-row">
            <Field label="Template name">{(id) => <input id={id} className="input" value={name} maxLength={80} disabled={busy} onChange={(e) => setName(e.target.value)} />}</Field>
          </div>
          <button type="button" className="btn btn--secondary btn--small" disabled={busy || !name.trim()} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save as template'}
          </button>
        </>
      )}
      <p className={message && !message.ok ? 'field__error' : message ? 'note' : 'sr-only'} role={message && !message.ok ? 'alert' : 'status'}>
        {message?.text ?? ''}
      </p>
    </section>
  );
}

/** Starts a new draft event in the organization from one of its saved templates. */
export function StartFromTemplate({ orgId, onError }: { orgId: string; onError: (m: string) => void }) {
  const [templates, setTemplates] = useState<OrgTemplate[] | null>(null);
  const [open, setOpen] = useState(false);
  const [templateId, setTemplateId] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  // Answers are used only while this form is on screen. Set again on every mount, since development mode mounts twice.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  // Each opening gets a number; a list that arrives after the form was closed or reopened is ignored.
  const opening = useRef(0);
  const openForm = async () => {
    const mine = ++opening.current;
    setOpen(true);
    setTemplates(null);
    try {
      const list = await api.orgTemplates(orgId);
      if (!shown.current || mine !== opening.current) return;
      setTemplates(list);
      setTemplateId(list[0]?.id ?? '');
    } catch (e) {
      if (!shown.current || mine !== opening.current) return;
      onError((e as ApiError).message);
      setOpen(false);
    }
  };
  if (!open) {
    return (
      <button className="btn btn--ghost" onClick={() => void openForm()}>
        New event from a saved template
      </button>
    );
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const ev = await api.eventFromTemplate(orgId, templateId, name.trim());
      if (shown.current) navigate({ page: 'event', eventId: ev.id, view: 'setup' });
    } catch (err) {
      onError((err as ApiError).message);
      setBusy(false);
    }
  }
  return (
    <form className="create-event" onSubmit={submit} aria-labelledby={`from-template-${orgId}`}>
      <h4 id={`from-template-${orgId}`}>New event from a saved template</h4>
      {templates === null ? (
        <p className="muted">Loading templates…</p>
      ) : templates.length === 0 ? (
        <p className="muted">No saved templates yet. Save one from a published event's Event setup.</p>
      ) : (
        <>
          <div className="form-row">
            <Field label="Template">
              {(id) => (
                <select id={id} className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>{`${t.name}, version ${t.version} (${t.season} season)`}</option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Event name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />}</Field>
          </div>
          <p className="muted small">The new draft gets this template's days, races, starts, categories, limits and packages, with registration windows cleared and a list of what to review.</p>
        </>
      )}
      <div className="form-actions">
        {templates !== null && templates.length > 0 && (
          <button className="btn btn--primary" type="submit" disabled={busy || !name.trim() || !templateId}>
            {busy ? 'Creating…' : 'Create draft'}
          </button>
        )}
        {/* A draft being created cannot be called back, so Cancel waits for it. */}
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { opening.current += 1; setOpen(false); }}>
          Cancel
        </button>
      </div>
    </form>
  );
}
