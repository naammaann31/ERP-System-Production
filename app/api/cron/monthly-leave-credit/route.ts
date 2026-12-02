import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Service-role client - credit_monthly_leaves() is SECURITY DEFINER and
// writes every active employee's profiles row directly, bypassing RLS by
// design (same pattern as the auto-clock-out cron).
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// Meant to be scheduled for the 1st of every month. Safe to trigger more
// than once that day (or any other day) - credit_monthly_leaves() is
// idempotent per (user, year, month) via the monthly_leave_credits table,
// so a retry or a duplicate cron fire never double-credits anyone.
export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get("authorization");
    if (process.env.CRON_SECRET && authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const nowIST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const year = nowIST.getFullYear();
    const month = nowIST.getMonth() + 1;

    const { data, error } = await supabase.rpc("credit_monthly_leaves", { p_year: year, p_month: month });
    if (error) throw error;

    return NextResponse.json({ success: true, year, month, creditedCount: data });
  } catch (error) {
    console.error("monthly-leave-credit cron failed:", error);
    const message = error instanceof Error ? error.message : "Internal error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
