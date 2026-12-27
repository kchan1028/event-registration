import { createEventInputSchema, eventConfigSchema } from './schema';

/** Whether YYYY-MM-DD text names a day that exists, so not February 30. */
export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.toISOString().slice(0, 10) === value;
}

/** Whether the text is a named time zone, such as America/Los_Angeles. An offset such as +05:00 is not. */
export function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const REAL_DATE = 'Enter a date that exists.';
const TIME_ZONE = 'Choose a time zone from the list.';

/*
 * These checks apply to what someone sends, not to what is stored. `eventConfigSchema` also reads saved drafts and
 * published versions, and an event saved before these checks existed must still open so its date can be corrected.
 */

export const newEventSchema = createEventInputSchema.superRefine((input, ctx) => {
  if (!isRealDate(input.startDate)) ctx.addIssue({ code: 'custom', path: ['startDate'], message: REAL_DATE });
  if (!isTimeZone(input.timeZone)) ctx.addIssue({ code: 'custom', path: ['timeZone'], message: TIME_ZONE });
});

export const savedEventConfigSchema = eventConfigSchema.superRefine((config, ctx) => {
  const check = (value: string | null, path: (string | number)[]) => {
    if (value !== null && !isRealDate(value.slice(0, 10))) ctx.addIssue({ code: 'custom', path, message: REAL_DATE });
  };
  if (!isTimeZone(config.event.timeZone)) ctx.addIssue({ code: 'custom', path: ['event', 'timeZone'], message: TIME_ZONE });
  config.days.forEach((day, i) => check(day.date, ['days', i, 'date']));
  config.categories.forEach((category, i) => {
    check(category.registration.opensAt, ['categories', i, 'registration', 'opensAt']);
    check(category.registration.closesAt, ['categories', i, 'registration', 'closesAt']);
    category.pricing.priceChanges.forEach((change, j) => check(change.effectiveFrom, ['categories', i, 'pricing', 'priceChanges', j, 'effectiveFrom']));
  });
});
