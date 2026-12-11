// Documentos com autorização do cliente (Central de Documentos)
// Em "Enviar documentos" a equipe escolhe o tipo e marca "Precisa da autorização do cliente?".
// O cliente abre pelo link (precisa estar logado), lê e escolhe Aprovar, Solicitar alteração ou Recusar.
// Tudo fica registrado (função "aprovacao" + tabela plan_events) e vira um comprovante em PDF.

let ctx;
export function setupApproval(c) { ctx = c; }

export const DOC_TYPES = {
  contrato:     'Contrato',
  aditivo:      'Aditivo de contrato',
  proposta:     'Proposta comercial',
  orcamento:    'Orçamento',
  planejamento: 'Planejamento de Marketing',
  briefing:     'Briefing',
  nota_fiscal:  'Nota fiscal / Recibo',
  outros:       'Outros',
};
export const APPROVAL_DEFAULT = ['proposta', 'orcamento', 'planejamento'];
export const typeLabel = (t) => DOC_TYPES[t] || 'Outros';

export const PLAN_STATUS = {
  aguardando: { label: 'Aguardando resposta', cls: 'badge-wait' },
  aprovado:   { label: 'Aprovado',            cls: 'badge-ok' },
  alteracao:  { label: 'Alteração solicitada', cls: 'badge-gold' },
  recusado:   { label: 'Recusado',            cls: 'badge-no' },
  substituido: { label: 'Substituído',        cls: 'badge-muted' },
};
export const approvalBadge = (st) => {
  const s = PLAN_STATUS[st] || PLAN_STATUS.aguardando;
  return `<span class="badge ${s.cls}">${s.label}</span>`;
};
export const docLink = (id) => `${ctx.SITE_URL}#documento/${id}`;

const VERIF = (v) => String(v).split('+').map((x) => ({ login: 'login da conta', 'codigo-email': 'código por e-mail', pin: 'PIN', 'digital-aparelho': 'digital/desbloqueio do aparelho' }[x] || x)).join(', ');
export const dayISO = (d) => new Date(d).toLocaleDateString('sv-SE', { timeZone: 'America/Fortaleza' }); // AAAA-MM-DD
const fullDateTime = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', dateStyle: 'short', timeStyle: 'short' });

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); ctx.toast('Link copiado! Agora é só colar no WhatsApp do cliente.'); }
  catch { window.prompt('Copie o link:', text); }
}

// ---------------------------------------------------------------------
// Ver um documento que pede autorização (equipe e cliente)
// ---------------------------------------------------------------------
export async function openApproval(id, onChange) {
  const { sb, esc, icon, openModal, $, $$, state, isStaff } = ctx;
  const { data: p, error } = await sb.from('documents').select('*').eq('id', id).maybeSingle();
  if (error || !p || !p.requires_approval) { ctx.toast('Documento não encontrado ou sem acesso.', 'error'); return; }
  const { data: events } = await sb.rpc('plan_history', { doc: id });
  const staff = isStaff();
  const isOwnerClient = state.profile?.id === p.client_id && !state.preview;
  const canRespond = isOwnerClient && ['aguardando', 'alteracao'].includes(p.approval_status);
  // Versões: a nova (se houver) e a anterior
  const { data: newer } = await sb.from('documents').select('id, name, version, approval_status').eq('replaces_id', p.id).maybeSingle();
  const { data: older } = p.replaces_id ? await sb.from('documents').select('id, name, version').eq('id', p.replaces_id).maybeSingle() : { data: null };

  let fileUrl = p.url || null;
  if (p.storage_path) {
    const { data: s } = await sb.storage.from('documentos').createSignedUrl(p.storage_path, 3600);
    fileUrl = s?.signedUrl || null;
  }
  const ext = (p.storage_path || '').split('.').pop().toLowerCase();
  const isPdf = ext === 'pdf';
  const isImg = ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
  const viewer = !fileUrl ? '<div class="notice gold">Não foi possível carregar o arquivo. Tente de novo.</div>'
    : isPdf ? `<div class="plan-viewer pdf" id="pdf-view" aria-label="${esc(p.name)}"><div class="pdf-status">Carregando o documento…</div></div>`
    : isImg ? `<div class="plan-viewer img"><img src="${esc(fileUrl)}" alt="${esc(p.name)}"></div>`
    : `<div class="notice">Este arquivo não pode ser mostrado aqui. Toque em <b>Abrir em tela cheia</b> para ler.</div>`;

  const ev = events || [];
  const label = { enviado: 'Enviado pela True Elo', visualizado: 'Aberto pelo cliente pela primeira vez', aprovado: 'Aprovado pelo cliente', alteracao: 'Alteração solicitada pelo cliente', recusado: 'Recusado pelo cliente', substituido: 'Substituído por uma versão nova' };
  const history = ev.map((e) => `
    <li class="plan-ev ${e.action}">
      <strong>${label[e.action] || e.action}</strong>
      <span>${fullDateTime(e.created_at)}${e.actor_name && !['enviado', 'substituido'].includes(e.action) ? ' · ' + esc(e.actor_name) : ''}</span>
      ${e.note ? `<em>“${esc(e.note)}”</em>` : ''}
      ${e.verification ? `<span class="muted small">🔒 Confirmado com ${esc(VERIF(e.verification))}</span>` : ''}
    </li>`).join('');
  const lastAnswer = [...ev].reverse().find((e) => ['aprovado', 'recusado', 'alteracao'].includes(e.action));

  openModal(`
    <div class="report-modal-actions">
      <h3 style="margin:0;flex:1">${esc(p.name)}</h3>
      <button type="button" class="icon-btn" data-close aria-label="Fechar">✕</button>
    </div>
    <div class="plan-head">
      <span class="badge">${typeLabel(p.category)}</span>${(p.version || 1) > 1 || newer ? `<span class="badge">Versão ${p.version || 1}</span>` : ''}${approvalBadge(p.approval_status)}
      <span class="muted small">${staff ? esc(await clientNameFor(p, ev)) + ' · ' : ''}Enviado em ${fullDateTime(p.created_at)}${p.responded_at ? ` · Respondido em ${fullDateTime(p.responded_at)}` : ''}</span>
    </div>
    ${newer ? `<div class="notice gold version-note"><span>${p.approval_status === 'substituido' ? 'Este documento foi <b>substituído</b>' : 'Existe uma versão mais nova deste documento'}: <b>${esc(newer.name)}</b> (versão ${newer.version}).</span><button type="button" class="btn btn-primary btn-sm" data-open-doc="${newer.id}">Abrir a versão ${newer.version}</button></div>` : ''}
    ${older ? `<p class="muted small version-note">Esta é a versão ${p.version} e substitui <a href="#" data-open-doc="${older.id}">${esc(older.name)} (versão ${older.version || 1})</a>.</p>` : ''}
    ${p.description ? `<p class="plan-desc">${esc(p.description).replace(/\n/g, '<br>')}</p>` : ''}
    ${viewer}
    <div class="plan-tools">
      ${fileUrl ? `<a class="btn btn-ghost btn-sm" href="${esc(fileUrl)}" target="_blank" rel="noopener">${icon('link')} Abrir em tela cheia</a>` : ''}
      ${staff ? `<button type="button" class="btn btn-ghost btn-sm" id="plan-copy">${icon('link')} Copiar link para o cliente</button>` : ''}
      ${staff && ctx.myLevel() >= 3 && !newer && p.approval_status !== 'substituido' ? `<button type="button" class="btn btn-gold btn-sm" id="plan-newver">${icon('upload')} Enviar nova versão</button>` : ''}
      ${staff || !canRespond ? `<button type="button" class="btn btn-ghost btn-sm" id="plan-proof">${icon('download')} Baixar comprovante</button>` : ''}
    </div>
    ${canRespond ? `
      <div class="plan-answer card">
        <h4>Qual é a sua resposta?</h4>
        <p class="muted small">Sua resposta fica registrada com data e hora${p.approval_status === 'alteracao' ? '. Você já pediu alteração neste documento; se estiver tudo certo agora, pode aprovar.' : '.'}</p>
        <div class="plan-answer-btns">
          <button type="button" class="btn btn-primary" data-ans="aprovado">✓ Aprovar</button>
          <button type="button" class="btn btn-gold" data-ans="alteracao">${icon('whatsapp')} Solicitar alteração</button>
          <button type="button" class="btn btn-ghost danger-text" data-ans="recusado">✕ Recusar</button>
        </div>
      </div>` : (isOwnerClient && lastAnswer && ['aprovado', 'recusado'].includes(p.approval_status) ? `<div class="notice ${p.approval_status === 'aprovado' ? 'ok' : ''}">Você ${p.approval_status === 'aprovado' ? 'aprovou' : 'recusou'} este documento em ${fullDateTime(lastAnswer.created_at)}.</div>` : '')}
    <details class="plan-history" ${staff ? 'open' : ''}>
      <summary>Histórico</summary>
      <ul>${history || '<li class="muted small">Sem registros ainda.</li>'}</ul>
      ${p.file_sha256 ? `<p class="muted small plan-hash">Impressão digital do arquivo (SHA-256): <code>${esc(p.file_sha256)}</code></p>` : ''}
    </details>`);
  $('#modal-card').classList.add('modal-wide');

  if (isOwnerClient) {
    ctx.callFunction('aprovacao', { action: 'ver', document_id: p.id }).catch(() => {});
    // abriu o documento: os avisos dele no sininho ficam como lidos
    ctx.sb.rpc('notifications_mark_read', { p_document: p.id }).then(() => ctx.refreshBell?.()).catch(() => {});
  }
  ctx.track('ViewContent', { content_name: typeLabel(p.category), content_category: 'documento-aprovacao' });

  $('#plan-copy')?.addEventListener('click', () => copyText(docLink(p.id)));
  $('#plan-proof')?.addEventListener('click', (e) => downloadProof(p, ev, e.currentTarget, { newer, older }));
  if (isPdf && fileUrl) renderPdf($('#pdf-view'), fileUrl);
  $('#plan-newver')?.addEventListener('click', () => newVersionModal(p, onChange));
  $$('[data-open-doc]').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); openApproval(b.dataset.openDoc, onChange); }));
  $$('[data-ans]').forEach((b) => b.addEventListener('click', () => answer(p, b.dataset.ans, onChange)));
}

// ---------------------------------------------------------------------
// Leitor de PDF próprio (PDF.js): o Chrome do Android e o app não mostram PDF
// dentro da página, então as páginas são desenhadas aqui, uma embaixo da outra.
// ---------------------------------------------------------------------
let pdfjsLib = null;
export async function renderPdf(box, url) {
  if (!box) return;
  const status = (html) => { box.innerHTML = `<div class="pdf-status">${html}</div>`; };
  try {
    if (!pdfjsLib) {
      pdfjsLib = await import('./vendor/pdfjs/pdf.min.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
    }
    const doc = await pdfjsLib.getDocument({ url, isEvalSupported: false }).promise;
    if (!box.isConnected) return;
    box.innerHTML = '';
    const MAX = 80;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (let i = 1; i <= Math.min(doc.numPages, MAX); i++) {
      if (!box.isConnected) return;               // a janela foi fechada
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const width = Math.max(280, box.clientWidth - 16);
      const viewport = page.getViewport({ scale: (width / base.width) * dpr });
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-page';
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.setAttribute('aria-label', `Página ${i} de ${doc.numPages}`);
      box.appendChild(canvas);
      await page.render({ canvas, viewport }).promise;
    }
    if (doc.numPages > MAX) {
      box.insertAdjacentHTML('beforeend', `<div class="pdf-status">Mostrando as primeiras ${MAX} de ${doc.numPages} páginas. Para ver todas, toque em <b>Abrir em tela cheia</b>.</div>`);
    }
  } catch (err) {
    console.error(err);
    if (box.isConnected) status('Não foi possível mostrar o documento aqui. Toque em <b>Abrir em tela cheia</b> para ler.');
  }
}

// Ver um PDF comum (sem autorização) dentro do portal
export function openPdfViewer(title, url, downloadName) {
  const { openModal, esc, $, icon } = ctx;
  openModal(`
    <div class="report-modal-actions">
      <h3 style="margin:0;flex:1">${esc(title)}</h3>
      <button type="button" class="icon-btn" data-close aria-label="Fechar">✕</button>
    </div>
    <div class="plan-viewer pdf" id="pdf-view-simple"><div class="pdf-status">Carregando o documento…</div></div>
    <div class="plan-tools">
      <a class="btn btn-ghost btn-sm" href="${esc(url)}" target="_blank" rel="noopener">${icon('link')} Abrir em tela cheia</a>
      <a class="btn btn-ghost btn-sm" href="${esc(url)}" download="${esc(downloadName || title)}">${icon('download')} Baixar</a>
    </div>`);
  $('#modal-card').classList.add('modal-wide');
  renderPdf($('#pdf-view-simple'), url);
}

// ---------------------------------------------------------------------
// Enviar nova versão (equipe): liga a versão nova à anterior; a anterior em aberto vira "Substituído"
// ---------------------------------------------------------------------
const cleanFileName = (name) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').slice(-120);
function newVersionModal(p, onChange) {
  const { sb, esc, openModal, $, closeModal, state, icon } = ctx;
  const next = (p.version || 1) + 1;
  const base = String(p.name).replace(/\s*[-–·(]?\s*v(ers[aã]o)?\s*\d+\)?\s*$/i, '').trim();
  openModal(`
    <h3>Enviar nova versão</h3>
    <p>A versão nova fica ligada a <b>${esc(p.name)}</b>.${['aguardando', 'alteracao'].includes(p.approval_status) ? ' A versão atual vai ficar como <b>Substituído</b> e não vai mais aceitar resposta.' : ' A versão atual continua guardada como está, com o histórico dela.'} O cliente responde a versão nova com código e PIN, como sempre.</p>
    <form id="nv-form">
      <label>Nome do documento<input type="text" id="nv-name" required maxlength="160" value="${esc(`${base} v${next}`)}"></label>
      <label>Arquivo da nova versão (de preferência PDF)<input type="file" id="nv-file" required accept=".pdf,image/*"></label>
      <label>Descrição para o cliente (opcional)<textarea id="nv-desc" rows="3" maxlength="2000" placeholder="Ex.: Ajustamos a verba do Google, como você pediu.">${esc(p.description || '')}</textarea></label>
      <label class="switch-line"><input type="checkbox" id="nv-notify" checked><span>Avisar o cliente por e-mail, com o link (se ele aceitar e-mails informativos)</span></label>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" id="nv-back">Voltar</button><button type="submit" class="btn btn-primary">${icon('upload')} Enviar versão ${next}</button></div>
    </form>`);
  $('#nv-back').addEventListener('click', () => openApproval(p.id, onChange));
  $('#nv-form').addEventListener('submit', (e) => {
    e.preventDefault();
    ctx.busy(e.submitter || $('#nv-form button[type=submit]'), async () => {
      const file = $('#nv-file').files[0];
      if (!file) { ctx.toast('Escolha o arquivo da nova versão.', 'error'); return; }
      if (file.size > 50 * 1024 * 1024) { ctx.toast('Arquivo muito grande (máximo 50 MB).', 'error'); return; }
      const path = `${p.client_id}/${crypto.randomUUID()}-${cleanFileName(file.name)}`;
      const { error: upErr } = await sb.storage.from('documentos').upload(path, file, { contentType: file.type || undefined, upsert: false });
      if (upErr) { ctx.toast('Não foi possível enviar o arquivo. Tente de novo.', 'error'); return; }
      const { data: ins, error: insErr } = await sb.from('documents').insert({
        client_id: p.client_id, name: $('#nv-name').value.trim() || `${base} v${next}`, storage_path: path, url: null,
        uploaded_by: state.profile.id, category: p.category, requires_approval: true, approval_status: 'aguardando',
        description: $('#nv-desc').value.trim() || null, replaces_id: p.id,
      }).select('id').single();
      if (insErr) {
        await sb.storage.from('documentos').remove([path]);
        ctx.toast(insErr.code === '23505' ? 'Este documento já tem uma versão nova.' : (insErr.message || 'Não foi possível salvar a nova versão.'), 'error');
        return;
      }
      let res;
      try {
        res = await ctx.callFunction('aprovacao', { action: 'registrar', document_id: ins.id, notify: $('#nv-notify').checked, siteUrl: ctx.SITE_URL });
      } catch (err) {
        await sb.from('documents').delete().eq('id', ins.id);
        await sb.storage.from('documentos').remove([path]);
        ctx.toast('Não consegui registrar a nova versão: ' + err.message + ' Tente de novo.', 'error');
        return;
      }
      openModal(`
        <h3>Versão ${next} enviada! 🎉</h3>
        <p>${res.emailed ? 'O cliente recebeu um e-mail com o link da versão nova.' : 'Agora mande o link da versão nova para o cliente (por exemplo, no WhatsApp):'}</p>
        <div class="copy-line"><input type="text" readonly value="${esc(res.link)}" id="nv-link-out"><button type="button" class="btn btn-primary btn-sm" id="nv-link-copy">Copiar</button></div>
        <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Fechar</button><button type="button" class="btn btn-primary" id="nv-open">Ver a versão ${next}</button></div>`);
      $('#nv-link-copy').addEventListener('click', () => copyText(res.link));
      $('#nv-open').addEventListener('click', () => openApproval(ins.id, onChange));
      onChange?.();
    });
  });
}

// ---------------------------------------------------------------------
// Confirmação de identidade: código por e-mail + PIN + digital/desbloqueio do aparelho
// ---------------------------------------------------------------------
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));
export const passkeySupported = async () => {
  try { return !!window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); }
  catch { return false; }
};
async function passkeyGet(w) {
  const cred = await navigator.credentials.get({ publicKey: {
    challenge: unb64u(w.challenge), rpId: w.rpId, userVerification: 'required', timeout: 120000,
    allowCredentials: (w.allow || []).map((id) => ({ type: 'public-key', id: unb64u(id) })),
  } });
  return { challenge_id: w.challenge_id, credential_id: b64u(cred.rawId), clientDataJSON: b64u(cred.response.clientDataJSON),
    authenticatorData: b64u(cred.response.authenticatorData), signature: b64u(cred.response.signature) };
}
const deviceGuess = () => {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Celular Android';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Computador Windows';
  return 'Meu aparelho';
};
const pinField = (id, label) => `<label>${label}<input type="password" id="${id}" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" class="pin-input" placeholder="••••••"></label>`;
const onlyDigits = (el) => el?.addEventListener('input', () => { el.value = el.value.replace(/\D/g, '').slice(0, 6); });
const passkeyError = (err) => err?.name === 'NotAllowedError'
  ? 'A confirmação pela digital/desbloqueio foi cancelada ou expirou. Tente de novo.'
  : (err?.message || 'Não foi possível usar a digital/desbloqueio deste aparelho.');

// Criar ou trocar o PIN (código por e-mail). then() roda depois de salvar.
export async function pinSetupModal(then) {
  const { openModal, $, closeModal } = ctx;
  let r;
  try { r = await ctx.callFunction('aprovacao', { action: 'pin_codigo', siteUrl: ctx.SITE_URL }); }
  catch (err) { ctx.toast(err.message, 'error'); return; }
  openModal(`
    <h3>Criar novo PIN</h3>
    <p>Enviamos um código de 6 números para <b>${ctx.esc(r.email_masked)}</b>. Digite o código e escolha seu novo PIN.</p>
    <label>Código do e-mail<input type="text" id="pin-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" class="pin-input" placeholder="000000"></label>
    ${pinField('pin-new', 'Novo PIN (6 números)')}
    ${pinField('pin-new2', 'Repita o novo PIN')}
    <p class="muted small">Não use datas ou números óbvios. Ninguém da True Elo vai pedir seu PIN.</p>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-primary" id="pin-save">Salvar PIN</button></div>`);
  ['#pin-code', '#pin-new', '#pin-new2'].forEach((q) => onlyDigits($(q)));
  $('#pin-save').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    if ($('#pin-new').value !== $('#pin-new2').value) { ctx.toast('Os dois PINs não são iguais.', 'error'); return; }
    try {
      await ctx.callFunction('aprovacao', { action: 'pin_definir', code: $('#pin-code').value, new_pin: $('#pin-new').value, siteUrl: ctx.SITE_URL });
      ctx.toast('PIN salvo! 🔒');
      closeModal(); then?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

async function answer(p, choice, onChange) {
  const { esc, openModal, $, closeModal } = ctx;
  const texts = {
    aprovado: { title: 'Aprovar este documento?', text: `Você confirma que leu e <b>aprova</b> o documento <b>${esc(p.name)}</b>.`, btn: 'Sim, aprovo', note: false, cls: 'btn-primary', verb: 'aprovar' },
    alteracao: { title: 'Solicitar alteração', text: 'Conte rapidinho o que você quer mudar (opcional). Depois de confirmar, abrimos o WhatsApp da True Elo com a mensagem pronta.', btn: 'Continuar', note: true, cls: 'btn-gold', verb: 'pedir a alteração' },
    recusado: { title: 'Recusar este documento?', text: `O documento <b>${esc(p.name)}</b> ficará marcado como <b>recusado</b>. Se quiser, diga o motivo para a True Elo preparar uma nova versão.`, btn: 'Recusar', note: true, cls: 'btn-danger', verb: 'recusar' },
  }[choice];
  openModal(`
    <h3>${texts.title}</h3>
    <p>${texts.text}</p>
    ${texts.note ? '<label>Comentário (opcional)<textarea id="ans-note" rows="4" maxlength="2000" placeholder="Escreva aqui..."></textarea></label>' : ''}
    <p class="muted small">🔒 Para sua segurança, no próximo passo vamos confirmar que é você: código enviado ao seu e-mail e seu PIN.</p>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" id="ans-back">Voltar</button>
      <button type="button" class="btn ${texts.cls}" id="ans-go">${texts.btn}</button>
    </div>`);
  $('#ans-back').addEventListener('click', () => openApproval(p.id, onChange));
  $('#ans-go').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    const note = $('#ans-note')?.value.trim() || '';
    try {
      const start = await ctx.callFunction('aprovacao', { action: 'iniciar', document_id: p.id, choice, siteUrl: ctx.SITE_URL });
      confirmIdentity(p, choice, note, texts, start, onChange);
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

function confirmIdentity(p, choice, note, texts, start, onChange) {
  const { esc, openModal, $, closeModal } = ctx;
  let webauthn = start.webauthn || null;
  openModal(`
    <h3>Confirme que é você</h3>
    <p>Enviamos um código de 6 números para <b>${esc(start.email_masked)}</b>. Ele vale por 10 minutos (olhe também a caixa de spam).</p>
    <label>Código do e-mail<input type="text" id="sec-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" class="pin-input" placeholder="000000"></label>
    <p class="muted small" style="margin:6px 0 4px"><a href="#" id="sec-resend">Não chegou? Enviar outro código</a></p>
    ${start.has_pin
      ? `${pinField('sec-pin', 'Seu PIN')}<p class="muted small" style="margin:6px 0 4px"><a href="#" id="sec-forgot">Esqueci meu PIN</a></p>`
      : `<div class="notice">Primeira vez? Crie agora um <b>PIN de 6 números</b>. Ele vai ser pedido sempre que você aprovar, recusar ou pedir alteração, e só você vai saber.</div>
         ${pinField('sec-newpin', 'Crie seu PIN (6 números)')}${pinField('sec-newpin2', 'Repita o PIN')}`}
    ${webauthn ? '<p class="muted small">Depois de tocar em confirmar, o aparelho vai pedir sua <b>digital, rosto ou senha de desbloqueio</b>.</p>' : ''}
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" id="sec-back">Voltar</button>
      <button type="button" class="btn ${texts.cls}" id="sec-go">Confirmar e ${texts.verb}</button>
    </div>`);
  ['#sec-code', '#sec-pin', '#sec-newpin', '#sec-newpin2'].forEach((q) => onlyDigits($(q)));
  $('#sec-code').focus();
  $('#sec-back').addEventListener('click', () => openApproval(p.id, onChange));
  $('#sec-resend').addEventListener('click', async (ev) => {
    ev.preventDefault();
    try {
      const again = await ctx.callFunction('aprovacao', { action: 'iniciar', document_id: p.id, choice, siteUrl: ctx.SITE_URL });
      webauthn = again.webauthn || webauthn;
      ctx.toast('Enviamos um novo código. Use o mais recente.');
    } catch (err) { ctx.toast(err.message, 'error'); }
  });
  $('#sec-forgot')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    pinSetupModal(() => confirmIdentity(p, choice, note, texts, { ...start, has_pin: true, webauthn }, onChange));
  });

  $('#sec-go').addEventListener('click', async (e) => {
    const code = $('#sec-code').value;
    const pin = $('#sec-pin')?.value || '';
    const newPin = $('#sec-newpin')?.value || '';
    if (code.length !== 6) { ctx.toast('Digite o código de 6 números que chegou no seu e-mail.', 'error'); return; }
    if (start.has_pin && pin.length !== 6) { ctx.toast('Digite seu PIN de 6 números.', 'error'); return; }
    if (!start.has_pin) {
      if (newPin.length !== 6) { ctx.toast('Crie um PIN de 6 números.', 'error'); return; }
      if (newPin !== $('#sec-newpin2').value) { ctx.toast('Os dois PINs não são iguais.', 'error'); return; }
    }
    // Abre a janela do WhatsApp já no clique (celulares bloqueiam janelas abertas depois de esperar o servidor)
    const waText = `Olá, True Elo! Gostaria de solicitar alteração no documento "${p.name}" (${typeLabel(p.category)}).${note ? `\n\nO que quero mudar: ${note}` : ''}\n\nLink do documento: ${docLink(p.id)}`;
    const wa = choice === 'alteracao' ? ctx.whatsappLink(waText) : null;
    const win = wa && !webauthn ? window.open('', '_blank') : null;
    await ctx.busy(e.currentTarget, async () => {
      try {
        let assertion = null;
        if (webauthn) {
          try { assertion = await passkeyGet(webauthn); }
          catch (err) { ctx.toast(passkeyError(err), 'error'); await refreshChallenge(); return; }
        }
        await ctx.callFunction('aprovacao', {
          action: 'responder', document_id: p.id, choice, note, code,
          ...(start.has_pin ? { pin } : { new_pin: newPin }), webauthn: assertion, siteUrl: ctx.SITE_URL,
        });
        ctx.track(choice === 'aprovado' ? 'SubmitApplication' : 'Contact', { content_name: `${typeLabel(p.category)}: ${choice}` });
        if (wa) { if (win) win.location.href = wa; else window.location.href = wa; }
        ctx.toast({ aprovado: 'Documento aprovado! Obrigado. 🎉 Enviamos o recibo para o seu e-mail.', alteracao: 'Pedido de alteração registrado.', recusado: 'Documento recusado. A True Elo vai preparar uma nova versão.' }[choice]);
        closeModal();
        onChange?.();
      } catch (err) {
        win?.close();
        ctx.toast(err.message, 'error');
        await refreshChallenge();
      }
    });
  });
  async function refreshChallenge() {
    if (!webauthn) return;
    try { const r = await ctx.callFunction('aprovacao', { action: 'desafio', document_id: p.id, siteUrl: ctx.SITE_URL }); webauthn = r.webauthn || webauthn; } catch { /* tenta de novo no próximo clique */ }
  }
}

// ---------------------------------------------------------------------
// "Minha conta" do cliente: PIN e digital/desbloqueio dos aparelhos
// ---------------------------------------------------------------------
export async function renderSecurityCard(box) {
  const { esc, icon, $ } = ctx;
  if (!box) return;
  box.innerHTML = ctx.loadingCard();
  let s;
  try { s = await ctx.callFunction('aprovacao', { action: 'seguranca', siteUrl: ctx.SITE_URL }); }
  catch { box.innerHTML = ''; return; }
  const supported = await passkeySupported();
  s.passkeys = s.passkeys || [];
  const fmt = (d) => d ? fullDateTime(d) : '';
  box.innerHTML = `
    <div class="card sec-card">
      <h3>🔒 Segurança das aprovações</h3>
      <p class="muted small">Quando você aprova, recusa ou pede alteração em um documento, o portal confirma que é você: código no seu e-mail (${esc(s.email_masked)}) + seu PIN${s.passkeys.length ? ' + digital/desbloqueio do aparelho' : ''}. A equipe da True Elo não tem como responder por você pelo portal.</p>
      <div class="sec-row">
        <div><strong>PIN</strong><br><span class="muted small">${s.has_pin ? `Criado em ${fmt(s.pin_set_at)}` : 'Ainda não criado (você cria na primeira aprovação ou aqui)'}</span></div>
        <button type="button" class="btn btn-ghost btn-sm" id="sec-pin-btn">${s.has_pin ? 'Trocar PIN' : 'Criar PIN'}</button>
      </div>
      <div class="sec-row sec-row-col">
        <div><strong>Digital, rosto ou desbloqueio do aparelho</strong> <span class="muted small">(opcional, ainda mais seguro)</span></div>
        ${s.passkeys.length ? `<ul class="sec-keys">${s.passkeys.map((k) => `<li><span>${icon('phone')} ${esc(k.device_name)}<br><span class="muted small">Cadastrado em ${fmt(k.created_at)}${k.last_used_at ? ` · usado em ${fmt(k.last_used_at)}` : ''}</span></span><button type="button" class="btn btn-ghost btn-sm danger-text" data-rm="${k.id}">Remover</button></li>`).join('')}</ul>` : ''}
        ${supported
          ? `<button type="button" class="btn btn-primary btn-sm" id="sec-key-add">Usar a digital/desbloqueio deste aparelho</button>`
          : `<span class="muted small">Este aparelho ou navegador não oferece digital/desbloqueio para sites. Você pode cadastrar pelo celular.</span>`}
        ${s.passkeys.length ? '<span class="muted small">Com uma digital cadastrada, ela passa a ser pedida em todas as respostas. Para responder por outro aparelho, cadastre ele também.</span>' : ''}
      </div>
    </div>`;
  $('#sec-pin-btn', box).addEventListener('click', () => pinSetupModal(() => renderSecurityCard(box)));
  $('#sec-key-add', box)?.addEventListener('click', () => {
    if (!s.has_pin) { ctx.toast('Crie seu PIN primeiro.', 'error'); return; }
    addPasskey(() => renderSecurityCard(box));
  });
  box.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => removePasskey(b.dataset.rm, () => renderSecurityCard(box))));
}

function addPasskey(then) {
  const { openModal, $, closeModal, esc } = ctx;
  openModal(`
    <h3>Usar a digital/desbloqueio deste aparelho</h3>
    <p>Digite seu PIN. Depois o aparelho vai pedir sua digital, rosto ou senha de desbloqueio.</p>
    ${pinField('pk-pin', 'Seu PIN')}
    <label>Nome do aparelho<input type="text" id="pk-name" maxlength="60" value="${esc(deviceGuess())}"></label>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-primary" id="pk-go">Cadastrar</button></div>`);
  onlyDigits($('#pk-pin'));
  $('#pk-go').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    const pin = $('#pk-pin').value;
    if (pin.length !== 6) { ctx.toast('Digite seu PIN de 6 números.', 'error'); return; }
    try {
      const o = await ctx.callFunction('aprovacao', { action: 'digital_iniciar', siteUrl: ctx.SITE_URL });
      let cred;
      try {
        cred = await navigator.credentials.create({ publicKey: {
          challenge: unb64u(o.challenge), rp: { id: o.rpId, name: 'Portal True Elo' },
          user: { id: unb64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
          excludeCredentials: (o.exclude || []).map((id) => ({ type: 'public-key', id: unb64u(id) })),
          attestation: 'none', timeout: 120000,
        } });
      } catch (err) {
        ctx.toast(err?.name === 'InvalidStateError' ? 'Este aparelho já está cadastrado.' : passkeyError(err), 'error'); return;
      }
      const r = cred.response;
      if (!r.getPublicKey || !r.getAuthenticatorData) { ctx.toast('Atualize o navegador para usar a digital no portal.', 'error'); return; }
      await ctx.callFunction('aprovacao', {
        action: 'digital_cadastrar', pin, challenge_id: o.challenge_id, credential_id: b64u(cred.rawId),
        clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.getAuthenticatorData()),
        publicKey: b64u(r.getPublicKey()), alg: r.getPublicKeyAlgorithm(), device_name: $('#pk-name').value, siteUrl: ctx.SITE_URL,
      });
      ctx.toast('Pronto! Este aparelho agora confirma suas aprovações. 🔒');
      closeModal(); then?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

function removePasskey(id, then) {
  const { openModal, $, closeModal } = ctx;
  openModal(`
    <h3>Remover este aparelho?</h3>
    <p>Ele não vai mais confirmar suas aprovações. Digite seu PIN para confirmar.</p>
    ${pinField('rm-pin', 'Seu PIN')}
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="rm-go">Remover</button></div>`);
  onlyDigits($('#rm-pin'));
  $('#rm-go').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    try {
      await ctx.callFunction('aprovacao', { action: 'digital_remover', passkey_id: id, pin: $('#rm-pin').value, siteUrl: ctx.SITE_URL });
      ctx.toast('Aparelho removido.'); closeModal(); then?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

// Nome do cliente sem depender da lista de clientes já estar carregada
async function clientNameFor(p, events = []) {
  if (ctx.state.profile?.id === p.client_id) return ctx.state.profile.name;
  if (ctx.isStaff()) {
    try { if (!ctx.state.clients) await ctx.loadClients(); } catch { /* usa o histórico abaixo */ }
    const c = ctx.state.clients?.find((x) => x.id === p.client_id);
    if (c) return c.name;
  }
  return (events || []).find((e) => e.actor_id === p.client_id)?.actor_name || 'Cliente';
}

// Comprovante em PDF: dados do planejamento + histórico com datas, IP e impressão digital
async function downloadProof(p, events, btn, versions = {}) {
  const { esc } = ctx;
  const original = btn.innerHTML;
  btn.disabled = true; btn.textContent = 'Gerando…';
  let holder = null;
  try {
    if (!window.html2pdf) {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'js/vendor/html2pdf.bundle.min.js'; s.onload = resolve; s.onerror = reject;
        document.head.appendChild(s);
      });
    }
    const label = { enviado: 'Enviado pela True Elo', visualizado: 'Aberto pelo cliente', aprovado: 'APROVADO pelo cliente', alteracao: 'Alteração solicitada pelo cliente', recusado: 'RECUSADO pelo cliente', substituido: 'Substituído por uma versão nova' };
    holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:718px;background:#fff;z-index:-1';
    holder.innerHTML = `
      <div class="proof-doc">
        <div class="proof-head"><div><span class="proof-kicker">Comprovante</span><h2>Autorização de documento</h2></div><div class="proof-brand"><span style="color:#2b7f96">True</span><span style="color:#a8743a">Elo</span></div></div>
        <table class="proof-table">
          <tr><th>Documento</th><td>${esc(p.name)}</td></tr>
          <tr><th>Tipo</th><td>${typeLabel(p.category)}</td></tr>
          ${(p.version || 1) > 1 || versions.newer ? `<tr><th>Versão</th><td>${p.version || 1}${versions.older ? ` (substitui "${esc(versions.older.name)}", versão ${versions.older.version || 1}, código ${esc(versions.older.id)})` : ''}${versions.newer ? ` · substituída por "${esc(versions.newer.name)}", versão ${versions.newer.version}` : ''}</td></tr>` : ''}
          <tr><th>Cliente</th><td>${esc(await clientNameFor(p, events))}</td></tr>
          <tr><th>Situação</th><td>${PLAN_STATUS[p.approval_status]?.label || ''}</td></tr>
          <tr><th>Enviado em</th><td>${fullDateTime(p.created_at)} (horário de Fortaleza)</td></tr>
          ${p.responded_at ? `<tr><th>Respondido em</th><td>${fullDateTime(p.responded_at)} (horário de Fortaleza)</td></tr>` : ''}
          ${p.file_sha256 ? `<tr><th>Impressão digital do arquivo (SHA-256)</th><td class="proof-hash">${esc(p.file_sha256)}</td></tr>` : ''}
          <tr><th>Código do documento</th><td class="proof-hash">${esc(p.id)}</td></tr>
        </table>
        <h3>Histórico</h3>
        <table class="proof-table proof-events">
          <tr><th>Data e hora</th><th>O que aconteceu</th><th>Quem</th><th>Detalhes</th></tr>
          ${events.map((e) => `<tr>
            <td>${fullDateTime(e.created_at)}</td>
            <td>${label[e.action] || e.action}${e.note ? `<br><em>“${esc(e.note)}”</em>` : ''}</td>
            <td>${esc(e.actor_name || '')}<br><small>${esc(e.actor_email || '')}</small></td>
            <td><small>${e.ip ? 'IP ' + esc(e.ip) + '<br>' : ''}${e.file_matches === true ? 'Arquivo idêntico ao enviado<br>' : ''}${e.verification ? 'Confirmado com: ' + esc(VERIF(e.verification)) + (e.client_email ? ` (código enviado a ${esc(e.client_email)})` : '') : ''}</small></td>
          </tr>`).join('')}
        </table>
        <p class="proof-foot">O Portal do Cliente True Elo não permite que a equipe responda no lugar do cliente: cada resposta só é aceita quando feita pela conta pessoal do cliente e confirmada com um código enviado ao e-mail dele e com o PIN pessoal dele (e, se cadastrada, a digital ou o desbloqueio do aparelho dele). Logo após cada resposta, o cliente recebe um recibo por e-mail. A impressão digital (SHA-256) prova que o arquivo respondido é exatamente o mesmo arquivo enviado. O portal não permite alterar nem apagar esses registros. Emitido em ${fullDateTime(new Date().toISOString())}.</p>
      </div>`;
    document.body.appendChild(holder);
    const safe = p.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
    await window.html2pdf().set({
      margin: [12, 12, 12, 12], filename: `Comprovante-${safe}.pdf`,
      image: { type: 'jpeg', quality: 0.95 }, html2canvas: { scale: 2, backgroundColor: '#ffffff' },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }, pagebreak: { mode: ['css', 'legacy'], avoid: ['tr'] },
    }).from(holder.firstElementChild).save();
  } catch (err) {
    console.error(err);
    ctx.toast('Não foi possível gerar o comprovante. Tente de novo.', 'error');
  } finally {
    holder?.remove();
    btn.disabled = false; btn.innerHTML = original;
  }
}
