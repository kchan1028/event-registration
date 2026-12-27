import { z } from 'zod';

/**
 * Replaces the validation library's own wording for a length or size limit ("Too big: expected string to have
 * <=30 characters") with a sentence a rider or organizer can act on. A schema's own message still wins.
 * Import this once per program that shows validation messages: the server (app.ts) and the browser (main.tsx).
 */
z.config({
  customError: (issue) => {
    if (issue.inclusive === false) return undefined;
    if (issue.code === 'too_big') {
      if (issue.origin === 'string') return `Use ${issue.maximum} characters or fewer.`;
      if (issue.origin === 'number') return `Enter ${issue.maximum} or less.`;
    }
    if (issue.code === 'too_small') {
      if (issue.origin === 'string') return issue.minimum === 1 ? 'Enter a value.' : `Use at least ${issue.minimum} characters.`;
      if (issue.origin === 'number') return `Enter ${issue.minimum} or more.`;
    }
    return undefined;
  },
});
