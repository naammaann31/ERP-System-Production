-- ============================================================================
-- Fixes a real gap: ensure_monthly_credit_current() credited EVERY active
-- employee +1 EL/+1 CL for the current month with no check against
-- date_of_joining at all - a brand-new employee who joined partway through
-- December would have wrongly received December's credit too, the moment
-- anyone opened their Leave tab or profile.
--
-- The old (pre-running-balance) formula always deferred an employee's
-- first credit to the month AFTER they joined (see lib/leave.ts's
-- monthsOfAutomaticAccrual/monthsSinceAnchor - "the first credit lands on
-- the 1st of the month after that start"). This restores the same rule:
-- if "now"'s year/month is literally the same as the employee's
-- date_of_joining's year/month, skip crediting entirely for that month -
-- no row is written, so the very next month's check runs fresh and
-- credits normally from then on.
-- ============================================================================

create or replace function public.ensure_monthly_credit_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_year int := extract(year from v_today)::int;
  v_month int := extract(month from v_today)::int;
  v_join_date date;
begin
  perform set_config('app.leave_balance_system_write', 'on', true);

  -- Serializes concurrent calls for the SAME employee - a second call
  -- blocks here until the first transaction commits (or rolls back).
  select date_of_joining into v_join_date from public.profiles where id = p_user_id for update;

  -- No credit in the employee's own joining month - matches the original
  -- single-pool system's "first credit lands the month after start" rule.
  if v_join_date is not null
    and extract(year from v_join_date)::int = v_year
    and extract(month from v_join_date)::int = v_month
  then
    return;
  end if;

  if exists (select 1 from public.monthly_leave_credits where user_id = p_user_id and year = v_year and month = v_month) then
    return;
  end if;
  perform public.ensure_cl_fy_current(p_user_id);
  update public.profiles set el_balance = el_balance + 1, cl_balance = cl_balance + 1 where id = p_user_id;
  insert into public.monthly_leave_credits (user_id, year, month) values (p_user_id, v_year, v_month)
    on conflict (user_id, year, month) do nothing;
end;
$$;
