-- ============================================================================
-- Replaces the EL/CL "recompute from entire history every time" engine
-- (migration 51's opening_balance + live months-since-anchor formula, see
-- lib/leave.ts's old calculateElClBalances/getElClWindow) with a simple
-- STORED running balance per employee, per explicit instruction:
--
--   new balance = current stored balance + monthly credit + HR manual
--                 credit/deduction - leave taken (Paid portion only)
--
-- Nothing about any employee's PAST leave usage is ever replayed again to
-- produce a balance. The one exception is the ONE-TIME snapshot that seeds
-- el_balance/cl_balance from each employee's currently-displayed available
-- balance (scripts/snapshot-el-cl-running-balances.js) - run ONCE, after
-- this migration, BEFORE the application code switches over to reading
-- these columns. That script is not part of this migration and is not run
-- automatically - per this project's convention, destructive/data-affecting
-- steps are a separate, explicit decision.
--
-- Pieces:
--   1. profiles.el_balance / cl_balance - the live running balance. These
--      are the ONLY numbers the app reads going forward for "how much
--      leave does this employee have."
--   2. profiles.cl_fy_year - which financial year (by its April start
--      year) cl_balance currently belongs to. Casual Leave must still
--      reset to 0 every 1 April, per explicit instruction to keep that
--      rule - ensure_cl_fy_current() below is the single place that
--      happens, called both by the monthly cron AND lazily by every
--      balance read/write, so a missed cron run can never leave CL stale.
--   3. leave_requests.paid_days / lop_days - decided ONCE, at the moment a
--      leave is approved (never recomputed afterwards): the first
--      paid_days worth of that leave's own days (in chronological order)
--      are Paid, the remainder is Leave LOP. "Approved" leaves from BEFORE
--      this migration have paid_days/lop_days = null - treated as fully
--      Paid wherever they're still read (Attendance's historical display,
--      a regenerated past payroll), per "do not recalculate using
--      historical records."
--   4. monthly_leave_credits - idempotency/audit log for the new monthly
--      +1 EL / +1 CL cron (app/api/cron/monthly-leave-credit/route.ts),
--      so a retried or double-fired cron run can never credit twice.
--   5. leave_requests_balance_trigger() - the ONE place balance math
--      happens, as a database trigger, so it fires identically no matter
--      which code path changes a leave_requests row's status (the Leave
--      tab's approve button, or HRAttendanceDashboard.tsx's direct
--      `.update({status:...})` call on an HR-authored attendance entry).
--      Handles all four transitions:
--        - INSERT of a Manual Credit/Manual Deduction row (always
--          inserted pre-Approved - see app/dashboard/employees/[uid]/
--          page.tsx) -> balance adjusted by the row's own (signed) `days`
--          immediately, floored at 0.
--        - INSERT of a non-manual row already Approved (HR assigning
--          EL/CL directly from the Attendance screen inserts this way,
--          via createAttendanceLinkedLeave) -> same as the next case.
--        - UPDATE from Pending/other -> Approved (the normal apply/
--          approve flow) -> paid_days = min(current balance, days),
--          lop_days = days - paid_days, balance -= paid_days.
--        - UPDATE from Approved -> anything else (the Attendance screen's
--          "revert away from EL/CL" auto-reject path) -> refunds the
--          original paid_days back onto the balance, clears paid_days/
--          lop_days back to null.
--   6. ensure_monthly_credit_current(user_id) / credit_monthly_leaves(year,
--      month) - the monthly +1 EL / +1 CL credit does NOT depend on an
--      external scheduler actually firing. ensure_monthly_credit_current()
--      is called from BOTH get_leave_balances() (every read) and the
--      balance trigger (every leave approval) - so the very first time
--      anyone touches this employee's balance on or after the 1st, they
--      are brought up to date right there, idempotently. A monthly cron
--      (app/api/cron/monthly-leave-credit/route.ts, calling
--      credit_monthly_leaves() in bulk) is wired up as an optional
--      proactive sweep on top of this - useful, but its absence or a
--      missed run can never leave anyone's balance actually wrong, only
--      briefly lagging until their next real read/write.
--   7. get_leave_balances(user_id) - the canonical READ path. Self-heals
--      both the CL financial-year reset AND this month's credit before
--      returning, so a page load alone is enough to keep a balance
--      correct even if nothing was ever scheduled externally.
--
-- NOT APPLIED AUTOMATICALLY - run manually, per this project's convention.
-- ============================================================================

alter table public.profiles
  add column if not exists el_balance numeric not null default 0,
  add column if not exists cl_balance numeric not null default 0,
  add column if not exists cl_fy_year integer;

comment on column public.profiles.el_balance is
  'Earned Leave running balance - a simple ledger (seeded once from the pre-cutover computed balance, then only ever moved by leave_requests_balance_trigger()). Never recomputed from history.';
comment on column public.profiles.cl_balance is
  'Casual Leave running balance - same ledger model as el_balance, but reset to 0 every 1 April by ensure_cl_fy_current().';
comment on column public.profiles.cl_fy_year is
  'The financial year (its April start year, e.g. 2026 for FY2026-27) that cl_balance currently represents. ensure_cl_fy_current() resets cl_balance to 0 and bumps this forward whenever "now" has moved into a later financial year than this.';

alter table public.leave_requests
  add column if not exists paid_days numeric,
  add column if not exists lop_days numeric;

comment on column public.leave_requests.paid_days is
  'Set once, at the moment this leave is approved, by leave_requests_balance_trigger(): how many of this leave''s own days were covered by balance at that instant. Null for rows approved before this migration, and for Manual Credit/Manual Deduction rows (which adjust the balance directly, not via a paid/unpaid split).';
comment on column public.leave_requests.lop_days is
  'Set once, alongside paid_days: days - paid_days. Null under the same conditions as paid_days.';

create table if not exists public.monthly_leave_credits (
  user_id uuid not null references public.profiles(id) on delete cascade,
  year integer not null,
  month integer not null,
  credited_at timestamptz not null default now(),
  primary key (user_id, year, month)
);

comment on table public.monthly_leave_credits is
  'One row per employee per calendar month the automatic +1 EL / +1 CL credit has already been applied - the idempotency guard for credit_monthly_leaves(), so a retried or double-fired cron run can never credit the same month twice.';

alter table public.monthly_leave_credits enable row level security;

create policy "monthly_leave_credits_select" on public.monthly_leave_credits
  for select using (user_id = auth.uid() or public.is_admin_or_hr());

-- Guard el_balance/cl_balance/cl_fy_year the same way every other
-- employment-controlled field on profiles already is (migration 49) - a
-- regular employee can never bump their own balance via a direct table
-- update, only through the trigger-backed leave_requests flow above.
create or replace function public.protect_profile_fields()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.role() <> 'service_role' and not public.is_admin_or_hr() then
    if new.role is distinct from old.role
      or new.status is distinct from old.status
      or new.employee_id is distinct from old.employee_id
      or new.job_role is distinct from old.job_role
      or new.designation is distinct from old.designation
      or new.department is distinct from old.department
      or new.shift_id is distinct from old.shift_id
      or new.branch is distinct from old.branch
      or new.el_balance is distinct from old.el_balance
      or new.cl_balance is distinct from old.cl_balance
      or new.cl_fy_year is distinct from old.cl_fy_year
    then
      raise exception 'Only Admin or HR can change role, status, shift, branch, employment details, or leave balance.';
    end if;
  end if;
  return new;
end;
$$;

-- 1 April of the financial year containing `d` (FY runs Apr 1 - Mar 31).
create or replace function public.fy_start_year(d date)
returns integer
language sql immutable as $$
  select case when extract(month from d) >= 4 then extract(year from d)::int else extract(year from d)::int - 1 end;
$$;

-- Resets cl_balance to 0 the first time this is called after "now" (IST)
-- has moved into a later financial year than the one cl_fy_year records -
-- called from every place that reads or writes cl_balance, so a missed
-- monthly cron run can never leave a stale CL balance in place for long.
create or replace function public.ensure_cl_fy_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_current_fy int := public.fy_start_year(v_today);
  v_stored_fy int;
begin
  select cl_fy_year into v_stored_fy from public.profiles where id = p_user_id for update;
  if v_stored_fy is null then
    update public.profiles set cl_fy_year = v_current_fy where id = p_user_id;
  elsif v_stored_fy < v_current_fy then
    update public.profiles set cl_balance = 0, cl_fy_year = v_current_fy where id = p_user_id;
  end if;
end;
$$;

-- Self-heals the monthly +1 EL / +1 CL credit for ONE employee, the same
-- way ensure_cl_fy_current self-heals the CL reset: if "now" (IST) has
-- moved into a calendar month this employee hasn't been credited for yet
-- (per monthly_leave_credits), credit it right here, on the spot. This
-- means the credit never actually depends on an external scheduler firing
-- on time (or at all) - the FIRST time anyone reads or writes this
-- employee's balance on or after the 1st, they're brought up to date.
-- credit_monthly_leaves() below still exists as a proactive bulk sweep
-- (useful for payroll/reporting on someone who never opens the app that
-- month), but it is a convenience, not the only mechanism - correctness
-- never depends on it actually being scheduled.
create or replace function public.ensure_monthly_credit_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_year int := extract(year from v_today)::int;
  v_month int := extract(month from v_today)::int;
begin
  if exists (select 1 from public.monthly_leave_credits where user_id = p_user_id and year = v_year and month = v_month) then
    return;
  end if;
  perform public.ensure_cl_fy_current(p_user_id);
  update public.profiles set el_balance = el_balance + 1, cl_balance = cl_balance + 1 where id = p_user_id;
  insert into public.monthly_leave_credits (user_id, year, month) values (p_user_id, v_year, v_month)
    on conflict (user_id, year, month) do nothing;
end;
$$;

-- Canonical balance read. Always self-heals the CL financial-year reset
-- AND the current month's credit first, so a page load can never show a
-- stale pre-reset CL number or a balance that's missing this month's +1/+1
-- just because no cron ever ran.
create or replace function public.get_leave_balances(p_user_id uuid)
returns table(el_balance numeric, cl_balance numeric)
language plpgsql security definer set search_path = public as $$
begin
  perform public.ensure_monthly_credit_current(p_user_id);
  return query select p.el_balance, p.cl_balance from public.profiles p where p.id = p_user_id;
end;
$$;

-- The one place balance math happens for leave_requests. BEFORE, so it can
-- set NEW.paid_days/lop_days before the row is actually written.
create or replace function public.leave_requests_balance_trigger()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_is_manual boolean := new.leave_type in ('Manual Credit', 'Manual Deduction');
  v_current numeric;
  v_paid numeric;
begin
  -- Brings this employee's balance up to date (this month's +1/+1 credit,
  -- and the CL financial-year reset) BEFORE deducting anything below -
  -- so a leave approved before anyone ever loaded this employee's balance
  -- page this month still deducts against the correct, current balance.
  perform public.ensure_monthly_credit_current(new.user_id);

  if tg_op = 'INSERT' then
    if new.status = 'Approved' then
      if v_is_manual then
        -- `days` is already signed (positive for Credit, negative for
        -- Deduction - see app/dashboard/employees/[uid]/page.tsx) - a
        -- plain add covers both, floored at 0 so a deduction larger than
        -- the current balance can't push it negative.
        if new.leave_category = 'Earned Leave' then
          update public.profiles set el_balance = greatest(0, el_balance + new.days) where id = new.user_id;
        else
          update public.profiles set cl_balance = greatest(0, cl_balance + new.days) where id = new.user_id;
        end if;
      else
        -- Inserted directly as Approved (HR assigning EL/CL from the
        -- Attendance screen via createAttendanceLinkedLeave) - same
        -- paid/lop split as the Pending -> Approved transition below.
        if new.leave_category = 'Earned Leave' then
          select el_balance into v_current from public.profiles where id = new.user_id for update;
        else
          select cl_balance into v_current from public.profiles where id = new.user_id for update;
        end if;
        v_paid := least(coalesce(v_current, 0), new.days);
        new.paid_days := v_paid;
        new.lop_days := new.days - v_paid;
        if new.leave_category = 'Earned Leave' then
          update public.profiles set el_balance = el_balance - v_paid where id = new.user_id;
        else
          update public.profiles set cl_balance = cl_balance - v_paid where id = new.user_id;
        end if;
      end if;
    end if;
    return new;
  end if;

  -- tg_op = 'UPDATE'
  if v_is_manual or old.status is not distinct from new.status then
    return new;
  end if;

  if new.status = 'Approved' and old.status is distinct from 'Approved' then
    if new.leave_category = 'Earned Leave' then
      select el_balance into v_current from public.profiles where id = new.user_id for update;
    else
      select cl_balance into v_current from public.profiles where id = new.user_id for update;
    end if;
    v_paid := least(coalesce(v_current, 0), new.days);
    new.paid_days := v_paid;
    new.lop_days := new.days - v_paid;
    if new.leave_category = 'Earned Leave' then
      update public.profiles set el_balance = el_balance - v_paid where id = new.user_id;
    else
      update public.profiles set cl_balance = cl_balance - v_paid where id = new.user_id;
    end if;
  elsif old.status = 'Approved' and new.status is distinct from 'Approved' then
    -- Revert (the Attendance screen's auto-reject path) - refund exactly
    -- what was deducted, nothing more.
    if old.paid_days is not null then
      if new.leave_category = 'Earned Leave' then
        update public.profiles set el_balance = el_balance + old.paid_days where id = new.user_id;
      else
        update public.profiles set cl_balance = cl_balance + old.paid_days where id = new.user_id;
      end if;
    end if;
    new.paid_days := null;
    new.lop_days := null;
  end if;

  return new;
end;
$$;

drop trigger if exists leave_requests_balance_trigger on public.leave_requests;
create trigger leave_requests_balance_trigger
  before insert or update on public.leave_requests
  for each row execute function public.leave_requests_balance_trigger();

-- OPTIONAL proactive bulk sweep - NOT the mechanism correctness depends on.
-- Every employee is already self-credited the moment anything reads or
-- writes their balance on or after the 1st (ensure_monthly_credit_current,
-- called from get_leave_balances() and the leave_requests trigger above).
-- This function exists only to bring an employee who genuinely never
-- triggers either of those (e.g. never opens the app, and no leave is
-- ever filed for them) up to date proactively - useful if a monthly cron
-- IS configured (app/api/cron/monthly-leave-credit/route.ts), but its
-- absence or a missed run can never cause anyone's balance to be wrong,
-- only to lag until their next genuine read/write.
create or replace function public.credit_monthly_leaves(p_year integer, p_month integer)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_count integer := 0;
  r record;
begin
  for r in select id from public.profiles where status = 'Active' loop
    if exists (select 1 from public.monthly_leave_credits where user_id = r.id and year = p_year and month = p_month) then
      continue;
    end if;
    perform public.ensure_monthly_credit_current(r.id);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
