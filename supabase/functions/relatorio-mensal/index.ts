// Edge Function "relatorio-mensal": monta o relatório do mês de um cliente com os números
// de Meta Ads, Google Ads e Google Analytics, salva na Central de Relatórios e envia por e-mail.
//
// Ações:
//  preview  { client_id, month: "AAAA-MM" }                      -> devolve os números (não salva)
//  salvar   { client_id, month, comment, publish: bool, resend }  -> salva rascunho ou publica + e-mail
//  publicar { report_id, resend }                                 -> publica um rascunho + e-mail
//  rascunhos_do_mes (agendador, dia 1)                            -> rascunho do mês anterior p/ cada cliente
//                                                                    + e-mail ao Proprietário para revisar e publicar
//  lembrete_rascunhos (agendador, dia 4)                          -> se ainda houver rascunho sem publicar, lembra
//                                                                    o Proprietário por e-mail
//  editar   { report_id, comment, options, save_default, publish, refresh }
//                                                                 -> salva as escolhas do relatório (métricas, nomes,
//                                                                    seções, conclusão); opcionalmente guarda como padrão
//                                                                    do cliente, atualiza os números e/ou publica
//
// data.options = { metrics: [chaves], labels: {chave: nome}, sections: {chart, channels, creatives} }
// data.creatives = melhores anúncios da Meta no mês (imagem copiada para o Storage "criativos")
// data.auto_conclusion = texto simples para o cliente (o comentário salvo é a "Conclusão do mês")
//
// Quem pode: Editor para cima (portal) ou o agendador (x-cron-secret).
// E-mail ao cliente só sai se ele aceita e-mails informativos (profiles.email_updates).

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);

const LEVEL: Record<string, number> = { proprietario: 6, administrador: 5, moderador: 4, editor: 3, equipe: 2, usuario: 1 };
const DEFAULT_SITE = "https://portal.trueelo.com.br/";
const DEFAULT_OPTIONS = {
  metrics: ["spend", "conversions", "cpa", "clicks", "impressions", "ctr", "conversion_value", "sessions", "users"],
  labels: {} as Record<string, string>,
  sections: { chart: true, channels: true, creatives: true },
};
const LEAD_TYPES = ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead", "onsite_web_lead"];
const PURCHASE_TYPES = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase", "onsite_web_purchase"];
const num = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
function pickAction(list: any[] | undefined, types: string[]) {
  if (!Array.isArray(list)) return 0;
  for (const t of types) { const hit = list.find((a) => a.action_type === t); if (hit) return num(hit.value); }
  return 0;
}
function normalizeOptions(o: any) {
  const base = structuredClone(DEFAULT_OPTIONS);
  if (!o || typeof o !== "object") return base;
  const okKeys = new Set(["spend", "conversions", "cpa", "clicks", "impressions", "ctr", "reach", "cpc", "leads", "purchases", "conversion_value", "sessions", "users", "pageviews"]);
  if (Array.isArray(o.metrics)) base.metrics = o.metrics.filter((k: unknown) => typeof k === "string" && okKeys.has(k)).slice(0, 20);
  if (o.labels && typeof o.labels === "object") {
    for (const [k, v] of Object.entries(o.labels)) if (okKeys.has(k) && typeof v === "string" && v.trim()) base.labels[k] = v.trim().slice(0, 40);
  }
  if (o.sections && typeof o.sections === "object") {
    for (const k of ["chart", "channels", "creatives"] as const) if (typeof o.sections[k] === "boolean") base.sections[k] = o.sections[k];
  }
  return base;
}
const MESES = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const int = (n: number) => Math.round(n).toLocaleString("pt-BR");

type Totals = Record<string, number>;
const FIELDS = ["spend", "impressions", "reach", "clicks", "leads", "purchases", "conversions", "conversion_value", "sessions", "users", "pageviews"];

function monthBounds(month: string) {
  const [y, m] = month.split("-").map(Number);
  const start = `${y}-${String(m).padStart(2, "0")}-01`;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
  const pm = m === 1 ? 12 : m - 1, py = m === 1 ? y - 1 : y;
  return { start, end, label: `${MESES[m - 1]} de ${y}`, prev: `${py}-${String(pm).padStart(2, "0")}` };
}

function sum(rows: any[]): Totals {
  const t: Totals = Object.fromEntries(FIELDS.map((f) => [f, 0]));
  for (const r of rows) for (const f of FIELDS) t[f] += Number(r[f] ?? 0);
  return t;
}
function derived(t: Totals) {
  return {
    ...t,
    ctr: t.impressions ? (t.clicks / t.impressions) * 100 : 0,
    cpc: t.clicks ? t.spend / t.clicks : 0,
    cpa: t.conversions ? t.spend / t.conversions : 0,
    roas: t.spend ? t.conversion_value / t.spend : 0,
  };
}

async function buildData(admin: any, clientId: string, month: string, options?: unknown) {
  const b = monthBounds(month);
  const pb = monthBounds(b.prev);
  const { data: rows, error } = await admin.from("campaign_metrics_daily").select("*")
    .eq("client_id", clientId).gte("day", pb.start).lte("day", b.end).order("day");
  if (error) throw new Error("Não foi possível ler os números do cliente");
  const cur = (rows ?? []).filter((r: any) => r.day >= b.start);
  const prev = (rows ?? []).filter((r: any) => r.day <= pb.end);

  const sources: Record<string, unknown> = {};
  for (const src of ["meta", "google_ads", "ga4"]) {
    const c = cur.filter((r: any) => r.source === src);
    const p = prev.filter((r: any) => r.source === src);
    if (!c.length && !p.length) continue;
    sources[src] = { ...derived(sum(c)), prev: derived(sum(p)) };
  }
  const ads = (list: any[]) => list.filter((r: any) => r.source !== "ga4");
  const totals = { ...derived(sum(ads(cur))), prev: derived(sum(ads(prev))) };

  const byDay: Record<string, any> = {};
  for (const r of cur) {
    const d = byDay[r.day] ??= { day: r.day, spend: 0, clicks: 0, conversions: 0, sessions: 0 };
    if (r.source !== "ga4") { d.spend += Number(r.spend); d.clicks += Number(r.clicks); d.conversions += Number(r.conversions); }
    else d.sessions += Number(r.sessions);
  }
  let opts = options;
  if (!opts) {
    const { data: cm } = await admin.from("client_marketing").select("report_options").eq("client_id", clientId).maybeSingle();
    opts = cm?.report_options;
  }
  let creatives: any[] = [];
  let creatives_error: string | null = null;
  try { creatives = await fetchTopCreatives(admin, clientId, b.start, b.end, month); }
  catch (e) { creatives_error = (e as Error).message; console.error("criativos", e); }
  const data: any = {
    month, label: b.label, start: b.start, end: b.end,
    prev_label: pb.label,
    has_data: cur.length > 0,
    sources, totals,
    daily: Object.values(byDay).sort((a: any, z: any) => a.day.localeCompare(z.day)),
    creatives, creatives_error,
    options: normalizeOptions(opts),
    generated_at: new Date().toISOString(),
  };
  data.auto_conclusion = autoConclusion(data);
  return data;
}

// ---------- Melhores criativos (Meta) ----------
async function fetchTopCreatives(admin: any, clientId: string, since: string, until: string, month: string) {
  const { data: cm } = await admin.from("client_marketing").select("meta_ad_account_id").eq("client_id", clientId).maybeSingle();
  const accountId = (cm?.meta_ad_account_id ?? "").trim();
  if (!accountId) return [];
  const { data: tok } = await admin.from("integration_secrets").select("value").eq("key", "meta_api_token").maybeSingle();
  if (!tok?.value) return [];
  const { data: ver } = await admin.from("settings").select("value").eq("key", "int_meta_api_version").maybeSingle();
  const version = ver?.value || "v23.0";
  const act = accountId.startsWith("act_") ? accountId : `act_${accountId.replace(/\D/g, "")}`;
  const params = new URLSearchParams({
    level: "ad", fields: "ad_id,ad_name,spend,impressions,clicks,actions",
    time_range: JSON.stringify({ since, until }), limit: "300", access_token: tok.value,
  });
  const res = await fetch(`https://graph.facebook.com/${version}/${act}/insights?${params}`);
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  const ads = (body.data ?? []).map((d: any) => {
    const results = pickAction(d.actions, LEAD_TYPES) + pickAction(d.actions, PURCHASE_TYPES);
    const spend = num(d.spend), clicks = num(d.clicks), impressions = num(d.impressions);
    return { ad_id: d.ad_id, name: d.ad_name ?? "Anúncio", spend, clicks, impressions, results,
      ctr: impressions ? (clicks / impressions) * 100 : 0, cpr: results ? spend / results : 0 };
  }).filter((a: any) => a.spend > 0 || a.clicks > 0);
  ads.sort((a: any, z: any) => (z.results - a.results) || (z.clicks - a.clicks) || (z.spend - a.spend));
  const top = ads.slice(0, 3);
  for (const ad of top) {
    try {
      const r1 = await fetch(`https://graph.facebook.com/${version}/${ad.ad_id}?fields=creative{id,title,body,image_url,thumbnail_url,object_story_spec}&access_token=${encodeURIComponent(tok.value)}`);
      const a1 = await r1.json();
      const cr = a1?.creative ?? {};
      const spec = cr.object_story_spec ?? {};
      ad.title = cr.title ?? spec.link_data?.name ?? spec.video_data?.title ?? "";
      ad.body = cr.body ?? spec.link_data?.message ?? spec.video_data?.message ?? "";
      let img = cr.image_url ?? spec.link_data?.picture ?? spec.video_data?.image_url ?? "";
      if (!img && cr.id) {
        const r2 = await fetch(`https://graph.facebook.com/${version}/${cr.id}?fields=thumbnail_url&thumbnail_width=600&thumbnail_height=600&access_token=${encodeURIComponent(tok.value)}`);
        img = (await r2.json())?.thumbnail_url ?? "";
      }
      if (img) {
        const imgRes = await fetch(img);
        if (imgRes.ok) {
          const type = imgRes.headers.get("content-type") ?? "image/jpeg";
          const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
          const path = `${clientId}/${month}/${ad.ad_id}.${ext}`;
          const up = await admin.storage.from("criativos").upload(path, new Uint8Array(await imgRes.arrayBuffer()), { contentType: type, upsert: true });
          if (!up.error) ad.image = admin.storage.from("criativos").getPublicUrl(path).data.publicUrl;
        }
      }
    } catch (e) { console.error("criativo", ad.ad_id, e); }
    ad.body = String(ad.body ?? "").slice(0, 400);
  }
  return top;
}

// ---------- Conclusão automática (para o cliente, em linguagem simples) ----------
function autoConclusion(d: any) {
  const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
  if (!d.has_data) return `Em ${lower(d.label)}, ainda não houve números de campanhas registrados no portal.`;
  const t = d.totals ?? {}, p = t.prev ?? {};
  const meta = !!d.sources?.meta, gads = !!d.sources?.google_ads, ga = d.sources?.ga4;
  const where = meta && gads ? "no Facebook, no Instagram e no Google" : meta ? "no Facebook e no Instagram" : gads ? "no Google" : "";
  const cmp = (cur: number, prev: number, more = "a mais", less = "a menos") => {
    if (!prev || !cur) return "";
    const v = ((cur - prev) / prev) * 100;
    if (Math.abs(v) < 3) return `, praticamente o mesmo que em ${lower(d.prev_label)}`;
    return `, ${Math.abs(v).toFixed(0)}% ${v > 0 ? more : less} que em ${lower(d.prev_label)}`;
  };
  const parts: string[] = [];
  if (t.spend) parts.push(`Em ${lower(d.label)}, investimos ${brl(t.spend)} nos seus anúncios${where ? " " + where : ""}.`);
  if (t.impressions) parts.push(`Eles apareceram ${int(t.impressions)} vezes${t.reach ? ` para cerca de ${int(t.reach)} pessoas diferentes` : ""} e receberam ${int(t.clicks)} cliques de pessoas interessadas${cmp(t.clicks, p.clicks)}.`);
  const kind = t.leads && !t.purchases ? "pedidos de contato" : t.purchases && !t.leads ? "compras" : "contatos e compras";
  if (t.conversions) parts.push(`No total, foram ${int(t.conversions)} resultado${t.conversions >= 2 ? "s" : ""} (${kind}), com custo médio de ${brl(t.cpa)} cada${p.cpa && t.cpa ? cmp(t.cpa, p.cpa, "mais caro", "mais barato") : ""}.`);
  if (t.conversion_value) parts.push(`As vendas registradas somaram ${brl(t.conversion_value)}: para cada R$ 1 investido, voltaram R$ ${t.roas.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`);
  if (ga?.sessions) parts.push(`No seu site, foram ${int(ga.sessions)} visitas de ${int(ga.users)} pessoas${cmp(ga.sessions, ga.prev?.sessions)}.`);
  const best = (d.creatives ?? [])[0];
  if (best && (best.results || best.clicks)) parts.push(`O anúncio com melhor desempenho gerou sozinho ${best.results ? `${int(best.results)} resultado${best.results >= 2 ? "s" : ""}` : `${int(best.clicks)} cliques`}.`);
  parts.push("Seguimos acompanhando suas campanhas de perto. Qualquer dúvida, é só chamar a True Elo.");
  return parts.join(" ");
}

async function sendEmail(to: { email: string; name?: string }, subject: string, html: string) {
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

function pct(cur: number, prev: number) {
  if (!prev) return "";
  const v = ((cur - prev) / prev) * 100;
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(0)}% vs. mês anterior`;
}

function reportEmail(name: string, data: any, comment: string, site: string) {
  const t = data.totals ?? {};
  const ga = data.sources?.ga4;
  const card = (label: string, value: string, change: string) => `
    <td style="padding:6px;width:50%;vertical-align:top">
      <div style="background:#0a0f3d;border:1px solid #1d2366;border-radius:10px;padding:14px">
        <div style="font-size:12px;color:#9aa3bd">${label}</div>
        <div style="font-size:20px;font-weight:bold;color:#fff;margin-top:4px">${value}</div>
        ${change ? `<div style="font-size:12px;color:#e0aa62;margin-top:2px">${change}</div>` : ""}
      </div>
    </td>`;
  const o = normalizeOptions(data.options);
  const lab = (k: string, def: string) => esc(o.labels[k] || def);
  const p = t.prev ?? {};
  const CAT: Record<string, () => string | null> = {
    spend: () => card(lab("spend", "Investimento"), brl(t.spend ?? 0), pct(t.spend, p.spend)),
    conversions: () => card(lab("conversions", "Resultados"), int(t.conversions ?? 0), pct(t.conversions, p.conversions)),
    cpa: () => card(lab("cpa", "Custo por resultado"), t.conversions ? brl(t.cpa) : "—", ""),
    clicks: () => card(lab("clicks", "Cliques"), int(t.clicks ?? 0), pct(t.clicks, p.clicks)),
    impressions: () => card(lab("impressions", "Impressões"), int(t.impressions ?? 0), pct(t.impressions, p.impressions)),
    ctr: () => card(lab("ctr", "Taxa de cliques (CTR)"), (t.ctr ?? 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 }) + "%", ""),
    reach: () => (t.reach ? card(lab("reach", "Alcance"), int(t.reach), pct(t.reach, p.reach)) : null),
    cpc: () => card(lab("cpc", "Custo por clique"), brl(t.cpc ?? 0), ""),
    leads: () => card(lab("leads", "Contatos"), int(t.leads ?? 0), pct(t.leads, p.leads)),
    purchases: () => card(lab("purchases", "Compras"), int(t.purchases ?? 0), pct(t.purchases, p.purchases)),
    conversion_value: () => (t.conversion_value ? card(lab("conversion_value", "Valor em vendas"), brl(t.conversion_value), pct(t.conversion_value, p.conversion_value)) : null),
    sessions: () => (ga ? card(lab("sessions", "Visitas ao site"), int(ga.sessions ?? 0), pct(ga.sessions, ga.prev?.sessions)) : null),
    users: () => (ga ? card(lab("users", "Pessoas no site"), int(ga.users ?? 0), pct(ga.users, ga.prev?.users)) : null),
    pageviews: () => (ga ? card(lab("pageviews", "Páginas vistas"), int(ga.pageviews ?? 0), pct(ga.pageviews, ga.prev?.pageviews)) : null),
  };
  const cards = o.metrics.map((k) => CAT[k]?.()).filter(Boolean).slice(0, 6) as string[];
  const rows: string[][] = [];
  for (let i = 0; i < cards.length; i += 2) rows.push(cards.slice(i, i + 2));
  return `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#00001b;padding:32px 16px">
    <div style="max-width:560px;margin:0 auto;background:#060b3a;border-radius:14px;padding:28px;color:#f1f4fa">
      <p style="margin:0 0 18px;font-size:22px;font-weight:bold"><span style="color:#389cb6">True</span><span style="color:#c0904d">Elo</span></p>
      <h2 style="margin:0 0 12px;font-size:20px;color:#fff">Olá, ${esc(name)}! Seu relatório de ${esc(data.label)} está pronto</h2>
      <p style="margin:0 0 16px;line-height:1.6;color:#cdd3e3">Aqui está um resumo dos resultados do mês. O relatório completo, com gráficos e detalhes por canal, está no seu portal.</p>
      ${data.has_data ? `<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 12px">${rows.map((r) => `<tr>${r.join("")}</tr>`).join("")}</table>` : ""}
      ${comment ? `<div style="border-left:3px solid #c0904d;padding:4px 0 4px 14px;margin:8px 0 18px;line-height:1.6;color:#f1f4fa"><div style="font-size:12px;color:#e0aa62;margin-bottom:4px">Conclusão do mês</div>${esc(comment).replace(/\n/g, "<br>")}</div>` : ""}
      <p style="margin:18px 0 22px;text-align:center"><a href="${esc(site)}#relatorios" style="display:inline-block;background:#389cb6;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:bold">Ver relatório completo</a></p>
      <p style="margin:0;line-height:1.6">Um abraço,<br><strong>Equipe True Elo</strong></p>
      <p style="margin:24px 0 0;font-size:12px;color:#6b7391;line-height:1.6">Onde o digital se conecta com humano<br>
        Você recebe este e-mail porque é cliente da True Elo. <a href="${esc(site)}#emails" style="color:#6b7391">Não quer mais receber e-mails informativos? Clique aqui.</a></p>
    </div>
  </div>`;
}

async function emailOwnerDrafts(month: string, n: number, site: string, reminder: boolean) {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: owner } = await admin.from("profiles").select("name, email").eq("role", "proprietario").maybeSingle();
  if (!owner) return;
  const label = monthBounds(month).label;
  const plural = n > 1;
  const subject = reminder
    ? `Lembrete: ${n} relatório${plural ? "s" : ""} de ${label} ainda sem publicar`
    : `${n} relatório${plural ? "s" : ""} de ${label} pronto${plural ? "s" : ""} para revisar`;
  const title = reminder
    ? `Ainda há ${n} relatório${plural ? "s" : ""} de ${esc(label)} esperando você`
    : `Os relatórios de ${esc(label)} estão prontos para revisar`;
  const text = reminder
    ? `Os clientes só veem o relatório depois que você publica. Abra, confira os números, ajuste a conclusão do mês, se quiser, e clique em Publicar e enviar.`
    : `O portal montou ${n} relatório${plural ? "s" : ""} com os números do mês. Eles ainda <strong>não aparecem para os clientes</strong>: revise, ajuste a conclusão do mês, se quiser, e clique em Publicar e enviar.`;
  await sendEmail({ email: owner.email, name: owner.name }, subject,
    `<div style="font-family:Arial,sans-serif;background:#00001b;padding:32px 16px"><div style="max-width:560px;margin:0 auto;background:#060b3a;border-radius:14px;padding:28px;color:#f1f4fa">
      <p style="margin:0 0 18px;font-size:22px;font-weight:bold"><span style="color:#389cb6">True</span><span style="color:#c0904d">Elo</span></p>
      <h2 style="margin:0 0 12px;font-size:20px;color:#fff">${title}</h2>
      <p style="line-height:1.6;color:#cdd3e3">${text}</p>
      <p style="margin:20px 0;text-align:center"><a href="${esc(site)}#relatorio-mensal" style="background:#389cb6;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:bold">Revisar e publicar</a></p>
    </div></div>`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Método não permitido", 405);

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const body = await req.json().catch(() => ({}));

    // ---------- quem chama ----------
    let actorId: string | null = null;
    const cronHeader = req.headers.get("x-cron-secret");
    if (cronHeader) {
      const { data: s } = await admin.from("integration_secrets").select("value").eq("key", "cron_secret").maybeSingle();
      if (!s?.value || s.value !== cronHeader) return fail("Acesso negado", 403);
    } else {
      const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data } = await admin.auth.getUser(jwt);
      if (!data?.user) return fail("Sessão expirada", 401);
      const { data: me } = await admin.from("profiles").select("id, role").eq("id", data.user.id).single();
      if (!me || (LEVEL[me.role] ?? 0) < 3) return fail("Acesso negado", 403);
      actorId = me.id;
    }

    const origin = req.headers.get("Origin") ?? "";
    const site = Deno.env.get("SITE_URL")
      || (typeof body.siteUrl === "string" && origin && body.siteUrl.startsWith(origin + "/") ? body.siteUrl : DEFAULT_SITE);

    const loadClient = async (id: string) => {
      const { data } = await admin.from("profiles").select("id, name, email, role, email_updates").eq("id", id).maybeSingle();
      if (!data || data.role !== "usuario") throw new Error("Cliente não encontrado");
      return data;
    };

    const publishAndEmail = async (reportId: string, resend = false) => {
      const { data: rep } = await admin.from("reports").select("*").eq("id", reportId).single();
      if (!rep) throw new Error("Relatório não encontrado");
      const client = await loadClient(rep.client_id);
      await admin.from("reports").update({ status: "publicado" }).eq("id", rep.id);
      let emailed = false;
      if (client.email_updates !== false && (!rep.emailed_at || resend)) {
        emailed = await sendEmail(
          { email: client.email, name: client.name },
          `${client.name}, seu relatório de ${rep.data?.label ?? "resultados"} está pronto`,
          reportEmail(client.name, rep.data ?? {}, rep.comment ?? "", site),
        );
        if (emailed) await admin.from("reports").update({ emailed_at: new Date().toISOString() }).eq("id", rep.id);
      }
      return { emailed, email_updates: client.email_updates !== false };
    };

    // comment === null -> usa a conclusão automática
    const saveReport = async (clientId: string, month: string, comment: string | null, status: string, options?: unknown) => {
      const b = monthBounds(month);
      const { data: existing } = await admin.from("reports").select("id, data").eq("client_id", clientId).eq("kind", "gerado").eq("period_month", b.start).maybeSingle();
      const data = await buildData(admin, clientId, month, options ?? existing?.data?.options);
      const row = {
        client_id: clientId, kind: "gerado", status, period_month: b.start,
        title: `Relatório Mensal — ${b.label}`, report_date: b.end,
        data, comment: (comment === null ? data.auto_conclusion : comment) || null, uploaded_by: actorId,
      };
      if (existing) {
        const { error } = await admin.from("reports").update(row).eq("id", existing.id);
        if (error) throw new Error("Não foi possível salvar o relatório");
        return existing.id as string;
      }
      const { data: ins, error } = await admin.from("reports").insert(row).select("id").single();
      if (error || !ins) throw new Error("Não foi possível salvar o relatório");
      return ins.id as string;
    };

    const validMonth = (m: unknown) => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

    switch (body.action) {
      case "preview": {
        if (!validMonth(body.month)) return fail("Mês inválido");
        await loadClient(body.client_id);
        return json({ data: await buildData(admin, body.client_id, body.month) });
      }
      case "salvar": {
        if (!validMonth(body.month)) return fail("Mês inválido");
        await loadClient(body.client_id);
        const raw = typeof body.comment === "string" ? body.comment.trim() : "";
        const comment = raw ? raw.slice(0, 6000) : null; // vazio -> conclusão automática
        const id = await saveReport(body.client_id, body.month, comment, body.publish ? "publicado" : "rascunho");
        const mail = body.publish ? await publishAndEmail(id, !!body.resend) : null;
        return json({ ok: true, id, ...(mail ?? {}) });
      }
      case "publicar": {
        if (typeof body.report_id !== "string") return fail("Relatório inválido");
        return json({ ok: true, ...(await publishAndEmail(body.report_id, !!body.resend)) });
      }
      case "editar": {
        if (typeof body.report_id !== "string") return fail("Relatório inválido");
        const { data: rep } = await admin.from("reports").select("*").eq("id", body.report_id).single();
        if (!rep || rep.kind !== "gerado") return fail("Relatório não encontrado", 404);
        const options = normalizeOptions(body.options ?? rep.data?.options);
        let data = { ...(rep.data ?? {}), options };
        if (body.refresh) {
          data = await buildData(admin, rep.client_id, rep.period_month.slice(0, 7), options);
        }
        const comment = typeof body.comment === "string" ? body.comment.slice(0, 6000) : rep.comment;
        const { error } = await admin.from("reports").update({ data, comment: comment || null }).eq("id", rep.id);
        if (error) return fail("Não foi possível salvar o relatório", 500);
        if (body.save_default) {
          const { error: e2 } = await admin.from("client_marketing").upsert({ client_id: rep.client_id, report_options: options }, { onConflict: "client_id" });
          if (e2) console.error("padrao", e2);
        }
        const mail = body.publish ? await publishAndEmail(rep.id, !!body.resend) : null;
        return json({ ok: true, data, comment, ...(mail ?? {}) });
      }
      case "rascunhos_do_mes": {
        const now = new Date();
        const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
        const month = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
        const { data: accounts } = await admin.from("client_marketing").select("client_id, meta_ad_account_id, google_ads_customer_id, ga4_property_id");
        let created = 0;
        for (const a of accounts ?? []) {
          if (!a.meta_ad_account_id && !a.google_ads_customer_id && !a.ga4_property_id) continue;
          const { data: existing } = await admin.from("reports").select("id, status, comment").eq("client_id", a.client_id).eq("kind", "gerado").eq("period_month", `${month}-01`).maybeSingle();
          if (existing?.status === "publicado") continue;
          try { await saveReport(a.client_id, month, existing?.comment ?? null, "rascunho"); created++; } catch (e) { console.error(e); }
        }
        if (created) await emailOwnerDrafts(month, created, site, false);
        return json({ ok: true, month, created });
      }
      case "lembrete_rascunhos": {
        const now = new Date();
        const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
        const month = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
        const { count } = await admin.from("reports").select("id", { count: "exact", head: true })
          .eq("kind", "gerado").eq("status", "rascunho").eq("period_month", `${month}-01`);
        if (count) await emailOwnerDrafts(month, count, site, true);
        return json({ ok: true, month, pending: count ?? 0 });
      }
      default:
        return fail("Ação desconhecida");
    }
  } catch (e) {
    console.error(e);
    return fail((e as Error).message || "Erro interno", 500);
  }
});
