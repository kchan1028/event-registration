import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { useTheme } from './theme';
import { downloadFile, type ApiError } from './api';

/** Labeled field wrapper. The label is always visible (coding guide, Accessibility). */
export function Field({ label, hint, error, children, className, id: fixedId }: { label: string; hint?: string; error?: string; children: (id: string, describedBy?: string) => ReactNode; className?: string; id?: string }) {
  const generated = useId();
  const id = fixedId ?? generated;
  const hintId = hint || error ? `${id}-hint` : undefined;
  return (
    <div className={`field ${error ? 'field--error' : ''} ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      {children(id, hintId)}
      {error ? (
        <p className="field__error" id={hintId}>
          {error}
        </p>
      ) : hint ? (
        <p className="field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Text typed into a number field, and the value it stands for. The value is committed when the person leaves the
 * field, so autosave never stores the "1" on the way to "1,200". `live` commits valid text as it is typed, for forms
 * that send nothing until they are submitted; text that turns invalid counts as empty there, or as the value the field
 * was entered with when it cannot be empty.
 * Invalid text stays in the field, with the reason.
 */
function useTypedNumber<V extends number | null>({ value, show, parse, commit, live, problem, describedBy }: {
  value: V;
  show: (value: V) => string;
  /** The typed value, or undefined when the text is not one. */
  parse: (text: string) => V | undefined;
  commit: (value: V) => void;
  live?: boolean;
  problem: string;
  describedBy?: string;
}) {
  const [text, setText] = useState(show(value));
  const [left, setLeft] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const own = useRef(value);
  const entered = useRef(value);
  const errorId = useId();
  useEffect(() => {
    // The value coming back from this field's own commit must not replace what the person is typing.
    if (value === own.current) return;
    own.current = value;
    entered.current = value;
    setText(show(value));
    setLeft(false);
  }, [value]);
  const keep = (next: V) => {
    if (next === own.current) return;
    own.current = next;
    commit(next);
  };
  const settle = () => {
    const next = parse(text);
    if (next !== undefined) keep(next);
  };
  const waiting = !live && text !== show(value);
  useEffect(() => {
    if (!waiting) return;
    // Some ways out never blur the field: Back, and tapping a control on some phones.
    // popstate comes before the hashchange that switches the page.
    const onLeave = (e: Event) => {
      // Scrolling or pressing elsewhere on the page can leave the person still typing, so only a used control counts.
      if (e.type === 'click' && !(e.target instanceof Element && e.target.closest('a, button, summary, select, input'))) return;
      if (e.target === ref.current) return;
      setLeft(true);
      settle();
    };
    // The person may decide not to close the tab and go on typing, so this asks without committing.
    const onUnload = (e: BeforeUnloadEvent) => {
      const next = parse(text);
      if (next !== undefined && next !== own.current) e.preventDefault();
    };
    window.addEventListener('click', onLeave, true);
    window.addEventListener('popstate', onLeave, true);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('click', onLeave, true);
      window.removeEventListener('popstate', onLeave, true);
      window.removeEventListener('beforeunload', onUnload);
    };
  });
  // Escape closes the category editor, and the field with it, without a blur.
  const onClose = useRef<(() => void) | null>(null);
  useEffect(() => {
    onClose.current = waiting ? settle : null;
  });
  useEffect(() => () => onClose.current?.(), []);
  const invalid = parse(text) === undefined;
  // A form around the field refuses to submit while the text is not a value.
  useEffect(() => ref.current?.setCustomValidity(invalid ? problem : ''), [invalid, problem]);
  const showError = invalid && left;
  return {
    input: {
      ref,
      value: text,
      'aria-invalid': invalid || undefined,
      'aria-describedby': [describedBy, showError ? errorId : undefined].filter(Boolean).join(' ') || undefined,
      onFocus: () => {
        entered.current = value;
      },
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        setText(e.target.value);
        const next = parse(e.target.value);
        if (!live) return;
        const empty = parse('');
        keep(next !== undefined ? next : empty !== undefined ? empty : entered.current);
      },
      onBlur: () => {
        const next = parse(text);
        setLeft(true);
        if (next === undefined) return;
        keep(next);
        setText(show(next));
      },
    },
    error: showError ? (
      <span className="field__error" id={errorId} role="alert">
        {problem}
        {value !== null && ` Still ${show(value)} until you change it.`}
      </span>
    ) : null,
  };
}

/** Integer input. Empty commits null when allowed. Commits on leaving the field unless `live` (see useTypedNumber). */
export function IntInput({
  id,
  value,
  onCommit,
  min = 0,
  max = 10000,
  allowEmpty = true,
  live,
  describedBy,
  ariaLabel,
}: {
  id?: string;
  value: number | null;
  onCommit: (v: number | null) => void;
  min?: number;
  max?: number;
  allowEmpty?: boolean;
  live?: boolean;
  describedBy?: string;
  ariaLabel?: string;
}) {
  const { input, error } = useTypedNumber<number | null>({
    value,
    show: (v) => (v === null ? '' : String(v)),
    parse: (text) => {
      const t = text.trim();
      if (t === '') return allowEmpty ? null : undefined;
      const n = /^\d+$/.test(t) ? Number(t) : NaN;
      return n >= min && n <= max ? n : undefined;
    },
    commit: onCommit,
    live,
    problem: `Enter a whole number from ${min} to ${max}, digits only.`,
    describedBy,
  });
  return (
    <>
      <input id={id} inputMode="numeric" className="input input--num" aria-label={ariaLabel} {...input} />
      {error}
    </>
  );
}

/** Typed dollars ("45" or "45.50") as integer cents; null when it is not a plain dollar amount. */
export function parseMoney(text: string): number | null {
  const t = text.trim();
  return /^\d{1,5}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null;
}

/** Cents as the dollars a person would type: "45" or "45.50". */
export function moneyText(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/** The largest amount the server accepts for a price, fee or discount. */
const MAX_CENTS = 10_000_00;

/** Dollar input stored as integer cents. With `onClear`, an empty field is allowed and means "no amount". */
export function MoneyInput({ id, cents, onCommit, onClear, live, describedBy, ariaLabel }: { id?: string; cents: number | null; onCommit: (c: number) => void; onClear?: () => void; live?: boolean; describedBy?: string; ariaLabel?: string }) {
  const { input, error } = useTypedNumber<number | null>({
    value: cents,
    show: (c) => (c === null ? '' : moneyText(c)),
    parse: (text) => {
      if (onClear && text.trim() === '') return null;
      const c = parseMoney(text);
      return c === null || c > MAX_CENTS ? undefined : c;
    },
    commit: (c) => (c === null ? onClear?.() : onCommit(c)),
    live,
    problem: 'Enter dollars like 45 or 45.50, up to 10000, without commas.',
    describedBy,
  });
  return (
    <>
      <span className="money">
        <span aria-hidden="true" className="money__sign">
          $
        </span>
        <input id={id} inputMode="decimal" className="input input--num" aria-label={ariaLabel} {...input} />
      </span>
      {error}
    </>
  );
}

/**
 * A short form that asks for a reason before an organizer action: it keeps the typed reason, the
 * busy state, and the error, and closes through `onCancel`. `inline` sits inside an entry row;
 * `block` is a full form with a labeled reason field. Extra fields go in `children`, before the reason.
 */
export function ReasonForm({
  variant,
  label,
  intro,
  reasonLabel,
  placeholder,
  hint,
  submitLabel,
  busyLabel,
  missing,
  validate,
  disabled = false,
  onSubmit,
  onCancel,
  children,
}: {
  variant: 'inline' | 'block';
  /** Accessible name of the form. */
  label: string;
  intro?: ReactNode;
  reasonLabel?: string;
  placeholder?: string;
  hint?: string;
  submitLabel: string;
  busyLabel?: string;
  /** Message when the reason is shorter than three characters. Leave out when `validate` checks the reason. */
  missing?: string;
  /** Checked before sending; returns a message to show, or null. */
  validate?: (reason: string) => string | null;
  disabled?: boolean;
  /** Does the action; a thrown error's message is shown and the form stays open. */
  onSubmit: (reason: string) => Promise<void>;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const problem = validate?.(reason.trim()) ?? (missing && reason.trim().length < 3 ? missing : null);
    if (problem) return setErr(problem);
    setBusy(true);
    setErr(null);
    try {
      await onSubmit(reason.trim());
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (variant === 'inline') {
    return (
      <span className="review-form" role="group" aria-label={label}>
        {children}
        {reasonLabel && <input className="input" aria-label={reasonLabel} placeholder={placeholder} value={reason} onChange={(e) => setReason(e.target.value)} />}
        <button className="btn btn--primary btn--small" disabled={busy || disabled} onClick={() => void submit()}>
          {submitLabel}
        </button>
        <button className="btn btn--ghost btn--small" onClick={onCancel}>
          Cancel
        </button>
        {err && (
          <span className="text-error small" role="alert">
            {err}
          </span>
        )}
      </span>
    );
  }
  return (
    <form className="correction" onSubmit={submit} noValidate aria-label={label}>
      {intro && <p className="small muted">{intro}</p>}
      {children}
      {reasonLabel && (
        <Field label={reasonLabel} hint={hint}>
          {(id, d) => <input id={id} aria-describedby={d} className="input" value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      )}
      {err && (
        <p className="text-error small" role="alert">
          {err}
        </p>
      )}
      <div className="form-actions">
        <button className="btn btn--primary btn--small" type="submit" disabled={busy || disabled}>
          {busy ? (busyLabel ?? submitLabel) : submitLabel}
        </button>
        <button className="btn btn--ghost btn--small" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function Pending({ children }: { children: ReactNode }) {
  return (
    <span className="pending">
      <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2" />
      </svg>
      {children}
    </span>
  );
}

type IconName = 'up' | 'down' | 'copy' | 'plus' | 'trash' | 'warn' | 'error' | 'check' | 'eye' | 'arrow-left' | 'clip' | 'users';

const PATHS: Record<IconName, string> = {
  up: 'M8 3.5 3.5 8m4.5-4.5L12.5 8M8 3.5v9',
  down: 'M8 12.5 3.5 8m4.5 4.5L12.5 8M8 12.5v-9',
  copy: 'M5.5 5.5V3.25c0-.41.34-.75.75-.75h6.5c.41 0 .75.34.75.75v6.5c0 .41-.34.75-.75.75H10.5M3.25 5.5h6.5c.41 0 .75.34.75.75v6.5c0 .41-.34.75-.75.75h-6.5a.75.75 0 0 1-.75-.75v-6.5c0-.41.34-.75.75-.75Z',
  plus: 'M8 3v10M3 8h10',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.4c.03.4.37.6.75.6h4.3c.38 0 .72-.2.75-.6l.6-8.4',
  warn: 'M8 2.5 14 13H2L8 2.5Zm0 4v3m0 2v.01',
  error: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Zm0-8.5v3.25M8 10.75v.01',
  check: 'm3.5 8.5 3 3 6-7',
  eye: 'M1.75 8S4 3.5 8 3.5 14.25 8 14.25 8 12 12.5 8 12.5 1.75 8 1.75 8Zm6.25 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  'arrow-left': 'M7 3.5 2.5 8 7 12.5M2.5 8h11',
  clip: 'M10.5 4.5v6a2.5 2.5 0 0 1-5 0V4a1.5 1.5 0 0 1 3 0v6.25',
  users: 'M6 7.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm-4 5.5c0-2 1.8-3.5 4-3.5s4 1.5 4 3.5m1-9.25a2.25 2.25 0 0 1 0 4.25m1.5 1.75c1.5.5 2.5 1.75 2.5 3.25',
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}

const SUN = 'M8 10.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM8 1.5v1.25m0 10.5v1.25M1.5 8h1.25m10.5 0h1.25M3.4 3.4l.9.9m7.4 7.4.9.9m0-9.2-.9.9m-7.4 7.4-.9.9';
const MOON = 'M13.5 9.6A5.75 5.75 0 0 1 6.4 2.5a5.75 5.75 0 1 0 7.1 7.1Z';

export function ThemeToggle() {
  const { theme, next, followsSystem, toggle } = useTheme();
  const label = `Switch to ${next} theme${followsSystem ? ' (system preference)' : ''}`;
  return (
    <button type="button" className="theme-toggle" data-current={theme} onClick={toggle} aria-label={`Theme: ${theme}. ${label}`} title={label}>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d={theme === 'dark' ? MOON : SUN} />
      </svg>
    </button>
  );
}

export function dayHue(index: number): string {
  return ['var(--day-1)', 'var(--day-2)', 'var(--day-3)', 'var(--day-4)'][index % 4];
}

/**
 * A download link for a signed-in route. It stays a real link (keyboard, screen readers,
 * copy address), but the click fetches the file with the session token, which a plain
 * link cannot send.
 */
export function DownloadLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <a
        className={className}
        href={href}
        download
        onClick={(e) => {
          e.preventDefault();
          setError(null);
          downloadFile(href).catch((err: ApiError) => setError(err.message));
        }}
      >
        {children}
      </a>
      {error && (
        <span className="field__error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
