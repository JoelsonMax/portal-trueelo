// Edge Function "privacidade": direitos do titular (LGPD, art. 18) e guarda de registros.
//
// Ações (POST):
//  acesso         {}                         usuário logado: grava o registro de acesso (Marco Civil, art. 15 — 6 meses)
//  meus_dados     {}                         usuário logado: devolve todos os dados dele (acesso e portabilidade)
//  codigo         {}                         usuário logado: envia o código de confirmação por e-mail
//  solicitar      { scopes, code, note }     usuário logado: registra o pedido de exclusão (prazo de 15 dias)
//  decidir        { request_id, aprovar, motivo }   Administrador/Proprietário: aprova (executa na hora) ou recusa
//  encerrar_conta { user_id, motivo }        Administrador/Proprietário: encerra a conta de um cliente pelas regras da LGPD
//  rotina         {}                         agendador (x-cron-secret): pedidos sem resposta em 15 dias, prazos vencidos,
//                                            registros temporários e arquivos da fila
//
// O que é apagado e o que fica guardado está nas funções do banco lgpd_execute e lgpd_purge:
//  - apagado: telefone, métricas, contas de anúncio, saldo, documentos comuns, PIN, digitais, rascunhos;
//  - guardado por obrigação legal / defesa (LGPD art. 7º VI e 16): comprovantes de autorização, contratos e
//    relatórios publicados (10 anos, Código Civil art. 205), notas fiscais (5 anos, CTN art. 173);
//  - depois do prazo, a rotina diária apaga tudo sozinha.

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (message: string, status = 400) => json({ error: message }, status);

const LEVEL: Record<string, number> = { proprietario: 6, administrador: 5, moderador: 4, editor: 3, equipe: 2, usuario: 1 };
const DEFAULT_SITE = "https://portal.trueelo.com.br/";
const SCOPES: Record<string, string> = {
  contato: "Dados de contato (telefone)",
  marketing: "Métricas de desempenho, contas de anúncio e saldo",
  documentos: "Documentos comuns (sem autorização, que não sejam contrato ou nota fiscal)",
  seguranca: "PIN e digitais cadastradas",
  conta: "Encerrar a conta e apagar todos os dados",
};

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const enc = new TextEncoder();
const fmtBR = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Fortaleza" });
const fmtDay = (iso: string) => new Date(iso + (iso.length === 10 ? "T12:00:00" : "")).toLocaleDateString("pt-BR", { timeZone: "America/Fortaleza" });
const maskEmail = (e: string) => { const [u, d] = String(e).split("@"); return `${u.slice(0, 2)}${"•".repeat(Math.max(1, u.length - 2))}@${d}`; };
async function sha256Hex(bytes: Uint8Array) {
  const h = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendEmail(to: { email: string; name?: string }, subject: string, html: string) {
  const apiKey = Deno.env.get("BREVO_API_KEY");
  if (!apiKey || !to.email) return false;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": apiKey, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: Deno.env.get("BREVO_SENDER_EMAIL") || "contato@trueelo.com.br", name: Deno.env.get("BREVO_SENDER_NAME") ?? "True Elo" },
      to: [to], subject, htmlContent: html,
    }),
  });
  if (!res.ok) console.error("brevo", res.status, await res.text());
  return res.ok;
}
const layout = (title: string, body: string) => `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#00001b;padding:32px 16px">
    <div style="max-width:560px;margin:0 auto;background:#060b3a;border-radius:14px;padding:28px;color:#f1f4fa">
      <p style="margin:0 0 18px;font-size:22px;font-weight:bold"><span style="color:#389cb6">True</span><span style="color:#c0904d">Elo</span></p>
      <h2 style="margin:0 0 14px;font-size:20px;color:#ffffff">${title}</h2>
      ${body}
      <p style="margin:26px 0 0;font-size:12px;color:#9aa3bd;line-height:1.6">Portal do Cliente True Elo · Onde o digital se conecta com humano</p>
    </div>
  </div>`;
const p = (t: string) => `<p style="line-height:1.6;color:#cdd3e3">${t}</p>`;
const small = (t: string) => `<p style="font-size:13px;color:#9aa3bd;line-height:1.6">${t}</p>`;
const button = (href: string, label: string) =>
  `<p style="margin:20px 0;text-align:center"><a href="${esc(href)}" style="display:inline-block;background:#389cb6;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:bold">${esc(label)}</a></p>`;
const scopeList = (scopes: string[]) => `<ul style="color:#cdd3e3;line-height:1.7;padding-left:20px">${scopes.map((s) => `<li>${esc(SCOPES[s] || s)}</li>`).join("")}</ul>`;
const resultList = (result: Record<string, unknown>) =>
  `<ul style="color:#cdd3e3;line-height:1.7;padding-left:20px">${Object.entries(result || {}).filter(([k]) => k !== "guardado_ate").map(([, v]) => `<li>${esc(v)}</li>`).join("")}</ul>`;

// deno-lint-ignore no-explicit-any
async function processQueue(admin: any) {
  const { data: items } = await admin.from("storage_purge_queue").select("*").is("done_at", null).order("id").limit(300);
  let done = 0;
  for (const it of items ?? []) {
    try {
      if (String(it.path).endsWith("/")) {
        await removeFolder(admin, it.bucket, String(it.path).replace(/\/+$/, ""));
      } else {
        const { error } = await admin.storage.from(it.bucket).remove([it.path]);
        if (error) throw error;
      }
      await admin.from("storage_purge_queue").update({ done_at: new Date().toISOString(), error: null }).eq("id", it.id);
      done++;
    } catch (e) {
      await admin.from("storage_purge_queue").update({ error: String((e as Error).message || e).slice(0, 300) }).eq("id", it.id);
    }
  }
  return done;
}
// deno-lint-ignore no-explicit-any
async function removeFolder(admin: any, bucket: string, prefix: string) {
  const { data, error } = await admin.storage.from(bucket).list(prefix, { limit: 1000 });
  if (error) throw error;
  const files: string[] = [];
  for (const item of data ?? []) {
    const full = `${prefix}/${item.name}`;
    if (item.id === null) await removeFolder(admin, bucket, full);
    else files.push(full);
  }
  if (files.length) {
    const { error: rErr } = await admin.storage.from(bucket).remove(files);
    if (rErr) throw rErr;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Método não permitido", 405);

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const body = await req.json().catch(() => ({}));
    const origin = req.headers.get("Origin") ?? "";
    const site = Deno.env.get("SITE_URL")
      || (typeof body.siteUrl === "string" && origin && body.siteUrl.startsWith(origin + "/") ? body.siteUrl : DEFAULT_SITE);
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || null;
    const ua = (req.headers.get("user-agent") ?? "").slice(0, 300) || null;

    const managers = async () =>
      (await admin.from("profiles").select("name, email, role").in("role", ["proprietario", "administrador"])).data ?? [];

    // Avisa o cliente do resultado de um pedido executado
    const notifyExecuted = async (r: { user_email: string; user_name: string; result: Record<string, unknown>; decision_reason?: string }, auto = false) => {
      await sendEmail({ email: r.user_email, name: r.user_name }, "Seu pedido de exclusão de dados foi atendido",
        layout("Seu pedido de exclusão de dados foi atendido",
          p(`Olá, ${esc(r.user_name)}! ${auto ? "Seu pedido foi atendido automaticamente pelo portal." : "A True Elo atendeu o seu pedido."} Veja o que foi feito:`) +
          resultList(r.result) +
          small("Alguns registros precisam ficar guardados por lei (comprovantes de autorização, contratos, relatórios publicados e notas fiscais), apenas para cumprir obrigações legais e para defesa em eventual processo. Eles ficam sem acesso e são apagados automaticamente ao fim do prazo. Dúvidas: responda este e-mail.")));
    };

    // ---------------- agendador ----------------
    if (body.action === "rotina") {
      const { data: secret } = await admin.from("integration_secrets").select("value").eq("key", "cron_secret").maybeSingle();
      if (!secret?.value || req.headers.get("x-cron-secret") !== secret.value) return fail("Acesso negado", 403);
      const { data: summary, error } = await admin.rpc("lgpd_purge");
      if (error) { console.error(error); return fail("Falha na rotina", 500); }
      for (const id of (summary?.pedidos_automaticos ?? [])) {
        const { data: r } = await admin.from("privacy_requests").select("*").eq("id", id).maybeSingle();
        if (r) await notifyExecuted(r, true);
      }
      const files = await processQueue(admin);
      return json({ ok: true, summary, arquivos_apagados: files });
    }

    // ---------------- usuário logado ----------------
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: authData } = await admin.auth.getUser(jwt);
    if (!authData?.user) return fail("Sessão expirada. Entre de novo no portal.", 401);
    const { data: me } = await admin.from("profiles").select("*").eq("id", authData.user.id).single();
    if (!me) return fail("Acesso negado", 403);
    const level = LEVEL[me.role] ?? 0;
    const authEmail = String(authData.user.email ?? me.email ?? "").toLowerCase();

    switch (body.action) {
      case "acesso": {
        const { data: last } = await admin.from("access_log").select("at").eq("user_id", me.id).order("at", { ascending: false }).limit(1).maybeSingle();
        if (!last || Date.now() - new Date(last.at).getTime() > 30 * 60_000) {
          await admin.from("access_log").insert({ user_id: me.id, ip, user_agent: ua });
        }
        return json({ ok: true });
      }

      case "meus_dados": {
        const uid = me.id;
        const q = async (table: string, col = "client_id", cols = "*") => (await admin.from(table).select(cols).eq(col, uid)).data ?? [];
        const events = (await admin.from("plan_events").select("*").eq("client_id", uid).order("created_at")).data ?? [];
        const data = {
          gerado_em: new Date().toISOString(),
          aviso: "Dados pessoais tratados pelo Portal do Cliente True Elo (LGPD, art. 18, II e V).",
          conta: { nome: me.name, email: me.email, telefone: me.phone, papel: me.role, criada_em: me.created_at, ultimo_acesso: me.last_login,
                   recebe_emails_informativos: me.email_updates, aviso_de_saldo: me.balance_alert, lembrete_de_saldo: me.balance_reminder },
          servico: await q("services"),
          marketing: { contas: await q("client_marketing"), saldo: await q("ad_balance"), metricas_diarias: await q("campaign_metrics_daily") },
          documentos: (await q("documents", "client_id", "id, name, category, created_at, requires_approval, approval_status, responded_at, version, file_sha256, retain_until"))
            .map((d: Record<string, unknown>) => ({ ...d })),
          historico_de_autorizacoes: events.map((e: Record<string, unknown>) => {
            const mine = e.actor_id === uid;
            return { data: e.created_at, acao: e.action, documento: e.document_name, quem: mine ? e.actor_name : "Equipe True Elo",
                     comentario: e.note, confirmado_com: e.verification, ip: mine ? e.ip : null, navegador: mine ? e.user_agent : null };
          }),
          relatorios: await q("reports", "client_id", "id, title, report_date, period_month, status, created_at"),
          pedidos_de_extensao: await q("extension_requests"),
          seguranca: { eventos: await q("security_events", "user_id", "kind, detail, ip, created_at"),
                       aparelhos_cadastrados: await q("passkeys", "user_id", "device_name, created_at, last_used_at") },
          registros_de_acesso: await q("access_log", "user_id", "at, ip, user_agent"),
          pedidos_de_privacidade: await q("privacy_requests", "user_id", "requested_at, scopes, status, decided_at, decision_reason, executed_at, result"),
        };
        return json({ ok: true, data });
      }

      case "codigo": {
        if (me.role === "proprietario") return fail("A conta do Proprietário não pode ser excluída por aqui. Transfira a propriedade antes.");
        const { data: lastCode } = await admin.from("approval_codes").select("created_at").eq("client_id", me.id).eq("purpose", "privacidade")
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (lastCode && Date.now() - new Date(lastCode.created_at).getTime() < 45_000) return fail("Acabamos de enviar um código. Aguarde 1 minuto para pedir outro.", 429);
        const code = String(new DataView(crypto.getRandomValues(new Uint8Array(4)).buffer).getUint32(0) % 1_000_000).padStart(6, "0");
        const id = crypto.randomUUID();
        await admin.from("approval_codes").insert({ id, client_id: me.id, email: authEmail, purpose: "privacidade",
          code_hash: await sha256Hex(enc.encode(`${id}:${me.id}:${code}`)), expires_at: new Date(Date.now() + 10 * 60_000).toISOString() });
        const sent = await sendEmail({ email: authEmail, name: me.name }, "Seu código para o pedido de exclusão de dados",
          layout("Código para confirmar seu pedido",
            p("Use este código no Portal True Elo para confirmar o seu pedido de exclusão de dados:") +
            `<p style="font-size:32px;letter-spacing:8px;font-weight:bold;text-align:center;margin:18px 0;color:#ffffff">${code}</p>` +
            small("Vale por 10 minutos. Se não foi você que pediu, ignore este e-mail e avise a True Elo.")));
        if (!sent) return fail("Não consegui enviar o e-mail com o código. Tente de novo em instantes.", 502);
        return json({ ok: true, email_masked: maskEmail(authEmail) });
      }

      case "solicitar": {
        if (me.role === "proprietario") return fail("A conta do Proprietário não pode ser excluída por aqui.");
        const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes.map(String).filter((s: string) => SCOPES[s]))] : [];
        if (!scopes.length) return fail("Escolha pelo menos um item.");
        const { data: row } = await admin.from("approval_codes").select("*").eq("client_id", me.id).eq("purpose", "privacidade")
          .is("used_at", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
        const code = String(body.code ?? "").trim();
        if (!row) return fail("Peça um código novo.");
        if (new Date(row.expires_at).getTime() < Date.now()) return fail("O código expirou (vale 10 minutos). Peça um novo.");
        if (row.attempts >= 5) return fail("Muitas tentativas com este código. Peça um novo.");
        if (!/^\d{6}$/.test(code) || (await sha256Hex(enc.encode(`${row.id}:${me.id}:${code}`))) !== row.code_hash) {
          await admin.from("approval_codes").update({ attempts: row.attempts + 1 }).eq("id", row.id);
          return fail(`Código incorreto. Restam ${4 - row.attempts} tentativa(s).`);
        }
        const { count } = await admin.from("privacy_requests").select("id", { count: "exact", head: true }).eq("user_id", me.id).eq("status", "pendente");
        if (count) return fail("Você já tem um pedido em análise. Aguarde a resposta.");
        await admin.from("approval_codes").update({ used_at: new Date().toISOString() }).eq("id", row.id);
        const note = String(body.note ?? "").trim().slice(0, 1000) || null;
        const { data: reqRow, error } = await admin.from("privacy_requests").insert({
          user_id: me.id, user_name: me.name, user_email: authEmail, scopes, note, requested_by: me.id, ip, user_agent: ua,
        }).select("*").single();
        if (error) { console.error(error); return fail("Não foi possível registrar o pedido.", 500); }
        const due = fmtBR(reqRow.due_at).split(",")[0];
        await sendEmail({ email: authEmail, name: me.name }, "Recebemos seu pedido de exclusão de dados",
          layout("Recebemos seu pedido",
            p(`Olá, ${esc(me.name)}! Registramos o seu pedido em ${fmtBR(reqRow.requested_at)} para:`) + scopeList(scopes) +
            p(`A resposta sai até <strong>${due}</strong>. Se a True Elo não responder até lá, o portal executa o pedido automaticamente.`) +
            small("Por lei, alguns registros ficam guardados mesmo após a exclusão (comprovantes de autorização, contratos, relatórios publicados e notas fiscais), apenas para obrigações legais e defesa em processo, e são apagados no fim do prazo.")));
        for (const m of await managers()) {
          await sendEmail({ email: m.email, name: m.name }, `Pedido de exclusão de dados: ${me.name}`,
            layout(`${esc(me.name)} pediu a exclusão de dados`,
              p("Itens pedidos:") + scopeList(scopes) + (note ? p(`Observação: “${esc(note)}”`) : "") +
              p(`Responda no portal em <strong>Solicitações</strong> até <strong>${due}</strong>. Sem resposta, o portal executa o pedido automaticamente (prazo da LGPD).`) +
              button(`${site}#solicitacoes`, "Ver o pedido")));
        }
        return json({ ok: true, request: { id: reqRow.id, due_at: reqRow.due_at } });
      }

      case "decidir": {
        if (level < 5) return fail("Acesso negado", 403);
        const { data: r } = await admin.from("privacy_requests").select("*").eq("id", body.request_id).maybeSingle();
        if (!r) return fail("Pedido não encontrado", 404);
        if (r.status !== "pendente") return fail("Este pedido já foi respondido.");
        const motivo = String(body.motivo ?? "").trim().slice(0, 1000);
        if (!body.aprovar) {
          if (motivo.length < 10) return fail("Explique o motivo da recusa (a LGPD exige uma justificativa ao titular).");
          await admin.from("privacy_requests").update({ status: "recusado", decided_by: me.id, decided_at: new Date().toISOString(), decision_reason: motivo }).eq("id", r.id);
          await sendEmail({ email: r.user_email, name: r.user_name }, "Resposta ao seu pedido de exclusão de dados",
            layout("Resposta ao seu pedido",
              p(`Olá, ${esc(r.user_name)}! A True Elo não pôde atender o seu pedido de ${fmtBR(r.requested_at)} pelo seguinte motivo:`) +
              p(`“${esc(motivo)}”`) +
              small("Se não concordar, responda este e-mail. Você também pode apresentar reclamação à Autoridade Nacional de Proteção de Dados (ANPD).")));
          return json({ ok: true, status: "recusado" });
        }
        await admin.from("privacy_requests").update({ status: "aprovado", decided_by: me.id, decided_at: new Date().toISOString(), decision_reason: motivo || null }).eq("id", r.id);
        const { data: result, error } = await admin.rpc("lgpd_execute", { req: r.id });
        if (error) { console.error(error); return fail("Não foi possível executar o pedido: " + error.message, 500); }
        await processQueue(admin);
        await notifyExecuted({ ...r, result });
        return json({ ok: true, status: "executado", result });
      }

      case "encerrar_conta": {
        if (level < 5) return fail("Acesso negado", 403);
        const { data: target } = await admin.from("profiles").select("*").eq("id", body.user_id).maybeSingle();
        if (!target) return fail("Usuário não encontrado", 404);
        if (target.role !== "usuario") return fail("Por aqui só se encerram contas de clientes.");
        if (target.closed_at) return fail("Esta conta já está encerrada.");
        const { data: tAuth } = await admin.auth.admin.getUserById(target.id);
        const { data: r, error } = await admin.from("privacy_requests").insert({
          user_id: target.id, user_name: target.name, user_email: String(tAuth?.user?.email ?? target.email).toLowerCase(),
          scopes: ["conta"], status: "aprovado", requested_by: me.id, decided_by: me.id, decided_at: new Date().toISOString(),
          decision_reason: String(body.motivo ?? "").trim().slice(0, 1000) || "Encerramento da conta pela True Elo", ip, user_agent: ua,
        }).select("*").single();
        if (error) { console.error(error); return fail("Não foi possível registrar o encerramento.", 500); }
        const { data: result, error: xErr } = await admin.rpc("lgpd_execute", { req: r.id });
        if (xErr) { console.error(xErr); return fail("Não foi possível encerrar: " + xErr.message, 500); }
        await processQueue(admin);
        return json({ ok: true, result });
      }

      default:
        return fail("Ação desconhecida");
    }
  } catch (e) {
    console.error(e);
    return fail("Erro interno", 500);
  }
});
