-- Which tour template a tour is served: 'current' (today's tour.html) or
-- 'next' (tour-next.html, the next design phase). Set per tour by an admin.
-- Additive only: every existing tour stays on 'current'.
-- Applied to the live database on 2026-12-03.
alter table public.cities
  add column if not exists tour_version text not null default 'current';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'cities_tour_version_check'
  ) then
    alter table public.cities
      add constraint cities_tour_version_check
      check (tour_version in ('current', 'next'));
  end if;
end $$;

comment on column public.cities.tour_version is
  'Tour template served to walkers: current (tour.html) or next (tour-next.html). Admin-only switch.';
