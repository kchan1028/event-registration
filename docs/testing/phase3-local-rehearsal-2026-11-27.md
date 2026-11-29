# Local Phase 3 rehearsals, November 27, 2026

The scripted local rehearsals passed in one run. Phase 3 stays in progress. This note does not record registration-lead, timer, treasurer, or pilot-organizer acceptance.

Application source: `f0c36cf58d3c418a164cd18b9c72a382dacedb33`. The application code did not change. The rehearsal scripts are in this change.

Environment: local Playwright, `playwright.rehearsal.config.ts`, loopback port 3417, database `cyclereg_phase3_rehearsal_e2e`, test sign-in, desktop Chromium at 1440×900. One worker. The default `npm run test:e2e` config ignores `*.rehearsal.spec.ts`. Result: 4 passed (`organizer-handoff`, `race-day`, `support-freeze`, `walk-up`).

A follow-up run of the race-day script the same day passed after the timer steps were extended. Application source was still `f0c36cf58d3c418a164cd18b9c72a382dacedb33`. Result: 1 passed.

A second follow-up the same day added the bib-operations script. Application source: `b282e6bad7591cd4d16a2d83749a22b5a269cc13`. Result: 1 passed.

A third follow-up the same day added the walk-up exceptions script. Application source: `b282e6bad7591cd4d16a2d83749a22b5a269cc13`. Result: 1 passed.

A fourth follow-up the same day added the junior walk-up script. Application source: `0929ffda6bb1df17a0ddcdce7b64e93da48c4931`. Result: 1 passed.

A fifth follow-up the same day added the shared kiosk script. Application source: `99459efe957cad0513acc592ac5bcc21812ecf9c`. Result: 1 passed.

## Race-day desk

Passed on the published demo weekend with fictional accounts (organizer, registration manager, two check-in volunteers, timer export):

- Each role used its own signed-in session. The volunteer cannot read the team list.
- The whole-event bib range showed 100–199.
- The fallback roster printed to PDF and stayed labeled reference only.
- Emergency contact for Alex Demo was shown, then hidden.
- Alex Demo checked in at bib 100. Opening that rider again kept bib 100 and offered no second issue.
- Dana Demo stayed blocked until the lead marked both license reviews with no typed note. The volunteer then issued bib 101.
- Desk demo riders are created already marked as walk-ups. A separate paid fictional entry, Quinn Fictional, was marked as a walk-up at the desk and then issued bib 102.
- Blake Demo checked in at bib 103. A checked-in reassignment to 140 was previewed and applied. After a simulated offline lookup, Alex stayed at 100, Gray Demo stayed unreviewed, and Blake showed 140.
- Frankie Demo has no check-in code because the order is unpaid. A name lookup left Frankie not ready while Harper Demo checked in.
- The incoming volunteer, in a new session, saw Alex at bib 100 and could not issue a second bib.
- On the first run, the timer account locked one start list, downloaded the locked CSV, and received HTTP 403 from check-in.
- On the follow-up run, the timer account downloaded the current CSV and the locked CSV for Alex Demo's race. The two files matched, with bib 100. The organizer then changed that checked-in bib to 150. The timer session showed the revision, the current CSV showed bib 150, and a repeat download of the locked CSV was byte-identical. Check-in and the finance ledger returned HTTP 403.

Not rehearsed: physical bib stock, the paper desk contact sheet, a paper waiver, a physical camera, phone, or printer, and real sign-in delivery. Typed lookup was used. Camera emulation was not required for that path.

## Bib ranges, repeated check-in and bulk allocation

Passed on the published demo weekend with a registration manager and a check-in volunteer, each in their own session ([race-day check-in guide](../runbooks/race-day-check-in.md)):

- With no bib range, the volunteer's issue was refused and nothing was recorded for the rider.
- The lead saved a range of 100–100 in **Bib ranges**. The volunteer retried and issued bib 100.
- The next rider was refused because every bib from 100 to 100 was in use, and nothing was recorded. The lead extended the range to 100–199, and the retry issued bib 101.
- A third check-in was saved, but the response was dropped. The desk showed "Check-in could not be confirmed." and offered no issue button. A fresh lookup by check-in code showed bib 102 and no second issue.
- Returning to each of the three riders showed the same bib, each with one history entry, and no two riders shared a bib.
- The volunteer saw no **Assign bibs** control and the bulk preview API returned HTTP 403. The lead previewed and applied bib 103 to a paid rider who was not ready. That rider stayed not ready and not checked in, and the desk offered no issue.

Not rehearsed: physical bib stock and recovering a handed-out bib. A refused overlapping batch and protected manual assignments stay with the local API tests.

## Walk-up registration and test kiosk

Passed on a published fictional criterium: a phone-sized rider session completed simulated checkout, staff marked that entry as a walk-up and issued bib 100, and a separate kiosk session signed in and ended back at the kiosk sign-in.

Not rehearsed: a suggestion QR on a second physical phone, continuing a draft on that phone, and hosted payment.

## Shared test kiosk

Passed with a dedicated phone-sized kiosk browser and the browser clock standing in for real idle minutes ([walk-up guide](../runbooks/walkup-registration.md#run-the-shared-test-kiosk)):

- The Test kiosk address came from the walk-up panel. The first rider signed in with their own account, completed simulated checkout, and chose **End kiosk session**. The kiosk returned to **Sign in to register** with no receipt and nothing in session storage.
- The second rider signed in to an empty draft. After four idle minutes the one-minute warning appeared. **Keep working** and then Escape each kept the draft.
- The second rider reached payment. The payment was saved, but its response was held back. After five idle minutes the kiosk signed out, showed the message pointing to **My registrations** on the rider's own device, and cleared the draft.
- On a personal browser, the second rider's **My registrations** listed one confirmed order.
- The next kiosk session started with no draft and no receipt.

Not rehearsed: five real idle minutes, a hosted kiosk, hosted sign-in and payment return, and staff staying with the device through handover.

## Walk-up exceptions

Passed on a published fictional criterium with a check-in volunteer and two rider phone sessions ([walk-up guide](../runbooks/walkup-registration.md)):

- Alex Demo's simulated payment was declined. The desk showed "Payment not complete" and offered no bib.
- Alex completed simulated payment on the same order. Alex's account held one order for the event, and the desk found one confirmed rider.
- The volunteer marked the entry as a walk-up. A repeated mark returned the same entry with no bib and no check-in. The volunteer then issued bib 100, and Alex appeared once on the start lists.
- The organizer then closed the 45+ field by time and kept the full 35+ field's waitlist open (facilitator setup, not a desk step). A second rider could not select the closed category and joined the 35+ waitlist as number 1. Continuing without a race was refused, and the rider had no order.
- The desk found no entry for the waitlisted rider, the waitlist held one waiting entry, and the start lists were unchanged.

Not rehearsed: the conversation that refers a rider to the registration lead and physical QR scanning.

## Junior walk-up with a guardian

Passed on a published fictional criterium with a check-in volunteer and a guardian phone session ([walk-up guide](../runbooks/walkup-registration.md)):

- The guardian opened the walk-up address on their own phone, entered Casey Walkup in the junior field with their own name and email, and signed the waiver as parent or guardian.
- Before payment, the desk found Casey with "Payment not complete", no guardian warning, and no bib.
- The guardian completed simulated payment. Their account held one order for Casey, placed by them. The volunteer's account held none.
- The desk read Ready to race, marked the walk-up and issued bib 100, with one history entry.

Not rehearsed: a junior whose guardian has not signed (this checkout requires the guardian to sign before payment) and physical QR scanning.

## Manual license and waiver exceptions

A follow-up run the same day added this script. Application source: `99459efe957cad0513acc592ac5bcc21812ecf9c`. Result: 1 passed. It followed the four [manual exception steps](../runbooks/race-day-check-in.md#manual-license-and-waiver-exceptions) with a registration manager and a check-in volunteer, each in their own session.

Facilitator setup: ordinary checkout always records an accepted waiver, so the script altered two waiver records in the disposable rehearsal database. Alex Demo's signature was cleared, and Casey Demo's waiver was re-signed by the junior instead of a guardian.

- The volunteer saw "Waiver not accepted" for Alex and "Guardian has not accepted the waiver" for Casey. Each showed Not ready and offered no bib.
- Dana Demo showed "License needs review". The lead marked both license reviews without a typed note.
- The lead left Gray Demo's license unreviewed as stale or mismatched evidence. Gray stayed blocked, and a direct check-in request returned HTTP 409 with no bib.
- With no accepted signing procedure on screen, Alex and Casey kept their blockers. Direct check-in requests for both returned HTTP 409 with no bib.
- Back at check-in, Alex and Casey were still held. Dana showed Ready to race and received bib 100.

Not rehearsed: checking evidence against an approved license source, sending a disputed case to the official, and a paper waiver or guardian form. CycleReg cannot record a paper waiver.

## Organizer handoff

Passed with a fictional successor who had already signed in and held a role. Ownership moved once. The published event version and name stayed the same. The outgoing account kept registration-manager access and lost owner access.

Not rehearsed: named-person acceptance, unaided operation, Clerk delivery, bank or settlement duties, and timer import of the CSV.

## Support coverage and freeze windows

Passed on the published fictional criterium. The registration manager released an unpaid hold the rider asked for. A later paid order kept a name correction with a reason and an audit line. That correction used the session clock on November 27, 2026, outside both freeze windows below. A separate incoming session saw that registration.

Recorded from the Harbor criterium case study: America/Los_Angeles, category registration opens 2027-01-01T09:00, first start 2027-04-17T09:00. The pre-opening freeze starts 48 hours before that opening. The race-week freeze starts 72 hours before that first start. Window end times are not assigned.

Not rehearsed: alert paging, deputy paging, live routing, a delivered alert, a freeze gate that holds a configuration change, and a name correction inside the race-week freeze. Nobody was paged. Local health returned HTTP 200 during the run. HTTP 503 recovery is covered by `tests/health.test.ts` (6 passed on a disposable database the same day) and is not a hosted monitoring check.

## Local logical restore

Two runs of the isolated restore procedure passed on the same application commit and were cleaned up. `pg_dump`, `pg_restore`, and `server_version` were PostgreSQL 17.12. This was a shell procedure, not a Playwright rehearsal.

| Run | Dump bytes | sha256 |
|---|---:|---|
| 20261127131905 | 164258 | `98c2f0ed5e83e4d89217a46b75b1a7bbee45ec082914730d199ead633fd9e9dd` |
| 20261127131911 | 164207 | `ea7249c8edda9a1f23e457eab2917f199b0195d3b730523df12c4274931f8537` |

Both runs matched restored table hashes, counts, columns, constraints, indexes, and sequences. Ownership handoff, retained roles, and actor-attributed history passed. Health, paid-but-blocked readiness, an existing bib and check-in, repeat safety, and a locked start list passed. Restored audit rows and a new attributed ledger row passed. A populated source was refused. A conflicting restore stopped on `relation "orders" already exists` and left the rejection marker. Databases created for these runs were dropped. Dump files were deleted.

Hosted backup and restore, the five-minute recovery gap, and the 60-minute and 30-minute reopening targets were not scored.

## Still open

Named-person acceptance, hosted recovery, physical device checks, live alert delivery, the freeze gate, organizer MFA, live payments, USA Cycling, and the retention deletion procedure stay open. The local gate was still open at the time of these runs. See the [November 29 close-out](../../roadmap.md#rehearsals-and-exit-evidence) for later evidence.
