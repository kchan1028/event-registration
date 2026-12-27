import type { EventConfig } from '../shared/schema';

type Detail = { path: string; message: string };

/** Event fields a person can leave in a state the server refuses, by the label on Event setup. */
const EVENT_FIELDS: Record<string, string> = { name: 'Event name', venue: 'Venue', supportEmail: 'Public support email', timeZone: 'Time zone' };

const SECTIONS: Record<string, string> = {
  ruleSet: 'Eligibility rule source',
  registration: 'Bundles, discounts, and rider policies',
  days: 'Race days and races',
  races: 'Race days and races',
  displayGroups: 'Display groups',
  startGroups: 'Start groups',
  categories: 'Categories',
  capacityPools: 'Shared capacity pools',
};

/** The server's validation messages for a length limit, in plain words. Other messages are already sentences. */
function plain(message: string): string {
  const long = /^Too big: expected string to have <=(\d+) characters$/.exec(message);
  if (long) return `Use ${long[1]} characters or fewer.`;
  if (/^Too small: expected string to have >=1 characters$/.test(message)) return 'Enter a value.';
  return message;
}

function place(path: string, config: EventConfig): string {
  // The save request carries the schedule under `config`.
  const [, section, key] = path.split('.');
  if (section === 'event') return EVENT_FIELDS[key] ?? 'Event details';
  const list = section === 'categories' ? config.categories : section === 'races' ? config.races : section === 'startGroups' ? config.startGroups : null;
  const name = list?.[Number(key)]?.name.trim().slice(0, 60);
  return name || (SECTIONS[section] ?? 'Event setup');
}

/** Which field stopped the save and why, for a refusal that lists the invalid fields. Null for any other refusal. */
export function saveProblem(details: unknown, config: EventConfig): string | null {
  if (!Array.isArray(details) || details.length === 0) return null;
  const [first] = details as Detail[];
  if (typeof first?.path !== 'string' || typeof first.message !== 'string') return null;
  const more = details.length - 1;
  return `${place(first.path, config)}: ${plain(first.message)}${more ? ` (and ${more} more)` : ''}`;
}
