-- 17 · Notificações do cliente dentro do portal e lembrete de aprovação depois de 24 horas
-- O cliente recebe no sininho:
--   * "documento_aprovacao": quando a equipe envia um documento que precisa da autorização dele;
--   * "lembrete_aprovacao": 24 horas depois, se ainda não respondeu (o mesmo lembrete vai por e-mail).
-- O aviso sai do sininho sozinho quando o cliente responde (ou o documento é substituído/apagado).
-- O lembrete por e-mail é enviado pela função "aprovacao" (ação "lembretes"), chamada de hora em hora pelo pg_cron.

create table if not exists public.client_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('documento_aprovacao', 'lembrete_aprovacao')),
  document_id uuid references public.documents(id) on delete cascade,
  title text not null,
  body text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  resolved_at timestamptz,
  email_reminder boolean not null default true,   -- false: aviso criado antes do lembrete existir (não manda e-mail)
  emailed_at timestamptz
);
create index if not exists client_notifications_user_idx on public.client_notifications (user_id, resolved_at, created_at desc);
create unique index if not exists client_notifications_once on public.client_notifications (document_id, kind);

alter table public.client_notifications enable row level security;
create policy client_notifications_select_own on public.client_notifications for select using (user_id = (select auth.uid()));
revoke all on public.client_notifications from anon, authenticated;
grant select on public.client_notifications to authenticated;
grant all on public.client_notifications to service_role;

-- O cliente só marca os próprios avisos como lidos
create or replace function public.notifications_mark_read(ids uuid[] default null, p_document uuid default null) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update public.client_notifications set read_at = now()
   where user_id = auth.uid() and read_at is null and (ids is null or id = any(ids)) and (p_document is null or document_id = p_document);
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.notifications_mark_read(uuid[], uuid) from public, anon;
grant execute on function public.notifications_mark_read(uuid[], uuid) to authenticated;

-- Novo aviso quando o envio é registrado (evento "enviado", gravado só pela função aprovacao)
create or replace function public.notify_document_sent() returns trigger
language plpgsql security definer set search_path = public as $$
declare d public.documents;
begin
  if new.action <> 'enviado' then return new; end if;
  select * into d from public.documents where id = new.document_id;
  if d.id is null or d.approval_status is distinct from 'aguardando' then return new; end if;
  insert into public.client_notifications (user_id, kind, document_id, title, body)
  values (d.client_id, 'documento_aprovacao', d.id, 'Novo documento aguardando sua aprovação',
          d.name || coalesce(' (versão ' || nullif(d.version, 1) || ')', ''))
  on conflict (document_id, kind) do nothing;
  return new;
end $$;
revoke all on function public.notify_document_sent() from public, anon, authenticated;
create or replace trigger notify_document_sent after insert on public.plan_events
  for each row execute function public.notify_document_sent();

-- Quando o cliente responde (ou o documento é substituído), os avisos daquele documento saem do sininho
create or replace function public.notify_document_resolved() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.approval_status = 'aguardando' and new.approval_status is distinct from 'aguardando' then
    update public.client_notifications set resolved_at = now() where document_id = new.id and resolved_at is null;
  end if;
  return new;
end $$;
revoke all on function public.notify_document_resolved() from public, anon, authenticated;
create or replace trigger notify_document_resolved after update of approval_status on public.documents
  for each row execute function public.notify_document_resolved();

-- Conta encerrada (LGPD): avisos apagados na hora
create or replace function public.notify_account_closed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.closed_at is not null and old.closed_at is null then
    delete from public.client_notifications where user_id = new.id;
  end if;
  return new;
end $$;
revoke all on function public.notify_account_closed() from public, anon, authenticated;
create or replace trigger notify_account_closed after update of closed_at on public.profiles
  for each row execute function public.notify_account_closed();

-- Documentos que já estavam aguardando: aviso no sininho, sem e-mail de lembrete
insert into public.client_notifications (user_id, kind, document_id, title, body, created_at, email_reminder)
select d.client_id, 'documento_aprovacao', d.id, 'Novo documento aguardando sua aprovação', d.name, d.created_at, false
  from public.documents d join public.profiles p on p.id = d.client_id
 where d.requires_approval and d.approval_status = 'aguardando' and p.closed_at is null
on conflict (document_id, kind) do nothing;

-- Lembrete de hora em hora (minuto 23)
select cron.schedule('lembrete-aprovacao-24h', '23 * * * *',
  $$select public.call_edge_function('aprovacao', '{"action":"lembretes"}'::jsonb)$$);
