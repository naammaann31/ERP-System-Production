-- Days Worked on payrolls is informational only (generate_payroll() has no
-- such parameter, it is never used in any salary/LOP/net-pay calculation),
-- but HR can type a half-day value into it (e.g. 21.5) when correcting a
-- record by hand. The column was `integer`, so any such save failed with a
-- Postgres type error. Widen it to `numeric` so a decimal value can actually
-- be stored. Existing integer values are preserved unchanged; no backfill.
alter table public.payrolls
  alter column days_worked type numeric using days_worked::numeric;
