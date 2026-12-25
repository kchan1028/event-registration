# 0008. Local credit allocation

Proposed on December 1, 2026. The project owner and treasurer are the deciders.

See [Reusable credits and deferrals](../../product.md#reusable-credits-and-deferrals), [Phase 5](../../roadmap.md#phase-5--prove-a-two-day-weekend-and-handoff)

CycleReg needs a way to test credit issuance, reservation and redemption with fictional data. The proposal uses a credit ledger in the existing database, with each balance restricted to its issuing organization. The project owner approved the eligible-charge and expiry rules on December 1, 2026. The local build implements the ledger with fictional data. The design stays Proposed until the project owner and treasurer accept it.

## Options considered

- **Event-specific discount code.** This fits the current promo workflow. It cannot represent unused credit, an outstanding liability, or the cash and credit portions of a purchase.
- **Internal organization credit ledger.** This can track a remaining balance across events and keep it linked to source and destination entries. Checkout and refunds need to reconcile two sources of value.
- **Keep credits and deferrals unavailable.** Continue the current cash-refund workflows. This avoids new liability and payment states. It leaves the Phase 5 credit acceptance cases open.

## Proposed decision

Record issuance, expiring holds, redemption, releases and restoration in the local database. Change the credit reservation and corresponding order state in the same transaction. Scope each credit to an issuing organization, a verified rider identity and the eligible events and categories in its terms. Confirm a fully covered amount internally when no cash remains due.

The approved policy applies credit to eligible entry charges after discounts. It leaves processing and platform fees payable with cash unless an existing rule waives the fees. A return follows the original cash and credit allocations. An eligible partial refund on a mixed-funded entry uses those same proportions. Round the cumulative credit portion to the nearest cent and subtract the credit already returned. Cash covers the other cents. Splitting a return over several requests gives the same amount from each source as one request. The project owner approved proportional splitting on December 1, 2026. Restored credit keeps its original expiry date. A restoration after that date appears in the ledger as expired and stays unavailable to spend.

## Consequences

The local test suite can check partial spending, concurrent holds, failure recovery and the link between receipts and credit liabilities. A successful local run gives no authority to issue live credit or activate mixed payment.

The project owner approved same-price destination entries and required staff approval for the first local direct deferral on December 1, 2026. On December 2, 2026, the owner confirmed that a later withdrawal follows the original purchase’s accepted refund policy. Measure a race-relative deadline from the original race date. The destination still requires its own waiver. A later policy can address fees and price differences. The destination checks and fresh waiver remain required. The roadmap keeps both capabilities open until their technical acceptance cases pass.
