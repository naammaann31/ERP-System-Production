---
name: erp-history
description: Vectra ERP project history — chronological timeline from Firebase origins to current state, and the full known-issues/bug-history ledger (what's fixed, what's confirmed broken, what's unresolved). Use when asked about past incidents, why something works the way it does, whether a bug was already found/fixed, or the project's evolution over time.
---

This skill holds the historical/narrative knowledge moved out of the root `CLAUDE.md` during the 2026-12-16 context-optimization pass. It is reference material for past incidents and project evolution — not a place to record new work. New entries should still go here when real milestones happen (per the root file's documentation-maintenance policy), but this file should not become a dumping ground for unstructured updates.

---

## Known Issues, Historical Findings & Their Current Status

| Issue | Status | Evidence | Impact | Safe next step |
|---|---|---|---|---|
| `attendance_select` / `leave_requests_select` open to all authenticated users | **Fixed** | Migration `00000000000023_restrict_attendance_leave_select.sql` | Was: any employee could read everyone's attendance/leave via direct API calls, regardless of role | Verify live that a non-privileged account now gets only its own rows |
| `documents` table SELECT (`using(true)`) + Storage bucket SELECT (no path check) | **Fixed** | Migration `00000000000025_restrict_documents_select.sql` | Was: document metadata for every employee's "personal" files was visible to everyone; chained with the bucket policy, another employee's actual file was downloadable | Confirmed run live by the project owner |
| Unprotected service-role Server Actions (`app/actions/marketing.ts` Daily Report functions, `app/actions/payroll.ts` entirely) | **Confirmed, NOT fixed** | See `supabase/CLAUDE.md` | Any authenticated user — any role — can call these directly to read/write Daily Reports for any employee, or read any employee's bank name/profile fields | Apply `assertCallerIsAdminOrHR()` pattern already proven correct in `app/actions/employees.ts` — not yet authorized |
| `marketing_daily_reports` has no tracked `CREATE TABLE` migration | **Confirmed, NOT fixed** | Grep across all tracked migrations found zero `create table .* marketing_daily_reports` | A fresh environment built from migrations alone would be missing this table; its RLS policies aren't in version control | Write a migration matching the live schema (confirmed via OpenAPI) and recreate current RLS policies, without altering live data |
| Generate Report date mismatch (client-clock-dependent) | **Fixed** | `GenerateReportModal.tsx`, `getIstYesterday()` | Was: report date guessed from device clock, independent of the actual date range reported | — |
| Marketing Leads null-date sort order | **Fixed** | `nullsFirst: false` in `MarketingClient.tsx` | Was: undated imported rows sorted above today's genuinely-dated entries | — |
| Marketing Team-Lead (Asrar Patni) saw an empty Data tab | **Fixed** | `isMarketingTeamLead()` wired into the ownership filter | RLS already permitted full visibility; client-side query wrongly restricted non-Admin viewers | — |
| Marketing import duplicate prevention | **Fixed** ("Option A") | `MarketingClient.tsx`'s `handleFileUpload` | Was: zero duplicate detection; a panicked re-import multiplied data (150 → 450 rows across 3 re-imports) | Left without a DB-level constraint deliberately — 8,687 pre-existing duplicates would block one; cleanup is a separate, un-taken decision |
| Interview & Screening visibility RLS drift | **Fixed**, pattern risk noted | Migration 20 | Live policy had drifted to owner-only, caught only by manually inspecting the Supabase dashboard | Re-verify live if this table's visibility looks wrong again — it has drifted before |
| Attendance discrepancy for a specific employee (Apoorv Giri, Oct 2026) | **Investigated, root cause not provable** | Multi-day progressive check-in drift, consistent with an unsynced device clock | Hours may be understated for several days around Oct 1–2, 2026 | No server-stamped timestamp exists to cross-check — that gap needs solving first if revisited |
| `app/api/send-leave-email/route.ts` "has no authentication" | **Documentation error — never actually true** | Real session + role guard added 2026-10-06, before the 2026-10-09 audit; `SMTP_PASSWORD` is env-sourced | None — no fix needed | — |
| `getLocalDateString()` vs. migration 16's stated intent | **Discrepancy noted, not resolved** | See `lib/CLAUDE.md` | Could affect which calendar day a night-shift employee's attendance is filed under | Side-by-side read of migration 16 vs. current function needed |
| Export XL "Max Rows" PostgREST cap | **Raised, explicitly deferred by the project owner** | `MarketingClient.tsx`'s `handleExport` has no `.range()` | At very high row counts (~160,000 Marketing rows trending), Export XL could silently truncate | Check the live project's PostgREST "Max Rows" setting before relying on Export XL at scale |
| Vercel Hobby-plan limits/ToS | **Raised, not resolved** | Real company data running on a Hobby plan at time of discussion | Possible hard outage at quota ceiling; standing ToS risk | Move to Vercel Pro — a billing decision, not code |
| EL/CL running-balance rebuild bugs (grant gap, balance-guard bug, monthly-credit race, joining-month over-credit) | **Fixed**, four migrations in sequence | Migrations 54–57 | Each found and fixed immediately after migration 53, verified against live data before/after | See `lib/CLAUDE.md` for what each fixed |
| Monthly Attendance Report — dual-axis freeze pane glitch | **Fixed**, after two investigation rounds | See `lib/CLAUDE.md` | Root cause: one `<selection>` element written when dual-axis freeze needs three | Verified by diffing generated XML against genuine Excel's output |
| Interview & Screening search double-escaping | **Confirmed, low severity, deliberately not fixed** | `buildSearchPattern(escapeLike(search))` double-processes vs. Marketing's correct `buildSearchPattern(search)` | Malformed ILIKE pattern possible for `_`, `\`, `%` in search terms | Align with Marketing's call if this file is touched again — deliberately left alone per "do not modify Interview & Screening" instruction at the time |
| `clock_out()` silent no-op on an already-closed record | **Fixed** | Migration 60; `clockOutServerSideV2`; wired into `LiveAttendanceCard.tsx` + `EmployeeAttendanceDashboard.tsx` | Root-caused two real reports (Piyush Soni, Sapna Bajpai, Dec 9 2026) — their requests never reached the server at all, but this separate latent bug (a request that *does* arrive after the cron closed the record) was found and fixed as a result | `clock_out()` itself unmodified; wrapper RPC adds `already_closed` flag |
| `clock_in()` silently did nothing over a leave-stub attendance row | **Fixed** | Migration 61 | Root-caused live (Rohit Khundia, half-day CL, Dec 9 2026) — button did nothing, no error | One new branch in `clock_in()`; every other conflict case untouched; Payroll unaffected |
| "Applied On" column always showed "-" on both Leave screens | **Fixed** | `formatTimestamp()` in `EmployeeLeaveDashboard.tsx`/`HRLeaveDashboard.tsx` | Leftover Firestore `.toDate()` check that a Postgres timestamp string never has — real data was always present | Replaced with real `Date` parsing + IST formatting, `isNaN` guard preserves the "-" fallback for genuinely missing values |
| Payroll "Days Worked" field rejected decimal values (500 error) | **Fixed in code 2026-12-16; migration 62 run-status unconfirmed** | `payrolls.days_worked` was `integer`; `generate_payroll()` never uses it | HR couldn't generate payroll with a half-day Days Worked value without an apparent failure | See `lib/CLAUDE.md` and `supabase/CLAUDE.md`'s Migration Reference |

---

## Project Timeline — From Firebase to Current State

**Origins.** Vectra ERP began on **Firebase/Firestore + Cloud Functions**. That architecture is gone from the live app entirely — no Firebase SDK calls remain anywhere — but traces of its data shapes persist deliberately (e.g. `salesMarketingMap.ts` still shaping a Postgres timestamp as a Firestore-style `{ seconds: ... }` object for old UI code).

**Migrations 1–3: the Postgres foundation.** Initial schema, RLS enabled on every table, private `documents` storage bucket with path-based ownership. Several SELECT policies started as `using(true)` — not yet a known problem, the starting point later migrations narrowed.

**Migrations 4–32: feature buildout + incremental hardening.** Candidates tracker, Interview & Screening tracker, avatars/thumbnails, "Placed" status, holiday-aware attendance. RLS gaps found and closed one at a time as discovered — OPS_HR view-only attendance (18), Interview & Screening visibility fixed after live drift (20), `attendance`/`leave_requests` SELECT narrowed (23), `candidates` SELECT narrowed (24), `documents` SELECT/bucket-SELECT narrowed (25). Established pattern throughout: find a gap, fix exactly that gap, verify live, move on — never a sweeping rewrite.

**Migrations 33–37: attendance goes server-authoritative.** Clock-in/out moved to `clock_in()`/`clock_out()` RPCs. Migration 35 introduced the `shifts` table, replacing a hardcoded if/else with a generic, data-driven config. Migration 36 fixed a real date-math bug (4th Saturday ≠ last Saturday in 5-Saturday months).

**Migrations 38–50: Sales/Operations module evolution.** `inactive_since` tracking, a dedicated Sales Leads module, a split into master/detail tables and later consolidation back into one, marketing-manager access, several query-timeout fixes. **Not deeply re-audited** in this knowledge base — predates the sessions it's otherwise built from.

**Migrations 51–58: the EL/CL leave system rebuilt twice.** First split into EL/CL with a one-time opening balance (51). Replaced by a self-healing running-balance model (53): `el_balance`/`cl_balance`, +1/+1 monthly credit, one database trigger enforcing all the math. Four follow-up fixes in quick succession: missing grant (54), balance-guard edge case (55), monthly-credit race (56), joining-month over-credit (57), dropped dead opening-balance columns (58).

**Migration 52: Attendance and Leave learn about each other.** An approved EL/CL request writes itself onto the covered day's `attendance` row (`status` + `leave_request_id`). This single additive change is also the reason two real bugs surfaced later (migrations 60, 61) — a textbook case of a correct feature creating an untested edge case.

**Migration 59: Probation Management.** 3-month auto-probation window, RLS-blocked self-submitted leave during it; Admin/HR unaffected.

**A prior session's work (2026-12-09 through 2026-12-11):**
- Monthly Attendance Report (register-format Excel, hand-patched freeze pane).
- Piyush Soni / Sapna Bajpai clock-out investigation — resolved via hard log evidence (requests never reached the server); surfaced the separate `clock_out()` silent-no-op bug, fixed as migration 60.
- Rohit Khundia clock-in investigation → migration 61.
- Documents RLS gap (migration 25) confirmed run live.
- "Applied On" column fix.
- `send-leave-email` documentation correction (the claimed vulnerability was never real).

**What was left, as of 2026-12-11:**
- `app/actions/marketing.ts`/`payroll.ts` server-action authorization gap — still open.
- `marketing_daily_reports` still has no tracked migration.
- `getLocalDateString()` vs. migration 16 discrepancy, Interview & Screening search double-escape, Export XL row-cap question, Vercel Hobby-plan question — all undisturbed.

**This session (2026-12-16):**
- Diagnosed and fixed the Payroll "Days Worked" decimal 500 error (see `lib/CLAUDE.md`, `supabase/CLAUDE.md`). Migration 62 written; run-status against the live database unconfirmed.
- A full knowledge-preservation backup was created at `C:\Users\ADMIN\Desktop\ERP context\` (outside this repo) before this context-optimization pass, at the user's explicit request — that folder is untouched by this restructuring and remains a point-in-time snapshot of the pre-optimization root `CLAUDE.md`.
- This context-optimization pass itself: moved detailed domain documentation out of the root `CLAUDE.md` into `lib/CLAUDE.md`, `supabase/CLAUDE.md`, and this skill file, under an explicit authorization boundary that forbids any change to application code, migrations, or Supabase configuration — only documentation/Claude-context files were touched, plus a narrowly-scoped, reversible plugin-disable (see root `CLAUDE.md` §16/§18 maintenance policy, and the final report given at the time of this restructuring for exact scope).
