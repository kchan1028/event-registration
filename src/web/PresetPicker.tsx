import { useState } from 'react';
import { applyPresets, categoryPresets, previewPresets, PRESET_SOURCE, type StartChoice } from '../shared/categoryPresets';
import type { Draft } from './Builder';
import { Field } from './ui';

/**
 * Adds categories from the preset library to one race (product.md "Reusable organizer templates"). The organizer picks
 * presets, chooses separate starts or one shared start, and sees what will be added and what is already in the race
 * before anything changes. Added categories are marked for review, which blocks publishing until confirmed.
 */
export function PresetPicker({ draft, raceId, onClose }: { draft: Draft; raceId: string; onClose: (added: number) => void }) {
  const presets = categoryPresets();
  const groups = [...new Set(presets.map((p) => p.group))];
  const [keys, setKeys] = useState<string[]>([]);
  const [shared, setShared] = useState(false);
  const [startName, setStartName] = useState('');
  const preview = previewPresets(draft.config, raceId, keys);
  const toggle = (key: string, on: boolean) => setKeys((k) => (on ? [...k, key] : k.filter((x) => x !== key)));
  const ready = preview.added.length > 0 && (!shared || startName.trim() !== '');
  const add = () => {
    const start: StartChoice = shared ? { kind: 'shared', name: startName.trim() } : { kind: 'separate' };
    draft.update((c) => applyPresets(c, raceId, keys, start).config);
    onClose(preview.added.length);
  };
  return (
    <section className="preset-picker" aria-labelledby="preset-picker-title">
      <h4 id="preset-picker-title">Add categories from presets</h4>
      <p className="muted small">
        From the {PRESET_SOURCE.label} ({PRESET_SOURCE.season} season). Added categories have no price, field limit or registration window yet, and each is
        marked for review: confirm who can enter and the details for this event before publishing.
      </p>
      <div className="preset-picker__groups">
        {groups.map((g) => (
          <fieldset key={g} className="preset-picker__group">
            <legend className="small">{g}</legend>
            {presets.filter((p) => p.group === g).map((p) => (
              <label key={p.key} className="check small">
                <input type="checkbox" checked={keys.includes(p.key)} onChange={(e) => toggle(p.key, e.target.checked)} />
                {p.name}
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      <fieldset className="preset-picker__group">
        <legend className="small">Starts</legend>
        <label className="check small">
          <input type="radio" name={`preset-start-${raceId}`} checked={!shared} onChange={() => setShared(false)} />
          Each category in its own start
        </label>
        <label className="check small">
          <input type="radio" name={`preset-start-${raceId}`} checked={shared} onChange={() => setShared(true)} />
          One shared start, each category scored separately
        </label>
        {shared && (
          <Field label="Shared start name">{(id) => <input id={id} className="input" value={startName} maxLength={80} onChange={(e) => setStartName(e.target.value)} />}</Field>
        )}
      </fieldset>
      <div role="status" className="small">
        {keys.length === 0 ? 'Choose one or more presets.' : `Adds ${preview.added.length} ${preview.added.length === 1 ? 'category' : 'categories'}.`}
        {preview.alreadyInRace.length > 0 && ` Already in this race, left out: ${preview.alreadyInRace.map((p) => p.name).join(', ')}.`}
      </div>
      <p className="row-actions">
        <button type="button" className="btn btn--primary btn--small" disabled={!ready} onClick={add}>
          Add {preview.added.length || ''} {preview.added.length === 1 ? 'category' : 'categories'}
        </button>
        <button type="button" className="btn btn--ghost btn--small" onClick={() => onClose(0)}>
          Cancel
        </button>
      </p>
    </section>
  );
}
