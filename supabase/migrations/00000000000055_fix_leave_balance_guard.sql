-- ============================================================================
-- Fixes a real, confirmed-live bug introduced in migration 53.
--
-- protect_profile_fields() was extended to block a non-Admin/HR session
-- from changing el_balance/cl_balance/cl_fy_year directly - correct intent
-- (a regular employee must never PATCH their own balance), but it doesn't
-- distinguish "the client is doing this directly" from "the leave system
-- itself is doing this on the employee's behalf". ensure_cl_fy_current()
-- and ensure_monthly_credit_current() run their UPDATE ... profiles
-- statements under the CALLING session's role (SECURITY DEFINER changes
-- who OWNS the function's privileges for things like RLS, but a trigger
-- on the table being written still sees the real caller's role) - so the
-- very first time a regular employee's OWN session causes their monthly
-- credit or CL financial-year reset to actually write something, this
-- guard raised "Only Admin or HR can change ... leave balance." and the
-- whole get_leave_balances() call failed. Confirmed live via the actual
-- error text surfaced in the browser console (error code P0001, that
-- exact message) for multiple real, non-Admin/HR employees.
--
-- Fix: a transaction-local config flag. The trusted internal functions set
-- it to 'on' right before they write; protect_profile_fields() only
-- blocks an el_balance/cl_balance/cl_fy_year change when that flag is NOT
-- set. A regular employee's browser can never set this flag itself (it's
-- not exposed anywhere), so a direct client-side PATCH attempt is still
-- blocked exactly as intended - only these three specific, already-
-- reviewed functions can move the flag.
-- ============================================================================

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
    then
      raise exception 'Only Admin or HR can change role, status, shift, branch, or employment details.';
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

create or replace function public.ensure_cl_fy_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_current_fy int := public.fy_start_year(v_today);
  v_stored_fy int;
begin
  perform set_config('app.leave_balance_system_write', 'on', true);
  select cl_fy_year into v_stored_fy from public.profiles where id = p_user_id for update;
  if v_stored_fy is null then
    update public.profiles set cl_fy_year = v_current_fy where id = p_user_id;
  elsif v_stored_fy < v_current_fy then
    update public.profiles set cl_balance = 0, cl_fy_year = v_current_fy where id = p_user_id;
  end if;
end;
$$;

create or replace function public.ensure_monthly_credit_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_year int := extract(year from v_today)::int;
  v_month int := extract(month from v_today)::int;
begin
  perform set_config('app.leave_balance_system_write', 'on', true);
  if exists (select 1 from public.monthly_leave_credits where user_id = p_user_id and year = v_year and month = v_month) then
    return;
  end if;
  perform public.ensure_cl_fy_current(p_user_id);
  update public.profiles set el_balance = el_balance + 1, cl_balance = cl_balance + 1 where id = p_user_id;
  insert into public.monthly_leave_credits (user_id, year, month) values (p_user_id, v_year, v_month)
    on conflict (user_id, year, month) do nothing;
end;
$$;

create or replace function public.leave_requests_balance_trigger()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_is_manual boolean := new.leave_type in ('Manual Credit', 'Manual Deduction');
  v_current numeric;
  v_paid numeric;
begin
  perform set_config('app.leave_balance_system_write', 'on', true);

  -- Brings this employee's balance up to date (this month's +1/+1 credit,
  -- and the CL financial-year reset) BEFORE deducting anything below -
  -- so a leave approved before anyone ever loaded this employee's balance
  -- page this month still deducts against the correct, current balance.
  perform public.ensure_monthly_credit_current(new.user_id);

  if tg_op = 'INSERT' then
    if new.status = 'Approved' then
      if v_is_manual then
        if new.leave_category = 'Earned Leave' then
          update public.profiles set el_balance = greatest(0, el_balance + new.days) where id = new.user_id;
        else
          update public.profiles set cl_balance = greatest(0, cl_balance + new.days) where id = new.user_id;
        end if;
      else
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
