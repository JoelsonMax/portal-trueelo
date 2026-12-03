// Edge Function "marketing-sync": busca os números das campanhas de cada cliente
// (Meta Ads, Google Ads e Google Analytics 4) e guarda em campaign_metrics_daily.
//
// Quem pode chamar:
//  - o agendador do banco (cabeçalho x-cron-secret), todo dia de manhã;
//  - Moderador para cima, pelo botão "Sincronizar agora" no portal.
//
// Segredos usados (tabela integration_secrets, nunca expostos ao navegador):
//  meta_api_token, google_client_id, google_client_secret, google_refresh_token,
//  google_login_customer_id e, opcionalmente, google_developer_token.
//  Desde 09/09/2026 o Google aposentou o developer token: o nível de acesso à
//  API do Google Ads vem do projeto do Google Cloud dono do Client ID/Secret
//  ("Google Ads API Overview" no Cloud Console). Se houver token salvo, ele é
//  enviado por compatibilidade; se não houver, a chamada segue sem ele.
// Versões das APIs (tabela settings, opcionais): int_meta_api_version, int_google_ads_api_version
//
// Saldo da Meta (desde 03/12/2026): junto com os números, lê o saldo pré-pago da
// conta de anúncio e grava em ad_balance. Na execução agendada (6h10), manda pelo
// Brevo (BREVO_API_KEY) o aviso de "saldo acabando" e os lembretes periódicos que
// cada cliente escolheu em Minha conta → Avisos de saldo. Erro no saldo não
// marca a sincronização como falha: os números continuam valendo.

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const LEVEL: Record<string, number> = { proprietario: 6, administrador: 5, moderador: 4, editor: 3, equipe: 2, usuario: 1 };
const DEFAULT_META_VERSION = "v23.0";
const DEFAULT_GOOGLE_ADS_VERSION = "v26";

type Row = {
  client_id: string; source: string; day: string;
  spend?: number; impressions?: number; reach?: number; clicks?: number;
  leads?: number; purchases?: number; conversions?: number; conversion_value?: number;
  sessions?: number; users?: number; pageviews?: number; raw?: unknown;
};

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // ---------- quem está chamando? ----------
  const secrets = await loadSecrets(admin);
  const cronHeader = req.headers.get("x-cron-secret");
  let trigger = "manual";
  if (cronHeader) {
    if (!secrets.cron_secret || cronHeader !== secrets.cron_secret) return json({ error: "Acesso negado" }, 403);
    trigger = "agendado";
  } else {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data } = await admin.auth.getUser(jwt);
    if (!data?.user) return json({ error: "Sessão expirada" }, 401);
    const { data: me } = await admin.from("profiles").select("role").eq("id", data.user.id).single();
    if (!me || (LEVEL[me.role] ?? 0) < 4) return json({ error: "Acesso negado" }, 403);
  }

  const body = await req.json().catch(() => ({}));
  const days = Math.min(Math.max(parseInt(body.days ?? "30", 10) || 30, 1), 400);
  const onlyClient = typeof body.client_id === "string" ? body.client_id : null;

  const until = new Date();
  const since = new Date(until.getTime() - (days - 1) * 86400000);
  const range = { since: isoDay(since), until: isoDay(until) };

  const settings = await loadSettings(admin);
  const metaVersion = settings.int_meta_api_version || DEFAULT_META_VERSION;
  const adsVersion = settings.int_google_ads_api_version || DEFAULT_GOOGLE_ADS_VERSION;

  let q = admin.from("client_marketing").select("client_id, meta_ad_account_id, google_ads_customer_id, ga4_property_id");
  if (onlyClient) q = q.eq("client_id", onlyClient);
  const { data: clients, error: cErr } = await q;
  if (cErr) return json({ error: "Não foi possível ler as contas dos clientes" }, 500);

  const { data: run } = await admin.from("sync_runs").insert({ trigger }).select("id").single();

  // Token do Google (um só para Google Ads e Analytics)
  let googleToken: string | null = null;
  let googleTokenError: string | null = null;
  const needsGoogle = (clients ?? []).some((c) => c.google_ads_customer_id || c.ga4_property_id);
  if (needsGoogle) {
    try { googleToken = await googleAccessToken(secrets); }
    catch (e) { googleTokenError = (e as Error).message; }
  }

  const summary: Record<string, Record<string, string>> = {};
  let allOk = true;

  for (const c of clients ?? []) {
    const s: Record<string, string> = {};
    summary[c.client_id] = s;

    if (c.meta_ad_account_id) {
      try {
        if (!secrets.meta_api_token) throw new Error("Token da Meta não configurado");
        const rows = await fetchMeta(c.client_id, c.meta_ad_account_id, secrets.meta_api_token, metaVersion, range);
        await upsert(admin, rows);
        s.meta = `ok (${rows.length} dias)`;
      } catch (e) { s.meta = `erro: ${(e as Error).message}`; allOk = false; }
      try {
        if (secrets.meta_api_token) s.saldo = await syncBalance(admin, c.client_id, c.meta_ad_account_id, secrets.meta_api_token, metaVersion);
      } catch (e) { s.saldo = `erro: ${(e as Error).message}`; }
    }

    if (c.google_ads_customer_id) {
      try {
        if (!googleToken) throw new Error(googleTokenError ?? "Google não conectado");
        const rows = await fetchGoogleAds(c.client_id, c.google_ads_customer_id, googleToken, secrets, adsVersion, range);
        await upsert(admin, rows);
        s.google_ads = `ok (${rows.length} dias)`;
      } catch (e) { s.google_ads = `erro: ${(e as Error).message}`; allOk = false; }
    }

    if (c.ga4_property_id) {
      try {
        if (!googleToken) throw new Error(googleTokenError ?? "Google não conectado");
        const rows = await fetchGa4(c.client_id, c.ga4_property_id, googleToken, range);
        await upsert(admin, rows);
        s.ga4 = `ok (${rows.length} dias)`;
      } catch (e) { s.ga4 = `erro: ${(e as Error).message}`; allOk = false; }
    }
  }

  // Avisos de saldo: só na execução agendada (de manhã), nunca no botão "Sincronizar agora"
  let avisosSaldo: number | string = 0;
  if (trigger === "agendado") {
    try { avisosSaldo = await balanceEmails(admin, onlyClient); }
    catch (e) { avisosSaldo = `erro: ${(e as Error).message}`; console.error("avisos de saldo", e); }
  }

  if (run?.id) {
    await admin.from("sync_runs").update({ finished_at: new Date().toISOString(), ok: allOk, summary: { range, clients: summary, avisos_saldo: avisosSaldo } }).eq("id", run.id);
  }
  return json({ ok: allOk, range, clients: summary });
});

// ---------------------------------------------------------------------
async function loadSecrets(admin: any): Promise<Record<string, string>> {
  const { data } = await admin.from("integration_secrets").select("key, value");
  return Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]));
}
async function loadSettings(admin: any): Promise<Record<string, string>> {
  const { data } = await admin.from("settings").select("key, value").like("key", "int_%");
  return Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value ?? ""]));
}
async function upsert(admin: any, rows: Row[]) {
  if (!rows.length) return;
  const stamped = rows.map((r) => ({ ...r, synced_at: new Date().toISOString() }));
  for (let i = 0; i < stamped.length; i += 500) {
    const { error } = await admin.from("campaign_metrics_daily").upsert(stamped.slice(i, i + 500), { onConflict: "client_id,source,day" });
    if (error) throw new Error("Falha ao gravar no banco: " + error.message);
  }
}

// ---------------------------------------------------------------------
// Meta Ads (Marketing API: insights diários da conta de anúncio)
// ---------------------------------------------------------------------
const LEAD_TYPES = ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead", "onsite_web_lead"];
const PURCHASE_TYPES = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase", "onsite_web_purchase"];

function pickAction(list: any[] | undefined, types: string[]) {
  if (!Array.isArray(list)) return 0;
  // usa o primeiro tipo encontrado na ordem de preferência (evita somar o mesmo evento duas vezes)
  for (const t of types) {
    const hit = list.find((a) => a.action_type === t);
    if (hit) return num(hit.value);
  }
  return 0;
}

async function fetchMeta(clientId: string, accountId: string, token: string, version: string, range: { since: string; until: string }): Promise<Row[]> {
  const act = accountId.trim().startsWith("act_") ? accountId.trim() : `act_${accountId.trim().replace(/\D/g, "")}`;
  const params = new URLSearchParams({
    fields: "spend,impressions,reach,clicks,actions,action_values",
    level: "account",
    time_increment: "1",
    time_range: JSON.stringify(range),
    limit: "500",
    access_token: token,
  });
  let url: string | null = `https://graph.facebook.com/${version}/${act}/insights?${params}`;
  const rows: Row[] = [];
  while (url) {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
    for (const d of data.data ?? []) {
      const leads = pickAction(d.actions, LEAD_TYPES);
      const purchases = pickAction(d.actions, PURCHASE_TYPES);
      rows.push({
        client_id: clientId, source: "meta", day: d.date_start,
        spend: num(d.spend), impressions: num(d.impressions), reach: num(d.reach), clicks: num(d.clicks),
        leads, purchases, conversions: leads + purchases,
        conversion_value: pickAction(d.action_values, PURCHASE_TYPES),
        raw: { actions: d.actions ?? [] },
      });
    }
    url = data.paging?.next ?? null;
  }
  return rows;
}

// ---------------------------------------------------------------------
// Google (token de acesso a partir do refresh token salvo na conexão)
// ---------------------------------------------------------------------
async function googleAccessToken(secrets: Record<string, string>) {
  if (!secrets.google_client_id || !secrets.google_client_secret) throw new Error("Credenciais do Google não configuradas");
  if (!secrets.google_refresh_token) throw new Error("Google não conectado (clique em Conectar Google)");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: secrets.google_client_id,
      client_secret: secrets.google_client_secret,
      refresh_token: secrets.google_refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(data.error_description ?? data.error ?? "Falha ao obter acesso ao Google");
  return data.access_token as string;
}

// Google Ads: métricas diárias da conta do cliente
async function fetchGoogleAds(clientId: string, customerId: string, token: string, secrets: Record<string, string>, version: string, range: { since: string; until: string }): Promise<Row[]> {
  const cid = customerId.replace(/\D/g, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  if (secrets.google_developer_token) headers["developer-token"] = secrets.google_developer_token;
  if (secrets.google_login_customer_id) headers["login-customer-id"] = secrets.google_login_customer_id.replace(/\D/g, "");
  const query = `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value
                 FROM customer WHERE segments.date BETWEEN '${range.since}' AND '${range.until}'`;
  const res = await fetch(`https://googleads.googleapis.com/${version}/customers/${cid}/googleAds:searchStream`, {
    method: "POST", headers, body: JSON.stringify({ query }),
  });
  const data = await res.json();
  if (!res.ok) {
    const msg = Array.isArray(data) ? data[0]?.error?.message : data?.error?.message;
    throw new Error(msg ?? `HTTP ${res.status}`);
  }
  const chunks = Array.isArray(data) ? data : [data];
  const rows: Row[] = [];
  for (const chunk of chunks) {
    for (const r of chunk.results ?? []) {
      const m = r.metrics ?? {};
      const conv = num(m.conversions);
      rows.push({
        client_id: clientId, source: "google_ads", day: r.segments?.date,
        spend: Math.round(num(m.costMicros) / 10000) / 100,
        impressions: num(m.impressions), clicks: num(m.clicks),
        conversions: conv, leads: 0, purchases: 0,
        conversion_value: num(m.conversionsValue),
      });
    }
  }
  return rows.filter((r) => r.day);
}

// Google Analytics 4: sessões, usuários, visualizações e eventos-chave por dia
async function fetchGa4(clientId: string, propertyId: string, token: string, range: { since: string; until: string }): Promise<Row[]> {
  const pid = propertyId.replace(/\D/g, "");
  const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${pid}:runReport`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      dateRanges: [{ startDate: range.since, endDate: range.until }],
      dimensions: [{ name: "date" }],
      metrics: [{ name: "sessions" }, { name: "totalUsers" }, { name: "screenPageViews" }, { name: "keyEvents" }],
      limit: 1000,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
  return (data.rows ?? []).map((r: any) => {
    const d = r.dimensionValues?.[0]?.value ?? "";
    const v = (r.metricValues ?? []).map((x: any) => num(x.value));
    return {
      client_id: clientId, source: "ga4", day: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
      sessions: v[0] ?? 0, users: v[1] ?? 0, pageviews: v[2] ?? 0, conversions: v[3] ?? 0,
    } as Row;
  });
}

// ---------------------------------------------------------------------
// Saldo da conta de anúncio da Meta
// ---------------------------------------------------------------------
const LOW_DAYS = 3;
const DEFAULT_SITE = "https://portal.trueelo.com.br/";

// "Saldo disponível (R$1.234,56 BRL)" / "Available balance (R$1,234.56 BRL)" → 1234.56
function parseMoney(text: string): number | null {
  const m = String(text ?? "").match(/(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/);
  if (!m) return null;
  let t = m[1].replace(/\s/g, "");
  const lastSep = Math.max(t.lastIndexOf(","), t.lastIndexOf("."));
  if (lastSep >= 0 && t.length - lastSep - 1 <= 2) {
    t = t.slice(0, lastSep).replace(/[.,]/g, "") + "." + t.slice(lastSep + 1);
  } else {
    t = t.replace(/[.,]/g, "");
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

async function graphGet(url: string) {
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
  return data;
}

async function syncBalance(admin: any, clientId: string, accountId: string, token: string, version: string): Promise<string> {
  const act = accountId.trim().startsWith("act_") ? accountId.trim() : `act_${accountId.trim().replace(/\D/g, "")}`;
  const base = `https://graph.facebook.com/${version}/${act}?access_token=${encodeURIComponent(token)}&fields=`;
  let acc: any;
  try {
    acc = await graphGet(base + "currency,account_status,is_prepay_account,funding_source_details");
  } catch {
    // sem permissão para a forma de pagamento: lê pelo menos se a conta é pré-paga
    acc = await graphGet(base + "currency,account_status,is_prepay_account");
  }
  const isPrepay = acc.is_prepay_account === true;
  const display = String(acc.funding_source_details?.display_string ?? "");
  // Só confia no número quando a forma de pagamento é o saldo pré-pago (texto com "saldo"/"balance")
  const balance = isPrepay && /saldo|balance|fundos|funds/i.test(display) ? parseMoney(display) : null;

  // média de gasto por dia nos últimos 7 dias completos (Meta)
  const today = new Date();
  const from = isoDay(new Date(today.getTime() - 7 * 86400000));
  const to = isoDay(new Date(today.getTime() - 86400000));
  const { data: last } = await admin.from("campaign_metrics_daily").select("spend")
    .eq("client_id", clientId).eq("source", "meta").gte("day", from).lte("day", to);
  const spent7 = (last ?? []).reduce((a: number, r: any) => a + num(r.spend), 0);
  const avg = Math.round((spent7 / 7) * 100) / 100;
  const daysLeft = balance !== null && avg > 0 ? Math.round((balance / avg) * 10) / 10 : null;

  const { error } = await admin.from("ad_balance").upsert({
    client_id: clientId, is_prepay: isPrepay, balance, currency: acc.currency ?? null,
    avg_daily_spend: avg, days_left: daysLeft, account_status: acc.account_status ?? null,
    fetched_at: new Date().toISOString(),
  }, { onConflict: "client_id" });
  if (error) throw new Error("Falha ao gravar o saldo: " + error.message);

  if (!isPrepay) return "conta paga no cartão (sem saldo pré-pago)";
  if (balance === null) return "pré-paga, mas a Meta não informou o saldo";
  return `R$ ${balance.toFixed(2).replace(".", ",")}` + (daysLeft !== null ? ` (dura ~${daysLeft} dias)` : "");
}

const brlTxt = (v: number) => Number(v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const escHtml = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const FREQ_DAYS: Record<string, number> = { semanal: 7, quinzenal: 15, mensal: 30 };

async function sendBrevo(to: { email: string; name?: string }, subject: string, html: string) {
  const apiKey = Deno.env.get("BREVO_API_KEY");
  if (!apiKey) return false;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: Deno.env.get("BREVO_SENDER_EMAIL") || "agenciatrueelo@gmail.com", name: Deno.env.get("BREVO_SENDER_NAME") ?? "True Elo" },
      to: [to], subject, htmlContent: html,
    }),
  });
  if (!res.ok) console.error("brevo", res.status, await res.text());
  return res.ok;
}

function balanceEmail(kind: "low" | "reminder", name: string, balance: number, daysLeft: number | null, site: string) {
  const low = kind === "low";
  const daysTxt = daysLeft === null ? "" : daysLeft < 1 ? "menos de 1 dia" : `cerca de ${Math.floor(daysLeft)} ${Math.floor(daysLeft) === 1 ? "dia" : "dias"}`;
  const title = low ? "Seu saldo de anúncios está acabando" : "Lembrete: saldo dos seus anúncios";
  const lead = balance <= 1
    ? "Seu saldo zerou. Enquanto não houver saldo, os anúncios ficam parados."
    : daysTxt ? `No ritmo atual, dá para ${daysTxt} de anúncios.${low ? " Quando o saldo zera, os anúncios param de aparecer." : ""}` : "";
  return `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#00001b;padding:32px 16px">
    <div style="max-width:560px;margin:0 auto;background:#060b3a;border-radius:14px;padding:28px;color:#f1f4fa">
      <p style="margin:0 0 18px;font-size:22px;font-weight:bold"><span style="color:#389cb6">True</span><span style="color:#c0904d">Elo</span></p>
      <h2 style="margin:0 0 12px;font-size:20px;color:#fff">${title}</h2>
      <p style="margin:0 0 6px;line-height:1.6;color:#cdd3e3">Olá, ${escHtml(name)}! O saldo da sua conta de anúncios no Facebook e Instagram está em:</p>
      <p style="margin:6px 0;font-size:30px;font-weight:bold;color:${low ? "#fbbf24" : "#4fc3df"}">${brlTxt(balance)}</p>
      ${lead ? `<p style="margin:0 0 8px;line-height:1.6;color:#9aa3bd">${lead}</p>` : ""}
      <p style="margin:22px 0;text-align:center"><a href="${escHtml(site)}#adicionar-saldo" style="display:inline-block;background:#389cb6;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:bold">Adicionar saldo</a></p>
      <p style="margin:0 0 18px;font-size:13px;line-height:1.6;color:#9aa3bd">O botão abre o seu portal com o passo a passo. O pagamento (PIX ou boleto) é feito na página oficial da Meta. Dúvidas? Responda este e-mail ou chame a True Elo no WhatsApp (83) 98604-5199.</p>
      <p style="margin:0;line-height:1.6">Um abraço,<br><strong>Equipe True Elo</strong></p>
      <p style="margin:24px 0 0;font-size:12px;color:#6b7391;line-height:1.6">Você recebe este aviso porque é cliente da True Elo. <a href="${escHtml(site)}#avisos" style="color:#6b7391">Mudar ou desligar os avisos de saldo</a>.</p>
    </div>
  </div>`;
}

async function balanceEmails(admin: any, onlyClient: string | null): Promise<number> {
  const site = Deno.env.get("SITE_URL") || DEFAULT_SITE;
  let q = admin.from("ad_balance").select("client_id, is_prepay, balance, days_left, avg_daily_spend, low_alert_sent_at, reminder_sent_at");
  if (onlyClient) q = q.eq("client_id", onlyClient);
  const { data: rows } = await q;
  const list = (rows ?? []).filter((r: any) => r.is_prepay && r.balance !== null);
  if (!list.length) return 0;
  const { data: people } = await admin.from("profiles").select("id, name, email, role, balance_alert, balance_reminder")
    .in("id", list.map((r: any) => r.client_id));
  const byId = Object.fromEntries((people ?? []).map((p: any) => [p.id, p]));
  const { data: owner } = await admin.from("profiles").select("name, email").eq("role", "proprietario").maybeSingle();
  const agencyTo = Deno.env.get("NOTIFY_EMAIL") || owner?.email;
  const now = Date.now();
  let sent = 0;

  for (const r of list) {
    const p = byId[r.client_id];
    if (!p || p.role !== "usuario" || !p.email) continue;
    const balance = num(r.balance);
    const days = r.days_left === null ? null : num(r.days_left);
    const spending = num(r.avg_daily_spend) > 0;
    const low = (spending && days !== null && days <= LOW_DAYS) || (balance <= 1 && spending);

    let alerted = false;
    if (low && !r.low_alert_sent_at) {
      alerted = true;
      if (p.balance_alert !== false && await sendBrevo({ email: p.email, name: p.name }, "Seu saldo de anúncios está acabando", balanceEmail("low", p.name || "cliente", balance, days, site))) sent++;
      if (agencyTo) {
        await sendBrevo({ email: agencyTo }, `Saldo baixo: ${p.name || p.email} (${brlTxt(balance)})`, `
          <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6">
            <p>O saldo da Meta de <strong>${escHtml(p.name || p.email)}</strong> está em <strong>${brlTxt(balance)}</strong>${days !== null ? ` (dura cerca de ${days} dias no ritmo atual)` : ""}.</p>
            <p>${p.balance_alert !== false ? "O cliente também recebeu o aviso por e-mail." : "O cliente <strong>desligou</strong> os avisos de saldo: vale avisar pelo WhatsApp."}</p>
            <p><a href="${escHtml(site)}">Abrir o portal</a></p>
          </div>`);
      }
      await admin.from("ad_balance").update({ low_alert_sent_at: new Date().toISOString() }).eq("client_id", r.client_id);
    } else if (!low && r.low_alert_sent_at) {
      // saldo voltou: o próximo aviso pode sair quando ele cair de novo
      await admin.from("ad_balance").update({ low_alert_sent_at: null }).eq("client_id", r.client_id);
    }

    const every = FREQ_DAYS[p.balance_reminder];
    if (every && !alerted) {
      const last = r.reminder_sent_at ? new Date(r.reminder_sent_at).getTime() : 0;
      // margem de 6 horas para o horário da sincronização variar um pouco
      if (!last || now - last >= every * 86400000 - 6 * 3600000) {
        if (await sendBrevo({ email: p.email, name: p.name }, `Saldo dos seus anúncios: ${brlTxt(balance)}`, balanceEmail("reminder", p.name || "cliente", balance, days, site))) sent++;
        await admin.from("ad_balance").update({ reminder_sent_at: new Date().toISOString() }).eq("client_id", r.client_id);
      }
    }
  }
  return sent;
}
