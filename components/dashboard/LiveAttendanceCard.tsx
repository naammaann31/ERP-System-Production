"use client";

import { useState, useEffect, useRef } from "react";
import { CheckCircle2, Clock, LogOut, LogIn, Info, X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { useAuth } from "@/components/providers/AuthProvider";
import { toast } from "sonner";
import {
  clockInServerSide,
  clockOutServerSideV2,
  istParts,
  updateWorkingSeconds,
  computeWorkedSeconds,
  formatISTClock,
  AttendanceRecord
} from "@/lib/attendance";
import { useTodayAttendance } from "@/components/dashboard/TodayAttendanceProvider";
import { getShifts, isWeekOffForShift, type Shift } from "@/lib/shifts";
import { isPastHalfShiftCutoff } from "@/lib/attendanceRules";

export default function LiveAttendanceCard() {
  const { profile } = useAuth();
  const { record: sharedRecord, loading: sharedLoading, setRecord: setSharedRecord } = useTodayAttendance();
  const [currentTime, setCurrentTime] = useState<Date | null>(null);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [isCheckedIn, setIsCheckedIn] = useState(false);
  const [workingSeconds, setWorkingSeconds] = useState(0);
  const [attendanceRecord, setAttendanceRecord] = useState<AttendanceRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [showClockOutConfirm, setShowClockOutConfirm] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const syncIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const recordRef = useRef<AttendanceRecord | null>(null);

  useEffect(() => {
    getShifts().then(setShifts).catch(() => setShifts([]));
  }, []);

  // Today's attendance record now comes from TodayAttendanceProvider
  // (shared with TopStats/WeeklyOverview) instead of this component
  // fetching it independently — see that file for why. This component
  // still owns the actual check-in/check-out mutations further down; it
  // pushes its result back into the shared record via setSharedRecord()
  // so the other two widgets pick up the change immediately too.
  useEffect(() => {
    setCurrentTime(new Date());

    if (!sharedLoading) {
      if (sharedRecord) {
        setAttendanceRecord(sharedRecord);
        if (sharedRecord.status === "Checked In") {
          setIsCheckedIn(true);
          setWorkingSeconds(computeWorkedSeconds(sharedRecord));
        } else if (sharedRecord.status === "Present") {
          // Already checked out for the day
          setIsCheckedIn(false);
          setWorkingSeconds(computeWorkedSeconds(sharedRecord));
        }
      }
      setLoading(false);
    }
  }, [sharedRecord, sharedLoading]);

  useEffect(() => {
    // Recompute from the check-in timestamp each tick rather than adding a
    // second. The old version called setWorkingSeconds INSIDE a
    // setIsCheckedIn updater; updater functions must be pure, and React
    // double-invokes them in development to surface exactly this â€” which is
    // what made the clock run at two seconds per second.
    //
    // The record is read through a ref so the tick stays pure and the
    // interval does not need to be town down and rebuilt on every change.
    const interval = setInterval(() => {
      setCurrentTime(new Date());
      const rec = recordRef.current;
      if (rec && rec.status === "Checked In") {
        setWorkingSeconds(computeWorkedSeconds(rec));
      }
    }, 1000);

    return () => clearInterval(interval);
  }, []);

  // Mirror of attendanceRecord for the interval above to read.
  useEffect(() => {
    recordRef.current = attendanceRecord;
  }, [attendanceRecord]);

  // Sync working seconds to Firestore every minute to prevent data loss on unexpected refresh
  useEffect(() => {
    if (isCheckedIn && attendanceRecord?.id) {
      syncIntervalRef.current = setInterval(() => {
        updateWorkingSeconds(attendanceRecord.id!, workingSeconds);
      }, 60000);
    }

    return () => {
      if (syncIntervalRef.current) clearInterval(syncIntervalRef.current);
    };
  }, [isCheckedIn, attendanceRecord, workingSeconds]);

  const handleToggleCheckIn = async () => {
    if (!profile?.uid || isProcessing) return;

    if (!isCheckedIn) {
      setIsProcessing(true);
      try {
        // Server-authoritative: identity comes from the session, the
        // official timestamp and every late/absent decision are computed
        // by the database, not this client. See clock_in() in
        // supabase/migrations/00000000000033_server_side_clock_in_out.sql.
        const record = await clockInServerSide();
        setAttendanceRecord(record);
        setIsCheckedIn(record.status === "Checked In");
        setSharedRecord(record);
      } catch (error: any) {
        console.error("Error during check in:", error, error.message, error.details);
        toast.error(`Check in failed: ${error.message || JSON.stringify(error)}`);
      } finally {
        setIsProcessing(false);
      }
    } else {
      setShowClockOutConfirm(true);
    }
  };

  const executeClockOut = async () => {
    if (isProcessing) return;
    setIsProcessing(true);
    try {
      if (attendanceRecord?.id) {
        // Worked duration is derived server-side from the stored check-in
        // time, not sent from here — see clock_out()'s comments.
        const { record: updatedRecord, alreadyClosed } = await clockOutServerSideV2(attendanceRecord.id);
        setAttendanceRecord(updatedRecord);
        setSharedRecord(updatedRecord);
        if (alreadyClosed) {
          // This click didn't actually close the record — it was already
          // closed (most commonly the auto-clockout cron) before the
          // request arrived. Say so plainly instead of staying silent,
          // so the real outcome (e.g. Absent) is never mistaken for "you
          // just clocked out". The normal (non-already-closed) path below
          // is unchanged from before — no new toast, same silent success.
          toast.warning(
            `Your attendance was already marked "${updatedRecord.status}" before this click reached the server — nothing was changed just now.`
          );
        }
      }
      setIsCheckedIn(false);
    } catch (error: any) {
      console.error("Error during check out:", error);
      toast.error(`Check out failed: ${error.message || JSON.stringify(error)}`);
    } finally {
      setIsProcessing(false);
      setShowClockOutConfirm(false);
    }
  };

  // Always Indian time, never the device's â€” see formatISTClock.
  const formatTime = formatISTClock;

  const renderDuration = (totalSeconds: number) => {
    const hrs = Math.floor(totalSeconds / 3600).toString().padStart(2, '0');
    const mins = Math.floor((totalSeconds % 3600) / 60).toString().padStart(2, '0');
    const secs = (totalSeconds % 60).toString().padStart(2, '0');
    
    return (
      <div className="flex items-center justify-between w-full bg-gradient-to-br from-blue-50 to-indigo-50/50 p-2.5 rounded-xl border border-blue-100/60 shadow-inner mt-1">
        <div className="flex items-baseline">
          <span className="text-2xl font-black text-blue-700 tabular-nums tracking-tighter drop-shadow-sm">{hrs}</span>
          <span className="text-[10px] font-bold text-blue-500 ml-0.5 mr-1.5 uppercase">h</span>
        </div>
        <div className="text-blue-300/80 font-black text-lg animate-pulse mb-0.5">:</div>
        <div className="flex items-baseline">
          <span className="text-2xl font-black text-blue-700 tabular-nums tracking-tighter drop-shadow-sm">{mins}</span>
          <span className="text-[10px] font-bold text-blue-500 ml-0.5 mr-1.5 uppercase">m</span>
        </div>
        <div className="text-blue-300/80 font-black text-lg animate-pulse mb-0.5">:</div>
        <div className="flex items-baseline">
          <span className="text-2xl font-black text-blue-700 tabular-nums tracking-tighter drop-shadow-sm">{secs}</span>
          <span className="text-[10px] font-bold text-blue-500 ml-0.5 uppercase">s</span>
        </div>
      </div>
    );
  };

  const shiftTotalSeconds = 9 * 3600; // 9 hours
  const remainingSeconds = Math.max(0, shiftTotalSeconds - workingSeconds);
  const progressPercentage = Math.min(100, (workingSeconds / shiftTotalSeconds) * 100);

  const alreadyCheckedOut = attendanceRecord?.status === "Present";

  // Only shown for shifts whose week-off actually changes the rules
  // (Immigration today) — Night Shift and Mid Shift never showed this
  // badge before shift_id existed either, so that's preserved exactly by
  // gating on weekOffAffectsRules rather than hardcoding a role check.
  const userShift = shifts.find((s) => s.id === profile?.shiftId);

  // Disables Clock In once more than half this employee's own shift has
  // elapsed since it started — e.g. Immigration Shift (10 AM-6 PM) cuts
  // off at 2 PM, Night Shift (7:30 PM-4:30 AM) at midnight. Clock In
  // window opens 15 minutes before official shift start time. Computed
  // per-shift via isPastHalfShiftCutoff (lib/attendanceRules.ts) instead
  // of the previous hardcoded "midnight-6 AM for everyone" rule, which
  // only ever matched Night Shift and left the other three shifts with no
  // real late cutoff at all. A day that passes this point with no
  // check-in needs no further handling here: it already displays as
  // "Absent" on both the employee's and HR's Attendance screens, and
  // already counts as Attendance LOP at payroll time, via the existing
  // "no attendance row / no leave / not a Week Off or Holiday" logic
  // (lib/attendance.ts's getUserAttendanceForMonth,
  // HRAttendanceDashboard.tsx's placeholder builder, and
  // lib/payroll.ts's calculateEmployeeLopAndLeaves).
  //
  // Falls back to the old universal midnight-6 AM rule only if this
  // employee somehow has no matching shift row (should not happen after
  // the migration 35 backfill), so a missing join never silently disables
  // nothing at all.
  const isTooLateToClockIn = !isCheckedIn && !alreadyCheckedOut && !!currentTime && (() => {
    const p = istParts(currentTime);
    const hour = Number(p.hour);
    const minute = Number(p.minute);
    if (userShift) {
      return isPastHalfShiftCutoff(userShift, hour, minute);
    }
    return hour >= 0 && hour < 6;
  })();

  // "19:30:00" -> "7:30 PM"
  const formatShiftTime = (time: string) => {
    const [hStr, mStr] = time.split(":");
    let h = Number(hStr);
    const ampm = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${mStr} ${ampm}`;
  };
  const isWeekOff = (() => {
    if (!userShift?.weekOffAffectsRules || !currentTime) return false;
    const p = istParts(currentTime);
    return isWeekOffForShift(userShift, Number(p.year), Number(p.month), Number(p.day));
  })();

  return (
    <>
      <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-sm flex flex-col h-full relative overflow-hidden">
      <div className="flex justify-between items-start mb-4">
        <div>
          <h3 className="font-bold text-slate-800 text-sm">Today's Attendance</h3>
          {userShift && (
            <p className="text-[10px] text-slate-400 font-semibold mt-0.5">
              {userShift.name} &middot; {formatShiftTime(userShift.startTime)}&ndash;{formatShiftTime(userShift.shiftEndTime)}
            </p>
          )}
        </div>
        {loading ? (
          <div className="text-xs text-slate-400">Loading...</div>
        ) : isWeekOff ? (
          <div className="flex items-center gap-1.5 px-2 py-1 bg-white text-slate-500 text-[10px] font-semibold rounded-full border border-slate-200">
            <div className="w-1.5 h-1.5 rounded-full bg-slate-400" />
            Week Off
          </div>
        ) : isCheckedIn ? (
          <div className="flex items-center gap-1.5 px-2 py-1 bg-white text-slate-500 text-[10px] font-semibold rounded-full border border-slate-200">
            <div className="w-1.5 h-1.5 rounded-full bg-green-500" />
            Live
          </div>
        ) : (
          <div className="flex items-center gap-1.5 px-2 py-1 bg-white text-slate-500 text-[10px] font-semibold rounded-full border border-slate-200">
            <div className={`w-1.5 h-1.5 rounded-full ${alreadyCheckedOut ? 'bg-blue-500' : 'bg-slate-400'}`} />
            {alreadyCheckedOut ? 'Completed' : 'Offline'}
          </div>
        )}
      </div>

      <div className="flex flex-row gap-5 items-center flex-1 w-full pl-2">
        {/* Left Side Large Circular Progress */}
        <div className="flex-shrink-0 relative w-24 h-24 flex items-center justify-center">
          <svg className="w-full h-full transform -rotate-90" viewBox="0 0 100 100">
            <circle cx="50" cy="50" r="44" fill="transparent" stroke="#f1f5f9" strokeWidth="6" />
            <circle cx="50" cy="50" r="44" fill="transparent" stroke={alreadyCheckedOut ? "#22c55e" : "#4f46e5"} strokeWidth="6" strokeDasharray="276.46" strokeDashoffset={276.46 * (1 - (progressPercentage / 100))} strokeLinecap="round" className="transition-all duration-1000" />
          </svg>
          <div className="absolute flex flex-col items-center justify-center mt-1">
            <Clock className="w-3 h-3 text-slate-800 mb-0.5" />
            <span className="text-xs font-black text-slate-900 tabular-nums leading-tight mb-0.5 whitespace-nowrap">
              {formatTime(currentTime)}
            </span>
            <span className="text-[8px] font-semibold text-slate-500">Clock In</span>
          </div>
        </div>

        {/* Right Side Details */}
        <div className="flex-1 flex flex-col gap-3 w-full justify-center border-l border-slate-100 pl-4">
          <div>
            <p className="text-[10px] font-semibold text-slate-500 mb-0.5">Status</p>
            <p className="text-[10px] font-bold text-blue-600 flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full border-[1.5px] ${isWeekOff ? 'border-slate-400' : isCheckedIn ? 'border-green-500' : alreadyCheckedOut ? 'border-blue-500' : 'border-slate-400'} inline-block`}></span> 
              {isWeekOff ? "Week Off" : isCheckedIn ? "Clocked In" : alreadyCheckedOut ? "Clocked Out" : "Awaiting Clock In"}
            </p>
          </div>
          <div className="w-full pr-4">
            <p className="text-[10px] font-semibold text-slate-500 mb-0.5">Working Hours</p>
            {renderDuration(workingSeconds)}
          </div>
          <div className="flex justify-between items-center w-full pr-2">
            <p className="text-[10px] font-semibold text-slate-500">Progress</p>
            <p className="text-[11px] font-bold text-slate-900">{Math.round(progressPercentage)}%</p>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 mt-4">
        <button
          onClick={handleToggleCheckIn}
          disabled={loading || alreadyCheckedOut || isTooLateToClockIn || isWeekOff || isProcessing}
          className={`w-full flex items-center justify-center gap-2 text-white text-[11px] font-bold py-2.5 rounded-lg transition-all shadow-md active:scale-[0.98] ${
            (alreadyCheckedOut || isTooLateToClockIn || isWeekOff) ? 'bg-slate-300 cursor-not-allowed text-slate-500 shadow-none'
              : isCheckedIn 
                ? 'bg-[#4f46e5] hover:bg-indigo-700' 
                : 'bg-[#4f46e5] hover:bg-indigo-700'
          }`}
        >
          {isWeekOff ? (
            <>Week Off</>
          ) : alreadyCheckedOut ? (
            <>Shift Completed</>
          ) : isCheckedIn ? (
            <><LogOut className="h-3 w-3" /> Clock Out Now</>
          ) : (
            <><span>&rarr;</span> Clock In Now</>
          )}
        </button>
        <button onClick={() => setShowRules(true)} className="w-full flex items-center justify-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-600 text-[10px] font-semibold py-2 rounded-lg transition-colors">
          <Info className="h-3 w-3 text-slate-400" /> View Details
        </button>
      </div>
      </div>
      
      <AnimatePresence>
        {showClockOutConfirm && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white rounded-[24px] shadow-2xl w-full max-w-lg overflow-hidden border border-slate-100"
            >
              <div className="bg-slate-50/50 px-6 py-5 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-xl font-black text-slate-800 tracking-tight">Clock Out</h2>
                  <p className="text-xs font-semibold text-slate-500 mt-1">Confirm your request to finish the shift</p>
                </div>
                <button onClick={() => setShowClockOutConfirm(false)} className="p-2 rounded-full hover:bg-slate-200/50 text-slate-400 hover:text-slate-600 transition-colors">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6">
                <p className="text-sm font-semibold text-slate-600 mb-6">
                  Are you sure you want to clock out for the day? This action will complete your current shift.
                </p>
                <div className="flex justify-end gap-3 pt-2">
                  <button type="button" onClick={() => setShowClockOutConfirm(false)} className="rounded-xl border border-slate-200 font-bold hover:bg-slate-50 px-6 py-2.5 text-slate-600 text-sm transition-colors">
                    Cancel
                  </button>
                  <button type="button" onClick={executeClockOut} disabled={isProcessing} className="rounded-xl bg-slate-900 hover:bg-black font-bold px-6 py-2.5 shadow-md shadow-slate-900/20 active:scale-95 transition-all text-white text-sm disabled:opacity-60 disabled:cursor-not-allowed">
                    {isProcessing ? "Clocking Out..." : "Clock Out"}
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showRules && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white rounded-[24px] shadow-2xl w-full max-w-lg overflow-hidden border border-slate-100"
            >
              <div className="bg-slate-50/50 px-6 py-5 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-xl font-black text-slate-800 tracking-tight">Attendance Rules</h2>
                  <p className="text-xs font-semibold text-slate-500 mt-1">Company policies & guidelines</p>
                </div>
                <button onClick={() => setShowRules(false)} className="p-2 rounded-full hover:bg-slate-200/50 text-slate-400 hover:text-slate-600 transition-colors">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6 max-h-[60vh] overflow-y-auto">
                {userShift?.name === "Immigration Shift" ? (
                  <div className="space-y-4 text-sm text-slate-600">
                    <div>
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-blue-500" /> Clock In Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>Clock In opens at <span className="font-semibold text-slate-800">9:45 AM IST</span> (15 minutes before shift).</li>
                        <li>Standard shift starts before <span className="font-semibold text-slate-800">10:15 AM IST</span>.</li>
                        <li>Clocking in after 10:15 AM triggers a <span className="font-semibold text-red-500">Late Comer & Half Day Penalty</span>.</li>
                        <li>Clock In is <span className="font-semibold text-slate-800">disabled after 2:00 PM</span>. You will be marked Absent for the day.</li>
                        <li>Sunday and the last Saturday of the month are recognized as <span className="font-semibold text-slate-800">Week Offs</span>.</li>
                      </ul>
                    </div>

                    <div className="pt-2">
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-green-500" /> Clock Out Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>You must complete a minimum of <span className="font-semibold text-slate-800">5 hours</span> to avoid the Early Leaver Penalty (Half Day).</li>
                        <li>If you forget to clock out, the system will <span className="font-semibold text-red-500">auto-clock you out at 6:45 PM (Mon-Fri) or 3:30 PM (Sat)</span> and mark you Absent for the entire day.</li>
                      </ul>
                    </div>
                  </div>
                ) : userShift?.name === "Mid Shift" ? (
                  <div className="space-y-4 text-sm text-slate-600">
                    <div>
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-blue-500" /> Clock In Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>Clock In opens at <span className="font-semibold text-slate-800">1:45 PM IST</span> (15 minutes before shift).</li>
                        <li>Standard shift starts before <span className="font-semibold text-slate-800">2:15 PM IST</span>.</li>
                        <li>Clocking in after 2:15 PM triggers a <span className="font-semibold text-red-500">Late Comer & Half Day Penalty</span>.</li>
                        <li>Clock In is <span className="font-semibold text-slate-800">disabled after 6:30 PM</span>. You will be marked Absent for the day.</li>
                      </ul>
                    </div>

                    <div className="pt-2">
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-green-500" /> Clock Out Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>You must complete a minimum of <span className="font-semibold text-slate-800">5 hours</span> to avoid the Early Leaver Penalty (Half Day).</li>
                        <li>If you forget to clock out, the system will <span className="font-semibold text-red-500">auto-clock you out at 11:30 PM</span> and mark you Absent for the entire day.</li>
                      </ul>
                    </div>
                  </div>
                ) : userShift?.name === "Evening Shift" ? (
                  <div className="space-y-4 text-sm text-slate-600">
                    <div>
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-blue-500" /> Clock In Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>Clock In opens at <span className="font-semibold text-slate-800">3:45 PM IST</span> (15 minutes before shift).</li>
                        <li>Standard shift starts before <span className="font-semibold text-slate-800">4:15 PM IST</span>.</li>
                        <li>Clocking in after 4:15 PM triggers a <span className="font-semibold text-red-500">Late Comer & Half Day Penalty</span>.</li>
                        <li>Clock In is <span className="font-semibold text-slate-800">disabled after 8:30 PM</span>. You will be marked Absent for the day.</li>
                      </ul>
                    </div>

                    <div className="pt-2">
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-green-500" /> Clock Out Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>You must complete a minimum of <span className="font-semibold text-slate-800">5 hours</span> to avoid the Early Leaver Penalty (Half Day).</li>
                        <li>If you forget to clock out, the system will <span className="font-semibold text-red-500">auto-clock you out at 1:30 AM</span> and mark you Absent for the entire day.</li>
                      </ul>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4 text-sm text-slate-600">
                    <div>
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-blue-500" /> Clock In Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>Clock In opens at <span className="font-semibold text-slate-800">7:15 PM IST</span> (15 minutes before shift).</li>
                        <li>Standard shift starts before <span className="font-semibold text-slate-800">7:45 PM IST</span>.</li>
                        <li>Clocking in after 7:45 PM triggers a <span className="font-semibold text-red-500">Late Comer & Half Day Penalty</span>.</li>
                        <li>Clock In is <span className="font-semibold text-slate-800">disabled after 11:59 PM</span>. You will automatically be marked Absent.</li>
                      </ul>
                    </div>

                    <div className="pt-2">
                      <h3 className="font-bold text-slate-800 flex items-center gap-2"><div className="w-1.5 h-1.5 rounded-full bg-green-500" /> Clock Out Policy</h3>
                      <ul className="mt-2 space-y-1 pl-4 list-disc marker:text-slate-300">
                        <li>You must complete a minimum of <span className="font-semibold text-slate-800">5 hours</span> to avoid the Early Leaver Penalty (Half Day).</li>
                        <li>If you forget to clock out, the system will <span className="font-semibold text-red-500">auto-clock you out at 5:00 AM</span> and mark you Absent for the entire day.</li>
                      </ul>
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </>
  );
}


