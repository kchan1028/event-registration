# Local Phase 5 evidence, November 29, 2026

The fictional successor took ownership, ran check-in and exports, and published a new edition with a changed venue. A separate browser test closed out both days of the generated omnium. API tests confirmed the Berkeley fixture’s $130 purchase. A single Berkeley run combining all three remains open.

Source: `666c1bc` plus the handoff rehearsal extension in this change. The browser runs used local Chromium sessions, disposable PostgreSQL databases, test sign-in and fictional records. Payments were simulated.

| Check | Result |
| --- | --- |
| [Organizer handoff](../runbooks/organizer-handoff.md) | Passed. The original owner canceled once, then confirmed. The successor saw the owner change, left the blocked rider without a bib, issued bib 100 to the ready rider, saved and downloaded a start list, and read the ledger. The outgoing registration manager lost team and ledger access. The successor copied the event without orders, reviewed the copy, changed the venue and published it. The original publication stayed intact. |
| [Generated omnium close-out](../../e2e/case-studies.spec.ts) | Passed. A package purchase covered two days with one weekend bib. The test checked repeat check-in, timer snapshots, a partial refund and reconciliation exports. |
| [Berkeley package orders](../../tests/orders.test.ts) | Passed. The $130 standard package and $50 eligible women's package kept their prices and nomination details through simulated confirmation, even after the package configuration changed. |

Find the handoff trace and step screenshots under the rehearsal runner’s `test-results/` directory. The close-out trace is in the separate case-study output directory.

The combined Berkeley rehearsal still needs separate day purchases, category changes, a shared-capacity boundary and reconciliation by day in the same scenario. Phase 4 live-pilot evidence, actual successor independence, named support coverage, timer import and committee adoption remain open under the [roadmap](../../roadmap.md#phase-5--prove-a-two-day-weekend-and-handoff).
