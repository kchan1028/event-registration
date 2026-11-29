import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as, asWithoutMfa, fakeAuth } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// Organizer roles need a session with a verified second factor (product.md "Sign-in and account security").
// Riders and guardians keep email sign-in only.

const verifyToken = vi.fn();
vi.mock('@clerk/backend', () => ({ verifyToken: (...args: unknown[]) => verifyToken(...args), createClerkClient: () => ({}) }));
const { authProviderFromEnv, SECOND_FACTOR_REQUIRED } = await import('../src/server/auth');

const OWNER = 'owner@valley.test';
const RIDER_EMAIL = 'rider@example.test';
const RIDER = { firstName: 'Test', lastName: 'Rider', email: RIDER_EMAIL, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Test Contact', phone: '555-555-0199' } };

describe('organizer two-step verification', () => {
  it('reads the second factor from the Clerk session, and allows turning the check off only outside production', async () => {
    const req = { headers: { authorization: 'Bearer a-clerk-session' } } as FastifyRequest;
    const env = { CLERK_SECRET_KEY: 'sk_test_fictional' };
    verifyToken.mockResolvedValue({ sub: 'user_1', fva: [3, -1] });
    expect(await authProviderFromEnv(env).verify(req)).toEqual({ providerUserId: 'user_1', secondFactor: false });
    verifyToken.mockResolvedValue({ sub: 'user_1', fva: [3, 0] });
    expect(await authProviderFromEnv(env).verify(req)).toEqual({ providerUserId: 'user_1', secondFactor: true });
    // A token without the claim (an older session token version) has no verified second factor.
    verifyToken.mockResolvedValue({ sub: 'user_1' });
    expect((await authProviderFromEnv(env).verify(req))?.secondFactor).toBe(false);
    verifyToken.mockResolvedValue({ sub: 'user_1', fva: [3, -1] });
    expect((await authProviderFromEnv({ ...env, ORGANIZER_MFA: 'off' }).verify(req))?.secondFactor).toBe(true);
    expect(() => authProviderFromEnv({ ...env, ORGANIZER_MFA: 'off', NODE_ENV: 'production' })).toThrow(/ORGANIZER_MFA=off/);
    // A live key refuses it even when NODE_ENV is unset.
    expect(() => authProviderFromEnv({ CLERK_SECRET_KEY: 'sk_live_fictional', ORGANIZER_MFA: 'off' })).toThrow(/ORGANIZER_MFA=off/);
    expect(authProviderFromEnv({ CLERK_SECRET_KEY: 'sk_live_fictional' })).toBeTruthy();
  });

  it('refuses organizer roles without it, keeps non-members at 404, and leaves riders on email sign-in', async () => {
    const { app } = await testApp({ auth: fakeAuth() });
    const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo', headers: as(OWNER) })).json<{ eventId: string }>();
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true }, as(OWNER));

    const refused = await app.inject({ url: `/api/events/${eventId}/orders`, headers: asWithoutMfa(OWNER) });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe(SECOND_FACTOR_REQUIRED);
    expect((await app.inject({ url: `/api/events/${eventId}/orders`, headers: as(OWNER) })).statusCode).toBe(200);
    // The account endpoint tells the screens: only an organizer without a second factor gets the prompt.
    expect((await app.inject({ url: '/api/me', headers: asWithoutMfa(OWNER) })).json().secondFactorRequired).toBe(true);
    expect((await app.inject({ url: '/api/me', headers: as(OWNER) })).json().secondFactorRequired).toBe(false);
    expect((await app.inject({ url: '/api/me', headers: asWithoutMfa(RIDER_EMAIL) })).json().secondFactorRequired).toBe(false);
    // Someone with no role learns nothing, with or without a second factor.
    expect((await app.inject({ url: `/api/events/${eventId}/orders`, headers: asWithoutMfa('outsider@example.test') })).statusCode).toBe(404);

    // A rider registers and reads their own order without a second factor.
    const { config } = (await app.inject({ url: `/api/events/${eventId}`, headers: as(OWNER) })).json<{ config: EventConfig }>();
    const categoryId = config.categories.find((c) => c.timingCode === 'RR-M35-34')!.id;
    const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
    const placed = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers: asWithoutMfa(RIDER_EMAIL), payload: { clientRequestId: 'mfa-rider-0001', categoryIds: [categoryId], rider: RIDER, waiver } });
    expect(placed.statusCode, placed.body).toBe(201);
    const orderId = placed.json<{ id: string }>().id;
    expect((await app.inject({ url: `/api/orders/${orderId}`, headers: asWithoutMfa(RIDER_EMAIL) })).statusCode).toBe(200);
    // The organizer acting on that order needs the second factor too.
    expect((await app.inject({ url: `/api/orders/${orderId}`, headers: asWithoutMfa(OWNER) })).statusCode).toBe(403);
  });
});
