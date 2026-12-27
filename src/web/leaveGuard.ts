/** The open event editor's unsaved work, checked before the app moves to another page. */
export interface UnsavedWork {
  eventId: string;
  hasUnsaved: () => boolean;
  /** Saves now. False when the save failed. */
  save: () => Promise<boolean>;
}

/** How long a page change waits for a save before asking. */
const SAVE_WAIT_MS = 4000;

let work: UnsavedWork | null = null;

export function setUnsavedWork(next: UnsavedWork | null): void {
  work = next;
}

/** True when going to a page of `eventId` (or of no event) would leave unsaved edits behind. */
export function leavesUnsavedWork(eventId: string | undefined): boolean {
  return !!work && work.eventId !== eventId && work.hasUnsaved();
}

/** Saves the open edits, and says where that stands. 'pending' means the save has not answered yet and may still finish. */
export async function saveBeforeLeaving(): Promise<'saved' | 'failed' | 'pending'> {
  if (!work) return 'saved';
  const saving = work.save().then((ok) => (ok ? 'saved' as const : 'failed' as const));
  const slow = new Promise<'pending'>((resolve) => window.setTimeout(() => resolve('pending'), SAVE_WAIT_MS));
  return Promise.race([saving, slow]);
}

const POSITION = 'cycleregPosition';

/**
 * The position of the current history entry, counted from the first page this tab showed. New entries have none until
 * marked; `added` says this one is new, so it replaced any entry that was at its position or after it.
 */
export function historyPosition(previous: number | null): { position: number; added: boolean } {
  const state = window.history.state as Record<string, unknown> | null;
  const known = state?.[POSITION];
  if (typeof known === 'number') return { position: known, added: false };
  const position = previous === null ? 0 : previous + 1;
  window.history.replaceState({ ...state, [POSITION]: position }, '');
  return { position, added: true };
}
