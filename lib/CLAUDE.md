This file loads automatically when Claude works under `lib/`. It holds the critical business-logic knowledge moved out of the root `CLAUDE.md` during the 2026-12-16 context-optimization pass. It does not replace the root file's non-negotiable change constraints (see root `CLAUDE.md` §16) — those still apply here: explain before implementing, scope narrowly, verify against the live database, never take destructive action unilaterally.

---

## Attendance & Shift Management — `lib/attendance.ts`

All attendance timestamps are intentionally pinned to **India Standard Time (`Asia/Kolkata`, fixed UTC+5:30, no DST)**, regardless of the employee's device timezone (see `IST_TIME_ZONE` constant). This protects against **timezone misconfiguration**, not against a device's **absolute clock being wrong** — `new Date()` still reads the device's actual clock before IST-formatting is applied. Attendance timestamps have **no server-stamped reference** to cross-check against (no `created_at` column on `attendance` at all).

**⚠️ Superseded design note:** a two-shift-policy table (hardcoded Regular-vs-Immigration if/else, keyed off `role`/`designation`, inside client-side `checkIn()`/`checkOut()`) describes the **pre-migration-33 system**. It has since been replaced end-to-end by a server-authoritative, table-driven shift system. The old client-side `checkIn()`/`checkOut()` functions still exist in this file but are **dead-in-practice fallbacks** — every real clock-in/out goes through the RPCs below.

**Current system — `shifts` table + `clock_in()`/`clock_out()` RPCs (migrations 33–37, 60, 61):**
- Every employee has `profiles.shift_id` → a `shifts` table row (migration 35) that is the single source of truth for cutoff times, late/absent/half-day thresholds, and week-off pattern — no shift rule is hardcoded in application code. Four shifts seeded: **Night Shift** (7:30 PM–4:30 AM, cutoff 5:00 AM next day, early-absent trigger before 6 AM), **Immigration Shift** (10:00 AM–6:00 PM, cutoff 6:45 PM / 3:30 PM Saturdays, week-off-affects-rules on), **Mid Shift** (2:00 PM–11:00 PM, cutoff 11:30 PM), **Evening Shift** (4:00 PM–1:00 AM, cutoff 1:30 AM next day). A shift can be added/retuned by editing a row — no code deploy needed.
- `clock_in()`/`clock_out()` (`SECURITY DEFINER` Postgres functions, called via `supabase.rpc(...)` from `clockInServerSide()`/`clockOutServerSideV2()`) apply all shift rules generically — one code path for every shift.
- `getLocalDateString()`'s `hour < 6` calendar-day rollback is mirrored inside `clock_in()` itself. **⚠️ Discrepancy, unresolved:** migration `00000000000016_attendance_calendar_date.sql`'s own comment describes *removing* all such offset logic, but the current code still has a narrower version of it. Before touching night-shift date logic, re-read migration 16 side-by-side with the current `getLocalDateString()` to determine which is stale.
- **Migration 60 (`clock_out_v2`):** `clock_out()` is idempotent — calling it again on an already-closed record silently returns the current row, no error. That silence used to reach the UI too (root-caused for Piyush Soni / Sapna Bajpai reports). `clock_out_v2()` wraps the **unmodified** `clock_out()` with a snapshot-before-call check and returns an `already_closed` flag; the client now shows a distinct warning instead of staying silent. Normal path byte-for-byte unchanged.
- **Migration 61:** an approved EL/CL request for *today* pre-writes today's `attendance` row to `status='Casual Leave'`/`'Earned Leave'` on approval. Because `attendance` has `unique(user_id, date)`, an employee who still clocks in used to hit a silent no-op. Root-caused live (Rohit Khundia, half-day CL, Dec 9 2026). Fixed by one new branch in `clock_in()`: if the blocking row is a leave stub with no real check-in yet, perform the real clock-in on top of it, preserving `is_half_day` (OR'd, never cleared) and `leave_request_id` (untouched). Every other conflict case (double-click, HR-set Absent/Half Day/Week Off/Holiday) is untouched. Payroll-neutral — see below.

**Early-leaver penalty:** generic via the shift table — `clock_out()` sets `is_half_day = true` if worked seconds are under that shift's `half_day_threshold_seconds` (5 hours, all currently-seeded shifts), except on a week-off day for a shift with `week_off_affects_rules` on (currently only Immigration Shift).

**`computeWorkedSeconds()`** — always **derived** from `checkInTime`/`checkOutTime` (or `Date.now()` if still checked in), never an incrementing counter.

**Schema drift (confirmed, deliberately left unresolved):** migration 1 declares `check_in_time`/`check_out_time` as `timestamptz`; the **live** columns are actually plain `timestamp`. The app writes/reads them as IST wall-clock strings with no timezone designator (`toLocalTimestamp()`/`parseTimestamp()`) — this only works because the column type and the app's code agree, not because they match migration 1's original intent.

**Auto-clock-out cron** (`app/api/cron/auto-clock-out/route.ts`): `CRON_SECRET`-gated (skipped entirely if unset — unverified whether set live); service-role client; force-closes any `'Checked In'` row past its shift's cutoff. Not verified safe against double-execution race conditions. Trigger/schedule mechanism not found in-repo.

**Monthly Attendance Report:** `getCompanyAttendanceForMonth()` does exactly 3 batched queries (profiles, attendance, leave_requests) and reuses the same day-classification logic (`findApprovedLeaveForDate`, `getDailyLeavePaymentStatus`) as the per-employee view, so they can never disagree. `lib/attendanceMonthlyExport.ts` builds the workbook with `xlsx-js-style`, then `JSZip`-patches real OOXML freeze-pane XML into `sheet1.xml` (`xlsx-js-style` has no API for this). A dual-axis freeze needs three `<selection>` elements (topRight/bottomLeft/bottomRight) — getting this wrong caused a real rendering glitch, since fixed.

---

## Excel Import Pipelines — four independent importers, deliberately not unified

**Marketing Leads** (`lib/marketingExcelImport.ts`) — the most hardened of the four:
- Header-driven (scans up to 25 rows, scores ≥2 recognized fields).
- Classifies every Date cell by original type; never guesses blindly on ambiguous text dates — uses workbook-wide evidence, otherwise reports `ambiguous-date`/`unreadable-date` rejects.
- Detects/repairs the "d/m/y read as m/d/y" corruption pattern, only when it provably restores chronological order.
- **Never** defaults a missing date to "today" — imports with `date = null` instead (deliberate, contrast with Operations below).
- Handles merged Date cells and same-run "block inheritance" (never inherits across a blank-row gap).
- **Duplicate prevention ("Option A"):** fetches the importing employee's own existing `(candidate_name, date, company_name, link)` combos (chunked `.range()`, avoids PostgREST truncation) and skips matches — against the DB and within the same file. **Import-screen-level only, not a DB constraint** — ~8,687 pre-existing live duplicates would block adding one; cleanup explicitly deferred as a separate decision.
- Duplicate key is **Company Name + Link + Candidate Name + Date together** — verified that "Company + Link alone" is too loose (legitimate reapplications).

**Candidates** (`lib/candidatesExcelImport.ts`) — parses positionally (`header: 1`) because the real sheet has two columns both labeled "Password" (Marketing email vs. LinkedIn). Falls back to column 0 = Name when unlabeled, only if ≥2 other headers are recognized and column 0 isn't otherwise claimed.

**Interview & Screening** (`lib/interviewScreeningExcelImport.ts`) — accepts 3 shapes: named "Interview"/"Screening" sheets, a single sheet with side-by-side blocks located by `Date`+`Candidate` header pairs, or a bare 6-column headerless table (caller prompted to choose section). Reads dates as **displayed text**, not underlying value, since real exports show displayed/stored mismatches.

**Operations/Sales** (`lib/operationsExcelImport.ts`) — lighter-weight, different conventions:
- **Does** default a blank date to "today" — the opposite of Marketing's rule, same device-clock/UTC-truncation risk class as elsewhere in this project.
- Has its own narrower duplicate detection (email/contact/name match), implemented independently, not shared code.

No shared importer library exists — **deliberate design**, each sheet's real-world quirks differ enough that a shared abstraction would fight itself.

---

## Recruitment / ATS — `lib/`, not implemented

No resume parsing, no ML/scoring model, no score persistence. "Recruitment" means the **Candidates** tracker (`candidates` table) — a lead/assignment tracker, not an applicant-scoring system.

---

## Leave — `lib/leave.ts`

**Superseded design note:** the old "2 days credited per full month of employment, from a hardcoded August 2026 baseline" model is **gone from the codebase**, not just superseded in spirit — `calculateMonthsEmployed()`'s August-2026-anchor formula no longer exists.

**EL/CL running-balance system (migrations 51, 53–58) — current model:**
- Leave split into `leave_requests.leave_category` (`'Earned Leave'`/`'Casual Leave'`). Each employee has `profiles.el_balance`/`cl_balance` (plain numeric ledgers, not recomputed from history each read).
- **+1 EL and +1 CL credited on the 1st of every month**, tracked per-employee-per-month in `monthly_leave_credits` to prevent double-crediting. All balance math enforced by one database trigger (`leave_requests_balance_trigger`, migration 53) — `lib/leave.ts` only *reads* via `get_leave_balances()`, contains none of the math itself.
- **Casual Leave resets to 0 every financial year (1 April)** — server-side (`ensure_cl_fy_current()`, via `profiles.cl_fy_year`), called on every balance read.
- Fix sequence after migration 53: 54 (grant gap), 55 (balance-guard bug), 56 (monthly-credit race), 57 (joining-month over-credit), 58 (dropped dead opening-balance columns).
- **Partial balance / Leave LOP:** `lib/payroll.ts`'s `calculateEmployeeLopAndLeaves()` applies a **"Sandwich Rule"** (Friday+Monday leave → intervening weekend counted as leave too) and splits a leave into Paid (up to balance) + LOP (the rest) **at approval time**, stored on the same application row (`paid_days`/`lop_days`). Balance is clamped, never goes negative.
- **Attendance ↔ Leave linking (migration 52):** on **approval only**, every covered date gets written onto the matching `attendance` row (`status` + `leave_request_id`). Never touches a day before today; never overwrites a day with real check-in/check-out or a different linked leave. This is the direct cause of the migration-61 Clock In bug (see Attendance section above).
- **Payroll never reads `attendance.status` or `attendance.leave_request_id`** (confirmed by grep — zero matches in `lib/payroll.ts`) — Paid/LOP accounting comes entirely from `leave_requests`.

**Probation Management (migration 59):** `profiles.probation_end_date` = `date_of_joining + 3 months`, set automatically at employee creation; HR can extend. RLS-enforced on `leave_requests_insert` — blocks **self-submitted** applications only while on probation; `is_admin_or_hr()` checked first, so HR can always submit/approve on a probationary employee's behalf. Does not touch balance accrual, attendance, or payroll math.

**IST conversion inconsistency (not confirmed broken, worth normalizing):** `lib/leave.ts`/`lib/payroll.ts` still use `new Date(new Date().toLocaleString("en-US", {timeZone:"Asia/Kolkata"}))` in a few spots (e.g. Sandwich Rule's "today"), less rigorous than the `Intl.DateTimeFormat` approach used elsewhere.

---

## Payroll — `lib/payroll.ts`

**Payroll formula** (`generate_payroll()` SQL RPC in `supabase/`, mirrored client-side in `calculateSalaryBreakup()` for preview only — **the RPC is authoritative**):

```
basic              = gross * 0.5
hra                = gross * 0.2
special_allowance  = max(0, gross - basic - hra - travel_allowance)
total_earnings     = gross + other_allowances + incentives
per_day_salary     = gross / days_in_month
lop_deduction      = per_day_salary * lop_days
total_deductions   = lop_deduction + professional_tax(default 200) + income_tax + provident_fund + other_deductions
net_salary         = total_earnings - total_deductions
```

Writable **only** via `generate_payroll()` (`SECURITY DEFINER`, Admin/HR-gated inside the function) — no direct INSERT/UPDATE RLS policy on `payrolls` at all, so every change is audit-logged. **`generate_payroll()` has no `days_worked` parameter** — only `p_lop_days numeric` feeds the formula. `days_worked` is informational-only, saved separately via `updatePayrollExtraFields()` (`app/actions/payroll.ts`) after the RPC call, and never affects the math above.

**2026-12-16 fix — "Days Worked" decimal 500 error:** `payrolls.days_worked` was `integer` (migration 1); a decimal value (e.g. `21.5`) typed into the Generate Payroll modal threw an uncaught Postgres type error inside the `updatePayrollExtraFields()` Server Action, surfacing as a generic "Server Components render" 500. Fixed by: (1) auto-filling `Days Worked = Days in Month − LOP Days` in `HRPayrollDashboard.tsx` (mirrors the existing LOP Days auto-calc pattern; HR can still type over it manually, same relationship LOP Days already has to its own breakdown fields); (2) `step="0.5"` on the input in `GeneratePayrollModal.tsx`; (3) migration `00000000000062_payrolls_days_worked_numeric.sql` widening the column to `numeric`. **Migration 62's run-status against the live database is unconfirmed — see `supabase/CLAUDE.md`'s Migration Reference before assuming decimal values persist correctly.** Confirmed unaffected by this fix: all salary/LOP/net-pay math, attendance, leave balances — `days_worked` is display-only (`components/payroll/PayslipDocument.tsx`).

---

*This file was created 2026-12-16 as part of a context-optimization pass that moved detail out of the root `CLAUDE.md`. See root `CLAUDE.md` for the pointer back to this file, `supabase/CLAUDE.md` for schema/RLS/migrations, and `.claude/skills/erp-history/SKILL.md` for historical incidents and the full known-issues ledger.*
