import { expect, it } from 'vitest';
import { z } from 'zod';
import '../src/shared/plainErrors';
import { riderDetailsSchema } from '../src/shared/checkout';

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

it('names the rider detail that is too long', () => {
  const issues = riderDetailsSchema.safeParse({ team: 'a'.repeat(81), licenseNumber: '1'.repeat(31) }).error!.issues;
  expect(issues.find((i) => i.path[0] === 'team')?.message).toBe('Team: use 80 characters or fewer.');
  expect(issues.find((i) => i.path[0] === 'licenseNumber')?.message).toBe('License number: use 30 characters or fewer.');
});
