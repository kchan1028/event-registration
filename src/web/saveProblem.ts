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

/** Labels of the text fields inside races, categories and the other lists and settings. */
const FIELDS: Record<string, string> = {
  name: 'name',
  label: 'label',
  course: 'course',
  timingCode: 'timing code',
  description: 'description for riders',
  prizeText: 'prize or purse text',
  code: 'code',
  title: 'title',
  text: 'text',
  options: 'answers to choose from',
  source: 'source',
  platformFeeLabel: 'platform fee label',
  processingFeeLabel: 'processing fee label',
  refundPolicy: 'other refund notes',
  waiverText: 'waiver text',
  waiverVersion: 'waiver version',
};
/** Parts of a category that hold fields of their own, so "title" says what it is the title of. */
const GROUPS: Record<string, string> = { addendum: 'addendum', questions: 'question', classifications: 'classification', eligibility: 'eligibility' };

/** The field at the end of a path, in words: "addendum title" for `addendum.title`. A field not listed above is spelled out from its key. */
function field(keys: string[]): string {
  const named = keys.filter((k) => !/^\d+$/.test(k));
  const last = named.pop();
  if (!last) return '';
  const group = named.map((k) => GROUPS[k]).find(Boolean);
  return `${group ? `${group} ` : ''}${FIELDS[last] ?? last.replace(/([A-Z])/g, ' $1').toLowerCase()}`;
}

/** The server's validation messages for a length limit, in plain words. Other messages are already sentences. */
function plain(message: string): string {
  const long = /^Too big: expected string to have <=(\d+) characters$/.exec(message);
  if (long) return `Use ${long[1]} characters or fewer.`;
  if (/^Too small: expected string to have >=1 characters$/.test(message)) return 'Enter a value.';
  return message;
}

function place(path: string, config: EventConfig): string {
  // The save request carries the schedule under `config`.
  const [, section, key, ...inside] = path.split('.');
  if (section === 'event') return EVENT_FIELDS[key] ?? 'Event details';
  const list = section === 'categories' ? config.categories : section === 'races' ? config.races : section === 'startGroups' ? config.startGroups : null;
  const name = list?.[Number(key)]?.name.trim().slice(0, 60);
  const where = name || (SECTIONS[section] ?? 'Event setup');
  const what = field([key ?? '', ...inside].filter(Boolean));
  return what ? `${where}, ${what}` : where;
}

/** Which field stopped the save and why, for a refusal that lists the invalid fields. Null for any other refusal. */
export function saveProblem(details: unknown, config: EventConfig): string | null {
  if (!Array.isArray(details) || details.length === 0) return null;
  const [first] = details as Detail[];
  if (typeof first?.path !== 'string' || typeof first.message !== 'string') return null;
  const more = details.length - 1;
  return `${place(first.path, config)}: ${plain(first.message)}${more ? ` (and ${more} more)` : ''}`;
}
