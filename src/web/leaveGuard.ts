/** The open event editor's unsaved work, checked before the app moves to another page. */
export interface UnsavedWork {
  eventId: string;
  hasUnsaved: () => boolean;
  /** The working copy, a new object after every edit. */
  draft: () => unknown;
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

/** The open editor's working copy, to tell whether it was edited since. */
export function openDraft(): unknown {
  return work?.draft();
}

/** Saves the open edits, and says where that stands. 'pending' means the save has not answered yet and may still finish. */
export async function saveBeforeLeaving(): Promise<'saved' | 'failed' | 'pending'> {
  if (!work) return 'saved';
  const saving = work.save().then((ok) => (ok ? 'saved' as const : 'failed' as const));
  const slow = new Promise<'pending'>((resolve) => window.setTimeout(() => resolve('pending'), SAVE_WAIT_MS));
  return Promise.race([saving, slow]);
}
