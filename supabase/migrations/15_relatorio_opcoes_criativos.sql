-- Relatório mensal: padrão de métricas por cliente + imagens dos melhores criativos
alter table public.client_marketing add column if not exists report_options jsonb;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('criativos', 'criativos', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
