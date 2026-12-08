"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { X, Calendar, AlertCircle } from "lucide-react";
import type { LeaveCategory } from "@/lib/leave";

export const calcDays = (start: string, end: string) => {
  if (!start || !end) return 0;
  const s = new Date(start);
  const e = new Date(end);
  const diff = Math.ceil((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24)) + 1;
  return Math.max(diff, 0);
};

interface ApplyLeaveModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: { leaveType: string; leaveCategory: LeaveCategory; startDate: string; endDate: string; days: number; reason: string }) => void;
  isSubmitting: boolean;
  // Current available balance per category, so the form can block a
  // request before it ever reaches the server - EL and CL never borrow
  // from each other, by design (see lib/leave.ts).
  elAvailable: number;
  clAvailable: number;
  // Null/undefined = never on probation. A future date = still on
  // probation - the form blocks submission entirely (not just a warning,
  // unlike insufficient balance) since this is a hard company rule, not a
  // payroll consequence the employee can choose to accept.
  probationEndDate?: string | null;
}

function isOnProbation(probationEndDate?: string | null): boolean {
  if (!probationEndDate) return false;
  return new Date(probationEndDate + "T00:00:00") > new Date();
}

export default function ApplyLeaveModal({ isOpen, onClose, onSubmit, isSubmitting, elAvailable, clAvailable, probationEndDate }: ApplyLeaveModalProps) {
  const [leaveType] = useState("Leave");
  const [leaveCategory, setLeaveCategory] = useState<LeaveCategory | "">("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [reason, setReason] = useState("");
  const [isHalfDay, setIsHalfDay] = useState(false);
  const [categoryError, setCategoryError] = useState<string | null>(null);

  const days = isHalfDay ? 0.5 : calcDays(startDate, endDate);
  const availableForSelected = leaveCategory === "Earned Leave" ? elAvailable : leaveCategory === "Casual Leave" ? clAvailable : null;
  const insufficientBalance = availableForSelected !== null && days > availableForSelected;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (days <= 0) return;
    if (!leaveCategory) {
      setCategoryError("Please select a leave category.");
      return;
    }
    // Insufficient balance no longer blocks submission - the request still
    // goes through, and whatever portion exceeds the available balance is
    // automatically classified as unpaid (Leave LOP) once approved, instead
    // of being refused here. The red warning banner below already makes
    // this clear before submitting.
    setCategoryError(null);
    onSubmit({ leaveType, leaveCategory, startDate, endDate: isHalfDay ? startDate : endDate, days, reason });
    setStartDate("");
    setEndDate("");
    setReason("");
    setIsHalfDay(false);
    setLeaveCategory("");
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        className="bg-white rounded-[24px] shadow-2xl w-full max-w-lg overflow-hidden border border-slate-100"
      >
        <div className="bg-slate-50/50 px-6 py-5 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h2 className="text-xl font-black text-slate-800 tracking-tight">Apply for Leave</h2>
            <p className="text-xs font-semibold text-slate-500 mt-1">Submit your request for time off</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-full hover:bg-slate-200/50 text-slate-400 hover:text-slate-600 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>

        {isOnProbation(probationEndDate) ? (
          <div className="p-6">
            <div className="bg-amber-50 border border-amber-100 rounded-xl px-4 py-4 flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-amber-500 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-bold text-amber-800">You&apos;re on probation</p>
                <p className="text-xs font-medium text-amber-600 mt-1">
                  Leave applications are not available until your probation ends on{" "}
                  {new Date(probationEndDate! + "T00:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.
                </p>
              </div>
            </div>
            <div className="flex justify-end pt-5">
              <Button type="button" variant="outline" onClick={onClose} className="rounded-xl border-slate-200 font-bold hover:bg-slate-50 px-6">
                Close
              </Button>
            </div>
          </div>
        ) : (
        <form onSubmit={handleSubmit} className="p-6 space-y-5">

          <div>
            <label className="block text-[11px] uppercase tracking-wider font-bold text-slate-500 mb-1.5">Leave Category</label>
            <div className="grid grid-cols-2 gap-3">
              {(["Earned Leave", "Casual Leave"] as LeaveCategory[]).map((cat) => {
                const available = cat === "Earned Leave" ? elAvailable : clAvailable;
                const selected = leaveCategory === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => { setLeaveCategory(cat); setCategoryError(null); }}
                    className={`text-left rounded-xl border-2 px-4 py-3 transition-all ${selected ? "border-blue-500 bg-blue-50/60" : "border-slate-200 bg-slate-50 hover:border-slate-300"}`}
                  >
                    <p className={`text-sm font-bold ${selected ? "text-blue-700" : "text-slate-700"}`}>{cat}</p>
                    <p className="text-xs text-slate-500 mt-0.5">{available} available</p>
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-400 mt-1.5">
              Earned Leave carries forward every year. Casual Leave resets every financial year (1 April) and doesn&apos;t carry forward.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-[11px] uppercase tracking-wider font-bold text-slate-500 mb-1.5">Start Date</label>
              <input
                type="date"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-sm text-slate-800 font-semibold focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 focus:bg-white transition-all uppercase"
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  if (isHalfDay || !endDate || e.target.value > endDate) setEndDate(e.target.value);
                }}
                required
              />
            </div>
            <div>
              <label className="block text-[11px] uppercase tracking-wider font-bold text-slate-500 mb-1.5">End Date</label>
              <input
                type="date"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-sm text-slate-800 font-semibold focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 focus:bg-white transition-all uppercase disabled:opacity-50 disabled:cursor-not-allowed"
                value={isHalfDay ? startDate : endDate}
                min={startDate}
                onChange={(e) => setEndDate(e.target.value)}
                disabled={isHalfDay}
                required={!isHalfDay}
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="halfDay"
              checked={isHalfDay}
              onChange={(e) => {
                setIsHalfDay(e.target.checked);
                if (e.target.checked && startDate) {
                  setEndDate(startDate);
                }
              }}
              className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500 cursor-pointer"
            />
            <label htmlFor="halfDay" className="text-xs font-bold text-slate-600 cursor-pointer select-none">
              Apply for Half Day
            </label>
          </div>

          {days > 0 && (
            <div className={`border rounded-xl px-4 py-2.5 flex items-center gap-2 ${insufficientBalance ? "bg-red-50 border-red-100" : "bg-blue-50 border-blue-100"}`}>
              <Calendar className={`h-4 w-4 ${insufficientBalance ? "text-red-500" : "text-blue-500"}`} />
              <span className={`text-sm font-bold ${insufficientBalance ? "text-red-700" : "text-blue-700"}`}>{days} day{days > 1 ? "s" : ""}</span>
              <span className={`text-xs font-medium ${insufficientBalance ? "text-red-500" : "text-blue-500"}`}>
                {leaveCategory
                  ? insufficientBalance
                    ? `exceeds your ${leaveCategory} balance — ${(days - (availableForSelected || 0)).toFixed(1)} day(s) will be unpaid (Leave LOP) if approved`
                    : "will be deducted"
                  : "will be deducted"}
              </span>
            </div>
          )}

          {categoryError && (
            <div className="bg-red-50 border border-red-100 rounded-xl px-4 py-2.5 flex items-center gap-2">
              <AlertCircle className="h-4 w-4 text-red-500 shrink-0" />
              <span className="text-xs font-semibold text-red-700">{categoryError}</span>
            </div>
          )}

          <div>
            <label className="block text-[11px] uppercase tracking-wider font-bold text-slate-500 mb-1.5">Reason</label>
            <textarea
              className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-sm text-slate-800 font-medium placeholder:text-slate-400 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 focus:bg-white transition-all resize-none"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Briefly explain your reason for leave..."
              required
            ></textarea>
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="outline" onClick={onClose} className="rounded-xl border-slate-200 font-bold hover:bg-slate-50 px-6">
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting || days <= 0} className="rounded-xl bg-blue-600 hover:bg-blue-700 font-bold px-6 shadow-md shadow-blue-500/20 active:scale-95 transition-all text-white">
              {isSubmitting ? "Applying..." : "Submit Application"}
            </Button>
          </div>
        </form>
        )}
      </motion.div>
    </div>
  );
}
