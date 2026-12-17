This file loads automatically when Claude works under `supabase/`. It holds the database-layer knowledge moved out of the root `CLAUDE.md` during the 2026-12-16 context-optimization pass — API routes, full schema, full RLS state, and a complete migration reference. It does not replace the root file's non-negotiable change constraints (see root `CLAUDE.md` §16) — those still apply everywhere, including here.

**Migration discipline reminder (applies to all work in this directory):** writing a migration `.sql` file is this agent's job; *running* it against the live Supabase project is done manually by the project owner. A file existing in `supabase/migrations/` is never evidence it has been applied. Never delete, rename, renumber, or rewrite an existing migration file, applied or not. Never consolidate migrations. Always add a new, next-numbered file for any new change.

---

## API Routes & Background Jobs

| Route | Method | Auth | Purpose | Notes |
|---|---|---|---|---|
| `/api/cron/auto-clock-out` | GET | `CRON_SECRET` bearer token (**skipped if unset**) | Force-closes any attendance row still `'Checked In'` past its shift's cutoff | Service-role client; trigger/schedule mechanism not found in-repo; unverified whether `CRON_SECRET` is set live |
| `/api/send-leave-email` | POST | Session check + `role in (Admin, HR, OPS_HR)` guard, 401/403 otherwise | Sends a leave-approval/rejection email via `nodemailer` | Correctly auth-guarded since 2026-10-06 (verified via git history) — `SMTP_PASSWORD` is env-sourced, not hardcoded. An earlier version of this document wrongly claimed this route was unauthenticated; that was a documentation error, not a drifted-since-fixed item. |

**Server Actions** (not HTTP routes, but equivalent "callable from anywhere with a session" surface since there is no server-side middleware — see root `CLAUDE.md` §12):
- `app/actions/employees.ts` — `createEmployeeAction`, `updateEmployeeAction` both call `assertCallerIsAdminOrHR()` first, using the cookie-based session client, before touching the service-role client — **the correct, reference pattern**. `deleteEmployeeAction` delegates to the `delete_employee()` RPC, which re-checks Admin/HR server-side — also correct.
- `app/actions/marketing.ts` — `submitMarketingDailyReport`, `getMarketingDailyReports`, `updateMarketingDailyReport` (dead code, never called), `deleteMarketingDailyReport`, `getInterviewScreeningBreakdown`, `getIstYesterday`. **None of these check who is calling — confirmed, NOT fixed.**
- `app/actions/payroll.ts` — `updatePayrollExtraFields`, `getEmployeeBankName`, `getEmployeeProfileFields`. Same gap: service-role key, zero caller-authorization check. `getEmployeeBankName` bypasses `employee_private`'s RLS for anyone who knows a UID. **Confirmed, NOT fixed.**

The fix pattern already exists and is proven correct (`assertCallerIsAdminOrHR()` in `app/actions/employees.ts`); applying it to `marketing.ts`/`payroll.ts` has been offered previously but not yet authorized — do not apply it without explicit go-ahead, consistent with root `CLAUDE.md` §16's "explain first, narrow scope" convention.

---

## Database Schema

| Table | Key columns | Notes |
|---|---|---|
| `profiles` | `id` (= `auth.users.id`), `full_name`, `email`, `role`, `status`, `job_role`, `employee_id`, `designation`, `department`, `phone`, `timezone`, `notifications_*`, `shift_id` (FK to `shifts`, migration 35), `probation_end_date` (migration 59), `el_balance`, `cl_balance`, `cl_fy_year` (migration 53), `inactive_since` (migration 38) | One row per Auth user, via `handle_new_user()` trigger. Privileged fields write-protected by `protect_profile_fields()` trigger — only `service_role`/Admin/HR can change them. Old `el_opening_balance`/`cl_opening_balance` (migration 51) dropped in migration 58 — stale if referenced anywhere. |
| `shifts` | `id`, `name`, `start_time`, `late_after_time`, `shift_end_time`, `auto_clockout_cutoff_time`, `cutoff_is_next_day`, `saturday_clockout_cutoff_time`, `half_day_threshold_seconds`, `has_early_absent_trigger` + `early_absent_before_hour`, `week_off_rule`, `week_off_affects_rules`, `sort_order` | Added migration 35. Single source of truth for cutoff/late/absent/half-day/week-off rules — see `lib/CLAUDE.md`. Four rows seeded (Night, Immigration, Mid, Evening). SELECT `using(true)`; only `service_role` can write. |
| `employee_private` | `id` (FK `profiles`), `aadhar`, `pan`, `bank_account_name`, `bank_details`, `bank_name` | Split out of `profiles` (migration 14) because `profiles_select` is `using(true)`. |
| `attendance` | `user_id`, `date`, `check_in_time`, `check_out_time` (plain `timestamp`, IST wall-clock), `status`, `working_seconds`, `is_late`, `is_half_day`, `is_edited`, `leave_request_id` (FK `leave_requests`, migration 52) | `unique(user_id, date)`. **No `created_at`/`updated_at` column.** `status` can be `'Earned Leave'`/`'Casual Leave'` since migration 52; `clock_in()` fixed (migration 61) to allow real clock-in over such a row. |
| `leave_requests` | `user_id`, `leave_type`, `start_date`, `end_date`, `days`, `reason`, `status`, `applied_on`, `leave_category` (migration 51), `paid_days`, `lop_days` (migration 53), `counted_in_opening_balance` (migration 51, historical marker only), `created_via_attendance` (migration 52) | See `lib/CLAUDE.md` for the full EL/CL model. |
| `monthly_leave_credits` | `user_id`, `year`, `month` | Added migration 53. Guards against double-crediting the same month (migration 56 fixed a race here). |
| `salary_structures` | `user_id` (PK), `gross_salary`, `travel_allowance`, `other_deductions`, `other_allowances` | One row per employee. |
| `payrolls` | `user_id`, `month`, `year`, full earnings/deductions breakdown, `days_worked` | `unique(user_id, year, month)`. Write-only via `generate_payroll()` RPC. `days_worked` was `integer` (migration 1); migration 62 (written 2026-12-16) widens it to `numeric` — **run-status against the live database not confirmed, see Migration Reference below.** |
| `announcements` | `title`, `body`, `author`, `pinned`, `archived` | |
| `documents` | `name`, `type`, `size`, `status`, `scope` (`'personal'|'company'`), `uploaded_by`, `storage_path` | Metadata only — files live in the `documents` Storage bucket. |
| `notifications` | `user_id`, `message`, `type`, `read` | |
| `audit_logs` | `actor_uid`, `action`, `target`, `details` | Write-only via `log_audit()`/`generate_payroll()`/`delete_employee()` RPCs. |
| `sales` | `candidate_name`, `date`, `contact_number`, `email`, `visa_status`, `job_role`, `experience`, `location`, `internal_name`, `linkedin_url`, `feedback`, `status`, `created_by` | Feeds Operations/Departments-Sales UI. |
| `marketing` | `candidate_name`, `date`, `company_name`, `link`, `created_by`, `created_by_name` | See `lib/CLAUDE.md` for import/dedup logic. |
| `interview_screening_entries` | `section`, `entry_date` (free text, no year), `candidate`, `client`, `stage`, `recruiter`, `remarks`, `created_by` | Derived columns `entry_date_sort`/`entry_date_value` added by a later migration (confirm against migration 19 if touching date-sort logic). |
| `interview_screening_remarks` | `row_sig` (PK, `date\|candidate\|client`), `section`, `remark` | Overlay for rows that live only in the original read-only Google Sheet. |
| `candidates` | `full_name`, `phone`, `marketing_email`/`marketing_password`, `linkedin_email`/`linkedin_password`, `technology`, `visa_status`, `status`, `notes`, `assigned_to`, `created_by` | Passwords stored as plain text, **deliberately** — shared account credentials, not login secrets (documented in migration 13). |
| `marketing_daily_reports` | `user_id`, `user_name`, `report_date`, `no_of_candidates`, `applications`, `rtr_submissions`, `rtr_names`, `screenings`, `interviews`, `candidate_breakdown` (jsonb), `created_at` | **⚠️ No `CREATE TABLE` in any tracked migration** — created directly against the live DB outside version control. RLS enabled (verified via rejected anon insert), exact policy text not re-extracted. A fresh clone + clean migration run would NOT recreate this table. |

**`sales`/`marketing` `created_by` legacy quirk:** `MarketingClient.tsx`'s ownership filter also matches `created_by_name`/`candidate_name` against the viewer's own name, because some historically-Excel-imported rows have `created_by` pointing at the importing admin, not the actual rep. Migration `00000000000008_backfill_created_by.sql` partially fixed this (unambiguous single-name matches only); the UI fallback was kept since the backfill didn't catch every case.

---

## Row-Level Security — Full Verified State

**Legend:** 🟢 correctly scoped and verified · 🟡 intentionally open (directory-style data, judged low-risk) · 🔴 confirmed gap, not fixed · ✅ fixed

| Table | SELECT policy (current) | Assessment |
|---|---|---|
| `profiles` | `using(true)` | 🟡 Intentional — directory data; sensitive fields split into `employee_private`. |
| `employee_private` | `id = auth.uid() OR is_admin_or_hr()` | 🟢 |
| `attendance` | `user_id = auth.uid() OR is_admin_or_hr()` | ✅ Fixed, migration 23. Was `using(true)`. Team-Lead deliberately **not** exempted. |
| `leave_requests` | SELECT: `user_id = auth.uid() OR is_admin_or_hr()` (migration 23). INSERT (migration 59): `is_admin_or_hr() OR (user_id = auth.uid() AND probation_end_date is null or in the past)` | 🟢 Probation clause only blocks self-submission; HR unaffected. |
| `salary_structures` | `user_id = auth.uid() OR is_admin_or_hr()` | 🟢 |
| `payrolls` | `user_id = auth.uid() OR is_admin_or_hr()` | 🟢 (writes RPC-gated only) |
| `announcements` | `using(true)` | 🟡 Intentional. |
| `documents` (table) | `uploaded_by = auth.uid() OR scope = 'company' OR is_admin_or_hr()` | ✅ Fixed, migration 25, confirmed run live 2026-12-11. |
| `documents` (Storage bucket) | `bucket_id = 'documents' AND ((storage.foldername(name))[2] = auth.uid()::text OR (storage.foldername(name))[1] = 'company' OR is_admin_or_hr())` | ✅ Fixed, same migration. |
| `notifications` | `user_id = auth.uid() OR is_admin_or_hr()` | 🟢 |
| `audit_logs` | `is_admin()` only | 🟢 |
| `sales` | `created_by = auth.uid() OR is_admin_or_hr() OR current_role_name()='SALES'` | 🟢 |
| `marketing` | `created_by = auth.uid() OR is_admin_or_hr() OR current_role_name()='MARKETING'` | 🟢 at RLS layer; UI additionally exempts Marketing Team-Lead, deliberately not HR. |
| `interview_screening_entries` | `using(true)` SELECT; INSERT/UPDATE/DELETE scoped to creator or Admin/Marketing-Team-Lead | 🟢 as intended, but **has drifted live before** (migration 20 restored it after an un-tracked live change) — re-verify live if anything looks wrong here. |
| `interview_screening_remarks` | `using(true)` SELECT/INSERT/UPDATE; delete Admin/HR only | 🟡 Intentional. |
| `candidates` | `assigned_to = auth.uid() OR is_admin_or_hr() OR is_marketing_team_lead()` | 🟢 |
| `marketing_daily_reports` | RLS enabled, exact policy text not re-extracted | 🟡 Real exposure is the unprotected Server Actions (above), not this policy. |

**Storage policies** (`storage.objects`, bucket `documents`, migration 3): bucket private; INSERT/UPDATE/DELETE check `(storage.foldername(name))[2] = auth.uid()::text OR is_admin_or_hr()`; SELECT now scoped per the fix above.

**Known helper functions** (`SECURITY DEFINER`, callable from RLS policies): `is_admin()`, `is_admin_or_hr()` (`role in ('Admin','HR','OPS_HR')`), `is_admin_or_full_hr()` (excludes OPS_HR, used for attendance edit rights, migration 18), `is_marketing_team_lead()`, `has_marketing_teamlead_override()` (single hardcoded UID exception, see root `CLAUDE.md` §7 and `lib/marketingTeamLeadAccess.ts`), `current_role_name()`/`current_designation()`/`current_job_role()`.

---

## Migration Reference (complete file list, with purpose and confirmed run-status)

**Status legend:** **Confirmed applied** = explicitly verified against the live database in a past session, or covered by the project owner's blanket confirmation on 2026-12-16 that every migration through 62 has been run. All 63 files are now **Confirmed applied** on that basis — this supersedes the earlier per-migration "Unknown"/"Presumed applied" labels this table used before that confirmation. The specific evidence previously recorded for individual migrations (live DevTools reproduction, RPC probing, root-caused live bugs, etc.) is preserved alongside the blanket confirmation below, not discarded, since it's independently useful context.

| # | Filename | Purpose (from filename + documented detail) | Status |
|---|---|---|---|
| 1 | `00000000000001_initial_schema.sql` | Initial schema: `profiles`, `attendance`, `leave_requests`, `payrolls`, `documents`, etc. | **Confirmed applied** |
| 2 | `00000000000002_rls_and_security.sql` | RLS policies + security functions, incl. `generate_payroll()` | **Confirmed applied** |
| 3 | `00000000000003_storage_policies.sql` | Storage bucket policies for `documents` | **Confirmed applied** |
| 4 | `00000000000004_fix_privileged_trigger_check.sql` | Fix to `protect_profile_fields()` trigger check | **Confirmed applied** |
| 5 | `00000000000005_allow_self_statutory_edit.sql` | Allows self-edit of statutory fields | **Confirmed applied** |
| 6 | `00000000000006_fix_delete_employee.sql` | Fix to `delete_employee()` RPC | **Confirmed applied** |
| 7 | `00000000000007_marketing_teamlead_rls.sql` | Marketing Team-Lead RLS | **Confirmed applied** |
| 8 | `00000000000008_backfill_created_by.sql` | One-time backfill of `created_by` for unambiguous single-name matches | **Confirmed applied** — one-time backfill, known partial-coverage limitation (UI fallback kept for the rest) |
| 9 | `00000000000009_interview_screening.sql` | Interview & Screening tables | **Confirmed applied** |
| 10 | `00000000000010_entry_owner_trigger.sql` | Owner trigger for Interview & Screening entries | **Confirmed applied** |
| 11 | `00000000000011_enable_realtime.sql` | Enables Realtime on relevant tables | **Confirmed applied** |
| 12 | `00000000000012_candidates.sql` | Candidates table | **Confirmed applied** |
| 13 | `00000000000013_candidate_sheet_fields.sql` | Candidate sheet fields (incl. plain-text password fields, documented rationale) | **Confirmed applied** |
| 14 | `00000000000014_split_employee_private.sql` | Splits `employee_private` out of `profiles` | **Confirmed applied** |
| 15 | `00000000000015_attendance_local_wallclock.sql` | Attendance local wall-clock handling (one-shot, non-idempotent data rewrite) | **Confirmed applied** |
| 15 | `00000000000015_yudhisthir_marketing_teamlead_override.sql` | Named individual Marketing-Team-Lead override (documented, named UID) | **Confirmed applied** |
| 16 | `00000000000016_attendance_calendar_date.sql` | Attendance calendar-date logic | **Confirmed applied.** **Discrepancy still flagged** — migration's own comment says offset logic was removed, but current `lib/attendance.ts` still has a narrower version of it; not resolved which is stale |
| 17 | `00000000000017_add_bank_name_to_employee_private.sql` | Adds `bank_name` column | **Confirmed applied** |
| 18 | `00000000000018_restrict_ops_hr_attendance_edit.sql` | Restricts OPS_HR to view-only attendance edit rights | **Confirmed applied** |
| 19 | `00000000000019_interview_screening_date_sort.sql` | Date-sort support for Interview & Screening | **Confirmed applied** |
| 20 | `00000000000020_fix_interview_screening_select_visibility.sql` | Restored Interview & Screening visibility after live drift | **Confirmed applied** — explicitly documented as restoring a live-drifted policy |
| 21 | `00000000000021_interview_screening_edit_delete_scope.sql` | Scopes edit/delete on Interview & Screening | **Confirmed applied** |
| 22 | `00000000000022_marketing_daily_reports_rtr_names.sql` | Adds `rtr_names` to `marketing_daily_reports` | **Confirmed applied** (note: `marketing_daily_reports` itself has no tracked `CREATE TABLE` — see schema note above; that table's base structure predates and sits outside the migration history entirely) |
| 23 | `00000000000023_restrict_attendance_leave_select.sql` | Narrows `attendance`/`leave_requests` SELECT from `using(true)` | **Confirmed applied** — reproduced and verified via DevTools |
| 24 | `00000000000024_fix_candidates_select_assigned_to.sql` | Narrows `candidates` SELECT | **Confirmed applied** |
| 25 | `00000000000025_restrict_documents_select.sql` | Narrows `documents` table + bucket SELECT | **Confirmed applied** — user explicitly stated "I ran it" (2026-12-11) |
| 26 | `00000000000026_reapply_ops_hr_attendance_edit_restriction.sql` | Re-applies the migration-18 restriction (implies it needed reapplying once) | **Confirmed applied** |
| 27 | `00000000000027_employee_avatars.sql` | Employee avatars feature | **Confirmed applied** |
| 28 | `00000000000028_avatars_bucket_limits.sql` | Avatar bucket size/type limits | **Confirmed applied** |
| 29 | `00000000000029_employee_linkedin_url.sql` | Adds LinkedIn URL field | **Confirmed applied** |
| 30 | `00000000000030_avatar_thumbnails.sql` | Avatar thumbnail generation | **Confirmed applied** |
| 31 | `00000000000031_candidates_placed_status.sql` | Adds "Placed" status to candidates | **Confirmed applied** |
| 32 | `00000000000032_attendance_holiday_status.sql` | Holiday-aware attendance status | **Confirmed applied** |
| 33 | `00000000000033_server_side_clock_in_out.sql` | Moves clock-in/out to server-authoritative RPCs | **Confirmed applied** |
| 34 | `00000000000034_restrict_attendance_direct_writes.sql` | Restricts direct writes to `attendance` (forces RPC usage) | **Confirmed applied** |
| 35 | `00000000000035_attendance_shifts.sql` | Introduces the `shifts` table | **Confirmed applied** — 4 shifts seeded, current live system |
| 36 | `00000000000036_immigration_last_saturday_weekoff.sql` | Fixes "4th Saturday ≠ last Saturday" date-math bug | **Confirmed applied** |
| 37 | `00000000000037_evening_shift.sql` | Adds Evening Shift | **Confirmed applied** — one of the 4 currently-seeded shifts |
| 38 | `00000000000038_inactive_since.sql` | Adds `inactive_since` tracking | **Confirmed applied** |
| 39 | `00000000000039_fix_protect_profile_fields_dangling_columns.sql` | Fixes dangling columns in the profile-protection trigger | **Confirmed applied** |
| 40 | `00000000000040_sales_leads_module.sql` | Sales Leads module | **Confirmed applied** |
| 41 | `00000000000041_sales_master_leads_split.sql` | Splits sales leads into master/detail tables | **Confirmed applied**, later superseded by migration 45 (consolidated back into one table) |
| 42 | `00000000000042_fix_sales_leads_import_date.sql` | Fixes sales leads import date handling | **Confirmed applied** |
| 43 | `00000000000043_marketing_manager_access.sql` | Marketing manager access | **Confirmed applied** |
| 44 | `00000000000044_fix_marketing_select_timeout.sql` | Query-timeout fix for marketing SELECT | **Confirmed applied** |
| 45 | `00000000000045_sales_single_table_consolidation.sql` | Consolidates sales leads back into one table | **Confirmed applied** — current live structure (`sales` table) |
| 46 | `00000000000046_sales_leads_assigned_at.sql` | Adds `assigned_at` to sales leads | **Confirmed applied** |
| 47 | `00000000000047_fix_sales_select_timeout.sql` | Another sales query-timeout fix | **Confirmed applied** |
| 48 | `00000000000048_sales_leads_employee_self_add.sql` | Allows employee self-add to sales leads | **Confirmed applied** |
| 49 | `00000000000049_profiles_branch.sql` | Adds a `branch` concept to `profiles` | **Confirmed applied** |
| 50 | `00000000000050_fix_sales_lead_status_history_trigger.sql` | Fixes sales-lead status-history trigger | **Confirmed applied** |
| 51 | `00000000000051_leave_el_cl_split.sql` | Splits leave into EL/CL categories, one-time opening balance | **Confirmed applied**, later superseded by migration 53 (opening-balance columns dropped in migration 58) |
| 52 | `00000000000052_attendance_leave_link.sql` | Links approved leave to `attendance` rows (`leave_request_id`) | **Confirmed applied** — current live behavior, and the direct cause of two later confirmed bugs (migrations 60, 61) |
| 53 | `00000000000053_el_cl_running_balance.sql` | Running EL/CL balance model + `leave_requests_balance_trigger` | **Confirmed applied** — current live model |
| 54 | `00000000000054_grant_get_leave_balances.sql` | Fixes a grant that blocked `get_leave_balances()` for non-admins | **Confirmed applied** — verified against live data |
| 55 | `00000000000055_fix_leave_balance_guard.sql` | Fixes a balance-guard bug allowing negative balances under a specific sequence | **Confirmed applied** |
| 56 | `00000000000056_fix_monthly_credit_race.sql` | Fixes a monthly-credit race condition | **Confirmed applied** |
| 57 | `00000000000057_no_credit_in_joining_month.sql` | Stops crediting an employee's own joining month | **Confirmed applied** |
| 58 | `00000000000058_drop_el_cl_opening_balance.sql` | Drops now-dead `el_opening_balance`/`cl_opening_balance` columns | **Confirmed applied** — part of the same fix sequence as 54–57 |
| 59 | `00000000000059_probation_management.sql` | Adds `probation_end_date`, RLS probation gate on self-submitted leave | **Confirmed applied** — current live behavior |
| 60 | `00000000000060_clock_out_already_closed_flag.sql` | Adds `clock_out_v2()` wrapper with `already_closed` flag | **Confirmed applied** — live-probed with a dummy UUID, response shape matched |
| 61 | `00000000000061_allow_clockin_over_leave_record.sql` | Allows real clock-in on top of a leave-stub attendance row | **Confirmed applied** — root-caused and fixed for a specific real case (Rohit Khundia) |
| 62 | `00000000000062_payrolls_days_worked_numeric.sql` | Widens `payrolls.days_worked` from `integer` to `numeric` | **Confirmed applied** — project owner confirmed 2026-12-16 that every migration through 62 has been run; decimal `days_worked` values can now be expected to persist correctly |

**Status note (2026-12-16):** all 63 migration files above are now **Confirmed applied**, per the project owner's explicit blanket confirmation that every migration has been run against the live database. Before this confirmation, many rows carried "Unknown" or "Presumed applied" — those softer labels have been replaced here, but the original per-migration evidence (DevTools reproduction, live RPC probing, root-caused bug fixes, etc.) is preserved in each row's notes rather than discarded, since it remains useful context for *why* a given migration was written, independent of its now-settled run-status. If a *new* migration is added after this one, it starts with no run-status assumption and should be tracked the same cautious way (see root `CLAUDE.md` §16) until independently confirmed.

---

*This file was created 2026-12-16 as part of a context-optimization pass that moved detail out of the root `CLAUDE.md`. See root `CLAUDE.md` for the pointer back to this file, and `.claude/skills/erp-history/SKILL.md` for historical incidents and the full known-issues ledger.*
