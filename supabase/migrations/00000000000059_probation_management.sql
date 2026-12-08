-- ============================================================================
-- Probation Management.
--
-- Adds profiles.probation_end_date - a plain nullable date. Null means "not
-- on probation" (every existing employee gets this automatically, via the
-- column's default, so nothing about any current employee changes). For a
-- newly created employee, app/actions/employees.ts's createEmployeeAction
-- computes this as (date_of_joining + 3 months) server-side and writes it
-- directly - no trigger needed, since employee creation already goes
-- through one controlled, Admin/HR-only server action. HR can later push
-- this date further out from the Edit Employee screen (updateEmployeeAction
-- writes whatever value HR sets, verbatim - no recalculation).
--
-- Enforcement, in two layers (same defense-in-depth pattern as the rest of
-- this app - a UI convenience plus the RLS layer that holds even if the UI
-- is bypassed entirely):
--   1. ApplyLeaveModal.tsx (client) shows a blocking message and disables
--      submission while the viewer's own probation_end_date is in the
--      future - a UI convenience only.
--   2. leave_requests_insert RLS policy (this migration) is the real
--      backstop: a SELF-insert (user_id = auth.uid()) is refused outright
--      while that employee is still within their probation window. Only
--      self-inserts are gated - Admin/HR inserting on an employee's behalf
--      (a Manual Credit/Deduction row, or HR assigning Earned/Casual Leave
--      directly from the Attendance screen) is explicitly NOT a probation
--      employee "applying for leave" and is left untouched, exactly as the
--      requirement specifies ("Only the ability to apply for leave should
--      be restricted").
--
-- Nothing about leave accrual, balances, Attendance, or Payroll is touched
-- by this migration - probation only gates whether a NEW self-submitted
-- leave_requests row can be inserted in the first place.
-- ============================================================================

alter table public.profiles
  add column if not exists probation_end_date date;

comment on column public.profiles.probation_end_date is
  'Date this employee''s probation ends - null means not on probation (the default for every employee, past or present, unless explicitly set). Set once at creation (date_of_joining + 3 months, computed by createEmployeeAction) and can be pushed later by Admin/HR from Edit Employee. Leave accrual/balance math never reads this column - it only gates whether a new SELF-submitted leave_requests row may be inserted (see leave_requests_insert policy below).';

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
      or new.probation_end_date is distinct from old.probation_end_date
    then
      raise exception 'Only Admin or HR can change role, status, shift, branch, employment details, or probation.';
    end if;

    if (new.el_balance is distinct from old.el_balance
        or new.cl_balance is distinct from old.cl_balance
        or new.cl_fy_year is distinct from old.cl_fy_year)
      and coalesce(current_setting('app.leave_balance_system_write', true), 'off') <> 'on'
    then
      raise exception 'Leave balance can only be changed through the leave system.';
    end if;
  end if;
  return new;
end;
$$;

drop policy if exists leave_requests_insert on public.leave_requests;
create policy leave_requests_insert on public.leave_requests
  for insert to authenticated
  with check (
    public.is_admin_or_hr()
    or (
      user_id = auth.uid()
      and not exists (
        select 1 from public.profiles p
        where p.id = auth.uid()
          and p.probation_end_date is not null
          and p.probation_end_date > (now() at time zone 'Asia/Kolkata')::date
      )
    )
  );
