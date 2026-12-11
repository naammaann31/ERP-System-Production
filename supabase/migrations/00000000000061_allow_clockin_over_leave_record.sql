-- ============================================================================
-- Fix: an approved EL/CL request for today pre-creates (or updates) today's
-- attendance row to status 'Casual Leave'/'Earned Leave' the moment it's
-- approved (see linkApprovedLeaveToAttendance() in lib/leave.ts, migration
-- 52). If that same employee still comes in and clicks "Clock In" later
-- that day, clock_in()'s INSERT hits the unique (user_id, date) constraint,
-- does nothing, and its "lost the race" fallback — written only to handle
-- a genuine double-click/two-tab race on an already-"Checked In" row — just
-- returns the leave row completely unchanged (check_in_time still null,
-- status still 'Casual Leave'). The button never flips, no error is
-- thrown, and the employee's click produces no visible effect at all.
--
-- Fix, scoped as narrowly as possible: clock_in() is re-defined with one
-- new branch added at the very end, exactly where the old fallback used to
-- just "return v_result" unconditionally. If — and only if — the blocking
-- row's status is 'Casual Leave' or 'Earned Leave', it is genuinely linked
-- to a leave request (leave_request_id is not null — belt-and-suspenders;
-- every code path that sets these two statuses already sets this link
-- together, so this never excludes a real case), and it has never actually
-- been clocked in (check_in_time is null), the real clock-in is now
-- performed on top of that same row instead of being silently dropped:
--   - check_in_time / status / is_late are set exactly the way a normal
--     clock-in would set them for a fresh row, using the exact same
--     v_now/v_is_absent/v_is_late already computed above for the (failed)
--     insert attempt — not a second, separately-derived set of values.
--   - is_half_day is OR'd with the existing value, never cleared — so a
--     half-day leave's half-day flag is preserved even if this particular
--     clock-in wouldn't otherwise have triggered a half-day on its own.
--   - leave_request_id is deliberately left out of the SET list entirely —
--     the day stays linked to the leave that explains it, so Payroll's
--     Paid/LOP accounting (which reads leave_requests directly, not
--     attendance.status) is completely unaffected either way.
--
-- Every other branch — the normal fresh INSERT, and the existing-row
-- fallback for every status that is NOT a leave record (Checked In,
-- Present, Absent, Half Day, Week Off, Holiday) — is untouched, character
-- for character, from the version in migration 36. A normal employee with
-- no leave today never reaches the new branch at all: their INSERT
-- succeeds on the first attempt, exactly as it always has.
-- ============================================================================

create or replace function public.clock_in()
returns public.attendance
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_full_name text;
  v_role text;
  v_shift_id uuid;
  v_shift public.shifts;
  v_now timestamp;
  v_date date;
  v_hour int;
  v_minute int;
  v_late_hour int;
  v_late_minute int;
  v_dow int;
  v_is_week_off boolean;
  v_is_late boolean;
  v_is_absent boolean;
  v_result public.attendance;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  select full_name, role, shift_id into v_full_name, v_role, v_shift_id
  from public.profiles where id = v_uid;

  if v_full_name is null then
    raise exception 'Profile not found for current user' using errcode = 'P0002';
  end if;

  select * into v_shift from public.shifts where id = v_shift_id;

  if v_shift.id is null then
    raise exception 'No shift assigned for current user' using errcode = 'P0002';
  end if;

  v_now := (now() at time zone 'Asia/Kolkata');
  v_hour := extract(hour from v_now)::int;
  v_minute := extract(minute from v_now)::int;
  v_late_hour := extract(hour from v_shift.late_after_time)::int;
  v_late_minute := extract(minute from v_shift.late_after_time)::int;

  if v_hour < 6 then
    v_date := (v_now - interval '6 hours')::date;
  else
    v_date := v_now::date;
  end if;

  if v_shift.week_off_affects_rules then
    v_dow := extract(dow from v_date);
    if v_shift.week_off_rule = 'sunday_plus_last_saturday' then
      v_is_week_off := (v_dow = 0) or (v_dow = 6 and extract(month from (v_date + 7)) <> extract(month from v_date));
    else
      v_is_week_off := (v_dow = 0) or (v_dow = 6);
    end if;
  else
    v_is_week_off := false;
  end if;

  if v_shift.has_early_absent_trigger and v_hour < v_shift.early_absent_before_hour then
    v_is_late := true;
    v_is_absent := true;
  else
    v_is_absent := false;
    if v_shift.week_off_affects_rules and v_is_week_off then
      v_is_late := false;
    else
      v_is_late := (v_hour > v_late_hour) or (v_hour = v_late_hour and v_minute > v_late_minute);
    end if;
  end if;

  insert into public.attendance (
    user_id, full_name, role, date,
    check_in_time, check_out_time, status,
    working_seconds, is_late, is_half_day
  ) values (
    v_uid, v_full_name, v_role, v_date,
    v_now, null, case when v_is_absent then 'Absent' else 'Checked In' end,
    0, v_is_late, v_is_late
  )
  on conflict (user_id, date) do nothing
  returning * into v_result;

  if v_result.id is not null then
    return v_result;
  end if;

  select * into v_result from public.attendance
  where user_id = v_uid and date = v_date;

  -- New branch: the only behavior added by this migration. Every other
  -- status falls straight through to the unconditional "return v_result"
  -- below, exactly as before.
  if v_result.status in ('Casual Leave', 'Earned Leave')
     and v_result.leave_request_id is not null
     and v_result.check_in_time is null then
    update public.attendance
    set
      check_in_time = v_now,
      status = case when v_is_absent then 'Absent' else 'Checked In' end,
      is_late = v_is_late,
      is_half_day = (is_half_day or v_is_late)
    where id = v_result.id
    returning * into v_result;
  end if;

  return v_result;
end;
$$;

revoke all on function public.clock_in() from public;
grant execute on function public.clock_in() to authenticated;
