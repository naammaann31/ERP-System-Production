-- ============================================================================
-- Drops profiles.el_opening_balance / cl_opening_balance - confirmed dead
-- after the running-balance rewrite (migration 53 onward). A full codebase
-- search turned up zero remaining live calculations reading either column:
--
--   - The old calculateElClBalances/getElClWindow formula that used to
--     read them was deleted from lib/leave.ts.
--   - lib/payroll.ts's calculateEmployeeLopAndLeaves no longer selects them.
--   - The two TypeScript fields that fetched-but-never-used them
--     (components/providers/AuthProvider.tsx's UserProfile.elOpeningBalance/
--     clOpeningBalance, app/dashboard/employees/[uid]/page.tsx's
--     EmployeeData.elOpeningBalance/clOpeningBalance) have been removed.
--   - The only remaining references are in two historical, already-run,
--     one-time cutover scripts (scripts/seed-el-cl-opening-balances.js,
--     scripts/snapshot-el-cl-running-balances.js) and this migration's own
--     predecessor (migration 51's comments) - neither runs again.
--
-- profiles.el_balance/cl_balance (the live running balance - migration 53)
-- and cl_fy_year are NOT touched by this migration.
-- ============================================================================

alter table public.profiles
  drop column if exists el_opening_balance,
  drop column if exists cl_opening_balance;
