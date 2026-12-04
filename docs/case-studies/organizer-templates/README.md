# Organizer template case studies

Status: Research documented. Local browser tests cover the Berkeley masters setup and creating a draft from a saved weekend template. The other exercises describe remaining validation work.

Find design, payment, guardian, and email reports in the [research index](../../research/README.md). This collection keeps event-specific source observations and setup exercises together.

These fifteen cases test the [reusable organizer template requirements](../../../product.md#reusable-organizer-templates). They describe published event structures and proposed ways to configure them in CycleReg. They are not approved race templates, current federation rules, or evidence of organizer permission to reuse an event's identity. Several cases have explicitly labeled historical demos or limited samples, as their case documents explain; research cases do not imply complete executable templates. No participant, waiver, payment, or results records are copied.

Use 2026 publications where available, with each source's season stated. Several websites already advertise 2027 while linking 2026 schedules. Never silently combine those editions. Published field names are evidence of presentation, not complete structured eligibility. A label alone does not settle license type, age calculation, competition class, shared capacity, or award eligibility.

## Case index

| Case | Published pattern to study | Template capability to exercise |
|---|---|---|
| [Redlands Bicycle Classic](redlands-bicycle-classic.md) | Professional stage-race program alongside separate licensed/junior events | Separate registration programs; ordered mixed-format stages; approval/team workflow boundary |
| [Chicago Grit](chicago-grit.md) | Ten-day criterium festival with shorter category series | Daily overrides, category availability, classification mappings, and package subsets |
| [Tulsa Tough](tulsa-tough.md) | Three criteriums with a restricted Friday field list | Category-by-day matrix; two-day versus three-day participation |
| [BBC Team Time Trial](berkeley-bicycle-club-team-time-trial.md) | Historical two-person TTT and special equipment classes | Team/member entry, capacity units and interval starts; read-only research example |
| [Pinole Team Time Trial](pinole-team-time-trial.md) | Earlier Pinole identity related to BBC TTT | Historical lineage/date uncertainty and unsupported team-entry model; read-only example |
| [Wente Vineyards Classic Road Race](wente-vineyards-classic.md) | Historical event identity with incomplete field evidence | Explicit synthetic setup sample; avoid invented official rules |
| [Mount Hamilton Classic Road Race](mount-hamilton-classic.md) | Point-to-point road course with shared women/masters starts | Separate classifications, shared limits, shorter-course boundary |
| [Chico Stage Race](chico-stage-race.md) | Category-dependent circuit/RR/TT/crit stage program | Supported component sample; explicit TT, circuit, progression and GC gaps |
| [San Rafael Sunset Criterium](sunset-criterium.md) | Day/evening geared racing alongside kids and fixed-gear activities | Historical slot sample; equipment and special-activity boundaries |
| [Red Kite series](red-kite-series.md) | Mixed-format historical omnium with category-specific participation | Full-series model boundary; explicit three-round criterium demo, shared starts, independent capacity |
| [San Francisco Grand Prix](san-francisco-grand-prix.md) | Historical professional road race with varying city loops | Total distance without uniform laps; professional admission boundary; includes a local demo |
| [Burlingame Criterium](burlingame-criterium.md) | Historical single-day program with combined masters starts | Shared capacity, separate classifications, and explicit unknown rules; includes a local demo |
| [Berkeley Omnium](berkeley-omnium.md) | Road race plus criterium with different day-specific combinations | Independent day categories, shared starts, staging versus actual starts |
| [Golden State Race Series](golden-state-race-series.md) | TT, criterium, circuit race, and points-based overall classifications | Optional components, circuit format, pending TT schedules, and source conflicts |
| [California Bicycle Racing (CBR)](california-bicycle-racing.md) | Repeated single-day criteriums, special junior event, and seasonal competitions | Reuse with event overrides; separate daily/season awards and credit-style benefits |

The sixth case is California Bicycle Racing at californiabicycleracing.com, confirmed by the product owner; it is not an event named “California Bicycle Classic.”

## What the organizer should assemble

Use the existing three planned layers rather than one immutable template per event:

1. **Event format:** a single race, road/crit weekend, multi-day criterium program, mixed-format competition, or repeated series of standalone events.
2. **Category presets:** explicit, editable eligibility and classifications, selected by the organizer. A daily availability matrix determines where each preset is instantiated.
3. **Start configuration:** category-to-start membership, stage-specific schedules, separate classifications, and explicit capacity scopes. Staging or a shared printed time does not alone establish one shared field.

Purchase packages and overall-participation rules are independent configuration alongside those layers. A day pass, full-series purchase, and eligibility for an overall award are different decisions. “Stage race,” “series,” or “omnium” in a title must not auto-select purchase or participation rules.

## Proposed validation exercises

Links in the table identify local browser coverage. The remaining exercises are research scenarios.

| ID | Exercise | Expected result |
|---|---|---|
| [T01](../../../e2e/preset-picker.spec.ts) | Reuse masters presets in Berkeley with separate road starts and a combined crit start | Distinct entries/classifications and an explicit combined capacity; no new full-event template needed |
| [T02](../../../e2e/org-templates.spec.ts) | Copy a fictional program and remove its junior and beginner fields to rehearse the Tulsa scenario | The published copy omits both fields and the source program still offers them |
| [T03, fictional five-day blocks](../../../e2e/two-category-blocks.spec.ts) | Configure two five-day blocks with distinct license categories and start limits | A change in the second block leaves the first intact. A Category 3 rider can purchase one eligible day. Actual Chicago mappings still require organizer review. |
| [T04](../../../e2e/omnium-nominations.spec.ts) | Rehearse separate daily classification and overall participation with fictional riders | Publishing requires explicit dual-scoring approval. The primary daily code and reviewed overall code appear on one start-list row and consume one place. Chicago-specific mappings stay open. |
| [T05](../../../e2e/omnium-timer-export.spec.ts) | Rehearse the Golden State junior scenario with a fictional time trial restricted to adults | The junior rider can purchase the road race and criterium without the time trial or the three-stage package |
| [T06](../../../e2e/csv.spec.ts) | Import fictional rows that disagree on the time and limit for one shared start | The preview shows both values and holds all conflicting rows for review. Conflicting source date labels remain a separate research case. |
| [T07](../../../e2e/template-screens.spec.ts) | Copy a fictional series event and adjust its junior field to rehearse the Roger Millikan scenario | The copy publishes the revised junior category name, fee, duration, and start time while the source retains its original values |
| [T08, registration boundary](../../../e2e/public-program-boundary.spec.ts) | Put a fictional invitational draft beside a published public criterium in the same organization | Checkout refuses the draft and rejects a mixed order. A confirmed criterium purchase leaves the draft empty. Team selection and the professional itinerary remain research work. |
| [T09](../../../e2e/award-components.spec.ts) | Associate a series award or pass with only approved component races | Buying more/fewer races cannot silently change award eligibility; missing cross-day mappings require review |
| [T10](../../../e2e/org-templates.spec.ts) | Create a next-edition draft from a saved weekend template | Fresh IDs, remapped references, no copied orders, and [checklist acknowledgement before first publication](../../../e2e/template-screens.spec.ts) |

Source-download checks and visual review notes: [source notes](source-notes.md).

## Coverage limits and decisions to resolve

- Event setup supports road races, criteriums, and individual time trials. Circuit races and team time trials still need their own representation.
- Team-managed invitational registration, rolling future-use entitlements, and special training/clinic registration are research boundaries, not features added by these cases.
- None of these sources establishes a single purchase splitting revenue across independent organizing entities. They do not verify the Planned cross-organization settlement model.
- Points, timing, rankings, and prize calculations remain out of scope. Preserve approved classification/participation identifiers for the timer instead.
- Confirm current season's schedule, eligibility, field caps, payment policies, event permissions, and overall-participation mappings with each organizer before publishing a reusable named example.

Delivery and dependencies stay in [roadmap.md](../../../roadmap.md); this folder is not a competing roadmap.
