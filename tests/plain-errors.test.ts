import { expect, it } from 'vitest';
import { z } from 'zod';
import '../src/shared/plainErrors';
import { newRiderDetailsSchema, riderDetailsSchema } from '../src/shared/checkout';

const message = (schema: z.ZodType, value: unknown) => schema.safeParse(value).error?.issues[0].message;

it('explains length and size limits in plain words', () => {
  expect(message(z.string().max(30), 'a'.repeat(31))).toBe('Use 30 characters or fewer.');
  expect(message(z.string().min(1), '')).toBe('Enter a value.');
  expect(message(z.string().min(3), 'a')).toBe('Use at least 3 characters.');
  expect(message(z.number().int().min(1), 0)).toBe('Enter 1 or more.');
  expect(message(z.number().max(99), 100)).toBe('Enter 99 or less.');
});

it('keeps a message the schema sets, and the library wording it does not replace', () => {
  expect(message(z.string().max(3, 'Too long for a bib.'), 'abcd')).toBe('Too long for a bib.');
  expect(message(z.number().gt(0), 0)).toContain('>0');
  expect(message(z.string(), 7)).toContain('expected string');
});

it('gives the length as the reason when a ten-digit phone number is too long', () => {
  const phone = '(555)  -  555  -  0123  -  -';
  const issues = riderDetailsSchema.safeParse({ phone, emergencyContact: { name: 'Lee', phone }, guardian: { name: 'Lee', phone } }).error!.issues;
  const reason = (path: string) => issues.find((i) => i.path.join('.') === path)?.message;
  expect(reason('phone')).toBe('Phone: use 24 characters or fewer.');
  expect(reason('emergencyContact.phone')).toBe('Emergency contact phone: use 24 characters or fewer.');
  expect(reason('guardian.phone')).toBe('Guardian phone: use 24 characters or fewer.');
});

it('names the rider detail that is too long', () => {
  const issues = riderDetailsSchema.safeParse({ team: 'a'.repeat(81), licenseNumber: '1'.repeat(31) }).error!.issues;
  expect(issues.find((i) => i.path[0] === 'team')?.message).toBe('Team: use 80 characters or fewer.');
  expect(issues.find((i) => i.path[0] === 'licenseNumber')?.message).toBe('License number: use 30 characters or fewer.');
});

it('a new registration refuses an unusable guardian email even when the rider has their own', () => {
  const rider = {
    firstName: 'Ana', lastName: 'Example', email: 'ana@example.test', racingAge: 16, licenseCategory: null, licenseType: null, competitionClass: null, collegiateDivision: null,
    emergencyContact: { name: 'Pat Example', phone: '555-555-0199' }, guardian: { name: 'Pat Example', email: 'not an email' },
  };
  const refused = newRiderDetailsSchema.safeParse(rider);
  expect(refused.error!.issues).toMatchObject([{ path: ['guardian', 'email'], message: 'This email address is missing an @ or a domain. Check it and try again.' }]);
  expect(newRiderDetailsSchema.safeParse({ ...rider, guardian: { name: 'Pat Example', email: '' } }).success).toBe(true);
  // Organizer corrections check stored details with this schema and cannot edit the guardian's email.
  expect(riderDetailsSchema.safeParse(rider).success).toBe(true);
  // An adult can also be entered in a category that needs a guardian, so the message states no age.
  const unnamed = newRiderDetailsSchema.safeParse({ ...rider, guardian: { name: '', email: '' } });
  expect(unnamed.error!.issues.map((i) => i.message)).toEqual(["Enter the parent or guardian's name."]);
});
