# TNA (Training Needs Analysis) — Production Readiness Audit

**Scope:** the HR-initiated TNA exercise feature (`tna_*` tables, `tna.*` permissions, `/strategy/training-needs-analysis/*`), not the separate Training Request feature (`training_needs`).
**Method:** static code review of `apps/api` and `apps/web`, migrations, and tests. Nothing was run, no code was changed by this audit.
**Evidence labels:** **[Verified]** = confirmed by reading the code path end to end. **[Risk]** = plausible from the code but needs a runtime reproduction to confirm.
**Not audited:** the Form Builder internals, the notification bell UI, and the Training Request feature. Two features added in this same session are mentioned only where they touch TNA: single-record Export (`apps/web/lib/record-export.ts`) and Create course from an approved response (`apps/web/lib/course-source-context.ts`). Neither has been reviewed to audit depth or tested.

---

## 1. Executive Summary

**Overall:** TNA is a well-structured, mostly correct *HR-to-department-manager data-collection workflow*. It has a clear lifecycle, solid tenant isolation (row-level security on every table), a good permission model for its own scope, and thoughtful touches (roster snapshotting, 404-instead-of-403, a no-login magic link). It is **not production-ready for a general enterprise rollout**.

**Maturity:** roughly a strong beta for a single-tenant HR team running small campaigns. The core happy path works and is tested. Operational features (reminders, reporting, scoped manager access, audit trail, scale handling) are absent or thin.

**Most important context:** the product does not implement the "employee → manager review → admin" model the audit brief assumes. Participants are **department managers, assistant managers, role holders and named users**. Approvers are people HR assigns per response. There is no manager-reviews-direct-reports flow and no team targeting. This is a design decision, not a bug, but several brief questions are "missing" for that reason (Section 2).

**Biggest risks (details in Section 3):**
1. **Silent rollback of successful writes.** Every request runs in one transaction committed *after* the response is sent. A caught database error leaves the transaction aborted, so the final `COMMIT` becomes a rollback while the client already got a 200 (F-01).
2. **Assignment emails may silently not send.** Emails are fired after the handler returns, on a connection that is then committed and released (F-02).
3. **A magic-link holder can search the whole user directory** with no rate limit (F-03).
4. **Default approver is skipped for magic-link submissions**, so those responses sit unreviewed (F-04).
5. **No reminders, no auto-close, no reporting, no audit log.** The campaign depends on someone manually watching it (Section 4).

**Verdict:** release only to a pilot tenant after the P0 items. Do not market it as a full enterprise TNA module until P1 is done.

---

## 2. Existing Feature Breakdown

### 2.1 Components

| Layer | Where |
|---|---|
| Exercise + roster routes (create, edit, start, close, reopen, archive, begin-review, commit, add/remove participant, my assignments, submit) | `apps/api/src/tna/tenant-tna-routes.ts` (1,038 lines) |
| Approvers + comments | `apps/api/src/tna/tenant-tna-approval-routes.ts` |
| No-login magic link routes | `apps/api/src/tna/public-tna-routes.ts` |
| Shared rules (open-for-submission, drafts, approval recompute, visibility) | `apps/api/src/tna/tna-shared.ts` |
| Roster resolution | `apps/api/src/tna/resolve-tna-participants.ts` |
| Schema | `apps/api/src/db/schema/tna-{exercises,assignments,responses,response-approvers,response-comments}.ts` |
| Migrations | `0048–0052`, `0140–0145`, `0149–0152`, `0162`, `0175–0178` |
| Web: list, detail, create/edit, participant form, magic-link form, response viewer | `apps/web/app/(dashboard-shell)/strategy/training-needs-analysis/*`, `(tna-editor)`, `(tna-response-editor)`, `(tna-response-viewer)`, `tna-response/` |
| Response form definition | Form Builder form key `tna_response`, seeded by `0144` (all tenant-editable) |

### 2.2 Status by capability

| Capability | Status |
|---|---|
| Create/edit/delete a draft exercise; title, description, deadline | **Fully implemented** |
| Target departments, roles, specific users, "all departments" | **Fully implemented** (snapshot roster, recomputed on every draft edit and at Start) |
| Target **teams** | **Missing** — `TNA_TARGET_TYPES` is only department/role/user (`tna-exercises.ts:73`). There is no team concept to target. |
| Configure what participants answer | **Fully implemented** via Form Builder (`tna_response`); required/optional enforced on submit |
| Lifecycle draft → active → closed → under_review → committed, plus reopen, archive | **Fully implemented**, 5 states, DB check constraint, covered by `tna-lifecycle.test.ts` |
| Participant: list assigned TNAs, save draft, submit, multiple responses per assignment | **Fully implemented** |
| Participant: **edit a submission before the deadline** | **Missing** — a submitted response is locked forever (`getWritableResponse` requires `draft`) |
| Participant: view own submission status | **Partially implemented** — status is shown, but there is no list of approval outcome or feedback for the participant |
| Magic-link access | **Implemented, with weaknesses** (F-03, F-04, F-11) |
| Per-response multi-approver sign-off, reopen, threaded comments | **Implemented**, with defects (F-04, F-12) and **no tests** |
| Manager reviews employees' submissions / requests revisions / rejects | **Missing** (not part of this design). There is no reject and no "request revision" state — only pending / under review / approved. |
| Manager scoped visibility (see only my department's responses) | **Missing** — only `tna.manage` / `tna.view`, both org-wide |
| Admin monitoring: progress counts, roster, drill into a response | **Partially implemented** — counts and roster only; no breakdown by department/team |
| Reports, dashboards, analytics | **Missing** |
| Export | **Partially implemented** — single-record export was added in this session; no bulk or exercise-level export |
| Reminders / deadline notifications / escalation | **Missing** — only a one-time assignment email and in-app notification |
| Auto-close at the deadline | **Missing** — submissions stop (`isExerciseOpenForSubmission`) but `status` stays `active` until HR clicks Close |
| Audit log | **Missing** — only scattered `createdBy / committedBy / reopenedBy / assignedBy` fields |
| Tests | **Partially implemented** — 28 API integration tests, no approval/comment/public-search tests, no frontend or e2e tests |

---

## 3. Findings and Issues

Severity: **Critical** = fix before any production use. **High** = fix before wide rollout. **Medium / Low** = hardening and polish.

### F-01 — Business writes can be silently rolled back while the client sees success — **Critical [Risk]**
- **Evidence:** `apps/api/src/plugins/tenant-context.ts:37-47` commits the per-request transaction in `onResponse` (after the reply is sent) and rolls back only in `onError`. TNA handlers wrap notification writes in `try/catch` and carry on (`tenant-tna-approval-routes.ts` approve, reopen, comment, assign; `tenant-tna-routes.ts:439-453`). The code itself acknowledges the limitation (`tenant-tna-routes.ts` comment on the Start notification block).
- **Why it matters:** in PostgreSQL, once a statement fails inside a transaction, every later statement fails, and a final `COMMIT` on an aborted transaction silently behaves as `ROLLBACK`. If a notification insert fails at the database level (for example a foreign-key violation for a deleted recipient), the `catch` hides the error, the handler returns 200/201, and `COMMIT` discards the approval or comment that was just "saved".
- **Impact:** an approver clicks Approve, sees success, and the approval is gone. No log line points at it.
- **Fix:** run notifications in their own savepoint (`SAVEPOINT` / `ROLLBACK TO`) or after commit via an outbox table; or stop swallowing database errors so the request fails visibly and rolls back. Add a test that forces a notification failure and asserts the approval persists.
- **Complexity:** Medium. Also affects every other module using `request.tenantDb`.

### F-02 — Assignment emails run after the transaction has ended — **High [Risk]**
- **Evidence:** `void notifyTnaParticipants(request.tenantDb, …)` at `tenant-tna-routes.ts:455` and `:740`. It issues `users` and `tenants` queries on `request.tenantDb` (`:1007-1013`) *after* the handler returns, while `onResponse` is committing and releasing the same pooled client (`tenant-context.ts:37-47`).
- **Why it matters:** after commit, `app.tenant_id` is no longer set, so row-level security returns zero rows. The `if (!tenant) return;` guard then exits **without sending anything and without an error**. Or the client is already back in the pool and running someone else's request. The magic-link test passes, but that is timing-dependent.
- **Impact:** participants are told in-app but never get the email with their no-login link. HR sees a successful Start.
- **Fix:** gather the recipient emails and tenant subdomain *inside* the request, then send after commit using plain data (no database handle). Better: write an `email_outbox` row in the transaction and send from a worker with retries (also fixes F-09).
- **Complexity:** Small to Medium.

### F-03 — Magic-link token grants an unthrottled user-directory search — **High [Verified]**
- **Evidence:** `public-tna-routes.ts:222-233` calls `searchPeopleAndRoles(db, search)` (`form-builder/people-search.ts`) for any holder of a valid token. It returns name and **email** of up to 20 users per query, across the whole tenant. There is no rate limiting anywhere in the API except a comment in platform auth (grep for `rate-limit` finds nothing else, and `package.json` has no limiter plugin).
- **Why it matters:** the link is emailed, forwardable, appears in browser history and server logs (token in the query string), and **never expires** (F-11). Anyone who gets it can enumerate every employee's name and email.
- **Impact:** employee PII exposure from a leaked email link.
- **Fix:** add rate limiting to every `/public/*` route; restrict the search to the minimum fields (name only, no email, or hash-match only); require the field to be present on the form; log token use; add token expiry or an "active until the exercise commits" check.
- **Complexity:** Small (rate limit) to Medium (scoped search).

### F-04 — Magic-link submissions never get a default approver — **High [Verified]**
- **Evidence:** the session submit inserts the exercise creator as approver and recomputes status (`tenant-tna-routes.ts:976-983`). The public submit (`public-tna-routes.ts:183-213`) does neither.
- **Why it matters:** the emailed link is the primary participant path, so most responses arrive via it.
- **Impact:** those responses stay `pending` with nobody assigned. Nobody is notified that they need review. HR must find and assign each one by hand.
- **Fix:** extract the "on submit" step into one shared function in `tna-shared.ts` and call it from both paths. Also notify the assigned approver.
- **Complexity:** Small.

### F-05 — Deadline is evaluated in UTC with no tenant timezone — **Medium [Verified]**
- **Evidence:** `tna-shared.ts:17-21` compares `new Date().toISOString().slice(0,10)` to the `date` column. The web `isPastEndDate` does the same.
- **Impact:** a tenant at UTC-8 loses the evening of the deadline day (or at UTC+10 gains hours). "Overdue" badges can be wrong by a day.
- **Fix:** store a tenant timezone and compare in it, or store the deadline as an end-of-day timestamp.
- **Complexity:** Small to Medium.

### F-06 — Exercise dates and fields are barely validated — **Medium [Verified]**
- **Evidence:** `validateExerciseBody` (`tenant-tna-routes.ts:50-66`) only checks the deadline parses as a date and the title is non-empty. A deadline in the past is accepted on create and on edit. No length limits on title/description.
- **Impact:** an exercise can be created already overdue; a Start on a past deadline produces participants who cannot respond (`isExerciseOpenForSubmission` is false) yet receive an email asking them to.
- **Fix:** reject a past deadline on create/Start; on edit allow it only with an explicit warning; add length limits.
- **Complexity:** Small.

### F-07 — Start has no concurrency guard and rotates tokens twice on a double-click — **Medium [Verified]**
- **Evidence:** `tenant-tna-routes.ts:394-461` reads `status = 'draft'`, then updates `status = 'active'` with no `WHERE status = 'draft'`. Two near-simultaneous Starts both pass the check, both regenerate every token, and both send emails.
- **Impact:** the first email's link stops working (its token was rotated); participants get two emails.
- **Fix:** make the transition a conditional update (`UPDATE … WHERE id = $1 AND status = 'draft' RETURNING`) and use the returned row to decide whether to proceed. Same pattern for close/begin-review/commit.
- **Complexity:** Small.

### F-08 — Start does one UPDATE per participant and the list endpoint is N+1 — **Medium [Verified]**
- **Evidence:** `tenant-tna-routes.ts:417-423` loops one `UPDATE` per assignment; `:226-232` runs two extra queries per exercise in `GET /tenant/tna-exercises`; `GET …/assignments` is unpaginated.
- **Impact:** a campaign with thousands of participants makes Start slow inside a single request transaction. The list slows as exercises accumulate. Participant tables become unusable at scale.
- **Fix:** bulk-update tokens with a single statement; aggregate progress and department names in one grouped query; paginate and filter the roster server-side.
- **Complexity:** Medium.

### F-09 — Notification and email failures are unrecoverable — **Medium [Verified]**
- **Evidence:** email failures are only `console.error`'d (`tenant-tna-routes.ts:1021-1023`); no retry, no outbox, no delivery status. The link is built as `http://…` with a hard-coded fallback domain `tm.com` when `ROOT_DOMAIN` is unset (`:1013, :1019`).
- **Impact:** missed emails are invisible. A misconfigured environment sends insecure or wrong links.
- **Fix:** outbox + worker with retry and a per-assignment "email sent" status HR can see; use the configured public base URL and `https`.
- **Complexity:** Medium.

### F-10 — Participant "create draft" is not truly idempotent under concurrency — **Low [Verified]**
- **Evidence:** `getOrCreateDraftResponse` (`tna-shared.ts:99-107`) is select-then-insert. The partial unique index `tna_responses_one_draft_per_assignment_unique` correctly prevents duplicates, but the second concurrent request gets a unique-violation 500 instead of the existing draft.
- **Fix:** `INSERT … ON CONFLICT DO NOTHING RETURNING`, then select.
- **Complexity:** Small.

### F-11 — Magic link never expires and has no revocation — **Medium [Verified, by design]**
- **Evidence:** documented in `tna-assignments.ts` ("not single-use/expiring"). The token only rotates on Start.
- **Impact:** see F-03. Anyone with the link can read the participant's own responses and write drafts until the exercise stops accepting responses; read access remains afterwards.
- **Fix:** expire at commit or after N days after the deadline; add an HR "resend / revoke link" action.
- **Complexity:** Small to Medium.

### F-12 — Approval workflow edge cases — **Medium [Verified]**
- **Evidence:** `tenant-tna-approval-routes.ts`.
  - A deactivated approver stays on the list and can never approve, so the response can never reach `approved` unless HR notices and removes them.
  - Approve is read-then-write without a lock; two approvers acting together can each recompute `under_review`, so the "fully approved" notification can be lost.
  - Assign, reopen and comment ignore the exercise status, so a **committed** exercise can still have its responses re-opened and re-approved.
  - Reopen does not notify the participant (approved does).
  - The creator is auto-assigned as approver even when they are also the submitter (for example HR targets themselves), which allows self-approval.
- **Fix:** guard on exercise status; lock the response row during approve (`SELECT … FOR UPDATE`); surface archived approvers; block self-approval unless explicitly allowed.
- **Complexity:** Small to Medium.

### F-13 — Admin drill-in ignores the exercise id — **Low [Verified]**
- **Evidence:** `GET /tenant/tna-exercises/:exerciseId/assignments/:assignmentId` (`tenant-tna-routes.ts:636-665`) authorizes and loads by `assignmentId` only; `exerciseId` in the URL is never checked.
- **Impact:** same-tenant only (RLS holds), so not an exposure, but a mismatched URL silently shows a different exercise's data.
- **Fix:** add `AND tna_exercise_id = :exerciseId`.
- **Complexity:** Small.

### F-14 — Draft saves are not type-validated and have no size cap — **Medium [Verified]**
- **Evidence:** `PATCH …/responses/:responseId` calls `writeCustomFieldValues` without `validateCustomFieldValues` (`tenant-tna-routes.ts`, `public-tna-routes.ts:155-178`); `save-values.ts` stores any JSON for any non-system field key. Validation happens only on submit.
- **Impact:** arbitrary-shaped or very large JSON values can be stored in drafts (bounded only by the framework's body limit). Admin views and exports then have to cope with bad shapes.
- **Fix:** validate types on save (skip only the "required" rule); cap per-field and total size.
- **Complexity:** Small.

### F-15 — Business-logic duplication and oversized route file — **Low [Verified]**
- **Evidence:** the participant routes in `tenant-tna-routes.ts` and `public-tna-routes.ts` duplicate the open/writable/validate/submit logic; `hasAnyTnaAdminPermission` (`tenant-tna-routes.ts:1028`) re-implements `userHasAnyPermission`; the routes file is 1,038 lines mixing exercises, roster, participant and mail code.
- **Impact:** the missing default approver (F-04) is exactly this drift.
- **Fix:** move the lifecycle and submit rules into service functions in `tna-shared.ts`; split the file by concern.
- **Complexity:** Medium.

### F-16 — AI assistant exposes full TNA responses to the model provider — **Medium [Verified]**
- **Evidence:** `ai/tools/forms.ts` `list_form_submissions` returns up to 200 responses with respondent name, email, department and every answer to the AI provider. It is correctly gated on `tna.manage` / `tna.view`.
- **Impact:** a privacy and data-processing question rather than an access bug: sensitive HR narrative leaves the system.
- **Fix:** confirm this is covered by the tenant's data-processing terms; redact emails; consider an opt-in setting.
- **Complexity:** Small.

### F-17 — Test coverage gaps — **High [Verified]**
- **Evidence:** 28 TNA integration tests (`tna-*.test.ts`) cover lifecycle, permissions, resolution, magic link, remediation and tenant isolation (2 tests). **Nothing** covers the TNA approval, reopen or comment routes (`grep` finds only AI tests referencing those tables), public people-search, concurrency, or notification failure. No frontend tests for TNA; no e2e suite exists in the repo.
- **Fix:** see Section 8.
- **Complexity:** Medium.

---

## 4. Missing Functionality

Only items that fit this product's existing architecture. For each: problem solved, and value.

| # | Capability | Problem it solves | Business value |
|---|---|---|---|
| M-1 | **Reminders and escalation** (N days before deadline, on the deadline, overdue to HR) | Today a campaign depends on someone watching it; incomplete responses silently stay pending | Completion rate, the main KPI of a TNA |
| M-2 | **Auto-close at the deadline** (scheduled job) | `status` stays `active` after the deadline; "Overdue" is only a badge | Removes a manual step and a state mismatch |
| M-3 | **Deadline extension per participant** (not only the whole exercise) | One slow manager forces HR to extend everyone | Fairness and control |
| M-4 | **Reject / request-revision outcome**, and let a participant edit a returned response | Approvers can only approve or leave pending; a submitted response is locked forever | Real review loop; fewer "submit another response" workarounds |
| M-5 | **Scoped visibility for managers** (their department only) | Only org-wide `tna.view` exists | Lets managers track their own department without seeing everyone |
| M-6 | **Reporting and analytics:** completion by department, responses by priority/skill gap/business objective, exercise-level approval roll-up | HR must open responses one by one; progress is a single percentage | Turns collected data into decisions |
| M-7 | **Bulk export** (exercise-level CSV/Excel), plus filters and pagination on the roster | Only single-record export exists; the roster is unpaginated | Reporting outside the app; scale |
| M-8 | **Audit log** (who started, closed, reopened, assigned, approved, changed deadline, and when) | Compliance and "who changed this?" are unanswerable beyond a few columns | Accountability for HR data |
| M-9 | **Exercise templates / duplicate exercise** | Recurring annual exercises are rebuilt from scratch | Time saved; consistency |
| M-10 | **Convert approved responses into training** in bulk | Create-course exists per response only; no link back from a course to the response, no status tracking | Closes the loop from need to training; a `source_response_id` link would show "needs addressed" |
| M-11 | **Historical comparison between exercises** | No cross-exercise view | Trend of skill gaps over years |
| M-12 | **Exercise-level approval status and commit guard** | Commit ignores whether responses were approved | Prevents committing unreviewed data |

Deliberately **not** recommended: configurable multi-stage approval chains and notification preferences. The current per-response approver list already covers the use case; add stages only if a customer asks.

---

## 5. Security and Data Integrity Assessment

**Strong:**
- Row-level security is enabled and forced on every TNA table (`0141`, `0150`, `0177`), and the tenant id comes only from the verified session. Cross-tenant tests exist (2).
- Participant routes check assignment ownership and return 404 for foreign assignments.
- Approvals are own-identity only, and the approval routes 404 rather than 403 for outsiders.
- Magic-link tokens are 32 random bytes and only their SHA-256 hash is stored (`platform-auth/session.ts:7-14`), which makes guessing infeasible.
- The partial unique index prevents two open drafts per assignment, and unique indexes prevent duplicate approvers and duplicate assignments.

**Weak:**
- **F-03** user directory enumeration through a forwardable link, with no rate limiting on any public route.
- **F-11** tokens never expire.
- **F-01** transactional integrity with swallowed errors.
- **F-14** unvalidated draft values.
- **F-13** URL-resource mismatch.
- **IDOR review:** I found no cross-tenant IDOR. The same-tenant gaps are F-13 and the lack of manager scoping (M-5).
- **Data lifecycle:** removing a pending participant hard-deletes the assignment and any draft response; assignments removed during draft re-sync are hard-deleted too. There is no soft delete or history for either.
- **Attachments:** the TNA response form has no file-upload field, so file-upload risk does not apply to TNA today.

---

## 6. UX/UI Assessment

Observed from reading the screens (not by running them).

| Area | Observation | Improvement |
|---|---|---|
| Exercise list | All exercises are loaded and filtered client-side (`tna-list-client.tsx`); fine at tens, not at hundreds | Server-side search, filter and pagination |
| Roster table | No search, filter, sort or pagination; status is only Pending/Submitted | Add department filter, approval-status column, "send reminder" per row |
| Approvals & comments | Lives in a drawer opened from a header button; approvers with no TNA permission land on a page whose only action is hidden behind that button | Show a prominent "Awaiting your approval" banner for assigned approvers |
| Participant form | Manual "Save draft" only; no autosave, no unsaved-changes warning | Autosave with a "saved" indicator; confirm before leaving |
| Overdue | Only a badge on the detail page | A visible state for participants ("Closed — contact HR") and a list of overdue participants for HR |
| Errors | Mutation failures were silent on the approver controls in the original code; the review-drawer errors were added later for Training Request only | Show failure banners for approve/remove/comment in the TNA drawer too |
| Empty and loading states | Present and consistent with the rest of the app | None needed |
| Consistency | Headings, row menus, and shells now match across TNA and Training Request | None needed |
| Accessibility | Icon-only buttons have `aria-label`s; the target picker is a custom combobox without keyboard navigation or ARIA roles | Add combobox roles and keyboard support |
| Responsive | The roster table uses a horizontal scroll wrapper; the response viewer's fixed sidebar is not adapted for narrow screens | Collapse the sidebar into a select on small screens |

---

## 7. Production Readiness Scorecard

| Area | Score | Findings |
|---|---:|---|
| Feature completeness | **5/10** | The core collect-and-review loop works, but reminders, reporting, reject/revise, manager scoping and audit trail are missing. |
| Architecture | **6/10** | Clear separation of schema, shared rules and routes; RLS-based tenancy is sound. Weakened by duplicated participant logic, a 1,000-line routes file, and the transaction-after-response model (F-01, F-02, F-15). |
| Code quality | **7/10** | Readable, well-commented, strongly typed, consistent conventions. Minor duplication (F-15). |
| Database design | **7/10** | Good constraints, partial unique indexes, RLS, check constraints. Missing audit/history, soft deletion, an index for the approver-by-user lookup, and a timezone-aware deadline. |
| Security | **5/10** | Strong isolation and token hashing, undercut by directory enumeration through a non-expiring link with no rate limiting (F-03, F-11) and swallowed-error rollback (F-01). |
| Performance | **5/10** | Fine for small campaigns. N+1 list, per-row token updates, unpaginated roster, and client-side filtering will degrade at hundreds of exercises or thousands of participants (F-08). |
| Error handling | **4/10** | Notification errors are swallowed in a way that can lose data (F-01), emails are lost silently (F-02, F-09), and several UI actions show no failure feedback. |
| Testing | **5/10** | 28 meaningful integration tests on lifecycle, permissions and isolation, but nothing on approvals/comments, public search, concurrency or failure paths, and no frontend or e2e tests (F-17). |
| UX/UI | **6/10** | Consistent and clean, with good empty/loading states. Missing autosave, scalable list/roster controls, overdue handling and approver prompts. |
| Scalability | **4/10** | Single-request transactional Start, unbatched writes, no background processing at all (no scheduler or worker exists in the API), and a mail path with no queue. |

No score above 7: nothing here has been exercised under load, in production, or with a failure-injection test.

---

## 8. Prioritized Improvement Roadmap

### P0 — Critical (before any production use)

| # | What | Why | Outcome | Depends on | Size | Files |
|---|---|---|---|---|---|---|
| P0-1 | Isolate notification writes from business writes (savepoint or outbox) and stop swallowing database errors (F-01) | Prevent silent rollback of approvals/comments | A failed notification never loses a saved action | — | M | `plugins/tenant-context.ts`, `notifications/notification-service.ts`, `tna/tenant-tna-approval-routes.ts`, `tna/tenant-tna-routes.ts` |
| P0-2 | Fix the email path: collect data in-request, send after commit; verify with a test (F-02) | Participants must reliably get their link | Emails sent or visibly failed | — | S | `tna/tenant-tna-routes.ts`, `tna/tna-assignment-mailer.ts` |
| P0-3 | Rate-limit `/public/*`; remove email from public people-search; consider expiry (F-03, F-11) | Stop PII enumeration | Link leak no longer exposes the directory | — | S–M | `tna/public-tna-routes.ts`, `form-builder/people-search.ts`, `server.ts` |
| P0-4 | One shared "on submit" function incl. default approver and notification, used by both paths (F-04) | Magic-link responses are otherwise unreviewed | Same outcome regardless of entry path | — | S | `tna/tna-shared.ts`, both route files |
| P0-5 | Conditional state transitions (`WHERE status = …`) for start/close/reopen/begin-review/commit (F-07) | Prevent double Start token rotation | Idempotent lifecycle | — | S | `tna/tenant-tna-routes.ts` |
| P0-6 | Tests for approval, reopen, comments, public search, concurrency and failure paths (F-17) | Lock the above fixes in | Regression safety | P0-1…5 | M | `apps/api/tests/integration/` |

### P1 — High

| # | What | Why | Outcome | Depends on | Size | Files |
|---|---|---|---|---|---|---|
| P1-1 | Reminder and overdue notifications + a scheduler/worker (M-1) | Completion depends on chasing | Higher completion, less manual work | Outbox from P0-1/2 | L | new job module, `mail/`, `notifications/` |
| P1-2 | Auto-close at deadline (M-2) | State matches reality | `closed` set automatically | Scheduler | S | scheduler, `tna-shared.ts` |
| P1-3 | Deadline validation + tenant timezone (F-05, F-06) | Avoid off-by-one-day and already-overdue exercises | Correct deadlines | — | S–M | `tenant-tna-routes.ts`, `tna-shared.ts`, tenant settings |
| P1-4 | Reject / request revision + participant edit-after-return (M-4) | Real review loop | No dead-end submissions | — | M | schema, `tenant-tna-approval-routes.ts`, participant UIs |
| P1-5 | Approval edge cases: lock on approve, block approvals on committed exercises, flag deactivated approvers, self-approval rule (F-12) | Integrity of the sign-off | Trustworthy approval state | — | S–M | `tenant-tna-approval-routes.ts`, `tna-shared.ts` |
| P1-6 | Scale the list and roster: grouped queries, bulk token update, server-side pagination/filter (F-08) | Usable with large tenants | Predictable performance | — | M | `tenant-tna-routes.ts`, list/detail clients |
| P1-7 | Audit log (M-8) | Accountability | Searchable history of lifecycle and approval events | — | M | new table, hooks in routes |

### P2 — Medium

| # | What | Why | Size |
|---|---|---|---|
| P2-1 | Draft-save validation and size caps (F-14) | Clean data in admin views and exports | S |
| P2-2 | Email outbox with retry and visible per-participant delivery status; correct base URL and `https` (F-09) | No silent email loss | M |
| P2-3 | Manager-scoped visibility (M-5) | Managers can track their own department | M |
| P2-4 | Exercise-level reporting and bulk export (M-6, M-7) | Turns data into decisions | M–L |
| P2-5 | Participant autosave; unsaved-changes guard; approver "awaiting you" banner; error banners in the TNA drawer (Section 6) | Fewer lost answers, faster reviews | S–M |
| P2-6 | Refactor: shared lifecycle/submit services; split the routes file; fix F-10 and F-13 (F-15) | Remove drift that caused F-04 | M |
| P2-7 | Confirm and document AI data handling (F-16) | Privacy compliance | S |

### P3 — Future

Exercise templates and duplication (M-9); linking courses back to the responses they address, with "needs addressed" tracking (M-10); historical comparison (M-11); exercise-level approval roll-up and commit guard (M-12); per-participant deadline extensions (M-3).

---

## 9. Recommended Implementation Plan

1. **Phase 1 — Critical bugs and security (P0).** Do P0-1 and P0-2 first because they change how notifications and email are written, and everything else builds on that. P0-3 to P0-5 are independent and small. Write P0-6 tests alongside each fix.
2. **Phase 2 — Core workflow completion (P1-1 to P1-5).** Introduce the scheduler (needed by reminders and auto-close), then reject/revise and the approval edge cases. Reminders depend on the outbox from Phase 1.
3. **Phase 3 — Scale and operations (P1-6, P1-7, P2-2).** Query and pagination work, audit log, email delivery visibility.
4. **Phase 4 — UX improvements (P2-1, P2-5).** Draft validation, autosave, approver prompts, error feedback.
5. **Phase 5 — Reporting and analytics (P2-3, P2-4).** Manager scoping first (it affects every report's access rules), then reports and bulk export.
6. **Phase 6 — Advanced and integrations (P3).** Templates, course-to-response linking, historical comparison.
7. **Release gate:** an e2e smoke path (create → start → participant submits via link → approver approves → commit), a load test of Start with a few thousand participants, and a failure-injection test for notifications.

---

## 10. Final Production Readiness Verdict

1. **Can the current TNA feature safely be released to production?** Not for general availability. It can run a **pilot** for one tenant with a small number of exercises after the P0 fixes. Until F-01 and F-02 are fixed, an approval can vanish and assignment emails can be skipped without anyone noticing.
2. **The five biggest things to fix:**
   1. Silent rollback after swallowed database errors (F-01)
   2. Emails sent after the transaction ends (F-02)
   3. Magic-link directory search with no rate limiting or expiry (F-03, F-11)
   4. No default approver on magic-link submissions (F-04)
   5. No tests for the approval, comment and public-link paths, plus no concurrency guard on lifecycle changes (F-17, F-07)
3. **What functionality is missing?** Reminders and escalation, auto-close, reject/request-revision, participant edit-after-return, manager-scoped visibility, reporting and bulk export, audit log, templates, and team targeting. See Section 4.
4. **Architectural changes needed?** One: a background-work mechanism (an outbox table plus a worker or scheduler). It is the shared foundation for reliable email, reminders and auto-close, and it also removes the transaction-timing hazard behind F-01 and F-02. Beyond that, no rewrite: consolidate the duplicated participant logic into services.
5. **What should be implemented first?** P0-1 and P0-2 (notification and email integrity), then P0-4 (default approver) and P0-3 (public route hardening), with tests.
6. **What can safely be postponed until after launch?** Templates, historical comparison, per-participant deadline extensions, course-to-response linking, multi-stage approval chains and notification preferences, and the accessibility and responsive polish in Section 6.

---

## Appendix — Verification notes and limits

- Findings marked **[Risk]** (F-01, F-02) follow from how `tenant-context.ts` and the route handlers are written; they were not reproduced against a running database. A failure-injection test is the way to confirm or dismiss them.
- No code was executed for this audit; the existing test suite was not run. Test counts come from reading the test files.
- The training request approval and comment routes added in this session mirror the TNA design and inherit F-01 and F-12-style issues; they were not audited here.
- The single-record export and create-course features were added in this session and are outside this audit's depth, apart from the roster API change that supports them.

---

## Appendix B — Remediation status

The findings in Section 3 were implemented after this audit. Status per finding (see the code for detail; tests are in `apps/api/tests/integration/tna-approval-and-hardening.test.ts`):

| Finding | Status | What changed |
|---|---|---|
| F-01 Silent rollback | **Fixed** | `db/run-in-savepoint.ts`: every TNA / training-request notification write runs in a savepoint, so a failed insert is rolled back alone and can no longer poison the transaction. The request transaction is now committed in `onSend` (before the reply leaves) instead of `onResponse`, which removes a read-your-writes race where a fast follow-up request could miss a write it had just been told succeeded. Five async handlers that call `reply.send()` and then keep working (course/video/assessment generation, bulk team import ×2) now `return reply`, which the earlier attempt lacked. |
| F-02 Emails after the transaction | **Fixed** | `tna-assignment-mailer.ts`: recipients and subdomain are resolved inside the request (`prepareTnaAssignmentEmails`); only the sending runs afterwards (`dispatchTnaAssignmentEmails`), with no database handle. |
| F-03 Directory search via link | **Fixed** | `@fastify/rate-limit` added; every `/public/tna-assignments/*` route is limited (120/min, search 30/min, keyed by link token). Public people search no longer returns email addresses. |
| F-04 No default approver on link submits | **Fixed** | One `finalizeSubmittedResponse` in `tna-shared.ts` used by both the session and the link route. The creator is not auto-assigned when they are also the participant. |
| F-05 UTC deadline | **Partly fixed** | Deadline checks use `TNA_DEADLINE_TIMEZONE` (default `UTC`) and the server now returns `pastDeadline`. A per-tenant timezone setting is still open. |
| F-06 Date/field validation | **Fixed** | Past deadline rejected on create, on draft edits and at Start; title ≤ 200 and description ≤ 5,000 characters; strict `YYYY-MM-DD`. |
| F-07 Start race | **Fixed** | `transitionExercise` is a compare-and-set (`WHERE status = …`) used by start, close, reopen, archive, begin-review and commit. Start claims the transition first. |
| F-08 N+1 / per-row updates | **Mostly fixed** | List uses two grouped queries; Start rotates tokens in bulk; the roster has server-side search, status filter and pagination (and a UI for them). The exercise list itself is still filtered client-side. |
| F-09 Email retry / link | **Partly fixed** | Bounded send concurrency, 3 attempts with backoff, `https` in production and `PUBLIC_URL_PROTOCOL` override. A persistent outbox with per-participant delivery status is **not** built. |
| F-10 Draft idempotency | **Fixed** | `INSERT … ON CONFLICT DO NOTHING`; `getDraftResponse` now filters on `status = 'draft'`. |
| F-11 Link never expires | **Fixed** | A link stops working once the exercise is committed, or 30 days after the deadline. A manual "revoke / resend" action is not built. |
| F-12 Approval edge cases | **Fixed** | Row lock on assign/unassign/approve/reopen; all review actions and comments blocked on a committed exercise; the response's author can't be its approver; reopen notifies the participant; deactivated approvers are flagged in the API and the UI. |
| F-13 Drill-in ignored exercise id | **Fixed** | The assignment must belong to the exercise in the URL. |
| F-14 Unvalidated drafts | **Fixed** | Draft saves enforce answer types/options (not "required") and a 200 KB size cap. |
| F-15 Duplication | **Partly fixed** | Shared submit/approval logic, shared mailer, duplicate permission helper removed. `tenant-tna-routes.ts` is still one large file. |
| F-16 AI data exposure | **Partly fixed** | Respondent emails are no longer sent to the model provider. An opt-in setting is not built. |
| F-17 Tests | **Fixed for the audited gaps** | New suite covering approvals, reopen, comments, default approver (session and link), compare-and-set transitions, deadline and draft validation, concurrency, public-route hardening, roster pagination and the savepoint. Six pre-existing TNA tests that had gone stale against the current form were repaired. No frontend or e2e tests were added. |

Not part of Section 3 and therefore **not** implemented: the missing functionality in Section 4 (reminders, auto-close, reject/revise, manager scoping, reporting, audit log, templates).


## Appendix C — Capabilities added after the audit

The "missing / partially implemented" items from Section 2 were built in a second pass:

| Capability | Status | Where |
|---|---|---|
| Target sub-departments | **Done** — `include_subdepartments` on the exercise; one department target covers its whole subtree (teams: no team entity exists, so this is the closest equivalent) | `resolve-tna-participants.ts`, exercise form toggle |
| Participant edit-after-return | **Done** — "Request revision" returns a submitted response to its author as an editable draft with a note, clears approvals, retires the old link and emails a fresh one; the resubmission re-notifies the approvers | `tenant-tna-approval-routes.ts`, `finalizeSubmittedResponse`, response viewer + participant forms |
| Participant sees approval outcome and feedback | **Done** — approval badge per response and the reviewer's note on a returned draft, in both the signed-in and the magic-link form | `tna-my-response-client.tsx`, `tna-response-form.tsx` |
| Manager-scoped visibility | **Done** — new `tna.view.own_department` permission (granted to the `manager` role template and backfilled): own department and sub-departments only, read-only plus comment; never drafts, approvals or the audit log | `tna-scope.ts`, migration 0196 |
| Department breakdown and reports | **Done** — per-exercise report tab: participation and approval by department, priority, business objectives, most repeated skill gaps; honors the viewer's scope | `tenant-tna-insights-routes.ts`, `tna-report-tab.tsx` |
| Bulk export | **Done** — "Export responses" on the exercise (CSV / Excel / PDF), all responses in one file, scope-aware | `buildTnaExerciseExport` |
| Reminders and escalation | **Done** — participants who haven't responded get a reminder 3 days out and on the deadline day (in-app + email); HR gets one escalation on the deadline day | `tna-scheduler.ts` |
| Auto-close | **Done** — an active exercise whose deadline day has passed is closed by the hourly sweep; HR is notified | `tna-scheduler.ts` |
| Audit log | **Done** — append-only `tna_audit_events` (app role can insert and read, never update or delete); lifecycle, deadline changes, roster, submissions, approvals, revisions; viewer tab for `tna.manage` | `tna-audit.ts`, `tna-activity-tab.tsx` |
| Duplicate exercise | **Done** — copies targeting into a fresh draft with a new deadline | `POST /tenant/tna-exercises/:id/duplicate` |

How the scheduler runs: an in-process hourly timer started from `index.ts` (first run one minute after boot), single-flight across API instances via a Postgres advisory lock, idempotent through the `tna_reminders` ledger. Set `TNA_SCHEDULER_ENABLED=false` on any instance that should not sweep. There is still no persistent email outbox.
