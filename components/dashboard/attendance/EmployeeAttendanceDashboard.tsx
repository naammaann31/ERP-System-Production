"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/components/providers/AuthProvider";
import { toast } from "sonner";
import LeaveDayBadge from "./LeaveDayBadge";
import {
  CalendarDays,
  Clock,
  Download,
  Filter,
  Search,
  TrendingUp,
  TrendingDown,
  ChevronDown,
  Check
} from "lucide-react";
import {
  getUserAttendanceForMonth,
  getTodayAttendance,
  clockInServerSide,
  clockOutServerSideV2,
  updateWorkingSeconds,
  computeWorkedSeconds,
  formatAttendanceTime,
  getISTYearMonth,
  getLocalDateString,
  getRecentMonthOptions,
  parseTimestamp,
  istParts,
  AttendanceRecord
} from "@/lib/attendance";

const formatTime = formatAttendanceTime;

const formatDuration = (totalSeconds: number) => {
  if (!totalSeconds) return "-";
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  return `${hrs.toString().padStart(2, '0')}h ${mins.toString().padStart(2, '0')}m`;
};

const getStatusBadge = (status: string, isHalfDay?: boolean, isLate?: boolean) => {
  if (isHalfDay) {
    return <Badge variant="warning" className="bg-amber-50 text-amber-700 border-amber-200">Half Day</Badge>;
  }

  switch (status) {
    case "Present": return <Badge variant="success" className="bg-emerald-50 text-emerald-600 border-emerald-200">Present</Badge>;
    case "Checked In": return <Badge variant="success" className="bg-emerald-50 text-emerald-600 border-emerald-200">Clocked In</Badge>;
    case "Holiday (Paid)": return <Badge variant="info" className="bg-purple-50 text-purple-600 border-purple-200">Holiday</Badge>;
    case "Leave": return <Badge variant="secondary" className="bg-orange-50 text-orange-600 border-orange-200">Leave</Badge>;
    case "WFH": return <Badge variant="info" className="bg-blue-50 text-blue-600 border-blue-200">WFH</Badge>;
    case "Absent": return <Badge variant="destructive" className="bg-red-50 text-red-600 border-red-200">Absent</Badge>;
    case "Late": return <Badge variant="warning" className="bg-amber-50 text-amber-600 border-amber-200">Late</Badge>;
    case "Week Off": return <Badge variant="outline" className="bg-slate-50 text-slate-500">Week Off</Badge>;
    default: return <Badge>{status}</Badge>;
  }
};

const employeeStats = [
  { title: "Attendance Rate", value: "-", trend: "-", trendUp: true, icon: TrendingUp, color: "text-green-600", bg: "bg-green-100", accent: "bg-green-500" },
  { title: "Avg. Login Time", value: "-", trend: "-", trendUp: true, icon: Clock, color: "text-blue-600", bg: "bg-blue-100", accent: "bg-blue-500" },
  { title: "Avg. Logout Time", value: "-", trend: "-", trendUp: true, icon: Clock, color: "text-purple-600", bg: "bg-purple-100", accent: "bg-purple-500" },
  { title: "Late Arrivals", value: "-", trend: "-", trendUp: false, icon: TrendingDown, color: "text-red-600", bg: "bg-red-100", accent: "bg-red-500" },
];

export default function EmployeeAttendanceDashboard() {
  const { profile } = useAuth();
  const [searchTerm, setSearchTerm] = useState("");
  const [activeFilter, setActiveFilter] = useState<"all" | "late" | "absent" | "present">("all");
  
  const [selectedMonth, setSelectedMonth] = useState(getISTYearMonth());
  const monthOptions = useMemo(() => getRecentMonthOptions(6), []);
  
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Click outside listener for dropdown
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const [monthRecords, setMonthRecords] = useState<AttendanceRecord[]>([]);
  const [loading, setLoading] = useState(true);

  // Clock-in/out state
  const [todayRecord, setTodayRecord] = useState<AttendanceRecord | null>(null);
  const [clockLoading, setClockLoading] = useState(false);
  const [liveSeconds, setLiveSeconds] = useState(0);

  // Clock status
  const isNotClockedIn = !todayRecord;
  const isClockedIn = todayRecord?.status === "Checked In";
  const isClockedOut = todayRecord?.status === "Present";

  // Fetch today's attendance
  useEffect(() => {
    if (!profile?.uid) return;
    getTodayAttendance(profile.uid).then((rec) => {
      setTodayRecord(rec);
      if (rec && rec.status === "Checked In" && rec.checkInTime) {
        setLiveSeconds(computeWorkedSeconds(rec));
      } else if (rec) {
        setLiveSeconds(rec.workingSeconds || 0);
      }
    });
  }, [profile]);

  // Live timer
  useEffect(() => {
    if (!isClockedIn) return;
    const interval = setInterval(() => {
      if (todayRecord?.checkInTime) {
        setLiveSeconds(computeWorkedSeconds(todayRecord));
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [isClockedIn, todayRecord]);

  // Update Firestore working seconds every 30 seconds
  useEffect(() => {
    if (!isClockedIn || !todayRecord?.id) return;
    const interval = setInterval(() => {
      updateWorkingSeconds(todayRecord.id!, liveSeconds);
    }, 30000);
    return () => clearInterval(interval);
  }, [isClockedIn, todayRecord, liveSeconds]);

  const handleClockIn = async () => {
    if (!profile?.uid || clockLoading) return;
    setClockLoading(true);
    try {
      // Server-authoritative: identity comes from the session, the
      // official timestamp and every late/absent decision are computed by
      // the database, not this client. See clock_in() in
      // supabase/migrations/00000000000033_server_side_clock_in_out.sql.
      const rec = await clockInServerSide();
      setTodayRecord(rec);
      setLiveSeconds(0);
    } catch (error: any) {
      console.error("Error during check in:", error);
      toast.error(`Check in failed: ${error.message || "Please try again."}`);
    } finally {
      setClockLoading(false);
    }
  };

  const handleClockOut = async () => {
    if (!profile?.uid || !todayRecord?.id || clockLoading) return;
    setClockLoading(true);
    try {
      // Worked duration is derived server-side from the stored check-in
      // time, not sent from here — see clock_out()'s comments.
      const { record: rec, alreadyClosed } = await clockOutServerSideV2(todayRecord.id);
      setTodayRecord(rec);
      setLiveSeconds(rec.workingSeconds || 0);
      if (alreadyClosed) {
        // This click didn't actually close the record — it was already
        // closed (most commonly the auto-clockout cron) before the
        // request arrived. Say so plainly instead of staying silent, so
        // the real outcome is never mistaken for "you just clocked out".
        toast.warning(
          `Your attendance was already marked "${rec.status}" before this click reached the server — nothing was changed just now.`
        );
      }
    } catch (error: any) {
      console.error("Error during check out:", error);
      toast.error(`Check out failed: ${error.message || "Please try again."}`);
    } finally {
      setClockLoading(false);
    }
  };

  // Fetch month's attendance
  useEffect(() => {
    if (!profile?.uid) return;
    setLoading(true);
    getUserAttendanceForMonth(profile.uid, selectedMonth).then((data) => {
      // Sort the records by date descending so the most recent is at the top
      setMonthRecords(data.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
      setLoading(false);
    });
  }, [profile, selectedMonth]);

  

  
  const stats = useMemo(() => {
    // Merge todayRecord into monthRecords for real-time accuracy
    let effectiveRecords = [...monthRecords];
    if (todayRecord && todayRecord.date) {
      const idx = effectiveRecords.findIndex(r => r.date === todayRecord.date);
      if (idx >= 0) {
        effectiveRecords[idx] = { ...effectiveRecords[idx], ...todayRecord };
      } else if (todayRecord.date.startsWith(selectedMonth)) {
        effectiveRecords.push(todayRecord);
      }
    }

    // 1. Attendance Rate
    const workingDays = effectiveRecords.filter(r => r.status !== "Week Off");
    const presentDays = workingDays.filter(r => r.status === "Present" || r.status === "Checked In" || r.status === "Holiday (Paid)" || r.status === "WFH");
    const attendanceRate = workingDays.length > 0
      ? `${Math.round((presentDays.length / workingDays.length) * 100)}%`
      : "-";

    // 2. Avg. Login Time
    const checkInRecords = effectiveRecords.filter(r => r.checkInTime);
    let avgLoginTime = "-";
    if (checkInRecords.length > 0) {
      let totalMinutes = 0;
      let validCount = 0;
      checkInRecords.forEach(r => {
        const d = parseTimestamp(r.checkInTime);
        if (d) {
          const p = istParts(d);
          totalMinutes += Number(p.hour) * 60 + Number(p.minute);
          validCount++;
        }
      });
      if (validCount > 0) {
        const avgMins = Math.round(totalMinutes / validCount);
        const avgHour24 = Math.floor(avgMins / 60) % 24;
        const avgMin = avgMins % 60;
        const period = avgHour24 >= 12 ? "PM" : "AM";
        const avgHour12 = avgHour24 % 12 || 12;
        avgLoginTime = `${String(avgHour12).padStart(2, '0')}:${String(avgMin).padStart(2, '0')} ${period}`;
      }
    }

    // 3. Avg. Logout Time
    const checkOutRecords = effectiveRecords.filter(r => r.checkOutTime);
    let avgLogoutTime = "-";
    if (checkOutRecords.length > 0) {
      let totalMinutes = 0;
      let validCount = 0;
      checkOutRecords.forEach(r => {
        const d = parseTimestamp(r.checkOutTime);
        if (d) {
          const p = istParts(d);
          totalMinutes += Number(p.hour) * 60 + Number(p.minute);
          validCount++;
        }
      });
      if (validCount > 0) {
        const avgMins = Math.round(totalMinutes / validCount);
        const avgHour24 = Math.floor(avgMins / 60) % 24;
        const avgMin = avgMins % 60;
        const period = avgHour24 >= 12 ? "PM" : "AM";
        const avgHour12 = avgHour24 % 12 || 12;
        avgLogoutTime = `${String(avgHour12).padStart(2, '0')}:${String(avgMin).padStart(2, '0')} ${period}`;
      }
    }

    // 4. Late Arrivals
    const lateArrivals = effectiveRecords.filter(r => r.isLate).length.toString();

    return {
      attendanceRate,
      avgLoginTime,
      avgLogoutTime,
      lateArrivals
    };
  }, [monthRecords, todayRecord]);

  const displayRecords = monthRecords.filter(record => {
    const matchesSearch = record.date.includes(searchTerm) || record.status.toLowerCase().includes(searchTerm.toLowerCase());
    
    let matchesFilter = true;
    if (activeFilter === "late") {
      matchesFilter = record.isLate === true || record.status === "Late";
    } else if (activeFilter === "absent") {
      matchesFilter = record.status === "Absent" || record.status === "Leave" || record.isHalfDay === true;
    } else if (activeFilter === "present") {
      matchesFilter = record.status === "Present" || record.status === "Checked In" || record.status === "WFH";
    }

    return matchesSearch && matchesFilter;
  });

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 bg-white p-5 rounded-2xl border border-slate-100 shadow-sm">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight">My Attendance</h1>
          <p className="text-slate-500 mt-1 text-sm font-medium">Track your daily clock-ins and working hours</p>
        </div>

        <div className="flex flex-col md:flex-row w-full md:w-auto items-stretch md:items-center gap-3">
          <div className="relative" ref={dropdownRef}>
            <button 
              onClick={() => setDropdownOpen(!dropdownOpen)}
              className="w-full md:w-auto bg-white flex items-center justify-between h-10 rounded-xl border border-slate-200 pl-4 pr-3 py-2 text-sm text-slate-800 font-semibold cursor-pointer hover:bg-slate-50 transition-all focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 min-w-[200px] shadow-sm"
            >
              <div className="flex items-center">
                <CalendarDays className="h-4 w-4 text-slate-400 mr-2" />
                {monthOptions.find(opt => opt.value === selectedMonth)?.label || "Select Month"}
              </div>
              <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform duration-200 ${dropdownOpen ? 'rotate-180' : ''}`} />
            </button>
            
            <AnimatePresence>
              {dropdownOpen && (
                <motion.div
                  initial={{ opacity: 0, y: -10, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -10, scale: 0.95 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  className="absolute right-0 md:left-0 mt-2 w-full md:w-56 bg-white rounded-xl shadow-xl border border-slate-100 py-1.5 z-50 overflow-hidden"
                >
                  {monthOptions.map(opt => (
                    <button
                      key={opt.value}
                      onClick={() => {
                        setSelectedMonth(opt.value);
                        setDropdownOpen(false);
                      }}
                      className={`w-full text-left px-4 py-2.5 text-sm font-medium transition-colors flex items-center justify-between ${
                        selectedMonth === opt.value 
                          ? 'bg-blue-50/50 text-blue-700' 
                          : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                      }`}
                    >
                      {opt.label}
                      {selectedMonth === opt.value && <Check className="w-4 h-4 text-blue-600" />}
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <Button className="flex-1 md:flex-none bg-blue-600 hover:bg-blue-700 rounded-xl shadow-md shadow-blue-500/20">
            <Download className="h-4 w-4 mr-2" /> Export
          </Button>
        </div>
      </div>

      {/* Premium Analytics Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 xl:grid-cols-4 gap-3 md:gap-4">
        {employeeStats.map((stat, i) => {
          let val = stat.value;
          if (stat.title === "Attendance Rate") val = stats.attendanceRate;
          if (stat.title === "Avg. Login Time") val = stats.avgLoginTime;
          if (stat.title === "Avg. Logout Time") val = stats.avgLogoutTime;
          if (stat.title === "Late Arrivals") val = stats.lateArrivals;

          return (
            <motion.div
              key={stat.title}
              onClick={() => {
                if (stat.title === "Late Arrivals") {
                  setActiveFilter(prev => prev === "late" ? "all" : "late");
                } else if (stat.title === "Attendance Rate") {
                  setActiveFilter(prev => prev === "absent" ? "all" : "absent");
                } else if (stat.title === "Avg. Login Time" || stat.title === "Avg. Logout Time") {
                  setActiveFilter(prev => prev === "present" ? "all" : "present");
                }
              }}
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: i * 0.1, ease: "easeOut" }}
              className={`bg-white rounded-2xl p-4 border shadow-sm flex flex-col justify-between hover:-translate-y-1 hover:shadow-lg hover:shadow-slate-200/50 transition-all duration-300 group cursor-pointer relative overflow-hidden ${
                (stat.title === "Late Arrivals" && activeFilter === "late") || 
                (stat.title === "Attendance Rate" && activeFilter === "absent") ||
                ((stat.title === "Avg. Login Time" || stat.title === "Avg. Logout Time") && activeFilter === "present")
                  ? `ring-2 ring-offset-2 ${
                      stat.title === "Late Arrivals" ? "ring-red-500" : 
                      stat.title === "Attendance Rate" ? "ring-green-500" : 
                      "ring-blue-500"
                    } border-transparent` 
                  : "border-slate-100"
              }`}
            >
              <div className="absolute inset-0 bg-gradient-to-br from-transparent to-slate-50/80 opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none" />
              <div className={`absolute bottom-0 left-1/2 -translate-x-1/2 w-0 h-1 ${stat.accent} group-hover:w-full transition-all duration-500 ease-out`} />

              <div className="flex items-center justify-between mb-3 relative z-10">
                <div className={`p-2 rounded-xl ${stat.bg} ${stat.color} group-hover:scale-110 group-hover:rotate-3 transition-transform duration-300 ease-out`}>
                  <stat.icon className="h-4 w-4" />
                </div>
                
              </div>
              <div className="relative z-10">
                <p className="text-2xl md:text-3xl font-black text-slate-800 tracking-tight group-hover:text-slate-900 transition-colors duration-300">{val}</p>
                <p className="text-[11px] md:text-xs font-semibold text-slate-500 mt-0.5">{stat.title}</p>
              </div>
            </motion.div>
          );
        })}
      </div>

      {/* Main Data Table Area */}
      <motion.div
        initial={{ opacity: 0, y: 15 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.4 }}
      >
        <Card className="rounded-2xl border-slate-100 shadow-sm overflow-hidden">
          <CardHeader className="border-b border-slate-100 bg-white px-5 py-4">
            <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
              <CardTitle className="text-lg font-bold text-slate-800">Attendance Log</CardTitle>
              <div className="flex flex-col sm:flex-row gap-3 w-full md:w-auto">
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="text"
                    placeholder="Search records..."
                    className="w-full sm:w-56 pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent transition-all font-medium placeholder:text-slate-400"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="text-[11px] text-slate-500 uppercase bg-slate-50/80 border-b border-slate-100">
                  <tr>
                    <th className="px-5 py-3 font-bold tracking-wider">Date</th>
                    <th className="px-5 py-3 font-bold tracking-wider">Clock In</th>
                    <th className="px-5 py-3 font-bold tracking-wider">Clock Out</th>
                    <th className="px-5 py-3 font-bold tracking-wider">Work Hrs</th>
                    <th className="px-5 py-3 font-bold tracking-wider">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {loading ? (
                    <tr>
                      <td colSpan={5} className="px-5 py-8 text-center text-slate-500">Loading attendance...</td>
                    </tr>
                  ) : displayRecords.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-5 py-8 text-center text-slate-500">No attendance records found for this period.</td>
                    </tr>
                  ) : (
                    displayRecords.map((record) => (
                      <tr key={record.id} className="hover:bg-slate-50/50 transition-colors group cursor-default">
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="font-bold text-slate-800 group-hover:text-blue-600 transition-colors">{record.date}</div>
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap font-semibold text-slate-600">
                          {formatTime(record.checkInTime)}
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap font-semibold text-slate-600">
                          {formatTime(record.checkOutTime)}
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="font-bold text-slate-800">
                            {record.status === "Checked In" && todayRecord && record.id === todayRecord.id
                              ? formatDuration(liveSeconds)
                              : formatDuration(computeWorkedSeconds(record))}
                          </div>
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap">
                          {record.status === "Earned Leave" || record.status === "Casual Leave" ? (
                            <LeaveDayBadge userId={record.userId} date={record.date} category={record.status as "Earned Leave" | "Casual Leave"} isEdited={record.isEdited} />
                          ) : (
                            getStatusBadge(record.status, record.isHalfDay, record.isLate)
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </div>
  );
}
