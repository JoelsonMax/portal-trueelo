// Privacidade e meus dados (LGPD)
// - Cliente: baixar meus dados (art. 18, II e V) e pedir a exclusão (art. 18, VI), com código por e-mail.
// - Administrador/Proprietário: aprovar ou recusar pedidos (Solicitações) e encerrar contas de clientes.
// - Todos: registro de acesso (Marco Civil da Internet, art. 15 — guardado por 6 meses).
// A execução e os prazos de guarda ficam no banco (lgpd_execute / lgpd_purge) e na função "privacidade".

let ctx;
export function setupPrivacy(c) { ctx = c; }

export const PRIV_SCOPES = {
  contato:    { label: 'Dados de contato', help: 'Seu telefone.' },
  marketing:  { label: 'Métricas e contas de anúncio', help: 'Números de desempenho, contas de anúncio ligadas ao portal e saldo.' },
  documentos: { label: 'Documentos comuns', help: 'Briefings e outros arquivos. Não inclui contratos, notas fiscais e documentos que você autorizou.' },
  seguranca:  { label: 'PIN e digitais', help: 'Seu PIN de aprovação e os aparelhos cadastrados.' },
};
const STATUS = {
  pendente:  { label: 'Em análise', cls: 'badge-wait' },
  aprovado:  { label: 'Aprovado', cls: 'badge-ok' },
  executado: { label: 'Atendido', cls: 'badge-ok' },
  recusado:  { label: 'Recusado', cls: 'badge-no' },
};
const scopeNames = (s) => (s || []).map((k) => (k === 'conta' ? 'Encerrar a conta e apagar todos os dados' : PRIV_SCOPES[k]?.label || k)).join(', ');
const fmtDT = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtD = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' });
const onlyDigits = (el) => el?.addEventListener('input', () => { el.value = el.value.replace(/\D/g, '').slice(0, 6); });

// Registro de acesso: uma vez por sessão do navegador
export function logAccess() {
  try {
    if (sessionStorage.getItem('te-acesso')) return;
    sessionStorage.setItem('te-acesso', '1');
  } catch { /* sem sessionStorage: registra mesmo assim */ }
  ctx.callFunction('privacidade', { action: 'acesso' }).catch(() => {});
}

// ---------------------------------------------------------------------
// Minha conta → Privacidade e meus dados (cliente)
// ---------------------------------------------------------------------
export async function renderPrivacyCard(box) {
  const { sb, esc, $, state } = ctx;
  if (!box) return;
  const { data: reqs } = await sb.from('privacy_requests').select('*').eq('user_id', state.profile.id).order('requested_at', { ascending: false }).limit(5);
  const pending = (reqs || []).find((r) => r.status === 'pendente');
  box.innerHTML = `
    <div class="card sec-card">
      <h3>🛡️ Privacidade e meus dados</h3>
      <p class="muted small">Pela Lei Geral de Proteção de Dados (LGPD), você pode ver todos os dados que o portal guarda sobre você e pedir que eles sejam apagados. <a href="privacidade.html" target="_blank" rel="noopener">Ler a Política de Privacidade</a>.</p>
      <div class="sec-row">
        <div><strong>Baixar meus dados</strong><br><span class="muted small">Um arquivo com tudo o que o portal guarda sobre você.</span></div>
        <button type="button" class="btn btn-ghost btn-sm" id="priv-export">Baixar</button>
      </div>
      <div class="sec-row">
        <div><strong>Pedir a exclusão de dados</strong><br><span class="muted small">${pending ? `Você tem um pedido em análise, feito em ${fmtDT(pending.requested_at)}. Resposta até ${fmtD(pending.due_at)}.` : 'Escolha o que quer apagar, ou encerre a conta.'}</span></div>
        <button type="button" class="btn ${pending ? 'btn-ghost' : 'btn-danger'} btn-sm" id="priv-ask" ${pending ? 'disabled' : ''}>Solicitar exclusão</button>
      </div>
      ${(reqs || []).length ? `<div class="sec-row sec-row-col"><strong>Meus pedidos</strong><ul class="priv-list">${reqs.map((r) => `
        <li><span class="badge ${STATUS[r.status]?.cls || ''}">${STATUS[r.status]?.label || r.status}</span>
          <span>${esc(scopeNames(r.scopes))}<br><span class="muted small">Pedido em ${fmtDT(r.requested_at)}${r.executed_at ? ` · atendido em ${fmtDT(r.executed_at)}` : ''}${r.status === 'recusado' && r.decision_reason ? ` · motivo: ${esc(r.decision_reason)}` : ''}</span></span></li>`).join('')}</ul></div>` : ''}
    </div>`;
  $('#priv-export', box).addEventListener('click', (e) => ctx.busy(e.currentTarget, exportMyData));
  $('#priv-ask', box)?.addEventListener('click', () => askDeletion(() => renderPrivacyCard(box)));
}

async function exportMyData() {
  try {
    const r = await ctx.callFunction('privacidade', { action: 'meus_dados' });
    const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `meus-dados-portal-true-elo-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    ctx.toast('Arquivo com seus dados baixado.');
  } catch (err) { ctx.toast(err.message, 'error'); }
}

function askDeletion(onDone) {
  const { openModal, $, $$, esc } = ctx;
  openModal(`
    <h3>Pedir a exclusão de dados</h3>
    <p>Marque o que você quer apagar:</p>
    <div class="priv-options">
      ${Object.entries(PRIV_SCOPES).map(([k, s]) => `
        <label class="switch-line"><input type="checkbox" data-scope="${k}"><span><b>${esc(s.label)}</b><br><span class="muted small">${esc(s.help)}</span></span></label>`).join('')}
      <label class="switch-line priv-all"><input type="checkbox" data-scope="conta"><span><b>Encerrar minha conta e apagar todos os meus dados</b><br><span class="muted small">Você perde o acesso ao portal.</span></span></label>
    </div>
    <div class="notice small">
      <b>O que fica guardado por lei, mesmo com a exclusão:</b> documentos que você autorizou pelo portal (com o histórico e o comprovante), contratos e relatórios publicados ficam por 10 anos (Código Civil, art. 205), e notas fiscais por 5 anos (Código Tributário, art. 173). Eles ficam sem acesso, servem só para obrigações legais e defesa em processo (LGPD, arts. 7º e 16), e são apagados automaticamente no fim do prazo. Os registros de acesso ao portal ficam 6 meses (Marco Civil da Internet, art. 15).
    </div>
    <label>Observação (opcional)<textarea id="priv-note" rows="2" maxlength="1000" placeholder="Se quiser, explique o seu pedido."></textarea></label>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="priv-next">Continuar</button></div>`);
  const all = $('[data-scope="conta"]');
  all.addEventListener('change', () => $$('[data-scope]').forEach((c) => { if (c !== all) { c.checked = all.checked; c.disabled = all.checked; } }));
  $('#priv-next').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    const scopes = all.checked ? ['conta'] : $$('[data-scope]').filter((c) => c.checked).map((c) => c.dataset.scope);
    if (!scopes.length) { ctx.toast('Marque pelo menos um item.', 'error'); return; }
    const note = $('#priv-note').value.trim();
    try {
      const r = await ctx.callFunction('privacidade', { action: 'codigo', siteUrl: ctx.SITE_URL });
      confirmDeletion(scopes, note, r.email_masked, onDone);
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

function confirmDeletion(scopes, note, emailMasked, onDone) {
  const { openModal, $, esc, closeModal } = ctx;
  openModal(`
    <h3>Confirme o seu pedido</h3>
    <p>Você está pedindo: <b>${esc(scopeNames(scopes))}</b>.</p>
    <p>Enviamos um código de 6 números para <b>${esc(emailMasked)}</b>. Ele vale por 10 minutos.</p>
    <label>Código do e-mail<input type="text" id="priv-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" class="pin-input" placeholder="000000"></label>
    <p class="muted small">A True Elo responde em até 15 dias. Se não responder nesse prazo, o portal executa o seu pedido automaticamente. Você recebe a resposta por e-mail.</p>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="priv-send">Enviar pedido</button></div>`);
  onlyDigits($('#priv-code'));
  $('#priv-code').focus();
  $('#priv-send').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    const code = $('#priv-code').value;
    if (code.length !== 6) { ctx.toast('Digite o código de 6 números.', 'error'); return; }
    try {
      await ctx.callFunction('privacidade', { action: 'solicitar', scopes, code, note, siteUrl: ctx.SITE_URL });
      closeModal();
      ctx.toast('Pedido registrado. Você recebe a resposta por e-mail.');
      onDone?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

// ---------------------------------------------------------------------
// Solicitações → Pedidos de privacidade (Administrador/Proprietário)
// ---------------------------------------------------------------------
export async function renderPrivacyAdmin(box) {
  const { sb, esc, $$, myLevel } = ctx;
  if (!box || myLevel() < 5) { if (box) box.innerHTML = ''; return; }
  const { data } = await sb.from('privacy_requests').select('*').order('requested_at', { ascending: false }).limit(30);
  const reqs = data || [];
  const pending = reqs.filter((r) => r.status === 'pendente');
  const recent = reqs.filter((r) => r.status !== 'pendente').slice(0, 5);
  if (!reqs.length) { box.innerHTML = ''; return; }
  const daysLeft = (d) => Math.max(0, Math.ceil((new Date(d) - Date.now()) / 86400000));
  box.innerHTML = `
    <div class="card priv-admin">
      <h3>🛡️ Pedidos de privacidade (LGPD)</h3>
      ${pending.length ? pending.map((r) => `
        <div class="priv-req">
          <div><strong>${esc(r.user_name || r.user_email)}</strong> <span class="muted small">${esc(r.user_email || '')}</span><br>
            <span>${esc(scopeNames(r.scopes))}</span><br>
            <span class="muted small">Pedido em ${fmtDT(r.requested_at)} · responder em até <b>${daysLeft(r.due_at)} dia(s)</b> (depois disso o portal executa sozinho)</span>
            ${r.note ? `<p class="req-message">“${esc(r.note)}”</p>` : ''}</div>
          <div class="req-actions">
            <button type="button" class="btn btn-primary btn-sm" data-priv-ok="${r.id}">Aprovar e executar</button>
            <button type="button" class="btn btn-ghost btn-sm danger-text" data-priv-no="${r.id}">Recusar</button>
          </div>
        </div>`).join('') : '<p class="muted small">Nenhum pedido pendente.</p>'}
      ${recent.length ? `<details class="plan-history"><summary>Últimos pedidos respondidos</summary><ul class="priv-list">${recent.map((r) => `
        <li><span class="badge ${STATUS[r.status]?.cls || ''}">${STATUS[r.status]?.label || r.status}</span>
          <span>${esc(r.user_name || r.user_email)} · ${esc(scopeNames(r.scopes))}<br><span class="muted small">${fmtDT(r.requested_at)}${r.decision_reason ? ' · ' + esc(r.decision_reason) : ''}</span></span></li>`).join('')}</ul></details>` : ''}
    </div>`;
  $$('[data-priv-ok]', box).forEach((b) => b.addEventListener('click', () => decide(reqs.find((r) => r.id === b.dataset.privOk), true, () => renderPrivacyAdmin(box))));
  $$('[data-priv-no]', box).forEach((b) => b.addEventListener('click', () => decide(reqs.find((r) => r.id === b.dataset.privNo), false, () => renderPrivacyAdmin(box))));
}

function decide(r, approve, onDone) {
  const { openModal, $, esc, closeModal } = ctx;
  openModal(approve ? `
    <h3>Aprovar e executar?</h3>
    <p>O portal vai apagar agora: <b>${esc(scopeNames(r.scopes))}</b> de <b>${esc(r.user_name)}</b>.</p>
    <p class="muted small">Comprovantes de autorização, contratos, relatórios publicados e notas fiscais ficam guardados pelo prazo legal e depois são apagados sozinhos. O cliente recebe um e-mail com o resultado. Esta ação não pode ser desfeita.</p>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="priv-go">Aprovar e executar</button></div>` : `
    <h3>Recusar o pedido</h3>
    <p>A LGPD só permite recusar com um motivo legítimo (por exemplo: o pedido não veio do titular, ou os dados precisam ser guardados por obrigação legal). O cliente recebe o motivo por e-mail.</p>
    <label>Motivo<textarea id="priv-reason" rows="3" maxlength="1000" placeholder="Explique o motivo ao cliente."></textarea></label>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="priv-go">Recusar</button></div>`);
  $('#priv-go').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    const motivo = $('#priv-reason')?.value.trim() || '';
    if (!approve && motivo.length < 10) { ctx.toast('Explique o motivo (pelo menos uma frase).', 'error'); return; }
    try {
      await ctx.callFunction('privacidade', { action: 'decidir', request_id: r.id, aprovar: approve, motivo, siteUrl: ctx.SITE_URL });
      closeModal();
      ctx.toast(approve ? 'Pedido executado. O cliente foi avisado por e-mail.' : 'Pedido recusado. O cliente foi avisado por e-mail.');
      onDone?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}

// Gerenciar usuários → encerrar a conta de um cliente pela regra da LGPD
export function closeClientAccount(user, onDone) {
  const { openModal, $, esc, closeModal, icon } = ctx;
  openModal(`
    <div class="center">
      <div class="status-icon status-danger" style="margin:0 auto 14px">${icon('trash')}</div>
      <h3 style="margin-bottom:8px">Encerrar a conta de ${esc(user.name)}?</h3>
    </div>
    <p>O cliente perde o acesso na hora. O portal apaga telefone, métricas, contas de anúncio, documentos comuns, PIN e digitais.</p>
    <p class="muted small">Comprovantes de autorização, contratos e relatórios publicados ficam guardados por 10 anos, e notas fiscais por 5, sem acesso, só para obrigações legais e defesa. Depois o portal apaga tudo sozinho. Se não houver nada para guardar, a conta é apagada por completo agora.</p>
    <label>Motivo (fica registrado)<input type="text" id="close-reason" maxlength="300" placeholder="Ex.: fim do contrato"></label>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="close-go">Encerrar conta</button></div>`);
  $('#close-go').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    try {
      const r = await ctx.callFunction('privacidade', { action: 'encerrar_conta', user_id: user.id, motivo: $('#close-reason').value, siteUrl: ctx.SITE_URL });
      closeModal();
      ctx.toast(r.result?.guardado_ate ? `Conta encerrada. Registros legais guardados até ${fmtD(r.result.guardado_ate + 'T12:00:00')}.` : 'Conta encerrada e todos os dados apagados.');
      onDone?.();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
}
