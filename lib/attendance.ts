import { createClient } from "@/lib/supabase/client";
import { format, subDays, startOfMonth, endOfMonth, isSameDay } from "date-fns";
import { getUsHolidayName } from "./holidays";
import {
  isImmigrationWeekOffDate,
  determineCheckInFlags,
  determineCheckOutHalfDay,
  type CheckInFlags,
} from "./attendanceRules";
import { getShifts, isWeekOffForShift, legacyIsImmigration } from "./shifts";
import { getUserLeaves, getDailyLeavePaymentStatus, type LeaveRequest, type LeaveCategory } from "./leave";

/**
 * Finds the first Approved, non-manual leave request covering this exact
 * calendar date - used only to decide what a MISSING attendance day should
 * display as (see getUserAttendanceForMonth below). A leave approved before
 * the Attendance<->Leave sync feature existed (or one whose sync never ran
 * for some other reason) never gets its own attendance row written -
 * linkApprovedLeaveToAttendance (lib/leave.ts) deliberately never backfills
 * a day that is already in the past relative to when it runs, by design, to
 * preserve historical attendance data. Without this fallback, a day like
 * that renders as a plain, incorrect "Absent" forever, since the day has no
 * row for any later process to ever fix. Checking live leave history here
 * instead means the correct label appears immediately, with no backfill or
 * migration needed - confirmed root cause of a real incident (an approved
 * Casual Leave day showing as Absent on an employee's own Attendance page).
 */
export function findApprovedLeaveForDate(leaves: LeaveRequest[], dateStr: string): LeaveRequest | null {
  return (
    leaves.find(
      (l) =>
        l.status === "Approved" &&
        l.leaveType !== "Manual Credit" &&
        l.leaveType !== "Manual Deduction" &&
        l.startDate <= dateStr &&
        l.endDate >= dateStr
    ) || null
  );
}

export { isImmigrationWeekOffDate, determineCheckInFlags, determineCheckOutHalfDay };
export type { CheckInFlags };

export interface AttendanceRecord {
  id?: string;
  userId: string;
  fullName: string;
  role?: string;
  date: string; // YYYY-MM-DD
  checkInTime: string | null; // ISO timestamp
  checkOutTime: string | null; // ISO timestamp
  status: "Present" | "Checked In" | "Absent" | "On Leave" | "Week Off" | "Holiday (Paid)" | "Earned Leave" | "Casual Leave" | string;
  workingSeconds: number;
  isLate?: boolean;
  isHalfDay?: boolean;
  isEdited?: boolean;
  // Links an "Earned Leave"/"Casual Leave" day to the leave_requests row
  // that explains it (migration 52). Null for every ordinary day.
  leaveRequestId?: string | null;
}

function fromRow(row: any): AttendanceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    fullName: row.full_name,
    role: row.role || undefined,
    date: row.date,
    checkInTime: row.check_in_time,
    checkOutTime: row.check_out_time,
    status: row.status,
    workingSeconds: row.working_seconds,
    isLate: row.is_late,
    isHalfDay: row.is_half_day,
    isEdited: row.is_edited,
    leaveRequestId: row.leave_request_id ?? null,
  };
}

/**
 * Attendance is recorded in Indian time for everyone, always.
 *
 * Deriving it from the device clock would mean a laptop set to another
 * timezone â€” or simply set wrong â€” records a different day and time from
 * everyone else. Pinning the zone here makes a clock-in mean the same thing
 * no matter whose machine it came from.
 */
export const IST_TIME_ZONE = "Asia/Kolkata";
const IST_UTC_OFFSET = "+05:30"; // India has no daylight saving, so this is fixed.

/**
 * Renders an instant as an Indian clock time, whatever the device is set to.
 *
 * Used for the live clock on the attendance card: `toLocaleTimeString` without
 * an explicit zone follows the device, so a laptop on another timezone showed
 * 07:08 PM while India was on 04:39 AM.
 */
export const formatISTClock = (date: Date | null | undefined): string => {
  if (!date || Number.isNaN(date.getTime())) return "--:-- --";
  return date.toLocaleTimeString("en-US", {
    timeZone: IST_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

/** Calendar/clock parts of an instant as seen in India. */
export const istParts = (d: Date): Record<string, string> => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: IST_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    // h23 rather than hour12:false â€” the latter renders midnight as "24"
    // in some engines, which would roll the date forward by a day.
    hourCycle: "h23",
  }).formatToParts(d);

  const out: Record<string, string> = {};
  for (const { type, value } of parts) out[type] = value;
  
  // Apple/WebKit bug workaround: Some browsers ignore hourCycle/hour12 and return 12-hour format anyway.
  if (out.dayPeriod) {
    let h = parseInt(out.hour, 10);
    const isPM = out.dayPeriod.toLowerCase().includes("pm") || out.dayPeriod.toLowerCase().includes("p.m.");
    if (isPM && h < 12) h += 12;
    if (!isPM && h === 12) h = 0;
    out.hour = h.toString().padStart(2, "0");
  }
  
  return out;
};

/**
 * Formats an instant as an IST wall-clock string â€” "YYYY-MM-DDTHH:mm:ss.sss",
 * deliberately carrying no timezone designator.
 *
 * `check_in_time` / `check_out_time` are `timestamp` WITHOUT time zone, and
 * this app stores IST wall-clock in them rather than UTC, so the value read
 * straight out of the database matches the clock of the person who clocked in.
 * `toISOString()` must NOT be used here: it converts to UTC, which is what
 * previously made a 04:13 check-in land in the row as 22:43 the day before.
 */
const toLocalTimestamp = (d: Date): string => {
  const p = istParts(d);
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${ms}`;
};

/**
 * Parses a timestamp read back from the `attendance` table.
 *
 * Values are written by toLocalTimestamp above, i.e. local wall-clock with no
 * timezone designator â€” and per the ECMAScript spec a date-time string with no
 * designator is parsed as local time, so the round trip is exact.
 *
 * A value that DOES carry a zone is honoured as written. That covers rows
 * created before the switch to wall-clock storage (they were UTC, tagged or
 * not â€” see migration 15, which shifted the untagged ones) and anything a
 * `timestamptz` column would return.
 */
export const parseTimestamp = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  // Stored values are IST wall-clock with no designator, so IST is attached
  // explicitly rather than letting Date assume the viewer's own timezone â€”
  // otherwise HR opening the dashboard from a different zone would read every
  // check-in shifted. A value that already carries a zone is honoured as
  // written. Postgres hands back "YYYY-MM-DD HH:mm:ss"; the T form is what
  // Date parses consistently across browsers.
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  const d = new Date(hasZone ? s : `${s.replace(" ", "T")}${IST_UTC_OFFSET}`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Renders a stored attendance timestamp in Indian time, for every viewer. */
export const formatAttendanceTime = (value: string | null | undefined): string => {
  const d = parseTimestamp(value);
  if (!d) return "-";
  return d.toLocaleTimeString("en-US", {
    timeZone: IST_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

/**
 * Seconds worked, always DERIVED from the stored timestamps rather than
 * accumulated by a ticking counter.
 *
 * A counter that does `seconds + 1` on an interval drifts whenever the tab is
 * backgrounded (browsers throttle timers to once a minute), and double-counts
 * if the tick ever runs twice â€” which it did, so the clock advanced two
 * seconds per second. Recomputing from check-in is idempotent: it cannot
 * drift or double-count no matter how often, or how erratically, it runs.
 */
export const computeWorkedSeconds = (
  record: Pick<AttendanceRecord, "checkInTime" | "checkOutTime" | "workingSeconds">,
  nowMs: number = Date.now()
): number => {
  const start = parseTimestamp(record.checkInTime);
  if (!start) return record.workingSeconds || 0;
  const end = parseTimestamp(record.checkOutTime);
  const endMs = end ? end.getTime() : nowMs;
  return Math.max(0, Math.floor((endMs - start.getTime()) / 1000));
};

export const getLocalDateString = () => {
  const now = new Date();
  const p = istParts(now);
  
  // Shift Window Logic: 
  // If the employee clocks in between midnight (12:00 AM) and 6:00 AM, 
  // it logically belongs to the previous business day's night shift.
  if (Number(p.hour) < 6) {
    // Subtract 6 hours to safely roll the calendar date back by 1 day
    const yesterday = new Date(now.getTime() - 6 * 60 * 60 * 1000);
    const yp = istParts(yesterday);
    return `${yp.year}-${yp.month}-${yp.day}`;
  }
  
  return `${p.year}-${p.month}-${p.day}`;
};

/** The current month in India, as YYYY-MM. */
export const getISTYearMonth = () => {
  const p = istParts(new Date());
  return `${p.year}-${p.month}`;
};

/**
 * The last `count` months ending with the current Indian month, newest first,
 * as { value: "2026-08", label: "August 2026" }.
 *
 * Generated rather than listed literally: the month picker used to be a
 * hardcoded Mayâ€“Sep 2026 array defaulting to "July 2026", so it opened on a
 * month with no records and stopped working entirely outside that window.
 */
export const getRecentMonthOptions = (count = 12): { value: string; label: string }[] => {
  const p = istParts(new Date());
  const year = Number(p.year);
  const month = Number(p.month);

  return Array.from({ length: count }, (_, i) => {
    // Built in UTC purely as calendar arithmetic â€” Date handles the year
    // rollover, and reading back UTC parts keeps the device zone out of it.
    const d = new Date(Date.UTC(year, month - 1 - i, 1));
    const value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = d.toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "long",
      year: "numeric",
    });
    return { value, label };
  }).filter(opt => opt.value >= "2026-08");
};

export const checkIn = async (userId: string, fullName: string, role?: string, designation?: string) => {
  const supabase = createClient();
  const dateStr = getLocalDateString();

  const { data: existing } = await supabase
    .from("attendance")
    .select("*")
    .eq("user_id", userId)
    .eq("date", dateStr)
    .maybeSingle();

  if (existing) return fromRow(existing);

  const now = new Date();
  const p = istParts(now);
  const hour = Number(p.hour);
  const minute = Number(p.minute);

  // Shift detection logic based on role
  const isImmigration = role === "IMMIGRATION" || designation === "Immigration HR";
  const isWeekOff = isImmigration
    ? isImmigrationWeekOffDate(Number(p.year), Number(p.month), Number(p.day))
    : false;

  const { isLate, isAbsent } = determineCheckInFlags(hour, minute, isImmigration, isWeekOff);

  const insertData: any = {
    user_id: userId,
    full_name: fullName,
    role: role || null,
    date: dateStr,
    check_in_time: toLocalTimestamp(now),
    check_out_time: null,
    status: isAbsent ? "Absent" : "Checked In",
    working_seconds: 0,
    is_late: isLate,
    is_half_day: isLate, // Late comers automatically get a half day penalty
  };
  if (role) insertData.role = role;

  const { data, error } = await supabase.from("attendance").insert(insertData).select().single();

  if (error) {
    // Unique violation (raced with another check-in): fetch what won.
    const { data: raced } = await supabase
      .from("attendance")
      .select("*")
      .eq("user_id", userId)
      .eq("date", dateStr)
      .maybeSingle();
    if (raced) return fromRow(raced);
    throw error;
  }

  return fromRow(data);
};

/**
 * Live working-seconds ticker — calls the update_working_seconds() Postgres
 * function (supabase/migrations/00000000000034_restrict_attendance_direct_writes.sql)
 * instead of writing the table directly.
 *
 * Same call signature, same fire-and-forget usage at every call site — the
 * function does exactly what the direct update used to do (set
 * working_seconds on the caller's own still-open row), it just no longer
 * depends on the table's own RLS to permit a direct self-write.
 */
export const updateWorkingSeconds = async (docId: string, workingSeconds: number) => {
  const supabase = createClient();
  await supabase.rpc("update_working_seconds", { p_attendance_id: docId, p_seconds: workingSeconds });
};

/**
 * Server-authoritative clock-in — calls the clock_in() Postgres function
 * (supabase/migrations/00000000000033_server_side_clock_in_out.sql)
 * instead of writing the row directly from the browser.
 *
 * No arguments: the employee's identity, the official timestamp, and every
 * late/absent/half-day decision are all determined server-side from the
 * authenticated session and Postgres's own clock — none of it is supplied
 * by (or trusted from) this client.
 *
 * checkIn() above is left completely untouched as a fallback — this is a
 * new, separate function, not a modification of the old path.
 */
export const clockInServerSide = async (): Promise<AttendanceRecord> => {
  const supabase = createClient();
  const { data, error } = await supabase.rpc("clock_in");
  if (error) throw error;
  return fromRow(data);
};

/**
 * Server-authoritative clock-out — calls the clock_out() Postgres function.
 *
 * Only the attendance row id is sent; worked duration is derived
 * server-side from the stored check-in time and the database's own clock,
 * not trusted from this client. The function is idempotent — calling it
 * again on an already-closed record (including one an HR correction just
 * closed) returns the current row rather than erroring or fighting the
 * correction.
 *
 * checkOut() above is left completely untouched as a fallback.
 */
export const clockOutServerSide = async (attendanceId: string): Promise<AttendanceRecord> => {
  const supabase = createClient();
  const { data, error } = await supabase.rpc("clock_out", { p_attendance_id: attendanceId });
  if (error) throw error;
  return fromRow(data);
};

export interface ClockOutResult {
  record: AttendanceRecord;
  /**
   * True when this record had already been closed (most commonly the
   * auto-clockout cron winning a race) before this click's request reached
   * the server — i.e. this click did not do the closing. The record
   * returned is still the real, current row either way; this flag only
   * tells the caller whether to describe it as "you just clocked out" or
   * "this was already closed", so the UI never reports a plain success
   * when the outcome wasn't actually caused by this click.
   *
   * Calls clock_out_v2() (supabase/migrations/00000000000060_clock_out_already_closed_flag.sql),
   * a thin wrapper that delegates to the existing, unmodified clock_out()
   * for all actual work — clockOutServerSide() above is left completely
   * untouched as a fallback.
   */
  alreadyClosed: boolean;
}

export const clockOutServerSideV2 = async (attendanceId: string): Promise<ClockOutResult> => {
  const supabase = createClient();
  const { data, error } = await supabase.rpc("clock_out_v2", { p_attendance_id: attendanceId });
  if (error) throw error;
  return {
    record: fromRow(data.record),
    alreadyClosed: Boolean(data.already_closed),
  };
};

export const checkOut = async (docId: string, workingSeconds: number) => {
  const supabase = createClient();

  // Fetch the attendance record to get role and date for specific logic
  const { data: record } = await supabase
    .from("attendance")
    .select("role, date, profiles(designation)")
    .eq("id", docId)
    .single();

  const recordDesignation = (record?.profiles as any)?.designation;
  const isImmigration = record?.role === "IMMIGRATION" || recordDesignation === "Immigration HR";
  const isWeekOff = isImmigration && record?.date
    ? (() => {
        const [y, m, d] = record.date.split('-');
        return isImmigrationWeekOffDate(Number(y), Number(m), Number(d));
      })()
    : false;

  const isHalfDay = determineCheckOutHalfDay(workingSeconds, isImmigration, isWeekOff);

  const updatePayload: any = {
    check_out_time: toLocalTimestamp(new Date()),
    status: "Present",
    working_seconds: workingSeconds,
  };

  // We only set it if true so we don't overwrite an existing 'true' from a late check-in.
  if (isHalfDay) {
    updatePayload.is_half_day = true;
  }

  await supabase
    .from("attendance")
    .update(updatePayload)
    .eq("id", docId);
};

export const getTodayAttendance = async (userId: string) => {
  const supabase = createClient();
  const dateStr = getLocalDateString();

  // Two explicit, unambiguous questions instead of one "most recent row by
  // date" query. The old single query assumed every attendance row was
  // dated today or earlier - true until the Attendance<->Leave sync
  // (migration 52's linkApprovedLeaveToAttendance) started writing real
  // rows for FUTURE approved-leave dates. Once a row can be dated after
  // today, "take the single newest-dated row" can return a future leave
  // placeholder instead of an active session or today's own row, and the
  // old code had no way to recover from that (confirmed root cause of a
  // real incident: an employee genuinely checked in for today was shown
  // "Awaiting Clock In" because her own later-dated Casual Leave rows
  // sorted as more recent).

  // 1. Is there an active session right now, regardless of which day it
  // started? (A Night Shift check-in can be dated yesterday and still be
  // the correct answer today.) at most one row can ever have this status,
  // so this is never ambiguous no matter how many future-dated rows exist.
  const { data: activeSession, error: activeErr } = await supabase
    .from("attendance")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "Checked In")
    .maybeSingle();
  if (activeErr) throw activeErr;
  if (activeSession) return fromRow(activeSession);

  // 2. No active session - does TODAY's own date already have a row
  // (clocked in and out already, marked Absent, on an approved leave for
  // today, etc.)? Matched by exact date, never by "most recent", so a
  // future-dated row can never be picked up in its place.
  const { data: todayRow, error: todayErr } = await supabase
    .from("attendance")
    .select("*")
    .eq("user_id", userId)
    .eq("date", dateStr)
    .maybeSingle();
  if (todayErr) throw todayErr;
  if (todayRow) return fromRow(todayRow);

  // 3. Neither exists - today hasn't been touched yet.
  return null;
};

export const getAllTodayAttendance = async () => {
  const supabase = createClient();
  const dateStr = getLocalDateString();
  const { data, error } = await supabase.from("attendance").select("*").eq("date", dateStr);
  if (error) throw error;
  return (data || []).map(fromRow).filter(r => r.role !== "Admin");
};

export const getAttendanceByDate = async (dateStr: string) => {
  const supabase = createClient();
  const { data, error } = await supabase.from("attendance").select("*").eq("date", dateStr);
  if (error) throw error;
  return (data || []).map(fromRow).filter(r => r.role !== "Admin");
};

export const getUserAttendanceForMonth = async (userId: string, yearMonth: string) => {
  const supabase = createClient();
  
  // 1. Fetch user profile for dummy records
  const { data: profile } = await supabase.from("profiles").select("id, full_name, role, date_of_joining, designation, shift_id").eq("id", userId).maybeSingle();
  if (!profile) return [];
  if (profile.role === "Admin") return [];

  const [shifts, leaves] = await Promise.all([
    getShifts().catch(() => []),
    getUserLeaves(userId).catch(() => []),
  ]);
  const userShift = shifts.find((s) => s.id === profile.shift_id);

  // 2. Fetch actual attendance records
  const startDate = `${yearMonth}-01`;
  const [yearStr, monthStr] = yearMonth.split('-');
  const lastDay = new Date(parseInt(yearStr), parseInt(monthStr), 0).getDate();
  const endDate = `${yearMonth}-${lastDay}`;

  const { data, error } = await supabase
    .from("attendance")
    .select("*")
    .eq("user_id", userId)
    .gte("date", startDate)
    .lte("date", endDate)
    .order("date", { ascending: false });

  if (error) throw error;
  
  const existingRecords = (data || []).map(fromRow);
  const existingDates = new Set(existingRecords.map(r => r.date));
  
  // 3. Generate dates for the month up to today
  const [year, month] = yearMonth.split('-');
  const daysInMonth = new Date(Number(year), Number(month), 0).getDate();
  const todayStr = getLocalDateString();
  
  const paddedRecords = [...existingRecords];
  
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${month}-${String(d).padStart(2, '0')}`;
    
    // Don't pad future dates
    if (dateStr > todayStr) continue;
    
    // Don't pad dates before date_of_joining
    if (profile.date_of_joining && dateStr < profile.date_of_joining) continue;
    
    if (!existingDates.has(dateStr)) {
      const coveringLeave = findApprovedLeaveForDate(leaves, dateStr);
      if (coveringLeave) {
        paddedRecords.push({
          id: "leave-" + profile.id + "-" + dateStr,
          userId: profile.id,
          fullName: profile.full_name,
          role: profile.role,
          date: dateStr,
          checkInTime: null,
          checkOutTime: null,
          status: coveringLeave.leaveCategory,
          workingSeconds: 0,
          isLate: false,
          isHalfDay: false,
          leaveRequestId: coveringLeave.id ?? null,
        });
        continue;
      }

      const isWeekend = userShift
        ? isWeekOffForShift(userShift, Number(year), Number(month), d)
        : (() => {
            // Fallback if a profile somehow has no matching shift row
            // (should not happen post-migration-35 backfill) — reproduces
            // the exact pre-shift-table logic so display never regresses.
            const dDay = new Date(Number(year), Number(month) - 1, d).getDay();
            const isLastSaturday = dDay === 6 && new Date(Number(year), Number(month) - 1, d + 7).getMonth() !== Number(month) - 1;
            return legacyIsImmigration(profile.role, profile.designation)
              ? dDay === 0 || isLastSaturday
              : dDay === 0 || dDay === 6;
          })();
      const usHolidayName = getUsHolidayName(dateStr);
      
      paddedRecords.push({
        id: (usHolidayName ? "holiday-" : isWeekend ? "weekoff-" : "absent-") + profile.id + "-" + dateStr,
        userId: profile.id,
        fullName: profile.full_name,
        role: profile.role,
        date: dateStr,
        checkInTime: null,
        checkOutTime: null,
        status: usHolidayName ? "Holiday (Paid)" : (isWeekend ? "Week Off" : "Absent"),
        workingSeconds: 0,
        isLate: false,
        isHalfDay: false,
      });
    }
  }
  
  // Final safety filter: remove any records (even existing DB ones) before the joining date
  const finalRecords = profile.date_of_joining 
    ? paddedRecords.filter(r => r.date >= profile.date_of_joining)
    : paddedRecords;
    
  // Sort descending by date
  finalRecords.sort((a, b) => b.date.localeCompare(a.date));
  
  return finalRecords;
};

/** One day's cell for the company-wide monthly report - a short display label plus the color bucket an Excel exporter can map to a fill color. */
export interface MonthlyReportDay {
  date: string;
  label: string;
  kind: "present" | "half-day" | "absent" | "week-off" | "holiday" | "leave-paid" | "leave-lop" | "blank";
  checkInTime: string | null;
  checkOutTime: string | null;
  workedSeconds: number | null;
}

export interface MonthlyReportEmployee {
  userId: string;
  fullName: string;
  employeeId: string;
  department: string;
  designation: string;
  days: MonthlyReportDay[];
}

/**
 * Builds every active (non-Admin) employee's full month, for the whole
 * company at once, with the same accuracy as getUserAttendanceForMonth
 * (approved-leave fallback before Absent, Paid/LOP labeling identical to
 * what Payroll will actually deduct) - but WITHOUT looping that
 * per-employee function once per person. Everything is fetched as a
 * handful of company-wide, date-ranged queries up front (one for
 * attendance, one for leave, one for profiles, shifts already module-
 * cached), then every employee's day-by-day row is assembled from that
 * same in-memory batch. For a single month at this company's size this is
 * a few hundred KB fetched once, not 30-40 separate round trips.
 */
export const getCompanyAttendanceForMonth = async (yearMonth: string): Promise<{ daysInMonth: number; employees: MonthlyReportEmployee[] }> => {
  const supabase = createClient();

  const [yearStr, monthStr] = yearMonth.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const daysInMonth = new Date(year, month, 0).getDate();
  const startDate = `${yearMonth}-01`;
  const endDate = `${yearMonth}-${String(daysInMonth).padStart(2, "0")}`;
  const todayStr = getLocalDateString();

  const [profilesRes, shifts, attendanceRes, leavesRes] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, full_name, employee_id, role, department, designation, date_of_joining, shift_id")
      .neq("role", "Admin")
      .eq("status", "Active"),
    getShifts().catch(() => []),
    supabase
      .from("attendance")
      .select("user_id, date, status, is_half_day, is_late, check_in_time, check_out_time, working_seconds")
      .gte("date", startDate)
      .lte("date", endDate),
    supabase
      .from("leave_requests")
      .select("user_id, leave_type, leave_category, start_date, end_date, days, status, paid_days, lop_days, counted_in_opening_balance")
      .eq("status", "Approved")
      .lte("start_date", endDate)
      .gte("end_date", startDate),
  ]);

  if (profilesRes.error) throw profilesRes.error;
  if (attendanceRes.error) throw attendanceRes.error;
  if (leavesRes.error) throw leavesRes.error;

  const profiles = profilesRes.data || [];

  const attendanceByUser = new Map<string, Map<string, { status: string; isHalfDay: boolean; isLate: boolean; checkInTime: string | null; checkOutTime: string | null; workingSeconds: number | null }>>();
  (attendanceRes.data || []).forEach((row: { user_id: string; date: string; status: string; is_half_day: boolean; is_late: boolean; check_in_time: string | null; check_out_time: string | null; working_seconds: number | null }) => {
    const perDay = attendanceByUser.get(row.user_id) || new Map();
    perDay.set(row.date, {
      status: row.status,
      isHalfDay: !!row.is_half_day,
      isLate: !!row.is_late,
      checkInTime: row.check_in_time,
      checkOutTime: row.check_out_time,
      workingSeconds: row.working_seconds,
    });
    attendanceByUser.set(row.user_id, perDay);
  });

  const leavesByUser = new Map<string, LeaveRequest[]>();
  (leavesRes.data || []).forEach((row: { user_id: string; leave_type: string; leave_category: string; start_date: string; end_date: string; days: number; status: string; paid_days: number | null; lop_days: number | null; counted_in_opening_balance: boolean }) => {
    const mapped: LeaveRequest = {
      userId: row.user_id,
      fullName: "",
      department: "",
      leaveType: row.leave_type,
      leaveCategory: row.leave_category === "Casual Leave" ? "Casual Leave" : "Earned Leave",
      startDate: row.start_date,
      endDate: row.end_date,
      days: row.days,
      reason: "",
      status: row.status as "Approved" | "Rejected" | "Pending",
      appliedOn: "",
      countedInOpeningBalance: !!row.counted_in_opening_balance,
      paidDays: row.paid_days ?? null,
      lopDays: row.lop_days ?? null,
    };
    const list = leavesByUser.get(row.user_id) || [];
    list.push(mapped);
    leavesByUser.set(row.user_id, list);
  });

  const employees: MonthlyReportEmployee[] = profiles.map((profile: { id: string; full_name: string; employee_id: string | null; role: string; department: string | null; designation: string | null; date_of_joining: string | null; shift_id: string | null }) => {
    const perDayAttendance = attendanceByUser.get(profile.id) || new Map();
    const userLeaves = leavesByUser.get(profile.id) || [];
    const userShift = shifts.find((s) => s.id === profile.shift_id);
    const isImmigration = legacyIsImmigration(profile.role, profile.designation);

    const days: MonthlyReportDay[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${yearMonth}-${String(d).padStart(2, "0")}`;

      const noClock = { checkInTime: null, checkOutTime: null, workedSeconds: null };

      if (dateStr > todayStr || (profile.date_of_joining && dateStr < profile.date_of_joining)) {
        days.push({ date: dateStr, label: "-", kind: "blank", ...noClock });
        continue;
      }

      const existing = perDayAttendance.get(dateStr);
      if (existing) {
        const clock = {
          checkInTime: existing.checkInTime,
          checkOutTime: existing.checkOutTime,
          workedSeconds: existing.checkInTime ? computeWorkedSeconds({ checkInTime: existing.checkInTime, checkOutTime: existing.checkOutTime, workingSeconds: existing.workingSeconds || 0 }) : null,
        };
        if (existing.status === "Earned Leave" || existing.status === "Casual Leave") {
          const category = existing.status as LeaveCategory;
          const paid = getDailyLeavePaymentStatus(userLeaves, category, dateStr) === "Paid";
          const short = category === "Earned Leave" ? "EL" : "CL";
          days.push({ date: dateStr, label: `${short} (${paid ? "Paid" : "LOP"})`, kind: paid ? "leave-paid" : "leave-lop", ...clock });
        } else if (existing.isHalfDay) {
          days.push({ date: dateStr, label: "Half Day", kind: "half-day", ...clock });
        } else if (existing.status === "Absent") {
          days.push({ date: dateStr, label: "Absent", kind: "absent", ...clock });
        } else if (existing.status === "Week Off") {
          days.push({ date: dateStr, label: "Week Off", kind: "week-off", ...clock });
        } else if (existing.status === "Holiday (Paid)") {
          days.push({ date: dateStr, label: "Holiday", kind: "holiday", ...clock });
        } else {
          days.push({ date: dateStr, label: existing.status === "Checked In" ? "Checked In" : "Present", kind: "present", ...clock });
        }
        continue;
      }

      const coveringLeave = findApprovedLeaveForDate(userLeaves, dateStr);
      if (coveringLeave) {
        const paid = getDailyLeavePaymentStatus(userLeaves, coveringLeave.leaveCategory, dateStr) === "Paid";
        const short = coveringLeave.leaveCategory === "Earned Leave" ? "EL" : "CL";
        days.push({ date: dateStr, label: `${short} (${paid ? "Paid" : "LOP"})`, kind: paid ? "leave-paid" : "leave-lop", ...noClock });
        continue;
      }

      const usHolidayName = getUsHolidayName(dateStr);
      if (usHolidayName) {
        days.push({ date: dateStr, label: "Holiday", kind: "holiday", ...noClock });
        continue;
      }

      const isWeekOff = userShift
        ? isWeekOffForShift(userShift, year, month, d)
        : (() => {
            const dDay = new Date(year, month - 1, d).getDay();
            const isLastSaturday = dDay === 6 && new Date(year, month - 1, d + 7).getMonth() !== month - 1;
            return isImmigration ? dDay === 0 || isLastSaturday : dDay === 0 || dDay === 6;
          })();
      if (isWeekOff) {
        days.push({ date: dateStr, label: "Week Off", kind: "week-off", ...noClock });
        continue;
      }

      days.push({ date: dateStr, label: "Absent", kind: "absent", ...noClock });
    }

    return {
      userId: profile.id,
      fullName: profile.full_name,
      employeeId: profile.employee_id || "-",
      department: profile.department || profile.role || "",
      designation: profile.designation || "",
      days,
    };
  });

  employees.sort((a, b) => a.fullName.localeCompare(b.fullName));

  return { daysInMonth, employees };
};

export const updateAttendanceStatus = async (
  id: string,
  status: string,
  isHalfDay: boolean,
  userId?: string,
  dateStr?: string,
  fullName?: string,
  role?: string,
  // Pass a leave_requests id to link this day to it (EL/CL), explicit
  // `null` to clear an existing link (moving away from EL/CL), or omit to
  // leave whatever link already exists untouched.
  leaveRequestId?: string | null
) => {
  const supabase = createClient();

  if ((id.startsWith('absent-') || id.startsWith('weekoff-') || id.startsWith('holiday-')) && userId && dateStr) {
    // This record doesn't exist in the DB yet, insert it
    const { error } = await supabase.from("attendance").insert({
      user_id: userId,
      full_name: fullName || 'Unknown',
      role: role || 'Employee',
      date: dateStr,
      status: status,
      is_half_day: isHalfDay,
      is_late: false,
      is_edited: true,
      working_seconds: 0,
      leave_request_id: leaveRequestId ?? null,
    });
    if (error) throw error;
  } else {
    // Update existing record
    const payload: any = {
      status,
      is_half_day: isHalfDay,
      is_late: false, // Manually clear late penalty
      is_edited: true, // Mark as edited by HR
    };

    if (status === 'Absent') {
      payload.working_seconds = 0;
    }
    if (leaveRequestId !== undefined) {
      payload.leave_request_id = leaveRequestId;
    }

    const { error } = await supabase
      .from("attendance")
      .update(payload)
      .eq("id", id);

    if (error) throw error;
  }
};



