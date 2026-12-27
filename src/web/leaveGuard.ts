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

/** Saves the open edits. True when nothing is left unsaved. */
export async function saveBeforeLeaving(): Promise<boolean> {
  if (!work) return true;
  const slow = new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), SAVE_WAIT_MS));
  return (await Promise.race([work.save(), slow])) || !work?.hasUnsaved();
}
