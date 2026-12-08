-- Correr una sola vez en Supabase → SQL Editor → New query → Run.
--
-- Una fila por usuario con todo el estado de la app en JSON.
-- RLS (Row Level Security): cada usuario solo puede leer y escribir SU fila.
-- Sin login no se ve nada, aunque alguien tenga la publishable key.

create table if not exists public.app_state (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  data       jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.app_state enable row level security;

create policy "ver mi fila" on public.app_state
  for select to authenticated using ((select auth.uid()) = user_id);

create policy "crear mi fila" on public.app_state
  for insert to authenticated with check ((select auth.uid()) = user_id);

create policy "editar mi fila" on public.app_state
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
