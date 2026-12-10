-- Adds a way for the client to tell "my clock-out click actually closed the
-- record" apart from "the record was already closed by something else
-- (usually the auto-clockout cron winning a race) before my click arrived".
--
-- public.clock_out(uuid) is NOT modified in any way — its logic, signature,
-- and return type are left completely untouched, so every existing caller
-- and every existing clock-in/clock-out behavior keeps working exactly as
-- it does today. This migration only adds a new wrapper function alongside
-- it that: (1) snapshots the record's status before calling clock_out(), so
-- it knows whether the record was already closed, then (2) calls the real,
-- unchanged clock_out() to do the actual work, then (3) returns both the
-- resulting row and that already-closed flag together as jsonb.
create or replace function public.clock_out_v2(p_attendance_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_before_status text;
  v_already_closed boolean;
  v_result public.attendance;
begin
  select status into v_before_status
  from public.attendance
  where id = p_attendance_id;

  v_already_closed := (v_before_status is not null and v_before_status <> 'Checked In');

  -- Delegates to the existing, unmodified function for every bit of the
  -- actual work (ownership check, worked-seconds calc, half-day rule,
  -- idempotent no-op) — this wrapper adds information, not behavior.
  v_result := public.clock_out(p_attendance_id);

  return jsonb_build_object(
    'record', to_jsonb(v_result),
    'already_closed', v_already_closed
  );
end;
$$;

revoke all on function public.clock_out_v2(uuid) from public;
grant execute on function public.clock_out_v2(uuid) to authenticated;
