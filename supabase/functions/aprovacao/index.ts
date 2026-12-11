// Edge Function "aprovacao": documentos que precisam da autorização do cliente
// (planejamento de marketing, orçamento, proposta, contrato...), marcados com "Precisa da autorização do cliente?".
//
// Segurança da resposta do cliente (ninguém da True Elo consegue responder por ele):
//  1. login do próprio cliente (o "Ver como cliente" continua sendo a equipe e é recusado aqui);
//  2. código de 6 dígitos enviado ao e-mail que o cliente tinha quando o documento foi enviado;
//  3. PIN de 6 dígitos que só o cliente conhece (guardado só como hash PBKDF2);
//  4. se o cliente cadastrou, digital / rosto / desbloqueio do aparelho (WebAuthn, a chave nunca sai do aparelho);
//  5. recibo por e-mail para o cliente logo após cada resposta.
//
// Ações (POST, com o login do usuário no cabeçalho Authorization):
//  registrar  { document_id, notify }             equipe (Editor+): hash do arquivo, "aguardando", aviso ao cliente
//  ver        { document_id }                     cliente: grava a 1ª visualização
//  iniciar    { document_id, choice }             cliente: envia o código por e-mail e devolve o desafio da digital
//  desafio    { document_id }                     cliente: novo desafio da digital
//  responder  { document_id, choice, note, code, pin | new_pin, webauthn? }
//  seguranca  {}                                  cliente: situação do PIN e das digitais
//  pin_codigo {} / pin_definir { code, new_pin }  cliente: criar ou trocar o PIN (com código por e-mail)
//  digital_iniciar {} / digital_cadastrar {...} / digital_remover { passkey_id, pin }
//  lembretes  {}                                  agendador (x-cron-secret), de hora em hora: documento sem resposta
//                                                 há 24 horas → aviso no sininho do cliente + e-mail (uma vez só)
//
// O histórico (plan_events, security_events) só é gravado por esta função e não pode ser alterado nem apagado.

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
const ACTION_LABEL: Record<string, string> = { aprovado: "aprovou", alteracao: "pediu alteração em", recusado: "recusou" };
const TYPE: Record<string, string> = { contrato: "contrato", aditivo: "aditivo de contrato", proposta: "proposta comercial", orcamento: "orçamento", planejamento: "planejamento de marketing", briefing: "briefing", nota_fiscal: "documento", outros: "documento" };

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

async function sendEmail(to: { email: string; name?: string }, subject: string, html: string) {
  const apiKey = Deno.env.get("BREVO_API_KEY");
  if (!apiKey) return false;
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

const layout = (title: string, body: string, site: string, footer = "") => `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#00001b;padding:32px 16px">
    <div style="max-width:560px;margin:0 auto;background:#060b3a;border-radius:14px;padding:28px;color:#f1f4fa">
      <p style="margin:0 0 18px;font-size:22px;font-weight:bold"><span style="color:#389cb6">True</span><span style="color:#c0904d">Elo</span></p>
      <h2 style="margin:0 0 14px;font-size:20px;color:#ffffff">${title}</h2>
      ${body}
      <p style="margin:26px 0 0;font-size:12px;color:#9aa3bd;line-height:1.6">Portal do Cliente True Elo · Onde o digital se conecta com humano${footer}</p>
    </div>
  </div>`;
const button = (href: string, label: string) =>
  `<p style="margin:20px 0;text-align:center"><a href="${esc(href)}" style="display:inline-block;background:#389cb6;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:bold">${esc(label)}</a></p>`;

async function sha256Hex(bytes: ArrayBuffer | Uint8Array) {
  const h = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => {
  const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const maskEmail = (e: string) => {
  const [u, d] = String(e).split("@");
  return `${u.slice(0, 2)}${"•".repeat(Math.max(1, u.length - 2))}@${d}`;
};
const fmtBR = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Fortaleza" });

// PIN: PBKDF2-SHA256 com sal aleatório (o PIN nunca fica guardado)
async function pinHash(pin: string, salt = randomBytes(16), iter = 210000) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return `pbkdf2$${iter}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}
async function pinCheck(pin: string, stored: string) {
  const [, iter, salt] = stored.split("$");
  return (await pinHash(pin, fromB64url(salt), Number(iter))) === stored;
}
const PIN_RE = /^\d{6}$/;
const weakPin = (p: string) => /^(\d)\1+$/.test(p) || "0123456789".includes(p) || "9876543210".includes(p);

// Assinatura ECDSA da digital vem em DER; o WebCrypto quer r||s
function derToRaw(der: Uint8Array) {
  let i = 2; if (der[1] & 0x80) i += der[1] & 0x7f;
  const read = () => { i++; const len = der[i++]; let v = der.slice(i, i + len); i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out; };
  const r = read(); const s = read();
  const raw = new Uint8Array(64); raw.set(r); raw.set(s, 32); return raw;
}
async function importPasskey(spkiB64: string, alg: number) {
  const spki = fromB64url(spkiB64);
  if (alg === -7) return await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (alg === -257) return await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  throw new Error("Tipo de chave não suportado neste aparelho");
}

// Lembrete: documento enviado há mais de 24 horas e ainda sem resposta do cliente.
// Cria o aviso "lembrete_aprovacao" no sininho e manda um e-mail (uma vez por documento).
async function sendReminders(admin: any) {
  const site = Deno.env.get("SITE_URL") || DEFAULT_SITE;
  const limit = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data: due, error } = await admin.from("client_notifications")
    .select("id, user_id, document_id, created_at, email_reminder")
    .eq("kind", "documento_aprovacao").is("resolved_at", null).lte("created_at", limit).limit(200);
  if (error) throw error;
  const out = { verificados: due?.length ?? 0, lembretes: 0, emails: 0 };
  for (const n of due ?? []) {
    const { data: doc } = await admin.from("documents").select("id, name, category, client_id, approval_status, requires_approval")
      .eq("id", n.document_id).maybeSingle();
    if (!doc || !doc.requires_approval || doc.approval_status !== "aguardando") continue;
    const { data: client } = await admin.from("profiles").select("name, email, email_updates, approval_reminder_email, closed_at").eq("id", doc.client_id).maybeSingle();
    if (!client || client.closed_at) continue;
    const hours = Math.floor((Date.now() - new Date(n.created_at).getTime()) / 3600_000);
    const kind = TYPE[doc.category] ?? "documento";
    const { data: created, error: insErr } = await admin.from("client_notifications").insert({
      user_id: doc.client_id, kind: "lembrete_aprovacao", document_id: doc.id,
      title: "Lembrete: documento ainda aguardando sua aprovação",
      body: `${doc.name} · enviado há ${hours >= 48 ? Math.floor(hours / 24) + " dias" : "mais de 24 horas"}`,
      email_reminder: n.email_reminder,
    }).select("id").maybeSingle();
    if (insErr || !created) continue;          // já existe lembrete para este documento
    out.lembretes++;
    if (!n.email_reminder || client.email_updates === false || client.approval_reminder_email === false) continue;
    const { data: authUser } = await admin.auth.admin.getUserById(doc.client_id);
    const email = String(authUser?.user?.email ?? client.email ?? "").toLowerCase();
    if (!email) continue;
    const link = `${site}#documento/${doc.id}`;
    const ok = await sendEmail({ email, name: client.name },
      `${client.name}, seu ${kind} "${doc.name}" ainda aguarda sua aprovação`,
      layout(`Olá, ${esc(client.name)}! Seu ${esc(kind)} ainda aguarda sua resposta`,
        `<p style="line-height:1.6;color:#cdd3e3">Já se passaram mais de 24 horas desde que a True Elo enviou o ${esc(kind)} <strong>${esc(doc.name)}</strong>, e ele ainda está aguardando a sua resposta.</p>
         <p style="line-height:1.6;color:#cdd3e3">Abra no portal, leia com calma e escolha <strong>Aprovar</strong>, <strong>Solicitar alteração</strong> ou <strong>Recusar</strong>. Se tiver alguma dúvida, é só falar com a gente.</p>
         ${button(link, "Ver e responder")}
         <p style="margin:0;line-height:1.6">Um abraço,<br><strong>Equipe True Elo</strong></p>`, site,
        `<br><a href="${esc(site)}#emails" style="color:#9aa3bd">Não quer receber este lembrete por e-mail? Desligue em Minha conta → Preferências de e-mail.</a>`));
    if (ok) { out.emails++; await admin.from("client_notifications").update({ emailed_at: new Date().toISOString() }).eq("id", created.id); }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Método não permitido", 405);

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    // ---------- agendador: lembrete de 24 horas ----------
    if (req.headers.get("x-cron-secret") !== null) {
      const { data: secret } = await admin.from("integration_secrets").select("value").eq("key", "cron_secret").maybeSingle();
      if (!secret?.value || req.headers.get("x-cron-secret") !== secret.value) return fail("Acesso negado", 403);
      const b = await req.json().catch(() => ({}));
      if (b.action !== "lembretes") return fail("Ação inválida");
      return json(await sendReminders(admin));
    }

    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: authData } = await admin.auth.getUser(jwt);
    if (!authData?.user) return fail("Sessão expirada. Entre de novo no portal.", 401);
    const { data: me } = await admin.from("profiles").select("id, name, email, role").eq("id", authData.user.id).single();
    if (!me) return fail("Acesso negado", 403);
    const level = LEVEL[me.role] ?? 0;
    const authEmail = String(authData.user.email ?? me.email ?? "").toLowerCase();

    const body = await req.json().catch(() => ({}));
    const origin = req.headers.get("Origin") ?? "";
    const site = Deno.env.get("SITE_URL")
      || (typeof body.siteUrl === "string" && origin && body.siteUrl.startsWith(origin + "/") ? body.siteUrl : DEFAULT_SITE);
    const siteUrl = new URL(site);
    const rpId = siteUrl.hostname;
    const expectedOrigin = siteUrl.origin;
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || null;
    const ua = (req.headers.get("user-agent") ?? "").slice(0, 300) || null;

    const secEvent = (kind: string, detail: string | null = null) =>
      admin.from("security_events").insert({ user_id: me.id, kind, detail, ip, user_agent: ua });
    const getSec = async () =>
      (await admin.from("client_security").select("*").eq("user_id", me.id).maybeSingle()).data;
    const getPasskeys = async () =>
      (await admin.from("passkeys").select("id, credential_id, public_key, alg, sign_count, device_name, created_at, last_used_at")
        .eq("user_id", me.id).order("created_at")).data ?? [];

    // ---- código por e-mail ----
    const codeHash = (id: string, code: string) => sha256Hex(enc.encode(`${id}:${me.id}:${code}`));
    const newCode = async (purpose: "resposta" | "pin", email: string, documentId: string | null) => {
      const { data: last } = await admin.from("approval_codes").select("created_at")
        .eq("client_id", me.id).eq("purpose", purpose).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (last && Date.now() - new Date(last.created_at).getTime() < 45_000) {
        throw Object.assign(new Error("Acabamos de enviar um código. Confira seu e-mail (e a caixa de spam) ou aguarde 1 minuto para pedir outro."), { status: 429 });
      }
      const n = new DataView(randomBytes(4).buffer).getUint32(0) % 1_000_000;
      const code = String(n).padStart(6, "0");
      const id = crypto.randomUUID();
      const { error } = await admin.from("approval_codes").insert({
        id, document_id: documentId, client_id: me.id, email, purpose,
        code_hash: await codeHash(id, code), expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      if (error) throw new Error("Não foi possível gerar o código");
      return code;
    };
    const checkCode = async (purpose: "resposta" | "pin", code: string, documentId: string | null) => {
      let q = admin.from("approval_codes").select("*").eq("client_id", me.id).eq("purpose", purpose).is("used_at", null)
        .order("created_at", { ascending: false }).limit(1);
      q = documentId ? q.eq("document_id", documentId) : q.is("document_id", null);
      const { data: row } = await q.maybeSingle();
      if (!row) return { error: "Peça um código novo: nenhum código válido foi encontrado." };
      if (new Date(row.expires_at).getTime() < Date.now()) return { error: "O código expirou (vale 10 minutos). Peça um novo." };
      if (row.attempts >= 5) return { error: "Muitas tentativas com este código. Peça um novo." };
      if (!/^\d{6}$/.test(code) || (await codeHash(row.id, code)) !== row.code_hash) {
        await admin.from("approval_codes").update({ attempts: row.attempts + 1 }).eq("id", row.id);
        return { error: `Código incorreto. Restam ${4 - row.attempts} tentativa(s).` };
      }
      return { row };
    };

    // ---- PIN ----
    const checkPin = async (pin: string) => {
      const sec = await getSec();
      if (!sec?.pin_hash) return { error: "Você ainda não criou seu PIN." };
      if (sec.pin_locked_until && new Date(sec.pin_locked_until).getTime() > Date.now()) {
        return { error: `PIN bloqueado por excesso de tentativas até ${fmtBR(sec.pin_locked_until)}. Se esqueceu, crie um novo em "Minha conta".` };
      }
      if (!PIN_RE.test(pin) || !(await pinCheck(pin, sec.pin_hash))) {
        const failed = (sec.pin_failed ?? 0) + 1;
        const lock = failed >= 5 ? new Date(Date.now() + 30 * 60_000).toISOString() : null;
        await admin.from("client_security").update({ pin_failed: lock ? 0 : failed, pin_locked_until: lock }).eq("user_id", me.id);
        if (lock) await secEvent("pin_bloqueado", "5 tentativas erradas");
        return { error: lock ? "PIN incorreto 5 vezes. Ele ficou bloqueado por 30 minutos." : `PIN incorreto. Restam ${5 - failed} tentativa(s).` };
      }
      return { ok: true };
    };
    const savePin = async (pin: string, kind: "pin_criado" | "pin_alterado") => {
      await admin.from("client_security").upsert({ user_id: me.id, pin_hash: await pinHash(pin), pin_set_at: new Date().toISOString(), pin_failed: 0, pin_locked_until: null });
      await secEvent(kind);
    };
    const pinProblem = (p: string) => !PIN_RE.test(p) ? "O PIN precisa ter 6 números." : weakPin(p) ? "Escolha um PIN menos óbvio (sem números repetidos ou em sequência)." : null;

    // ---- digital / rosto / desbloqueio do aparelho (WebAuthn) ----
    const newChallenge = async (kind: "cadastro" | "confirmacao") => {
      const challenge = b64url(randomBytes(32));
      const { data, error } = await admin.from("webauthn_challenges").insert({
        user_id: me.id, kind, challenge, expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      }).select("id").single();
      if (error) throw new Error("Não foi possível preparar a confirmação");
      return { challenge_id: data.id, challenge };
    };
    const useChallenge = async (id: string, kind: string) => {
      const { data: ch } = await admin.from("webauthn_challenges").select("*").eq("id", id).eq("user_id", me.id).eq("kind", kind).maybeSingle();
      if (!ch || ch.used_at || new Date(ch.expires_at).getTime() < Date.now()) return null;
      await admin.from("webauthn_challenges").update({ used_at: new Date().toISOString() }).eq("id", ch.id);
      return ch;
    };
    const checkClientData = (b64: string, type: string, challenge: string) => {
      const cd = JSON.parse(new TextDecoder().decode(fromB64url(b64)));
      return cd.type === type && cd.challenge === challenge && cd.origin === expectedOrigin;
    };
    const checkAuthData = async (authData: Uint8Array) => {
      const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(rpId)));
      const flags = authData[32];
      return sameBytes(authData.slice(0, 32), rpHash) && (flags & 0x01) && (flags & 0x04); // presença + verificação do usuário
    };
    const verifyAssertion = async (w: Record<string, string>) => {
      if (!w?.challenge_id || !w.credential_id) return { error: "Confirme com a digital ou o desbloqueio do aparelho." };
      const ch = await useChallenge(w.challenge_id, "confirmacao");
      if (!ch) return { error: "A confirmação da digital expirou. Tente de novo." };
      const pk = (await getPasskeys()).find((k) => k.credential_id === w.credential_id);
      if (!pk) return { error: "Esta digital/aparelho não está cadastrado na sua conta." };
      if (!checkClientData(w.clientDataJSON, "webauthn.get", ch.challenge)) return { error: "Confirmação da digital inválida." };
      const authData = fromB64url(w.authenticatorData);
      if (!(await checkAuthData(authData))) return { error: "O aparelho não confirmou a sua digital / desbloqueio." };
      const signCount = new DataView(authData.buffer, authData.byteOffset).getUint32(33);
      const signed = new Uint8Array([...authData, ...new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64url(w.clientDataJSON)))]);
      const key = await importPasskey(pk.public_key, pk.alg);
      const sig = fromB64url(w.signature);
      const ok = pk.alg === -7
        ? await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(sig), signed)
        : await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed);
      if (!ok) return { error: "A assinatura da digital não confere." };
      if (signCount && pk.sign_count && signCount <= pk.sign_count) return { error: "Esta chave parece ter sido copiada. Fale com a True Elo." };
      await admin.from("passkeys").update({ sign_count: signCount, last_used_at: new Date().toISOString() }).eq("id", pk.id);
      return { passkey: pk };
    };

    const notifyClientSecurity = (subject: string, text: string) =>
      sendEmail({ email: authEmail, name: me.name }, subject,
        layout(subject, `<p style="line-height:1.6;color:#cdd3e3">${text}</p>
          <p style="font-size:13px;color:#9aa3bd;line-height:1.6">Em ${fmtBR(new Date().toISOString())} (horário de Fortaleza).<br>
          <strong>Se não foi você</strong>, responda este e-mail ou fale com a True Elo imediatamente.</p>`, site));

    // ========== ações de segurança da conta (sem documento) ==========
    switch (body.action) {
      case "seguranca": {
        const sec = await getSec();
        const keys = await getPasskeys();
        return json({
          has_pin: !!sec?.pin_hash, pin_set_at: sec?.pin_set_at ?? null, pin_locked_until: sec?.pin_locked_until ?? null,
          email_masked: maskEmail(authEmail),
          passkeys: keys.map((k) => ({ id: k.id, device_name: k.device_name, created_at: k.created_at, last_used_at: k.last_used_at })),
        });
      }
      case "pin_codigo": {
        const code = await newCode("pin", authEmail, null);
        const sent = await sendEmail({ email: authEmail, name: me.name }, `Seu código para ${(await getSec())?.pin_hash ? "trocar" : "criar"} o PIN do Portal True Elo`,
          layout("Código para o seu PIN", `<p style="line-height:1.6;color:#cdd3e3">Use este código no Portal True Elo para criar ou trocar o seu PIN de aprovação:</p>
            <p style="font-size:32px;letter-spacing:8px;font-weight:bold;text-align:center;margin:18px 0;color:#ffffff">${code}</p>
            <p style="font-size:13px;color:#9aa3bd;line-height:1.6">Vale por 10 minutos. Ninguém da True Elo vai pedir este código. Se não foi você, ignore e nos avise.</p>`, site));
        if (!sent) return fail("Não consegui enviar o e-mail com o código. Tente de novo em instantes.", 502);
        return json({ ok: true, email_masked: maskEmail(authEmail) });
      }
      case "pin_definir": {
        const pin = String(body.new_pin ?? "");
        const problem = pinProblem(pin); if (problem) return fail(problem);
        const c = await checkCode("pin", String(body.code ?? ""), null);
        if (c.error) return fail(c.error);
        await admin.from("approval_codes").update({ used_at: new Date().toISOString() }).eq("id", c.row.id);
        const had = !!(await getSec())?.pin_hash;
        await savePin(pin, had ? "pin_alterado" : "pin_criado");
        await notifyClientSecurity(had ? "Seu PIN de aprovação foi alterado" : "Você criou seu PIN de aprovação",
          `O PIN que você usa para aprovar documentos no Portal True Elo foi ${had ? "alterado" : "criado"}.`);
        return json({ ok: true });
      }
      case "digital_iniciar": {
        if (!(await getSec())?.pin_hash) return fail("Crie seu PIN antes de cadastrar a digital.");
        const ch = await newChallenge("cadastro");
        const keys = await getPasskeys();
        return json({ ...ch, rpId, user: { id: b64url(enc.encode(me.id)), name: authEmail, displayName: me.name },
          exclude: keys.map((k) => k.credential_id) });
      }
      case "digital_cadastrar": {
        const p = await checkPin(String(body.pin ?? "")); if (p.error) return fail(p.error);
        const ch = await useChallenge(String(body.challenge_id ?? ""), "cadastro");
        if (!ch) return fail("O cadastro expirou. Tente de novo.");
        if (!checkClientData(body.clientDataJSON, "webauthn.create", ch.challenge)) return fail("Cadastro inválido.");
        if (!(await checkAuthData(fromB64url(body.authenticatorData)))) return fail("O aparelho não confirmou a sua digital / desbloqueio.");
        const alg = Number(body.alg);
        try { await importPasskey(String(body.publicKey), alg); } catch { return fail("Este aparelho usa um tipo de chave que o portal ainda não aceita."); }
        const device = String(body.device_name ?? "").trim().slice(0, 60) || "Meu aparelho";
        const { error } = await admin.from("passkeys").insert({
          user_id: me.id, credential_id: String(body.credential_id), public_key: String(body.publicKey), alg, device_name: device,
        });
        if (error) return fail(error.code === "23505" ? "Este aparelho já está cadastrado." : "Não foi possível cadastrar.");
        await secEvent("digital_cadastrada", device);
        await notifyClientSecurity("Nova digital / aparelho cadastrado na sua conta",
          `O aparelho <strong>${esc(device)}</strong> foi cadastrado para confirmar suas aprovações no Portal True Elo.`);
        return json({ ok: true });
      }
      case "digital_remover": {
        const p = await checkPin(String(body.pin ?? "")); if (p.error) return fail(p.error);
        const pk = (await getPasskeys()).find((k) => k.id === body.passkey_id);
        if (!pk) return fail("Aparelho não encontrado.");
        await admin.from("passkeys").delete().eq("id", pk.id).eq("user_id", me.id);
        await secEvent("digital_removida", pk.device_name);
        await notifyClientSecurity("Uma digital / aparelho foi removido da sua conta",
          `O aparelho <strong>${esc(pk.device_name)}</strong> não confirma mais suas aprovações no Portal True Elo.`);
        return json({ ok: true });
      }
    }

    // ========== ações com documento ==========
    if (typeof body.document_id !== "string") return fail("Documento inválido");
    const { data: doc } = await admin.from("documents").select("*").eq("id", body.document_id).maybeSingle();
    if (!doc || !doc.requires_approval) return fail("Documento não encontrado", 404);
    const link = `${site}#documento/${doc.id}`;
    const kind = TYPE[doc.category] ?? "documento";

    const fileHash = async () => {
      if (!doc.storage_path) return null;
      const { data: file, error } = await admin.storage.from("documentos").download(doc.storage_path);
      if (error || !file) throw new Error("Não foi possível ler o arquivo do documento");
      return await sha256Hex(await file.arrayBuffer());
    };
    const event = (action: string, extra: Record<string, unknown> = {}) =>
      admin.from("plan_events").insert({
        document_id: doc.id, client_id: doc.client_id, actor_id: me.id, actor_name: me.name, actor_email: me.email,
        action, document_name: doc.name, ip, user_agent: ua, ...extra,
      });
    // E-mail que o cliente tinha quando o documento foi enviado (o código só vai para ele)
    const sentEmail = async () => {
      const { data } = await admin.from("plan_events").select("client_email").eq("document_id", doc.id).eq("action", "enviado").maybeSingle();
      return String(data?.client_email ?? "").toLowerCase();
    };
    const canAnswer = () => {
      if (me.id !== doc.client_id) return "Só o cliente dono deste documento pode responder.";
      if (!["aguardando", "alteracao"].includes(doc.approval_status)) {
        return doc.approval_status === "aprovado" ? "Este documento já foi aprovado." : "Este documento já foi recusado.";
      }
      return null;
    };

    switch (body.action) {
      // ---------- equipe registra o envio ----------
      case "registrar": {
        if (level < 3) return fail("Acesso negado", 403);
        const { count } = await admin.from("plan_events").select("id", { count: "exact", head: true })
          .eq("document_id", doc.id).eq("action", "enviado");
        if (count) return fail("Este documento já foi registrado");
        const hash = await fileHash();
        const { data: client } = await admin.from("profiles").select("name, email, email_updates").eq("id", doc.client_id).maybeSingle();
        const { data: clientAuth } = await admin.auth.admin.getUserById(doc.client_id);
        const clientEmail = String(clientAuth?.user?.email ?? client?.email ?? "").toLowerCase();
        const { error: upErr } = await admin.from("documents")
          .update({ file_sha256: hash, approval_status: "aguardando" }).eq("id", doc.id);
        if (upErr) return fail("Não foi possível registrar o documento", 500);
        await event("enviado", { file_sha256: hash, file_matches: true, client_email: clientEmail || null });

        let emailed = false;
        if (body.notify && clientEmail && client?.email_updates !== false) {
          emailed = await sendEmail({ email: clientEmail, name: client?.name },
            `${client?.name}, seu ${kind} "${doc.name}" está pronto para você aprovar`,
            layout(`Olá, ${esc(client?.name)}! Temos um ${esc(kind)} para você aprovar`,
              `<p style="line-height:1.6;color:#cdd3e3">A True Elo enviou o ${esc(kind)} <strong>${esc(doc.name)}</strong>. Abra no portal, leia com calma e, no final, escolha <strong>Aprovar</strong>, <strong>Solicitar alteração</strong> ou <strong>Recusar</strong>.</p>
               ${button(link, "Ver e responder")}
               <p style="margin:0;line-height:1.6">Um abraço,<br><strong>Equipe True Elo</strong></p>`, site,
              `<br><a href="${esc(site)}#emails" style="color:#9aa3bd">Não quer mais receber e-mails informativos? Clique aqui.</a>`));
        }
        return json({ ok: true, file_sha256: hash, link, emailed });
      }

      // ---------- cliente abre o documento ----------
      case "ver": {
        if (me.id !== doc.client_id) return json({ ok: true, ignored: true });
        const { count } = await admin.from("plan_events").select("id", { count: "exact", head: true })
          .eq("document_id", doc.id).eq("action", "visualizado");
        if (!count) await event("visualizado");
        return json({ ok: true });
      }

      // ---------- cliente pede o código para responder ----------
      case "iniciar": {
        const why = canAnswer(); if (why) return fail(why, 409);
        const choice = String(body.choice ?? "");
        if (!ACTION_LABEL[choice]) return fail("Resposta inválida");
        const target = (await sentEmail()) || authEmail;
        if (target !== authEmail) {
          return fail("O e-mail da sua conta mudou depois que este documento foi enviado. Por segurança, peça para a True Elo enviar o documento de novo.", 409);
        }
        const sec = await getSec();
        const keys = await getPasskeys();
        const code = await newCode("resposta", target, doc.id);
        const verb = { aprovado: "aprovar", alteracao: "pedir alteração no", recusado: "recusar" }[choice];
        const sent = await sendEmail({ email: target, name: me.name }, `Seu código para ${verb} "${doc.name}"`,
          layout(`Código para ${esc(verb)} o ${esc(kind)}`,
            `<p style="line-height:1.6;color:#cdd3e3">Você pediu para <strong>${esc(verb)}</strong> o ${esc(kind)} <strong>${esc(doc.name)}</strong> no Portal True Elo. Digite este código no portal para confirmar:</p>
             <p style="font-size:32px;letter-spacing:8px;font-weight:bold;text-align:center;margin:18px 0;color:#ffffff">${code}</p>
             <p style="font-size:13px;color:#9aa3bd;line-height:1.6">Vale por 10 minutos. Ninguém da True Elo vai pedir este código. Se não foi você, não use o código e nos avise.</p>`, site));
        if (!sent) return fail("Não consegui enviar o e-mail com o código. Tente de novo em instantes.", 502);
        const out: Record<string, unknown> = { ok: true, email_masked: maskEmail(target), has_pin: !!sec?.pin_hash };
        if (keys.length) out.webauthn = { ...(await newChallenge("confirmacao")), rpId, allow: keys.map((k) => k.credential_id) };
        return json(out);
      }

      // ---------- novo desafio da digital (se a confirmação anterior falhou ou expirou) ----------
      case "desafio": {
        const why = canAnswer(); if (why) return fail(why, 409);
        const keys = await getPasskeys();
        if (!keys.length) return json({ ok: true });
        return json({ ok: true, webauthn: { ...(await newChallenge("confirmacao")), rpId, allow: keys.map((k) => k.credential_id) } });
      }

      // ---------- cliente responde (código + PIN + digital, se cadastrada) ----------
      case "responder": {
        const why = canAnswer(); if (why) return fail(why, 409);
        const choice = String(body.choice ?? "");
        if (!ACTION_LABEL[choice]) return fail("Resposta inválida");
        const target = (await sentEmail()) || authEmail;
        if (target !== authEmail) return fail("O e-mail da sua conta mudou depois que este documento foi enviado. Peça para a True Elo enviar de novo.", 409);
        const note = String(body.note ?? "").trim().slice(0, 2000) || null;

        // 1) código do e-mail
        const c = await checkCode("resposta", String(body.code ?? "").trim(), doc.id);
        if (c.error) return fail(c.error);
        // 2) PIN (ou criação do PIN, na primeira vez)
        const sec = await getSec();
        let newPin: string | null = null;
        if (sec?.pin_hash) {
          const p = await checkPin(String(body.pin ?? "")); if (p.error) return fail(p.error);
        } else {
          newPin = String(body.new_pin ?? "");
          const problem = pinProblem(newPin); if (problem) return fail(problem);
        }
        // 3) digital / desbloqueio do aparelho, se o cliente cadastrou
        let passkeyId: string | null = null;
        if ((await getPasskeys()).length) {
          const w = await verifyAssertion(body.webauthn); if (w.error) return fail(w.error);
          passkeyId = w.passkey!.id;
        }
        // 4) o arquivo continua idêntico ao enviado
        const hash = await fileHash();
        const matches = !doc.file_sha256 || hash === doc.file_sha256;
        if (!matches) return fail("O arquivo deste documento foi alterado depois do envio. Fale com a True Elo.", 409);

        await admin.from("approval_codes").update({ used_at: new Date().toISOString() }).eq("id", c.row.id);
        if (newPin) await savePin(newPin, "pin_criado");
        else await admin.from("client_security").update({ pin_failed: 0 }).eq("user_id", me.id);

        const verification = ["login", "codigo-email", "pin", ...(passkeyId ? ["digital-aparelho"] : [])].join("+");
        const now = new Date().toISOString();
        const { error: e1 } = await event(choice, { note, file_sha256: hash, file_matches: matches, client_email: target, verification, pin_ok: true, passkey_id: passkeyId });
        if (e1) { console.error(e1); return fail("Não foi possível registrar sua resposta. Tente de novo.", 500); }
        await admin.from("documents").update({ approval_status: choice, responded_at: now }).eq("id", doc.id);

        const color = choice === "aprovado" ? "#4ade80" : choice === "recusado" ? "#f87171" : "#e0aa62";
        const noteHtml = note ? `<div style="border-left:3px solid #c0904d;padding:4px 0 4px 14px;margin:8px 0 14px;line-height:1.6"><div style="font-size:12px;color:#e0aa62">Comentário</div>${esc(note).replace(/\n/g, "<br>")}</div>` : "";
        // Recibo para o cliente
        await sendEmail({ email: target, name: me.name }, `Recibo: você ${ACTION_LABEL[choice]} o ${kind} "${doc.name}"`,
          layout(`Você <span style="color:${color}">${ACTION_LABEL[choice]}</span> o ${esc(kind)}`,
            `<p style="line-height:1.6;color:#cdd3e3"><strong>${esc(doc.name)}</strong></p>${noteHtml}
             <p style="font-size:13px;color:#9aa3bd;line-height:1.7">Registrado em ${fmtBR(now)} (horário de Fortaleza)<br>
             Confirmado com: login, código enviado a este e-mail, PIN${passkeyId ? " e digital/desbloqueio do aparelho" : ""}<br>
             Impressão digital do arquivo (SHA-256):<br><span style="font-family:monospace;font-size:11px;word-break:break-all">${esc(hash ?? "-")}</span></p>
             <p style="font-size:13px;color:#e0aa62;line-height:1.6"><strong>Se não foi você</strong>, responda este e-mail ou fale com a True Elo imediatamente.</p>
             ${button(link, "Ver no portal")}`, site));
        // Aviso para a True Elo (Proprietário)
        const { data: owner } = await admin.from("profiles").select("name, email").eq("role", "proprietario").maybeSingle();
        if (owner?.email) {
          await sendEmail({ email: owner.email, name: owner.name },
            `${me.name} ${ACTION_LABEL[choice]} o ${kind} "${doc.name}"`,
            layout(`${esc(me.name)} <span style="color:${color}">${ACTION_LABEL[choice]}</span> o ${esc(kind)}`,
              `<p style="line-height:1.6;color:#cdd3e3"><strong>${esc(doc.name)}</strong></p>${noteHtml}
               <p style="font-size:13px;color:#9aa3bd;line-height:1.6">Registrado em ${fmtBR(now)} (horário de Fortaleza). Confirmado com ${esc(verification.replace(/\+/g, ", "))}.</p>
               ${button(link, "Ver no portal")}`, site));
        }
        return json({ ok: true, status: choice, responded_at: now, verification });
      }
      default:
        return fail("Ação desconhecida");
    }
  } catch (e) {
    console.error(e);
    const status = (e as { status?: number }).status ?? 500;
    return fail((e as Error).message || "Erro interno", status);
  }
});
