// One-time cutover script for the EL/CL "running balance" simplification.
//
// Run this ONCE, AFTER migration 00000000000053_el_cl_running_balance.sql
// has been applied to the live database (it needs profiles.el_balance/
// cl_balance/cl_fy_year to exist), and BEFORE deploying the application
// code that reads those columns (lib/leave.ts's new getElClBalances via
// the get_leave_balances() RPC). Running it after the code switch has
// already gone live risks a leave being approved against the OLD formula
// while this script is still computing from the OLD formula too, which is
// harmless, but running it a second time LATER (after the new running
// balance has itself moved) would overwrite real post-cutover activity -
// treat this as run-once, same as scripts/seed-el-cl-opening-balances.js.
//
// For every profile, this:
//   1. Computes their CURRENT available Earned/Casual balance using the
//      exact formula the app has used since migration 51 (lib/leave.ts's
//      calculateElClBalances/getElClWindow - that code is being removed
//      from lib/leave.ts as part of this same change, so it's
//      reimplemented here, standalone, frozen exactly as it reads today).
//   2. Writes el_balance/cl_balance directly on that employee's profiles
//      row - this is the "freeze today's displayed numbers" step the
//      brief calls for. cl_fy_year is set to the financial year "now"
//      falls in, so Casual Leave doesn't reset the moment this runs.
//
// NEVER writes to leave_requests. NEVER recomputes from here on - this is
// the one and only moment the old history-walking formula is consulted.

const fs = require("fs");
const path = require("path");

const envPath = path.join(__dirname, "..", ".env.local");
const env = {};
fs.readFileSync(envPath, "utf8").split("\n").forEach((line) => {
  const m = /^([A-Z_]+)\s*=\s*"?([^"\n\r]*)"?\s*$/.exec(line.trim());
  if (m) env[m[1]] = m[2];
});

const { createClient } = require(path.join(__dirname, "..", "node_modules", "@supabase", "supabase-js"));
const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// ---- Frozen copy of lib/leave.ts's pre-cutover EL/CL formula ----
const EL_CL_SPLIT_YEAR = 2026;
const EL_CL_SPLIT_MONTH = 10; // November (0-indexed)

function laterAnchor(a, b) {
  return a.year > b.year || (a.year === b.year && a.month > b.month) ? a : b;
}
function monthsSinceAnchor(dateOfJoining, baseline, targetYear, targetMonth1Indexed) {
  let start = baseline;
  if (dateOfJoining) {
    const joinDate = new Date(dateOfJoining);
    if (!isNaN(joinDate.getTime())) {
      start = laterAnchor(baseline, { year: joinDate.getFullYear(), month: joinDate.getMonth() });
    }
  }
  const totalMonths = (targetYear - start.year) * 12 + ((targetMonth1Indexed - 1) - start.month);
  return Math.max(0, totalMonths);
}
function financialYearStart(date) {
  return { year: date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1, month: 3 };
}
function getElClWindow(dateOfJoining, targetYear, targetMonth1Indexed) {
  const splitAnchor = { year: EL_CL_SPLIT_YEAR, month: EL_CL_SPLIT_MONTH };
  const asOfForFy = new Date(targetYear, targetMonth1Indexed - 1, 1);
  const currentFyStart = financialYearStart(asOfForFy);
  const splitFyStart = financialYearStart(new Date(splitAnchor.year, splitAnchor.month, 1));
  const clAnchor = laterAnchor(splitAnchor, currentFyStart);
  return {
    elMonths: monthsSinceAnchor(dateOfJoining, splitAnchor, targetYear, targetMonth1Indexed),
    clMonths: monthsSinceAnchor(dateOfJoining, clAnchor, targetYear, targetMonth1Indexed),
    elWindowStart: new Date(splitAnchor.year, splitAnchor.month, 1),
    clWindowStart: new Date(clAnchor.year, clAnchor.month, 1),
    clOpeningBalanceApplies: currentFyStart.year === splitFyStart.year && currentFyStart.month === splitFyStart.month,
  };
}
function dateOnlyToLocalDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || "");
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
function calculateElClBalances(dateOfJoining, leaves, inactiveSince, elOpeningBalance, clOpeningBalance, asOf) {
  let effective = asOf;
  if (inactiveSince) {
    const inactiveRaw = new Date(inactiveSince);
    if (!isNaN(inactiveRaw.getTime()) && inactiveRaw < effective) effective = inactiveRaw;
  }
  const targetYear = effective.getFullYear();
  const targetMonth1Indexed = effective.getMonth() + 1;
  const { elMonths, clMonths, elWindowStart, clWindowStart, clOpeningBalanceApplies } = getElClWindow(dateOfJoining, targetYear, targetMonth1Indexed);

  const inWindow = (dateStr, windowStart) => {
    const d = dateOnlyToLocalDate(dateStr);
    return !!d && d >= windowStart;
  };
  const forCategory = (category, opening, months, windowStart, windowed) => {
    const categoryLeaves = leaves.filter((l) => l.leave_category === category && (!windowed || inWindow(l.start_date, windowStart)));
    const manualAdjustmentDays = categoryLeaves
      .filter((l) => l.status === "Approved" && !l.counted_in_opening_balance && (l.leave_type === "Manual Credit" || l.leave_type === "Manual Deduction"))
      .reduce((sum, l) => sum + l.days, 0);
    const used = categoryLeaves
      .filter((l) => l.status === "Approved" && !l.counted_in_opening_balance && l.leave_type !== "Manual Credit" && l.leave_type !== "Manual Deduction")
      .reduce((sum, l) => sum + l.days, 0);
    const pending = categoryLeaves
      .filter((l) => l.status === "Pending" && l.leave_type !== "Manual Credit" && l.leave_type !== "Manual Deduction")
      .reduce((sum, l) => sum + l.days, 0);
    const accrued = opening + months * 1 + manualAdjustmentDays;
    return { accrued, used, pending, available: Math.max(0, accrued - used - pending) };
  };
  return {
    earned: forCategory("Earned Leave", elOpeningBalance || 0, elMonths, elWindowStart, false),
    casual: forCategory("Casual Leave", clOpeningBalanceApplies ? (clOpeningBalance || 0) : 0, clMonths, clWindowStart, true),
  };
}
// ---- end frozen copy ----

function financialYearStartYear(date) {
  return date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
}

(async () => {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const currentFyYear = financialYearStartYear(now);

  const { data: profiles, error: pErr } = await admin
    .from("profiles")
    .select("id, full_name, date_of_joining, inactive_since, el_opening_balance, cl_opening_balance, status");
  if (pErr) throw pErr;

  console.log(`Snapshotting EL/CL running balances for ${profiles.length} profiles (as of ${now.toString()}, FY start year ${currentFyYear})...`);

  const results = [];
  for (const p of profiles) {
    const { data: leaves, error: lErr } = await admin
      .from("leave_requests")
      .select("leave_type, leave_category, start_date, end_date, days, status, counted_in_opening_balance")
      .eq("user_id", p.id);
    if (lErr) throw lErr;

    const { earned, casual } = calculateElClBalances(
      p.date_of_joining,
      leaves || [],
      p.inactive_since,
      p.el_opening_balance,
      p.cl_opening_balance,
      now
    );

    const { error: uErr } = await admin
      .from("profiles")
      .update({ el_balance: earned.available, cl_balance: casual.available, cl_fy_year: currentFyYear })
      .eq("id", p.id);
    if (uErr) throw uErr;

    results.push({ name: p.full_name, status: p.status, el: earned.available, cl: casual.available });
  }

  console.log("Done. New starting balances:");
  results.forEach((r) => console.log(`  ${r.name} (${r.status}): EL=${r.el}, CL=${r.cl}`));
})();
