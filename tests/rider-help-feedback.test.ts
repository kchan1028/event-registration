import { describe, expect, it } from 'vitest';
import { openDb } from '../src/server/db';
import { testApp, testDatabaseUrl } from './support/db';

describe('rider help feedback limit', () => {
  it('refuses the 31st answer from one address without counting it, until the 10-minute window ends', async () => {
    let now = new Date('2027-03-01T18:00:00Z');
    const databaseUrl = await testDatabaseUrl();
    const { app } = await testApp({ databaseUrl, now: () => now });
    const send = (remoteAddress: string, payload: object = { guide: 'checkout-recovery', helpful: true }) =>
      app.inject({ method: 'POST', url: '/api/public/rider-help-feedback', remoteAddress, payload });
    const db = openDb(databaseUrl);
    try {
      const saved = async () => Number((await db.get<{ helpful_count: string }>(`SELECT helpful_count FROM rider_help_feedback WHERE guide = 'checkout-recovery'`))?.helpful_count ?? 0);

      // An invalid answer uses none of the allowance.
      expect((await send('192.0.2.1', { guide: 'checkout-recovery' })).statusCode).toBe(400);
      for (let i = 0; i < 30; i++) expect((await send('192.0.2.1')).statusCode).toBe(204);

      now = new Date(now.getTime() + 60_000);
      const refused = await send('192.0.2.1');
      expect(refused.statusCode).toBe(429);
      expect(refused.headers['retry-after']).toBe('540');
      expect(refused.json().error).toBe('Too many answers from this network. Try again later.');
      expect(await saved()).toBe(30);

      // Another address has its own allowance.
      expect((await send('192.0.2.2')).statusCode).toBe(204);

      now = new Date(now.getTime() + 540_000);
      expect((await send('192.0.2.1')).statusCode).toBe(204);
      expect(await saved()).toBe(32);
    } finally { await db.close(); }
  });
});
