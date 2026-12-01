# Architecture decision records

An architecture decision record (ADR) is a short document that captures one significant decision: the context, the options considered, what was chosen, and the consequences. ADRs let a successor understand why the system looks the way it does without asking the person who built it.

**Current state:** five ADRs are accepted (0001 to 0004 and 0007), two are Proposed (0005, merchant and settlement model, and 0008, local credit allocation), and 0006 is superseded by 0007. See the index below. The backlog below lists accepted and open decisions, with known options and tradeoffs. Options listed in the backlog are not recommendations.

Research reports and source notes live under the [research index](../research/README.md). ADRs retain the options and rationale needed to understand a decision, with an explicit Proposed or Accepted status. Research alone does not accept a decision.

## Document maintenance rule (mandatory)

Every change must review both [product.md](../../product.md) and [roadmap.md](../../roadmap.md) for impact.

- Update `product.md` when requirements, scope, user flows, business rules, acceptance criteria, or product decisions change.
- Update `roadmap.md` when priorities, dependencies, milestones, blockers, or delivery status change.
- When a change affects neither document, state that explicitly in the change summary instead of making cosmetic edits.
- Keep `README.md` and affected guides consistent with the implementation.
- Mark roadmap work complete only after its acceptance criteria are verified.
- Distinguish planned, implemented, and verified behavior.
- Do not maintain a competing product roadmap elsewhere.

An accepted ADR often changes `product.md` (a product decision or dependency) or `roadmap.md` (a dependency resolved or a blocker removed). Update them in the same change.

## When to write an ADR

Write one when a choice:

- is expensive or slow to reverse (stack, datastore, payment provider, hosting);
- affects money, capacity, privacy, or federation compliance; or
- closes an open decision listed in `product.md` or this backlog.

Routine choices (a library for date formatting, a variable name) do not need one.

## Process

1. Copy the template below into `docs/decisions/NNNN-short-title.md`, using the next unused number.
2. Set the status to Proposed and fill in the context and options. Include "do nothing" or "keep the current process" when it is a real option.
3. Ask the accountable role to review (see [roadmap.md](../../roadmap.md#responsibilities)); for example, the treasurer for payment decisions.
4. Mark it Accepted or Rejected with the date. Update [architecture.md](../architecture.md), the index below, and any affected source documents in the same change.
5. Never rewrite an accepted ADR's decision. To change it, write a new ADR that supersedes it and mark the old one Superseded with a link.

Statuses: Proposed, Accepted, Rejected, Superseded.

## Template

```markdown
# NNNN. <Decision title>

Status: Proposed | Accepted | Rejected | Superseded by NNNN
Date: <YYYY-MM-DD>
Deciders: <roles>
Related: <product.md or roadmap.md sections>

## Context
What problem forces a decision now? Which requirements and constraints apply?

## Options considered
### Option A
Pros, cons, cost, and risks.
### Option B
...

## Decision
What was chosen, in one or two sentences.

## Consequences
What becomes easier, what becomes harder, what must happen next.
Product impact (product.md):
Roadmap impact (roadmap.md):
```

## Index

| Number | Title | Status | Date |
|---|---|---|---|
| [0001](0001-stack-for-category-builder-milestone.md) | Stack for the category builder milestone | Accepted | 2026-11-14 |
| [0002](0002-stripe-payments.md) | Stripe for planned payments | Accepted | 2026-11-14 |
| [0003](0003-sign-in-and-mfa.md) | Sign-in with required multi-factor authentication (amended 2026-11-15: email sign-in on Clerk's free plan; MFA on Clerk Pro, SMS off, for organizer roles only, at the final pre-launch security gate) | Accepted | 2026-11-14 |
| [0004](0004-hosted-stack-and-database.md) | Hosted stack and database (Render, Render Postgres) | Accepted | 2026-11-14 |
| [0005](0005-merchant-and-settlement-model.md) | Merchant and settlement model for Stripe payments | Proposed | 2026-11-14 |
| [0006](0006-transactional-email-amazon-ses.md) | Amazon SES for transactional email | Superseded by 0007 | 2026-11-15 |
| [0007](0007-transactional-email-resend.md) | Resend for transactional email | Accepted | 2026-11-19 |
| [0008](0008-local-credit-allocation.md) | Local credit allocation | Proposed | 2026-12-01 |

## Decision backlog

The rows below include accepted decisions as well as open ones. They are ordered roughly by when the roadmap needs them. "Needed by" refers to roadmap phases.

| Decision | Needed by | Options known so far | Main tradeoffs |
|---|---|---|---|
| Build versus improve the current setup | Phase 0 exit | Improve the incumbent workflow; buy more support; build CycleReg | The roadmap stops the build if a custom product shows no credible advantage |
| USA Cycling license and waiver path | Before any sanctioned pilot if live work reopens | Approved platform integration; organizer manual review with paper waivers; a hybrid | Approval may be slow or unavailable; manual paths add volunteer work, which is the problem being solved |
| Merchant-of-record and Stripe operating model (provider selected in ADR 0002) | Phase 2; expand before Phase 6 passes | Stripe organizer account; Connect charge/transfer models subject to review | Who handles disputes, payouts, and tax; onboarding effort for each club |
| Application stack | Phase 2 for the core | Prototype stack decided in ADR 0001 (TypeScript, Node.js, React, SQLite). Hosted product: ADR 0004 keeps TypeScript, Node.js, and React with managed PostgreSQL; the local build moved to PostgreSQL on November 15, 2026 | Successor maintainability and hosting cost matter more than novelty; choose after the federation and payment questions (roadmap next actions) |
| Primary datastore and capacity enforcement | Phase 2 | Decided in ADR 0004: PostgreSQL. The local build takes a per-event transaction lock (advisory lock) for capacity, holds, payments, and bibs. Earlier options: SQLite immediate transactions (ADR 0001), atomic conditional counters, a queue that serializes reservations | Correctness under concurrency first; then operational simplicity for a small team |
| Hosting, backups, and monitoring | Phase 2 | Managed platform; self-managed cloud resources | Managed services cost more but need less volunteer expertise; restore must be demonstrated either way. Signals to monitor are in [operations.md](../operations.md#monitoring-and-alerts) |
| Support coverage and incident response | Phase 3 exit | Volunteer support owner per event; paid support; a hybrid | Named coverage, event-specific rehearsal end times and pilot organizer acceptance for live freezes and response targets. See [operations.md](../operations.md) |
| Authentication | Phase 2 email sign-in; final pre-launch organizer security gate | First factor: email magic links, passwords, or third-party sign-in. Second factor (decided in ADR 0003: organizer roles only, before the live pilot; riders and guardians use email sign-in only): passkeys, authenticator apps, SMS fallback for riders and guardians only (never organizers) | MFA is required by [product.md](../../product.md#sign-in-and-account-security) before the live pilot; choose methods that occasional riders and guardians can complete, and phishing-resistant factors for organizers |
| Transactional email provider | Phase 2 | Decided in ADR 0007: Resend. Marketing email later: see the [case study](../research/email-providers.md) | Delivery is recorded. Invitation suppression is implemented locally. A guardian invitation is recorded locally. Test mode sends it while the invitation is open. A live send remains planned. Other message types remain planned. |
| Timing-software export format | Deferred for possible future development | Sample CSV is available | Validate with actual timing software if interoperability is selected |
| Data retention and deletion periods | Before the pilot | 365 days for the emergency-contact lookup record (decided November 22, 2026; not yet enforced). Others to be set with the club and federation requirements | Waiver and financial records may need long retention; other data should be kept as briefly as possible |
| Product name | Before any public page | CycleReg (working name, availability not checked) | Trademark and domain availability |
| Repository license | Before sharing the code | Private; an open-source license; source-available | Reuse by other clubs versus control of support burden |
