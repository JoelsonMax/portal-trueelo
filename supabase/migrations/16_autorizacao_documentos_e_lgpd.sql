-- =====================================================================
-- 16 · Autorização de documentos pelo cliente + Privacidade (LGPD)
-- Aplicado no Supabase em 10/12/2026 (várias migrações pelo painel/MCP),
-- consolidado aqui no estado final. Idempotente onde possível.
-- =====================================================================

-- ---------- Documentos: tipos, autorização, versões, guarda ----------
alter table public.documents add column if not exists category text not null default 'outros';
alter table public.documents add column if not exists requires_approval boolean not null default false;
alter table public.documents add column if not exists approval_status text;
alter table public.documents add column if not exists description text;
alter table public.documents add column if not exists file_sha256 text;
alter table public.documents add column if not exists responded_at timestamptz;
alter table public.documents add column if not exists replaces_id uuid references public.documents(id) on delete set null;
alter table public.documents add column if not exists version integer not null default 1;
alter table public.documents add column if not exists retain_until date;
alter table public.documents drop constraint if exists documents_category_chk;
alter table public.documents add constraint documents_category_chk check (category in ('contrato','aditivo','proposta','orcamento','planejamento','briefing','nota_fiscal','outros'));
alter table public.documents drop constraint if exists documents_approval_chk;
alter table public.documents add constraint documents_approval_chk check (
  (requires_approval = false and approval_status is null)
  or (requires_approval = true and approval_status in ('aguardando','aprovado','alteracao','recusado','substituido')));
create unique index if not exists documents_one_new_version on public.documents (replaces_id) where replaces_id is not null;

alter table public.reports  add column if not exists retain_until date;
alter table public.profiles add column if not exists closed_at timestamptz;
alter table public.profiles add column if not exists retain_until date;

-- ---------- Histórico das autorizações (só a função "aprovacao" grava) ----------
create table if not exists public.plan_events (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete restrict,
  client_id uuid not null,
  actor_id uuid, actor_name text, actor_email text,
  action text not null check (action in ('enviado','visualizado','aprovado','alteracao','recusado','substituido')),
  note text, document_name text, file_sha256 text, file_matches boolean,
  ip text, user_agent text, created_at timestamptz not null default now(),
  client_email text, verification text, pin_ok boolean, passkey_id uuid
);
alter table public.plan_events enable row level security;
drop policy if exists plan_events_select on public.plan_events;
create policy plan_events_select on public.plan_events for select using (client_id = (select auth.uid()) or public.my_level() >= 2);
-- leitura direta sem as colunas da equipe; o portal usa plan_history()
revoke select on public.plan_events from anon, authenticated;
grant select (id, document_id, client_id, actor_id, action, note, document_name, file_sha256, file_matches, client_email, verification, pin_ok, passkey_id, created_at)
  on public.plan_events to authenticated;

-- ---------- Segurança da resposta: código por e-mail, PIN, digital ----------
create table if not exists public.approval_codes (
  id uuid primary key default gen_random_uuid(),
  document_id uuid references public.documents(id) on delete cascade,
  client_id uuid not null, email text not null, code_hash text not null,
  attempts int not null default 0, expires_at timestamptz not null, used_at timestamptz,
  created_at timestamptz not null default now(),
  purpose text not null default 'resposta' constraint approval_codes_purpose_chk check (purpose in ('resposta','pin','privacidade'))
);
alter table public.approval_codes enable row level security;   -- sem políticas: só o servidor

create table if not exists public.client_security (
  user_id uuid primary key references auth.users(id) on delete cascade,
  pin_hash text, pin_set_at timestamptz, pin_failed int not null default 0, pin_locked_until timestamptz
);
alter table public.client_security enable row level security;  -- sem políticas: só o servidor

create table if not exists public.passkeys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  credential_id text not null unique, public_key text not null, alg int not null,
  sign_count bigint not null default 0, device_name text,
  created_at timestamptz not null default now(), last_used_at timestamptz
);
alter table public.passkeys enable row level security;
drop policy if exists passkeys_select_own on public.passkeys;
create policy passkeys_select_own on public.passkeys for select using (user_id = auth.uid());

create table if not exists public.webauthn_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null, kind text not null check (kind in ('cadastro','confirmacao')),
  challenge text not null, expires_at timestamptz not null, used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.webauthn_challenges enable row level security;

create table if not exists public.security_events (
  id bigserial primary key, user_id uuid not null, kind text not null, detail text,
  ip text, user_agent text, created_at timestamptz not null default now()
);
alter table public.security_events enable row level security;
drop policy if exists security_events_select on public.security_events;
create policy security_events_select on public.security_events for select using (user_id = auth.uid() or public.my_level() >= 2);

-- ---------- LGPD ----------
create table if not exists public.privacy_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null, user_name text, user_email text,
  scopes text[] not null check (scopes <@ array['contato','marketing','documentos','seguranca','conta']::text[] and cardinality(scopes) > 0),
  note text,
  status text not null default 'pendente' check (status in ('pendente','aprovado','recusado','executado')),
  requested_by uuid, requested_at timestamptz not null default now(),
  due_at timestamptz not null default (now() + interval '15 days'),
  decided_by uuid, decided_at timestamptz, decision_reason text,
  executed_at timestamptz, result jsonb, ip text, user_agent text
);
alter table public.privacy_requests enable row level security;
drop policy if exists privacy_requests_select on public.privacy_requests;
create policy privacy_requests_select on public.privacy_requests for select using (user_id = auth.uid() or public.my_level() >= 5);

create table if not exists public.access_log (   -- Marco Civil, art. 15: 6 meses
  id bigserial primary key, user_id uuid not null, ip text, user_agent text, at timestamptz not null default now()
);
alter table public.access_log enable row level security;
drop policy if exists access_log_select on public.access_log;
create policy access_log_select on public.access_log for select using (user_id = auth.uid() or public.my_level() >= 5);

create table if not exists public.storage_purge_queue (   -- arquivos a apagar pela API do Storage
  id bigserial primary key, bucket text not null, path text not null, reason text,
  created_at timestamptz not null default now(), done_at timestamptz, error text
);
alter table public.storage_purge_queue enable row level security;

-- ---------- Histórico para a tela (o cliente não vê dados da equipe) ----------
create or replace function public.plan_history(doc uuid)
returns table (id uuid, document_id uuid, client_id uuid, actor_id uuid, actor_name text, actor_email text, action text, note text,
  document_name text, file_sha256 text, file_matches boolean, ip text, user_agent text, client_email text, verification text,
  pin_ok boolean, passkey_id uuid, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select e.id, e.document_id, e.client_id, e.actor_id,
    case when public.my_level() >= 2 or e.actor_id = e.client_id then e.actor_name else 'Equipe True Elo' end,
    case when public.my_level() >= 2 or e.actor_id = auth.uid() then e.actor_email end,
    e.action, e.note, e.document_name, e.file_sha256, e.file_matches,
    case when public.my_level() >= 2 or e.actor_id = auth.uid() then e.ip end,
    case when public.my_level() >= 2 or e.actor_id = auth.uid() then e.user_agent end,
    e.client_email, e.verification, e.pin_ok, e.passkey_id, e.created_at
  from public.plan_events e
  where e.document_id = doc and (e.client_id = auth.uid() or public.my_level() >= 2)
  order by e.created_at;
$$;
revoke all on function public.plan_history(uuid) from public, anon;
grant execute on function public.plan_history(uuid) to authenticated;

-- ---------- Travas ----------
-- app.lgpd / app.plan_internal só são ligados dentro das funções abaixo (dono do banco).
create or replace function public.security_log_immutable() returns trigger language plpgsql set search_path = public as $$
begin
  if current_user = 'postgres' and (current_setting('app.lgpd', true) = 'on' or current_setting('app.plan_internal', true) = 'on') then
    return coalesce(new, old);
  end if;
  raise exception 'Este registro de segurança não pode ser alterado nem apagado.' using errcode = 'P0001';
end $$;
create or replace trigger plan_events_immutable before update or delete on public.plan_events for each row execute function public.security_log_immutable();
create or replace trigger security_events_immutable before update or delete on public.security_events for each row execute function public.security_log_immutable();

-- SECURITY INVOKER de propósito: precisa enxergar o papel de quem chamou
create or replace function public.plan_guard_update() returns trigger language plpgsql set search_path = public as $$
begin
  if old.requires_approval and current_user not in ('service_role','postgres','supabase_admin') then
    if new.storage_path is distinct from old.storage_path or new.url is distinct from old.url
       or new.file_sha256 is distinct from old.file_sha256 or new.approval_status is distinct from old.approval_status
       or new.responded_at is distinct from old.responded_at or new.client_id is distinct from old.client_id
       or new.requires_approval is distinct from old.requires_approval then
      raise exception 'Documento enviado para aprovação não pode ter arquivo, cliente ou situação alterados. Envie uma nova versão.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create or replace trigger plan_guard_update before update on public.documents for each row execute function public.plan_guard_update();

create or replace function public.plan_guard_insert() returns trigger language plpgsql set search_path = public as $$
begin
  if new.requires_approval and current_user not in ('service_role', 'postgres', 'supabase_admin') then
    if new.approval_status is distinct from 'aguardando' or new.file_sha256 is not null or new.responded_at is not null then
      raise exception 'Documento com autorização do cliente sempre começa aguardando a resposta dele.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create or replace trigger plan_guard_insert before insert on public.documents for each row execute function public.plan_guard_insert();

create or replace function public.plan_guard_delete() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if current_setting('app.lgpd', true) = 'on' then return old; end if;
  if old.requires_approval then
    if exists (select 1 from public.plan_events e where e.document_id = old.id and e.action in ('aprovado','alteracao','recusado','visualizado')) then
      raise exception 'Este documento já foi visto ou respondido pelo cliente e não pode ser apagado (é o comprovante).' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.documents n where n.replaces_id = old.id) then
      raise exception 'Este documento tem uma versão mais nova ligada a ele e não pode ser apagado.' using errcode = 'P0001';
    end if;
    perform set_config('app.plan_internal', 'on', true);
    delete from public.plan_events where document_id = old.id;
    perform set_config('app.plan_internal', 'off', true);
  end if;
  if old.retain_until is not null and old.retain_until >= current_date then
    raise exception 'Este documento está guardado por obrigação legal até %.', to_char(old.retain_until, 'DD/MM/YYYY') using errcode = 'P0001';
  end if;
  return old;
end $$;
create or replace trigger plan_guard_delete before delete on public.documents for each row execute function public.plan_guard_delete();

create or replace function public.protect_retained_files() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.bucket_id = 'documentos' and exists (
    select 1 from public.documents d
    where d.storage_path = old.name
      and ((d.retain_until is not null and d.retain_until >= current_date)
           or (d.requires_approval and exists (select 1 from public.plan_events e where e.document_id = d.id and e.action in ('aprovado','alteracao','recusado','visualizado'))))
  ) then
    raise exception 'Arquivo protegido: é comprovante ou está guardado por obrigação legal.' using errcode = 'P0001';
  end if;
  return old;
end $$;
create or replace trigger protect_retained_files before delete on storage.objects for each row execute function public.protect_retained_files();

-- ---------- Versões ----------
create or replace function public.plan_version_before_insert() returns trigger language plpgsql security definer set search_path = public as $$
declare prev record;
begin
  if new.replaces_id is null then new.version := 1; return new; end if;
  select id, client_id, requires_approval, version, approval_status into prev from public.documents where id = new.replaces_id;
  if prev.id is null or prev.client_id <> new.client_id or not prev.requires_approval or not new.requires_approval then
    raise exception 'A nova versão precisa ser do mesmo cliente e de um documento com autorização.' using errcode = 'P0001';
  end if;
  if prev.approval_status = 'substituido' then
    raise exception 'Este documento já foi substituído por outra versão.' using errcode = 'P0001';
  end if;
  new.version := prev.version + 1;
  return new;
end $$;
create or replace trigger plan_version_before_insert before insert on public.documents for each row execute function public.plan_version_before_insert();

create or replace function public.plan_version_after_register() returns trigger language plpgsql security definer set search_path = public as $$
declare prev record; who record;
begin
  if new.replaces_id is null or old.file_sha256 is not null or new.file_sha256 is null then return new; end if;
  select * into prev from public.documents where id = new.replaces_id;
  if prev.approval_status in ('aguardando', 'alteracao') then
    update public.documents set approval_status = 'substituido' where id = prev.id;
    select name, email into who from public.profiles where id = new.uploaded_by;
    insert into public.plan_events (document_id, client_id, actor_id, actor_name, actor_email, action, note, document_name, file_sha256)
    values (prev.id, prev.client_id, new.uploaded_by, who.name, who.email, 'substituido',
            'Substituído pela versão ' || new.version || ': ' || new.name, prev.name, prev.file_sha256);
  end if;
  return new;
end $$;
create or replace trigger plan_version_after_register after update of file_sha256 on public.documents for each row execute function public.plan_version_after_register();

revoke execute on function public.plan_guard_delete() from public, anon, authenticated;
revoke execute on function public.plan_version_after_register() from public, anon, authenticated;
revoke execute on function public.plan_version_before_insert() from public, anon, authenticated;
revoke execute on function public.protect_retained_files() from public, anon, authenticated;

-- ---------- LGPD: execução e rotina ----------
create or replace function public.lgpd_is_retained(d public.documents) returns boolean
language sql immutable set search_path = public as $$ select d.requires_approval or d.category in ('contrato','aditivo','nota_fiscal') $$;

create or replace function public.lgpd_drop_documents(ids uuid[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if ids is null or cardinality(ids) = 0 then return 0; end if;
  insert into public.storage_purge_queue (bucket, path, reason)
    select 'documentos', storage_path, 'lgpd' from public.documents where id = any(ids) and storage_path is not null;
  delete from public.plan_events where document_id = any(ids);
  update public.documents set replaces_id = null where replaces_id = any(ids);
  delete from public.documents where id = any(ids);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.lgpd_drop_reports(ids uuid[]) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if ids is null or cardinality(ids) = 0 then return 0; end if;
  insert into public.storage_purge_queue (bucket, path, reason)
    select 'documentos', storage_path, 'lgpd' from public.reports where id = any(ids) and storage_path is not null;
  delete from public.reports where id = any(ids);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.lgpd_execute(req uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  r public.privacy_requests; uid uuid; sc text[]; res jsonb := '{}'::jsonb; n int; keep_until date;
begin
  select * into r from public.privacy_requests where id = req for update;
  if r.id is null then raise exception 'Pedido não encontrado'; end if;
  if r.status not in ('pendente', 'aprovado') then raise exception 'Este pedido já foi finalizado.'; end if;
  uid := r.user_id;
  sc := case when 'conta' = any(r.scopes) then array['contato','marketing','documentos','seguranca','conta'] else r.scopes end;
  perform set_config('app.lgpd', 'on', true);

  if 'contato' = any(sc) then
    update public.profiles set phone = null where id = uid;
    res := res || jsonb_build_object('contato', 'Telefone apagado');
  end if;
  if 'marketing' = any(sc) then
    delete from public.campaign_metrics_daily where client_id = uid; get diagnostics n = row_count;
    delete from public.ad_balance where client_id = uid;
    delete from public.client_marketing where client_id = uid;
    update public.profiles set balance_alert = false, balance_reminder = 'nenhum' where id = uid;
    res := res || jsonb_build_object('marketing', format('Métricas (%s dias), contas de anúncio e saldo apagados', n));
  end if;
  if 'documentos' = any(sc) then
    n := public.lgpd_drop_documents(array(select d.id from public.documents d where d.client_id = uid and not public.lgpd_is_retained(d)));
    res := res || jsonb_build_object('documentos', format('%s documento(s) comum(ns) apagado(s)', n));
  end if;
  if 'seguranca' = any(sc) then
    delete from public.client_security where user_id = uid;
    delete from public.passkeys where user_id = uid;
    delete from public.webauthn_challenges where user_id = uid;
    delete from public.approval_codes where client_id = uid;
    res := res || jsonb_build_object('seguranca', 'PIN, digitais e códigos apagados');
  end if;
  if 'conta' = any(sc) then
    perform public.lgpd_drop_reports(array(select id from public.reports where client_id = uid and status <> 'publicado'));
    update public.reports set retain_until = (current_date + interval '10 years')::date where client_id = uid and status = 'publicado';
    update public.documents d set retain_until = case
        when d.category = 'nota_fiscal' then make_date(extract(year from d.created_at)::int + 6, 1, 1)
        else (current_date + interval '10 years')::date end
      where d.client_id = uid;
    perform public.lgpd_drop_documents(array(select id from public.documents where client_id = uid and retain_until < current_date));
    delete from auth.sessions where user_id = uid;
    keep_until := greatest(
      (select max(retain_until) from public.documents where client_id = uid),
      (select max(retain_until) from public.reports where client_id = uid));
    if keep_until is not null and keep_until >= current_date then
      if not exists (select 1 from public.plan_events where actor_id = uid) then
        delete from public.security_events where user_id = uid;
      end if;
      update public.profiles set phone = null, email_updates = false, balance_alert = false, balance_reminder = 'nenhum',
        closed_at = now(), retain_until = keep_until where id = uid;
      update auth.users set banned_until = 'infinity' where id = uid;
      res := res || jsonb_build_object('conta', format('Conta encerrada. Comprovantes, contratos, notas fiscais e relatórios publicados guardados por obrigação legal até %s; depois são apagados automaticamente.', to_char(keep_until, 'DD/MM/YYYY')),
                                       'guardado_ate', keep_until);
    else
      delete from public.security_events where user_id = uid;
      insert into public.storage_purge_queue (bucket, path, reason) values ('documentos', uid::text || '/', 'lgpd'), ('criativos', uid::text || '/', 'lgpd');
      delete from auth.users where id = uid;
      res := res || jsonb_build_object('conta', 'Conta e todos os dados apagados');
    end if;
  end if;

  update public.privacy_requests set status = 'executado', executed_at = now(), result = res where id = req;
  perform set_config('app.lgpd', 'off', true);
  return res;
end $$;

create or replace function public.lgpd_purge() returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p record; auto uuid[] := '{}'; n_docs int := 0; n_rep int := 0; n_acc int := 0; n_log int := 0;
begin
  for p in select id from public.privacy_requests where status = 'pendente' and due_at < now() order by requested_at loop
    update public.privacy_requests set status = 'aprovado', decided_at = now(),
      decision_reason = 'Aprovado automaticamente: passaram 15 dias sem resposta da True Elo.' where id = p.id;
    perform public.lgpd_execute(p.id);
    auto := auto || p.id;
  end loop;

  perform set_config('app.lgpd', 'on', true);
  n_docs := public.lgpd_drop_documents(array(select id from public.documents where retain_until < current_date));
  n_rep := public.lgpd_drop_reports(array(select id from public.reports where retain_until < current_date));
  for p in select pr.id from public.profiles pr
           where pr.closed_at is not null and pr.retain_until < current_date
             and not exists (select 1 from public.documents d where d.client_id = pr.id)
             and not exists (select 1 from public.reports r where r.client_id = pr.id) loop
    delete from public.security_events where user_id = p.id;
    delete from public.plan_events where client_id = p.id or actor_id = p.id;
    insert into public.storage_purge_queue (bucket, path, reason) values ('documentos', p.id::text || '/', 'prazo'), ('criativos', p.id::text || '/', 'prazo');
    delete from auth.users where id = p.id;
    n_acc := n_acc + 1;
  end loop;
  delete from public.access_log where at < now() - interval '6 months'; get diagnostics n_log = row_count;
  delete from public.approval_codes where expires_at < now() - interval '1 day';
  delete from public.webauthn_challenges where expires_at < now() - interval '1 day';
  delete from public.privacy_requests where status in ('executado', 'recusado')
    and coalesce(executed_at, decided_at, requested_at) < now() - interval '5 years';
  delete from public.storage_purge_queue where done_at < now() - interval '30 days';
  perform set_config('app.lgpd', 'off', true);
  return jsonb_build_object('pedidos_automaticos', to_jsonb(auto), 'documentos_vencidos', n_docs, 'relatorios_vencidos', n_rep,
    'contas_apagadas', n_acc, 'acessos_antigos', n_log);
end $$;

revoke all on function public.lgpd_drop_documents(uuid[]) from public, anon, authenticated;
revoke all on function public.lgpd_drop_reports(uuid[]) from public, anon, authenticated;
revoke all on function public.lgpd_execute(uuid) from public, anon, authenticated;
revoke all on function public.lgpd_purge() from public, anon, authenticated;
grant execute on function public.lgpd_execute(uuid) to service_role;
grant execute on function public.lgpd_purge() to service_role;

-- Todo dia às 05:37 (Fortaleza): função "privacidade", ação "rotina"
select cron.schedule('privacidade-rotina-diaria', '37 8 * * *',
  $$select public.call_edge_function('privacidade', '{"action":"rotina"}'::jsonb)$$);
