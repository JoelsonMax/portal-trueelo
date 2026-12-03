-- Dia 4 de cada mês, 8h20 (Brasília): se ainda houver relatório mensal em rascunho,
-- a função relatorio-mensal lembra o Proprietário por e-mail.
select cron.schedule('lembrete-relatorio-mensal', '20 11 4 * *',
  $$select public.call_edge_function('relatorio-mensal', '{"action":"lembrete_rascunhos"}'::jsonb)$$);
