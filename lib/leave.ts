import { createClient } from "@/lib/supabase/client";

/**
 * console.error(e) alone can print a bare "{}" for a thrown value whose
 * real fields (message/stack on an Error, message/code/details/hint on a
 * Supabase PostgrestError) aren't picked up by whatever object-printer is
 * rendering it - this happened in practice diagnosing an intermittent
 * EL/CL balance fetch failure, where every logging attempt kept showing
 * "{}" with no way to tell what actually failed. This pulls every own
 * property (enumerable or not) off the thrown value so the real content is
 * always visible, and falls back to String(e)/typeof if it's not even an
 * object (a thrown string, undefined, etc).
 */
export function describeError(e: unknown): string {
  if (e instanceof Error) {
    return `${e.name}: ${e.message}${e.stack ? `\n${e.stack}` : ""}`;
  }
  if (e && typeof e === "object") {
    try {
      const props = Object.getOwnPropertyNames(e).reduce((acc, key) => {
        acc[key] = (e as Record<string, unknown>)[key];
        return acc;
      }, {} as Record<string, unknown>);
      const serialized = JSON.stringify(props);
      return Object.keys(props).length > 0 ? serialized : `(empty object, prototype=${Object.getPrototypeOf(e)?.constructor?.name || "unknown"})`;
    } catch {
      return String(e);
    }
  }
  return `(${typeof e}) ${String(e)}`;
}

// `leave_requests.start_date`/`end_date` are plain Postgres `date` columns
// ("YYYY-MM-DD", no time, no timezone). Handing a bare date-only string
// straight to `new Date(str)` is a real trap: the JS spec parses that as
// UTC MIDNIGHT, so any later local-timezone read of it (toLocaleDateString,
// getMonth/getDate without a pinned timeZone) renders a day EARLIER on any
// viewer whose device timezone isn't at or ahead of UTC - confirmed root
// cause of a real incident (an employee's own leave date displaying one
// day before what HR's dashboard - and the database - actually show for
// the exact same row). Every date-only value in this module must go
// through one of the two helpers below instead of `new Date(dateOnlyStr)`
// directly, so the calendar day shown is invariant to the viewer's device.
function parseDateOnly(dateStr: string | null | undefined): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || "");
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

/** A local-timezone Date for a "YYYY-MM-DD" string's exact calendar day - safe for getMonth()/getDate()/getFullYear() comparisons, never shifted by UTC parsing. */
export function dateOnlyToLocalDate(dateStr: string | null | undefined): Date | null {
  const parsed = parseDateOnly(dateStr);
  if (!parsed) return null;
  return new Date(parsed.year, parsed.month - 1, parsed.day);
}

/** Formats a "YYYY-MM-DD" string as "Mon D, YYYY" - same calendar day on every device, regardless of viewer timezone. */
export function formatDateOnly(dateStr: string | null | undefined): string {
  const d = dateOnlyToLocalDate(dateStr);
  if (!d) return dateStr || "-";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** The inverse of dateOnlyToLocalDate: a local-timezone Date back to "YYYY-MM-DD", never through toISOString (which renders in UTC and can land on the wrong calendar day). */
function toDateOnlyString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export type LeaveCategory = "Earned Leave" | "Casual Leave";

export interface LeaveRequest {
  id?: string;
  userId: string;
  fullName: string;
  department: string;
  role?: string;
  leaveType: string;
  leaveCategory: LeaveCategory;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  days: number;
  reason: string;
  status: "Pending" | "Approved" | "Rejected";
  appliedOn: string; // ISO timestamp
  countedInOpeningBalance: boolean;
  // Set once, at the moment this leave is approved, by the
  // leave_requests_balance_trigger database trigger (migration 53): how
  // many of this leave's own days were Paid vs Leave LOP at that instant.
  // Null for rows approved before that migration, and for Manual
  // Credit/Deduction rows - see getDailyPaidLopSplit below.
  paidDays: number | null;
  lopDays: number | null;
}

function fromRow(row: any): LeaveRequest {
  return {
    id: row.id,
    userId: row.user_id,
    fullName: row.full_name,
    department: row.department,
    role: row.role || undefined,
    leaveType: row.leave_type,
    leaveCategory: row.leave_category === "Casual Leave" ? "Casual Leave" : "Earned Leave",
    startDate: row.start_date,
    endDate: row.end_date,
    days: row.days,
    reason: row.reason,
    status: row.status,
    appliedOn: row.applied_on,
    countedInOpeningBalance: !!row.counted_in_opening_balance,
    paidDays: row.paid_days ?? null,
    lopDays: row.lop_days ?? null,
  };
}

export const applyLeave = async (
  userId: string,
  fullName: string,
  department: string,
  leaveType: string,
  leaveCategory: LeaveCategory,
  startDate: string,
  endDate: string,
  days: number,
  reason: string,
  role?: string
) => {
  const supabase = createClient();
  const insertData: any = {
    user_id: userId,
    full_name: fullName,
    department,
    leave_type: leaveType,
    leave_category: leaveCategory,
    start_date: startDate,
    end_date: endDate,
    days,
    reason,
    status: "Pending",
  };
  if (role) insertData.role = role;

  const { data, error } = await supabase.from("leave_requests").insert(insertData).select().single();
  if (error) throw error;
  return fromRow(data);
};

export const getUserLeaves = async (userId: string) => {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("leave_requests")
    .select("*")
    .eq("user_id", userId)
    .order("applied_on", { ascending: false });
  if (error) throw error;
  return (data || []).map(fromRow);
};

export const getAllPendingLeaves = async () => {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("leave_requests")
    .select("*")
    .eq("status", "Pending")
    .order("applied_on", { ascending: false });
  if (error) throw error;
  return (data || []).map(fromRow);
};

export const updateLeaveStatus = async (leaveId: string, status: "Approved" | "Rejected") => {
  const supabase = createClient();

  // Fetch leave details
  const { data: leave } = await supabase.from("leave_requests").select("*").eq("id", leaveId).single();

  const { error } = await supabase.from("leave_requests").update({ status }).eq("id", leaveId);
  if (error) throw error;

  // Reflect an approval on the Attendance calendar (EL/CL only - a leave
  // request is never created with any other leave_type/category combo
  // through this path). Rejections never need to undo anything here,
  // because nothing is ever written to attendance until Approval.
  if (leave && status === "Approved") {
    try {
      await linkApprovedLeaveToAttendance(leave);
    } catch (e) {
      // A failure here must never block the leave approval itself, which
      // has already been committed above - just surface it for debugging.
      console.error("updateLeaveStatus: failed to sync attendance for approved leave", leaveId, e);
    }
  }

  if (leave) {
    try {
      const duration = `${formatDateOnly(leave.start_date)} - ${formatDateOnly(leave.end_date)}`;

      await fetch("/api/send-leave-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: leave.user_id,
          employeeName: leave.full_name,
          leaveType: leave.leave_type,
          duration: duration,
          days: leave.days,
          reason: leave.reason,
          status: status
        })
      });
    } catch (e) {
      console.error("Failed to trigger email", e);
    }
  }
};

function listenToQuery(
  filter: (query: any) => any,
  callback: (leaves: LeaveRequest[]) => void
) {
  const supabase = createClient();

  let currentData: LeaveRequest[] = [];

  const fetchAndEmit = async () => {
    const { data, error } = await filter(supabase.from("leave_requests").select("*")).order(
      "applied_on",
      { ascending: false }
    );
    if (error) {
      console.error("leave_requests listener error:", error);
      return;
    }
    currentData = (data || []).map(fromRow);
    callback(currentData);
  };

  fetchAndEmit();

  const channel = supabase
    .channel(`leave_requests_${Math.random().toString(36).slice(2)}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "leave_requests" }, async (payload) => {
      if (payload.eventType === "DELETE") {
        currentData = currentData.filter(l => l.id !== payload.old.id);
        callback(currentData);
        return;
      }

      // Targeted query for INSERT or UPDATE to ensure we only get it if it matches the query filter
      const { data, error } = await filter(
        supabase.from("leave_requests").select("*").eq("id", payload.new.id)
      );

      if (error) {
         console.error("Error fetching single leave:", error);
         return;
      }

      const updatedRow = data && data.length > 0 ? fromRow(data[0]) : null;

      if (updatedRow) {
         const index = currentData.findIndex(l => l.id === updatedRow.id);
         if (index !== -1) {
            currentData[index] = updatedRow;
         } else {
            currentData.unshift(updatedRow); // It's new or now matches filter, add to top since it's ordered by applied_on desc
         }
      } else {
         // It no longer matches the filter, remove it
         currentData = currentData.filter(l => l.id !== payload.new.id);
      }
      callback([...currentData]);
    })
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
}

export const listenToUserLeaves = (userId: string, callback: (leaves: LeaveRequest[]) => void) => {
  return listenToQuery((q) => q.eq("user_id", userId), callback);
};

export const listenToPendingLeaves = (callback: (leaves: LeaveRequest[]) => void) => {
  return listenToQuery((q) => q.eq("status", "Pending"), callback);
};

export const listenToAllLeaves = (callback: (leaves: LeaveRequest[]) => void) => {
  return listenToQuery((q) => q, callback);
};

/**
 * Lightweight badge-count source for the Sidebar's pending-leave nav
 * badge. Uses a `head: true` count query instead of downloading the
 * entire leave_requests table — HRLeaveDashboard (which genuinely needs
 * every row to render its table) keeps using listenToAllLeaves() above,
 * unchanged. Status transitions can move a row INTO or OUT OF "Pending"
 * from any other status, so the realtime subscription can't be filtered
 * to status=eq.Pending (that would miss "Pending -> Approved" events,
 * which still need to decrement the count) — it has to watch the whole
 * table and just re-run the lightweight count query on any change.
 */
export const listenToPendingLeaveCount = (
  excludeUserId: string,
  callback: (count: number) => void
) => {
  const supabase = createClient();
  let timeoutId: ReturnType<typeof setTimeout>;

  const refresh = () => {
    supabase
      .from("leave_requests")
      .select("*", { count: "exact", head: true })
      .eq("status", "Pending")
      .neq("user_id", excludeUserId)
      .then(({ count, error }) => {
        if (error) {
          console.error("pending leave count error:", error);
          return;
        }
        callback(count ?? 0);
      });
  };

  refresh();

  const channel = supabase
    .channel(`pending_leave_count_${Math.random().toString(36).slice(2)}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "leave_requests" }, () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(refresh, 300);
    })
    .subscribe();

  return () => {
    clearTimeout(timeoutId);
    supabase.removeChannel(channel);
  };
};

// Company-wide leave reset — everyone's automatic accrual counter starts
// from here at the earliest, regardless of how long they'd been employed
// before this date (that pre-reset entitlement, if any, is handled
// separately via a one-time "Manual Credit" leave_requests row per
// employee, not by this automatic counter).
const LEAVE_RESET_YEAR = 2026;
const LEAVE_RESET_MONTH = 7; // August (0-indexed in JS Dates)

// Single source of truth for "how many months of automatic accrual has this
// employee earned by this target month" — shared by the Leave Balance
// display (calculateAccruedLeaves below, evaluated as of "now") and
// Payroll's LOP calculation (lib/payroll.ts, evaluated as of the payroll
// month being generated). Both used to have their own separate, silently
// diverging copy of this — this one is the only copy now.
//
// Whichever is LATER of the employee's actual join date or the August 2026
// reset becomes the effective start; the first 2-day credit lands on the
// 1st of the month AFTER that start (matching "credited on the 1st of
// every month" — the start month itself earns nothing yet, same as how the
// August 2026 reset itself credits nothing until September 1st).
function monthsOfAutomaticAccrual(dateOfJoining: string | undefined, targetYear: number, targetMonth1Indexed: number): number {
  const resetStart = { year: LEAVE_RESET_YEAR, month: LEAVE_RESET_MONTH }; // 0-indexed month
  let startYear = resetStart.year;
  let startMonth = resetStart.month;

  if (dateOfJoining) {
    const joinDate = new Date(dateOfJoining);
    if (!isNaN(joinDate.getTime())) {
      const joinYear = joinDate.getFullYear();
      const joinMonth = joinDate.getMonth();
      const joinIsLater = joinYear > resetStart.year || (joinYear === resetStart.year && joinMonth > resetStart.month);
      if (joinIsLater) {
        startYear = joinYear;
        startMonth = joinMonth;
      }
    }
  }

  const totalMonths = (targetYear - startYear) * 12 + ((targetMonth1Indexed - 1) - startMonth);
  return Math.max(0, totalMonths);
}

// `inactiveSince` (profiles.inactive_since, stamped automatically by the
// stamp_inactive_since_trigger when status flips to 'Inactive' - migration
// 38) caps accrual at the moment the employee actually left, instead of
// always accruing up through "now" for someone no longer working. Reactivation
// clears inactive_since, so this only ever shortens the "now" used below.
export const calculateMonthsEmployed = (dateOfJoining: string | undefined, inactiveSince?: string | null): number => {
  // Force the date to IST (Indian Standard Time) so it resets universally for everyone at exactly 12:00 AM IST
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  let effective = now;
  if (inactiveSince) {
    const inactiveRaw = new Date(inactiveSince);
    if (!isNaN(inactiveRaw.getTime())) {
      const inactiveIST = new Date(inactiveRaw.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      if (inactiveIST < effective) effective = inactiveIST;
    }
  }
  return monthsOfAutomaticAccrual(dateOfJoining, effective.getFullYear(), effective.getMonth() + 1);
};

/**
 * Same accrual rule as calculateMonthsEmployed, but for a specific target
 * month/year (e.g. the month Payroll is being generated for) instead of
 * "now". Used by lib/payroll.ts so Payroll and the Leave Balance display
 * can never silently disagree again.
 */
export const calculateAutomaticAccrualForMonth = (dateOfJoining: string | undefined, year: number, month1Indexed: number): number => {
  return monthsOfAutomaticAccrual(dateOfJoining, year, month1Indexed) * 2;
};

// Kept ONLY for scripts/seed-el-cl-opening-balances.js's one-time use: it
// needs the pre-split single-pool total (exactly as this always worked) to
// compute each employee's opening Earned/Casual split. No ongoing UI calls
// this anymore — see calculateElClBalances() below for the real, current
// math.
export const calculateAccruedLeaves = (dateOfJoining: string | undefined, leaves: LeaveRequest[] = [], inactiveSince?: string | null): number => {
  const months = calculateMonthsEmployed(dateOfJoining, inactiveSince);
  const automaticLeaves = months * 2;
  const manualLeaves = leaves.filter(l => (l.leaveType === "Manual Credit" || l.leaveType === "Manual Deduction") && l.status === "Approved").reduce((s, l) => s + l.days, 0);
  return automaticLeaves + manualLeaves;
};

// ============================================================================
// Earned Leave (EL) / Casual Leave (CL) — simple running balance
// ============================================================================
// Replaces the old "recompute from the employee's entire leave history
// every time" engine (opening balance + months-since-anchor formula) with
// a stored running balance per employee (profiles.el_balance/cl_balance,
// migration 53): a plain ledger that only ever moves forward from today -
// credited +1/+1 on the 1st of every month (app/api/cron/monthly-leave-
// credit), credited/debited immediately by an HR Manual Credit/Deduction,
// and debited by the Paid portion of an approved leave. None of that math
// happens in this file any more - it's enforced by a database trigger
// (leave_requests_balance_trigger, migration 53) so it can never be
// bypassed or disagree depending on which code path changed a leave's
// status. This file just reads the result.
//
// Casual Leave still resets to 0 every financial year (1 April) - also
// handled server-side (ensure_cl_fy_current, called by every balance read
// via get_leave_balances()), so it's never stale here either.

export interface LeaveCategoryBalance {
  available: number;
  pending: number;
}

export interface ElClBalances {
  earned: LeaveCategoryBalance;
  casual: LeaveCategoryBalance;
}

/**
 * The only thing this file exposes for "how much leave does this employee
 * have" - reads the live stored balance via get_leave_balances() (which
 * self-heals the CL financial-year reset first), and separately computes
 * "pending" as a live sum of this employee's currently-Pending requests in
 * each category (not stored - requests aren't deducted until approved, so
 * this is just a display/warning aid for the Apply Leave form, exactly as
 * before).
 */
export async function getElClBalances(userId: string, leaves: LeaveRequest[]): Promise<ElClBalances> {
  const supabase = createClient();
  // One automatic retry after a short pause before giving up - a transient
  // network drop (observed in practice when the app is reached over a LAN
  // network link rather than localhost) otherwise surfaces as a single
  // failed balance fetch with no user-visible recovery.
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500));
    const { data, error } = await supabase.rpc("get_leave_balances", { p_user_id: userId });
    if (!error) return finishElClBalances(data, leaves);
    lastError = error;
  }
  throw lastError;
}

function finishElClBalances(data: unknown, leaves: LeaveRequest[]): ElClBalances {
  const row = (Array.isArray(data) ? data[0] : data) as { el_balance?: number; cl_balance?: number } | null | undefined;
  const elBalance = Number(row?.el_balance ?? 0);
  const clBalance = Number(row?.cl_balance ?? 0);

  const pendingFor = (category: LeaveCategory) =>
    leaves
      .filter((l) => l.status === "Pending" && l.leaveCategory === category && l.leaveType !== "Manual Credit" && l.leaveType !== "Manual Deduction")
      .reduce((sum, l) => sum + l.days, 0);

  const elPending = pendingFor("Earned Leave");
  const clPending = pendingFor("Casual Leave");

  return {
    earned: { available: Math.max(0, elBalance - elPending), pending: elPending },
    casual: { available: Math.max(0, clBalance - clPending), pending: clPending },
  };
}

// ============================================================================
// Attendance <-> Leave (EL/CL) integration
// ============================================================================
// Three things live here:
//  1. The day-by-day leave-map + Sandwich Rule + balance-exhaustion math,
//     moved here from lib/payroll.ts so it has exactly one implementation -
//     Payroll's monthly LOP total and Attendance's per-day Paid/LOP badge
//     now both call the same function and can never silently disagree
//     (the project has already been bitten once this session by two
//     independent copies of near-identical leave math drifting apart).
//  2. getDailyLeavePaymentStatus() - the per-day read that Attendance needs
//     but Payroll never did (Payroll only ever needed the monthly total).
//  3. createAttendanceLinkedLeave() + the attendance-sync half of
//     updateLeaveStatus() above - the two directions that keep an
//     attendance day and its backing leave request pointed at each other
//     via attendance.leave_request_id, so neither side can double-count.

/**
 * Builds one category's day-by-day leave map (+ Sandwich Rule): which
 * calendar days does this employee's APPROVED, non-manual leave in this
 * category cover, and how much of that day (1 or 0.5) does it count for.
 * No date window any more - Casual Leave's financial-year reset now lives
 * entirely in the stored balance (profiles.cl_balance/cl_fy_year), not in
 * which leave rows this map considers, so a leave from a prior financial
 * year still shows correctly on a historical Attendance/Payroll view.
 */
export function computeCategoryLeaveMap(
  leaves: LeaveRequest[],
  category: LeaveCategory
): Map<string, number> {
  const categoryLeaves = leaves.filter(
    (l) => l.leaveCategory === category && l.status === "Approved" && l.leaveType !== "Manual Credit" && l.leaveType !== "Manual Deduction"
  );

  const leaveMap = new Map<string, number>();
  categoryLeaves.forEach((l) => {
    const start = dateOnlyToLocalDate(l.startDate);
    const end = dateOnlyToLocalDate(l.endDate);
    if (!start || !end) return;
    const curr = new Date(start);
    while (curr <= end) {
      const dateStr = toDateOnlyString(curr);
      const currentVal = leaveMap.get(dateStr) || 0;
      const dayVal = l.days === 0.5 && start.getTime() === end.getTime() ? 0.5 : 1;
      leaveMap.set(dateStr, Math.min(1, currentVal + dayVal));
      curr.setDate(curr.getDate() + 1);
    }
  });

  // Sandwich Rule: approved leave on a Friday AND the following Monday ->
  // the Saturday/Sunday in between count as leave too.
  const dates = Array.from(leaveMap.keys()).sort();
  dates.forEach((dateStr) => {
    const d = dateOnlyToLocalDate(dateStr);
    if (!d) return;
    if (d.getDay() === 5) {
      const nextMonday = new Date(d);
      nextMonday.setDate(d.getDate() + 3);
      const mondayStr = toDateOnlyString(nextMonday);
      if (leaveMap.has(mondayStr)) {
        const sat = new Date(d);
        sat.setDate(d.getDate() + 1);
        const sun = new Date(d);
        sun.setDate(d.getDate() + 2);
        leaveMap.set(toDateOnlyString(sat), 1);
        leaveMap.set(toDateOnlyString(sun), 1);
      }
    }
  });

  return leaveMap;
}

/** Splits one category's leave map into "taken before this month" / "taken in this month". */
export function splitLeaveMapByMonth(
  leaveMap: Map<string, number>,
  month: number,
  year: number
): { takenBeforeMonth: number; takenInMonth: number } {
  let takenBeforeMonth = 0;
  let takenInMonth = 0;
  leaveMap.forEach((val, dateStr) => {
    const d = dateOnlyToLocalDate(dateStr);
    if (!d) return;
    if (d.getFullYear() < year || (d.getFullYear() === year && d.getMonth() + 1 < month)) {
      takenBeforeMonth += val;
    } else if (d.getFullYear() === year && d.getMonth() + 1 === month) {
      takenInMonth += val;
    }
  });
  return { takenBeforeMonth, takenInMonth };
}

export interface CategoryMonthUsage {
  takenInMonth: number;
  paidInMonth: number;
  unpaidLeaves: number;
  leaveMap: Map<string, number>;
}

/**
 * Per-day Paid/LOP map for one category, built ONLY from each leave's own
 * stored paid_days/lop_days (set once, at approval time, by the
 * leave_requests_balance_trigger database trigger - migration 53): the
 * first paid_days worth of that leave's own days, in chronological order,
 * are Paid, the rest are LOP. Rows approved before that migration have
 * paid_days = null and are treated as fully Paid, so a historical month
 * never gets a new LOP day invented out of old history.
 *
 * Sandwich Rule days (the Saturday/Sunday between an Approved Friday and
 * the following Monday - added to computeCategoryLeaveMap above, not to
 * any single leave's own date range) inherit the following Monday's
 * Paid/LOP status, since they're a continuation of that same gap rather
 * than a day anyone separately applied for.
 */
function buildDayStatusMap(leaves: LeaveRequest[], category: LeaveCategory): Map<string, "Paid" | "LOP"> {
  const relevant = leaves.filter(
    (l) => l.leaveCategory === category && l.status === "Approved" && l.leaveType !== "Manual Credit" && l.leaveType !== "Manual Deduction"
  );

  const dayStatus = new Map<string, "Paid" | "LOP">();
  relevant.forEach((l) => {
    const start = dateOnlyToLocalDate(l.startDate);
    const end = dateOnlyToLocalDate(l.endDate);
    if (!start || !end) return;
    const totalPaid = l.paidDays ?? l.days;
    let cumulative = 0;
    const curr = new Date(start);
    while (curr <= end) {
      const dateStr = toDateOnlyString(curr);
      const dayVal = l.days === 0.5 && l.startDate === l.endDate ? 0.5 : 1;
      cumulative += dayVal;
      dayStatus.set(dateStr, cumulative <= totalPaid ? "Paid" : "LOP");
      curr.setDate(curr.getDate() + 1);
    }
  });

  Array.from(dayStatus.keys())
    .sort()
    .forEach((dateStr) => {
      const d = dateOnlyToLocalDate(dateStr);
      if (!d || d.getDay() !== 5) return;
      const nextMonday = new Date(d);
      nextMonday.setDate(d.getDate() + 3);
      const mondayStatus = dayStatus.get(toDateOnlyString(nextMonday));
      if (mondayStatus) {
        const sat = new Date(d);
        sat.setDate(d.getDate() + 1);
        const sun = new Date(d);
        sun.setDate(d.getDate() + 2);
        dayStatus.set(toDateOnlyString(sat), mondayStatus);
        dayStatus.set(toDateOnlyString(sun), mondayStatus);
      }
    });

  return dayStatus;
}

/**
 * One category's Paid/LOP totals for one specific month - shared by
 * lib/payroll.ts's calculateEmployeeLopAndLeaves (monthly totals) and
 * getDailyLeavePaymentStatus below (one specific day), both built from the
 * same per-day status map so they can never disagree.
 */
export function computeCategoryMonthUsage(leaves: LeaveRequest[], category: LeaveCategory, month: number, year: number): CategoryMonthUsage {
  const leaveMap = computeCategoryLeaveMap(leaves, category);
  const { takenInMonth } = splitLeaveMapByMonth(leaveMap, month, year);
  const dayStatus = buildDayStatusMap(leaves, category);

  let paidInMonth = 0;
  let unpaidLeaves = 0;
  leaveMap.forEach((val, dateStr) => {
    const d = dateOnlyToLocalDate(dateStr);
    if (!d || d.getFullYear() !== year || d.getMonth() + 1 !== month) return;
    if (dayStatus.get(dateStr) === "LOP") unpaidLeaves += val;
    else paidInMonth += val;
  });

  return { takenInMonth, paidInMonth, unpaidLeaves, leaveMap };
}

/** Display-only: was this SPECIFIC day Paid or LOP for this category? */
export function getDailyLeavePaymentStatus(leaves: LeaveRequest[], category: LeaveCategory, dateStr: string): "Paid" | "LOP" {
  return buildDayStatusMap(leaves, category).get(dateStr) || "Paid";
}

/**
 * Creates the single-day, Approved leave_requests row that backs an
 * HR-assigned EL/CL attendance entry when no real application already
 * covers that date. The caller (HRAttendanceDashboard's handleStatusChange)
 * is responsible for only calling this when attendance.leave_request_id is
 * still null for that day - once set, every later edit just reads it
 * instead, so this only ever runs once per day.
 *
 * `created_via_attendance: true` is the strict ownership flag the revert
 * path checks before auto-rejecting a row - never inferred from the
 * reason text alone.
 *
 * Race-condition handling: migration 52 adds a database-level unique
 * index on (user_id, start_date) where created_via_attendance = true, so
 * if two HR users submit for the same employee/day at the same instant,
 * the loser's insert fails with a Postgres unique-violation (23505)
 * instead of creating a duplicate row. On that specific error, this
 * re-fetches and returns the winner's row instead of throwing - the
 * caller ends up linked to whichever request actually won, and the UI
 * reflects the category that was actually recorded even if it differs
 * from what this particular caller tried to set.
 */
export const createAttendanceLinkedLeave = async (
  userId: string,
  fullName: string,
  category: LeaveCategory,
  dateStr: string,
  isHalfDay: boolean,
  role?: string,
  department?: string
): Promise<LeaveRequest> => {
  const supabase = createClient();
  const insertData: any = {
    user_id: userId,
    full_name: fullName,
    leave_type: "Leave",
    leave_category: category,
    start_date: dateStr,
    end_date: dateStr,
    days: isHalfDay ? 0.5 : 1,
    reason: "Marked via Attendance by HR/Admin",
    status: "Approved",
    created_via_attendance: true,
  };
  if (role) insertData.role = role;
  if (department) insertData.department = department;

  const { data, error } = await supabase.from("leave_requests").insert(insertData).select().single();
  if (error) {
    if (error.code === "23505") {
      const { data: existing, error: fetchErr } = await supabase
        .from("leave_requests")
        .select("*")
        .eq("user_id", userId)
        .eq("start_date", dateStr)
        .eq("created_via_attendance", true)
        .single();
      if (fetchErr) throw fetchErr;
      return fromRow(existing);
    }
    throw error;
  }
  return fromRow(data);
};

/** Today's calendar date in IST, at midnight - the floor below which this sync never writes. Same IST-pinning convention as calculateMonthsEmployed above. */
function todayIST(): Date {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * On approval only, writes the leave's category onto every attendance day
 * it covers and links that day back to this leave via leave_request_id -
 * so the Attendance calendar shows WHY the employee wasn't at work, and so
 * HR editing that day later knows a real application already explains it.
 *
 * Deliberately conservative in two ways:
 *   - Never touches a day before today (IST). A leave approved for a past
 *     date (e.g. a backfilled application) is reflected in the employee's
 *     EL/CL balance as normal, but the Attendance calendar for that day is
 *     left completely alone - "preserve all existing/historical attendance
 *     data" wins over auto-reflecting every approval, by explicit decision.
 *     If HR wants a specific past day to visibly show EL/CL, that's the
 *     Attendance screen's own manual EL/CL dropdown option, a deliberate
 *     per-day action, not this automatic side-effect of an approval.
 *   - For today/future days, a day already carrying real check-in/
 *     check-out timestamps, or already linked to a DIFFERENT leave
 *     request, is left completely untouched - this must never overwrite
 *     genuine attendance data or an existing link.
 */
async function linkApprovedLeaveToAttendance(leave: any): Promise<void> {
  const supabase = createClient();
  const start = dateOnlyToLocalDate(leave.start_date);
  const end = dateOnlyToLocalDate(leave.end_date);
  if (!start || !end) return;

  const floor = todayIST();
  if (end < floor) return; // the entire request is in the past - skip attendance sync entirely

  const category: LeaveCategory = leave.leave_category === "Casual Leave" ? "Casual Leave" : "Earned Leave";

  const { data: existingRows, error: fetchErr } = await supabase
    .from("attendance")
    .select("id, date, check_in_time, check_out_time, leave_request_id")
    .eq("user_id", leave.user_id)
    .gte("date", leave.start_date)
    .lte("date", leave.end_date);
  if (fetchErr) throw fetchErr;

  const byDate = new Map<string, any>((existingRows || []).map((r: any) => [r.date, r]));
  const isSingleHalfDay = leave.days === 0.5 && leave.start_date === leave.end_date;

  const curr = new Date(start);
  while (curr <= end) {
    if (curr < floor) {
      curr.setDate(curr.getDate() + 1);
      continue; // this specific day of a multi-day request is in the past - skip just this day
    }

    const dateStr = toDateOnlyString(curr);
    const existing = byDate.get(dateStr);

    if (existing) {
      const hasRealClock = !!existing.check_in_time || !!existing.check_out_time;
      const linkedToOther = !!existing.leave_request_id && existing.leave_request_id !== leave.id;
      if (!hasRealClock && !linkedToOther) {
        const { error } = await supabase
          .from("attendance")
          .update({ status: category, leave_request_id: leave.id, is_edited: true })
          .eq("id", existing.id);
        if (error) throw error;
      }
    } else {
      const { error } = await supabase.from("attendance").insert({
        user_id: leave.user_id,
        full_name: leave.full_name,
        role: leave.role || "Employee",
        date: dateStr,
        status: category,
        is_half_day: isSingleHalfDay,
        is_late: false,
        is_edited: true,
        working_seconds: 0,
        leave_request_id: leave.id,
      });
      if (error) throw error;
    }

    curr.setDate(curr.getDate() + 1);
  }
}
