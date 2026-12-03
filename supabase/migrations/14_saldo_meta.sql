-- 14. Saldo da conta de anúncio da Meta e avisos de saldo
--
-- ad_balance: uma linha por cliente, atualizada pela função marketing-sync
-- todo dia. Guarda só o necessário para o quadro "Saldo e pagamentos"
-- (nunca dados de cartão ou da forma de pagamento).
-- profiles.balance_alert / balance_reminder: preferências do cliente,
-- alteradas só por ele mesmo pela função set_balance_prefs.

create table if not exists public.ad_balance (
  client_id uuid primary key references public.profiles(id) on delete cascade,
  is_prepay boolean,
  balance numeric(14,2),          -- saldo pré-pago disponível (null se a Meta não informar)
  currency text,
  avg_daily_spend numeric(14,2),  -- média dos últimos 7 dias (Meta)
  days_left numeric(8,1),         -- quanto o saldo dura no ritmo atual
  account_status int,
  fetched_at timestamptz not null default now(),
  low_alert_sent_at timestamptz,  -- último aviso de "saldo acabando" (zera quando o saldo volta)
  reminder_sent_at timestamptz    -- último lembrete periódico
);

alter table public.ad_balance enable row level security;

drop policy if exists ab_select on public.ad_balance;
create policy ab_select on public.ad_balance for select to authenticated
  using (client_id = (select auth.uid()) or public.my_level() >= 2);
-- sem policy de escrita: só o servidor (service role) grava

alter table public.profiles
  add column if not exists balance_alert boolean not null default true,
  add column if not exists balance_reminder text not null default 'nenhum';

alter table public.profiles drop constraint if exists profiles_balance_reminder_check;
alter table public.profiles add constraint profiles_balance_reminder_check
  check (balance_reminder in ('nenhum', 'semanal', 'quinzenal', 'mensal'));

create or replace function public.set_balance_prefs(alert boolean, reminder text)
returns void language plpgsql security definer set search_path = public as $$
declare old_reminder text;
begin
  if reminder not in ('nenhum', 'semanal', 'quinzenal', 'mensal') then
    raise exception 'Frequência inválida';
  end if;
  select balance_reminder into old_reminder from public.profiles where id = auth.uid();
  update public.profiles
     set balance_alert = alert,
         balance_reminder = reminder
   where id = auth.uid();
  -- ao escolher uma frequência nova, o primeiro lembrete sai na manhã seguinte
  if reminder <> 'nenhum' and reminder is distinct from old_reminder then
    update public.ad_balance set reminder_sent_at = null where client_id = auth.uid();
  end if;
end $$;

revoke execute on function public.set_balance_prefs(boolean, text) from public, anon;
grant execute on function public.set_balance_prefs(boolean, text) to authenticated;
