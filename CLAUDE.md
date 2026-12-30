# CLAUDE.md — Hotel Management System

Last updated: 2026-12-30 (rev 50, combobox addendum)

> **rev 19** — Removed the cleaning/maintenance lifecycle from the dashboard Room Board. Checkout now releases a room straight to Available (`checkoutNormal`/`checkoutWithOverride` set the physical room Available and optimistically mark `booking_rooms` Checked Out). `lib/roomStatus.deriveRoomStatusForDate` no longer special-cases Cleaning/Maintenance — the board shows only Available/Reserved/Occupied, derived from bookings; summary/legend trimmed to those three.
>
> **rev 22** — Completed the Cleaning/Maintenance removal end-to-end. `RoomStatus` union narrowed to `Available | Occupied | Reserved`. Removed Cleaning/Maintenance from `RoomsClient` filters/badges/dots, `RoomBoard` STATUS config and `statusCounts` initialiser, `canDeleteRoom` guard, and all three seed rooms. `bookingToRoomStatus["Checked Out"]` changed to `"Available"` (was `"Cleaning"` — the last live write path). DB RPC `2026-06-08-drop-cleaning-checkout-frees-room.sql` backfills and rewires all three checkout RPCs. The KNOWN FOLLOW-UP from rev 19 is now resolved.
>
> **rev 23** — Server-side admin enforcement for the checkout override. New trigger `trg_enforce_override_is_admin` (`fn_enforce_override_is_admin`, SECURITY DEFINER) on `bookings`: when `override_checkout` flips on, the write is rejected unless `auth.uid()` maps to an admin in `profiles`, and `override_by`/`override_at` are stamped server-side rather than trusted from the client. Service-role / no-token contexts (migrations, SQL editor) are exempt. Migration `2026-06-08-enforce-override-admin.sql`. KNOWN FOLLOW-UP: `bookings` RLS still lets any authenticated user update/delete any row — broad role-based RLS hardening remains a separate task.
>
> **rev 24** — Added the no-show booking lifecycle. New `no_show` `booking_status` value and `mark_booking_no_show(uuid)` RPC (flips a confirmed booking and its rooms to `no_show`, keeps the amount paid as a forfeited deposit, and waives the remaining balance via the `additional_discount` fields). Wired end-to-end on the frontend: the `BookingStatus` union, the three DB↔UI status maps, `derivePaymentStatus`, and `deriveRoomStatusForDate` (a no-show room reads Available); a `markBookingNoShow` service fn + HotelContext wrapper; and in `BookingsClient` an amber No Show badge, a No Show filter tab, and a "Mark no-show" action with a confirm modal. The duplicate status-badge maps in `FrontDeskClient` and `app/page.tsx` also got the No Show entry. Analytics RPCs `room_analytics_by_room` and `room_occupancy_trend` now exclude `no_show` so it never inflates occupancy or room revenue. Migrations `2026-06-09-no-show-feature.sql` and `2026-06-09-no-show-exclude-from-analytics.sql`.
>
> **rev 25** — First-tier RLS hardening on bookings. Direct DELETE on `bookings` and `booking_rooms` is now admin-only: added a SECURITY DEFINER `public.is_admin()` helper and replaced the wide-open "Authenticated can delete ..." policies with `USING (public.is_admin())`. SELECT/INSERT/UPDATE stay open to authenticated because the write RPCs (`create_booking_with_rooms`, `add_room_to_booking`, `cancel_booking`, `checkin_booking_atomic`) are SECURITY INVOKER and depend on them; cancellation is a status UPDATE, and no function deletes these rows, so the lock breaks nothing. Migration `2026-06-09-bookings-delete-admin-only.sql`. KNOWN FOLLOW-UP: full role-based hardening (column-level limits on what staff may change; converting the invoker RPCs to SECURITY DEFINER with internal role checks so INSERT/UPDATE can also be tightened) is still open.
> **GiST EXCLUDE constraint**: ~~deferred to pre-launch test-data cleanup~~ ✅ APPLIED 2026-09-05 (`excl_booking_rooms_active_overlap`, status-scoped to confirmed/checked_in — the terminal test-data overlaps were never in scope, so the blocker assumption was stale). Structurally closes the concurrent-insert window in the create/add RPCs and replaces `uq_booking_room` (whose one-row-per-room-EVER assumption blocked released rooms from rejoining their booking — BK-1644).
>
> **rev 27** — Completed the staff-login lifecycle (deprovision + password reset). Two new admin-only server routes share one gate, `lib/requireAdmin.ts` (Bearer token → `auth.getUser` → `profiles.role === 'admin'`; same logic as `provision/route.ts`, which keeps its own inline copy on purpose). `/api/employees/delete` tears the login down in order — `auth.admin.deleteUser` FIRST (relies on `profiles.id → auth.users ON DELETE CASCADE` to drop the profile and `employees.auth_user_id → auth.users ON DELETE SET NULL` so the employees row survives), then deletes the profiles row explicitly, then the employees row; it has a self-delete guard and reports partial failures. **This fixes the bug where deleting an employee left a working login** (the old client-only `employeesService.deleteEmployee` removed just the employees row — now unused). `/api/employees/set-password` calls `auth.admin.updateUserById`; the previously dead edit-mode password field is wired to it (blank = keep current; relabelled "New Password"). `provision/route.ts` hardened: the `profiles` upsert is now FATAL — on failure it rolls back the employee row + auth user so a login is never left with `role = null`. All three routes need `SUPABASE_SERVICE_ROLE_KEY`; no DB migration (existing FKs suffice). KNOWN FOLLOW-UP: employee row-level RLS still allows broad authenticated writes — the delete now goes through the service-role route, but tightening direct table RLS is a separate task.
>
> **rev 28** — Login email sync + smart delete. `set-password` route was replaced by `/api/employees/update-login` (same admin gate), which updates the auth login's **email and/or password** in one `auth.admin.updateUserById` call: the password is set when typed, and the email is synced only when it differs from the auth user's current email (read via `getUserById`; a blank email is never set; `email_confirm: true` keeps it active). The edit-save flow fires this on **every** save of an employee that has a login, always sending the form email — so accounts whose auth email had drifted from the displayed email self-heal on the next save (fixes the divergence where the UI showed one address but login used another). `/api/employees/delete` is now a **smart delete**: when the auth user can't be hard-deleted (FK-referenced by bookings/transactions — "Database error deleting user") it falls back to banning the login (`updateUserById({ ban_duration: '876000h' })`) + setting `employees.is_active = false`; likewise if the employees-row delete is blocked by an FK (e.g. `inventory_movements.issued_to_employee_id` RESTRICT) it deactivates instead. Returns `outcome: 'deleted' | 'deactivated'`; the UI hard-removes the row on `deleted` and restores it greyed-as-inactive on `deactivated`. Hard delete is still used when nothing references the employee. No DB migration. KNOWN FOLLOW-UP: true hard-delete of referenced staff would require revisiting the `auth.users`-referencing FK `ON DELETE` rules.
>
> **rev 29** — Two features: Activity Log + self-service Profile.
> **Activity Log** (`/activity`, admins + managers only): a new `activity_log` table (append-only — `fn_activity_log_immutable` blocks UPDATE/DELETE; visibility via `can_view_activity_log()` = admin OR employee designation in Manager/General Manager) is populated by ONE SECURITY DEFINER trigger `fn_capture_activity()` (migration `2026-06-20-activity-log-capture-triggers.sql`) attached AFTER INS/UPD/DEL to bookings, booking_rooms, payments, refunds, account_transactions, employees, inventory_movements, day_closes. The whole body is wrapped in `BEGIN…EXCEPTION WHEN OTHERS THEN RETURN NULL` so logging can never abort the audited write; only meaningful changes are logged (status transitions, not updated_at/paid_amount churn). **Dedup rule: payment/refund-linked `account_transactions` rows (`booking_payment_id` set) are NOT logged as `cash.*`** — they're already captured at the payments/refunds level, so money isn't double-counted; only manual daybook entries log as `cash.*`. Employee changes by a null actor (service-role admin routes) are skipped (those routes log themselves). UI: `app/activity/ActivityLogClient.tsx` — server-side pagination (25/page with exact count), `entity_type` pill filters, debounced search, custom Dhaka-anchored date range. `AuthContext` exposes `canViewActivityLog` (Effect 3); Sidebar shows the link gated on it.
> **Self-service Profile** (`/profile`, any signed-in user): migration `2026-06-20-profile-self-service.sql` adds `profiles.avatar_url` and a **public `avatars` bucket** with own-folder RLS (`(storage.foldername(name))[1] = auth.uid()::text`). `ProfileClient` lets a user edit their name (writes both `profiles.full_name` and the linked `employees.full_name`), phone (`employees.phone`), avatar (uploads to `avatars/{uid}/{ts}.ext`, stores the path in `profiles.avatar_url`, public URL on read), and password (`supabase.auth.updateUser`). Role/designation/login-email are read-only. NOTE: this is a SECOND photo location — `profiles.avatar_url`→public `avatars` (self-service) is independent of `employees.photo_url`→private `employee-photos` (admin Employees page / `signEmployeePhotos`); the two do not mirror each other. The name edit depends on the live-only `trg_prevent_role_escalation` permitting a `full_name`-only self-update (saveProfile sends only `full_name`, never `role`). Avatars (`ce7147d`): `profiles.avatar_url` now surfaced in the sidebar user widget (self) and the Employees list. `AuthContext.UserProfile` gained `avatarUrl`, resolved in `fetchProfile` (passthrough if already http, else `avatars`-bucket `getPublicUrl`). Employees list render priority: self-service `profiles.avatar_url` → admin `employees.photo_url` (signed) → colored initials; `getAllEmployees` joins `profiles.avatar_url` by `auth_user_id`. Known timing: sidebar avatar resolves at SIGNED_IN, so a `/profile` photo change shows on the page immediately but in the sidebar only on next refresh/login (acceptable).
>
> **rev 30** — Staff-booking RLS launch-blocker fixed, plus consolidation of the auth/activity/profile work. **Staff-booking fix:** `fn_sync_account_transactions()` is now SECURITY DEFINER (`SET search_path = public, pg_temp`) so the automatic payment→`account_transactions` mirror bypasses the admin-only INSERT RLS — staff can now create bookings that include an initial payment. MANUAL daybook entries (direct client INSERT into `account_transactions`) stay admin-only via the unchanged policy. Migration `2026-06-20-account-transactions-sync-definer.sql` (commit `670bb01`). **Already documented above and confirmed shipped:** the Activity Log (rev 29; capture-trigger repo/live dedup correction `76dfff9`), self-service Profile (rev 29), and the employee auth lifecycle — login email-sync on edit via `update-login` and smart-delete (FK-referenced employees are deactivated + login banned rather than hard-deleted; commits `397d0f0`, `5844ba6`, `d3017e2`). NOTE: saving one's own profile while linked to an employee row fires `employee.updated` in the activity log. See the **Pending / TODO** section below for open verification + post-launch items.
>
> **rev 31** — Accounts: expense classification, director remuneration, and in-place edit. **Classification:** `expense_categories.kind` (`text` default `'operating'`; values `'operating' | 'remuneration'` — the original `'owner_draw'` was renamed). `remuneration` = MD/Chairman/Director payment: records as cash-out but is **EXCLUDED from operating-expense/profit totals** (an appropriation of profit), validated at the app layer. The Manage Categories modal has a kind selector + amber badge. Migrations `2026-06-21-expense-category-kind.sql`, `2026-06-21-rename-kind-owner-draw-to-remuneration.sql`. **Remuneration recording lives IN the Expense page** (no separate route/sidebar): an "Add Remuneration" button beside "Add Expense" records via `createExpense` (`payeeMode='employee'`, `employeeId` = director, category resolved by `resolveRemunerationCategoryId()` with `kind='remuneration'`, cash-out from Cash). Recipients = employees whose `designation` ∈ (Chairman, Managing Director, Director). The page has an "Expenses | Remuneration" toggle; the operating-expense list + per-date totals exclude remuneration via a `categoryId→kind` map (unknown/missing kind treated as operating). Commits `531b084`, `2fc0b51`. **In-place EDIT (no delete):** `editExpense(id, input)` in `expensesService` UPDATEs `txn_date/amount/category_id/employee_id|payee/note` + `edited_at`/`edited_by`; voucher preserved; expense_out integrity preserved; guards `type='expense_out'` + `booking_payment_id IS NULL` + `deleted_at IS NULL`. An "Edit" button in the row actions (both views) is **disabled on closed-day rows** (`getDayCloseStatus().lastClosedDate`; closed if `txn_date <= it`) and reuses the Add modals in edit mode, routed by category kind. The inventory seam is create-only (edit skips it). Commit `c92f694`. **INTEGRITY MODEL (correcting the record):** `account_transactions` is **day-close-scoped immutable** via `fn_check_account_transactions_immutability` — open days are freely editable/deletable; only rows on/before the latest `day_closes.close_date` are locked. It is **NOT blanket-immutable.** Void = `deleteTransaction(id)` (sets `deleted_at`/`deleted_by`; the Cashbook trash icon). `updateTransaction` is the in-place editor for `transfer`/`injection`; `editExpense` extends that same pattern to `expense_out`.
>
> **rev 32** — **Profit & Loss statement shipped** (`/accounts/profit-loss`, admin-gated server wrapper + `ProfitLossClient`; commit `c088623`). Period presets (This month / Last month / This year / All time / Custom) using the **same date semantics as the Revenue Report**. **Revenue is computed 1:1 with the Revenue Report:** `getTransactions(filters)` → `type==='revenue_in'` → sum. **Refunds netted:** `expense_out` rows with `bookingPaymentId !== null`, shown as a "Less: Refunds" line. Operating vs remuneration split via the `categoryId→kind` map; operating expenses shown with a by-category breakdown. Statement order: Revenue → less Refunds → **Net Revenue** → less Operating Expenses → **Net Profit** → less Director Remuneration (appropriation of profit) → **Retained Profit**. Sidebar: "Profit & Loss" child under the (admin-only) Accounts group, after Revenue Report. STATUS: built + deployed, compiles clean. **LIVE PARITY CHECK STILL PENDING** — confirm P&L "This month" Revenue equals Revenue Report "This month" Revenue in the running app. Restyled "Midnight" (commit `35c85bb`): dark metric cards + revenue-allocation bar + Space Grotesk numerals. Fonts: `Space_Grotesk` + `Plus_Jakarta_Sans` via `next/font`, scoped to `/accounts/profit-loss` through CSS variables set in `page.tsx` (not global). Pure presentation — compute path unchanged.
>
> **Notification bell** (`2237727`): `components/NotificationBell.tsx` (new), mounted in `TopBar` replacing the old static placeholder. Derives notifications live, NO new table. Fetches `getAllBookings` directly (not `useHotel`, so TopBar stays context-independent); role + user from `useAuth`. Categories (all roles): overdue checkout (`checkOutISO < today && status 'Checked In'`), departures today (`checkOutISO===today && Checked In`), arrivals today (`checkInISO===today && status 'Confirmed'`), payment due (Checked In, payment≠Paid, `amountPaid<totalAmount`, `checkOutISO≤today`), latest 5 bookings (`created_at` desc). Admin-only: low stock (`getInventoryItems` activeOnly + `getStockForAllItems`, qty ≤ `lowStockThreshold`) and day-not-closed (`getDayCloseStatus`, `lastClosedDate < today`, shows `missedDays` backlog). Dates: plain local `todayISO()` + `'YYYY-MM-DD'` string compare (matches cashbook/day-close convention). Red dot/count badge driven by a per-user localStorage marker `notif_seen_<userId>`: stamped = now on open (clears), re-lights on a newer booking `createdAt` or the next day's `startOfToday` for today-items. Links: bookings → `/bookings/<id>/reservation`, low stock → `/inventory`, day-close → `/accounts/cashbook`.
>
> **rev 33 (2026-07-31)** — Booking-identity + guest + category-identity overhaul; all SQL applied LIVE first, then recorded as migrations.
> **Overlap-guard regression + restoration:** the double-booking guard shipped in `2026-06-07-booking-overlap-guard.sql` was **silently overwritten** by a later `CREATE OR REPLACE` based on a pre-guard body (the snapshot embedded in `2026-06-07-room-category-enum-to-text.sql` — that file now carries a prominent SUPERSEDED warning; never replay or copy its function bodies). The DB consequently had **no double-booking protection**; **66 overlapping `booking_rooms` pairs exist in live data** (cleanup pending). Restored in `2026-07-31-restore-overlap-guard.sql` (full current bodies of `create_booking_with_rooms` + `add_room_to_booking`); the guard runs **before** the booking_ref nextval loop so rejected bookings do not consume reference numbers. LESSON: before any `CREATE OR REPLACE` of a live function, pull the CURRENT body via `pg_get_functiondef` — never rebuild from an old migration.
> **DB-assigned booking_ref:** `public.booking_ref_seq` (seeded live to 1150; `2026-07-31-booking-ref-sequence.sql`); `create_booking_with_rooms` now assigns the ref server-side via `nextval` — the client's `nextBookingId` is no longer authoritative.
> **Guests: insert-always, NO dedup:** `guests_email_key` DROPPED live (`2026-07-31-drop-guests-email-unique.sql`). Business rule: phones/emails are NOT unique guest identifiers (staff refer guests using their own contact details); booking identity is `booking_ref`. `findOrCreateGuest` → `createGuestForBooking` (commit `b9eef61`): every booking inserts a fresh guest row; no phone/name matching, no placeholder-email upgrade, no 23505 handling (the user-facing "email already registered" branch in `updateBooking` is gone). `guests.email`/`phone` stay NOT NULL — the `{phone_digits}.noemail@hotel.local` placeholder remains. Guest lists grow by design; nothing merges.
> **Category identity = `system_key`, never name:** `expense_categories.system_key` (text, unique where not null; `2026-07-31-expense-category-system-key.sql`) set to `'salary'` and `'remuneration'` live. Display names are user-renameable, so **no code may resolve a category by name**. `getExpenseCategoryBySystemKey()` (matches regardless of `is_active`); PayrollClient resolves Salary by key and its **auto-create fallback is removed** (name is UNIQUE — a miss now throws "Salary category is missing" instead of inserting); `resolveRemunerationCategoryId` = key → kind fallback → create (name preference removed). Commit `b4aea0c`.
> **expense_items:** new `public.expense_items` table + `account_transactions.expense_item_id` applied live (`2026-07-31-expense-items.sql`). Schema recorded only — **client-side expense_items work NOT started.**

> **rev 34 (2026-08-19)** — August hardening + three features + the AI assistant. All SQL applied LIVE first, then recorded (see Migration History).
> **Checkout balance guard:** `assert_checkout_allowed(p_booking_id, p_override, p_booking_room_id)` — SECURITY DEFINER, due = total + extra − additional_discount − paid (early deduction is INSIDE total; never subtract again), fail-closed on NULL `auth.uid()`, admin-only override with mandatory recorded reason. In `checkout_booking` it runs AFTER the 3.6 discount write (deliberate — see Known Behaviour); in `checkout_booking_room` it passes the room id so INTERMEDIATE rooms of a multi-room staged stay pass (guest settles at final departure, BK-1373) while the LAST active room is fully guarded. The old two-arg overload is dropped.
> **Nights integrity (BK-1400):** client `calcNights` noon-anchored + toISODate-normalised (a display-format operand had eaten one night in Dhaka); `create_booking_with_rooms` now DERIVES nights from the dates (client 'nights' key ignored; total checked against rate × derived nights; span guard). ৳6,200 of real post-launch underbilling found (4 bookings, each short exactly one night); 11 pre-launch test rows left alone. ALL nights gaps now closed: the edit flow as of rev 35 (`apply_booking_room_changes`), and `add_room_to_booking` as of 2026-09-05 (server-derived + span guard; p_nights ignored) — no RPC trusts a client nights value anywhere.
> **P&L 'adjustment' fix (URGENT, GM-facing):** `expense_categories.kind` has exactly THREE live values — see the Expense Kinds rule below. The P&L's old two-way else-bucket had counted the ৳510,849 Software Test Data corrections as operating (showing an Aug loss of ৳150k where there was a ৳360k profit). ProfitLossClient + Cashbook tiles now whitelist; `ExpenseCategoryKind` type widened; the Manage Categories kind dropdown is HIDDEN for adjustment categories (one stray click would have reclassified them).
> **AI assistant** (`/assistant`, all roles; sidebar under Front Desk) — see the AI Assistant rule section below for the architecture. Model+prompt in `app/api/assistant/route.ts`; staff-safe tools `tools.ts`; admin financial tools `financialTools.ts`; dynamic SQL `queryTool.ts`. NDJSON streaming with start/ping heartbeats (Vercel 504 class); keep-warm GET + Vercel cron + `.github/workflows/keep-warm.yml` (needs repo var ASSISTANT_PING_URL).
> **Monthly Owner Report** (`/accounts/monthly-report/[month]` + `/accounts/monthly-reports` picker, admin): printable per-month occupancy (active-room denominator), collections/refunds, three-kind expense split, dues movement (current-values basis, footnoted), MoM deltas; standalone print route in AppShell regex.
> **Rate calendar** (`rate_periods` + `/rooms/rate-calendar` admin UI + booking-form prefill): a period changes ONLY the prefilled rate at room-selection time — manual entry > period covering check-in > category default; min-rate floor and server RPCs untouched; existing bookings never recalculate. FK on room_categories(slug) physically locks slugs wherever periods reference them. 23P01 = overlap (create/update/reactivate).
> **Booking confirmation SMS** (dormant until SMS_API_KEY exists): `lib/sms.ts` provider adapter (Alpha SMS / sms.bd, endpoint verified 2026-08-19: POST api.sms.net.bd/sendsms, error===0 = sent); fire-and-forget from `HotelContext.createBooking` (can never fail/delay a booking); "Resend SMS" row action. TEMPLATE (retuned 2026-08-19 after Alpha confirmed billing: 180 chars/unit at Tk0.64): English GSM-safe only ("Tk" never ৳ — one Unicode char flips the whole message to UCS-2); `gsmSafeName` transliterates/strips to ASCII, caps at 12 chars, falls back to "Guest"; Due field uses the canonical true-due formula and is omitted when ≤ 0; hard `SMS_MAX_CHARS=180` — an over-length message is never sent (logged as skipped). `sms_log.segments` stores UNITS by the 180-char rule so the log matches billing. ONE confirmation SMS per booking: route checks sms_log for an existing 'sent' row (skip reason `already_sent`), backstopped by partial unique index `sms_log_one_sent_per_booking` — unbypassable at the DB level; failed/skipped attempts can repeat freely. OPEN REGULATORY QUESTION (deliberately traded for billing): BTRC prefers ≥70% Bangla content — the English template doesn't meet it; revisit if BTRC enforcement ever materialises (Bangla numerals route existed at ~73% / 3 units).

> **rev 35 (2026-08-20)** — Edit-flow boundary + checkout departure dates. Investigation first: 13 post-launch overlap pairs, TWO mechanisms — (1) late-pressed checkouts stamping press-day as actual_checkout_date (10 pairs); (2) edit-flow back-dating over completed stays (3 pairs; the old client-only check filtered confirmed/checked_in and ignored actual_checkout_date). Blast radius: 53 late-stamped rows / 39 bookings, ZERO nights/refund damage — deliberately NOT corrected.
> **`apply_booking_room_changes(p_booking_id, p_changes jsonb)`** is now THE edit-flow boundary (SECURITY INVOKER; `updateBooking` Step 4 routes through it; the client overlap check is UX pre-validation only). Guard = create-RPC semantics (half-open `[)` ranges, `COALESCE(actual_checkout_date, check_out_date)`) PLUS completed statuses checked_out/checked_out_early; cancelled/no_show never block. Nights derived server-side: active rows = span; completed rows RECOMPUTED fact-first — `nights = GREATEST(1, LEAST(actual, new_out) − new_in)`, `early = span − nights` — so "nights = nights actually stayed" holds even when check-in is the corrected date (reduces exactly to the checkout RPCs' expression when check-in is unchanged). `update_booking_total` + trg_sync_payment_status + booking-status re-sync run inside the RPC, atomically; the phantom-booking guard is now `chk_paid_not_exceed_total` aborting the whole edit. An edit never auto-refunds.
> **Departure-date picker + Dhaka clamp:** both checkout modals (BookingsClient booking-level AND per-room, FrontDeskClient) let staff pick the actual departure date — defaults to LOCAL today, bounded [latest room check-in, today]; the picked date drives the deduction preview and `p_actual_checkout_date`. Server backstop in BOTH checkout RPCs: actual clamped to `GREATEST(check_in, LEAST(actual, (now() AT TIME ZONE 'Asia/Dhaka')::date))`. **NEVER raw `current_date` here** — it follows the session timezone (UTC on Supabase), so between 00:00 and 06:00 Dhaka it reads "yesterday" and would rewind a legitimate 2am checkout, firing a phantom early deduction + auto-refund. Same class of bug existed client-side: `new Date().toISOString()` is UTC — use `localTodayISO()` from `lib/checkoutUtils` for any calendar-date stamp.
> **Room Analytics launch-date floor:** date presets floor at `LAUNCH_DATE = "2026-07-30"` ("from live operation" note shown); CUSTOM ranges are exempt (deliberate — pre-launch inspection stays possible). Pre-launch test data has stacked overlaps (up to 6 simultaneous bookings per room-night) that inflate occupancy — displayed occupancy is capped at 100% with a ⚠ marker instead of showing >100%.

> **rev 36 (2026-08-20)** — RLS hardening + DB-side negative-balance guard. Both applied live first, verified, then recorded.
> **CORRECTION to the standing RLS picture:** the long-carried claim that staff tokens could read `account_transactions` directly was **never true** — the ledger has had admin-only policies on ALL FOUR verbs, `account_balances` is a `security_invoker` VIEW inheriting them (staff get zero rows), `accounts` is SELECT-admin-only with writes denied, and `loans` is admin-only throughout. The rev 23/25/27 "broad role-based RLS hardening remains" follow-ups are superseded by this audit: the real staff-token gaps were **payments UPDATE**, **refunds UPDATE**, **day_closes INSERT**, **expense_categories writes** (kind reclassification — the P&L-poisoning class), and **guests DELETE** — all now admin-only (`2026-08-20-rls-hardening.sql`), plus anon grants revoked wholesale and TRUNCATE/TRIGGER/REFERENCES revoked from authenticated (TRUNCATE ignores RLS). Payments/refunds INSERT stay open: recordPayment inserts payments at the desk, and `cancel_booking_room` is SECURITY INVOKER — it inserts refunds in the caller's context. The assistant is structurally unaffected (v_* views run with owner rights; grants remain the boundary) — smoke-verified post-apply. `expense_items` + `revenue_categories` got the same write-lock the same day (`2026-08-20-rls-hardening-category-tables.sql`, incl. duplicate-SELECT-policy cleanup). The deny_refund regression was RESOLVED the tighten way (Arif, 2026-08-20): both Deny and Mark Disbursed buttons are admin-gated in the Timeline modal (refund decisions = admin actions, matching the admin-only refunds UPDATE policy), and `deny_refund` now raises on a zero-row UPDATE instead of silently succeeding (`2026-08-20-deny-refund-zero-row-guard.sql`) — see the "RLS-blocked writes report SUCCESS" rule. `disburse_refund` keeps its live-only SECURITY DEFINER flag DELIBERATELY (no migration ever set it; circumstantially the fix for the May issue #19 silent failures) — staff can no longer reach it from the UI, and stripping DEFINER without need risks re-breaking admin flows.
> **Negative-balance guard:** `trg_assert_no_negative_balance` BEFORE INSERT on `account_transactions` (`fn_assert_no_negative_balance`, SECURITY DEFINER — must see all rows regardless of invoker RLS). Balances are DERIVED (no stored column) — the guard uses the exact `account_balances` view expression so they can never disagree; `FOR UPDATE` on the accounts row serializes concurrent outflows. Fires only on outflows (`from_account_id` set), so the day-close carry-forward path (collections = inflows) is a no-op by construction. Signed-off consequence: a checkout auto-refund now FAILS if Cash in Hand can't cover it, instead of driving cash negative. Known non-coverage: soft-deleting an old inflow can push a balance negative post-hoc (window limited by the immutability trigger). Probe-verified: ৳123,456 out of Bank (balance ৳0) → "Insufficient balance in Bank: balance ৳0.00, attempted ৳123456.00, shortfall ৳123456.00". Corrections: see the DISABLE TRIGGER runbook below.

> **rev 37 (2026-08-20)** — BK-1425 walkout incident: investigation + four-door closure. Guest walked out with the full ৳2000 due at 10:38 Dhaka via the per-room "early departure" action — `cancel_booking_room`'s `checked_out_early` branch was a checkout in disguise with NO `assert_checkout_allowed` (the guard went into both checkout RPCs in mid-August; this third door was never fitted). Same branch also STOMPED `check_out_date` with the actual date after computing the deduction against it — producing rows that look self-contradictory (early > 0 while actual == check_out_date; BK-1425's "inconsistency" was this artifact, billing itself correct). Isolation verified: 273 completed bookings since launch → BK-1425 is the ONLY positive-due no-override walkout (৳2000 → collection; write-off later as recorded admin discount if chasing fails); nine other stomp-signature rows are semantic-only and LEFT ALONE. Checkout-route inventory found FOUR doors; all now closed:
> **1.** `cancel_booking_room` early-departure branch: guard added (per-room scope, staged-stay semantics), stomp removed (phase11-57 treatment — schedule preserved, only `actual_checkout_date` records departure), Dhaka clamp added (`2026-08-20-cancel-room-checkout-guard.sql`, probe-verified on BK-1438).
> **2.** `trg_guard_checkout_status` on bookings: active→checked_out(_early) transition requires true due ≤ 0 OR `override_checkout` already true. INVARIANT, not provenance — catches bare UPDATEs and any future unguarded RPC. NO `is_admin()` bypass (an admin bare-update walkout with no recorded reason would be weaker than the override mechanism). On BOOKINGS only, deliberately NOT booking_rooms (room rows flip before the 3.6 discount write — a room-level trigger would re-introduce the pre-3.6 ordering problem; staged stays never flip the booking, so per-room semantics are preserved for free).
> **3.** `checkoutWithOverride` reordered: override audit fields persisted BEFORE the RPC (Step 0.5) so the trigger sees `override_checkout=true` at flip time; `trg_enforce_override_is_admin` validates the flip. A stale stamp on a failed RPC is visible and true — accepted.
> **4.** `updateBookingStatus` bare-UPDATE fallback DELETED — now throws for anything other than the Confirmed ↔ Checked In RPC pair (silent success there would be the RLS-silent-write failure shape).

> **rev 39 (2026-09-05)** — BK-1644: released rooms can rejoin their booking. Root cause was `uq_booking_room` (UNIQUE booking_id+room_id from the 2026-05-08 foundation — "one row per room per booking, EVER", predating the statuses that make rows terminal mid-booking), discovered when the hardened add_room_to_booking probe failed on it. Replaced by ONE designed constraint, `excl_booking_rooms_active_overlap` (GiST, status-scoped): keeps duplicate protection in its correct overlap form, permits rejoin + split stays, and structurally closes the create/add concurrent-insert window. Dependency sweep confirmed nothing relied on one-row-per-room. `add_room_to_booking` hardened in the same pass (span guard, server-derived nights — the LAST client-trusted nights value — and the guard error now names the conflicting booking + actual covered range). Client: Add Room dialog defaults to today → latest blocking-row checkout (the old original-span default made the guard correctly block the released room's own consumed nights); guard errors surface verbatim. Migration `2026-09-05-add-room-rejoin.sql`.

> **rev 38 (2026-08-26)** — Guard-ordering fix (BK-1575): `assert_checkout_allowed` now runs AFTER `update_booking_total` in EVERY checkout door (`checkout_booking`, `checkout_booking_room`, `cancel_booking_room` — `2026-08-26-checkout-guard-after-recompute.sql`). The old ordering read the pre-deduction cached total, so DISCOUNTS cleared the guard (written before it) while EARLY DEDUCTIONS did not (applied after) — a 2-nights-early guest whose deduction settled the balance was falsely blocked with a phantom due. Guard body untouched (one semantics everywhere); staged-stay early-return unaffected (counts OTHER rooms only); door-4 trigger was already post-recompute. Probes: settle-by-deduction completes clean (BK-1589); zero-paid still raises, now quoting the POST-deduction due (BK-1611: 2500 where pre-fix said 5000). **RULE: any future checkout-shaped door calls update_booking_total BEFORE assert_checkout_allowed** — deductions and discounts must clear the guard symmetrically.

> **rev 40 (2026-09-24)** — BK-1713 + BK-1820: the **persist-before-RPC doctrine** is now general. **RULE: every figure the checkout RPC's maths must judge — override audit (Step 0.5, rev 37), in-modal payments (BK-1713: `recordPayment` returns `Promise<boolean>`, awaited pre-RPC, pay fields cleared on persist so a retry can't re-charge), and in-modal extra charges (BK-1820: `checkoutNormal` Step 0.6; folded into `checkoutWithOverride`'s Step 0.5) — is written to the DB BEFORE the RPC call.** A post-RPC write means step 3.5's overpayment auto-refund, the balance guard, and `chk_paid_not_exceed_total` all judge stale figures: BK-1820's shape (extension night + same-evening early departure + in-modal discount + payment) auto-refunded ৳800 the hotel meant to keep. Three companion changes: (1) `deny_refund` now RAISES for `pre_adjusted` refunds (`2026-09-24-deny-refund-pre-adjusted-guard.sql`) — their negative payment is written at refund CREATION (constraint-forced), so a deny left a phantom cash outflow; the only legal exits are disburse, or keep the money via a matching extra charge (literal deny-reversal alone would violate `chk_paid_not_exceed_total`). (2) Both checkout modals grew a **"Charge the unused night(s)" toggle** (shown when the picked departure produces a deduction, reason MANDATORY): the waived deduction travels as an extra charge (`Unused night(s) charged — {reason}`), so an agreed extension night isn't silently refunded as "early departure" — no schema change; the pre-RPC extra-charge write is what makes it visible to the refund maths. (3) FrontDesk's discount validator unified to the Bookings rule (cap = billable total, NOT remaining-after-payment — the old cap silently rejected the discount once an in-modal payment covered the bill, which is how BK-1820's ৳400 dropped on retry). Regression probe (ROLLBACK-wrapped BK-1820 replay, in the migration file) PASSED: zero refund rows, effective total = discounted figure = paid. BK-1820 data corrected 2026-09-24 (variant B: extra +1,200, reversal payment +800, discount 400 — drawer and books agree).

> **rev 41 (2026-09-25)** — BK-1915: status-at-birth guard. The New Booking form accepted status = Checked In with a future check-in (the Check In button's date restriction was bypassed by setting the status at creation) — room 405 went occupied for a guest not present, checked_in_at stamped at create. **RULE: a booking (or booking_rooms row) may not be BORN checked_in with check_in_date > Dhaka-today** — back-dated check-ins stay allowed (late entry). Both layers: client `validate()` rejects per room row ("Check-in date is in the future — save as Confirmed, or correct the date for a walk-in"); server `create_booking_with_rooms` + `add_room_to_booking` raise fail-loud (`2026-09-25-status-at-birth-guard.sql`, probe-verified with a confirmed control). BookingsClient is the ONLY create surface — FrontDesk has no create path (verified: no createBooking/link/router.push), and the RoomBoard `?room=` deep link lands in the same form. add_room_to_booking's gap was not UI-reachable (client always passes 'confirmed') — guarded anyway. BK-1915 data corrected same day: booking + rooms reverted to confirmed, checked_in_at cleared, room 405 → reserved.

> **rev 42 (2026-09-27)** — BK-1928: total-recompute race. Reported as "add_room_to_booking doesn't recompute" — WRONG premise: the RPC has called `update_booking_total` since 2026-09-05. Real cause: the Add Room dialog fired one UN-AWAITED `addRoomToBooking` per selected room, so two RPC transactions ran in parallel (rooms created 114 ms apart); each recompute's SUM ran under READ COMMITTED and missed the other's uncommitted row — last commit stored the short total (5,500 vs a real 7,500; invoice printed line items above a contradicting TOTAL DUE; Add Payment capped at the phantom due). Self-healed when checking out two rooms re-ran the recompute serially; sweep of ALL 855 non-cancelled bookings found ZERO other drift — no corrections needed anywhere. Fixes, both layers: `update_booking_total` now takes `FOR UPDATE` on the bookings row BEFORE the SUM (`2026-09-27-update-booking-total-row-lock.sql`) — a blocked concurrent caller's SUM then sees the committed row, protecting every caller path; client `addRoomToBooking` returns its promise and the dialog awaits each add sequentially. **RULES:** (1) any function that recomputes a booking-level aggregate from child rows locks the parent row before reading the children; (2) never fire multiple mutating service calls for one booking without awaiting in sequence; (3) a regression probe must assert the AGGREGATE OUTCOME (total rose by nights×rate), not just the row fields — the rejoin probe checked nights/dates and this slipped exactly through that gap.

> **rev 43 (2026-10-05)** — Day-close safety pair, after a director accidentally closed 2026-10-05 at ~1:43 PM with zero transactions (second accidental-close class; the Close button had NO confirmation — handleClose wired straight to onClick; until reopened, every entry that day carried forward to Oct 6). (1) **Close confirmation**: dialog with date, opening, net activity, closing, end-of-trading warning, and a CHECKBOX acknowledgement gating the button (OK-only dialogs don't stop habit errors); red callout when closing a day with zero transactions. Serves both today and catch-up closes. (2) **Reopen Day** (`reopen_latest_day_close`, `2026-10-05-reopen-day-close.sql`): admin-only, LATEST close only (hard-refused otherwise — older reopens would unlock a span later snapshots chain off), deletes the snapshot row (day_closes is snapshot-only; the immutability lock derives from MAX(close_date), so nothing else is touched), RESTORES rows that close carried forward (txn_date back, marker cleared, note suffix stripped — else the books stay split one day over), mandatory reason to activity_log ('day_reopened'). SECURITY DEFINER deliberately (activity_log has no INSERT policy; explicit is_admin() with the auth.uid()-NULL service exemption); admin-only DELETE policy added as defense-in-depth. day_closes rows: closing an already-closed day is refused by closeDay's already_closed check; the carry-forward INSERT path remains the trigger's job. Incident data: fixed same day via guarded one-off (latest-only DELETE, 0 carried rows).

> **rev 44 (2026-10-10)** — BK-2077: room-label derivation. A 4-room booking with 3 cancelled rows showed the cancelled first row's room on the FrontDesk card (dues/dates were right — `deriveBookingSpan` filters Cancelled; the `roomNumber` shim did not). **RULE: any surface that summarizes a booking's rooms derives through `activeRooms()` / `primaryRoomLabel()` (`lib/bookingRooms.ts`) — never rows[0]** (calcTrueDue / findRoomConflict precedent). Representing rows = active (Confirmed/Checked In), else non-cancelled historical, else none → label "Cancelled", never a phantom room. Wired: mapBooking's roomNumber/roomCategory/early shims (fixes every `booking.roomNumber` reader centrally), `roomCellDisplay` (Bookings list + Dues), the `?room=` scroll data-attr, FD cards, and all four checkout/pay modal headers (multi-active shows "N rooms"). Verified clean already: SMS route (`.neq status cancelled`), RoomBoard (per-row status checks), invoice/reservation prints (render all rows with cancelled struck through — deliberate), assistant day-sheet (per-row, status-filtered), NotificationBell/docs modal (no room labels). Probe-level check on live data: BK-2077 rows[0] gave "Room 303" → helper gives "Room 111"; fully-cancelled BK-1057 gave "Room 201" → helper gives "Cancelled". No data corrections — row statuses were always right.

> **rev 45 (2026-10-16)** — BK-2118: check-in per-row date guard. A 6-room staged booking (check-ins Oct 13/16/17) was checked in at booking level on Oct 13 — `checkin_booking_atomic` cascaded every confirmed row with NO date validation (six identical checked_in_at stamps, one activity entry), and the client gate checked only the booking-level EARLIEST date. Sweep found the same class on BK-2179/BK-2178 (cascades grabbing next-day rows); all corrected same day. **RULE: a row flips to checked_in only when ITS OWN check_in_date ≤ Dhaka-today** — back-dating allowed, future rows stay confirmed until their day (`2026-10-16-checkin-per-room-date-guard.sql`). The atomic RPC now flips only eligible rows, RAISES fail-loud when zero are eligible, returns `{checked_in_count, skipped}` (clients surface "N checked in, M remain scheduled"), derives booking status from rows, and sets flipped rooms physically occupied (the old RPC never touched rooms.status — why checked-in rooms sat 'reserved'). `checkin_booking_room`/`bulk` guards switched CURRENT_DATE (UTC) → Dhaka: UTC never over-permitted but wrongly BLOCKED legit check-ins between midnight and 6 AM Dhaka — same fix in both client `canCheckInToday` copies (now `localTodayISO()`). HotelContext's optimistic cascade mirrors the date filter; `changeBookingStatus` returns the RPC result with refetch-on-success/rollback-on-error. Staged-stay UX: the per-room Check In button in the expanded room rows (already existed) is the path for later arrivals — enabled on each row's own Dhaka date. `p_force_future` kept on per-room/bulk (deliberate override, UI never sends true; the incident came through the unguarded cascade, not it).

> **rev 46 (2026-11-03)** — PostgREST 1,000-row cap incident. The P&L's combined Sep–Oct revenue read ৳2,191,740 instead of ৳3,015,814: `getTransactions` had no pagination, PostgREST silently caps un-paginated selects at 1,000 rows, and the `txn_date DESC` ordering dropped the OLDEST 475 rows — exactly September 1–20's ৳824,074. Each monthly view sat under the cap and looked correct, so the books never disagreed with themselves inside a month. **RULE (extends the `.range()` rule): no un-paginated Supabase select may serve a user-controlled or open-ended date window — route it through `lib/paged.ts` (1,000-row chunks until a short page) with a STABLE order ending in `.order("id")`.** Swept and fixed in the same pass: `getTransactions`, `getExpenses` (983 manual rows — weeks from the cap), `getRevenues`, both distinct-payee queries, `getBookingPaymentMap` (caller `.in()` list now chunked by 500), and two that were ALREADY over the cap and silently truncated in production: `getAllBookings` (1,349 bookings — the app lacked the oldest ~349) and `getAllGuests` (1,343). The P&L also gained a "less refunds ৳X" memo under Net Profit so the formula (netProfit = revenue − refunds − operating) is visible — the ৳500 "mystery" was a carried-forward refund disbursement, working as designed. Verified: combined Sep–Oct revenue 3,015,814 / expenses 1,331,019 / net 1,684,295; 12-month trend equals single-range queries to the taka.

> **rev 47 (2026-12-06)** — Icons are inline SVG only — never bare Unicode glyphs (U+22EF incident, Dec 6: uncovered codepoints fall back to arbitrary system fonts and can render as CJK — the bookings kebab's ⋯ displayed as 浜 on one device). ×/↩/⋯ as UI controls = SVG. Converted in one pass: the Action-cell kebab (three-circle SVG, currentColor, indigo states unchanged; Dues rows share the markup) and all four ↩ carried-forward badges (Cashbook card + list, printable report summary + rows). × in prose maths and the already-SVG ✕ clear buttons were fine.

> **rev 48 (2026-12-06)** — Security audit + function ACL lockdown. Audit found (1) CRITICAL: default PUBLIC EXECUTE let the ANON key call every /rest/v1/rpc function — the SECURITY DEFINER money mutators (checkout_booking, disburse_refund, mark_booking_no_show) bypass RLS, so an unauthenticated visitor could have executed them with a real id; (2) CRITICAL: reopen_latest_day_close's `auth.uid() IS NULL` service exemption ALSO matches anon — **RULE: `auth.uid() IS NULL` is NOT a service-context test; anon has a null uid too** — only its latest-date check stood between anon and deleting a day close; (9) anon could burn voucher numbers (the audit probe itself consumed EV-2026-1309). Lockdown applied live (`2026-12-06-function-acl-lockdown.sql`): `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon` + explicit grants to authenticated/service_role + `ALTER DEFAULT PRIVILEGES … REVOKE … FROM PUBLIC`. **RULES: functions never rely on default PUBLIC EXECUTE (a per-function REVOKE FROM anon is useless while PUBLIC still holds the grant — proven live); every SECURITY DEFINER mutator carries an in-body role check.** Probes re-run: all five → 42501 permission denied. Exploitation check: day_closes continuity Oct 5–Dec 5 clean (62 closes, no doubles/gaps/odd hours); five day_reopened events, ALL by admin H M Tanvir (Nov 9/18/19/20, Dec 2, each "mistake", each re-closed same evening — the accidental-close habit continues, worth a word with the desk); zero null/unknown-actor checkout or cancel transitions. No exploitation evidence. Clean areas verified: no anon RLS policies anywhere; no secrets in tree or full git history; NEXT_PUBLIC_* = URL + anon key only; service key server-side only; employee API routes requireAdmin-gated. **Still OPEN** (separate reviewed blocks): reopen gate tighten; search_path pins on assert_checkout_allowed / checkout_booking / checkout_booking_room / disburse_refund / next_voucher_number; profiles INSERT role guard (escalation trigger is BEFORE UPDATE only); v_* ledger views granted to authenticated (staff can read full financials, bypassing admin-only RLS — HIGH); SMS resend cooldown (any staff, unbounded resends).

> **rev 49 (2026-12-07)** — Security follow-ups applied + recorded (`2026-12-07-security-followups.sql`). **RULES:** every new VIEW gets `REVOKE ALL FROM authenticated, anon` in its creating migration unless deliberately staff-facing; prefer `security_invoker=true` views over definer views for anything over RLS-protected tables (`account_balances` is the model — staff hit the admin-only base RLS and get zero rows, no leak, while the nine definer v_* views had silently exposed the full ledger to every staff token until revoked). **Considered and declined:** `ALTER DEFAULT PRIVILEGES … ON TABLES` — future-migration breakage outweighs (the app's table access rides on those default grants); the view rule above covers the class that actually bit. Profiles INSERT guard went in the POLICY (`WITH CHECK (auth.uid() = id AND (role IS NULL OR role = 'staff'))`), not the trigger. Reopen gate now uses `auth.role()` (SQL editor null → exempt; service_role exempt; anon and non-admin staff blocked). SMS resend: admin unlimited; staff 10-min per-booking cooldown since the last attempt (429 'cooldown'); unauthenticated still 401. **Audit status:** findings 1, 2, 9 closed Dec 6 (ACL lockdown); 3 (view grants), 4 (profiles INSERT), 7 (search_path pins) + 2's defense-in-depth closed Dec 7; 5 (26 permissive staff write policies) and 8 (staff-wide guest-documents storage) accepted and documented; 6 (SMS resend) closed with this rev's cooldown.

> **rev 50 (2026-12-29)** — Employee Sales Report (`ec66915`; SQL applied live first, recorded in `2026-12-29-employee-sales-booked-by.sql`). **`bookings.booked_by_employee_id`** (nullable, FK → employees ON DELETE SET NULL, indexed) is a BUSINESS attribution — who gets sales credit — distinct from any created-by/actor record; the ~2,800 pre-existing bookings read as "Unassigned". `create_booking_with_rooms` gained `p_booked_by_employee_id DEFAULT NULL` appended LAST (deployed 9-arg callers kept working; column+RPC landed before the code deploy — no stale-build window); old signature DROPPED in the same transaction (trap #4), explicit re-GRANT to authenticated/service_role after the DROP+CREATE (rev 48 lockdown rule — same recurrence class as the 2026-12-16 anon re-grants), body otherwise byte-identical to the live pg_get_functiondef fetch. Form: "Booked By" dropdown (active employees via `getActiveEmployeesLite()`; preselects the signed-in user's employee row by `auth_user_id`, fill-only-when-blank so explicit picks survive; staff may pick anyone — entering on behalf is normal); shown on Reservation Details; the EDIT flow deliberately does NOT change booked_by. Report `/reports/employee-sales` (sidebar; gate = `can_view_activity_log()`, same as Activity Log): **THIRD sales basis "BOOKED"** (printed on the page per the two-bases rule — never compare with EARNED or RECEIVED): net room sales = `total_amount − additional_discount_amount`, EXCLUDING extra_charge, wholly independent of payments; cancelled excluded, no_show included (waived balance already flows through the discount). Grouping = booking CREATION date in Dhaka — client uses `Intl … timeZone "Asia/Dhaka"` for presets/display and explicit `+06:00` bounds on the `created_at` filter (never machine/UTC dates); fetch through `lib/paged.ts` ordered `created_at desc, id`. Drill-down rows link `/bookings?q=<ref>` (BookingsClient now takes `initialSearch` from `?q=`; ref searches are identifier searches, which bypass the date window). Probe (ROLLBACK, passed): explicit param stored, omitted param NULL; aggregate re-derivation from raw rows matched the page window to the taka (Dec 1–29: 267 bookings / 749 nights / ৳1,271,600, all Unassigned). Known: probes through this RPC burn booking_ref sequence numbers even under ROLLBACK (nextval survives). Addendum (`f517e47`): the Booked By control is a searchable combobox (`components/EmployeeCombobox.tsx`) — filters by name + designation, name + muted-designation options, amber chip with inline-SVG clear for the selected employee, ArrowUp/Down/Enter/Escape; follows the DatePickerPopover pattern (portal to body, fixed positioning, flip-above, outside-click close) but at z-[60] because it opens inside the z-50 New Booking modal. UI-only, no SQL.

### Role Permissions
| Action | staff | admin |
|---|---|---|
| View all pages | ✅ | ✅ |
| Create booking | ✅ | ✅ |
| Check in / Cancel | ✅ | ✅ |
| Add payment during stay | ✅ | ✅ |
| Add payment before check-in | ❌ | ✅ |
| Normal checkout (paid) | ✅ | ✅ |
| Override checkout (unpaid) | ❌ | ✅ |
| Manage employees | ❌ | ✅ |
| Provision new user accounts | ❌ | ✅ |
| View/manage loans | ❌ | ✅ |

### Guest Creation (insert-always — no find-or-create)
Business rule (2026-07-31): phone numbers and emails are **NOT** unique guest identifiers — staff members refer guests and give their own phone/email as the contact, so one phone or email legitimately appears on many unrelated bookings. Consequences:
1. Every booking INSERTs a **fresh** `guests` row (`createGuestForBooking` in `bookingsService`). Guests are never looked up, matched, merged, or deduplicated on contact details.
2. Booking identity is `bookings.booking_ref`, DB-assigned from `public.booking_ref_seq`.
3. `guests.email`/`phone` remain NOT NULL; when no email is given, the placeholder `{phone_digits}.noemail@hotel.local` is used (the `guests_email_key` unique index is dropped, so duplicates are harmless).
4. Never re-introduce duplicate-contact validation, 23505 email handling, or name/phone matching on guests.

### Employee Provisioning (server-only)
`POST /api/employees/provision` uses the Supabase admin client to atomically create auth.users + employees + profiles with rollback on failure.

---

## 6. Coding Conventions

### File Naming
- Pages: `app/[section]/page.tsx` + `app/[section]/[Section]Client.tsx`
- Services: `services/[entity]Service.ts`
- Contexts: `contexts/[Name]Context.tsx`
- All files: camelCase for variables, PascalCase for components/types

### TypeScript Patterns
- Services define a `*Row` type (DB shape) + `map*()` function (DB→frontend) + optional `to*Payload()` (frontend→DB)
- Enum fields: DB stores lowercase; frontend may use typed string unions
- For Supabase embedded relations (`.select("..., loans(lender_name)")`), the result is **always an array** (`{ lender_name: string }[]`), not a singular object — use `row.loans?.[0]?.lender_name ?? null` in mappers
- **`PaymentMethod`** type: `"cash" | "card" | "bank_transfer" | "bkash" | "nagad"` — use `formatPaymentMethod()` for display

### DB ↔ Frontend Field Mapping
| DB column | Frontend field |
|---|---|
| booking_ref | id |
| room_number | roomNumber |
| price_per_night | price |
| check_in_date | checkIn |
| paid_amount | amountPaid |
| total_guests | totalGuests |
| pack_label | packLabel |
| units_per_pack | unitsPerPack |
| lender_name | lenderName |

### Date Handling
- DB stores ISO dates: `"2026-04-22"`
- UI displays: `"Apr 22, 2026"`
- Always append `T12:00:00` when parsing ISO dates — avoids UTC midnight timezone rollback

### Error Handling Pattern
Every service function logs every field of a `PostgrestError` individually (`.message`, `.details`, `.hint`, `.code`) because browser console collapses objects to `"{}"`. Always throw a proper `Error`, not the raw PostgrestError.

### Optimistic Update Pattern (HotelContext)
```
1. Capture current state for rollback
2. Apply optimistic update to React state immediately
3. Call service function async in background
4. On .catch(): roll back state + log error
```

### HMR Singleton (Supabase client)
```typescript
const g = globalThis as typeof globalThis & { _supabase?: SupabaseClient };
if (!g._supabase) g._supabase = createBrowserClient(...);
export const supabase = g._supabase;
```

### Component State Patterns
- Modal open/close: separate `null | EntityType` state (null = closed, entity = open + pre-filled)
- `checkoutOpenedAt` set when modal opens — never at render time
- Form validation: inline error strings in state, cleared on input change
- Unit toggle: `"pack" | "base"` state, default `"pack"`, reset to `"pack"` on modal close

### Number Input Styling
Use `tabular-nums` class on all currency/number display elements.
Spin buttons are hidden APP-WIDE (globals.css, 2026-08-26) and wheel /
arrow-key stepping is neutralised by the delegated NumberInputGuard
mounted in AppShell — never add per-field onWheel/onKeyDown spinner
hacks; every current and future `input[type=number]` is covered.

### Modal z-index Hierarchy
| Tier | Class | Used for |
|---|---|---|
| z-40 | `z-40` | Toasts, dropdowns, floating panels |
| z-50 | `z-50` | Primary modals |
| z-60 | `z-[60]` | Confirmation dialogs over a primary modal; body-portalled popovers opened from inside a z-50 modal (e.g. `EmployeeCombobox` — DatePickerPopover's z-40 would render behind the modal) |
| z-70 | `z-[70]` | Critical alerts (reserved) |

### Standalone Document Routes
Pages that must print cleanly are excluded from Sidebar + TopBar via `isStandaloneDocument` in `AppShell.tsx`:
```
/^\/bookings\/[^/]+\/(invoice|reservation)$/
```

---

## 7. Important Rules

### RLS-blocked writes report SUCCESS — check this on EVERY policy tightening
Postgres RLS does not reject a blocked UPDATE/DELETE — it silently filters
the rows away, so the statement affects zero rows and **returns success**.
Any SECURITY INVOKER write path (RPC or direct PostgREST call) against a
newly-tightened table therefore degrades to a silent no-op for the roles
you just excluded — the worst failure shape, because everything reports
fine. **Hit three times:** disburse_refund silent failures when the
payments UPDATE policy was missing (May, issue #19 — likely why its live
DEFINER flag exists); the SMS resend that delivered but left no log row
(2026-08-19); deny_refund becoming a staff no-op under the admin-only
refunds UPDATE policy (2026-08-20). **The rule:** when tightening ANY
policy, enumerate every SECURITY INVOKER write path touching that table
(plpgsql UPDATEs inside RPCs included) and make each one check its row
count — `IF NOT FOUND THEN RAISE` after UPDATE/DELETE in plpgsql,
`.select()`-and-verify on PostgREST writes — BEFORE calling the
tightening done. deny_refund carries the reference implementation
(`2026-08-20-deny-refund-zero-row-guard.sql`).

### Availability + room click-routing go through findRoomConflict — never a local check
`lib/availability.ts` is THE client-side availability formula, mirroring
the create-RPC guard exactly: row whitelist `ROOM_BLOCKING_STATUSES`
("Confirmed"/"Checked In" — a whitelist so future statuses default
non-blocking), half-open `[)` ranges. Every availability computation AND
every "is this room occupied" routing decision must call
`findRoomConflict` / use these exports — the Bookings `?room=` handler
ran its own containment check (no dates, no row status) for months and
silently ate rebookings: a partially released multi-room booking made
its freed rooms unbookable from the Room Board for its whole remaining
life (fixed 2026-08-31). Corollary for HISTORY display: completed rows
occupy through `COALESCE(actualCheckoutDate, checkOutISO)` — scheduled-
span history is the BK-1331 room-104 misread class (lib/roomStatus +
RoomBoard past-date branches).

### Every displayed due comes from calcTrueDue — never a local total−paid
The canonical outstanding-balance formula is `calcTrueDue()` in
`lib/invoiceUtils.ts`: total + extra_charge − additional_discount − paid
(early deduction is already inside total — never subtracted again). Any
UI that shows a due — row columns, tiles, banners, SMS, day sheets —
MUST call it; a locally-written `totalAmount − amountPaid` is the drift
class. It lies dormant: it matches canonical exactly until the first
in-house booking carries an extra charge or discount, then silently
diverges between pages. The 2026-08-25 investigation started from a
suspected instance of this class on the Bookings page; the page was
clean (a stale tab across BK-1384's mid-stay extension explained the
৳1,500), but the sweep found the REAL instance in the Cashbook dues
tile — fixed to calcTrueDue the same day. Stale-tab insurance: the
HotelContext focus refetch (60s-throttled) re-pulls rooms + bookings on
tab focus. The pill cousin is RESOLVED (2026-08-25): the DB trigger had compared
against the effective total since May (phase11-20 — the repo's Known
Bug note was stale); the client mirror `derivePaymentStatus` now takes
optional extra/discount params and every live-booking call site passes
them.

### Two revenue bases — never compare figures across them
**Earned (accrual)**: nights × rate — what stays were worth, including
unpaid dues. ONLY surface: Room Analytics (room revenue only, no
hall/other). **Received (cash)**: `revenue_in` ledger rows — money
that actually arrived. Surfaces: Revenue Report, Monthly Owner Report,
Cashbook, assistant `v_revenue`. Earned will exceed received by the
unpaid dues plus timing differences — that gap is information, not a
bug (2026-08-25 reconciliation: the two cash surfaces were byte-
identical once display rounding was removed; the "discrepancy" was a
`Math.round` tile hiding the ledger's legitimate paisa tail from four
legacy carried-forward split rows — money surfaces format 2dp, never
round). Within the cash basis: room = `booking_payment_id` linkage;
hall/other = manual rows with `revenue_category_id`. PAGINATION RULE
(same sweep): any `.range()`-paged Supabase query MUST carry
`.order("id")` — unordered pages are nondeterministic and silently
drop/duplicate rows past 1,000 (the Monthly Owner Report's `paged()`
was wired this way; fixed before August's 705 rows crossed the line).

### Refund rows: the LINKAGE is the identity — never add a category
Refund-disbursement ledger rows are `expense_out` with `category_id`
NULL **by design**; their identity is `booking_payment_id IS NOT NULL`,
stamped by the money-writing path itself. Every canonical consumer
keys on that linkage: P&L "Less: Refunds", the Monthly Owner Report's
refunds line, `v_refunds`, the activity-log dedup, the Cashbook
"Refunds paid out" tile, and the daily report's "Guest refund" label.
Decision (Arif, 2026-08-25): do NOT create a `guest_refund` system
category — it would be a second, redundant marker that can drift from
the structural one and would require touching live money-writing
functions for zero informational gain. Corollary for new code: any
`expense_out` bucketing MUST first branch on `booking_payment_id`
(refunds are not expenses of any kind); forgetting that filter is how
the Cashbook tile counted refunds as "Expense Paid" until 2026-08-25.
These rows do NOT belong in `v_unclassified_expenses` — they are not
unclassified, they are a different row type.

### Never Break Existing Flow
- Do not change the booking creation, check-in, check-out, payment, or override flows unless explicitly asked
- Do not remove or rename context functions — other components depend on them
- Do not change DB column names without updating the corresponding service mapping

### Never Redesign UI Unnecessarily
- Improve logic at the logic level, not by restructuring the component tree
- Keep the existing color scheme, spacing, and card layout patterns

### Admin Client Is Server-Only
- `lib/supabaseAdmin.ts` uses the service-role key — NEVER import it in client components
- Only use it in `app/api/` route handlers

### Supabase Embedded Relation Is Always an Array
- `.select("..., loans(lender_name)")` returns `loans: { lender_name: string }[] | null`
- Always use `row.loans?.[0]?.fieldName ?? null` in mappers — never treat as singular object

### Inventory Stock Is Always in Base Units
- Pack quantities are converted to base units **client-side** before any service write
- `toBaseQty` pattern: `upp != null && unit === "pack" ? packQty * upp : packQty`
- Never store pack quantities in `inventory_movements.quantity`

### Expense Kinds — three-value whitelist (2026-08-18)
`expense_categories.kind` has EXACTLY three live values; every consumer must whitelist, never else-bucket:
- `operating` — a normal cost (unknown/missing kind also counts as operating).
- `remuneration` — MD/Chairman/Director payment: appropriation of profit, NEVER an operating expense.
- `adjustment` — corrections (the "Software Test Data" pre-launch write-offs, ৳510,849): neither a cost nor a payment; its own labelled line OUTSIDE every total. Assigned via SQL only — the Manage Categories UI offers operating/remuneration and hides the selector on adjustment categories.
Any unknown FOURTH kind must be surfaced loudly (banner/warning), never silently bucketed. Type: `ExpenseCategoryKind` in `expenseCategoriesService`. Consumers: P&L, Cashbook tiles, Monthly Owner Report, assistant financialTools + v_* views (v_unclassified_expenses catches strays). Expense-page view toggle shows adjustment rows in NEITHER list (known, accepted).

### AI Assistant (three layers; grants are the boundary)
`/assistant` chat (all signed-in users) → `POST /api/assistant` (NDJSON stream). THREE answer layers, in preference order:
1. Staff-safe fixed tools (`app/api/assistant/tools.ts`): room availability (mirrors the DB overlap guard exactly), day sheet.
2. Financial fixed tools (`financialTools.ts`) — appended to the model's tool menu ONLY when profiles.role='admin'; staff instead get a flag tool whose call the ROUTE short-circuits with a fixed bilingual admin-only message. Encode: three-kind whitelist, refunds netted (labelled), central fund (method from payments.method, never to_account_id), launch boundary 2026-07-30 warnings, soft-deletes excluded, paged fetches.
3. `query_hotel_data` (`queryTool.ts`): the model writes ONE SELECT against the nine v_* views (2026-08-18 migration). Security = Postgres grants, not prompt: connection logs in as `assistant_login` (NOINHERIT — no privileges until SET LOCAL ROLE `assistant_ro`/`assistant_staff_ro`, chosen from the SERVER-SIDE profile); executor rejects multi-statement/non-SELECT pre-connection; 3s timeout; 200-row cap with truncated flag; one retry on SQL error then honest give-up. Staff role can SELECT only v_room_status + v_live_bookings.
Invariants: figures may come ONLY from tool results (route discards figure-bearing answers with zero tool calls); reply mirrors the question's language and script (English / Bengali script / romanised Banglish — vocabulary in the prompt); named tools are NOT the full menu — query_hotel_data MUST be tried before refusing anything the views can express. Thinking is OFF by default (ASSISTANT_THINKING=on re-enables, with retry-on-400 for unsupported models). Model via ASSISTANT_MODEL (default claude-opus-4-8).

### Central Fund model (2026-08-16 — Arif + GM)
Cash in Hand is the SINGLE central fund. Every revenue receipt — booking/checkout payments (via the `fn_sync_account_transactions` trigger on `payments`), Revenue Management manual entries, any source — credits it; payment method is DESCRIPTIVE only and never picks the account (the old method→bucket CASE mapping is gone). Refund disbursements and negative payments also debit Cash in Hand. The central fund is always resolved from the accounts table as the `is_spendable = true` account — never by hardcoded id or name. Bank/bKash/Nagad now change ONLY via explicit transfers and the guarded remuneration source-account drawdowns; their balances no longer rise passively. Live body: `2026-08-16-central-fund-payment-trigger.sql` (supersedes the 2026-05-23 mapping); client half in `18b06fc`. KNOWN one-off artifact: a refund on a PRE-changeover payment whose revenue landed in Bank/bKash debits Cash in Hand while the original credit stays put — opposite misstatements of the same amount, hotel-total correct; clean up with a matching explicit transfer. FOLLOW-UP pending: the MD Fund page's "received into MD accounts" stream goes to zero for new dates and should pivot to transfers-in/drawdowns-out per-account statements.

### Resolved Issues
- **[Resolved Day 2 Block 3] `recordPayment()` cap now uses true-due formula**: Mirrors `calcTrueDue()`. Previous naive formula (`total_amount − paid_amount`) silently dropped payments when `extra_charge_amount` existed.

### Known Issues / Technical Debt

#### Known Behaviour (DELIBERATE, not a bug) — a checkout discount up to the outstanding balance clears it; write-offs are financially invisible
Read this FIRST when investigating "missing revenue" or "checkout bypassed the balance guard".

Current state (2026-08-15, decision by Arif): a "More Discount" up to the outstanding balance clears it and allows checkout **without** an admin override — enforced consistently at BOTH layers. Client: the discount is subtracted into `finalPayable` before the balance branch evaluates. Server: `checkout_booking` runs `assert_checkout_allowed` **AFTER** step 3.6 writes `additional_discount_*` (placement deliberately REVERSED on 2026-08-15 — it briefly sat before 3.6 via `2026-08-14-checkout-balance-guard.sql`, which closed this route; see `2026-08-15-checkout-guard-after-discount.sql`). The guard still hard-blocks any checkout where a balance REMAINS after the discount: staff get a clear error; only an admin with a mandatory recorded reason can override (`p_override` → `auth.uid()`→`profiles.role`, fail-closed on NULL). Guardrails on the discount itself: capped at 100% of the billable total (`validateAndBuildDiscount`), fields collapsed behind the amber "Apply Discount" disclosure button (Add Payment is the prominent solid-green path — accidental-entry fix for the incident below), the reason is recorded, and `additional_discount_by` names the applier. The per-room checkout RPC has no discount parameter and always requires a settled balance. History: nine bookings totalling ৳33,900 were zeroed via the then-always-visible discount field between 2026-07-31 and 2026-08-02 (accepted, left as-is) — that incident drove the disclosure UI and the server-side guard.

Consequence to know: a checkout discount creates **NO `account_transactions` row** (the `checkout_booking` RPC writes only `bookings.additional_discount_*`, step 3.6 of `2026-06-15-early-checkout-min-one-night-floor.sql`; `update_booking_total` ignores it). Written-off revenue is therefore **invisible in the Cashbook, Revenue Report and P&L** — indistinguishable from a booking that never happened. The only traces are `bookings.additional_discount_amount/_reason/_by/_at` (rendered on the invoice and reservation pages) and a generic `booking.updated` activity-log row whose details carry `total_amount` only, not the discount figure. If reporting of write-offs is ever wanted, that is a new feature (e.g. a discounts line in P&L or an admin discounts audit view), not a bug fix.

#### Synthetic optimistic IDs in checkout guards
Location: `contexts/HotelContext.tsx` — `checkoutNormal` / `checkoutWithOverride`

Optimistic `BookingRoom` entries carry IDs of the form `"optimistic-BK-XXXX-room-i"` and `roomId: ""`. The checkout guard correctly bails when `bookingRoomId` is empty string. However, the guard doesn't produce a friendly "booking is still being saved, please wait" message.

**Future improvement**: `isOptimisticBookingRoom(room: BookingRoom): boolean` predicate.

#### ~~Dashboard occupancy showed 0 while Room Board showed correct counts~~ ✅ Resolved
`DashboardStats` and `page.tsx` were reading `rooms.status` (physical DB column) for Occupied/Available counts. That column lags behind booking state, so the KPI cards and Occupancy-by-Floor showed 0% while the Room Board (which derives status from bookings via `deriveRoomStatusForDate`) showed the true counts. Both dashboard surfaces now call `deriveRoomStatusForDate` from `lib/roomStatus.ts`. The hardcoded `["Floor 1"…"Floor 4"]` floor list was also replaced with a live-derived, numerically-sorted list so all floors show up automatically.

#### ~~Known Bug — fn_sync_payment_status doesn't account for extras~~ ✅ Resolved (and the note was STALE)
Verified against the LIVE body 2026-08-25: the trigger has compared paid
against the effective total (`total_amount + extra_charge_amount −
additional_discount_amount`) since the 2026-05-12 phase11-20 migration,
and its `UPDATE OF` list includes both extras columns — this note
outlived the fix by three months and mis-scoped the 2026-08-25 pill
work (early deduction is inside total_amount, so it does NOT appear in
the comparison — the old "fix" sketch above subtracting it was wrong).
The CLIENT mirror `derivePaymentStatus` was the half actually still
comparing bare total — fixed 2026-08-25 (optional extras params;
threaded through every live-booking call site; creation-time sites
correct without them). Data check at fix time: 0 wrong pills across
457 non-cancelled bookings.

#### Known Bug — fn_sync_paid_amount doesn't handle UPDATE/DELETE
Location: `sql/schema/05-triggers.sql`

Fires only on INSERT. Direct DB edits of `payments` table will break `bookings.paid_amount`. Currently safe because app code never UPDATEs/DELETEs payment rows.

#### `createLoan` atomicity gap
Two sequential Supabase writes (INSERT loans → INSERT account_transaction). Compensating DELETE on loans row if txn insert fails. Same gap exists for `createBooking` (booking + payment) and expense + inventory purchase movement writes. True fix requires a Postgres RPC wrapping writes in a transaction.

#### Stale "Confirmed" booking handling (planned)
When today > `check_in_date` and status is still `"Confirmed"`. Planned: add `no_show` status enum, `isStaleConfirmed()` helper, stale banner in edit modal, "Mark as No-Show" action.

#### ~~Loans repayment history UI not surfaced~~ ✅ Resolved
`getLoanRepayments()` is now wired up in `LoansClient.tsx` — each loan row expands an inline `RepaymentTimeline` with per-repayment rows and a running balance.

#### Maintenance flag does not block bookings
`room.status === "Maintenance"` is display-only. Booking overlap check ignores room status.

---

## 8. Workflow Notes

### Workflow that works for me

1. New major feature → start a new chat with Claude.ai, paste this CLAUDE.md as the first message
2. Always: ask Claude.ai to plan before Claude Code writes any code
3. Always: review diffs before approving each step
4. Always: test in browser before committing
5. Always: split commits by concern, write professional messages
6. After a feature ships: update CLAUDE.md, commit docs separately
7. When the chat starts feeling slow or off-topic, start a fresh chat. Paste CLAUDE.md at the start of every new chat.

---

## 9. Current State

### Complete
- Auth with role-based access (admin / staff)
- Rooms CRUD with live Supabase data
- Bookings full lifecycle (create → check-in → checkout) with Supabase
- Front Desk daily operations view
- Guests module with profiles
- Employees module with server-side provisioning
- Booking documents (upload/preview/delete via Supabase Storage)
- Payments (3-layer enforcement, DB trigger sync)
- Discount/rate system (fixedRate vs bookingRate)
- Admin override checkout with audit fields
- Stay Timing Step 1 + Step 2 (early deduction + additional discount)
- Dynamic Room Board (Block 2) — date-navigable room grid
- Invoice + Reservation Details (Block 3) — printable A4 documents
- Booking Edit (Feature B) — in-place edit, risky-edit confirmation, optimistic update
- **Accounts / Cashbook** — all transaction types, filters by date, soft-delete, balances sidebar, lender name on loan rows
- **Expense recording** — expense modal with category + optional inventory purchase seam (pack/base toggle)
- **Revenue management** — manual revenue entry (`app/accounts/revenue-management/`, hyphenated; `revenueService` + `revenueCategoriesService`, uses the `revenue_category_id` column)
- **Revenue report** — read-only analytics at `/accounts/revenue-report` (admin-guarded): date-range presets, totals/entries/avg-per-day, by-source (Room/Booking + manual categories), by-bucket, daily/monthly trend, transaction list; linked in the sidebar under Accounts
- **Payroll** — payroll entry page
- **Inventory** — full CRUD for items (low-stock threshold, pack config), stock movements (purchase, consumption, adjustment), stock-level display
- **Inventory multi-unit pack support** — `pack_label` + `units_per_pack` on items; box/piece toggle in Add Stock modal and expense purchase seam; base unit conversion before all writes
- **Loans (Stage 6)** — loans register (read-only, 7-column table, outstanding pill), `LoanEntryActions` toolbar widget in cashbook (Loan received + Loan repayment modals), admin-only RLS, lender name surfaced in cashbook rows. Each loan row is now clickable and expands an inline `RepaymentTimeline` panel showing every repayment with date, account paid from, amount (−৳), and running balance after; loaded lazily via `getLoanRepayments()` on first expand.
- **Dynamic Room Categories** — `room_categories` managed lookup table; `roomCategoriesService.ts` (getRoomCategories, createRoomCategory, updateRoomCategoryName, setRoomCategoryActive); `RoomsClient` Manage Categories modal (add, rename, soft-deactivate); category dropdown in room form sourced from DB instead of hardcoded constant; `form.category` now stores slug; category name map used for display
- **Room Analytics** — admin-only dashboard at `/rooms/analytics`; 7 KPI cards (occupancy %, revenue, RevPAR, ADR, avg stay, top room, occupied now); sortable per-room performance table; most/least booked lists; room-type performance table; CSS-bar revenue chart; SVG polyline occupancy trend with daily/monthly auto-granularity; maintenance rooms excluded from occupancy/RevPAR/ADR denominators; date-range presets (Today / Last 7 / Last 30 / This Month / This Year / Custom); powered by `room_analytics_by_room` + `room_occupancy_trend` RPCs via `roomAnalyticsService.ts`

### Pending / Next Steps
- **Checkout-modal payment pill ignores the pending early deduction** — first live sighting on BK-1575: the modal showed "Partial" beside "Settled ✓". The 2026-08-25 `derivePaymentStatus` fix threads extras/discounts, but the checkout modal derives its pill from the PRE-deduction `totalAmount` while Final Payable already subtracts the client-computed deduction. Fix: the modal's `payStatus` call should use `totalAmount − earlyDeductionAmt` as its base (preview-only; the DB pill is correct post-checkout). Same class as extras-blindness, deduction flavour.
- **Transfer modal smoke test** — transfer movement implemented but not browser-tested
- **Loans repayment history UI** — `getLoanRepayments()` exists but not surfaced in the Loans register

### Day 3 (most likely)
- Stay Extension (same-room): extend checkout date, recalculate total, update payment due
- No-show handling: `no_show` status, `isStaleConfirmed()` helper, stale banner, "Mark as No-Show" action

### Day 4 (likely)
- Front Desk dashboard widgets: today's check-ins/check-outs counts, in-house count, today's revenue, outstanding balances, quick actions
- Walk-in booking flow: "Available now" view, quick check-in, cash-first payment focus

### Day 5-6 (planned — visual room showcase block)
- Room photos, descriptions, amenities, bed type, sea view flag
- Visual room cards in Rooms page
- "Book This Room" walk-in flow integration

### Day 7+ (later polish)
- Stay Extension with room-shift
- Guest history view (per-guest booking history, total spend)
- Settings module: DB-backed HOTEL_INFO instead of hardcoded

### Intentionally deferred
- Housekeeping module (cleaning queue, Maintenance set/clear buttons)
- Samsung AC (real vs smoke decision pending)

---

## 10. Common Commands

```bash
# Development
npm run dev          # Start dev server at http://localhost:3000

# Build & Production
npm run build        # Production build (catches type errors)
npm start            # Serve production build

# Type checking (no emit)
npx tsc --noEmit     # Run TypeScript compiler checks only

# Linting
npm run lint         # Run ESLint

# Always prefix shell commands with:
cd /Users/arif80760/hotel-management &&

# Environment variables required in .env.local:
# NEXT_PUBLIC_SUPABASE_URL=https://xxxx.supabase.co
# NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...
# SUPABASE_SERVICE_ROLE_KEY=eyJ...   (server-only — never expose to browser)
#
# AI assistant (server-only):
# ANTHROPIC_API_KEY=sk-ant-...       (route returns a clear error if missing)
# ASSISTANT_MODEL=claude-...         (optional; default claude-opus-4-8)
# ASSISTANT_THINKING=on              (optional; thinking is OFF by default)
# ASSISTANT_DB_URL=postgresql://assistant_login.<ref>:<pw>@<pooler>:6543/postgres
#                                    (query_hotel_data; transaction pooler;
#                                     password letters+digits only — special
#                                     chars broke URL parsing once already)
#
# Booking confirmation SMS (server-only; dormant until set):
# SMS_API_KEY=...                    (Alpha SMS / sms.bd)
# SMS_SENDER_ID=...                  (optional approved sender id)
```

### Runbook — resetting the `assistant_login` password
Three places must agree or `query_hotel_data` breaks: (1) the DB role —
`ALTER ROLE assistant_login WITH PASSWORD '...'` in the SQL editor;
(2) `ASSISTANT_DB_URL` in `.env.local`; (3) the same var in Vercel
(Project → Settings → Environment Variables, then redeploy). Password
must be **letters+digits only** — special characters break the
connection-string parsing (bitten once). After ANY reset, expect the
transaction pooler to serve **one stale-auth failure** (cached
credentials) — retry once before diagnosing; a second failure means the
three places genuinely disagree. When editing `.env.local` by script,
beware appending without a trailing newline — `ASSISTANT_DB_URL` once
glued itself onto the `SUPABASE_SERVICE_ROLE_KEY` line.

### Runbook — corrections past the negative-balance guard
`trg_assert_no_negative_balance` blocks any `account_transactions`
INSERT that would take the source account negative. A correction that
must transiently overdraw (e.g. re-sequencing entries) goes through
DISABLE TRIGGER **inside an explicit transaction** — a crash or
ROLLBACK re-enables the trigger automatically, so it can never be
left off:
```sql
BEGIN;
ALTER TABLE public.account_transactions
  DISABLE TRIGGER trg_assert_no_negative_balance;
-- corrective INSERTs here
ALTER TABLE public.account_transactions
  ENABLE TRIGGER trg_assert_no_negative_balance;
COMMIT;
```
The ALTER takes a brief ACCESS EXCLUSIVE lock — a non-issue on a
single-desk system. Never `DISABLE TRIGGER` outside a transaction.

### Runbook — corrections past the checkout-status guard
`trg_guard_checkout_status` blocks flipping an active booking to
checked_out / checked_out_early while true due > 0 unless
`override_checkout` is already true. For a legitimate manual fix
(SQL editor / service role), either set the override first —
`UPDATE bookings SET override_checkout = true, override_reason =
'<why>', override_at = NOW() WHERE id = ...` — which leaves a
truthful audit trail (preferred), or use the same
transaction-wrapped DISABLE TRIGGER pattern as above with
`trg_guard_checkout_status` on `public.bookings`. Never disable it
outside a transaction.

### Runbook — Reopen Day vs carried-forward rows
`reopen_latest_day_close` RESTORES the rows the deleted close carried
forward — matching on `carried_forward_from = close_date AND txn_date =
close_date + 1`: `txn_date` moves back to the true date, the marker
clears, and the 'Carried forward — collected …' note suffix is stripped
(probe-verified 2026-10-05). So after a reopen, nothing from that close
stays on the forwarded date and no operator cleanup is needed; the
reopen dialog states this rather than warning, and the RPC's
`restored_rows` count surfaces in the success banner. Rows carried by
OLDER closes keep their forwarded date and annotation permanently —
that is correct history (the money genuinely arrived after those days
closed), never "fix" them. Only the LATEST close can be reopened, so a
chain of stale carried rows across multiple closes cannot occur.

### Database Migrations (manual)
1. Open Supabase Dashboard → SQL Editor → New query
2. Paste the SQL from `sql/migrations/*.sql`
3. Click Run
4. Keep the `.sql` file in `sql/migrations/` as a record

### Migration History
| Date | File | What it does | Status |
|---|---|---|---|
| pre-2026-05-08 | `add_booking_rate_columns.sql` | Adds `fixed_rate`, `booking_rate` to bookings | ✅ Applied |
| pre-2026-05-08 | `add_extra_charge_columns.sql` | Adds `extra_charge_amount`, `extra_charge_reason` to bookings | ✅ Applied |
| pre-2026-05-08 | `create_booking_documents_table.sql` | Creates `booking_documents` table + storage bucket policies | ✅ Applied |
| pre-2026-05-08 | `add_early_checkout_and_discount_columns.sql` | Adds early-deduction + additional-discount columns to bookings | ✅ Applied |
| pre-2026-05-08 | `add_payment_method_extras.sql` | Adds `bkash`/`nagad` enum values + `last_payment_method` + sync trigger | ✅ Applied |
| 2026-05-08 | `2026-05-08-multi-room-enum-prep.sql` | Adds `checked_out_early` to `booking_status` enum — **run in separate session first** | ✅ Applied |
| 2026-05-08 | `2026-05-08-multi-room-foundation.sql` | Creates `booking_rooms`, `booking_extra_charges`, `refunds`; backfills; drops `fn_sync_room_status` | ✅ Applied |
| 2026-05-08 | `2026-05-08-multi-room-rpc.sql` | Adds RPCs: `create_booking_with_rooms`, `checkout_booking_room`, `checkin_booking_room`, `cancel_booking_room`, `extend_booking_room`, `update_booking_total` | ✅ Applied |
| 2026-05-08 | `2026-05-08-rpc-add-status-param.sql` | Adds `p_status` param to `create_booking_with_rooms` | ✅ Applied |
| 2026-05-08 | `2026-05-08-backfill-stale-checkin-rooms.sql` | Backfills stale check-in room statuses | ✅ Applied |
| 2026-05-08 | `2026-05-08-checkin-cascade-rpc.sql` | Check-in cascade RPC | ✅ Applied |
| 2026-05-08 | `2026-05-08-create-booking-total-cross-check.sql` | Adds total-amount cross-check to `create_booking_with_rooms` | ✅ Applied |
| 2026-05-09 | `2026-05-09-checkin-booking-room-rpc.sql` | Adds/updates `checkin_booking_room` RPC | ✅ Applied |
| 2026-05-09 | `2026-05-09-phase7-rpc-updates.sql` | Phase 7 RPC updates | ✅ Applied |
| 2026-05-17 | `2026-05-17-phase-b1b-rls-lockdown.sql` | Phase B1b: RLS lockdown | ✅ Applied |
| 2026-05-17 | `2026-05-17-phase-d4-drop-anon-select.sql` | Drops anon SELECT policies | ✅ Applied |
| 2026-05-18 | `2026-05-18-accounts-core-stage1.sql` | Creates `accounts` + `account_transactions` tables; `AccountTxnType` enum; `next_voucher_number()` RPC | ✅ Applied |
| 2026-05-18 | `2026-05-18-phase-e1-role-aware-rls.sql` | Role-aware RLS policies | ✅ Applied |
| 2026-05-19 | `2026-05-19-accounts-core-stage2-balances-view.sql` | Adds balances view | ✅ Applied |
| 2026-05-23 | `2026-05-23-booking-payment-integration-backfill.sql` | Backfills `booking_payment_id` on existing account_transactions | ✅ Applied |
| 2026-05-23 | `2026-05-23-booking-payment-integration-trigger.sql` | Adds `fn_sync_account_transactions` trigger — auto-creates `revenue_in` row on payment INSERT | ✅ Applied |
| 2026-05-23 | `2026-05-23-voucher-number-sequence.sql` | Adds voucher number sequence + RPC | ✅ Applied |
| 2026-05-24 | `2026-05-24-account-transactions-soft-delete.sql` | Adds `deleted_at` to `account_transactions` | ✅ Applied |
| 2026-05-24 | `2026-05-24-booking-payment-integration-update-branch-fix.sql` | Fixes UPDATE branch in payment integration trigger | ✅ Applied |
| 2026-05-24 | `2026-05-24-day-close.sql` | Day-close procedure | ✅ Applied |
| 2026-05-29 | `2026-05-29-account-transactions-audit-trail.sql` | Adds audit trail columns to account_transactions | ✅ Applied |
| 2026-05-30 | `2026-05-30-expense-categories-and-integrity.sql` | Creates `expense_categories` table; adds `category_id`, `payee`, `employee_id`, `booking_payment_id`, `created_by` to account_transactions | ✅ Applied |
| 2026-05-30 | `2026-05-30-voucher-rpc-security-definer.sql` | Marks `next_voucher_number()` as SECURITY DEFINER | ✅ Applied |
| 2026-05-31 | `2026-05-31-inventory-schema.sql` | Creates `inventory_categories`, `inventory_items`, `inventory_movements` tables | ✅ Applied |
| 2026-05-31 | `2026-05-31-revenue-categories-and-integrity.sql` | Creates `revenue_categories` table; adds `revenue_category_id` to account_transactions | ✅ Applied |
| 2026-06-02 | `2026-06-02-inventory-multi-unit.sql` | Adds `pack_label` (text) + `units_per_pack` (numeric) to `inventory_items` | ✅ Applied |
| 2026-06-02 | `2026-06-02-loans.sql` | Creates `loans` table; adds `loan_id` to account_transactions; `loan_received`/`loan_repayment` enum values | ✅ Applied |
| 2026-06-07 | `2026-06-07-room-categories-table.sql` | Creates `room_categories` lookup table; seeds with 5 initial values (single/double/deluxe/suite/family) | ✅ Applied |
| 2026-06-07 | `2026-06-07-room-category-enum-to-text.sql` | Converts `rooms.category`, `bookings.room_category_at_booking`, `booking_rooms.room_category` from `room_category` enum → TEXT; adds FK `rooms.category → room_categories(slug)`; rewrites `create_booking_with_rooms` + `add_room_to_booking` to use TEXT param; drops `room_category` enum | ✅ Applied |
| 2026-06-07 | `2026-06-07-room-analytics-rpcs.sql` | Adds `room_analytics_by_room(date, date)` and `room_occupancy_trend(date, date)` read-only RPCs powering `/rooms/analytics` dashboard | ✅ Applied |
| 2026-06-07 | `2026-06-07-booking-overlap-guard.sql` | Adds in-transaction room-overlap guard to `create_booking_with_rooms` and `add_room_to_booking`; both RPCs now fail closed on double-booking | ✅ Applied |
| 2026-06-08 | `2026-06-08-update-booking-total-rooms-only.sql` | Fixes `update_booking_total` to sum `booking_rooms` only (excludes `booking_extra_charges`), preventing a latent double-count where re-running the RPC would have folded the scalar `extra_charge_amount` into `total_amount` and flipped `payment_status` | ✅ Applied |
| 2026-06-08 | `2026-06-08-checkout-early-status-propagation.sql` | `checkout_booking`, `checkout_booking_room`, and `cancel_booking_room` now promote `bookings.status` to `checked_out_early` when any room departed early; `fn_stamp_booking_timestamps` stamps `checked_out_at` on both `checked_out` and `checked_out_early`; frontend `DB_TO_BOOKING_STATUS` maps `checked_out_early → "Checked Out"` | ✅ Applied |
| 2026-06-08 | `2026-06-08-drop-cleaning-checkout-frees-room.sql` | The three checkout RPCs (`checkout_booking`, `checkout_booking_room`, `cancel_booking_room`) now set `rooms.status = 'available'` (was `'cleaning'`); existing cleaning/maintenance rooms backfilled to available | ✅ Applied |
| 2026-06-08 | `2026-06-08-enforce-override-admin.sql` | Adds BEFORE INSERT/UPDATE trigger `trg_enforce_override_is_admin` (+ `fn_enforce_override_is_admin`) on `bookings`: rejects an `override_checkout` flip unless the caller is admin (`profiles.role`), and stamps `override_by`/`override_at` server-side. Service-role / no-token contexts exempt | ✅ Applied |
| 2026-06-09 | `2026-06-09-no-show-feature.sql` | Adds `no_show` `booking_status` value + `mark_booking_no_show(uuid)` RPC: flips a confirmed booking and its rooms to `no_show`, keeps amount paid (deposit forfeited), waives remaining balance via `additional_discount` | ✅ Applied |
| 2026-06-09 | `2026-06-09-no-show-exclude-from-analytics.sql` | `room_analytics_by_room` and `room_occupancy_trend` now filter `status NOT IN ('cancelled','no_show')` so no-shows no longer inflate occupancy or room revenue | ✅ Applied |
| 2026-06-09 | `2026-06-09-bookings-delete-admin-only.sql` | Adds SECURITY DEFINER `is_admin()` helper; restricts direct DELETE on `bookings` + `booking_rooms` to admins (replaces the open authenticated-delete policies). INSERT/SELECT/UPDATE unchanged | ✅ Applied |

| 2026-06-09 | `2026-06-09-rls-delete-admin-only.sql` | Restricts direct DELETE on `bookings` and `booking_rooms` to admins; adds `is_admin()` helper (SECURITY DEFINER) | ✅ Applied |
| 2026-08-14 | `2026-08-14-checkout-balance-guard.sql` | `assert_checkout_allowed` server-side balance guard (fail-closed on NULL auth.uid); wired into both checkout RPCs | ✅ Applied (guard placement partially superseded 08-15) |
| 2026-08-15 | `2026-08-15-checkout-guard-after-discount.sql` | Guard moved AFTER step 3.6 in `checkout_booking` — a discount up to the balance clears it (deliberate, see Known Behaviour) | ✅ Applied |
| 2026-08-16 | `2026-08-16-central-fund-payment-trigger.sql` | Central fund: `fn_sync_account_transactions` resolves the is_spendable account for ALL payment-driven rows (method is descriptive only) | ✅ Applied |
| 2026-08-17 | `2026-08-17-derive-nights-in-create-booking.sql` | `create_booking_with_rooms` derives nights from dates server-side; client 'nights' ignored; span guard (BK-1400 underbilling backstop) | ✅ Applied |
| 2026-08-17 | `2026-08-17-per-room-checkout-guard-scope.sql` | `assert_checkout_allowed` gains p_booking_room_id: intermediate rooms of a staged stay pass, LAST room fully guarded (BK-1373) | ✅ Applied |
| 2026-08-18 | `2026-08-18-assistant-query-views.sql` | Nine rule-encoding v_* views + NOLOGIN roles assistant_ro / assistant_staff_ro (grants = the assistant query boundary) | ✅ Applied |
| 2026-08-19 | `2026-08-19-rate-periods.sql` | `rate_periods` (seasonal rates; per-category EXCLUDE over inclusive daterange, active rows only; FK LOCKS category slugs) | ✅ Applied |
| 2026-08-19 | `2026-08-19-sms-log.sql` | `sms_log` (booking confirmation SMS outcomes; service-role writes only) | ✅ Applied |
| 2026-08-19 | `2026-08-19-sms-one-sent-per-booking.sql` | Partial unique index `sms_log_one_sent_per_booking` — ONE 'sent' row per booking, DB-level backstop for the route's already_sent check | ✅ Applied |
| 2026-08-20 | `2026-08-20-apply-booking-room-changes.sql` | `apply_booking_room_changes` — edit-flow boundary: atomic overlap guard (completed statuses + COALESCE(actual)), server-derived nights (fact-first recompute), total + status re-sync | ✅ Applied |
| 2026-08-20 | `2026-08-20-checkout-dhaka-clamp.sql` | Both checkout RPCs clamp actual_checkout_date to [check_in, Dhaka-local today] — `(now() AT TIME ZONE 'Asia/Dhaka')::date`, never UTC current_date | ✅ Applied |
| 2026-08-20 | `2026-08-20-rls-hardening.sql` | Staff-token write surface closed: payments/refunds UPDATE, day_closes INSERT, expense_categories writes, guests DELETE → admin-only; anon grants revoked; TRUNCATE/TRIGGER/REFERENCES revoked from authenticated | ✅ Applied |
| 2026-08-20 | `2026-08-20-negative-balance-trigger.sql` | `trg_assert_no_negative_balance` BEFORE INSERT on account_transactions — no account balance may go negative (fail-closed, view-identical sum, per-account FOR UPDATE serialization) | ✅ Applied |
| 2026-08-20 | `2026-08-20-rls-hardening-category-tables.sql` | expense_items + revenue_categories writes → admin-only (same pattern); duplicate SELECT-policy cleanup incl. the first block's expense_categories duplicate | ✅ Applied |
| 2026-08-20 | `2026-08-20-deny-refund-zero-row-guard.sql` | deny_refund raises on zero-row UPDATE (RLS-silent-write class, reference implementation); SECURITY INVOKER kept — UI gates refund decisions admin-only | ✅ Applied |
| 2026-08-20 | `2026-08-20-cancel-room-checkout-guard.sql` | cancel_booking_room early-departure branch: balance guard (per-room scope) + check_out_date stomp removed + Dhaka clamp (BK-1425 walkout door 1) | ✅ Applied |
| 2026-08-20 | `2026-08-20-checkout-status-trigger.sql` | trg_guard_checkout_status: active→checked_out(_early) requires due ≤ 0 or override_checkout (door 4 backstop; override-only bypass) | ✅ Applied |
| 2026-09-05 | `2026-09-05-add-room-rejoin.sql` | uq_booking_room → excl_booking_rooms_active_overlap (GiST, status-scoped; rejoin + split stays allowed, concurrency window closed); add_room_to_booking derives nights + span guard + informative error | ✅ Applied |
| 2026-08-26 | `2026-08-26-checkout-guard-after-recompute.sql` | assert_checkout_allowed runs AFTER update_booking_total in all three checkout doors (BK-1575 false block; deductions now clear the guard like discounts) | ✅ Applied |
| 2026-09-24 | `2026-09-24-deny-refund-pre-adjusted-guard.sql` | deny_refund RAISES for pre_adjusted (auto-overpayment) refunds — negative payment written at creation makes deny a phantom cash outflow; disburse or extra-charge instead. UPDATE row-count guard added (BK-1820 finding 3) | ✅ Applied |
| 2026-09-25 | `2026-09-25-status-at-birth-guard.sql` | create_booking_with_rooms + add_room_to_booking reject checked_in with future (Dhaka) check-in — no booking born Checked In for a stay not started (BK-1915); back-dated check-ins allowed | ✅ Applied |
| 2026-09-27 | `2026-09-27-update-booking-total-row-lock.sql` | update_booking_total takes FOR UPDATE on the bookings row before summing — closes the parallel-recompute race that stored a short total (BK-1928); protects all callers | ✅ Applied |
| 2026-10-05 | `2026-10-05-reopen-day-close.sql` | reopen_latest_day_close (admin-only, latest-only, restores carried-forward rows, reason to activity_log) + day_closes DELETE policy — undo path for accidental day closes | ✅ Applied |
| 2026-10-16 | `2026-10-16-checkin-per-room-date-guard.sql` | All three check-in RPCs: per-row Dhaka date guard (BK-2118 — booking-level cascade flipped future-dated rooms); atomic RPC returns counts + skipped list, derives booking status, sets flipped rooms occupied | ✅ Applied |
| 2026-12-06 | `2026-12-06-function-acl-lockdown.sql` | Schema-wide REVOKE EXECUTE FROM PUBLIC/anon + explicit grants + default-privilege revoke (audit findings 1/2/9) | ✅ Applied |
| 2026-12-07 | `2026-12-07-security-followups.sql` | search_path pins, v_* view grant revoke, profiles INSERT role guard, reopen auth.role() gate, account_balances write revoke (findings 3/4/7 + 2-hardening) | ✅ Applied |
| 2026-12-16 | `2026-12-16-public-rpc-anon-grants.sql` | Re-grants anon EXECUTE on check_public_availability + list_public_categories (deliberate carve-outs from the lockdown) | ✅ Applied |
| 2026-12-29 | `2026-12-29-employee-sales-booked-by.sql` | bookings.booked_by_employee_id (+FK SET NULL, index); create_booking_with_rooms → 10-arg signature with p_booked_by_employee_id (old signature dropped, grants re-issued) — Employee Sales Report attribution | ✅ Applied |
**Key rule:** `2026-05-08-multi-room-enum-prep.sql` must be applied in a **separate SQL Editor session** (new tab) before `2026-05-08-multi-room-foundation.sql`.

---

## 11. Quick Reference — Feature → File to Edit

| Want to change… | Edit… |
|---|---|
| Booking form fields | `app/bookings/BookingsClient.tsx` — form state + form JSX |
| Checkout modal logic | `BookingsClient.tsx` + `FrontDeskClient.tsx` |
| Room status after booking action | `contexts/HotelContext.tsx` + `services/bookingsService.ts` |
| Payment enforcement rules | `contexts/HotelContext.tsx` `recordPayment()` |
| Hotel timing policy | `lib/mockData.ts` `HOTEL_POLICY` |
| Discount display | `BookingsClient.tsx` — billing summary section |
| Employee provisioning | `app/api/employees/provision/route.ts` |
| Document upload/delete | `services/documentsService.ts` |
| Auth / role logic | `contexts/AuthContext.tsx` |
| DB ↔ UI field mapping (rooms) | `services/roomsService.ts` `mapRoom()` |
| Room categories (add/rename/deactivate) | `services/roomCategoriesService.ts` + `app/rooms/RoomsClient.tsx` (Manage Categories modal) |
| Room analytics KPIs / charts | `app/rooms/analytics/RoomAnalyticsClient.tsx` (RPCs via `services/roomAnalyticsService.ts`) |
| DB ↔ UI field mapping (bookings) | `services/bookingsService.ts` `mapBooking()` |
| Account transactions / balances | `services/accountsService.ts` |
| Cashbook UI (ledger, filters) | `app/accounts/cashbook/CashbookClient.tsx` |
| Expense recording + inventory seam | `app/accounts/expense/ExpenseClient.tsx` |
| Revenue / payroll entry | `app/accounts/revenue/` or `app/accounts/payroll/` |
| Loans register (view) | `app/accounts/loans/LoansClient.tsx` |
| Loan entry actions (record received/repay) | `app/accounts/loans/LoanEntryActions.tsx` |
| Inventory items + stock levels | `app/inventory/InventoryClient.tsx` |
| Inventory service (types, CRUD) | `services/inventoryService.ts` |
| Loans service (create, list, repay) | `services/loansService.ts` |
| Pack/base conversion logic | `app/inventory/InventoryClient.tsx` (stockUnit) or `app/accounts/expense/ExpenseClient.tsx` (exInvUnit + toBaseQty) |
| Sidebar navigation | `components/Sidebar.tsx` |
| Supabase client setup | `lib/supabase.ts` (browser) / `lib/supabaseAdmin.ts` (server) |
| AI assistant prompt / auth / streaming | `app/api/assistant/route.ts` |
| AI assistant tools (staff / financial / dynamic SQL) | `app/api/assistant/tools.ts` / `financialTools.ts` / `queryTool.ts` |
| AI assistant chat UI | `app/assistant/AssistantClient.tsx` |
| Monthly Owner Report compute / layout | `app/accounts/monthly-report/[month]/page.tsx` / `MonthlyReportClient.tsx` |
| Rate periods (seasonal rates) | `services/ratePeriodsService.ts` + `app/rooms/rate-calendar/` (prefill in BookingsClient `updateRoom`) |
| Booking SMS (adapter, template, route) | `lib/sms.ts` + `app/api/sms/booking-confirmation/route.ts` |

## Pricing Architecture (updated 2026-06-11 — rev 26)

- `room_categories.price` is the SINGLE SOURCE OF TRUTH for all pricing.
- `rooms.price_per_night` column was DROPPED. Never re-add price to rooms.
- `MockRoom.price` still exists in TypeScript as a placeholder (always 0) for type compatibility — do not read or write it.
- New bookings pull live category price; old bookings/invoices keep their locked amounts (historical accuracy).
- Category slug is the stable FK key in `rooms.category` — never change a slug. Only `name` and `price` are editable (Manage Categories modal in Rooms).
- Category display: rooms store the slug; UI maps slug → `room_categories.name` via catNameMap (exists in both RoomsClient and BookingsClient). Any new UI showing a category must use this map.
- Dropped: `booking_summary` view (stale, single-room era, unused).

---

## Pending / TODO (as of rev 32)

### Accounts — P&L and audit follow-ups
- **P&L live parity verification** (This-month Revenue vs Revenue Report) in the running app — plus, optionally, consider whether the same refund-netting should apply to the Revenue Report for cross-report consistency.
- **Edits not in the Activity Log:** the capture trigger logs `account_transactions` **INSERT only**, not UPDATE — so `editExpense` edits (and `deleteTransaction` voids) aren't recorded. Optional: extend `fn_capture_activity` to log edits (actor + old→new).
- **Minor polish:** the inventory toggle is still rendered (but ignored) in the Expense modal during edit mode; `edited_at`/`edited_by` are stamped but not surfaced as an "edited" indicator on rows.

### Verify live (auth lifecycle + activity log)
- Confirm a deactivated account (Salam) cannot log in; confirm auth email self-heals on the next employee edit; confirm a clean hard-delete of an unreferenced throwaway employee; confirm the Zahid orphan auth-user delete actually ran.
- Activity log: the **manual cash/daybook branch** (`account_transactions` with `booking_payment_id IS NULL`) is the only capture branch not yet exercised live — verify by recording a manual cash entry.

### Known minor issues (non-blocking)
- **Guest-dedup 409:** a `guests` INSERT can hit `guests_email_key` for a returning guest whose email already exists, because matching is on phone, not email. Minor.
- **Profile:** contact email is read-only on `/profile` — optionally make it self-editable.

### Deferred (pre-/post-launch)
- **Test-data cleanup:** wipe transactional/test data to free FK-referenced test employees for true hard-delete and a clean launch slate. Harvest `booking_documents.storage_path` first; do the separate storage-object cleanup (guest-documents + employee-photos + avatars). (See the safe delete order from the schema mapping.)
- **Schema drift backfill:** ~17 live-only objects (incl. `prevent_role_escalation`, the `*_updated_at` triggers + `fn_set_updated_at`, and value CHECK constraints on bookings/employees/profiles/rooms/room_categories) and the live `storage.objects` policies are NOT in tracked SQL — backfill into `sql/` post-launch so the repo matches live.
- **Launch:** Supabase Pro; domain transfer (albatrossresort.com) + fresh public site; soft launch.
- **Post-launch hardening:** middleware/SSR auth; add `WITH CHECK` to the `profiles` UPDATE policy (defense-in-depth alongside `trg_prevent_role_escalation`); audit all `auth.users`-referencing FK `ON DELETE` rules (enables true hard-delete of referenced staff); orphan-avatar cleanup.
