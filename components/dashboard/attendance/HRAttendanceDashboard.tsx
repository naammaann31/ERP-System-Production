"use client";

import { useState, useEffect, useMemo } from "react";
import { CheckCircle2, XCircle, Clock, Search, Filter, ChevronDown, PenLine, CalendarRange } from "lucide-react";
import { getAttendanceByDate, getAllTodayAttendance, AttendanceRecord, getLocalDateString, formatAttendanceTime, updateAttendanceStatus, findApprovedLeaveForDate } from "@/lib/attendance";
import { exportMonthlyAttendanceReport } from "@/lib/attendanceMonthlyExport";
import { type LeaveRequest } from "@/lib/leave";
import { getShifts, isWeekOffForShift, legacyIsImmigration } from "@/lib/shifts";
import { getUsHolidayName } from "@/lib/holidays";
import { createClient } from "@/lib/supabase/client";
import { createAttendanceLinkedLeave, type LeaveCategory } from "@/lib/leave";
import { useAuth } from "@/components/providers/AuthProvider";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";

import { Button } from "@/components/ui/button";
import { motion, AnimatePresence } from "framer-motion";
import EmployeeDetailsModal from "./EmployeeDetailsModal";
import LeaveDayBadge from "./LeaveDayBadge";

const formatTime = formatAttendanceTime;

const getStatusBadge = (status: string, isHalfDay?: boolean, isLate?: boolean, isEdited?: boolean) => {
  let badge;
  if (isHalfDay) {
    badge = <Badge variant="warning" className="bg-amber-50 text-amber-700 border-amber-200">Half Day</Badge>;
  } else {
    switch (status) {
      case "Present": badge = <Badge variant="success" className="bg-emerald-50 text-emerald-600 border-emerald-200">Present</Badge>; break;
      case "Checked In": badge = <Badge variant="success" className="bg-emerald-50 text-emerald-600 border-emerald-200">Clocked In</Badge>; break;
      case "Holiday (Paid)": badge = <Badge variant="info" className="bg-purple-50 text-purple-600 border-purple-200">Holiday</Badge>; break;
      case "Leave": badge = <Badge variant="secondary" className="bg-orange-50 text-orange-600 border-orange-200">Leave</Badge>; break;
      case "WFH": badge = <Badge variant="info" className="bg-blue-50 text-blue-600 border-blue-200">WFH</Badge>; break;
      case "Absent": badge = <Badge variant="destructive" className="bg-red-50 text-red-600 border-red-200">Absent</Badge>; break;
      case "Late": badge = <Badge variant="warning" className="bg-amber-50 text-amber-600 border-amber-200">Late</Badge>; break;
      case "Week Off": badge = <Badge variant="outline" className="bg-slate-50 text-slate-500">Week Off</Badge>; break;
      default: badge = <Badge>{status}</Badge>;
    }
  }

  if (isEdited) {
    return (
      <div className="flex items-center gap-1.5">
        {badge}
        <Badge variant="outline" className="bg-blue-50/50 text-blue-600 border-blue-200/60 text-[10px] px-1.5 py-0 flex items-center gap-1 font-medium">
          <PenLine className="w-2.5 h-2.5" />
          Edited
        </Badge>
      </div>
    );
  }
  return badge;
};

const hrStats = [
  { title: "Total Present Today", value: "0", trend: "+12%", trendUp: true, icon: CheckCircle2, color: "text-emerald-600", bg: "bg-emerald-100", accent: "bg-emerald-500" },
  { title: "Total Absent", value: "0", trend: "-2%", trendUp: true, icon: XCircle, color: "text-red-600", bg: "bg-red-100", accent: "bg-red-500" },
  { title: "On Leave", value: "0", trend: "0%", trendUp: true, icon: Clock, color: "text-blue-600", bg: "bg-blue-100", accent: "bg-blue-500" },
  { title: "Late / Half Day", value: "0", trend: "0", trendUp: false, icon: Clock, color: "text-orange-600", bg: "bg-orange-100", accent: "bg-orange-500" },
];

export default function HRAttendanceDashboard() {
  const { profile } = useAuth();
  const [searchTerm, setSearchTerm] = useState("");

  // Only Admin/HR can edit attendance status; OPS_HR gets the same
  // company-wide table but read-only (enforced again server-side by the
  // attendance_insert/attendance_update RLS policies).
  const canEditAttendance = profile?.role === "Admin" || profile?.role === "HR";

  const handleStatusChange = async (record: AttendanceRecord, newStatusOption: string) => {
    const isLeaveOption = newStatusOption === "earned-leave" || newStatusOption === "casual-leave";
    const supabase = createClient();

    // Moving AWAY from an EL/CL day that's linked to a backing leave
    // request: only auto-reject that request if ALL of the following hold -
    // a reason-string guess is not strict enough on its own:
    //   1. created_via_attendance is TRUE - a real, dedicated flag set only
    //      by createAttendanceLinkedLeave(), never by a real employee
    //      application (migration 52).
    //   2. its status is still "Approved" - if it's already Rejected
    //      there's nothing to undo; if it somehow isn't Approved, don't
    //      touch it.
    //   3. no payroll record exists yet for that leave's month/year for
    //      this employee - once a payslip has actually been generated
    //      using this day, silently reverting it here would desync the
    //      employee's live balance from a payroll record that's supposed
    //      to stay frozen. In that case HR is told to handle it manually
    //      instead of this screen quietly rewriting history.
    // If any of these fail, refuse the change and point HR to the Leave
    // tab - the Attendance dropdown must never silently alter a real
    // application, or a leave that already fed a finalized payslip.
    if (!isLeaveOption && record.leaveRequestId && (record.status === "Earned Leave" || record.status === "Casual Leave")) {
      const { data: linkedLeave } = await supabase
        .from("leave_requests")
        .select("id, start_date, status, created_via_attendance")
        .eq("id", record.leaveRequestId)
        .maybeSingle();

      if (!linkedLeave || !linkedLeave.created_via_attendance || linkedLeave.status !== "Approved") {
        toast.error("This day is covered by a leave application — manage it from the Leave tab instead.");
        return;
      }

      const leaveDate = new Date(linkedLeave.start_date);
      const { count: payrollCount } = await supabase
        .from("payrolls")
        .select("id", { count: "exact", head: true })
        .eq("user_id", record.userId)
        .eq("month", leaveDate.getMonth() + 1)
        .eq("year", leaveDate.getFullYear());

      if ((payrollCount || 0) > 0) {
        toast.error("Payroll has already been generated for this month — adjust it there instead of reverting this day.");
        return;
      }

      try {
        await supabase.from("leave_requests").update({ status: "Rejected" }).eq("id", record.leaveRequestId);
      } catch (e) {
        console.error("Failed to reject HR-authored attendance leave entry", e);
      }
    }

    if (isLeaveOption) {
      const category: LeaveCategory = newStatusOption === "earned-leave" ? "Earned Leave" : "Casual Leave";

      // Already linked to a DIFFERENT category than the one just picked
      // (e.g. this day shows Earned Leave and HR picks Casual Leave):
      // never silently relabel the attendance row while leave_request_id
      // still points at the old category's leave - that would desync the
      // two. Require reverting to a plain status first, then re-assigning.
      if (record.leaveRequestId && record.status !== category) {
        toast.error(`This day is already linked to ${record.status} — revert it to a plain status first, then re-assign.`);
        return;
      }

      try {
        let leaveRequestId = record.leaveRequestId || null;
        // Only create a backing leave row the first time - once
        // leave_request_id is set, every later edit just reflects it, so a
        // given day is never deducted twice. createAttendanceLinkedLeave
        // itself handles the rare case where another HR user's click wins
        // the race (a DB-level unique index, migration 52) by returning
        // the winning row instead of throwing.
        if (!leaveRequestId) {
          const newLeave = await createAttendanceLinkedLeave(record.userId, record.fullName, category, record.date, false, record.role);
          leaveRequestId = newLeave.id || null;
          if (newLeave.leaveCategory !== category) {
            toast(`Already recorded as ${newLeave.leaveCategory} for this day by another update.`);
          }
          await updateAttendanceStatus(record.id as string, newLeave.leaveCategory, false, record.userId, record.date, record.fullName, record.role, leaveRequestId);
          toast.success("Attendance status updated");
          setRecords(prev => prev.map(emp =>
            emp.id === record.id ? { ...emp, status: newLeave.leaveCategory, isHalfDay: false, isLate: false, isEdited: true, leaveRequestId } : emp
          ));
          return;
        }

        await updateAttendanceStatus(record.id as string, category, false, record.userId, record.date, record.fullName, record.role, leaveRequestId);
        toast.success("Attendance status updated");
        setRecords(prev => prev.map(emp =>
          emp.id === record.id ? { ...emp, status: category, isHalfDay: false, isLate: false, isEdited: true, leaveRequestId } : emp
        ));
      } catch (e) {
        toast.error("Failed to update status");
        console.error(e);
      }
      return;
    }

    let newStatus: AttendanceRecord["status"] = "Present";
    let isHalfDay = false;
    const isActiveShift = Boolean(record.checkInTime && !record.checkOutTime);

    // Safety check: Prevent forcing an active shift to complete if HR is just removing a penalty
    if (newStatusOption === "present") {
      newStatus = isActiveShift ? "Checked In" : "Present";
      isHalfDay = false;
    } else if (newStatusOption === "half-day") {
      newStatus = isActiveShift ? "Checked In" : "Present";
      isHalfDay = true;
    } else if (newStatusOption === "absent") {
      newStatus = "Absent";
    } else if (newStatusOption === "week-off") {
      newStatus = "Week Off";
    } else if (newStatusOption === "holiday") {
      newStatus = "Holiday (Paid)";
    }

    try {
      // Leaving an EL/CL status clears the link (null) - every other
      // transition leaves whatever link already exists (there never
      // should be one) alone.
      const clearLink = record.status === "Earned Leave" || record.status === "Casual Leave" ? null : undefined;
      await updateAttendanceStatus(record.id as string, newStatus, isHalfDay, record.userId, record.date, record.fullName, record.role, clearLink);
      toast.success("Attendance status updated");
      // update local state
      setRecords(prev => prev.map(emp =>
        emp.id === record.id ? { ...emp, status: newStatus, isHalfDay, isLate: false, isEdited: true, leaveRequestId: clearLink === null ? null : emp.leaveRequestId } : emp
      ));
    } catch (e) {
      toast.error("Failed to update status");
      console.error(e);
    }
  };

  // Always query by the current business day. The app stores timestamps in IST
  // wall-clock, but JS Date() is local. getLocalDateString wraps istParts() to
  // give the true Indian date, shifted back to yesterday if it's before 6:00 AM
  // YESTERDAY â€” so an early-morning shift showed an empty table because it
  // was querying the wrong day.
  const [selectedDate, setSelectedDate] = useState(getLocalDateString);
  const [filterLate, setFilterLate] = useState(false);
  const [filterAbsent, setFilterAbsent] = useState(false);
  const [filterPresent, setFilterPresent] = useState(false);
  const [selectedDepartment, setSelectedDepartment] = useState("All");
  const [isDeptDropdownOpen, setIsDeptDropdownOpen] = useState(false);

  const formatDepartment = (dept: string) => {
    if (dept === "All") return "All Departments";
    if (dept === "OPS_HR") return "Ops HR";
    if (dept === "HR") return "HR";
    if (dept === "IT") return "IT";
    if (dept === "SOCIAL_MEDIA") return "Social Media";
    return dept.charAt(0).toUpperCase() + dept.slice(1).toLowerCase();
  };

  const [selectedEmployee, setSelectedEmployee] = useState<{ id: string, name: string } | null>(null);

  // Whole-month, all-employees Excel report - Admin/HR only (deliberately
  // narrower than OPS_HR's read access to the rest of this page).
  const canDownloadMonthlyReport = profile?.role === "Admin" || profile?.role === "HR";
  const [monthlyReportMonth, setMonthlyReportMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  });
  const [downloadingMonthlyReport, setDownloadingMonthlyReport] = useState(false);

  const handleDownloadMonthlyReport = async () => {
    setDownloadingMonthlyReport(true);
    try {
      await exportMonthlyAttendanceReport(monthlyReportMonth);
    } catch (e) {
      console.error("Failed to generate monthly attendance report", e);
      toast.error("Failed to generate the monthly report.");
    } finally {
      setDownloadingMonthlyReport(false);
    }
  };

  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const departments = useMemo(() => {
    const roles = new Set(records.map(r => r.role).filter(Boolean));
    return ["All", ...Array.from(roles)] as string[];
  }, [records]);

  useEffect(() => {
    const fetchRecords = async () => {
      setLoading(true);
      const supabase = createClient();
      
      // Fetch today's records
      const data = await getAttendanceByDate(selectedDate);
      
      // Fetch all employees
      const { data: profiles } = await supabase.from("profiles").select("id, full_name, role, date_of_joining, designation, shift_id").neq("role", "Admin").eq("status", "Active");
      const shifts = await getShifts().catch(() => []);

      // Covers the same gap already fixed in lib/attendance.ts's
      // getUserAttendanceForMonth (used by the employee's own Attendance
      // view): a day with no attendance row at all defaulted straight to
      // "Absent" without ever checking whether an approved leave actually
      // covers it - a leave approved before the Attendance<->Leave sync
      // existed, or one the sync never ran for, never gets its own
      // attendance row. One query for every employee's leave covering THIS
      // single selected date (cheap - a handful of rows, not per-employee).
      const { data: leavesForDate } = await supabase
        .from("leave_requests")
        .select("user_id, leave_type, leave_category, start_date, end_date, status")
        .eq("status", "Approved")
        .lte("start_date", selectedDate)
        .gte("end_date", selectedDate);
      const leavesByUser = new Map<string, LeaveRequest[]>();
      (leavesForDate || []).forEach((row: { user_id: string; leave_type: string; leave_category: string; start_date: string; end_date: string; status: string }) => {
        const mapped: LeaveRequest = {
          userId: row.user_id,
          fullName: "",
          department: "",
          leaveType: row.leave_type,
          leaveCategory: row.leave_category === "Casual Leave" ? "Casual Leave" : "Earned Leave",
          startDate: row.start_date,
          endDate: row.end_date,
          days: 0,
          reason: "",
          status: row.status as "Approved" | "Rejected" | "Pending",
          appliedOn: "",
          countedInOpeningBalance: false,
          paidDays: null,
          lopDays: null,
        };
        const list = leavesByUser.get(row.user_id) || [];
        list.push(mapped);
        leavesByUser.set(row.user_id, list);
      });

      let mergedRecords = data;

      if (profiles) {
          // Built from explicit Y/M/D numbers rather than parsing the
          // "YYYY-MM-DD" string directly — `new Date("2026-10-19")` is
          // parsed as UTC midnight, and reading it back with .getDay()
          // reads the VIEWER'S OWN device timezone, so a laptop set to
          // e.g. EST would see the wrong weekday (and therefore wrongly
          // fall back to "Week Off"/"Absent" for a real Present day). This
          // construction form is local-to-local with no UTC round-trip, so
          // it's correct no matter what timezone the viewing device is set
          // to — same pattern already used safely in
          // lib/attendance.ts's getUserAttendanceForMonth.
          const [selYear, selMonth, selDay] = selectedDate.split("-").map(Number);
          const dDate = new Date(selYear, selMonth - 1, selDay);
          const usHolidayName = getUsHolidayName(selectedDate);

          // Filter out profiles whose joining date is after the selected date
          const validProfiles = profiles.filter(p => !p.date_of_joining || p.date_of_joining <= selectedDate);

          mergedRecords = validProfiles.map(profile => {
             const existing = data.find(r => r.userId === profile.id);
             if (existing) return existing;

             const coveringLeave = findApprovedLeaveForDate(leavesByUser.get(profile.id) || [], selectedDate);
             if (coveringLeave) {
               return {
                 id: "leave-" + profile.id + "-" + selectedDate,
                 userId: profile.id,
                 fullName: profile.full_name,
                 role: profile.role,
                 date: selectedDate,
                 checkInTime: null,
                 checkOutTime: null,
                 status: coveringLeave.leaveCategory,
                 workingSeconds: 0,
                 isLate: false,
                 isHalfDay: false,
               };
             }

             const profileShift = shifts.find(s => s.id === (profile as any).shift_id);
             const isProfileWeekOff = profileShift
               ? isWeekOffForShift(profileShift, selYear, selMonth, selDay)
               : (() => {
                   // Fallback if a profile somehow has no matching shift row
                   // (should not happen post-migration-35 backfill).
                   const dDay = dDate.getDay();
                   const isLastSaturday = dDay === 6 && new Date(selYear, selMonth - 1, selDay + 7).getMonth() !== selMonth - 1;
                   return legacyIsImmigration(profile.role, profile.designation)
                     ? dDay === 0 || isLastSaturday
                     : dDay === 0 || dDay === 6;
                 })();
             
             return {
               id: (usHolidayName ? "holiday-" : isProfileWeekOff ? "weekoff-" : "absent-") + profile.id + "-" + selectedDate,
               userId: profile.id,
               fullName: profile.full_name,
               role: profile.role,
               date: selectedDate,
               checkInTime: null,
               checkOutTime: null,
               status: usHolidayName ? "Holiday (Paid)" : (isProfileWeekOff ? "Week Off" : "Absent"),
               workingSeconds: 0,
               isLate: false,
               isHalfDay: false,
             };
           });
      }
      
      setRecords(mergedRecords);
      setLoading(false);
    };
    fetchRecords();
  }, [selectedDate]);

  const filteredEmployees = records.filter(emp => {
    const matchesSearch = emp.fullName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      emp.status.toLowerCase().includes(searchTerm.toLowerCase());
    
    const matchesDept = selectedDepartment === "All" || emp.role === selectedDepartment;
    
    // We treat filters as mutually exclusive for best UX
    if (filterPresent) {
        return matchesSearch && matchesDept && emp.status !== "Absent";
    } else if (filterAbsent) {
        return matchesSearch && matchesDept && emp.status === "Absent";
    } else if (filterLate) {
        return matchesSearch && matchesDept && (emp.isLate || emp.isHalfDay);
    }
    
    return matchesSearch && matchesDept;
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight">Company Attendance</h1>
          <p className="text-slate-500 mt-1 text-sm font-medium">Overview of today's attendance metrics</p>
        </div>
        <div className="flex items-center gap-3 w-full md:w-auto">
          <input 
            type="date" 
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
            className="w-full md:w-auto bg-white flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-slate-800 font-medium ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          />
          {canDownloadMonthlyReport && (
            <>
              <input
                type="month"
                value={monthlyReportMonth}
                onChange={(e) => setMonthlyReportMonth(e.target.value)}
                className="bg-white flex h-10 rounded-md border border-input px-3 py-2 text-sm text-slate-800 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              />
              <Button
                onClick={handleDownloadMonthlyReport}
                disabled={downloadingMonthlyReport}
                variant="outline"
                className="flex items-center gap-2 bg-white hover:bg-slate-50 transition-colors shadow-sm text-slate-700 font-medium disabled:opacity-60"
              >
                <CalendarRange className="w-4 h-4" /> {downloadingMonthlyReport ? "Preparing..." : "Monthly Report"}
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 xl:grid-cols-4 gap-3 md:gap-4">
        {hrStats.map((stat, i) => {
          let val = stat.value;
          if (stat.title === "Total Present Today") {
            val = records.filter(r => r.status !== "Absent").length.toString();
          } else if (stat.title === "Total Absent") {
            val = records.filter(r => r.status === "Absent").length.toString();
          } else if (stat.title === "Late / Half Day") {
            val = records.filter(r => r.isLate || r.isHalfDay).length.toString();
          }

          const isFilterActive = (filterLate && stat.title === "Late / Half Day") || (filterAbsent && stat.title === "Total Absent") || (filterPresent && stat.title === "Total Present Today");

          return (
            <motion.div
              key={stat.title}
              onClick={() => {
        if (stat.title === "Late / Half Day") { setFilterLate(!filterLate); setFilterAbsent(false); setFilterPresent(false); }
        if (stat.title === "Total Absent") { setFilterAbsent(!filterAbsent); setFilterLate(false); setFilterPresent(false); }
        if (stat.title === "Total Present Today") { setFilterPresent(!filterPresent); setFilterLate(false); setFilterAbsent(false); }
    }}
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: i * 0.1, ease: "easeOut" }}
              className={`bg-white rounded-2xl p-4 border shadow-sm flex flex-col justify-between hover:-translate-y-1 hover:shadow-lg hover:shadow-slate-200/50 transition-all duration-300 group ${(stat.title === "Late / Half Day" || stat.title === "Total Absent" || stat.title === "Total Present Today") ? "cursor-pointer" : "cursor-default"} relative overflow-hidden ${isFilterActive ? "border-orange-500 ring-2 ring-orange-500/20" : "border-slate-100"}`}
            >
              <div className="absolute inset-0 bg-gradient-to-br from-transparent to-slate-50/80 opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none" />
              <div className={`absolute bottom-0 left-1/2 -translate-x-1/2 w-0 h-1 ${stat.accent} group-hover:w-full transition-all duration-500 ease-out`} />
              
              <div className="flex justify-between items-start mb-2 relative z-10">
                <div className={`p-2 rounded-xl ${stat.bg} ${stat.color} shadow-inner`}>
                  <stat.icon className="w-5 h-5" />
                </div>
                
              </div>
              <div className="relative z-10">
                <h3 className="text-slate-500 text-xs font-semibold mb-0.5">{stat.title}</h3>
                <p className="text-2xl font-black text-slate-800 tracking-tight">{val}</p>
              </div>
            </motion.div>
          );
        })}
      </div>

      <Card className="border-0 shadow-sm ring-1 ring-slate-200/60 rounded-2xl">
        <div className="bg-slate-50/80 border-b border-slate-100 p-4 sm:px-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 rounded-t-2xl">
          <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
            <span className="w-2 h-6 rounded-full bg-[#4f46e5]"></span>
            Employee Details
          </h2>
          <div className="flex w-full sm:w-auto items-center gap-3">
            <div className="relative">
              <button
                onClick={() => setIsDeptDropdownOpen(!isDeptDropdownOpen)}
                className="flex items-center justify-between h-10 w-44 sm:w-52 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-[#4f46e5]/30 focus:border-[#4f46e5] transition-all"
              >
                <span className="truncate">{formatDepartment(selectedDepartment)}</span>
                <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform duration-200 ${isDeptDropdownOpen ? 'rotate-180' : ''}`} />
              </button>

              <AnimatePresence>
                {isDeptDropdownOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setIsDeptDropdownOpen(false)} />
                    <motion.div
                      initial={{ opacity: 0, y: -10, scale: 0.95 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -10, scale: 0.95 }}
                      transition={{ duration: 0.15, ease: "easeOut" }}
                      className="absolute z-50 w-full mt-2 bg-white border border-slate-100 rounded-xl shadow-xl overflow-hidden py-1"
                    >
                      {departments.map((dept) => (
                        <button
                          key={dept}
                          onClick={() => {
                            setSelectedDepartment(dept);
                            setIsDeptDropdownOpen(false);
                          }}
                          className={`w-full flex items-center justify-between px-4 py-2.5 text-sm transition-colors ${
                            selectedDepartment === dept 
                              ? 'bg-[#4f46e5]/5 text-[#4f46e5] font-bold border-l-2 border-[#4f46e5]' 
                              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900 border-l-2 border-transparent font-medium'
                          }`}
                        >
                          {formatDepartment(dept)}
                          {selectedDepartment === dept && <CheckCircle2 className="w-3.5 h-3.5 text-[#4f46e5]" />}
                        </button>
                      ))}
                    </motion.div>
                  </>
                )}
              </AnimatePresence>
            </div>
            <div className="relative flex-1 sm:w-64">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input 
                placeholder="Search employees..." 
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-slate-800 ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 pl-9 pr-4 h-9 bg-white border-slate-200 focus:ring-[#4f46e5]/20 focus:border-[#4f46e5]"
              />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          {loading ? (
            <div className="py-20 text-center text-slate-500 flex flex-col items-center justify-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[#4f46e5] mb-4"></div>
              <p className="font-medium">Loading records...</p>
            </div>
          ) : (
            <div className="overflow-x-auto w-full max-w-full">
<table className="w-full text-sm text-left">
              <thead className="text-[11px] text-slate-500 uppercase bg-white border-b border-slate-100 tracking-wider">
                <tr>
                  <th className="px-5 py-4 font-bold">Employee</th>
                  <th className="px-5 py-4 font-bold">Check In</th>
                  <th className="px-5 py-4 font-bold">Check Out</th>
                  <th className="px-5 py-4 font-bold">Status</th>
                  <th className="px-5 py-4 font-bold">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {filteredEmployees.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-6 py-12 text-center">
                      <div className="bg-slate-50/50 rounded-2xl p-8 max-w-sm mx-auto border border-slate-100/50">
                        <div className="w-12 h-12 bg-white rounded-full flex items-center justify-center mx-auto mb-3 shadow-sm border border-slate-100">
                          <Search className="w-5 h-5 text-slate-300" />
                        </div>
                        <p className="text-slate-500 font-medium text-sm">No employees found matching your search criteria.</p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  filteredEmployees.map((record) => (
                    <tr key={record.id} className="bg-white hover:bg-slate-50/80 transition-colors group">
                      <td className="px-5 py-3">
                        <button 
                          onClick={() => setSelectedEmployee({ id: record.userId, name: record.fullName })}
                          className="text-left font-bold text-slate-900 hover:text-blue-600 transition-colors focus:outline-none"
                        >
                          {record.fullName}
                        </button>
                        <div className="text-[10px] text-slate-400 font-medium uppercase tracking-wider">{record.role || 'Employee'}</div>
                      </td>
                      <td className="px-5 py-3 text-slate-600 font-medium">
                        {formatTime(record.checkInTime)}
                      </td>
                      <td className="px-5 py-3 text-slate-600 font-medium">
                        {formatTime(record.checkOutTime)}
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap">
                        {record.status === "Earned Leave" || record.status === "Casual Leave" ? (
                          <LeaveDayBadge userId={record.userId} date={record.date} category={record.status as LeaveCategory} isEdited={record.isEdited} />
                        ) : (
                          getStatusBadge(record.status, record.isHalfDay, record.isLate, record.isEdited)
                        )}
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap">
                          {canEditAttendance ? (
                            <select
                              className="text-xs border-slate-200 rounded-md py-1 px-2"
                              value={
                                record.status === "Earned Leave" ? "earned-leave" :
                                record.status === "Casual Leave" ? "casual-leave" :
                                record.status === "Holiday (Paid)" ? "holiday" : record.status === "Week Off" ? "week-off" : record.status === "Absent" ? "absent" : (record.isHalfDay ? "half-day" : "present")
                              }
                              onChange={(e) => handleStatusChange(record, e.target.value)}
                            >
                              <option value="present">Present</option>
                              <option value="half-day">Half Day</option>
                              <option value="absent">Absent</option>
                              <option value="week-off">Week Off</option>
                              <option value="holiday">Holiday</option>
                              <option value="earned-leave">Earned Leave (EL)</option>
                              <option value="casual-leave">Casual Leave (CL)</option>
                            </select>
                          ) : (
                            <span className="text-xs text-slate-400 italic">
                              {record.status === "Earned Leave" ? "Earned Leave" : record.status === "Casual Leave" ? "Casual Leave" : record.status === "Holiday (Paid)" ? "Holiday" : record.status === "Week Off" ? "Week Off" : record.status === "Absent" ? "Absent" : (record.isHalfDay ? "Half Day" : "Present")}
                            </span>
                          )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
</div>
          )}
        </div>
      </Card>
      <AnimatePresence>
        {selectedEmployee && (
          <EmployeeDetailsModal 
            employee={selectedEmployee} 
            onClose={() => setSelectedEmployee(null)} 
          />
        )}
      </AnimatePresence>
    </div>
  );
}




