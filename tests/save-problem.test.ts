import { expect, it } from 'vitest';
import { configFromTemplate } from '../src/shared/factory';
import { saveProblem } from '../src/web/saveProblem';

const config = configFromTemplate({ name: 'Example', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles', venue: '' });

it('names the field and explains the limit in plain words', () => {
  expect(saveProblem([{ path: 'config.event.name', message: 'Too small: expected string to have >=1 characters' }], config)).toBe('Event name: Enter a value.');
  expect(saveProblem([{ path: 'config.races.0.name', message: 'Too big: expected string to have <=120 characters' }, { path: 'config.event.venue', message: 'x' }], config)).toBe(`${config.races[0].name}: Use 120 characters or fewer. (and 1 more)`);
  expect(saveProblem([{ path: 'config.categories.9.name', message: 'Bad.' }], config)).toBe('Categories: Bad.');
});

it('leaves a refusal without a field list to its own message', () => {
  expect(saveProblem(undefined, config)).toBeNull();
  expect(saveProblem([], config)).toBeNull();
  expect(saveProblem(['text'], config)).toBeNull();
  expect(saveProblem({ currentRevision: 3 }, config)).toBeNull();
});
