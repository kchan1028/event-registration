import '../shared/plainErrors';
import { createAdultReportingLinks } from './adultReportingLinks';
import { approveDemoDeferral, declineDemoDeferral, previewDemoDeferral, requestDemoDeferral, reviewDemoDeferral, riderDemoDeferral } from './deferralPreview';
import { refundMixedDemoEntry } from './proportionalCreditRefund';
import { returnDemoEntryCredit } from './creditRestoration';
import { issueDemoCredit, issueWithdrawalCredit, listDemoCredits } from './creditIssuance';
import { approveCreditDeferral, declineCreditDeferral, listCreditDeferrals, requestCreditDeferral, riderCreditDeferral } from './creditDeferral';
import { entryMatchesFilter, filterToParams, matchesRegistrationFilter, REGISTRATION_SORT_KEYS, sortRegistrations, type RegistrationFilter } from '../shared/registrationFilters';
import { isResearchExample } from '../shared/researchExamples';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { buildBurlingameEvent } from '../shared/burlingame';
import { buildSanFranciscoGrandPrixEvent } from '../shared/sanFranciscoGrandPrix';
import { buildRedKiteSeriesEvent } from '../shared/redKiteSeries';
import { regionalHistoricalDemos } from '../shared/regionalHistoricalEvents';
import { teamTimeTrialResearchDemos } from '../shared/teamTimeTrialResearch';
import { buildBerkeleyOmniumEvent, OMNIUM_ORG_NAME } from '../shared/berkeleyOmnium';
import { buildDemoEvent } from '../shared/demo';
import { buildCaseStudyScenarios, CASE_STUDY_ORG_ID, CASE_STUDY_REFERENCE_NOW } from '../shared/caseStudies';
import { copyEventConfig } from '../shared/copyEvent';
import { createOrgTemplates } from './orgTemplates';
import { createOmniumNominations } from './omniumNominations';
import { configFromTemplate, newId } from '../shared/factory';
import { newEventSchema, savedEventConfigSchema } from '../shared/calendar';
import { type EventConfig, bibNumberSchema } from '../shared/schema';
import { ENTRY_COLUMNS, entriesCsv, ledgerCsv } from '../shared/exports';
import { reservationLookupSchema, reservationReferenceSchema, waiverAcceptanceSchema } from '../shared/checkout';
import { eventSummary, financeSummaryCsv } from '../shared/reports';
import { riderCorrectionSchema, staffReleaseReasonSchema } from '../shared/lookup';
import { changeImpact, waiverChanged, type ImpactEntry } from '../shared/impact';
import { validateConfig } from '../shared/validation';
import { createAddressLimit } from './addressLimit';
import { reconciliationCsv } from './reconciliation';
import { cancellationExportState, cancellationExportFilename } from './cancellationClosure';
import { openDb } from './db';
import { createAutomaticBibs, workerErrorDetails, type AutomaticBibs } from './automaticBibs';
import { createCheckIn } from './checkin';
import { createEmergencyContacts, omitStaffEmergencyContact } from './emergencyContacts';
import { createCaseStudyFixtures } from './caseStudies';
import { createIdentity } from './identity';
import { createResolutions } from './resolutions';
import { createWithdrawalRequests } from './withdrawalRequests';
import { createSavedViews, savedViewFilterSchema } from './savedViews';
import { createStartLists, slug } from './startlists';
import { createCoupons } from './coupons';
import { paceEvent, priorPaceEvents, registrationPace } from './registrationPace';
import { createOrders, isLiveOrder, type Orders } from './orders';
import { createPayments, paymentsFromEnv, publicAppUrl, type PaymentProvider } from './payments';
import { createRefunds } from './refunds';
import { createWaitlist, type Waitlist } from './waitlist';
import { createRiderTransfers, orderWasTransferred } from './riderTransfers';
import { createRepo, eventLock, HttpError, liveEntrySql, type Repo } from './repo';
import { type OrganizerRiderEmailKind, checkedWebhookSecret, createMailer, emailFromEnv, emailWebhookSecretFromEnv, recordResendDelivery, ResendWebhookRejected, type EmailSender } from './email';
import { createJuniors } from './juniors';
import { createCancellationConfirmations } from './cancellationConfirmations';
import { createCancellationFinancialPreflight } from './cancellationFinancialPreflight';
import { createCancellationExecution } from './cancellationExecution';
import { cancellationExecutionSchema } from '../shared/cancellations';
import { createCancellationImpact } from './cancellationImpact';
import { createCancellationAllocations } from './cancellationAllocations';
import { cancellationSelectionSchema, cancellationConfirmationSchema } from '../shared/cancellations';
import { createProfileClaims, profileClaimSettingsFromEnv, validateProfileClaimSettings, type ProfileClaimSettings } from './profileClaims';
import { guardianRemovalSchema } from '../shared/juniors';
import { authProviderFromEnv, createAccess, type Access, type Account, type AuthProvider } from './auth';
import { bibBatchSchema, bibChangeSchema, bibReassignmentSchema, bibFingerprintSchema } from '../shared/checkin';
import { can, ROLES, type Permission, type Role } from '../shared/roles';

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in account. Set for every route that is not marked public. */
    account?: Account;
  }
  interface FastifyContextConfig {
    /** Routes open without sign-in: health, the public event list and event pages, the Stripe webhook, and, outside production when its secret is set, the Resend delivery webhook. Each webhook is trusted only by its signature. */
    public?: boolean;
  }
}

export interface AppOptions {
  /** PostgreSQL connection string (ADR 0004). */
  databaseUrl: string;
  serveWeb?: boolean;
  logger?: boolean;
  /** Injectable clock for tests of hold expiry. */
  now?: () => Date;
  /** How long checkout holds places before payment. */
  holdMinutes?: number;
  /** Who is calling (ADR 0003). Defaults to Clerk, or the local test provider, from the environment (throws when it is not configured). */
  auth?: AuthProvider;
  /** Payment provider (ADR 0002). Defaults to Stripe test mode when STRIPE_SECRET_KEY is set, otherwise simulated. */
  payments?: PaymentProvider;
  /** Where Stripe sends riders back. Defaults to PUBLIC_APP_URL. */
  appUrl?: string;
  /** Outgoing email (ADR 0007). Defaults to local (recorded, never sent) unless EMAIL_MODE=resend. */
  email?: EmailSender;
  /**
   * Resend delivery webhook secret. Undefined reads RESEND_WEBHOOK_SECRET (unset leaves the route off).
   * Null forces the route off. A string registers it after the same checks as the environment.
   */
  emailWebhookSecret?: string | null;
  /** Disabled unless age18 and explicit support account IDs are configured. */
  profileClaims?: ProfileClaimSettings;
  /** Staff release of unpaid holds. Defaults to staffHoldReleaseFromEnv. */
  staffHoldRelease?: boolean;
}

/**
 * A server from before migration 44 can start Stripe checkout without recording it, so production keeps
 * staff release off until an operator confirms none is running (docs/runbooks/deploy-render.md).
 */
export function staffHoldReleaseFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.STAFF_HOLD_RELEASE === 'on' || (env.NODE_ENV !== 'production' && env.STAFF_HOLD_RELEASE !== 'off');
}

export function buildApp(opts: AppOptions): { app: FastifyInstance; repo: Repo; orders: Orders; access: Access; automaticBibs: AutomaticBibs; waitlist: Waitlist } {
  // Sign-in, payments, the webhook secret, and the app URL are resolved from the environment here and nowhere else.
  // A missing or refused setting throws before anything is opened; src/server/index.ts prints it and exits.
  const emailWebhookSecret = opts.emailWebhookSecret === undefined ? emailWebhookSecretFromEnv() : opts.emailWebhookSecret === null ? null : checkedWebhookSecret(opts.emailWebhookSecret);
  const provider = opts.auth ?? authProviderFromEnv();
  const paymentProvider = opts.payments ?? paymentsFromEnv();
  const appUrl = opts.appUrl ?? (paymentProvider.mode === 'simulated' ? '' : publicAppUrl());
  const claimSettings = opts.profileClaims ?? profileClaimSettingsFromEnv();
  validateProfileClaimSettings(claimSettings);
  const db = openDb(opts.databaseUrl, (err) => app.log.error(err));
  const clock = opts.now ?? (() => new Date());
  const repo = createRepo(db, clock);
  const coupons = createCoupons(db, repo, clock);
  const emailSender = opts.email ?? emailFromEnv();
  const juniors = createJuniors(db, clock, emailSender.mode === 'resend' ? emailSender.from : undefined);
  const profileClaims = createProfileClaims(db, clock, claimSettings);
  const staffHoldRelease = opts.staffHoldRelease ?? staffHoldReleaseFromEnv();
  const orders = createOrders(db, repo, clock, opts.holdMinutes ?? Number(process.env.HOLD_MINUTES ?? 10), coupons, juniors, emailSender.mode === 'resend' ? emailSender.from : undefined);
  const refunds = createRefunds(db, paymentProvider, clock, repo, emailSender.mode === 'resend' ? emailSender.from : undefined);
  const identity = createIdentity(db, orders, clock);
  const adultReportingLinks = createAdultReportingLinks(db, clock);
  const resolutions = createResolutions(db, orders, clock);
  const savedViews = createSavedViews(db, clock);
  const orgTemplates = createOrgTemplates(db, repo, clock);
  const omniumNominations = createOmniumNominations(db, clock);
  const withdrawalRequests = createWithdrawalRequests(db, repo, orders, clock, emailSender.mode === 'resend' ? emailSender.from : undefined);
  const startLists = createStartLists(db, repo, orders, clock, identity);
  const checkIn = createCheckIn(db, repo, orders, clock, identity, startLists);
  const emergencyContacts = createEmergencyContacts(db, clock);
  const emailAppUrl = appUrl || (emailSender.mode === 'resend' ? publicAppUrl() : '');
  const waitlist = createWaitlist(db, repo, clock, emailSender.mode === 'resend' && emailSender.from
    ? { address: emailSender.from, appUrl: emailAppUrl } : undefined);
  const caseStudies = createCaseStudyFixtures(db, repo, orders, refunds, checkIn);
  const mailer = createMailer(db, emailSender, clock);
  // Senders need a public URL for the invitation sign-in link.
  const access = createAccess(db, provider, clock, mailer, emailAppUrl);
  const automaticBibs = createAutomaticBibs(db, repo, checkIn, access, clock);
  const riderTransfers = createRiderTransfers(db, repo, clock);
  const cancellationAllocations = createCancellationAllocations(db, repo, clock);
  const cancellationImpact = createCancellationImpact(db, repo, cancellationAllocations, clock);
  const cancellationConfirmations = createCancellationConfirmations(db, cancellationImpact, clock);
  const cancellationFinancialPreflight = createCancellationFinancialPreflight(db, cancellationConfirmations, clock);
  const cancellationExecution = createCancellationExecution(db, repo, cancellationConfirmations, cancellationFinancialPreflight, refunds, paymentProvider.mode === 'simulated', clock);
  const payments = createPayments(db, orders, paymentProvider, clock, appUrl, refunds.onRefundEvent);
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });

  // Migrations run once before the server accepts requests (listen, or the first inject in tests).
  app.addHook('onReady', async () => db.migrate());
  // Route parameters. Every ID is bounded the same way.
  const idStr = z.string().min(1).max(64);
  const idParam = z.object({ id: idStr });
  const versionParams = z.object({ id: idStr, version: z.coerce.number().int().min(1) });
  const resolutionParams = z.object({ id: idStr, rid: idStr });
  const couponParams = z.object({ id: idStr, couponId: idStr });
  const waitlistParams = z.object({ id: idStr, entryId: idStr });
  const checkInParams = z.object({ id: idStr, orderId: idStr });
  const raceParams = z.object({ id: idStr, raceId: idStr });
  let stoppingBibWorker = false;
  let bibTimer: ReturnType<typeof setTimeout> | undefined;
  let bibWork: Promise<void> = Promise.resolve();
  function pollAutomaticBibs() {
    bibWork = Promise.all([
      automaticBibs.runDue().catch((error: unknown) => {
        app.log.error({ failures: error instanceof AggregateError ? error.errors : [workerErrorDetails(error)] }, 'Automatic bib worker failed; inspect job status and database availability.');
      }),
      waitlist.autoOfferDue().catch((error: unknown) => {
        app.log.error({ failures: error instanceof AggregateError ? error.errors : [workerErrorDetails(error)] }, 'Automatic waitlist offers failed; check database availability and the event setup.');
      }),
    ]).then(() => undefined).finally(() => {
      if (!stoppingBibWorker) bibTimer = setTimeout(pollAutomaticBibs, 60_000);
    });
  }
  app.addHook('onListen', async () => { pollAutomaticBibs(); });
  app.addHook('preClose', async () => {
    stoppingBibWorker = true;
    clearTimeout(bibTimer);
    await bibWork;
  });
  if (emailSender.mode === 'resend') {
    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let work: Promise<void> = Promise.resolve();
    function pollRiderEmail() {
      work = mailer.dispatchNextRiderEmail().catch(() => {
        app.log.error('Rider email worker failed; check database availability.');
      }).finally(() => {
        if (!stopping) timer = setTimeout(pollRiderEmail, 5_000);
      });
    }
    app.addHook('onListen', async () => { pollRiderEmail(); });
    app.addHook('preClose', async () => {
      stopping = true;
      clearTimeout(timer);
      await work;
    });
  }
  app.addHook('onClose', async () => db.close());

  // Sign-in is required for every API route unless the route is marked public. Default deny:
  // a new route is protected even if its author forgets to think about sign-in.
  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/') || req.routeOptions.config?.public) return;
    const signedIn = await provider.verify(req);
    if (!signedIn) throw new HttpError(401, 'Sign in to continue.');
    req.account = await access.accountFor(signedIn);
  });

  /** The signed-in caller (set by the preHandler hook above). */
  function me(req: { account?: Account }): Account {
    if (!req.account) throw new HttpError(401, 'Sign in to continue.');
    return req.account;
  }
  /**
   * For routes under /api/events/:id: parses the route parameters once (`schema` when the route has
   * more than `:id`), checks the caller's permission on the event, and returns the parameters with the caller's roles.
   */
  async function onEvent<P extends { id: string } = { id: string }>(
    req: { account?: Account; params: unknown },
    permission: Permission,
    schema: z.ZodType<P> = idParam as unknown as z.ZodType<P>,
  ): Promise<P & { roles: Role[] }> {
    const params = schema.parse(req.params);
    return { ...params, roles: await access.requireEvent(me(req), params.id, permission) };
  }
  const isPublic = { config: { public: true } };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, details: err.details });
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'Some fields are not valid.', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    // PostgreSQL cannot store a NUL character: 22021 in a text value, 22P05 inside a JSON document.
    if (['22021', '22P05'].includes((err as { code?: string }).code ?? '')) {
      return reply.status(400).send({ error: 'The text contains a hidden character that cannot be saved. Remove it, or type the text again.' });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.status(status).send({ error: status >= 500 ? 'Something went wrong on the server.' : (err as Error).message });
  });

  /** `showAudit` is for callers who can publish: who published and why name staff, so other roles never get them. */
  async function eventPayload(id: string, showAudit: boolean) {
    const record = await repo.getEvent(id);
    const entries = await repo.entries(id);
    const versions = await repo.listVersions(id);
    return {
      ...record,
      entries,
      versions: showAudit ? versions : versions.map(({ publishedBy, waiverChangeReason, ...version }) => version),
      issues: validateConfig(record.config, entries),
      pending: {
        licenseVerification: 'USA Cycling license and category checks are not connected. Every license is unverified and needs review.',
        payments:
          payments.mode === 'stripe_test'
            ? 'Payments use Stripe test mode. Only Stripe test cards work and no real money moves.'
            : 'Payments are not connected. Checkout uses a simulated payment and takes no money.',
        signIn: 'Sign-in is by emailed link or code only. Multi-factor sign-in for organizers is not built yet, so use fictional data only.',
      },
    };
  }

  // Health check for a load balancer or platform: answers 503 while the database cannot be reached.
  app.get('/api/health', isPublic, async (_req, reply) => {
    try {
      await db.get('SELECT 1');
      return { ok: true };
    } catch (err) {
      app.log.error(err);
      return reply.status(503).send({ ok: false, error: 'The database cannot be reached.' });
    }
  });

  // The signed-in account and the organizations it belongs to. `secondFactorRequired`: the account holds an organizer
  // role but this session has no verified second factor, so organizer screens show how to turn it on.
  app.get('/api/me', async (req) => {
    const account = me(req);
    const memberships = await access.memberships(account.id);
    return { account: { id: account.id, email: account.email }, memberships, secondFactorRequired: memberships.length > 0 && account.secondFactor === false };
  });

  app.get('/api/rider/expired-invitations', async (req) => access.expiredInvitations(me(req)));
  app.post('/api/rider/expired-invitations/:id/dismiss', async (req) => access.dismissExpiredInvitation(me(req), idParam.parse(req.params).id));

  // Only the organizations the caller belongs to, with the caller's roles in each.
  app.get('/api/organizations', async (req) => {
    const mine = new Map((await access.memberships(me(req).id)).map((m) => [m.organizationId, m.roles]));
    return (await repo.listOrganizations([...mine.keys()])).map((o) => ({ ...o, roles: mine.get(o.id)! }));
  });

  // Anyone signed in can start an organization and becomes its owner.
  app.post('/api/organizations', async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(1, 'Enter an organization name.').max(120) }).parse(req.body);
    const org = await db.transaction(async () => {
      const created = await repo.createOrganization(body.name);
      await access.grant(created.id, me(req), 'owner', me(req).id);
      return created;
    });
    return reply.status(201).send(org);
  });

  // People and roles. Owners only.
  const memberBody = z.object({ email: z.string().trim().email('Enter an email address.').max(254), role: z.enum(ROLES) });
  // A Team row as it was shown.
  const shownRow = memberBody.extend({ revision: z.string().min(1).max(64) });
  app.get('/api/organizations/:id/members', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    return access.listMembers(id);
  });
  app.post('/api/organizations/:id/members', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role, retryAttempt } = memberBody.extend({ retryAttempt: z.string().min(1).max(64).optional() }).parse(req.body);
    return retryAttempt ? access.retryInvitation(id, email, role, retryAttempt, me(req)) : access.addMember(id, email, role, me(req));
  });
  // Its own route, so a server from before it answers 404 instead of treating Resend as Add.
  app.post('/api/organizations/:id/invitations/resend', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role, revision } = shownRow.parse(req.body);
    return access.addMember(id, email, role, me(req), revision);
  });
  // Its own route, so a server from before it answers 404 instead of treating this as Add or Resend.
  app.post('/api/organizations/:id/invitations/send-without-extending', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role, revision } = shownRow.parse(req.body);
    return access.sendWithoutExtending(id, email, role, revision, me(req));
  });
  app.post('/api/organizations/:id/invitations/allow', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role } = memberBody.parse(req.body);
    return access.allowInvitation(id, email, role, me(req));
  });
  app.post('/api/organizations/:id/members/remove', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    // Team screens from before revisions post here for both Remove and Cancel, and cannot say which row they mean.
    throw new HttpError(409, 'This screen is out of date, so nothing was removed. Reload the page and try again.');
  });
  app.post('/api/organizations/:id/members/revoke', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role, revision } = shownRow.parse(req.body);
    return access.removeMember(id, email, role, revision, me(req));
  });
  app.post('/api/organizations/:id/invitations/cancel', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const { email, role, revision } = shownRow.parse(req.body);
    return access.cancelInvitation(id, email, role, revision, me(req));
  });
  // An owner hands their owner role to a signed-in teammate. Recorded in the role history.
  app.post('/api/organizations/:id/ownership-transfer', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'members.manage');
    const body = memberBody.pick({ email: true }).parse(req.body);
    return access.transferOwnership(id, body.email, me(req));
  });

  app.post('/api/organizations/:id/events', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'event.edit');
    const input = newEventSchema.parse(req.body);
    const record = await repo.createEvent(id, configFromTemplate(input));
    return reply.status(201).send(await eventPayload(record.id, true));
  });

  // Starts the next edition: a new draft in the same organization from this event's setup, with fresh ids and nothing
  // about riders, payments or signatures. Copies the latest published version, or the draft if it was never published.
  app.post('/api/events/:id/copy', async (req, reply) => {
    const { id } = await onEvent(req, 'event.edit');
    const { name } = z.object({ name: z.string().trim().min(1, 'Name the new event.').max(120).refine((s) => !s.includes('\u0000'), 'Remove the hidden character from the name.') }).parse(req.body);
    const draft = await repo.getEvent(id);
    // The version number and the configuration come from the same published record, so a publish in between cannot
    // pair a newer configuration with an older number.
    const published = draft.publishedVersion === null ? null : await repo.getPublished(id);
    const source = published?.config ?? draft.config;
    const config = copyEventConfig(source, { eventId: id, version: published?.version ?? null, eventName: source.event.name }, name, clock().toISOString());
    const record = await repo.createEvent(draft.organizationId, config);
    return reply.status(201).send(await eventPayload(record.id, true));
  });

  // Organization templates: save an event's published setup, list them, and start a new draft from one. Editors only.
  // A NUL character cannot be stored in a PostgreSQL text column, so a name with one is refused here with 400.
  const noNul = (s: string) => !s.includes('\u0000');
  const templateName = z.object({ name: z.string().trim().min(1, 'Name the template.').max(80).refine(noNul, 'Remove the hidden character from the name.') });
  app.post('/api/events/:id/templates', async (req, reply) => {
    const { id } = await onEvent(req, 'event.edit');
    const { name } = templateName.parse(req.body);
    const { organizationId } = await repo.getEvent(id);
    return reply.status(201).send(await orgTemplates.save(organizationId, id, name, me(req).id));
  });
  app.get('/api/organizations/:id/templates', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrg(me(req), id, 'event.edit');
    return orgTemplates.list(id);
  });
  app.post('/api/organizations/:id/templates/:templateId/events', async (req, reply) => {
    const { id, templateId } = z.object({ id: idStr, templateId: idStr }).parse(req.params);
    await access.requireOrg(me(req), id, 'event.edit');
    const { name } = z.object({ name: z.string().trim().min(1, 'Name the new event.').max(120).refine(noNul, 'Remove the hidden character from the name.') }).parse(req.body);
    const record = await orgTemplates.createEvent(id, templateId, name);
    return reply.status(201).send(await eventPayload(record.id, true));
  });

  app.get('/api/events/:id', async (req) => {
    const { id, roles } = await onEvent(req, 'event.view');
    return { ...(await eventPayload(id, can(roles, 'event.edit'))), roles };
  });

  app.put('/api/events/:id/config', async (req) => {
    const { id } = await onEvent(req, 'event.edit');
    const body = z.object({ revision: z.number().int(), config: savedEventConfigSchema }).parse(req.body);
    await db.transaction(async () => {
      await db.lock(eventLock(id));
      // Copy provenance is set when the draft is created, never by an ordinary save.
      body.config.event.copiedFrom = (await repo.getEvent(id)).config.event.copiedFrom;
      await repo.saveDraft(id, body.revision, body.config);
    });
    return eventPayload(id, true);
  });

  app.post('/api/events/:id/publish', async (req) => {
    const { id } = await onEvent(req, 'event.edit');
    const body = z
      .object({
        acknowledgeWarnings: z.boolean().default(false),
        // The changed categories with entries that the organizer reviewed. A bare `true` names none, so it covers no category.
        acknowledgeImpact: z.union([z.boolean(), z.array(z.string().max(200)).max(2000)]).default(false),
        acknowledgeCopiedReview: z.boolean().default(false),
        // Missing or malformed (an out-of-date page, say) counts as no review, so it gets the same 409 as a stale one.
        reviewed: z.object({ revision: z.number().int(), publishedVersion: z.number().int().nullable() }).optional().catch(undefined),
        // Only repo.publish knows whether a reason is needed, so it checks one; a malformed one counts as none.
        waiverChangeReason: z.string().optional().catch(undefined),
      })
      .parse(req.body ?? {});
    // One transaction under the event lock: the reviewed draft is the one published, and the impact is read
    // and recorded with no entry or draft change in between. repo.publish joins it as a savepoint.
    const version = await db.transaction(async () => {
      await db.lock(eventLock(id));
      // Acknowledgements and a waiver reason cover one draft against one live version.
      // Checked first, so a stale review is not asked to acknowledge a draft it never saw.
      const { revision, publishedVersion, config } = await repo.getEvent(id);
      if (body.reviewed?.revision !== revision || body.reviewed?.publishedVersion !== publishedVersion) {
        throw new HttpError(409, 'The draft or the published version changed after your review, or this page is out of date. Reload and review again before publishing.');
      }
      if (publishedVersion === null && config.event.copiedFrom && !body.acknowledgeCopiedReview) {
        throw new HttpError(422, 'Review the copied setup checklist and confirm it before publishing.');
      }
      // A change that touches riders who already entered must be reviewed, like warnings.
      const { impact } = await impactFor(id);
      if (impact && impact.categories.length > 0) {
        const n = impact.categories.length;
        if (!body.acknowledgeImpact) throw new HttpError(422, `Review who the ${n} changed ${n === 1 ? 'category' : 'categories'} with entries affect before publishing.`, impact);
        // Entries keep arriving during review: an acknowledgement covers only the categories it names (#370).
        // No entry can arrive between this check and the publish: orders.createOrder, the only writer of
        // order_entries, takes the same exclusive event lock this transaction holds.
        const reviewed = new Set(Array.isArray(body.acknowledgeImpact) ? body.acknowledgeImpact : []);
        if (impact.categories.some((c) => !reviewed.has(c.categoryId))) {
          throw new HttpError(409, 'Riders entered a changed category after your review. Review who the changes affect again before publishing.', impact);
        }
      }
      const result = await repo.publish(id, body.acknowledgeWarnings, { publishedBy: me(req).id, waiverChangeReason: body.waiverChangeReason });
      // Paid entries the change touches each get an item in the resolution workflow.
      if (impact && impact.categories.length > 0) await resolutions.record(id, result.version, impact);
      return result.version;
    });
    return { ...(await eventPayload(id, true)), publishedVersion: version };
  });

  app.get('/api/events/:id/resolutions', async (req) => {
    return resolutions.list((await onEvent(req, 'entries.manage')).id);
  });
  app.post('/api/events/:id/resolutions/:rid', async (req) => {
    const p = await onEvent(req, 'entries.manage', resolutionParams);
    const body = z
      .object({ outcome: z.enum(['kept', 'transferred', 'withdrawn']), riderNotified: z.boolean(), note: z.string().trim().min(3, 'Write what was agreed with the rider.').max(300) })
      .parse(req.body);
    return resolutions.resolve(p.id, p.rid, body.outcome, body.riderNotified, body.note);
  });

  /**
   * Change impact preview: what publishing the draft would change for riders who
   * already entered (confirmed entries and unexpired holds) under the latest published version.
   */
  async function impactFor(id: string) {
    const record = await repo.getEvent(id);
    if (record.publishedVersion === null) return { revision: record.revision, publishedVersion: null, impact: null, waiverChanged: false };
    const published = await repo.getVersion(id, record.publishedVersion);
    const rows = await db.all<{ order_id: string; category_id: string; status: string; rider_json: { firstName?: string; lastName?: string } }>(
      `SELECT oe.order_id, oe.category_id, oe.status, o.rider_json FROM order_entries oe JOIN orders o ON o.id = oe.order_id
       WHERE oe.event_id = $1 AND ${liveEntrySql('$2')} ORDER BY oe.seq`,
      [id, clock().toISOString()],
    );
    const entries: ImpactEntry[] = rows.map((r) => {
      const rider = r.rider_json;
      return {
        orderId: r.order_id,
        categoryId: r.category_id,
        status: r.status === 'confirmed' ? 'confirmed' : 'held',
        riderName: [rider.firstName, rider.lastName].filter(Boolean).join(' ') || 'Unnamed rider',
      };
    });
    return { revision: record.revision, publishedVersion: record.publishedVersion, impact: changeImpact(published, record.config, entries), waiverChanged: waiverChanged(published, record.config) };
  }

  app.get('/api/events/:id/impact', async (req) => {
    return impactFor((await onEvent(req, 'event.edit')).id);
  });

  app.get('/api/events/:id/versions/:version', async (req) => {
    const p = await onEvent(req, 'event.view', versionParams);
    return { version: p.version, config: await repo.getVersion(p.id, p.version) };
  });

  app.post('/api/events/:id/test-entries', async (req) => {
    const { id } = await onEvent(req, 'event.edit');
    const body = z
      .object({
        categoryId: z.string().min(1).max(64),
        count: z.number().int().min(1).max(500),
        riderRefs: z.array(z.string().regex(/^test-rider-[\w-]{1,40}$/)).max(500).optional(),
      })
      .parse(req.body);
    const result = await repo.addTestEntries(id, body.categoryId, body.count, body.riderRefs);
    return { result, event: await eventPayload(id, true) };
  });

  app.delete('/api/events/:id/test-entries', async (req) => {
    const { id } = await onEvent(req, 'event.edit');
    const removed = await repo.clearTestEntries(id);
    return { removed, event: await eventPayload(id, true) };
  });

  // Rider guide feedback: anonymous Yes/No totals. The limit leaves room for riders sharing one event network.
  const feedbackLimit = createAddressLimit(30, 10 * 60_000, clock);
  app.post('/api/public/rider-help-feedback', isPublic, async (req, reply) => {
    const { guide, helpful } = z.object({
      guide: z.enum(['checkout-recovery', 'race-day-readiness', 'junior-registration']),
      helpful: z.boolean(),
    }).strict().parse(req.body);
    const retryAfter = feedbackLimit(req.ip);
    if (retryAfter) {
      reply.header('Retry-After', retryAfter);
      throw new HttpError(429, 'Too many answers from this network. Try again later.');
    }
    await db.run(`
      INSERT INTO rider_help_feedback (guide, helpful_count, unhelpful_count)
      VALUES ($1, $2, $3)
      ON CONFLICT (guide) DO UPDATE SET
        helpful_count = rider_help_feedback.helpful_count + EXCLUDED.helpful_count,
        unhelpful_count = rider_help_feedback.unhelpful_count + EXCLUDED.unhelpful_count
    `, [guide, helpful ? 1 : 0, helpful ? 0 : 1]);
    return reply.status(204).send();
  });

  // Rider checkout. Uses the latest published version only.
  app.get('/api/public/events', isPublic, async () => {
    return (await repo.listPublished()).map(({ id, organizationName, config, cancellation }) => ({
      id,
      organizationName,
      cancellation,
      name: config.event.name,
      venue: config.event.venue,
      isDemo: config.event.isDemo,
      researchOnly: isResearchExample(config),
      days: config.days.map((d) => ({ date: d.date, label: d.label, races: config.races.filter((r) => r.dayId === d.id).map((r) => r.name) })),
      categoryCount: config.categories.filter((c) => c.status !== 'archived').length,
    }));
  });

  app.get('/api/demo/case-studies', async () => ({
    referenceClock: CASE_STUDY_REFERENCE_NOW,
    scenarios: buildCaseStudyScenarios().map(({ key, eventId, title, purpose, publish }) => ({ key, eventId, title, purpose, publish })),
  }));

  app.post('/api/demo/case-studies', async (req, reply) => {
    const result = await caseStudies.loadAll(() => grantCaseStudyOwner(req));
    return reply.status(result.results.some((row) => row.created) ? 201 : 200).send(result);
  });

  app.post('/api/demo/case-studies/:key', async (req, reply) => {
    const { key } = z.object({ key: z.enum(['criterium', 'road-shared-field', 'omnium', 'empty-event', 'large-event']) }).parse(req.params);
    const result = await caseStudies.load(key, () => grantCaseStudyOwner(req));
    return reply.status(result.created ? 201 : 200).send(result);
  });

  // Reset removes the case-study organization, so only its owners may run it.
  // The demo lock is held before the membership check, so the check sees an organization a load commits while this request waits.
  app.delete('/api/demo/case-studies', async (req) => {
    return db.transaction(async () => {
      await db.lock('demo:case-studies');
      if (await db.get(`SELECT 1 FROM organizations WHERE id = $1`, [CASE_STUDY_ORG_ID])) await access.requireOrg(me(req), CASE_STUDY_ORG_ID, 'members.manage');
      return caseStudies.reset();
    });
  });

  app.get('/api/public/events/:id', isPublic, async (req) => ({ ...(await orders.publicEvent(idParam.parse(req.params).id)), paymentMode: payments.mode }));

  // Rider routes (/api/rider/...) need sign-in like every route not marked public. The order belongs to the rider's account.
  app.post('/api/rider/events/:id/orders', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        clientRequestId: reservationReferenceSchema,
        selfRegistrationConfirmed: z.boolean().optional(),
        creditId: idStr.optional(),
        categoryIds: z.array(idStr).min(1).max(10),
        bundleIntent: idStr.nullable().optional(),
        rider: z.unknown(),
        waiver: z.unknown(),
        extras: z.unknown().optional(),
        offerToken: z.string().min(10).max(64).nullable().optional(),
        couponCode: z.string().trim().min(1).max(32).nullable().optional(),
      })
      .parse(req.body);
    const account = me(req);
    if (body.creditId && (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !account.email.toLowerCase().endsWith('.test'))) {
      throw new HttpError(409, 'Credit is available only in simulated checkout for a fictional account.');
    }
    return reply.status(201).send(await orders.createOrder(id, body, account.id));
  });

  // Coupons (src/server/coupons.ts). Riders check a code; the order re-checks and counts it under the event lock.
  app.post('/api/rider/events/:id/coupons/check', async (req) => {
    const { id } = idParam.parse(req.params);
    const { code } = z.object({ code: z.string().trim().min(1).max(32) }).parse(req.body);
    return coupons.check(id, code);
  });
  app.get('/api/events/:id/coupons', async (req) => {
    return coupons.list((await onEvent(req, 'event.edit')).id);
  });
  app.post('/api/events/:id/coupons', async (req, reply) => {
    const { id } = await onEvent(req, 'event.edit');
    return reply.status(201).send(await coupons.create(id, req.body));
  });
  app.post('/api/events/:id/coupons/:couponId/active', async (req) => {
    const p = await onEvent(req, 'event.edit', couponParams);
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    return coupons.setActive(p.id, p.couponId, active);
  });

  // Organizer-managed waitlists (src/server/waitlist.ts).
  app.post('/api/rider/events/:id/waitlist', async (req, reply) => reply.status(201).send(await waitlist.join(idParam.parse(req.params).id, req.body, me(req).id)));
  app.get('/api/rider/waitlist', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return waitlist.listForAccount(me(req).id);
  });
  app.post('/api/rider/waitlist/:id/leave', async (req) => waitlist.leave(idParam.parse(req.params).id, me(req).id));
  // A forwarded link cannot expose the offer to another signed-in account.
  app.get('/api/rider/offers/:token', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { token } = z.object({ token: z.string().min(10).max(64) }).parse(req.params);
    return waitlist.offerByToken(token, me(req).id);
  });
  app.get('/api/events/:id/waitlist', async (req) => {
    return waitlist.list((await onEvent(req, 'entries.manage')).id);
  });
  app.post('/api/events/:id/waitlist/:entryId/offer', async (req) => {
    const p = await onEvent(req, 'entries.manage', waitlistParams);
    return waitlist.offer(p.id, p.entryId);
  });
  app.post('/api/events/:id/waitlist/:entryId/remove', async (req) => {
    const p = await onEvent(req, 'entries.manage', waitlistParams);
    return waitlist.remove(p.id, p.entryId);
  });

  // A rider sees their own orders; organizers who may see orders see their events' orders.
  app.get('/api/orders/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    const event = await db.get<{ event_id: string }>('SELECT event_id FROM orders WHERE id = $1', [id]);
    if (!event) throw new HttpError(404, 'Order not found.');
    // Check first, so a caller with no access never waits on the event lock; then again under it.
    await access.requireOrderAccess(account, { orderId: id }, { rider: true, juniorViewer: true, permission: 'orders.view' });
    // The shared event lock keeps the access check and the read on one side of a rider transfer, which changes who may see the order.
    return db.transaction(async () => {
      await db.lockShared(eventLock(event.event_id));
      const kind = await access.requireOrderAccess(account, { orderId: id }, { rider: true, juniorViewer: true, permission: 'orders.view' });
      const order = await orders.getOrder(id);
      return kind === 'rider' ? order : omitStaffEmergencyContact(order);
    });
  });

  // The signed-in person's own registrations, plus those of juniors who named them as their login.
  app.get('/api/rider/registrations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return orders.listForAccount(me(req));
  });

  app.get('/api/rider/orders/:id/participant-history', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return orders.participantHistory(id, me(req).id);
  });

  // Explicitly managed juniors, private guardian acceptance, and the junior's read-only login.
  app.post('/api/support/juniors/:id/claim', async (req) => profileClaims.approve(me(req), idParam.parse(req.params).id, req.body));
  app.get('/api/support/accounts/:id/duplicate-junior-claims', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return profileClaims.reviewDuplicates(me(req), idParam.parse(req.params).id);
  });
  app.get('/api/rider/juniors', async (req) => juniors.list(me(req).id));
  app.get('/api/rider/guardian-invitations', async (req) => juniors.receivedInvitations(me(req)));
  app.post('/api/rider/guardian-invitations/:id/accept', async (req) => {
    z.object({ acknowledge: z.literal(true) }).parse(req.body);
    return juniors.accept(me(req), idParam.parse(req.params).id);
  });
  app.get('/api/rider/juniors/:id/guardians', async (req) => juniors.relationships(me(req), idParam.parse(req.params).id));
  app.post('/api/rider/juniors/:id/guardians/:relationshipId/remove', async (req) => {
    const { id, relationshipId } = idParam.extend({ relationshipId: idStr }).parse(req.params);
    const { reason } = guardianRemovalSchema.parse(req.body);
    return juniors.removeGuardian(me(req), id, relationshipId, reason);
  });
  app.get('/api/rider/juniors/:id/guardian-invitations', async (req) => juniors.invitations(me(req), idParam.parse(req.params).id));
  app.post('/api/rider/juniors/:id/guardian-invitations', async (req) => {
    const { email } = z.object({ email: z.string().trim().email('Enter a guardian email address.').max(254) }).parse(req.body);
    return juniors.invite(me(req), idParam.parse(req.params).id, email);
  });
  app.post('/api/rider/juniors/:id/guardian-invitations/:invitationId/cancel', async (req) => {
    const { id, invitationId } = idParam.extend({ invitationId: idStr }).parse(req.params);
    return juniors.cancelInvitation(me(req), id, invitationId);
  });
  app.post('/api/rider/juniors/:id/viewer', async (req) => {
    const { id } = idParam.parse(req.params);
    const { email } = z.object({ email: z.string().trim().email('Enter the junior’s email.').max(254).nullable() }).parse(req.body);
    return juniors.setViewer(me(req), id, email);
  });

  // The adult placing account or a current authorized junior guardian may pay or cancel.
  /**
   * Runs a rider action that answers with the order, with the access check under the event lock: a rider transfer
   * (which takes the same lock) changes who may see the order, so the check and the answer cannot straddle one.
   * The functions called here take the event lock first themselves, so the lock order is unchanged.
   */
  async function asOrderRider<T>(account: Account, target: string | { orderId: string } | { entryId: string }, run: () => Promise<T>, opts: { readOnly?: boolean } = {}): Promise<T> {
    const ref = typeof target === 'string' ? { orderId: target } : target;
    const row = 'entryId' in ref
      ? await db.get<{ event_id: string }>('SELECT event_id FROM order_entries WHERE id = $1', [ref.entryId])
      : await db.get<{ event_id: string }>('SELECT event_id FROM orders WHERE id = $1', [ref.orderId]);
    if (!row) throw new HttpError(404, 'entryId' in ref ? 'Entry not found.' : 'Order not found.');
    // Check first, so a caller with no access never waits on another event's lock; then again under the lock.
    await access.requireOrderAccess(account, ref, { rider: true });
    return db.transaction(async () => {
      // A read takes the shared lock; it must not then call code that takes the exclusive one.
      if (opts.readOnly) await db.lockShared(eventLock(row.event_id));
      else await db.lock(eventLock(row.event_id));
      await access.requireOrderAccess(account, ref, { rider: true });
      return run();
    });
  }

  app.post('/api/orders/:id/payment', async (req) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    // With a real provider connected, only a verified provider notification can mark an order paid.
    if (payments.mode !== 'simulated') {
      await access.requireOrderAccess(account, { orderId: id }, { rider: true });
      throw new HttpError(409, 'This build takes payment through Stripe test mode. Use the payment page.');
    }
    return asOrderRider(account, id, async () => {
      const body = z.object({ attemptId: z.string().min(8).max(64), outcome: z.enum(['success', 'failure']) }).parse(req.body);
      // The order was paid by someone else and handed over; no further payment is recorded against it.
      if (await orderWasTransferred(db, id)) throw new HttpError(409, 'This registration was transferred to you and is already paid.');
      return orders.pay(id, body.attemptId, body.outcome);
    });
  });

  // Stripe hosted Checkout (test mode): opens or reuses the order's payment page.
  app.post('/api/orders/:id/checkout-session', async (req) => {
    const { id } = idParam.parse(req.params);
    // Not under the event lock: the Stripe call can be slow. The answer is a payment link with no rider details,
    // and a transferred (already paid) order cannot start checkout.
    await access.requireOrderAccess(me(req), { orderId: id }, { rider: true });
    return payments.startCheckout(id);
  });

  app.post('/api/events/:id/cancellation-confirmation-preview', async (req) => {
    const { id } = await onEvent(req, 'payments.refund');
    return cancellationConfirmations.preview(id, cancellationSelectionSchema.parse(req.body));
  });
  app.post('/api/events/:id/cancellation-confirmations', async (req) => {
    const { id } = await onEvent(req, 'payments.refund');
    return cancellationConfirmations.confirm(id, me(req).id, cancellationConfirmationSchema.parse(req.body));
  });
  app.get('/api/events/:id/cancellation-confirmations/:confirmationId', async (req) => {
    const { id, confirmationId } = await onEvent(req, 'payments.refund', z.object({ id: z.string().min(1).max(64), confirmationId: z.string().min(1).max(64) }));
    return cancellationConfirmations.get(id, confirmationId);
  });
  app.get('/api/events/:id/cancellation-confirmations/:confirmationId/financial-preflight', async (req) => {
    const { id, confirmationId } = await onEvent(req, 'payments.refund', z.object({ id: z.string().min(1).max(64), confirmationId: z.string().min(1).max(64) }));
    return cancellationFinancialPreflight.assess(id, confirmationId);
  });
  app.get('/api/events/:id/cancellation-confirmations/:confirmationId/execution-check', async (req) => {
    const { id, confirmationId } = await onEvent(req, 'payments.refund', z.object({ id: z.string().min(1).max(64), confirmationId: z.string().min(1).max(64) }));
    return cancellationExecution.check(id, confirmationId);
  });
  app.post('/api/events/:id/cancellation-executions', async (req) => {
    const { id } = await onEvent(req, 'payments.refund');
    return cancellationExecution.execute(id, me(req).id, cancellationExecutionSchema.parse(req.body));
  });
  app.get('/api/events/:id/cancellation-executions/:executionId', async (req) => {
    const { id, executionId } = await onEvent(req, 'payments.refund', z.object({ id: z.string().min(1).max(64), executionId: z.string().min(1).max(64) }));
    return cancellationExecution.get(id, executionId);
  });

  app.post('/api/events/:id/cancellation-impact-preview', async (req) => {
    const { id } = await onEvent(req, 'payments.refund');
    return cancellationImpact.preview(id, cancellationSelectionSchema.parse(req.body));
  });

  app.post('/api/events/:id/cancellation-allocation-preview', async (req) => {
    const { id } = await onEvent(req, 'payments.refund');
    return cancellationAllocations.preview(id, cancellationSelectionSchema.parse(req.body));
  });

  app.post('/api/events/:id/demo-credits', async (req, reply) => {
    const { id } = await onEvent(req, 'payments.refund');
    const event = await repo.getEvent(id);
    const { config } = await repo.getPublished(id);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !config.event.isDemo) {
      throw new HttpError(409, 'Credit issuance is available only for published fictional events using simulated payments.');
    }
    const result = await issueDemoCredit(db, { id, organizationId: event.organizationId }, me(req).id, req.body, clock());
    return reply.code(result.reused ? 200 : 201).send(result);
  });

  // A withdrawn, cash-paid fictional entry returned as credit under its accepted policy.
  app.post('/api/events/:id/demo-withdrawal-credits', async (req, reply) => {
    const { id } = await onEvent(req, 'payments.refund');
    const event = await repo.getEvent(id);
    const { config } = await repo.getPublished(id);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !config.event.isDemo) {
      throw new HttpError(409, 'Credit issuance is available only for published fictional events using simulated payments.');
    }
    const result = await issueWithdrawalCredit(db, repo, { id, organizationId: event.organizationId }, me(req).id, req.body, clock());
    return reply.code(result.reused ? 200 : 201).send(result);
  });

  app.get('/api/rider/demo-credits', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Credit is unavailable.');
    reply.header('Cache-Control', 'no-store');
    return listDemoCredits(db, me(req).id, clock());
  });

  app.get('/api/rider/events/:id/demo-credits', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Credit is unavailable.');
    const { config } = await repo.getPublished(id);
    if (!config.event.isDemo) throw new HttpError(404, 'Credit is unavailable.');
    const event = await repo.getEvent(id);
    reply.header('Cache-Control', 'no-store');
    return listDemoCredits(db, me(req).id, clock(), event.organizationId);
  });

  app.post('/api/events/:id/demo-credit-returns', async (req, reply) => {
    const { id } = await onEvent(req, 'payments.refund');
    const { config } = await repo.getPublished(id);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !config.event.isDemo) {
      throw new HttpError(404, 'Credit returns are unavailable.');
    }
    const result = await returnDemoEntryCredit(db, repo, id, me(req).id, req.body, clock());
    return reply.code(result.reused ? 200 : 201).send(result);
  });

  app.post('/api/events/:id/demo-mixed-returns', async (req, reply) => {
    const { id } = await onEvent(req, 'payments.refund');
    const { config } = await repo.getPublished(id);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !config.event.isDemo) {
      throw new HttpError(404, 'Credit returns are unavailable.');
    }
    const result = await refundMixedDemoEntry(db, repo, id, me(req).id, req.body, clock());
    return reply.code(result.reused ? 200 : 201).send(result);
  });

  // Refunds: money back to the rider from one payment, optionally for one entry. Owner or finance role.
  app.get('/api/orders/:id/refund-policy-preview', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { orderId: id }, { permission: 'payments.refund' });
    const { reason } = z.object({ reason: z.enum(['withdrawal', 'organizer_cancellation']) }).strict().parse(req.query);
    return refunds.policyPreview(id, reason);
  });
  app.get('/api/orders/:id/refunds', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { orderId: id }, { permission: 'orders.view' });
    return refunds.list(id);
  });
  app.post('/api/orders/:id/refunds', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { orderId: id }, { permission: 'payments.refund' });
    const result = await refunds.request(id, req.body, me(req).id);
    return { ...omitStaffEmergencyContact(await orders.getOrder(id)), ...result };
  });
  app.post('/api/refunds/:id/retry', async (req) => {
    const { id } = idParam.parse(req.params);
    const orderId = await refunds.orderOf(id);
    await access.requireOrderAccess(me(req), { orderId }, { permission: 'payments.refund' });
    await refunds.retry(id);
    return omitStaffEmergencyContact(await orders.getOrder(orderId));
  });

  // Stripe notifications. Public, because Stripe calls it; trusted only after the signature on the raw body verifies.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    scope.post('/api/payments/stripe/webhook', isPublic, async (req) => {
      const signature = req.headers['stripe-signature'];
      return payments.handleWebhook(String(req.body ?? ''), Array.isArray(signature) ? signature[0] : signature);
    });
  });

  // Resend delivery notifications. Registered only when the signing secret is set, and never in production.
  // Public, because Resend calls it; trusted only after the signature on the raw body verifies. It sends nothing.
  if (emailWebhookSecret) {
    const webhookSecret = emailWebhookSecret;
    app.register(async (scope) => {
      scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
      scope.post('/api/email/resend/webhook', isPublic, async (req) => {
        try {
          await recordResendDelivery(db, webhookSecret, String(req.body ?? ''), {
            id: req.headers['svix-id'],
            timestamp: req.headers['svix-timestamp'],
            signature: req.headers['svix-signature'],
          }, clock());
        } catch (err) {
          if (err instanceof ResendWebhookRejected) throw new HttpError(400, err.message);
          throw err;
        }
        return { received: true };
      });
    });
  }

  app.post('/api/orders/:id/cancel', async (req) => {
    const { id } = idParam.parse(req.params);
    return asOrderRider(me(req), id, () => orders.cancel(id));
  });

  app.post('/api/events/:id/reservation-status', async (req, reply) => {
    const { id, roles } = await onEvent(req, 'orders.view');
    const { reference } = z.object({ reference: reservationLookupSchema }).parse(req.body);
    reply.header('Cache-Control', 'no-store');
    const result = await orders.lookupReservation(id, reference);
    return { ...result, releaseEnabled: staffHoldRelease && result.releaseEnabled && can(roles, 'entries.manage') };
  });

  app.post('/api/events/:id/reservation-release', async (req, reply) => {
    const { id } = await onEvent(req, 'entries.manage');
    if (!staffHoldRelease) throw new HttpError(409, 'Staff hold release is turned off on this server. Ask the treasurer to review the hold.');
    const { reference, reason } = z.object({
      reference: reservationLookupSchema,
      riderRequested: z.literal(true),
      reason: staffReleaseReasonSchema,
    }).parse(req.body);
    reply.header('Cache-Control', 'no-store');
    const staff = {
      accountId: me(req).id,
      reason,
      // Checked again under the event and membership locks: the role cannot be removed between this check and the release.
      authorize: () => access.requireEventUntilSaved(me(req), id, 'entries.manage'),
    };
    return { order: await orders.releaseReservation(id, reference, staff), releaseEnabled: false };
  });

  app.get('/api/events/:id/orders', async (req) => {
    const { id } = await onEvent(req, 'orders.view');
    const { q } = z.object({ q: z.string().max(120).optional() }).parse(req.query);
    return (await orders.listOrders(id, q ?? '')).map(omitStaffEmergencyContact);
  });

  const eventOrderParams = z.object({ id: idStr, orderId: idStr });
  const emailRecordParams = z.object({ id: idStr, recordId: idStr });
  const retryRefusal: Record<OrganizerRiderEmailKind, string> = {
    waitlist_offer: 'This offer email cannot be retried now.',
    registration_receipt: 'This receipt email cannot be retried now.',
    registration_confirmation: 'This confirmation cannot be retried now.',
    refund_notice: 'This refund email cannot be retried now.',
    entry_change_notice: 'This entry change email cannot be retried now.',
    withdrawal_decline_notice: 'This decline email cannot be retried now.',
  };
  function registerRiderEmailControls(path: string, kind: OrganizerRiderEmailKind, field: 'confirmation' | 'receipt' | 'offerEmail' | 'notice') {
    app.get(path, async (req, reply) => {
      const { id, recordId } = await onEvent(req, 'entries.manage', emailRecordParams);
      reply.header('Cache-Control', 'no-store');
      return { [field]: await mailer.riderEmailStatus(kind, id, recordId) };
    });

    app.post(`${path}/retry`, async (req, reply) => {
      const { id, recordId } = emailRecordParams.parse(req.params);
      const account = me(req);
      const attempt = await db.transaction(async () => {
        await access.requireEventUntilSaved(account, id, 'entries.manage');
        return mailer.recordRiderEmailRetry(kind, id, recordId, account.id);
      });
      if (!attempt) throw new HttpError(409, retryRefusal[kind]);
      const result = await mailer.dispatch(attempt.id, account.id, kind);
      if (result === 'refused') throw new HttpError(403, 'Your role in this organization does not allow this.');
      await access.requireEvent(account, id, 'entries.manage');
      reply.header('Cache-Control', 'no-store');
      return { [field]: await mailer.riderEmailStatus(kind, id, recordId) };
    });
  }
  registerRiderEmailControls('/api/events/:id/orders/:recordId/confirmation-delivery', 'registration_confirmation', 'confirmation');
  registerRiderEmailControls('/api/events/:id/orders/:recordId/receipt-delivery', 'registration_receipt', 'receipt');
  registerRiderEmailControls('/api/events/:id/waitlist/:recordId/offer-email', 'waitlist_offer', 'offerEmail');
  registerRiderEmailControls('/api/events/:id/refunds/:recordId/notice-delivery', 'refund_notice', 'notice');
  registerRiderEmailControls('/api/events/:id/entry-changes/:recordId/notice-delivery', 'entry_change_notice', 'notice');
  registerRiderEmailControls('/api/events/:id/withdrawal-requests/:recordId/notice-delivery', 'withdrawal_decline_notice', 'notice');

  // Organizer corrections to rider details. A reason is required and every correction is kept.
  app.post('/api/orders/:id/rider-corrections', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { orderId: id }, { permission: 'entries.manage' });
    const body = z.object({ changes: riderCorrectionSchema, reason: z.string().trim().min(3, 'Write why the details are being corrected.').max(300) }).parse(req.body);
    return omitStaffEmergencyContact(await orders.correctRider(id, body.changes, body.reason, me(req).id));
  });

  // Organizer transfers and withdrawals of paid entries. A reason is required and logged.
  app.post('/api/order-entries/:id/transfer', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { entryId: id }, { permission: 'entries.manage' });
    const body = z.object({ toCategoryId: z.string().min(1).max(64), reason: z.string().trim().min(3, 'Write why the entry is moving.').max(300) }).parse(req.body);
    return omitStaffEmergencyContact(await orders.transferEntry(id, body.toCategoryId, body.reason));
  });
  // Rider-requested withdrawal: the rider sees the policy effect and asks; an organizer decides. No refund happens here.
  app.get('/api/rider/order-entries/:id/withdrawal', async (req) => {
    const { id } = idParam.parse(req.params);
    return asOrderRider(me(req), { entryId: id }, async () => {
      return { preview: await withdrawalRequests.preview(id), openRequest: await withdrawalRequests.openFor(id) };
    });
  });
  app.post('/api/rider/order-entries/:id/withdrawal-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    return asOrderRider(account, { entryId: id }, async () => {
      const body = z.object({
        clientRequestId: z.string().min(8).max(128),
        reason: z.string().trim().min(3, 'Write why you want to withdraw.').max(300),
        // What the rider was shown; a changed category or policy amount is refused so they can review it.
        expectedCategoryId: z.string().min(1).max(64),
        expectedReturnAs: z.enum(['cash', 'credit', 'rider_choice']).nullable(),
        expectedAmountCents: z.number().int().nonnegative().nullable(),
      }).parse(req.body);
      reply.code(201);
      return withdrawalRequests.request(id, account.id, body);
    });
  });
  app.post('/api/rider/order-entries/:id/demo-deferral-preview', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !account.email.toLowerCase().endsWith('.test')) {
      throw new HttpError(404, 'Deferral preview is unavailable.');
    }
    // Not under asOrderRider: the deferral service locks the source and destination events in sorted order itself,
    // and takes the account, so a transfer in between is caught there.
    await access.requireOrderAccess(account, { entryId: id }, { rider: true });
    const target = z.object({ eventId: idStr, categoryId: idStr, racingAge: z.number().int().min(1).max(120) }).strict().parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return previewDemoDeferral(db, repo, orders, account.id, id, target);
  });

  app.post('/api/rider/order-entries/:id/demo-deferral-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !account.email.toLowerCase().endsWith('.test')) {
      throw new HttpError(404, 'Deferral requests are unavailable.');
    }
    // Not under asOrderRider, for the same lock-order reason as the preview.
    await access.requireOrderAccess(account, { entryId: id }, { rider: true });
    const target = z.object({
      eventId: idStr, categoryId: idStr, racingAge: z.number().int().min(19).max(120),
      expectedEntryCents: z.number().int().nonnegative(), waiver: waiverAcceptanceSchema,
    }).strict().parse(req.body);
    const result = await requestDemoDeferral(db, repo, orders, account.id, id, target, clock().toISOString());
    reply.code(201).header('Cache-Control', 'no-store');
    return result;
  });
  app.get('/api/rider/order-entries/:id/demo-deferral-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated' || !account.email.toLowerCase().endsWith('.test')) {
      throw new HttpError(404, 'Deferral requests are unavailable.');
    }
    return asOrderRider(account, { entryId: id }, async () => {
      reply.header('Cache-Control', 'no-store');
      return riderDemoDeferral(db, account.id, id);
    });
  });

  // Rider transfer to another person (owner decisions, December 4, 2026): offer and cancel; src/server/riderTransfers.ts.
  app.get('/api/rider/orders/:id/transfer', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    reply.header('Cache-Control', 'no-store');
    const account = me(req);
    return asOrderRider(account, id, () => riderTransfers.status(id, account.id), { readOnly: true });
  });
  app.post('/api/rider/orders/:id/transfer', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    return asOrderRider(account, { orderId: id }, async () => {
      reply.code(201).header('Cache-Control', 'no-store');
      return riderTransfers.offer(id, account, req.body);
    });
  });
  app.post('/api/rider/orders/:id/transfer/:offerId/cancel', async (req) => {
    const { id, offerId } = z.object({ id: idStr, offerId: idStr }).parse(req.params);
    return asOrderRider(me(req), id, () => riderTransfers.cancel(id, offerId));
  });

  // Organizer audit of accepted transfers, including the replaced rider details, corrections and change reasons.
  app.get('/api/events/:id/rider-transfers', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return riderTransfers.listAccepted((await onEvent(req, 'entries.manage')).id);
  });

  // The recipient's side: only the account signed in with the named email sees or accepts the offer.
  const transferToken = z.object({ token: z.string().min(16).max(64) });
  app.get('/api/rider/transfers/:token', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return riderTransfers.recipientView(transferToken.parse(req.params).token, me(req));
  });
  app.post('/api/rider/transfers/:token/accept', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return riderTransfers.accept(transferToken.parse(req.params).token, me(req), req.body);
  });

  // Credit-based deferral (owner decision, December 4, 2026): rider acknowledges credit-only, staff approve, credit expires in 12 months.
  const creditDeferralsOff = () => process.env.NODE_ENV === 'production' || payments.mode !== 'simulated';
  app.post('/api/rider/order-entries/:id/demo-credit-deferral-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    if (creditDeferralsOff() || !account.email.toLowerCase().endsWith('.test')) throw new HttpError(404, 'Credit deferral is unavailable.');
    return asOrderRider(account, { entryId: id }, async () => {
      reply.code(201).header('Cache-Control', 'no-store');
      return requestCreditDeferral(db, account.id, id, req.body, clock());
    });
  });
  app.get('/api/rider/order-entries/:id/demo-credit-deferral-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    if (creditDeferralsOff() || !account.email.toLowerCase().endsWith('.test')) throw new HttpError(404, 'Credit deferral is unavailable.');
    return asOrderRider(account, { entryId: id }, async () => {
      reply.header('Cache-Control', 'no-store');
      return riderCreditDeferral(db, account.id, id);
    });
  });
  app.get('/api/events/:id/demo-credit-deferral-requests', async (req, reply) => {
    if (creditDeferralsOff()) throw new HttpError(404, 'Credit deferral is unavailable.');
    const { id } = await onEvent(req, 'entries.manage');
    reply.header('Cache-Control', 'no-store');
    return listCreditDeferrals(db, id);
  });
  app.post('/api/events/:id/demo-credit-deferral-requests/:requestId/approve', async (req, reply) => {
    if (creditDeferralsOff()) throw new HttpError(404, 'Credit deferral is unavailable.');
    const { id, requestId } = await onEvent(req, 'payments.refund', z.object({ id: idStr, requestId: idStr }));
    // Credit deferral is the fallback when no suitable later place exists; staff confirm that before credit is issued.
    z.object({ confirmNoSuitablePlace: z.literal(true, { message: 'Confirm that no suitable later place is available.' }) }).strict().parse(req.body ?? {});
    const account = me(req);
    reply.header('Cache-Control', 'no-store');
    return approveCreditDeferral(db, orders, id, requestId, account.id, clock, () => access.requireEventUntilSaved(account, id, 'payments.refund'));
  });
  app.post('/api/events/:id/demo-credit-deferral-requests/:requestId/decline', async (req, reply) => {
    if (creditDeferralsOff()) throw new HttpError(404, 'Credit deferral is unavailable.');
    const { id, requestId } = await onEvent(req, 'entries.manage', z.object({ id: idStr, requestId: idStr }));
    // Count characters (code points) as the database CHECK does, so emoji cannot slip past the minimum.
    const { reason } = z.object({ reason: z.string().trim().refine((v) => !v.includes('\0'), 'The reason contains an unsupported character.').refine((v) => [...v].length >= 3 && [...v].length <= 300, 'Write a reason of 3 to 300 characters.') }).strict().parse(req.body);
    const account = me(req);
    reply.header('Cache-Control', 'no-store');
    return declineCreditDeferral(db, id, requestId, account.id, reason, clock().toISOString(), () => access.requireEventUntilSaved(account, id, 'entries.manage'));
  });

  app.get('/api/events/:id/demo-deferral-requests', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Deferral requests are unavailable.');
    const { id } = await onEvent(req, 'entries.manage');
    reply.header('Cache-Control', 'no-store');
    return db.all(`
      SELECT id, source_entry_id AS "sourceEntryId", destination_event_id AS "destinationEventId",
        destination_category_id AS "destinationCategoryId", entry_cents AS "entryCents", requested_at AS "requestedAt"
      FROM direct_deferral_requests WHERE source_event_id = $1 AND declined_at IS NULL AND approved_at IS NULL ORDER BY requested_at, id
    `, [id]);
  });

  app.get('/api/events/:id/demo-deferral-requests/:requestId', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Deferral requests are unavailable.');
    const { id, requestId } = await onEvent(req, 'entries.manage', z.object({ id: idStr, requestId: idStr }));
    reply.header('Cache-Control', 'no-store');
    return reviewDemoDeferral(db, repo, orders, id, requestId,
      (destinationId) => access.requireEvent(me(req), destinationId, 'entries.manage'));
  });

  app.post('/api/events/:id/demo-deferral-requests/:requestId/approve', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Deferral requests are unavailable.');
    const { id, requestId } = await onEvent(req, 'entries.manage', z.object({ id: idStr, requestId: idStr }));
    const account = me(req);
    reply.header('Cache-Control', 'no-store');
    return approveDemoDeferral(db, repo, orders, id, requestId, account.id, clock().toISOString(),
      (eventId) => access.requireEventUntilSaved(account, eventId, 'entries.manage'));
  });

  app.post('/api/events/:id/demo-deferral-requests/:requestId/refund', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Deferral refunds are unavailable.');
    const { id, requestId } = await onEvent(req, 'payments.refund', z.object({ id: idStr, requestId: idStr }));
    const { reason } = z.object({ reason: z.enum(['withdrawal', 'organizer_cancellation']).optional() }).strict().parse(req.body ?? {});
    const account = me(req);
    reply.header('Cache-Control', 'no-store');
    return refunds.refundDeferral(id, requestId, account.id,
      (eventId) => access.requireEventUntilSaved(account, eventId, 'payments.refund'), reason);
  });

  app.post('/api/events/:id/demo-deferral-requests/:requestId/decline', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || payments.mode !== 'simulated') throw new HttpError(404, 'Deferral requests are unavailable.');
    const { id, requestId } = await onEvent(req, 'entries.manage', z.object({ id: idStr, requestId: idStr }));
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
    const account = me(req);
    reply.header('Cache-Control', 'no-store');
    return declineDemoDeferral(db, id, requestId, account.id, reason, clock().toISOString(),
      () => access.requireEventUntilSaved(account, id, 'entries.manage'));
  });

  app.get('/api/rider/order-entries/:id/transfer-options', async (req) => {
    const { id } = idParam.parse(req.params);
    return asOrderRider(me(req), { entryId: id }, async () => {
      return withdrawalRequests.transferOptions(id);
    });
  });
  app.post('/api/rider/order-entries/:id/transfer-requests', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = me(req);
    return asOrderRider(account, { entryId: id }, async () => {
      const body = z.object({
        clientRequestId: z.string().min(8).max(128),
        reason: z.string().trim().min(3, 'Write why you want to move to another category.').max(300),
        toCategoryId: idStr,
        // What the rider was shown; a changed category or price is refused so they can review it.
        expectedCategoryId: z.string().min(1).max(64),
        expectedNewPriceCents: z.number().int().nonnegative(),
      }).parse(req.body);
      reply.code(201);
      return withdrawalRequests.requestTransfer(id, account.id, body);
    });
  });
  // Named Registrations views, private to the caller; access to the event is checked on every request.
  app.get('/api/events/:id/saved-views', async (req) => savedViews.list((await onEvent(req, 'orders.view')).id, me(req).id));
  app.post('/api/events/:id/saved-views', async (req) => {
    const { id } = await onEvent(req, 'orders.view');
    const body = z.object({ name: z.string().trim().min(1, 'Name the view.').max(60), filter: savedViewFilterSchema, scope: z.enum(['event', 'organization']).optional() }).parse(req.body);
    return savedViews.save(id, me(req).id, body.name, body.filter, body.scope);
  });
  app.delete('/api/events/:id/saved-views/:viewId', async (req) => {
    const { id } = await onEvent(req, 'orders.view');
    const { viewId } = z.object({ viewId: idStr }).parse(req.params);
    return savedViews.remove(id, me(req).id, viewId);
  });
  // Omnium nominations: owners and registration managers review each one; payment and readiness are separate.
  app.get('/api/events/:id/omnium-nominations', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    return omniumNominations.list(id, (await orders.listOrders(id)).filter(isLiveOrder));
  });
  app.post('/api/events/:id/omnium-nominations/:orderId/review', async (req) => {
    const { id, orderId } = await onEvent(req, 'entries.manage', z.object({ id: idStr, orderId: idStr }));
    const { decision, reason } = z.object({
      decision: z.enum(['accepted', 'declined']),
      // Counted in characters (code points), as the database counts them, so an emoji is one character.
      reason: z.string().trim()
        .refine((s) => [...s].length >= 3, 'Give a reason of at least 3 characters.')
        .refine((s) => [...s].length <= 300, 'Shorten the reason to 300 characters.')
        .refine((s) => !s.includes('\u0000'), 'Remove the hidden character from the reason.'),
    }).parse(req.body);
    const account = me(req);
    const nominations = async () => omniumNominations.list(id, (await orders.listOrders(id)).filter(isLiveOrder));
    await omniumNominations.review(id, orderId, decision, reason, account.id, () => access.requireEventUntilSaved(account, id, 'entries.manage'), nominations);
    return nominations();
  });
  app.get('/api/events/:id/withdrawal-requests', async (req) => withdrawalRequests.list((await onEvent(req, 'entries.manage')).id));
  app.post('/api/events/:id/withdrawal-requests/bulk-preview', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const ids = z.object({ ids: z.array(idStr).min(1).max(50) }).strict().parse(req.body).ids;
    return withdrawalRequests.previewBulk(id, [...new Set(ids)]);
  });
  app.post('/api/events/:id/withdrawal-requests/bulk-approve', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { selection } = z.object({
      selection: z.array(z.object({ id: idStr, fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).min(1).max(50)
        .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, 'Select each request once.'),
    }).strict().parse(req.body);
    return withdrawalRequests.approveBulk(id, me(req).id, selection);
  });
  app.post('/api/events/:id/withdrawal-requests/:rid/approve', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { rid } = z.object({ rid: idStr }).parse(req.params);
    return withdrawalRequests.approve(id, rid, me(req).id);
  });
  app.post('/api/events/:id/withdrawal-requests/:rid/decline', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { rid } = z.object({ rid: idStr }).parse(req.params);
    const body = z.object({ reason: z.string().trim().min(3, 'Write why the entry stays.').max(300) }).parse(req.body);
    return withdrawalRequests.decline(id, rid, me(req).id, body.reason);
  });
  app.post('/api/order-entries/:id/withdraw', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { entryId: id }, { permission: 'entries.manage' });
    const body = z.object({ reason: z.string().trim().min(3, 'Write why the entry is withdrawn.').max(300) }).parse(req.body);
    return omitStaffEmergencyContact(await orders.withdrawEntry(id, body.reason));
  });

  app.post('/api/order-entries/:id/license-review', async (req) => {
    const { id } = idParam.parse(req.params);
    await access.requireOrderAccess(me(req), { entryId: id }, { permission: 'entries.manage' });
    const body = z.object({
      note: z.string().trim().max(300).optional(),
      // The rider the organizer's page showed. A correction or transfer since then refuses the review (#678). Required, so
      // a page loaded before this rule (which does not send it) is told to reload rather than reviewing blind.
      expectedRider: z.object({ firstName: z.string().max(60), lastName: z.string().max(60), licenseNumber: z.string().max(30), racingAge: z.number().int().nullable() }, {
        error: 'Reload this page and review the license again.',
      }),
    }).parse(req.body ?? {});
    return omitStaffEmergencyContact(await orders.reviewLicense(id, body.note || null, body.expectedRider));
  });

  // Race-day check-in. Volunteers see readiness and bib only.
  app.get('/api/events/:id/check-in', async (req) => {
    const { id, roles } = await onEvent(req, 'checkin');
    const q = z.object({ day: z.string().max(64).optional(), q: z.string().max(80).default('') }).parse(req.query);
    return { ...(await checkIn.list(id, q.day, q.q)), roles };
  });

  app.put('/api/events/:id/bib-settings', async (req) => {
    return checkIn.saveSettings((await onEvent(req, 'checkin.settings')).id, req.body);
  });

  app.post('/api/events/:id/check-in/:orderId', async (req) => {
    const p = await onEvent(req, 'checkin', checkInParams);
    const body = z
      .object({ dayId: z.string().min(1).max(64), bib: bibNumberSchema.nullable().default(null), durationMs: z.number().int().min(0).max(86_400_000).nullable().default(null) })
      .parse(req.body);
    return checkIn.checkIn(p.id, p.orderId, body.dayId, body.bib, body.durationMs);
  });

  app.post('/api/events/:id/check-in/:orderId/walk-up', async (req) => {
    const { id, orderId } = await onEvent(req, 'checkin', checkInParams);
    const { dayId, entryId } = z.object({ dayId: idStr, entryId: idStr }).parse(req.body);
    return checkIn.markWalkUp(id, orderId, dayId, entryId, me(req).id);
  });

  app.post('/api/events/:id/check-in/:orderId/bib/preview', async (req) => {
    const p = await onEvent(req, 'checkin', checkInParams);
    return checkIn.previewBibChange(p.id, p.orderId, bibChangeSchema.parse(req.body));
  });
  app.post('/api/events/:id/check-in/:orderId/bib', async (req) => {
    const p = await onEvent(req, 'checkin', checkInParams);
    const body = bibChangeSchema.extend({ fingerprint: bibFingerprintSchema }).parse(req.body);
    return checkIn.changeBib(p.id, p.orderId, body, body.fingerprint, me(req).id);
  });

  app.post('/api/events/:id/check-in/:orderId/undo', async (req) => {
    const p = await onEvent(req, 'checkin', checkInParams);
    const body = z.object({ dayId: z.string().min(1).max(64), reason: z.string().trim().min(3, 'Say why the check-in is being undone.').max(200) }).parse(req.body);
    return checkIn.undoCheckIn(p.id, p.orderId, body.dayId, body.reason);
  });

  app.get('/api/events/:id/automatic-bibs', async (req) => {
    const { id } = await onEvent(req, 'checkin.settings');
    return automaticBibs.list(id);
  });
  app.post('/api/events/:id/automatic-bibs', async (req) => {
    const { id } = await onEvent(req, 'checkin.settings');
    return automaticBibs.enable(id, req.body, me(req));
  });
  app.delete('/api/events/:id/automatic-bibs', async (req) => {
    const { id } = await onEvent(req, 'checkin.settings');
    return { cancelled: await automaticBibs.disable(id, me(req)) };
  });

  app.post('/api/events/:id/bibs/preview', async (req) => {
    await onEvent(req, 'checkin.settings');
    const body = bibBatchSchema.parse(req.body);
    return checkIn.previewBibs(idParam.parse(req.params).id, body);
  });
  app.post('/api/events/:id/bibs/apply', async (req) => {
    await onEvent(req, 'checkin.settings');
    const body = bibBatchSchema.extend({ fingerprint: bibFingerprintSchema }).parse(req.body);
    return checkIn.applyBibs(idParam.parse(req.params).id, body, body.fingerprint);
  });

  app.post('/api/events/:id/bibs/reassign/preview', async (req) => {
    const { id } = await onEvent(req, 'checkin.settings');
    return checkIn.previewReassignments(id, bibReassignmentSchema.parse(req.body));
  });
  app.post('/api/events/:id/bibs/reassign/apply', async (req) => {
    const { id } = await onEvent(req, 'checkin.settings');
    const body = z.object({ batch: bibReassignmentSchema, fingerprint: bibFingerprintSchema }).parse(req.body);
    return checkIn.applyReassignments(id, body.batch, body.fingerprint, me(req).id);
  });

  app.get('/api/events/:id/participant-groups', async (req, reply) => {
    const { id } = await onEvent(req, 'entries.manage');
    reply.header('Cache-Control', 'no-store');
    return identity.participantGroups(id);
  });

  const orderNumber = z.string().trim().toUpperCase().regex(/^(?:CR|DEMO)-[A-F0-9]{8}$/, 'Enter the full order reference.');
  app.post('/api/events/:id/participant-search', async (req, reply) => {
    const { id } = await onEvent(req, 'entries.manage');
    const term = z.string().trim().min(3).max(100).refine((s) => !s.includes('\0'));
    const licenseNumber = z.string().trim().max(30)
      .transform((value) => value.replace(/[^a-z0-9]/gi, '').toUpperCase())
      .pipe(z.string().min(1, 'Enter the full license number.'));
    const query = z.object({
      name: term.optional(), team: term.optional(), eventName: term.optional(), categoryName: term.optional(),
      orderNumber: orderNumber.optional(), bib: bibNumberSchema.optional(), licenseNumber: licenseNumber.optional(),
    })
      .refine((value) => Object.values(value).filter(Boolean).length === 1, 'Enter one search term.')
      .parse(req.body);
    reply.header('Cache-Control', 'no-store');
    return identity.searchParticipantOrders(id, query);
  });

  const reportingLinkPair = z.object({ orderNumbers: z.tuple([orderNumber, orderNumber]) });
  async function reportingLinkOrders(eventId: string, numbers: [string, string]) {
    const matches = await Promise.all(numbers.map((orderNumber) => identity.searchParticipantOrders(eventId, { orderNumber })));
    if (matches.some((result) => result.orders.length !== 1)) throw new HttpError(404, 'Each order reference must match one confirmed registration in this organization.');
    const [first, second] = matches.map((result) => result.orders[0]);
    return { orderIds: [first.orderId, second.orderId] as [string, string], riders: [first, second] };
  }
  app.post('/api/events/:id/adult-reporting-links/preview', async (req, reply) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { orderNumbers } = reportingLinkPair.parse(req.body);
    reply.header('Cache-Control', 'no-store');
    const { orderIds, riders } = await reportingLinkOrders(id, orderNumbers);
    const preview = await adultReportingLinks.preview(id, orderIds);
    return { review: preview.review, linked: preview.linked, riders: riders.map(({ orderId, orderNumber, eventName }) => ({
      orderNumber, eventName, riderName: preview.riders.find((rider) => rider.id === orderId)!.riderName,
    })) };
  });
  app.post('/api/events/:id/adult-reporting-links', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { orderNumbers, review, action } = reportingLinkPair.extend({
      review: z.string().regex(/^[a-f0-9]{64}$/), action: z.enum(['link', 'unlink']),
    }).parse(req.body);
    const { orderIds } = await reportingLinkOrders(id, orderNumbers);
    return adultReportingLinks.change(id, orderIds, review, action, me(req).id);
  });

  app.get('/api/events/:id/orders/:orderId/participant-history', async (req, reply) => {
    const { id, orderId } = await onEvent(req, 'entries.manage', eventOrderParams);
    reply.header('Cache-Control', 'no-store');
    return identity.eventParticipantHistory(id, orderId);
  });

  // Rider identity across orders: suggestions and organizer-confirmed links (src/server/identity.ts).
  app.get('/api/events/:id/rider-identity', async (req) => {
    return identity.overview((await onEvent(req, 'entries.manage')).id);
  });
  const pairBody = z.object({
    orderIds: z.tuple([z.string().min(1).max(64), z.string().min(1).max(64)]),
    // The names and match reasons the organizer's page showed. Required, so a page loaded before this rule is told to reload (#716).
    shown: z.object({ names: z.tuple([z.string().max(121), z.string().max(121)]), reasons: z.array(z.string().max(100)).max(5) }, { error: 'Reload this page and compare the registrations again.' }),
  });
  app.post('/api/events/:id/rider-identity/link', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { orderIds, shown } = pairBody.parse(req.body);
    return identity.link(id, orderIds[0], orderIds[1], shown);
  });
  app.post('/api/events/:id/rider-identity/dismiss', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { orderIds, shown } = pairBody.parse(req.body);
    return identity.dismiss(id, orderIds[0], orderIds[1], shown);
  });
  app.post('/api/events/:id/rider-identity/unlink', async (req) => {
    const { id } = await onEvent(req, 'entries.manage');
    const { orderId } = z.object({ orderId: idStr }).parse(req.body);
    return identity.unlink(id, orderId);
  });

  app.post('/api/events/:id/check-in-demo-riders', async (req, reply) => {
    const { id } = await onEvent(req, 'event.edit');
    return reply.status(201).send(await checkIn.addDemoRiders(id, me(req).id));
  });

  // A deliberate lookup. The response is only the contact; the audit row stores none of it.
  app.post('/api/events/:id/emergency-contact', async (req) => {
    const { id } = await onEvent(req, 'emergency.view');
    const body = z.object({
      orderId: idStr.optional(),
      entryId: idStr.optional(),
    }).strict().superRefine((value, ctx) => {
      if (Number(!!value.orderId) + Number(!!value.entryId) !== 1) {
        ctx.addIssue({ code: 'custom', message: 'Send either an order id or an entry id.', path: ['orderId'] });
      }
    }).parse(req.body);
    const target = body.orderId ? { orderId: body.orderId } : { entryId: body.entryId! };
    return emergencyContacts.view(id, me(req).id, target);
  });

  // Start lists and the sample timer export. No contact or payment data.
  app.get('/api/events/:id/start-lists', async (req) => {
    return startLists.overview((await onEvent(req, 'startlists')).id);
  });

  app.post('/api/events/:id/start-lists/:raceId/snapshots', async (req, reply) => {
    const p = await onEvent(req, 'startlists', raceParams);
    return reply.status(201).send(await startLists.snapshot(p.id, p.raceId, null));
  });

  // A time trial's rider-by-rider order for one start group, set by the organizer.
  app.put('/api/events/:id/start-lists/:raceId/time-trial-order', async (req) => {
    const p = await onEvent(req, 'startlists', raceParams);
    // Up to 10,000, the largest field a start group can have.
    const body = z.object({ startGroupId: idStr, entryIds: z.array(idStr).max(10_000), expectedOrder: z.array(idStr).max(10_000).optional() }).parse(req.body);
    return startLists.setTimeTrialOrder(p.id, p.raceId, body.startGroupId, body.entryIds, me(req).id, body.expectedOrder);
  });
  app.post('/api/events/:id/start-lists/:raceId/lock', async (req, reply) => {
    const p = await onEvent(req, 'startlists', raceParams);
    return reply.status(201).send(await startLists.lock(p.id, p.raceId, me(req).id));
  });

  // Counts for anyone who may see registrations; the money breakdown only for roles that may download the ledger.
  app.get('/api/events/:id/summary', async (req) => {
    const { id, roles } = await onEvent(req, 'orders.view');
    const list = (await orders.listOrders(id)).filter(isLiveOrder);
    return eventSummary(list, await adultReportingLinks.keyOf(id, await identity.keyOf(id)), await waitlist.statuses(id), can(roles, 'export.ledger'));
  });

  app.get('/api/events/:id/registration-pace/options', async (req, reply) => {
    const { id } = await onEvent(req, 'orders.view');
    const event = await repo.getEvent(id);
    const { config } = await repo.getPublished(id);
    const priorYear = Number(paceEvent(id, config).firstDay.slice(0, 4)) - 1;
    reply.header('Cache-Control', 'no-store');
    return priorPaceEvents(db, event.organizationId, priorYear);
  });

  app.get('/api/events/:id/registration-pace', async (req, reply) => {
    const { id } = await onEvent(req, 'orders.view');
    const { priorEventId } = z.object({ priorEventId: idStr }).parse(req.query);
    const event = await repo.getEvent(id);
    const priorEvent = await repo.getEvent(priorEventId);
    if (event.organizationId !== priorEvent.organizationId) throw new HttpError(404, 'Event not found.');
    await access.requireEvent(me(req), priorEventId, 'orders.view');
    const [current, prior] = await Promise.all([
      repo.getPublished(id).then(({ config }) => paceEvent(id, config)),
      repo.getPublished(priorEventId).then(({ config }) => paceEvent(priorEventId, config)),
    ]);
    if (Number(current.firstDay.slice(0, 4)) - Number(prior.firstDay.slice(0, 4)) !== 1) {
      throw new HttpError(400, 'Choose a published event from the previous calendar year.');
    }
    reply.header('Cache-Control', 'no-store');
    return registrationPace(db, current, prior, clock().toISOString());
  });

  async function recordProtectedExport(req: { account?: Account; method: string }, eventId: string, kind: string, generatedAt: string, raceId: string | null = null, snapshotVersion: number | null = null) {
    if (req.method !== 'GET') return; // Fastify's implicit HEAD replies do not send a CSV body.
    await db.run(
      `INSERT INTO protected_export_audit(id,actor_account_id,event_id,export_kind,race_id,snapshot_version,generated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [newId('export'), me(req).id, eventId, kind, raceId, snapshotVersion, generatedAt],
    );
  }

  // Protected database exports: entries, ledger, finance summary and local reconciliation evidence. No contact or emergency details.
  app.get('/api/events/:id/exports/:kind', async (req, reply) => {
    // The permission depends on which file is asked for, so the parameters are parsed before the check.
    const p = z.object({ id: idStr, kind: z.enum(['entries.csv', 'ledger.csv', 'reconciliation.csv', 'finance-summary.csv']) }).parse(req.params);
    await access.requireEvent(me(req), p.id, p.kind === 'entries.csv' ? 'export.entries' : 'export.ledger');
    // Optional view of the entries export; other files neither read nor validate these.
    const v = z.object({
      dayId: idStr.optional(),
      raceId: idStr.optional(),
      categoryId: idStr.optional(),
      entryStatus: z.enum(['active', 'withdrawn', 'cancelled']).optional(),
      missingWaiver: z.literal('1').optional(),
      needsLicenseReview: z.literal('1').optional(),
      bundle: z.union([z.literal('any'), idStr]).optional(),
      sort: z.enum(REGISTRATION_SORT_KEYS).optional(),
      columns: z.string().max(400).transform((s) => s.split(',')).pipe(z.array(z.enum(ENTRY_COLUMNS)).min(1)).optional(),
    }).parse(p.kind === 'entries.csv' ? req.query ?? {} : {});
    const viewFilter: RegistrationFilter = {
      dayId: v.dayId, raceId: v.raceId, categoryId: v.categoryId, entryStatus: v.entryStatus,
      missingWaiver: v.missingWaiver === '1' || undefined,
      needsLicenseReview: v.needsLicenseReview === '1' || undefined,
      bundle: v.bundle, sort: v.sort, columns: v.columns,
    };
    // A view is any filter or any requested row order, `newest` included; the file then names them in its response.
    const viewParams = filterToParams(viewFilter);
    if (v.sort) viewParams.set('sort', v.sort);
    const view = { filter: viewFilter, params: viewParams.toString(), active: p.kind === 'entries.csv' && viewParams.toString() !== '' };
    const file = await db.transaction(async () => {
      await db.lock(eventLock(p.id));
      const record = await repo.getEvent(p.id);
      const slugName = slug(record.config.event.name, 'event');
      const demo = record.config.event.isDemo ? '-DEMO' : '';
      const generatedAt = clock().toISOString();
      let body: string;
      if (p.kind === 'reconciliation.csv') body = await reconciliationCsv(db, p.id, generatedAt, record.config.event.isDemo);
      else {
        const list = (await orders.listOrders(p.id)).filter(isLiveOrder);
        if (p.kind === 'finance-summary.csv') {
          const summary = eventSummary(list, await adultReportingLinks.keyOf(p.id, await identity.keyOf(p.id)), await waitlist.statuses(p.id), true);
          body = financeSummaryCsv(summary, p.id, generatedAt, list);
        } else if (p.kind === 'entries.csv') {
          // The Registrations view: the same entry filters as the screen, applied to the rows the role may export.
          const viewed = view.active
            ? list.filter((o) => matchesRegistrationFilter(o, view.filter)).map((o) => ({ ...o, entries: o.entries.filter((e) => entryMatchesFilter(e, view.filter, o.status)) }))
            : list;
          // A view keeps the screen's row order (newest first unless chosen); the full file keeps its rider-then-race order.
          body = view.active ? entriesCsv(sortRegistrations(viewed, viewFilter.sort), await identity.keyOf(p.id), true, viewFilter.columns) : entriesCsv(list, await identity.keyOf(p.id));
        } else body = ledgerCsv(list);
      }
      const cancellation = await cancellationExportState(db, p.id, record.config);
      return { body, cancellation, generatedAt, filename: cancellationExportFilename(`${slugName}-${p.kind.slice(0, -4)}${view.active ? '-filtered' : ''}${p.kind === 'reconciliation.csv' ? '-LOCAL-RECORDS' : ''}${demo}.csv`, cancellation) };
    });
    const auditKind = p.kind === 'finance-summary.csv' ? 'finance_summary' : p.kind.slice(0, -4);
    await recordProtectedExport(req, p.id, auditKind, file.generatedAt);
    if (p.kind === 'reconciliation.csv' || p.kind === 'finance-summary.csv' || view.active) reply.header('X-CycleReg-Export-Generated-At', file.generatedAt);
    // A filtered view says which filters made it, so a saved file can be traced back to its view.
    if (view.active) reply.header('X-CycleReg-Export-Filters', view.params);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${file.filename}"`)
      .header('X-CycleReg-Cancellation', file.cancellation)
      .header('X-CycleReg-Export-Context', 'current')
      .header('Cache-Control', 'no-store')
      .send(file.body);
  });

  app.get('/api/events/:id/start-lists/:raceId/csv', async (req, reply) => {
    const p = await onEvent(req, 'startlists', raceParams);
    const q = z.object({ snapshot: z.coerce.number().int().min(1).optional() }).parse(req.query);
    const file = await startLists.csv(p.id, p.raceId, q.snapshot ?? null);
    await recordProtectedExport(req, p.id, 'start_list', clock().toISOString(), p.raceId, q.snapshot ?? null);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${file.filename}"`)
      .header('X-CycleReg-Cancellation', file.cancellation)
      .header('X-CycleReg-Export-Context', file.historical ? 'historical' : 'current')
      .header('Cache-Control', 'no-store')
      .send(file.body);
  });

  /**
   * Demonstration organizations hold fictional data only. Whoever loads one becomes an owner of
   * it, so each person who loads the shared demos can open them.
   */
  async function joinDemo(req: { account?: Account }, organizationId: string) {
    await access.grant(organizationId, me(req), 'owner', me(req).id);
  }

  /**
   * Runs inside the case-study load transaction, after any event lock that load took.
   * Reset takes the demo lock first, so it cannot delete the organization until this grant commits.
   */
  async function grantCaseStudyOwner(req: { account?: Account }) {
    await db.lock(`org-members:${CASE_STUDY_ORG_ID}`);
    await joinDemo(req, CASE_STUDY_ORG_ID);
  }

  async function seed(req: { account?: Account }, orgName: string, { config, entryPlan }: ReturnType<typeof buildDemoEvent>) {
    const org = await repo.createOrganization(orgName);
    await joinDemo(req, org.id);
    const record = await repo.createEvent(org.id, config);
    for (const p of entryPlan) await repo.addTestEntries(record.id, p.categoryId, p.count);
    return { organizationId: org.id, eventId: record.id };
  }

  /** Publishes one empty named demo once; research examples remain unavailable for registration. */
  async function seedPublishedDemo(req: { account?: Account }, orgId: string, eventId: string, orgName: string, build: () => EventConfig) {
    const result = await db.transaction(async () => {
      await db.lock(`demo:${orgId}`);
      const existing = (await repo.listOrganizations([orgId]))[0];
      if (existing) {
        const event = existing.events[0];
        if (existing.events.length !== 1 || event.id !== eventId || !event.isDemo) throw new HttpError(409, 'The demo workspace contains additional or non-demo events and cannot be shared by this loader.');
        if (event.publishedVersion !== null && !(await repo.getVersion(eventId, event.publishedVersion)).event.isDemo) throw new HttpError(409, 'The demo workspace has a non-demo publication and cannot be shared by this loader.');
        return { created: false, organizationId: existing.id, eventIds: [eventId] };
      }
      const org = await repo.createOrganization(orgName, orgId);
      const event = await repo.createEvent(org.id, build(), eventId);
      await repo.publish(event.id, true, { publishedBy: me(req).id });
      const eventIds = [event.id];
      return { created: true, organizationId: org.id, eventIds };
    });
    await joinDemo(req, result.organizationId);
    return result;
  }

  app.post('/api/demo/berkeley-events', async (req, reply) => {
    const result = await seedPublishedDemo(req, 'org_acbeb908951a', 'evt_e70bd7cd1b17', 'Berkeley Omnium (local demo)', () => buildBerkeleyOmniumEvent().config);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.post('/api/demo/burlingame', async (req, reply) => {
    const result = await seedPublishedDemo(req, 'org_5470cc3518ac', 'evt_f27fa508a3d5', 'Burlingame historical case study (local demo)', buildBurlingameEvent);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.post('/api/demo/san-francisco-grand-prix', async (req, reply) => {
    const result = await seedPublishedDemo(req, 'org_5792fe80507a', 'evt_46cd01ce202f', 'San Francisco Grand Prix historical case study (local demo)', buildSanFranciscoGrandPrixEvent);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.post('/api/demo/red-kite-series', async (req, reply) => {
    const result = await seedPublishedDemo(req, 'org_29aac4734933', 'evt_280dff645637', 'Red Kite historical criterium sample (local demo)', buildRedKiteSeriesEvent);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  for (const demo of regionalHistoricalDemos) {
    app.post(`/api/demo/${demo.key}`, async (req, reply) => {
      const result = await seedPublishedDemo(req, demo.organizationId, demo.eventId, demo.organizationName, demo.build);
      return reply.status(result.created ? 201 : 200).send(result);
    });
  }

  for (const demo of teamTimeTrialResearchDemos) {
    app.post(`/api/demo/${demo.key}`, async (req, reply) => {
      const result = await seedPublishedDemo(req, demo.organizationId, demo.eventId, demo.organizationName, demo.build);
      return reply.status(result.created ? 201 : 200).send(result);
    });
  }

  /** Creates the labeled fictional demonstration organization and event. */
  app.post('/api/demo', async (req, reply) => reply.status(201).send(await seed(req, 'Example Cycling Club (demonstration)', buildDemoEvent())));

  /** Creates the Berkeley Omnium working copy (2026 fields, 2027 dates, placeholder fees, simulated entries). */
  app.post('/api/demo/berkeley-omnium', async (req, reply) => reply.status(201).send(await seed(req, OMNIUM_ORG_NAME, buildBerkeleyOmniumEvent())));

  const webRoot = resolve(process.cwd(), 'dist/web');
  if (opts.serveWeb && existsSync(webRoot)) {
    app.register(fastifyStatic, { root: webRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'Not found.' });
      return reply.sendFile('index.html');
    });
  }

  return { app, repo, orders, access, automaticBibs, waitlist };
}
