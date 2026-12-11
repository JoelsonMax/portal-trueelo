-- 18 · O cliente pode desligar só o e-mail de lembrete de 24 horas (documento aguardando aprovação),
-- sem desligar os outros e-mails informativos. O lembrete no sininho do portal continua.
alter table public.profiles add column if not exists approval_reminder_email boolean not null default true;

create or replace function public.set_approval_reminder_email(enabled boolean) returns void
language sql security definer set search_path = public as $$
  update public.profiles set approval_reminder_email = enabled where id = auth.uid()
$$;
revoke all on function public.set_approval_reminder_email(boolean) from public, anon;
grant execute on function public.set_approval_reminder_email(boolean) to authenticated;
