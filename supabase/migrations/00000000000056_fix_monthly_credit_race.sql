-- ============================================================================
-- Closes a narrow but real race condition in ensure_monthly_credit_current():
-- it checked "has this employee already been credited for this month?"
-- BEFORE taking any lock on their profile row. Two near-simultaneous calls
-- for the SAME employee (two browser tabs loading at once, a dev-mode
-- double-render, HR viewing a profile the instant the employee also loads
-- their own) could both see "not yet credited", both add +1 EL/+1 CL, and
-- only the second one's insert into monthly_leave_credits would be caught
-- by the unique constraint (as a silent no-op) - by then the balance had
-- already been double-credited.
--
-- Fix: lock the employee's profile row FIRST, before the "already
-- credited" check. A second concurrent call for the same employee now
-- blocks until the first one fully commits, then correctly sees the
-- now-existing monthly_leave_credits row and skips - exactly one credit
-- per employee per month, guaranteed, not just "usually".
-- ============================================================================

create or replace function public.ensure_monthly_credit_current(p_user_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_year int := extract(year from v_today)::int;
  v_month int := extract(month from v_today)::int;
begin
  perform set_config('app.leave_balance_system_write', 'on', true);

  -- Serializes concurrent calls for the SAME employee - a second call
  -- blocks here until the first transaction commits (or rolls back).
  perform 1 from public.profiles where id = p_user_id for update;

  if exists (select 1 from public.monthly_leave_credits where user_id = p_user_id and year = v_year and month = v_month) then
    return;
  end if;
  perform public.ensure_cl_fy_current(p_user_id);
  update public.profiles set el_balance = el_balance + 1, cl_balance = cl_balance + 1 where id = p_user_id;
  insert into public.monthly_leave_credits (user_id, year, month) values (p_user_id, v_year, v_month)
    on conflict (user_id, year, month) do nothing;
end;
$$;
