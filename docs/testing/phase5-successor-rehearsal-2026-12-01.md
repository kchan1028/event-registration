# Phase 5 successor handoff rehearsal

The scripted successor handoff passed on December 1, 2026. In separate browser sessions, a fictional successor became the owner, ran check-in and published a revised copy of the event.

Local verification ran at commit `13162ba89a3f66a2b92ae1ab330eb26c0bea9a04`, local Chromium, a disposable PostgreSQL database and the local test sign-in provider. The [rehearsal script](../../e2e/rehearsals/organizer-handoff.rehearsal.spec.ts) followed the [organizer handoff runbook](../runbooks/organizer-handoff.md#rehearsal-and-evidence) at that commit.

| Exercise | Observed result |
| --- | --- |
| Confirm role and organization before transfer | The successor signed in separately and received the preparatory Registration manager role. Cancelling left ownership unchanged. |
| Confirm and check the transfer | Ownership transferred to the successor, who verified the history entry and downloaded the ledger. The outgoing account retained Registration manager and lost team and ledger access. |
| Operate the original event | The successor checked in an eligible rider, issued a bib, saw the blocked rider stay blocked, and saved and downloaded a start list. |
| Prepare the next edition | The successor copied the event, reviewed the source, confirmed the copy had zero orders, changed the venue and published the copy. The original published version and venue stayed intact. |

Playwright reported one passing rehearsal. Chromium saved screenshots and a trace in the local `test-results/` directory. The script recorded the operating-pack upload, real sign-in delivery, bank and settlement duties, timer import, and named-person acceptance as unrehearsed. Those activities are outside the local handoff evidence.
