# Fitconnect Backend

Domain glossary and terms for the Fitconnect backend system.

## Language

**Schedule**:
A planned session or class at a gym/company, which has a specific capacity (maximum users) and an assigned administrator.
Deleting a schedule that still has registered users is treated as a **gym-side cancellation**: every registered member with a Session Pack gets their credit back (unless the schedule was already _cancelled_, in which case the refund already happened) and the members are notified, then the schedule is physically deleted. The preferred route for a class that will not take place is still to _cancel_ it (deactivated but preserved in history); deletion is for schedules created by mistake. Past schedules are also preserved and never deleted automatically when their recurring template (Schedule Programmed) is removed.

**Schedule Programmed (Programación Semanal)**:
A weekly recurring template that defines the days of the week, hours, capacity, administrator (coach) and — see **Restricted Schedule** — the admitted plans for a type of session. It serves as the baseline to automatically spawn individual Schedule instances for future weeks.

**Schedule Options**:
Settings configured per company/gym that dictate rules for booking, capacity requirements, and administrative warnings.

**Quota Warning Thresholds**:
An array of percentage values representing capacity levels at which schedule administrators receive warning notifications.

**Notified Quota Thresholds**:
An array of threshold percentages stored on a schedule to track which quota warnings have already been sent to avoid duplicate notifications.

**Waitlist (Lista de espera)**:
A list of users waiting to join a schedule when its maximum capacity has been reached. When a slot becomes available, the first user in the waitlist is promoted, subject to business logic validation.

**Entitlement (Derecho de acceso)**:
The **set** of a member's currently-live subscriptions in a company — every subscription in status `ACTIVE`/`TRIALING` with a period in progress right now. That period may be a **Renewal** that has just started and that the billing CRON has not yet copied onto the subscription's dates, so access never depends on when the CRON runs (`liveSubscriptionFilter` is the only definition; a period's end is exclusive). A member may hold **several at once** (e.g. a time-based plan plus a **Session Pack**); the subscriptions are **symmetric** — there is no "base" plan and no "add-on" plan, and no field on **Plan** distinguishes them. A member whose only subscription is a Session Pack is as fully a member as any other.

The access rules are written over the set, not over "the" subscription:
- `hasActive` means the Entitlement is **not empty**.
- The member's **permissions** are the **union** of the permissions of the plans in the Entitlement. A plan can never *remove* access another plan grants.
- **Restricted Schedule** asks whether *some* subscription in the Entitlement admits the schedule; **Session Credit** is charged to that same one.
- A member never holds **two live subscriptions to the same Plan** (`USER_ALREADY_ACTIVE_IN_PLAN`, enforced on both `createSubscription` and `changePlan`). Chaining two identical packs creates another subscription; continuing a time-based **External Plan** is a **Renewal**.
- **Buying a plan adds one.** `createSubscription` always adds a subscription to the Entitlement: it no longer reads "another plan, starting today" as a plan change, so buying a **Session Pack** never costs the member their membership. Changing plan is `changePlan` — explicit, naming the subscription to migrate. This is a **breaking API change** for both fronts, which relied on the removed inference.
- The API reports the set: the auth payload carries `subscriptions[]` (one entry per live subscription, with **its own** credits) and `getActiveSubscription` returns the whole Entitlement. Their singular fields are **deprecated** — see **Reported Subscription**.

**Reported Subscription (Suscripción reportada)**:
The single subscription that the **deprecated** singular fields resolve to when the **Entitlement** holds more than one: `subscription.planName`/`status`/`endDate`/`cancelAtPeriodEnd`/`remainingCredits`/`creditsTotal` on the auth payload, and the `subscription` field of `getActiveSubscription`. The **unlimited** live subscription wins (`creditsTotal === null`); on a tie, or when none is unlimited, the one whose period ends furthest away; and on a full tie, the lowest `id` — that last level is not a business rule, only what stops the order the set arrives in from deciding. It is a degraded view kept for apps that predate the plural, and nothing should decide anything from it — a global `remainingCredits` is meaningless once a member holds two **Session Packs**. The rule exists for **stability**: buying a Session Pack must not change what an older app displays. `hasActive` and **Subscription State** are *not* deprecated: they are aggregates over the whole set, not a pick from it.

A **Subscription** is one row with one plan, its own credits and its own billing, and as many **Subscription Periods** as it has been granted: `currentPeriodStart`/`currentPeriodEnd` describe the one in progress. Rationale for the multiplicity and for rejecting a plan taxonomy: [ADR 0006](./docs/adr/0006-multiple-concurrent-subscriptions.md).

**Subscription Period (Periodo)**:
One stretch of access granted to a subscription, with its start, end and origin, plus the invoice that paid it or, on an **External Plan**, the **Reference Price** at that moment. `periodCount` counts the ones that have started. They are contiguous unless the subscription lapsed in between. Dates are calendar days in the gyms' time zone (`APP_TIME_ZONE`), whatever the server's: every calculation goes through `business-time.util`.

Pausing and resuming an **External Plan** stays in the same period: the access is a full one counted from the day it is resumed (`currentPeriodStart` moves to it), but the period keeps its own start and only gets a new end. So the current period is the one that **contains** `currentPeriodStart`, not necessarily one that starts there. On a platform-charged plan, resuming opens another period.

**Future Subscription (Suscripción Futura)**:
A subscription created from scratch with a start date (startDate) set in the future. It is saved in the database as ACTIVE or TRIALING, but the user cannot access its permissions until the start date is reached, due to current period validation filters.
All three of its rules are scoped **per plan**, not per user: a user/company can have at most one Future Subscription scheduled **for a given plan**, its start date must be after the day the live subscription **to that same plan** ends (a **Session Pack** may start at that very instant), and scheduling it sets **that same-plan** subscription to cancel at period end to prevent renewal conflicts. Scheduling a future Session Pack therefore never touches an unrelated live subscription's renewal. A member with a future subscription to one plan may queue one to another: the rules only ever compare a plan with itself. Asking for a second future to a plan that already has one **moves** the one already scheduled rather than adding a second, which is what keeps "at most one per plan" true without an error of its own. It is **not** part of the **Entitlement**: the member's futures are reported apart from it, to the member themselves and to administrators, so an administrator can tell whether an assignment moved the one already scheduled.

Continuing the same time-based plan **without a gap** is not a Future Subscription but a **Renewal**.

**Renewal (Renovación)**:
Assigning an **External Plan** the member already has, or had, starting exactly where its last period ends: the **same** subscription gets another **Subscription Period**. `createSubscription` stays the only entry point and the start date decides, compared by day against X, the `currentPeriodEnd` of the member's last subscription to that plan (never `endedAt`, which is unreliable in old rows):

- **At X**, even if X is past → Renewal. If X has arrived, the subscription is reopened and moves on to the new period; if not, the period is **scheduled** (`Subscription.scheduledPeriod`) and the subscription's own dates do not change until it starts. The new period starts at the same instant the previous one ends.
- **After X** → another subscription, with a gap.
- **Before X** → refused: `USER_ALREADY_ACTIVE_IN_PLAN` while live, unless a **Trim** is confirmed; `START_BEFORE_LAST_PERIOD_END` once **Lapsed**. A subscription whose period is over is Lapsed even if the CRON has not closed it yet.

Never renewed: a **Session Pack** (at X it is another subscription) and one ended by **Radical Cancellation** (coming back is always another subscription). The resulting period must end after today. At most one thing is scheduled ahead per plan, a period or a **Future Subscription**. Assigning another date **replaces** it, in either direction: the date is judged as if nothing were scheduled (X is the original end when the current period was **trimmed**), and a refused request leaves everything as it was. Until it starts, an administrator can annul a scheduled period with `annulScheduledPeriod` (a Future Subscription, with `radicalCancelSubscription`); both ways a trimmed period recovers its original end, also when it is a **Session Pack** trimmed by another subscription. An annulled period is deleted, so it never counts in `periodCount`.

An External Plan grants access uncharged, so only who manages plans grants it: signing up, renewing, trimming, replacing what is scheduled, pausing, resuming and changing onto one need `plans:manage` **in the company of the plan**, whichever company the caller has active. Signing up to a **global** plan (one with no company) does not.

Extending the current period or changing plan moves the scheduled one so that it stays contiguous; changing to a platform-charged plan, or a **Radical Cancellation**, discards it. Rationale: [ADR 0007](./docs/adr/0007-renewal-on-the-same-subscription.md).

**Trim (Recorte)**:
Starting the next period of a live **External Plan** before X. It needs `confirmTrim` in `createSubscription` (same permission as the **Radical Cancellation**); without it the date is the usual conflict and nothing changes. The current period ends at the chosen day and the next one starts there, so access never stops. A **Session Pack** closes at that date instead (`EXPIRED`), losing its credits, and the next one is another subscription.

- The date cannot be before today, nor leave the current period without a single day (`TRIM_LEAVES_NO_PERIOD`). A trim **today** takes effect at once: the current period ended at 00:00, the next one is already in progress and counts in `periodCount`, and it can no longer be annulled.
- The trimmed period remembers in `originalEnd` the end it recovers if what follows is annulled or replaced. **Extending** it adds the days to both ends. Any operation that sets its end anew (`adminOverride`, changing plan, resuming) makes that end the one kept, and a **Radical Cancellation** forgets it: annulling later never brings back an older end.
- Extending, overriding the end of or resuming a subscription pushes back the one waiting to follow it on the same plan, and is refused if that one has already started. **Changing plan** does the same with a **Future Subscription** to the new plan, which waits until the access of the changed one ends, its scheduled period included.
- A closed subscription cannot be extended (`SUBSCRIPTION_ALREADY_CLOSED`): renewing is what reopens it.
- The member is notified of the new dates, and again if annulling or replacing changes them.

**Subscription State (subscriptionState)**:
A derived, mutually-exclusive access state **aggregated over the member's whole Entitlement**, computed **per member, per active company** and returned on the auth payload (login / getMe → `buildAuthResponseWithPermissions`). It answers "why can/can't this member access the gym?" and drives the informational banner in the mobile app. It is derived, never stored. Four states:

- `ACTIVE` — the Entitlement is non-empty: **some** subscription is live (`hasActive: true`). Full access; no banner.
- `SCHEDULED` — the Entitlement is empty, but a future-dated ACTIVE/TRIALING row exists (a Future Subscription, or a brand-new member whose sub has not started). No access yet; banner reads "your subscription starts on {startDate}". SCHEDULED takes precedence over EXPIRED.
- `EXPIRED` — the Entitlement is empty and no future row exists, but at least one past subscription row does. No access; banner reads "your subscription has expired".
- `NONE` — no subscription rows at all (never subscribed). No banner.

Precedence is `ACTIVE > SCHEDULED > EXPIRED > NONE`, so a member who is live on one plan and expired on another reads `ACTIVE`. The state answers "can this member get into the gym?", **not** "what is the state of each product they bought": exhausting a **Session Pack**'s credits never produces a banner — remaining credits are reported per subscription instead.

Only computed for the **member** role; coaches, admins, and super-admins are always `ACTIVE`/`NONE` and never trip the banner. `hasActive` remains the gate for *general* access; `subscriptionState` is additive and only distinguishes *why* access is absent. Note that `hasActive` is **not** the gate for registering on a schedule — see **Restricted Schedule** and **Session Credit**.

**Backdated Subscription (Suscripción Retroactiva)**:
A subscription created with a **past** `startDate`. Only permitted for **External Plans** (`plan.amount === 0`) — plans the platform does not charge for, whatever is paid outside it — so backdating lets the admin record a membership from the day the member actually started using the gym instead of gifting those already-used days. Because the period end is computed from the backdated start (`calculatePeriodEnd(startDate, plan)`), the elapsed days are absorbed by the member — their period ends sooner, not later. Contrast with **Future Subscription** (start in the future).

Rules:
- Allowed **only** when `plan.amount === 0`. Paid plans must start today (neither past nor future).
- The resulting period end must be strictly **after today** — a backdate whose whole period has already elapsed is rejected (this also bounds how far back a backdate can reach: less than one plan interval; there is no separate absolute cap).
- Permitted **only if no overlapping subscription to the *same plan* exists**: no subscription for the same user+company **and the same plan** in status `ACTIVE`, `TRIALING`, `PAST_DUE`, or `PAUSED` whose paid period `[currentPeriodStart, currentPeriodEnd]` intersects the new subscription's whole span `[startDate, periodEnd]`. A live subscription to a *different* plan never blocks — holding several at once is normal (see **Entitlement**); the rule only prevents paying twice for the same period of the same plan. A `CANCELED` subscription only blocks days it already granted, when it ended by expiring (see **Renewal**); one cut by a **Radical Cancellation** never blocks.
- Not gated by role: backdating can only ever **shorten** a member's period, so there is no incentive to abuse it.

**Session Pack (Bono)**:
A **Plan** that, in addition to its time interval, carries a finite number of **Session Credits**. Every plan has a time span; a Session Pack additionally caps how many schedules the member may attend within it. The pack ends when *either* its credits are exhausted *or* its period end is reached — whichever comes first. A plain time-based plan is simply a plan with unlimited credits. A Session Pack is **single-use**: it never auto-renews and a closed pack cannot be reactivated; buying another pack of the *same* plan creates a new subscription, starting when the current one ends or later, since two live subscriptions to one plan are never allowed. A pack **coexists** with live subscriptions to other plans (see **Entitlement**), and a member whose only subscription is a pack still has full general access (`hasActive: true`). Session Packs may be **External Plans** (`amount === 0`) like any other plan, but never carry a trial period.

**Session Credit (Crédito de sesión)**:
The consumable unit of a **Session Pack**: one credit entitles a member to register on one **Schedule**. When the member's **Entitlement** holds several live subscriptions, the one that is charged is **the one that opened the door**: the subscription that satisfies the schedule's **Restricted Schedule** rule. Where more than one qualifies — which includes every unrestricted schedule — the **unlimited** one wins (`creditsTotal === null`), so a credit is never spent on a class another live subscription already admits the member to for free. Between two Session Packs that both qualify, a pack with credits left is preferred over an exhausted one, and among those the one that **expires first** pays, so credits are not stranded in a pack that ends while a longer one is being spent. The subscription that paid is **recorded on the registration**, and every refund goes back to *that* one — never to a re-derived one. A credit is **consumed at registration time** (not when the schedule takes place) — a no-show still spends the credit. A credit is **refunded** when the member unregisters before the schedule starts, or when the gym cancels the schedule (manually or via automatic cut-off). Joining a **Waitlist** does not consume a credit; it requires at least one available credit, and the credit is consumed at the moment of promotion — a waitlisted member with no credits left is skipped and dropped from that waitlist (the next candidate is tried; if nobody can take it, the seat stays free).

Rules:
- The credit total is **snapshotted onto the subscription** when it is created; editing the plan's credit count later never changes packs already sold.
- **The paying subscription is recorded on the registration**, not re-derived when the member unregisters: with several live subscriptions, re-deriving would refund the credit to the wrong one. The refund always returns the credit to the subscription that spent it.
- Only a subscription in `ACTIVE`/`TRIALING` can open a door or spend a credit. A `PAST_DUE` pack admits nobody, even while the member keeps general access through another live subscription.
- Reaching **0 credits does not end the subscription**: it stays active until its period end (the member keeps access to everything, including the schedules already booked) — only *new* registrations are refused. The end of the pack is communicated by exposing remaining credits **per subscription**, not by a new access state; a global `remainingCredits` is meaningless once a member holds several subscriptions.
- A registration made **by an admin or coach on the member's behalf** consumes a credit exactly like a self-registration, and is refused at 0 credits. The refusal is the validation error `NO_SESSION_CREDITS`; consumption and refund are recorded in the subscription history as `credit_consumed` / `credit_refunded` with the `scheduleId`. To gift a session, the admin first adjusts credits (audited, with a mandatory reason, gated like radical cancellation) and then registers the member.
- A **gym-side cancellation always refunds** the registered members' credits — even for a schedule that has already taken place — unless the pack is already closed. A credit is lost only when the member themselves chooses not to attend.
- **Plan changes** (`changePlan`, prorated) are not allowed into or out of a Session Pack; the route is deferred cancellation + a **Future Subscription** with the new pack.

Rationale for consuming at booking time and for keeping the subscription alive at 0 credits: [ADR 0004](./docs/adr/0004-session-credits-consumed-at-booking.md). Rationale for which subscription pays when several are live: [ADR 0006](./docs/adr/0006-multiple-concurrent-subscriptions.md).

**Restricted Schedule (Horario Restringido)**:
A **Schedule** that names a set of **Plans** it admits (`Schedule.allowedPlans`, many-to-many). An **empty set means unrestricted** — open to everyone, which is what every pre-existing schedule is and stays. A member may register only if **some subscription in their Entitlement** is to one of the named plans and is in `ACTIVE`/`TRIALING`; that same subscription is the one charged a **Session Credit**, if it carries any. The plans of the schedule and of the subscription always belong to the same company (tenancy is enforced on the write path by the `companyContext` filter and in the database by a trigger on the pivot table).

Rules:
- The gate is evaluated **only at registration time**. A booking already made is **never revoked** — not when an administrator adds the restriction to a schedule that already has attendees, not when the member's subscription lapses or switches plan before the class. Removing a non-qualifying member is a manual administrator action (`removeUserFromSchedule`).
- It is checked against the **Entitlement as it stands now**, not as it will stand on the class date: a **Future Subscription** to an allowed plan does **not** qualify.
- It is **not** gated by `hasActive`. Holding *a* live subscription is not enough and never was: the question is whether a *qualifying* one exists. A member with two live subscriptions may be admitted to the schedules of one plan and refused at those of the other.
- It applies to **every role** — there is no administrator or coach bypass, exactly like the **Session Credit** rule. Registration is self-service, so the caller is always the person being registered.
- It is ordered **after** booking limits and the advance-booking window but **before** the **Session Credit** check, so the refusal a member sees names the reason that actually applies: telling a member without the admitted plan to buy credits would be useless, since the credit would not open the door either. Capacity is not one of those reasons — it is not a refusal but a fork between a seat and the waitlist, and the gate is evaluated **before** that fork.
- Refusal raises the dedicated validation error `PLAN_NOT_ALLOWED_IN_SCHEDULE`, distinct from the capacity, booking-limit and credit ones.
- The API exposes `Schedule.allowedPlans` (raw, for the backoffice) and `Schedule.planAccess` — a **per-caller** derived field `{ canRegister, reason, requiredPlans }` the mobile app consumes instead of re-implementing the rule. Its scope is this restriction only: it never absorbs capacity, credits or the booking window.

- It applies to the **Waitlist** too, checked twice — on joining and again on promotion — exactly like the **Session Credit** rule. A non-qualifying member is refused when joining, with the same error. On promotion a candidate who has lost eligibility is skipped and dropped from **that** waitlist only; the seat falls through to the next eligible candidate, and if nobody qualifies it is left free. A place already held is never revoked: a waitlist slot is an option on a seat, evaluated when exercised.
- **A restricted plan may still be archived.** Archiving a Plan that schedules require is permitted and warns the administrator how many schedules reference it. The count is `Plan.requiredBySchedules` — `{ scheduleCount, scheduleProgrammedCount, total }`, where `scheduleCount` covers only the schedules still ahead and not cancelled (a past schedule admits nobody) and `scheduleProgrammedCount` the weekly templates, which would keep seeding the restriction. `archivePlan` returns the same figure, measured just before archiving. It is **informative**: archiving is never refused because of it, and the plan is never detached from any schedule. Those schedules become closed in practice — members holding a live subscription keep access until it lapses (the gate compares plans, not their status, so archiving cannot change the answer for them), and no new member can ever qualify. The restriction is **never silently dropped**: quietly reopening a restricted class would be a silent access failure.
- The **Schedule Programmed** template carries the same restriction (`ScheduleProgrammed.allowedPlans`, with the same tenancy trigger) and **seeds** it into every schedule it spawns, so an administrator configures it once instead of re-marking each week's instances. An individual schedule may diverge afterwards, but **editing the template overwrites the restriction on every future schedule of the days it keeps** — exactly as it already does for title, description, capacity, type and coach. Past schedules are never touched; omitting `allowedPlanIds` on the template update leaves every divergence alone.

Rationale for evaluating at booking, for ignoring Future Subscriptions and for the absence of any bypass or eviction: [ADR 0005](./docs/adr/0005-plan-restriction-evaluated-at-booking.md). For evaluating against a *set* of live subscriptions rather than a single one: [ADR 0006](./docs/adr/0006-multiple-concurrent-subscriptions.md).

**Invariant — CANCELED means the paid period is over**:
A `CANCELED` subscription never holds a still-live paid period: `CANCELED ⇒ currentPeriodEnd <= now`. This now holds **by construction**, not by convention (see [ADR 0003](./docs/adr/0003-deferred-only-cancellation.md)). There are three live routes into `CANCELED`, all invariant-preserving:

- **Deferred (default):** the billing CRON (`processBillingCycle`) fires when `currentPeriodEnd <= now`. Standard cancellation (`cancelSubscription`) is *always* deferred — it sets `cancelAtPeriodEnd = true` and leaves `status`/`currentPeriodEnd` intact, so the member keeps access for the period they are in. It also annuls the **scheduled period**, if there is one (a trimmed current period recovers its original end); a **Future Subscription** is another subscription and is annulled on its own. The `cancelAtPeriodEnd` input field is retained-but-ignored.
- **Radical (admin-only):** `radicalCancelSubscription` terminates immediately and *truncates* the period (`canceledAt = endedAt = currentPeriodEnd = now`, `nextBillingDate` cleared), forfeiting the member's remaining days. Gated by `plansPermissions.CREATE_UPDATE_DELETE`; requires a mandatory reason.
- **Taken over (assignment):** `createSubscription` closes what the new assignment replaces: a **Future Subscription** that had not started, truncated like a radical cancellation, and a **Session Pack** **trimmed** today, whose period has just ended.

Rows from before that ADR may break it: an immediate cancellation used to leave `currentPeriodEnd` in the future. They are recorded as `RADICAL_CANCELLATION`. Should an `EXPIRED` one still have its end ahead, renewing it reopens it at once.

**Closing reason** (`Subscription.closingReason`): every route ends in `CANCELED`, so the subscription records *why* it ended. It is set exactly while the subscription is `CANCELED` and cleared when it is reopened:

- `EXPIRED` — its period ran out and nobody renewed it, whether it was a plain subscription, a **Session Pack** (exhausting its credits does not close it) or one with a payment pending. The only reason that leaves an **External Plan** renewable.
- `RADICAL_CANCELLATION` — an administrator cut it short.
- `ANNULLED` — a **Future Subscription** that never started, whether an administrator cancelled it or another assignment replaced it: it never granted access.

An **External Plan** always closes when its period ends, whatever `cancelAtPeriodEnd` says, unless an administrator has scheduled a **Renewal**, in which case the CRON moves it on to that period. The CRON never renews it by itself nor turns its trial into a period, `forceRenewal` is refused, and so is `reactivateSubscription` once it is closed. The exception is a **global** plan (no company): it is what grants a gym its administration, which only counts while that subscription is active, so past its period it stays active unless `cancelAtPeriodEnd` is set.

The day before the last day of access the member is told by push and email, unless a scheduled period or a **Future Subscription** to the same plan follows, or the subscription does not close by itself. The end is exclusive: ending on the 28th at 00:00 makes the 27th the last day.

`adminOverride` can no longer transition to `CANCELED`. The old "replace a recently-cancelled subscription with a pending period" path (`findRecentCanceledWithPendingPeriod` / `replaceCanceledSubscription`, "Vertiente 3") — plus the caller-less `replaceSubscription` machinery — was provably dead once the invariant held and has been deleted. See [ADR 0003](./docs/adr/0003-deferred-only-cancellation.md).
