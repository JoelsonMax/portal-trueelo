// =====================================================================
// SALDO E PAGAMENTOS (Meta)
// - Quadro "Saldo e pagamentos" no Início do cliente: saldo pré-pago,
//   quanto foi investido no mês e os botões "Adicionar saldo" e
//   "Ver comprovantes".
// - Os dois botões abrem uma janela com um passo a passo curto e levam o
//   cliente para a página oficial da Meta (Cobrança e pagamentos), já na
//   conta de anúncio dele. O portal nunca recebe nem guarda dados de
//   pagamento: o PIX/boleto é gerado e pago na própria Meta, e os
//   comprovantes são baixados lá.
// - Card "Avisos de saldo" em Minha conta: aviso quando o saldo está
//   acabando e lembrete periódico (semanal, quinzenal ou mensal).
// O saldo vem da tabela ad_balance, preenchida pela função marketing-sync
// todo dia às 6h10.
// =====================================================================
let ctx;
export function setupSaldo(context) { ctx = context; }

const LOW_DAYS = 3;   // "saldo acabando": dura 3 dias ou menos no ritmo atual
const WARN_DAYS = 7;  // "atenção": dura até 7 dias

const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const localISO = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// Página "Cobrança e pagamentos → Atividade de pagamento" da conta de anúncio.
// Nela ficam o botão "Adicionar fundos" e o download dos comprovantes.
export function metaBillingUrl(accountId) {
  const id = String(accountId || '').replace(/\D/g, '');
  return id
    ? `https://business.facebook.com/billing_hub/payment_activity?asset_id=${id}&payment_account_id=${id}`
    : 'https://business.facebook.com/billing_hub/payment_activity';
}

async function loadBalance(clientId) {
  const { sb } = ctx;
  const now = new Date();
  const firstPrev = localISO(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const [mk, bal, met] = await Promise.all([
    sb.from('client_marketing').select('meta_ad_account_id').eq('client_id', clientId).maybeSingle(),
    sb.from('ad_balance').select('*').eq('client_id', clientId).maybeSingle(),
    sb.from('campaign_metrics_daily').select('day, spend, source').eq('client_id', clientId).neq('source', 'ga4').gte('day', firstPrev),
  ]);
  const monthKey = localISO(now).slice(0, 7);
  const prevKey = firstPrev.slice(0, 7);
  let month = 0, prev = 0;
  for (const r of met.data || []) {
    if (r.day.startsWith(monthKey)) month += Number(r.spend || 0);
    else if (r.day.startsWith(prevKey)) prev += Number(r.spend || 0);
  }
  return {
    accountId: mk.data?.meta_ad_account_id || null,
    bal: bal.error ? null : bal.data,
    month, prev,
    monthName: MONTHS[now.getMonth()],
    prevName: MONTHS[(now.getMonth() + 11) % 12],
  };
}

function balanceStatus(b) {
  if (!b || !b.is_prepay || b.balance === null || b.balance === undefined) return null;
  const days = b.days_left === null || b.days_left === undefined ? null : Number(b.days_left);
  const balance = Number(b.balance);
  if (balance <= 1) return { level: 'low', text: '<span class="pay-warn">Sem saldo:</span> os anúncios podem estar parados', pct: 0 };
  if (days === null) return { level: 'ok', text: 'Sem anúncios gastando nos últimos dias', pct: 100 };
  const daysTxt = days < 1 ? 'menos de 1 dia' : `cerca de ${Math.floor(days)} ${Math.floor(days) === 1 ? 'dia' : 'dias'}`;
  const pct = Math.max(4, Math.min(100, (days / 14) * 100));
  if (days <= LOW_DAYS) return { level: 'low', text: `<span class="pay-warn">Saldo baixo:</span> dá para ${daysTxt} de anúncios`, pct };
  if (days <= WARN_DAYS) return { level: 'warn', text: `<span class="pay-warn">Atenção:</span> dá para ${daysTxt} de anúncios`, pct };
  return { level: 'ok', text: `<span class="pay-ok">Saldo bom:</span> dá para ${daysTxt} de anúncios`, pct };
}

// ---------------------------------------------------------------------
// Quadro do Início
// ---------------------------------------------------------------------
export async function renderBalanceCard(box, clientId) {
  const { esc, icon } = ctx;
  let info;
  try { info = await loadBalance(clientId); } catch (e) { console.error(e); box.remove(); return; }
  if (!info.accountId) { box.remove(); return; }   // cliente sem conta da Meta ligada

  const b = info.bal;
  const st = balanceStatus(b);
  const postpaid = b && b.is_prepay === false;
  const updated = b?.fetched_at ? `Atualizado em ${ctx.fmtDateTime(b.fetched_at)}.` : 'O saldo aparece aqui depois da próxima atualização (todo dia às 6h10).';

  const left = st
    ? `<span class="pay-label">${icon('wallet')} Saldo para anúncios no Facebook e Instagram</span>
       <div class="pay-value">${brl(b.balance)}</div>
       <div class="pay-sub">${st.text}</div>
       <div class="meter"><span style="width:${st.pct}%"></span></div>`
    : postpaid
      ? `<span class="pay-label">${icon('wallet')} Pagamento dos anúncios</span>
         <div class="pay-value" style="font-size:1.2rem">Cobrança automática</div>
         <div class="pay-sub">Sua conta é cobrada direto na forma de pagamento cadastrada na Meta. Não precisa colocar saldo.</div>`
      : `<span class="pay-label">${icon('wallet')} Saldo para anúncios no Facebook e Instagram</span>
         <div class="pay-value" style="font-size:1.2rem">Aguardando atualização</div>
         <div class="pay-sub">O saldo aparece aqui todo dia às 6h10.</div>`;

  box.className = `card pay-card${st?.level === 'low' ? ' low' : st?.level === 'warn' ? ' warn' : ''}`;
  box.innerHTML = `
    <div>${left}</div>
    <div><span class="pay-label">Investido em ${esc(info.monthName)}</span>
      <div class="pay-value pay-value-sm">${brl(info.month)}</div>
      <div class="pay-sub">Em ${esc(info.prevName)}: ${brl(info.prev)}</div></div>
    <div class="pay-actions">
      ${postpaid ? '' : `<button type="button" class="btn btn-primary" data-pay="add">${icon('plus')} Adicionar saldo</button>`}
      <button type="button" class="btn btn-ghost" data-pay="receipts">${icon('receipt')} Ver comprovantes</button>
    </div>
    <p class="pay-foot">${icon('lock')}<span>O pagamento é feito na página oficial da Meta. O portal nunca recebe nem guarda dados de pagamento. ${esc(updated)} <a href="#avisos" data-pay="prefs">Avisos de saldo</a></span></p>`;

  if (st?.level === 'low') {
    const warn = document.createElement('div');
    warn.className = 'notice gold pay-notice';
    warn.innerHTML = `${icon('alert')}<span>Seu saldo está acabando. Quando ele zera, os anúncios param. Toque em <strong>Adicionar saldo</strong> para continuar aparecendo.</span>`;
    box.before(warn);
  }

  ctx.$('[data-pay="add"]', box)?.addEventListener('click', () => openAddFunds(info.accountId));
  ctx.$('[data-pay="receipts"]', box).addEventListener('click', () => openReceipts(info.accountId));
  ctx.$('[data-pay="prefs"]', box).addEventListener('click', (e) => { e.preventDefault(); ctx.go('conta'); setTimeout(() => focusPrefs(), 60); });

  // Veio do e-mail de aviso (link #adicionar-saldo ou #comprovantes)?
  if (ctx.pendingPayAction) {
    const a = ctx.pendingPayAction; ctx.pendingPayAction = null;
    if (a === 'add' && !postpaid) openAddFunds(info.accountId);
    if (a === 'receipts') openReceipts(info.accountId);
  }
}

// ---------------------------------------------------------------------
// Janelas com o passo a passo
// ---------------------------------------------------------------------
function payModal({ title, intro, steps, accountId, waText, goLabel }) {
  const { icon, esc, openModal, closeModal, whatsappLink, track } = ctx;
  const wa = whatsappLink(waText);
  openModal(`
    <h3>${esc(title)}</h3>
    <p class="muted" style="margin-top:-8px">${intro}</p>
    <ol class="pay-steps">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>
    <div class="notice gold" style="margin-bottom:16px">Ficou com dúvida em algum passo? Fale com a True Elo antes de continuar, que a gente ajuda.</div>
    <div class="pay-modal-actions">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      ${wa ? `<a class="btn btn-ghost btn-wa" href="${esc(wa)}" target="_blank" rel="noopener">${icon('whatsapp')} WhatsApp</a>` : ''}
      <a class="btn btn-primary" id="pay-go" href="${esc(metaBillingUrl(accountId))}" target="_blank" rel="noopener">${icon('link')} ${esc(goLabel)}</a>
    </div>`);
  ctx.$('#pay-go').addEventListener('click', () => { track('ViewContent', { content_name: title }); setTimeout(closeModal, 300); });
}

export function openAddFunds(accountId) {
  payModal({
    title: 'Adicionar saldo no Facebook',
    intro: 'Você vai para a página oficial da Meta, já na sua conta de anúncio.',
    steps: [
      'Entre com o seu Facebook, se ele pedir.',
      'Clique no botão azul <strong>Adicionar fundos</strong>.',
      'Digite o valor e escolha <strong>PIX</strong> (ou boleto).',
      'Pague pelo app do seu banco. O saldo aparece na Meta em poucos minutos e aqui no portal na manhã seguinte.',
    ],
    accountId,
    waText: 'Olá! Estou no Portal do Cliente e tenho uma dúvida para adicionar saldo no Facebook.',
    goLabel: 'Ir para a Meta',
  });
}

export function openReceipts(accountId) {
  payModal({
    title: 'Ver comprovantes de pagamento',
    intro: 'Os comprovantes ficam na página oficial da Meta, já na sua conta de anúncio.',
    steps: [
      'Entre com o seu Facebook, se ele pedir.',
      'No canto direito, escolha o <strong>período</strong> que você quer ver.',
      'Na linha do pagamento, clique no botão de <strong>baixar</strong> (setinha para baixo).',
      'Para baixar vários de uma vez, use o botão <strong>Baixar</strong> acima da lista.',
    ],
    accountId,
    waText: 'Olá! Estou no Portal do Cliente e tenho uma dúvida para baixar os comprovantes do Facebook.',
    goLabel: 'Ir para a Meta',
  });
}

// ---------------------------------------------------------------------
// Minha conta → Avisos de saldo
// ---------------------------------------------------------------------
const FREQ = [
  ['nenhum', 'Não quero lembrete'],
  ['semanal', 'Toda semana'],
  ['quinzenal', 'A cada 15 dias'],
  ['mensal', 'Todo mês'],
];

export function balancePrefsCard() {
  const p = ctx.state.profile;
  const freq = p.balance_reminder || 'nenhum';
  return `
    <div class="card" id="balance-prefs">
      <h3>Avisos de saldo</h3>
      <p class="muted small" style="margin-top:-6px">Sobre o saldo dos seus anúncios no Facebook e Instagram, enviados para <strong>${ctx.esc(p.email)}</strong>.</p>
      <label class="switch-row">
        <span>
          <strong>Avisar quando o saldo estiver acabando</strong>
          <span class="muted small">Quando o saldo der para ${LOW_DAYS} dias ou menos.</span>
        </span>
        <input type="checkbox" id="pref-balance-alert" class="switch" ${p.balance_alert !== false ? 'checked' : ''}>
      </label>
      <label style="margin-top:16px">Lembrete com o saldo atual
        <select id="pref-balance-reminder">${FREQ.map(([v, l]) => `<option value="${v}"${v === freq ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <p class="muted small" style="margin:8px 0 0">Escolha de acordo com a frequência com que você coloca saldo. O lembrete chega pela manhã.</p>
    </div>`;
}

export function bindBalancePrefs(el) {
  const alertEl = ctx.$('#pref-balance-alert', el);
  const freqEl = ctx.$('#pref-balance-reminder', el);
  if (!alertEl) return;
  const p = ctx.state.profile;
  const save = async (revert) => {
    if (ctx.previewBlocked()) { revert(); return; }
    alertEl.disabled = freqEl.disabled = true;
    const { error } = await ctx.sb.rpc('set_balance_prefs', { alert: alertEl.checked, reminder: freqEl.value });
    alertEl.disabled = freqEl.disabled = false;
    if (error) { revert(); ctx.toast('Não foi possível salvar sua preferência.', 'error'); return; }
    p.balance_alert = alertEl.checked;
    p.balance_reminder = freqEl.value;
    ctx.toast('Pronto! Preferência salva.');
  };
  alertEl.addEventListener('change', () => save(() => { alertEl.checked = !alertEl.checked; }));
  freqEl.addEventListener('change', () => { const old = p.balance_reminder || 'nenhum'; save(() => { freqEl.value = old; }); });
  if (location.hash.includes('avisos')) setTimeout(() => focusPrefs(), 60);
}

function focusPrefs() {
  const card = document.getElementById('balance-prefs');
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.add('highlight');
}
