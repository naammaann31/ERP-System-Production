@AGENTS.md

# Vectra ERP — Project Knowledge Base

**Last audited:** 2026-10-09 (full repository pass); **incrementally updated through 2026-12-11** as specific sections below were touched — see those sections for what changed and when, rather than assuming the whole document was re-verified on the later date. **Restructured 2026-12-16** (context-optimization pass): detailed domain documentation was moved out of this file into `lib/CLAUDE.md`, `supabase/CLAUDE.md`, and `.claude/skills/erp-history/SKILL.md` — see §8 below for the map. No content was deleted in that pass, only relocated; a full pre-restructuring snapshot also exists outside this repo at `C:\Users\ADMIN\Desktop\ERP context\` as a reference/disaster-recovery backup.
**Audit scope:** Full repository inspection (migrations, RLS policies, `app/`, `components/`, `lib/`, `package.json`), plus everything independently verified in prior work sessions against the **live** Supabase project (not just source). Where a claim is based only on source code and not cross-checked against the live database, it is labeled accordingly. This document supersedes `Vectra_ERP_System_Complete_Documentation.txt` and `Vectra_ERP_Data_Flow_Documentation.docx`, which describe a **stale Firebase/Firestore architecture** the project has since migrated away from — do not trust those two files for anything about how the app works today; they are kept only as historical artifacts.

This file documents the project as it exists. It does not propose fixes. Where a problem is noted, it is flagged for a future session to decide on, not silently corrected here.

---

## 1. Project Identity

**Vectra ERP** (`package.json` name: `vectra_crm`) — an internal HR/operations ERP for **Vectra Group / Vectra Staffing LLC**, a staffing/recruiting company. It covers employee records, attendance (with night-shift and morning/immigration-shift rules), leave, payroll, a Marketing lead-tracking + Excel-import pipeline, an Interview & Screening tracker, a Candidates (recruitment) tracker, Sales/Operations lead tracking, documents, announcements, and notifications.

**Verified:** Originally built on Firebase/Firestore + Cloud Functions, then migrated to Next.js + Supabase (Postgres). The migration is **complete** for application code — no live Firebase SDK calls were found anywhere in `app/`, `components/`, or `lib/`. The only remaining trace of Firebase is cosmetic: `salesMarketingMap.ts` still shapes `createdAt` as `{ seconds: ... }` (a Firestore Timestamp-like shape) for backward compatibility with UI code, even though the underlying value is now a Postgres `timestamptz` string.

---

## 2. Quick Start

```bash
npm install
npm run dev     # next dev -H 0.0.0.0  (binds all interfaces, not just localhost)
npm run build   # next build
npm run start   # next start (production server)
npm run lint    # eslint
```

- No `test` script exists in `package.json`. **Not implemented**: there is no test suite, no test runner configured, no CI workflow file found in the repo. One ad-hoc manual-verification script exists at the repo root, `test-working-seconds.ts` — not wired to any runner, just a `console.log`-based script a developer ran manually to sanity-check `computeWorkedSeconds()` against the 5:00 AM auto-clock-out cutoff. `playwright` is a devDependency but no `*.spec.ts`/playwright config or test files were found anywhere outside `node_modules` — **unverified** what it was added for; possibly unused or planned-but-abandoned.
- Database migrations live in `supabase/migrations/*.sql`, applied manually by the project owner through the Supabase SQL editor (no CI/CD migration pipeline found). They are **not** auto-applied — this agent has observed migrations being written and the user confirming separately that they ran them. See `supabase/CLAUDE.md`'s Migration Reference for the running list of which migrations have been confirmed run live vs. only written.
- Environment variables (names only, verified from source — **never** put actual values in this file):
  - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` — used by both the browser client (`lib/supabase/client.ts`) and the cookie-aware server client (`lib/supabase/server.ts`).
  - `SUPABASE_SERVICE_ROLE_KEY` — used server-side only, by `lib/supabase/server.ts`'s `createServiceRoleClient()`, by `app/actions/marketing.ts`, `app/actions/payroll.ts`, and `app/api/cron/auto-clock-out/route.ts`. **Never** reference this from a `"use client"` file.
  - `CRON_SECRET` — bearer-token check in `app/api/cron/auto-clock-out/route.ts`; if unset, the check is skipped entirely (see `supabase/CLAUDE.md`).
  - `SMTP_PASSWORD` — consumed by `app/api/send-leave-email/route.ts` (SMTP host/username are hardcoded in that file, not env vars). This route is correctly auth-guarded — see `supabase/CLAUDE.md`.

---

## 3. Technology Stack (verified from `package.json`)

| Layer | Technology | Version | Where it matters |
|---|---|---|---|
| Framework | Next.js | `16.2.9` | App Router only (no `pages/` dir found). **Note:** `AGENTS.md` explicitly warns this Next.js version has breaking changes vs. training-data assumptions — consult `node_modules/next/dist/docs/` before writing framework-level code. |
| UI runtime | React | `19.2.4` | |
| Language | TypeScript | `^5` | `tsconfig.json` present; `npx tsc --noEmit -p tsconfig.json` is the standard verification command used throughout this project's history. |
| Styling | Tailwind CSS | `^4` (`@tailwindcss/postcss`) | |
| Backend/DB | Supabase (Postgres + Auth + Storage + Realtime) | `@supabase/supabase-js ^2.112.3`, `@supabase/ssr ^0.12.4` | See §12/§13. |
| Forms | `react-hook-form` + `@hookform/resolvers` + `zod` | | Used selectively, not universally — many forms (e.g. Marketing's inline Add Data) are plain controlled `useState`, not RHF. |
| Excel | `xlsx`, `xlsx-js-style`, `jszip` | | `xlsx` for all parsing (Marketing, Candidates, Interview&Screening, Operations imports) and for Export XL. `xlsx-js-style` now confirmed in active use: `lib/attendanceMonthlyExport.ts` (Monthly Attendance Report, see `lib/CLAUDE.md`) uses it for the styled register-format workbook. `jszip` (added as an explicit dependency) post-processes that same workbook's raw OOXML to inject real freeze-pane XML — `xlsx-js-style` can style cells but cannot write freeze panes itself. |
| PDF/Docs | `jspdf` + `html2canvas`, `docx` | | `jspdf`/`html2canvas` back `components/payroll/PayslipDocument.tsx` (payslip generation). `docx` (devDependency) — usage not traced this pass. |
| Email | `nodemailer` | | Used by `app/api/send-leave-email/route.ts`. |
| Animation | `framer-motion` | | Used pervasively across dashboard components for mount transitions. |
| Toasts | `sonner` | | App-wide toast notifications. |
| Dates | `date-fns` | | |
| Icons | `lucide-react` | | |
| Realtime UI | Supabase Realtime (`postgres_changes` channels) | | Used extensively — see `.claude/skills/erp-history/SKILL.md`. |

No state-management library (Redux/Zustand/etc.) — state is local `useState`/`useEffect` per component plus three React Context providers (`AuthProvider`, `SidebarProvider`, `NotificationProvider`). No data-fetching/caching library (no React Query/SWR) — every component manages its own fetch + Realtime subscription lifecycle by hand.

---

## 4. Repository Structure

```
app/
  (auth)/login/page.tsx          — login screen, outside the dashboard layout
  actions/                       — Next.js Server Actions ("use server")
    employees.ts                 — create/update/delete employee (Auth + profile)
    marketing.ts                 — Google-Sheet fetch (legacy), Daily Report CRUD, Interview/Screening breakdown
    payroll.ts                   — payroll extra-field writes, bank-name/profile lookups
  api/
    cron/auto-clock-out/route.ts — scheduled auto-clock-out for missed check-outs
    send-leave-email/route.ts    — leave-approval email notification
  dashboard/                     — every authenticated screen, wrapped by app/dashboard/layout.tsx -> ProtectedRoute
    (one subfolder per feature — see §6 Feature Inventory)
  layout.tsx, page.tsx            — root layout/landing

components/
  dashboard/                     — feature-specific dashboards (attendance/, leave/, payroll/, operations/, interviewScreening/, candidates/, marketing/)
  layout/                        — Sidebar, Navbar
  auth/ProtectedRoute.tsx        — client-side route gate (see §13)
  providers/                     — AuthProvider, SidebarProvider, NotificationProvider
  ui/                            — shared primitives (ConfirmModal, DatePicker, Card, Button, etc.)
  employees/                     — Add/Edit employee modals
  payroll/PayslipDocument.tsx    — PDF payslip renderer

lib/
  supabase/client.ts             — browser Supabase client (anon key)
  supabase/server.ts             — server Supabase client (cookie-based session) + createServiceRoleClient()
  supabase/middleware.ts         — updateSession() helper — ⚠️ see §13, this is NOT wired up anywhere
  supabase/requireSession.ts     — client-side "is there a session" guard used before writes
  attendance.ts, leave.ts, payroll.ts, marketingExcelImport.ts, candidatesExcelImport.ts,
  interviewScreeningExcelImport.ts, operationsExcelImport.ts                — see lib/CLAUDE.md (loads automatically when working here) for the full business-logic detail
  salesMarketingMap.ts           — snake_case DB row <-> legacy spreadsheet-key UI shape mapping
  marketingTeamLeadAccess.ts     — isMarketingTeamLead() + named-UID override (see §7)
  dateSort.ts                    — shared multi-format date comparator for Sales/Marketing/Interview&Screening tables
  attendanceMonthlyExport.ts     — Monthly Attendance Report Excel builder (see lib/CLAUDE.md) — register-format workbook + JSZip freeze-pane patch
  documents.ts, announcements.ts, notifications.ts, audit.ts, settings.ts, auth.ts, holidays.ts — one file per simple CRUD feature, all following the same fromRow()/listenTo*() pattern

supabase/migrations/             — 63 files as of migration 62, full reference in supabase/CLAUDE.md. Hand-written, sequentially numbered (two files share the "15" prefix — a real numbering collision, both apply, order between them is whatever the filesystem/tool returns them in; harmless since they touch unrelated functions).
```

Files found at the repo root that are **not** part of the application and should be ignored for architecture purposes: `Candidate_to_PMT_Replies.txt`, `PMT_to_Candidate_Emails.txt`, `pmt_progress_reports/*` (generated email text, looks like output from `generate_emails.py`/`generate_replies.py` — standalone Python scripts, not part of the Next.js app, **not traced this pass**), `Vectra Staffing LLC Employee Directory.xlsx`, `implementation_plan.md` (effectively empty/corrupted — two bytes of encoding artifact, no content).

---

## 5. Architecture Overview

- **Rendering:** Next.js App Router, almost entirely `"use client"` components doing their own Supabase queries directly from the browser (anon key) rather than Server Components fetching data. Server Actions (`app/actions/*.ts`) are used for a minority of operations — specifically ones that need the service-role key (bypass RLS) or Auth Admin API access.
- **Authorization model:** Row-Level Security (RLS) in Postgres is the primary enforcement layer for direct table reads/writes from the browser client. Server Actions that use `createServiceRoleClient()` bypass RLS entirely and **must** do their own caller-authorization check — **some do, some don't** (see §13 and `supabase/CLAUDE.md` — this is the single biggest class of confirmed finding in this audit).
- **Realtime:** Nearly every list view subscribes to a `postgres_changes` channel on its table and either (a) does a full refetch on any event ("reset" pattern — Marketing, Candidates, Interview & Screening all now use this with pagination) or (b) maintains an in-memory array patched directly from the payload (the simpler `lib/*.ts` `listenTo*()` helpers — leave, documents, announcements, notifications, audit logs).
- **Pagination:** Marketing Leads, Candidates, and Interview & Screening all use real server-side pagination (`.range()` + `count:"exact"`, `PAGE_SIZE = 100`, "Load More" button) — this was built incrementally across this project's history; earlier versions fetched entire tables client-side. Sales/Operations and the Daily Report list views do **not** have server-side pagination — **unverified** how large those tables currently are; flagged as a scaling risk if they grow the way Marketing did.
- **Excel import:** Four independent importer modules (Marketing, Candidates, Interview&Screening, Operations), each with its own header-detection and date-parsing logic — **not** a shared library, by deliberate design (each sheet's real-world quirks differ enough that a shared abstraction would be fighting itself). See `lib/CLAUDE.md` for the specific, hard-won rules each one encodes.

---

## 6. Feature & Module Inventory

| Feature | Primary route(s) | Primary component(s) | Primary table(s) | Access |
|---|---|---|---|---|
| Auth / Login | `app/(auth)/login/page.tsx` | — | `auth.users`, `profiles` | Public (login form) |
| Dashboard home | `/dashboard` | `app/dashboard/page.tsx` + widgets | `attendance`, `notifications`, `announcements` | All authenticated |
| Employees directory | `/dashboard/employees`, `/dashboard/employees/[uid]` | `components/employees/*`, employee detail page | `profiles`, `employee_private`, `attendance`, `marketing`, `candidates` | Admin/HR full; Team-Lead can view individual profiles (see §13) |
| Departments | `/dashboard/departments`, `/dashboard/departments/[id]` | `components/dashboard/departments/SalesDataSection.tsx` + others | `sales`, `profiles` | Admin only (Sidebar-gated) |
| Attendance | `/dashboard/attendance` | `HRAttendanceDashboard.tsx` (Admin/HR/OPS_HR) / `EmployeeAttendanceDashboard.tsx` (everyone else) | `attendance`, `shifts` | Role-split at the page level; see `lib/CLAUDE.md`. Admin/HR only (not OPS_HR) can also download the **Monthly Attendance Report** — a register-format Excel (all employees × all days of a month, Status/Clock In/Clock Out/Hours per day, Total Working Days) via `getCompanyAttendanceForMonth()` + `exportMonthlyAttendanceReport()`, built entirely client-side from 3 batched queries. |
| Leave | `/dashboard/leave` | `HRLeaveDashboard.tsx` / `EmployeeLeaveDashboard.tsx` | `leave_requests` | Role-split (Admin/HR vs. everyone else). See `lib/CLAUDE.md` — EL/CL running-balance system, and the Probation gate below. |
| Payroll | `/dashboard/payroll` | `HRPayrollDashboard.tsx` / `EmployeePayrollDashboard.tsx` | `payrolls`, `salary_structures`, `employee_private` | Role-split; generation restricted to the `generate_payroll()` RPC |
| Daily Report (Marketing) | `/dashboard/daily-reports`, `/dashboard/daily-reports/marketing`, `/dashboard/my-team` | `app/dashboard/my-team/page.tsx`, `app/dashboard/daily-reports/marketing/page.tsx` | `marketing_daily_reports` (⚠️ not in any tracked migration — see `supabase/CLAUDE.md`), `interview_screening_entries` | Admin/HR + Marketing Team-Lead (+ named T&D override) |
| Daily Report (Sales) | `/dashboard/daily-reports/sales` | — | — | **Not traced this pass** — exists as a route but internals unverified |
| Marketing Leads Data | `/dashboard/data` (Leads tab) | `MarketingClient.tsx` | `marketing` | Admin, Marketing Team-Lead (+ override): all; regular employee: own rows only; HR: restricted to own (empty) by design per explicit project-owner decision — HR's Marketing visibility is meant to be Daily Reports only |
| Interview & Screening | `/dashboard/data` (I&S tab) | `InterviewScreeningClient.tsx` | `interview_screening_entries`, `interview_screening_remarks` | Marketing employees + Marketing Team-Lead + Admin — explicitly **not** HR (see §12) |
| Candidates | `/dashboard/candidates` | `CandidatesClient.tsx` | `candidates` | Assignee (own only) vs. Team-Lead/Admin/HR/OPS_HR (all) |
| Operations (Sales leads) | `/dashboard/operations` | `OperationsClient.tsx`, `OperationsForm.tsx` | `sales` | Admin/HR/Employee, department-gated to Sales |
| Documents | `/dashboard/documents` | — | `documents` (table) + `documents` (Storage bucket) | See `supabase/CLAUDE.md` — table/bucket SELECT both fixed (migration 25) to scope/role, matching the UI's pre-existing filter |
| Announcements | `/dashboard/announcements` | — | `announcements` | Read: everyone; write: Admin/HR |
| Settings | `/dashboard/settings` | — | `profiles` | Self |
| Probation | No separate route — surfaces inside Add/Edit Employee and Apply Leave | `AddEmployeeModal.tsx` (read-only preview), `EditEmployeeModal.tsx` (editable field), `ApplyLeaveModal.tsx` (blocking notice) | `profiles.probation_end_date` | Set automatically (date of joining + 3 months) at employee creation; HR can extend/edit it via Edit Employee; blocks only an employee's own leave *application* while on probation — see `lib/CLAUDE.md` |

---

## 7. Role & Permission Model

`profiles.role` is a single free-text column that conflates **organizational role** and **department** (confirmed by migration 1's own comment: *"role also carries department tags (MARKETING/SALES/IT/OPS_HR) matching legacy Firestore behavior"*). Observed/known values: `Admin`, `HR`, `OPS_HR`, `MARKETING`, `SALES`, `IT`, `IMMIGRATION`, and presumably others per department — **not exhaustively enumerated** anywhere in code as a fixed list/enum.

Three independent, **not always consistent**, places decide "who can do what" — a future agent changing access should check all three:

1. **Sidebar nav visibility** (`components/layout/Sidebar.tsx`) — collapses `profile.role` into just `"Admin" | "HR" | "OPS_HR"→"HR" | everything else→"Employee"` for most links, plus a separate `department` match (e.g. `"Marketing"`, `"Sales"`) for department-gated links, plus a separate `isTeamLeadOnly` flag for "My Team" (checks `designation === "Team-Lead" || jobRole === "Team-Lead" || designation === "Manager"`). **This is UI visibility only — not enforcement.**
2. **`ProtectedRoute.tsx`** (`components/auth/ProtectedRoute.tsx`) — client-side redirect guard, but only for three specific path prefixes: `/dashboard/employees` (Admin/HR only), `/dashboard/employees/[uid]` (Admin/HR or Team-Lead), `/dashboard/departments` (Admin only). **Every other route — including `/dashboard/my-team`, `/dashboard/daily-reports/*`, `/dashboard/attendance`, `/dashboard/leave`, `/dashboard/payroll` — has no route-level gate here**; they rely entirely on in-page checks (e.g. `my-team/page.tsx`'s own `router.push("/dashboard")` if not a Team-Lead/Manager) or on RLS.
3. **RLS policies** (`supabase/migrations/*.sql`) — the only layer that holds even if an attacker bypasses the UI entirely (e.g. via browser DevTools calling the Supabase REST API directly). See `supabase/CLAUDE.md` for the full, table-by-table verified state.

**Known helper functions** (all `SECURITY DEFINER` SQL functions, callable from RLS policies):
- `is_admin()` — `role = 'Admin'`.
- `is_admin_or_hr()` — `role in ('Admin','HR','OPS_HR')`. Used as the "full visibility" gate on most tables.
- `is_admin_or_full_hr()` — narrower variant excluding OPS_HR, used specifically for attendance **edit** rights (migration 18) — OPS_HR can view attendance but not edit it.
- `is_marketing_team_lead()` — `role='MARKETING' AND (designation='Team-Lead' OR job_role='Team-Lead')`, **OR** `has_marketing_teamlead_override()`.
- `has_marketing_teamlead_override()` — a single hardcoded UID (`f84b92cc-7950-4304-b6e4-37b5056140aa`, documented in-migration as "Yudhisthir Soni — T&D Manager, Sales department") granted Marketing-Team-Lead-equivalent access without changing his actual role/department. This is a **named, individual exception** — not a general mechanism. See `lib/marketingTeamLeadAccess.ts` for the matching client-side mirror (`EXTRA_MARKETING_TEAM_LEAD_UIDS`), which must be kept in sync with the SQL function by hand (no shared source of truth between the two).
- `current_role_name()`, `current_designation()`, `current_job_role()` — simple lookups used throughout.

### Effective permission matrix (verified against current RLS + known UI gates)

| Resource | Owner/self | Regular employee (not owner) | Marketing Team-Lead (+ override) | Admin | HR | OPS_HR |
|---|---|---|---|---|---|---|
| Own attendance | Read/write own day | — | — | Read/write all | Read/write all | Read all, edit **restricted** (view-only, migration 18) |
| Someone else's attendance | — | **No** (fixed this session — was previously `using(true)`, open to everyone) | **No** (deliberately, per explicit project-owner decision — see §12) | Yes | Yes | Yes |
| Leave requests | Own | No | No | All | All | No (excluded from `HRLeaveDashboard`'s own role check, though `is_admin_or_hr()` at the RLS layer would technically still allow it — a UI/RLS looseness, not exploited by any current feature) |
| Marketing Leads | Own | No | **Yes, all** | Yes, all | No (intentionally — HR's Marketing visibility is Daily Reports only) | — |
| Interview & Screening | n/a (shared resource) | Read/add (all Marketing employees) | Read/add/edit/delete all | Read/edit/delete all | **No** (explicit, deliberate exclusion) | — |
| Candidates | Assigned only, read-only | n/a | All, full CRUD | All, full CRUD | All, full CRUD | All, full CRUD |
| Payroll | Own | No | No | All | All | **Unverified** — `is_admin_or_hr()` includes OPS_HR at the RLS layer; no UI gate specifically excludes them from `payrolls_select`, though `generate_payroll()` and the Payroll page's own role split were not re-verified this pass for OPS_HR specifically |
| Documents | Own + company-scope | **Metadata of ALL documents, including other people's "personal" scope** (see §12 — confirmed, FIXED, see `supabase/CLAUDE.md`) | — | All | All | — |

---

## 8. Detailed Documentation — Where Things Live Now

The full Critical Business Logic, Database Schema, API Routes, RLS state, Known Issues, and Project Timeline sections that used to live in this file were moved out on 2026-12-16 to reduce how much always loads into every session. Nothing was deleted — everything below loads automatically when relevant, or is one file away:

- **`lib/CLAUDE.md`** — loads automatically when working under `lib/`. Attendance & shift management, the four Excel import pipelines, Recruitment/ATS scope, EL/CL leave system, Probation Management, and the full Payroll formula/business logic. **Read this before touching `lib/attendance.ts`, `lib/leave.ts`, `lib/payroll.ts`, or any `*ExcelImport.ts` file.**
- **`supabase/CLAUDE.md`** — loads automatically when working under `supabase/`. Full API Routes & Server Actions reference, the complete Database Schema (every table), the full Row-Level Security verified state, and a complete Migration Reference (every migration file, its purpose, and its confirmed/presumed/unknown run-status). **Read this before writing any new migration, touching any RLS policy, or relying on a specific migration having been applied.**
- **`.claude/skills/erp-history/SKILL.md`** — a skill Claude loads when asked about project history, past incidents, or whether a bug was already found/fixed. Contains the full Known Issues ledger and the chronological Project Timeline from Firebase origins to today.
- **`C:\Users\ADMIN\Desktop\ERP context\`** (outside this repo) — a point-in-time knowledge-preservation backup of this file as it existed immediately before the 2026-12-16 restructuring, created at the project owner's explicit request. Reference/disaster-recovery only — the files above are the live, actively-maintained documentation.

---

## 12. Authentication & Session Architecture

- **Supabase Auth**, email/password. `components/providers/AuthProvider.tsx` subscribes to `onAuthStateChange`, loads the matching `profiles` row, and keeps it live-synced via a per-user Realtime channel (so an Admin changing someone's role reflects immediately in their open tab).
- **`lib/supabase/middleware.ts`'s `updateSession()` is dead code** — confirmed by a direct filesystem search: there is **no root-level `middleware.ts`** anywhere in the project (only this helper function, and Next.js's own internal files under `node_modules`). Next.js never invokes middleware unless a `middleware.ts` exists at the project root (or `src/`) and is exported as the convention expects. This means: (a) there is no server-side session-cookie refresh happening on the edge/server for every request — the Supabase JS SDK's own client-side auto-refresh is the only thing keeping sessions alive — and (b) there is **no server-level route protection at all**; every bit of "you can't see this page" enforcement happens client-side, in the browser, after the page's JS has already loaded.
- **Practical consequence, consistent with everything found in §13 and `supabase/CLAUDE.md`:** route-level and page-level gating (`ProtectedRoute`, in-page redirects) only stop a user from *navigating* to a screen through the normal UI. They do nothing to stop a direct call to a Server Action or a direct Supabase REST request — RLS is the only real backstop for table access, and for the Server Actions that bypass RLS via the service-role key, **nothing** is the backstop.
- **Employee account creation** goes through `createEmployeeAction` (see `supabase/CLAUDE.md`) using the Auth Admin API — the only way new accounts are created; there's no public signup flow (`handle_new_user()`'s trigger comment explicitly notes client-driven signup, if ever enabled, always defaults to role `'Employee'` regardless of any metadata the signing-up client tries to supply).

---

## 13. Frontend Architecture Notes

- **No shared data-fetching layer.** Every list component (Marketing, Candidates, Interview&Screening, Attendance dashboards, Leave dashboards, etc.) hand-rolls its own `useState` + `useEffect` + Supabase query + Realtime subscription + cleanup. This is consistent across the codebase (a deliberate style choice, not an oversight), but means any future shared concern (e.g. a global loading indicator, request deduplication) would need to be threaded through every single component individually.
- **Search patterns**: Marketing, Candidates, and Interview & Screening each independently define their own `escapeLike()`/`buildSearchPattern()` helpers (not shared) to implement server-side, separator-insensitive `ILIKE` search. **Confirmed subtle bug, low severity, not fixed:** Interview & Screening's version calls `buildSearchPattern(escapeLike(search))` — double-processing the string — while Marketing's correct version calls `buildSearchPattern(search)` directly (the function already does its own escaping internally). The double-processing can produce a technically-malformed ILIKE pattern for search terms containing `_`, `\`, or `%`, though in practice table search terms rarely contain those characters so it's unlikely to have been noticed. Deliberately not touched, since the instruction at the time was "do not modify Interview & Screening."
- **Multiple independent `profiles` fetches observed** (via browser DevTools, by the project owner) — not root-caused in detail, but consistent with the "no shared data-fetching layer" pattern above: several components (e.g. `CandidatesClient.tsx`'s `loadEmployees()`, `my-team/page.tsx`'s `fetchTeam()`, `AuthProvider`'s own profile fetch) each independently query `profiles` rather than sharing one cached result. Flagged as a performance/efficiency item, not a correctness or security issue.
- **Vercel Hobby-plan risk** (discussed with the project owner, not a code issue): this ERP runs real company data under what was, at the time of discussion, a Vercel Hobby (free) plan — both a hard-limit risk (Hobby has no pay-as-you-go overage; exceeding a quota blocks traffic until the next cycle) and a Terms-of-Service risk (Hobby is for non-commercial projects). Recommendation given was to move to Vercel Pro; **not verified whether this has happened**.

---

## 14. Deployment & Environment

- **Hosting:** Vercel (confirmed via `erp-system-production.vercel.app` observed in the project's own Vercel dashboard during this project's history; also a second, apparently-unrelated `naammaann_port` project on the same Vercel account).
- **Repo:** GitHub, `naammaann31/ERP-System-Production`, branch `main`.
- No CI/CD workflow files (`.github/workflows/`) found in this pass — **requires investigation** if deployment automation is assumed to exist.
- No `vercel.json` found — so any cron schedule for `/api/cron/auto-clock-out` is either configured directly in the Vercel dashboard (not visible from the repo) or via an external scheduler hitting the URL with the `CRON_SECRET` header. **Unverified.**

---

## 16. Non-Negotiable Change Constraints (established project convention, not new rules)

These reflect how work on this project has actually been done, verified through this project's own history, not aspirational guidelines:

- Every non-trivial change this project's history shows was **analyzed and explained first**, with the actual code/data traced (not assumed), before anything was implemented — and frequently the user asked for the fix to be re-explained in plain language with a concrete scenario before giving the go-ahead.
- Changes are scoped **narrowly**. When fixing one table/module's RLS or logic, other modules' files are not touched "while we're at it" — e.g. the duplicate-prevention work explicitly avoided touching Marketing's Interview & Screening or Candidates code; the attendance RLS fix was scoped to exactly two tables, not applied broadly to every `using(true)` policy found along the way (several others — `documents`, `profiles`, `announcements` — were found and documented but explicitly left alone).
- **Verify against the live database, not just migration files**, whenever a claim about current behavior matters — this project has concrete, repeated history of the live policy/schema drifting from what the migration files say (Interview & Screening visibility drift, the `timestamptz`-vs-`timestamp` schema drift, `marketing_daily_reports` having no migration at all). A migration file describes intent; only a live query confirms current reality.
- Destructive or data-affecting changes (deleting duplicate rows, adding a hard uniqueness constraint, cleaning up historical data) are **never** taken unilaterally — they are explicitly surfaced as a separate decision with the exact scope/row-counts shown first.
- Database migrations in this project are applied **manually by the project owner** — writing the `.sql` file is this agent's job; running it against the live project is not something this agent has tooling to do (no direct Postgres connection, no Supabase CLI session observed in this environment). **Never delete, rename, renumber, rewrite, or move an existing migration file — applied or not.**

---

## 17. Areas Explicitly Not Audited / Requiring Further Investigation

Documented honestly rather than silently omitted, per this task's own instructions:

- `app/dashboard/daily-reports/sales/page.tsx` and the Sales Daily Report flow generally — route confirmed to exist, internals not traced this pass.
- `components/dashboard/payroll/*` and `components/dashboard/leave/*` UI components — business logic underneath them (`lib/payroll.ts`, `lib/leave.ts`) was read in full, but the components' own rendering/interaction logic was not individually traced.
- `components/dashboard/operations/*`, `components/dashboard/departments/SalesDataSection.tsx` — UI not traced beyond confirming their existence and the `sales` table/`salesMarketingMap.ts` they depend on.
- `app/dashboard/employees/page.tsx`, `app/dashboard/employees/[uid]/page.tsx` — read enough to confirm the attendance-history call pattern (§7/§12 Team-Lead exemption reasoning); the rest of these pages' functionality (edit forms, document section, etc.) not individually traced.
- `generate_emails.py`, `generate_replies.py`, and the `pmt_progress_reports/` directory — confirmed to exist at the repo root, appear to be standalone Python scripts unrelated to the Next.js app, **not traced this pass**.
- Whether `CRON_SECRET` is actually set in the live Vercel project — referenced in code, not verified live.
- The precise RLS policy text currently live on `marketing_daily_reports` — existence of RLS and its basic enforcement was verified via a rejected anon-key insert; the exact `USING`/`WITH CHECK` clauses were not re-extracted.
- `interview_screening_entries`'s `entry_date_sort`/`entry_date_value` derived columns — the exact migration/trigger definitions not re-confirmed this pass.
- Whether a CI/CD pipeline or Vercel cron configuration exists outside this repository.
- `xlsx-js-style` and `docx` package usage beyond what `lib/CLAUDE.md` documents for `xlsx-js-style`.
- Most individual migrations 4–6, 9–10, 19, 21–22, 38–50 (except the specific ones documented) — run-status against the live database not individually re-confirmed; see `supabase/CLAUDE.md`'s Migration Reference.

---

## 18. Documentation Maintenance

This file should be treated as a living document. When a future session makes a change covered by a section above, or by `lib/CLAUDE.md`, `supabase/CLAUDE.md`, or `.claude/skills/erp-history/SKILL.md`, update the relevant file/row/entry rather than letting it drift the same way the SQL migrations have been observed to drift from the live database. Prefer updating a table row over appending a new "latest changes" section at the bottom. **Exception:** `.claude/skills/erp-history/SKILL.md`'s Project Timeline is an intentionally chronological summary — extend it with new entries as real milestones happen, rather than letting it go stale, but don't let its existence become an excuse to dump unstructured updates there instead of maintaining the topic files properly.

When adding new domain-specific detail, prefer the appropriately-scoped file (`lib/CLAUDE.md` for business logic, `supabase/CLAUDE.md` for schema/RLS/migrations, the history skill for incidents/timeline) over growing this root file back to its pre-2026-12-16 size — that was the entire point of this restructuring.
