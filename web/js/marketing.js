// =====================================================================
// PORTAL TRUE ELO — Marketing: Desempenho (dashboards), Relatório mensal,
// Contas de anúncio dos clientes e Integrações (Meta, Google).
// Recebe as ferramentas do app.js por "ctx" (evita dependência circular).
// =====================================================================

let ctx;
export function setupMarketing(context) { ctx = context; }

const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const SOURCE_LABEL = { meta: 'Meta Ads (Facebook e Instagram)', google_ads: 'Google Ads', ga4: 'Google Analytics (site)', saldo: 'Saldo da Meta' };
const brl = (n) => Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const int = (n) => Math.round(Number(n || 0)).toLocaleString('pt-BR');
const dec = (n, d = 2) => Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return isoDay(new Date(y, m - 1, d + n)); };
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000) + 1;
const prevMonthStr = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const monthLabel = (m) => { const [y, mm] = m.split('-').map(Number); return `${MESES[mm - 1]} de ${y}`; };

// ---------------------------------------------------------------------
// Cálculos
// ---------------------------------------------------------------------
const FIELDS = ['spend', 'impressions', 'reach', 'clicks', 'leads', 'purchases', 'conversions', 'conversion_value', 'sessions', 'users', 'pageviews'];
function sum(rows) {
  const t = Object.fromEntries(FIELDS.map((f) => [f, 0]));
  for (const r of rows) for (const f of FIELDS) t[f] += Number(r[f] || 0);
  t.ctr = t.impressions ? (t.clicks / t.impressions) * 100 : 0;
  t.cpc = t.clicks ? t.spend / t.clicks : 0;
  t.cpa = t.conversions ? t.spend / t.conversions : 0;
  t.roas = t.spend ? t.conversion_value / t.spend : 0;
  return t;
}
function change(cur, prev, inverse = false) {
  if (!prev) return '';
  const v = ((cur - prev) / prev) * 100;
  if (!Number.isFinite(v)) return '';
  const good = inverse ? v < 0 : v > 0;
  const cls = Math.abs(v) < 0.5 ? 'flat' : good ? 'up' : 'down';
  const arrow = cls === 'flat' ? '•' : v > 0 ? '▲' : '▼';
  return `<span class="kpi-change ${cls}">${arrow} ${Math.abs(v).toFixed(0)}%</span>`;
}

// ---------------------------------------------------------------------
// Gráficos (Chart.js, carregado só quando precisa)
// ---------------------------------------------------------------------
let chartLib;
function loadChart() {
  if (window.Chart) return Promise.resolve(window.Chart);
  if (chartLib) return chartLib;
  chartLib = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.6/dist/chart.umd.min.js';
    s.onload = () => resolve(window.Chart);
    s.onerror = reject;
    document.head.appendChild(s);
  });
  return chartLib;
}
const charts = new Map();
async function drawChart(canvas, config) {
  if (!canvas) return;
  try {
    const Chart = await loadChart();
    charts.get(canvas.id)?.destroy();
    Chart.defaults.color = '#9aa3bd';
    Chart.defaults.font.family = 'Inter, system-ui, sans-serif';
    Chart.defaults.borderColor = 'rgba(255,255,255,.07)';
    charts.set(canvas.id, new Chart(canvas, config));
  } catch {
    canvas.replaceWith(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'Não foi possível carregar o gráfico.' }));
  }
}
const shortDay = (iso) => iso.slice(8, 10) + '/' + iso.slice(5, 7);

// Modo apresentação (só Administrador e Proprietário): esconde os números do Desempenho
// (quadros, tabela por canal e eixo Y dos gráficos). As datas e o desenho do gráfico continuam visíveis.
// Vale só neste navegador, até fechar a aba (sessionStorage); não muda nada para o cliente.
const MASK_KEY = 'te-ocultar-desempenho';
const isMasked = () => { try { return sessionStorage.getItem(MASK_KEY) === '1'; } catch { return false; } };
const setMasked = (v) => { try { v ? sessionStorage.setItem(MASK_KEY, '1') : sessionStorage.removeItem(MASK_KEY); } catch { /* sem armazenamento */ } };
const HIDDEN = '•••';
const maskTick = (fmt) => (v) => (isMasked() ? HIDDEN : fmt(v));
const maskTooltip = { filter: () => !isMasked() };

// ---------------------------------------------------------------------
// Relatório gerado: o mesmo desenho na prévia, no portal do cliente e no PDF
// ---------------------------------------------------------------------
// Catálogo de métricas que podem aparecer no relatório (a ordem é a de exibição padrão)
export const METRICS = [
  { key: 'spend', label: 'Investimento' },
  { key: 'conversions', label: 'Resultados', hint: 'Contatos, compras e conversões' },
  { key: 'cpa', label: 'Custo por resultado' },
  { key: 'clicks', label: 'Cliques' },
  { key: 'impressions', label: 'Impressões' },
  { key: 'ctr', label: 'Taxa de cliques (CTR)' },
  { key: 'reach', label: 'Alcance', hint: 'Pessoas diferentes que viram os anúncios' },
  { key: 'cpc', label: 'Custo por clique' },
  { key: 'leads', label: 'Contatos (leads)' },
  { key: 'purchases', label: 'Compras' },
  { key: 'conversion_value', label: 'Valor em vendas' },
  { key: 'sessions', label: 'Visitas ao site' },
  { key: 'users', label: 'Pessoas no site' },
  { key: 'pageviews', label: 'Páginas vistas' },
];
const DEFAULT_OPTIONS = {
  metrics: ['spend', 'conversions', 'cpa', 'clicks', 'impressions', 'ctr', 'conversion_value', 'sessions', 'users'],
  labels: {},
  sections: { chart: true, channels: true, creatives: true },
};
export function reportOptions(data) {
  const o = data?.options || {};
  return {
    metrics: Array.isArray(o.metrics) ? o.metrics.filter((k) => METRICS.some((m) => m.key === k)) : [...DEFAULT_OPTIONS.metrics],
    labels: { ...(o.labels || {}) },
    sections: { ...DEFAULT_OPTIONS.sections, ...(o.sections || {}) },
  };
}

export function reportHTML(data, comment, clientNameText, optionsOverride) {
  const { esc } = ctx;
  if (!data) return '<p class="muted">Relatório sem dados.</p>';
  const o = optionsOverride || reportOptions(data);
  const t = data.totals || {};
  const p = t.prev || {};
  const ga = data.sources?.ga4;
  const kpi = (label, value, ch, hint = '') => `
    <div class="kpi"><span class="kpi-label">${esc(label)}</span><strong>${value}</strong>${ch || ''}${hint ? `<span class="kpi-hint">${esc(hint)}</span>` : ''}</div>`;
  const L = (k) => o.labels[k] || METRICS.find((m) => m.key === k)?.label || k;
  const H = (k) => METRICS.find((m) => m.key === k)?.hint || '';
  const CARD = {
    spend: () => kpi(L('spend'), brl(t.spend), change(t.spend, p.spend)),
    conversions: () => kpi(L('conversions'), dec(t.conversions, 0), change(t.conversions, p.conversions), H('conversions')),
    cpa: () => kpi(L('cpa'), t.conversions ? brl(t.cpa) : '—', change(t.cpa, p.cpa, true)),
    clicks: () => kpi(L('clicks'), int(t.clicks), change(t.clicks, p.clicks)),
    impressions: () => kpi(L('impressions'), int(t.impressions), change(t.impressions, p.impressions)),
    ctr: () => kpi(L('ctr'), dec(t.ctr) + '%', change(t.ctr, p.ctr)),
    reach: () => (t.reach ? kpi(L('reach'), int(t.reach), change(t.reach, p.reach), H('reach')) : ''),
    cpc: () => kpi(L('cpc'), brl(t.cpc), change(t.cpc, p.cpc, true)),
    leads: () => kpi(L('leads'), int(t.leads), change(t.leads, p.leads)),
    purchases: () => kpi(L('purchases'), int(t.purchases), change(t.purchases, p.purchases)),
    conversion_value: () => (t.conversion_value ? kpi(L('conversion_value'), brl(t.conversion_value), change(t.conversion_value, p.conversion_value), `Retorno: ${dec(t.roas)}x o investido`) : ''),
    sessions: () => (ga ? kpi(L('sessions'), int(ga.sessions), change(ga.sessions, ga.prev?.sessions)) : ''),
    users: () => (ga ? kpi(L('users'), int(ga.users), change(ga.users, ga.prev?.users)) : ''),
    pageviews: () => (ga ? kpi(L('pageviews'), int(ga.pageviews), change(ga.pageviews, ga.prev?.pageviews)) : ''),
  };
  const cards = o.metrics.map((k) => CARD[k]?.() || '').join('');
  const srcRows = ['meta', 'google_ads'].filter((s) => data.sources?.[s]).map((s) => {
    const x = data.sources[s];
    return `<tr><td>${SOURCE_LABEL[s]}</td><td>${brl(x.spend)}</td><td>${int(x.impressions)}</td><td>${int(x.clicks)}</td><td>${dec(x.ctr)}%</td><td>${brl(x.cpc)}</td><td>${dec(x.conversions, 0)}</td><td>${x.conversions ? brl(x.cpa) : '—'}</td></tr>`;
  }).join('');
  const creatives = (data.creatives || []).filter((c) => c.image || c.name);
  const creativesHTML = o.sections.creatives && creatives.length ? `
    <h3>Anúncios que mais trouxeram resultado</h3>
    <div class="creative-grid">
      ${creatives.map((c, i) => `
        <div class="creative-card">
          <div class="creative-img">${c.image ? `<img src="${esc(c.image)}" alt="Anúncio ${i + 1}" loading="lazy">` : '<span class="muted small">Sem imagem</span>'}<span class="creative-rank">${i + 1}º</span></div>
          <div class="creative-body">
            ${c.title ? `<strong>${esc(c.title)}</strong>` : ''}
            ${c.body ? `<p class="muted small">${esc(c.body.length > 140 ? c.body.slice(0, 140) + '…' : c.body)}</p>` : ''}
            <div class="creative-stats">
              ${c.results ? `<span><b>${int(c.results)}</b> resultado${c.results >= 2 ? 's' : ''}</span>` : ''}
              <span><b>${int(c.clicks)}</b> cliques</span>
              <span><b>${brl(c.spend)}</b> investidos</span>
            </div>
          </div>
        </div>`).join('')}
    </div>` : '';

  return `
    <div class="report-doc">
      <div class="report-head">
        <div>
          <span class="report-kicker">Relatório mensal</span>
          <h2>${esc(data.label)}</h2>
          ${clientNameText ? `<p class="muted">${esc(clientNameText)}</p>` : ''}
        </div>
        <div class="brand" data-logo-static><span class="name"><span class="t">True</span><span class="e">Elo</span></span></div>
      </div>
      ${data.has_data ? `
        ${cards ? `<div class="kpi-grid">${cards}</div><p class="muted small">Setas comparam com o mês anterior.</p>` : ''}
        ${o.sections.chart && data.daily?.length ? '<div class="chart-box"><canvas id="report-chart" height="120"></canvas></div>' : ''}
        ${o.sections.channels && srcRows ? `
          <h3>Resultados por canal</h3>
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>Canal</th><th>Investimento</th><th>Impressões</th><th>Cliques</th><th>CTR</th><th>Custo por clique</th><th>Resultados</th><th>Custo por resultado</th></tr></thead>
            <tbody>${srcRows}</tbody>
          </table></div>` : ''}
        ${creativesHTML}
      ` : '<div class="notice gold">Ainda não há números de campanhas para este mês. Assim que as contas de anúncio forem conectadas, eles aparecem aqui.</div>'}
      ${comment ? `<div class="report-comment"><span>Conclusão do mês</span><p>${esc(comment).replace(/\n/g, '<br>')}</p></div>` : ''}
      <p class="muted small report-foot">Gerado pelo Portal True Elo em ${ctx.fmtDate(data.generated_at)}.</p>
    </div>`;
}

function drawReportChart(data, canvasId = 'report-chart') {
  if (!data?.daily?.length) return;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  drawChart(canvas, {
    type: 'bar',
    data: {
      labels: data.daily.map((d) => shortDay(d.day)),
      datasets: [
        { type: 'bar', label: 'Investimento (R$)', data: data.daily.map((d) => d.spend), backgroundColor: 'rgba(79,195,223,.55)', borderRadius: 4, yAxisID: 'y' },
        { type: 'line', label: 'Resultados', data: data.daily.map((d) => d.conversions), borderColor: '#e0aa62', backgroundColor: '#e0aa62', tension: .35, pointRadius: 2, yAxisID: 'y1' },
      ],
    },
    options: {
      responsive: true, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { boxWidth: 12 } } },
      scales: { y: { beginAtZero: true, ticks: { callback: (v) => 'R$ ' + v } }, y1: { beginAtZero: true, position: 'right', grid: { drawOnChartArea: false } } },
    },
  });
}

const canManageReports = () => ctx.isStaff() && ctx.myLevel() >= 3;

// Publica (e envia por e-mail) um relatório gerado, depois de confirmar
async function publishReport(report) {
  const ok = await ctx.confirmModal({
    title: 'Publicar este relatório?',
    text: `O relatório de <b>${ctx.esc(report.data?.label || '')}</b> passa a aparecer no portal de <b>${ctx.esc(ctx.clientName(report.client_id))}</b>, e ele recebe um aviso por e-mail (se tiver ativado os avisos).`,
    confirmLabel: 'Publicar e enviar', kind: 'primary',
  });
  if (!ok) return false;
  try {
    const res = await ctx.callFunction('relatorio-mensal', { action: 'publicar', report_id: report.id, siteUrl: ctx.SITE_URL });
    ctx.toast(res.emailed ? 'Relatório publicado e enviado por e-mail.' : 'Relatório publicado no portal do cliente.');
    ctx.closeModal();
    ctx.go(ctx.state.section);
    return true;
  } catch (e) { ctx.toast(e.message, 'error'); return false; }
}

function staffBar(report, where) {
  const draft = report.status !== 'publicado';
  return `
    <div class="report-staff-bar no-print ${where}">
      <span class="badge ${draft ? 'badge-gold' : 'badge-ok'}">${draft ? 'Rascunho: o cliente ainda não vê' : 'Publicado'}</span>
      <div class="report-staff-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-report-edit>${ctx.icon('edit')} Editar</button>
        ${draft ? `<button type="button" class="btn btn-primary btn-sm" data-report-publish>Publicar e enviar</button>` : ''}
      </div>
    </div>`;
}

// Baixa o relatório como arquivo PDF (visual claro, pronto para imprimir ou enviar).
let pdfLib;
function loadPdfLib() {
  if (window.html2pdf) return Promise.resolve(window.html2pdf);
  if (pdfLib) return pdfLib;
  pdfLib = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'js/vendor/html2pdf.bundle.min.js';
    s.onload = () => resolve(window.html2pdf);
    s.onerror = () => { pdfLib = null; reject(new Error('Não foi possível carregar o gerador de PDF')); };
    document.head.appendChild(s);
  });
  return pdfLib;
}
async function downloadReportPDF(report, btn) {
  const doc = document.querySelector('#modal-card .report-doc');
  if (!doc) return;
  const label = (report.data?.label || 'Relatório').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-');
  const who = ctx.isStaff() ? ctx.clientName(report.client_id) : (ctx.state.profile?.name || '');
  const whoSlug = who.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const filename = `Relatorio-${label}${whoSlug ? '-' + whoSlug : ''}-True-Elo.pdf`;
  const original = btn.innerHTML;
  let holder = null;
  btn.disabled = true; btn.textContent = 'Gerando PDF…';
  try {
    const html2pdf = await loadPdfLib();
    // Cópia limpa do relatório, fora da janela que rola (o gráfico vira imagem)
    holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:718px;background:#fff;z-index:-1';
    const copy = doc.cloneNode(true);
    const srcCanvases = doc.querySelectorAll('canvas');
    copy.querySelectorAll('canvas').forEach((c, i) => {
      const img = document.createElement('img');
      try { img.src = srcCanvases[i].toDataURL('image/png'); } catch { /* sem gráfico */ }
      img.style.width = '100%';
      c.replaceWith(img);
    });
    copy.classList.add('pdf-mode');
    holder.appendChild(copy);
    document.body.appendChild(holder);
    await new Promise((r) => setTimeout(r, 80));
    await html2pdf().set({
      margin: [10, 10, 12, 10],
      filename,
      image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', scrollX: 0, scrollY: 0 },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
      pagebreak: { mode: ['css', 'legacy'], avoid: ['.kpi', '.chart-box', '.creative-grid', '.report-comment', 'tr', 'h3'] },
    }).from(copy).save();
    if (!ctx.isStaff()) ctx.track('ViewContent', { content_name: 'PDF do relatório', content_category: 'relatorio' });
  } catch (err) {
    console.error(err);
    ctx.toast('Não consegui gerar o PDF aqui. Vou abrir a opção de imprimir: escolha "Salvar como PDF".', 'error');
    window.print();
  } finally {
    holder?.remove();
    btn.disabled = false; btn.innerHTML = original;
  }
}

// Abre um relatório gerado (cliente ou equipe)
export function showGeneratedReport(report) {
  const { openModal, $, $$ } = ctx;
  const staff = canManageReports();
  openModal(`
    <div class="report-modal-actions no-print">
      <button type="button" class="btn btn-primary btn-sm" id="btn-print-report">${ctx.icon('download')} Baixar PDF</button>
      <button type="button" class="icon-btn" data-close aria-label="Fechar">✕</button>
    </div>
    ${staff ? staffBar(report, 'top') : ''}
    ${reportHTML(report.data, report.comment, ctx.isStaff() ? ctx.clientName(report.client_id) : '')}
    ${staff ? staffBar(report, 'bottom') : ''}`);
  $('#modal-card').classList.add('modal-wide');
  $('#btn-print-report').addEventListener('click', (e) => downloadReportPDF(report, e.currentTarget));
  if (staff) {
    $$('[data-report-edit]').forEach((b) => b.addEventListener('click', () => openReportEditor(report)));
    $$('[data-report-publish]').forEach((b) => b.addEventListener('click', () => publishReport(report)));
  }
  drawReportChart(report.data);
  if (!ctx.isStaff()) ctx.track('ViewContent', { content_name: report.title || 'Relatório mensal', content_category: 'relatorio' });
}

// Editor do relatório: métricas, nomes, seções e conclusão, com prévia ao vivo
export function openReportEditor(report) {
  const { openModal, $, $$, esc } = ctx;
  const data = report.data || {};
  const opts = reportOptions(data);
  let comment = report.comment ?? data.auto_conclusion ?? '';
  const draft = report.status !== 'publicado';
  const t = data.totals || {};
  const ga = data.sources?.ga4;
  const hasValue = {
    reach: !!t.reach, conversion_value: !!t.conversion_value, sessions: !!ga, users: !!ga, pageviews: !!ga,
  };
  // ordem: escolhidas primeiro (na ordem salva), depois as demais
  const ordered = [...opts.metrics, ...METRICS.map((m) => m.key).filter((k) => !opts.metrics.includes(k))];

  const metricRow = (k) => {
    const m = METRICS.find((x) => x.key === k);
    const on = opts.metrics.includes(k);
    const empty = k in hasValue && !hasValue[k];
    return `
      <li class="metric-row ${on ? 'on' : ''}" data-key="${k}">
        <label class="switch-line">
          <input type="checkbox" data-metric="${k}" ${on ? 'checked' : ''}>
          <span>${esc(m.label)}</span>
        </label>
        <input type="text" class="metric-label" data-label="${k}" value="${esc(opts.labels[k] || '')}" placeholder="Nome no relatório (opcional)" maxlength="40">
        ${empty ? '<span class="muted small">sem dados neste mês</span>' : ''}
        <span class="metric-move">
          <button type="button" class="icon-btn" data-up="${k}" aria-label="Subir">↑</button>
          <button type="button" class="icon-btn" data-down="${k}" aria-label="Descer">↓</button>
        </span>
      </li>`;
  };

  openModal(`
    <div class="report-modal-actions no-print">
      <h3 style="margin:0;flex:1">Editar relatório: ${esc(data.label || '')}</h3>
      <button type="button" class="icon-btn" data-close aria-label="Fechar">✕</button>
    </div>
    <p class="muted small">${esc(ctx.clientName(report.client_id))}. As mudanças aparecem na prévia ao lado. Nada muda para o cliente até você salvar${draft ? ' e publicar' : ''}.</p>
    <div class="report-editor">
      <div class="report-editor-controls">
        <h4>Números que aparecem</h4>
        <p class="muted small">Marque o que mostrar. Use as setas para mudar a ordem. Se quiser, troque o nome que o cliente vê.</p>
        <ul class="metric-list" id="metric-list">${ordered.map(metricRow).join('')}</ul>

        <h4>Partes do relatório</h4>
        <label class="switch-line"><input type="checkbox" data-section="chart" ${opts.sections.chart ? 'checked' : ''}><span>Gráfico dia a dia</span></label>
        <label class="switch-line"><input type="checkbox" data-section="channels" ${opts.sections.channels ? 'checked' : ''}><span>Tabela por canal</span></label>
        <label class="switch-line"><input type="checkbox" data-section="creatives" ${opts.sections.creatives ? 'checked' : ''}><span>Anúncios que mais trouxeram resultado ${(data.creatives || []).length ? `(${data.creatives.length})` : '<span class="muted small">(nenhum encontrado neste mês)</span>'}</span></label>

        <h4>Conclusão do mês</h4>
        <p class="muted small">Texto simples para o cliente entender o mês. Ele vai no portal e no e-mail.</p>
        <textarea id="ed-comment" rows="8" maxlength="6000">${esc(comment)}</textarea>
        <div class="row-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="ed-auto">Usar texto automático</button>
          <button type="button" class="btn btn-ghost btn-sm" id="ed-refresh" title="Busca de novo os números, os anúncios e a conclusão automática">Atualizar números</button>
        </div>

        <label class="switch-line ed-default"><input type="checkbox" id="ed-default"><span><b>Salvar estas escolhas como padrão deste cliente</b><br><span class="muted small">Os próximos relatórios dele já vêm assim.</span></span></label>
      </div>
      <div class="report-editor-preview" id="ed-preview"></div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" id="ed-cancel">Voltar sem salvar</button>
      <button type="button" class="btn ${draft ? 'btn-ghost' : 'btn-primary'}" id="ed-save">Salvar</button>
      ${draft ? '<button type="button" class="btn btn-primary" id="ed-publish">Salvar e publicar</button>' : ''}
    </div>`);
  $('#modal-card').classList.add('modal-wide');

  let current = data;
  const collect = () => {
    const metrics = $$('#metric-list .metric-row').map((li) => li.dataset.key).filter((k) => $(`[data-metric="${k}"]`).checked);
    const labels = {};
    $$('[data-label]').forEach((i) => { if (i.value.trim()) labels[i.dataset.label] = i.value.trim(); });
    const sections = {};
    $$('[data-section]').forEach((i) => { sections[i.dataset.section] = i.checked; });
    return { metrics, labels, sections };
  };
  let timer;
  const preview = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      $('#ed-preview').innerHTML = reportHTML(current, $('#ed-comment').value, ctx.clientName(report.client_id), collect());
      if (collect().sections.chart) drawReportChart(current);
    }, 120);
  };
  const list = $('#metric-list');
  list.addEventListener('change', (e) => {
    const k = e.target.dataset.metric;
    if (k) e.target.closest('.metric-row').classList.toggle('on', e.target.checked);
    preview();
  });
  list.addEventListener('input', preview);
  list.addEventListener('click', (e) => {
    const up = e.target.closest('[data-up]'), down = e.target.closest('[data-down]');
    if (!up && !down) return;
    const li = (up || down).closest('li');
    if (up && li.previousElementSibling) list.insertBefore(li, li.previousElementSibling);
    if (down && li.nextElementSibling) list.insertBefore(li.nextElementSibling, li);
    preview();
  });
  $$('[data-section]').forEach((i) => i.addEventListener('change', preview));
  $('#ed-comment').addEventListener('input', preview);
  $('#ed-auto').addEventListener('click', () => {
    if (!current.auto_conclusion) { ctx.toast('Ainda não há texto automático para este relatório. Clique em "Atualizar números".', 'error'); return; }
    $('#ed-comment').value = current.auto_conclusion; preview();
  });
  $('#ed-cancel').addEventListener('click', () => showGeneratedReport(report));

  const save = (publish, refresh = false) => ctx.callFunction('relatorio-mensal', {
    action: 'editar', report_id: report.id, comment: $('#ed-comment').value, options: collect(),
    save_default: $('#ed-default').checked, publish, refresh, siteUrl: ctx.SITE_URL,
  });
  $('#ed-refresh').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    try {
      const res = await save(false, true);
      current = res.data; report.data = res.data; report.comment = res.comment;
      ctx.toast('Números e anúncios atualizados.');
      preview();
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
  $('#ed-save').addEventListener('click', (e) => ctx.busy(e.currentTarget, async () => {
    try {
      const res = await save(false);
      ctx.toast($('#ed-default').checked ? 'Relatório salvo. Escolhas guardadas como padrão do cliente.' : 'Relatório salvo.');
      Object.assign(report, { data: res.data, comment: res.comment });
      ctx.go(ctx.state.section);
      showGeneratedReport(report);
    } catch (err) { ctx.toast(err.message, 'error'); }
  }));
  $('#ed-publish')?.addEventListener('click', async () => {
    // a confirmação troca o conteúdo da janela: guarda as escolhas antes
    const snap = { comment: $('#ed-comment').value, options: collect(), save_default: $('#ed-default').checked };
    const ok = await ctx.confirmModal({
      title: 'Salvar e publicar?',
      text: `O relatório passa a aparecer no portal de <b>${esc(ctx.clientName(report.client_id))}</b>, e ele recebe um aviso por e-mail (se tiver ativado os avisos).`,
      confirmLabel: 'Publicar e enviar', kind: 'primary',
    });
    if (!ok) {
      openReportEditor({ ...report, comment: snap.comment, data: { ...current, options: snap.options } });
      return;
    }
    try {
      const res = await ctx.callFunction('relatorio-mensal', {
        action: 'editar', report_id: report.id, ...snap, publish: true, siteUrl: ctx.SITE_URL,
      });
      ctx.toast(res.emailed ? 'Relatório publicado e enviado por e-mail.' : 'Relatório publicado no portal do cliente.');
      ctx.closeModal();
      ctx.go(ctx.state.section);
    } catch (err) { ctx.toast(err.message, 'error'); }
  });
  preview();
}

// ---------------------------------------------------------------------
// DESEMPENHO (dashboard)
// ---------------------------------------------------------------------
const PERIODS = [
  { id: '7', label: 'Últimos 7 dias' },
  { id: '30', label: 'Últimos 30 dias' },
  { id: '90', label: 'Últimos 90 dias' },
  { id: 'mes', label: 'Este mês' },
  { id: 'mes-anterior', label: 'Mês passado' },
];
function periodRange(id) {
  const today = isoDay(new Date());
  if (id === 'mes') { const s = today.slice(0, 8) + '01'; return { start: s, end: today }; }
  if (id === 'mes-anterior') {
    const d = new Date(); d.setDate(0);
    const end = isoDay(d); return { start: end.slice(0, 8) + '01', end };
  }
  const n = parseInt(id, 10);
  return { start: addDays(today, -(n - 1)), end: today };
}

export async function renderPerformance(el) {
  const { $, esc, isStaff, loadClients, clientSelect, sb, state } = ctx;
  const canMask = !state.preview && ctx.myLevel() >= 5;
  el.innerHTML = `
    <div class="page-head">
      <div><h1>Desempenho</h1><p class="muted">${esc(isStaff() ? 'Resultados das campanhas dos clientes.' : ctx.withName('Acompanhe os resultados das suas campanhas.'))}</p></div>
      ${canMask ? `<button type="button" class="mask-toggle" id="perf-mask" aria-pressed="false"></button>` : ''}
    </div>
    <div class="toolbar">
      <span id="perf-client-wrap"></span>
      <select id="perf-period" aria-label="Período">${PERIODS.map((p) => `<option value="${p.id}"${p.id === '30' ? ' selected' : ''}>${p.label}</option>`).join('')}</select>
    </div>
    <div id="perf-body">${'<div class="card empty"><div class="spinner" style="margin:0 auto"></div></div>'}</div>`;

  let clientId = state.profile.id;
  if (isStaff()) {
    await loadClients().catch(() => {});
    const { data: withData } = await sb.from('client_marketing').select('client_id');
    const first = (withData || [])[0]?.client_id || state.clients?.[0]?.id || '';
    $('#perf-client-wrap', el).innerHTML = clientSelect('perf-client', { selected: first, placeholder: 'Selecione um cliente' });
    clientId = first;
    $('#perf-client', el).addEventListener('change', (e) => { clientId = e.target.value; draw(); });
  }
  $('#perf-period', el).addEventListener('change', draw);
  const applyMask = () => {
    const on = canMask && isMasked();
    el.classList.toggle('perf-masked', on);
    const b = $('#perf-mask', el);
    if (b) {
      b.innerHTML = ctx.icon(on ? 'eyeOff' : 'eye');
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Mostrar os números' : 'Ocultar os números (para apresentar o portal)';
      b.setAttribute('aria-label', b.title);
    }
    ['perf-chart', 'perf-ga'].forEach((id) => charts.get(id)?.update('none'));
  };
  if (canMask) {
    $('#perf-mask', el).addEventListener('click', () => { setMasked(!isMasked()); applyMask(); });
  } else if (isMasked()) setMasked(false);
  applyMask();
  draw();

  async function draw() {
    const box = $('#perf-body', el);
    if (!clientId) { box.innerHTML = ctx.emptyCard('chart', 'Selecione um cliente para ver o desempenho.'); return; }
    box.innerHTML = '<div class="card empty"><div class="spinner" style="margin:0 auto"></div></div>';
    const { start, end } = periodRange($('#perf-period', el).value);
    const len = daysBetween(start, end);
    const prevStart = addDays(start, -len), prevEnd = addDays(start, -1);
    const { data, error } = await sb.from('campaign_metrics_daily').select('*')
      .eq('client_id', clientId).gte('day', prevStart).lte('day', end).order('day');
    if (error) { box.innerHTML = ctx.emptyCard('chart', 'Não foi possível carregar os números.'); return; }
    const rows = data || [];
    const cur = rows.filter((r) => r.day >= start);
    const prev = rows.filter((r) => r.day <= prevEnd);
    if (!cur.length) {
      box.innerHTML = ctx.emptyCard('chart', isStaff()
        ? 'Ainda não há números para este cliente no período. Confira as contas em "Contas de anúncio" e clique em Sincronizar.'
        : 'Os números das suas campanhas aparecem aqui assim que a True Elo conectar suas contas de anúncio.');
      return;
    }
    const ads = (l) => l.filter((r) => r.source !== 'ga4');
    const t = sum(ads(cur)), p = sum(ads(prev));
    const gaCur = cur.filter((r) => r.source === 'ga4'), gaPrev = prev.filter((r) => r.source === 'ga4');
    const g = sum(gaCur), gp = sum(gaPrev);
    const hasAds = ads(cur).length > 0;
    const kpi = (label, value, ch, hint = '') => `<div class="card kpi"><span class="kpi-label">${label}</span><strong>${value}</strong>${ch || ''}${hint ? `<span class="kpi-hint">${hint}</span>` : ''}</div>`;

    const bySource = ['meta', 'google_ads'].map((s) => ({ s, t: sum(cur.filter((r) => r.source === s)) })).filter((x) => x.t.spend || x.t.impressions);
    const days = [];
    for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
    const daily = days.map((d) => {
      const r = cur.filter((x) => x.day === d);
      const a = sum(r.filter((x) => x.source !== 'ga4'));
      return { day: d, spend: a.spend, conv: a.conversions, clicks: a.clicks, sessions: sum(r.filter((x) => x.source === 'ga4')).sessions };
    });
    const last = rows.reduce((m, r) => (r.synced_at > m ? r.synced_at : m), '');

    box.innerHTML = `
      ${hasAds ? `<div class="kpi-grid">
        ${kpi('Investimento', brl(t.spend), change(t.spend, p.spend))}
        ${kpi('Resultados', dec(t.conversions, 0), change(t.conversions, p.conversions), 'Contatos, compras e conversões')}
        ${kpi('Custo por resultado', t.conversions ? brl(t.cpa) : '—', change(t.cpa, p.cpa, true))}
        ${kpi('Cliques', int(t.clicks), change(t.clicks, p.clicks))}
        ${kpi('Impressões', int(t.impressions), change(t.impressions, p.impressions))}
        ${kpi('Taxa de cliques (CTR)', dec(t.ctr) + '%', change(t.ctr, p.ctr))}
        ${t.reach ? kpi('Alcance (Meta)', int(t.reach), change(t.reach, p.reach), 'Pessoas diferentes que viram') : ''}
        ${t.conversion_value ? kpi('Valor em vendas', brl(t.conversion_value), change(t.conversion_value, p.conversion_value), `<span class="mask-num">Retorno: ${dec(t.roas)}x o investido</span>`) : ''}
      </div>` : ''}
      ${gaCur.length ? `<div class="kpi-grid" style="margin-top:14px">
        ${kpi('Visitas ao site', int(g.sessions), change(g.sessions, gp.sessions))}
        ${kpi('Pessoas no site', int(g.users), change(g.users, gp.users))}
        ${kpi('Páginas vistas', int(g.pageviews), change(g.pageviews, gp.pageviews))}
        ${kpi('Ações importantes no site', dec(g.conversions, 0), change(g.conversions, gp.conversions), 'Eventos-chave do Analytics')}
      </div>` : ''}
      <p class="muted small" style="margin:10px 0 18px">Setas comparam com o período anterior de mesmo tamanho. Atualizado em ${ctx.fmtDateTime(last)}.</p>
      ${hasAds ? '<div class="card chart-card"><h3>Investimento e resultados por dia</h3><canvas id="perf-chart" height="110"></canvas></div>' : ''}
      ${gaCur.length ? '<div class="card chart-card"><h3>Visitas ao site por dia</h3><canvas id="perf-ga" height="90"></canvas></div>' : ''}
      ${bySource.length ? `<div class="card"><h3>Por canal</h3><div class="table-wrap"><table class="data-table">
        <thead><tr><th>Canal</th><th>Investimento</th><th>Impressões</th><th>Cliques</th><th>CTR</th><th>Custo por clique</th><th>Resultados</th><th>Custo por resultado</th></tr></thead>
        <tbody>${bySource.map(({ s, t: x }) => `<tr><td>${SOURCE_LABEL[s]}</td><td>${brl(x.spend)}</td><td>${int(x.impressions)}</td><td>${int(x.clicks)}</td><td>${dec(x.ctr)}%</td><td>${brl(x.cpc)}</td><td>${dec(x.conversions, 0)}</td><td>${x.conversions ? brl(x.cpa) : '—'}</td></tr>`).join('')}</tbody>
      </table></div></div>` : ''}`;

    if (hasAds) drawChart(document.getElementById('perf-chart'), {
      type: 'bar',
      data: {
        labels: daily.map((d) => shortDay(d.day)),
        datasets: [
          { type: 'bar', label: 'Investimento (R$)', data: daily.map((d) => d.spend), backgroundColor: 'rgba(79,195,223,.55)', borderRadius: 4, yAxisID: 'y' },
          { type: 'line', label: 'Resultados', data: daily.map((d) => d.conv), borderColor: '#e0aa62', backgroundColor: '#e0aa62', tension: .35, pointRadius: 2, yAxisID: 'y1' },
        ],
      },
      options: {
        responsive: true, interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: maskTooltip },
        scales: { y: { beginAtZero: true, ticks: { callback: maskTick((v) => 'R$ ' + v) } }, y1: { beginAtZero: true, position: 'right', grid: { drawOnChartArea: false }, ticks: { callback: maskTick((v) => v) } } },
      },
    });
    if (gaCur.length) drawChart(document.getElementById('perf-ga'), {
      type: 'line',
      data: { labels: daily.map((d) => shortDay(d.day)), datasets: [{ label: 'Visitas', data: daily.map((d) => d.sessions), borderColor: '#4fc3df', backgroundColor: 'rgba(79,195,223,.15)', fill: true, tension: .35, pointRadius: 0 }] },
      options: { responsive: true, plugins: { legend: { display: false }, tooltip: maskTooltip }, scales: { y: { beginAtZero: true, ticks: { callback: maskTick((v) => v) } } } },
    });
  }
}

// ---------------------------------------------------------------------
// RELATÓRIO MENSAL (equipe: Editor para cima)
// ---------------------------------------------------------------------
export async function renderMonthlyReport(el) {
  const { $, $$, esc, loadClients, clientSelect, sb, toast, busy, callFunction, confirmModal } = ctx;
  await loadClients(true).catch(() => toast('Não foi possível carregar os clientes.', 'error'));
  el.innerHTML = `
    <div class="page-head"><div><h1>Relatório mensal</h1><p class="muted">No dia 1 de cada mês, o portal já deixa pronto o relatório do mês anterior de cada cliente. Clique em <strong>Visualizar</strong>, revise, edite se quiser e publique.</p></div></div>
    <div class="toolbar"><select id="rm-filter"><option value="">Todos</option><option value="rascunho" selected>Para revisar (rascunhos)</option><option value="publicado">Publicados</option></select></div>
    <div id="rm-list" class="list"></div>
    <details class="card rm-manual" style="margin-top:26px">
      <summary><strong>Gerar um relatório manualmente</strong> <span class="muted small">(para outro mês ou um cliente que ainda não tem)</span></summary>
      <div class="report-builder" style="margin-top:14px">
        <form class="card form" id="rm-form" novalidate>
          <label>Cliente${clientSelect('rm-client')}</label>
          <label>Mês do relatório<input type="month" id="rm-month" value="${prevMonthStr()}" required></label>
          <label>Conclusão do mês (deixe em branco para usar o texto automático)
            <textarea id="rm-comment" rows="5" maxlength="4000" placeholder="Texto simples para o cliente entender como foi o mês."></textarea>
          </label>
          <div class="btn-row">
            <button type="button" class="btn btn-ghost" id="rm-preview">${ctx.icon('chart')} Pré-visualizar</button>
            <button type="button" class="btn btn-gold" id="rm-draft">Gerar rascunho</button>
          </div>
          <p class="muted small" style="margin:0">O rascunho entra na lista acima. De lá você visualiza, edita e publica. O cliente só vê depois que você publica.</p>
        </form>
        <div id="rm-preview-box" class="card report-preview"><p class="muted center" style="margin:40px 0">Escolha o cliente e o mês e clique em <strong>Pré-visualizar</strong>.</p></div>
      </div>
    </details>`;

  const form = () => ({ client_id: $('#rm-client', el).value, month: $('#rm-month', el).value, comment: $('#rm-comment', el).value.trim() });
  const valid = (f) => {
    if (!f.client_id) { toast('Selecione um cliente.', 'error'); return false; }
    if (!/^\d{4}-\d{2}$/.test(f.month)) { toast('Escolha o mês.', 'error'); return false; }
    return true;
  };
  const preview = async () => {
    const f = form(); if (!valid(f)) return;
    const box = $('#rm-preview-box', el);
    box.innerHTML = '<div class="spinner" style="margin:40px auto"></div>';
    try {
      const res = await callFunction('relatorio-mensal', { action: 'preview', client_id: f.client_id, month: f.month, siteUrl: ctx.SITE_URL });
      box.innerHTML = reportHTML(res.data, f.comment || res.data.auto_conclusion, ctx.clientName(f.client_id));
      drawReportChart(res.data);
    } catch (err) { box.innerHTML = `<p class="muted center">${esc(err.message)}</p>`; }
  };
  const save = async (btn) => {
    const f = form(); if (!valid(f)) return;
    await busy(btn, async () => {
      try {
        await callFunction('relatorio-mensal', { action: 'salvar', publish: false, ...f, comment: f.comment || null, siteUrl: ctx.SITE_URL });
        toast('Rascunho gerado. Ele está na lista acima.');
        $('#rm-filter', el).value = 'rascunho';
        await loadList();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (err) { toast(err.message, 'error'); }
    });
  };

  $('#rm-preview', el).addEventListener('click', preview);
  $('#rm-draft', el).addEventListener('click', (e) => save(e.currentTarget));
  $('#rm-form', el).addEventListener('submit', (e) => e.preventDefault());
  $('#rm-filter', el).addEventListener('change', loadList);

  async function loadList() {
    const box = $('#rm-list', el);
    let q = sb.from('reports').select('id, client_id, title, status, period_month, comment, data, emailed_at, created_at').eq('kind', 'gerado').order('period_month', { ascending: false }).limit(100);
    const f = $('#rm-filter', el).value;
    if (f) q = q.eq('status', f);
    const { data, error } = await q;
    if (error) { box.innerHTML = ctx.emptyCard('chart', 'Não foi possível carregar os relatórios.'); return; }
    if (!data?.length) {
      box.innerHTML = ctx.emptyCard('chart', f === 'rascunho' ? 'Nenhum relatório esperando revisão. Tudo publicado!' : 'Nenhum relatório gerado ainda.');
      return;
    }
    box.innerHTML = data.map((r, i) => `
      <div class="card row">
        <div class="stat-icon gold sm">${ctx.icon('chart')}</div>
        <div class="row-main">
          <h4>${esc(ctx.clientName(r.client_id))} · ${esc(r.data?.label || r.title)}</h4>
          <p><span class="badge ${r.status === 'publicado' ? 'badge-ok' : 'badge-gold'}">${r.status === 'publicado' ? 'Publicado' : 'Rascunho: revise e publique'}</span>
            ${r.emailed_at ? ` · e-mail enviado em ${ctx.fmtDate(r.emailed_at)}` : ''}</p>
        </div>
        <div class="row-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-edit="${i}">${ctx.icon('edit')} Editar</button>
          <button type="button" class="btn btn-primary btn-sm" data-open="${i}">Visualizar</button>
        </div>
      </div>`).join('');
    $$('[data-open]', box).forEach((b) => b.addEventListener('click', () => showGeneratedReport(data[+b.dataset.open])));
    $$('[data-edit]', box).forEach((b) => b.addEventListener('click', () => openReportEditor(data[+b.dataset.edit])));
  }
  loadList();
}

// ---------------------------------------------------------------------
// CONTAS DE ANÚNCIO DOS CLIENTES (Moderador para cima)
// ---------------------------------------------------------------------
export async function renderClientAccounts(el) {
  const { $, $$, esc, loadClients, sb, toast, busy, callFunction } = ctx;
  await loadClients(true).catch(() => {});
  el.innerHTML = `
    <div class="page-head">
      <div><h1>Contas de anúncio</h1><p class="muted">Diga ao portal quais contas são de cada cliente. Os números aparecem em Desempenho e nos relatórios.</p></div>
      <button type="button" class="btn btn-primary" id="ca-sync-all">${ctx.icon('refresh')} Sincronizar todos</button>
    </div>
    <div class="notice gold" style="margin-bottom:18px">Onde achar cada número: <strong>Meta</strong>: Gerenciador de Anúncios, no topo (começa com "act_" ou só números). <strong>Pixel</strong>: Gerenciador de Eventos. <strong>Google Ads</strong>: canto superior direito (formato 123-456-7890). <strong>Analytics</strong>: Administrador → Detalhes da propriedade (ID da propriedade, só números).</div>
    <div id="ca-list" class="list"></div>
    <div id="ca-runs"></div>`;

  const { data: accounts } = await sb.from('client_marketing').select('*');
  const byClient = Object.fromEntries((accounts || []).map((a) => [a.client_id, a]));
  const clients = ctx.state.clients || [];
  const box = $('#ca-list', el);
  if (!clients.length) { box.innerHTML = ctx.emptyCard('users', 'Nenhum cliente cadastrado ainda.'); return; }

  box.innerHTML = clients.map((c) => {
    const a = byClient[c.id] || {};
    const f = (key, label, ph) => `<label>${label}<input data-k="${key}" value="${esc(a[key] || '')}" placeholder="${ph}"></label>`;
    return `
      <form class="card form account-card" data-client="${c.id}" novalidate>
        <div class="row" style="padding:0"><div class="row-main"><h4>${esc(c.name || c.email)}</h4><p>${esc(c.email)}</p></div></div>
        <div class="grid grid-3 compact">
          ${f('meta_ad_account_id', 'Conta de anúncio Meta', 'act_1234567890')}
          ${f('meta_pixel_id', 'Pixel do cliente (Meta)', '1234567890123456')}
          ${f('google_ads_customer_id', 'Conta Google Ads', '123-456-7890')}
          ${f('ga4_property_id', 'Propriedade Google Analytics', '345678901')}
          ${f('website', 'Site do cliente', 'https://www.cliente.com.br')}
        </div>
        <div class="btn-row">
          <button type="submit" class="btn btn-primary btn-sm">Salvar</button>
          <button type="button" class="btn btn-ghost btn-sm" data-sync>${ctx.icon('refresh')} Sincronizar (90 dias)</button>
        </div>
      </form>`;
  }).join('');

  $$('form[data-client]', box).forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const row = { client_id: form.dataset.client, updated_at: new Date().toISOString() };
      $$('[data-k]', form).forEach((i) => { row[i.dataset.k] = i.value.trim() || null; });
      if (row.website && !/^https?:\/\//i.test(row.website)) row.website = 'https://' + row.website;
      await busy(form.querySelector('[type=submit]'), async () => {
        const { error } = await sb.from('client_marketing').upsert(row, { onConflict: 'client_id' });
        if (error) { toast('Não foi possível salvar.', 'error'); return; }
        toast('Contas salvas!');
      });
    });
    form.querySelector('[data-sync]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try {
        const res = await callFunction('marketing-sync', { client_id: form.dataset.client, days: 90 });
        const s = res.clients?.[form.dataset.client] || {};
        const parts = Object.entries(s).map(([k, v]) => `${SOURCE_LABEL[k] || k}: ${v}`);
        toast(parts.length ? parts.join(' · ') : 'Nenhuma conta preenchida para este cliente.', res.ok ? 'ok' : 'error');
        loadRuns();
      } catch (err) { toast(err.message, 'error'); }
    }));
  });

  $('#ca-sync-all', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const res = await callFunction('marketing-sync', { days: 30 });
      toast(res.ok ? 'Sincronização concluída!' : 'Sincronização concluída com avisos. Veja abaixo.', res.ok ? 'ok' : 'info');
      loadRuns();
    } catch (err) { toast(err.message, 'error'); }
  }));

  async function loadRuns() {
    const { data } = await sb.from('sync_runs').select('*').order('started_at', { ascending: false }).limit(5);
    const runs = $('#ca-runs', el);
    if (!data?.length) { runs.innerHTML = ''; return; }
    runs.innerHTML = `<h3 style="margin-top:26px">Últimas sincronizações</h3><div class="list">${data.map((r) => {
      const lines = Object.entries(r.summary?.clients || {}).flatMap(([cid, s]) =>
        Object.entries(s).map(([k, v]) => `<li><strong>${esc(ctx.clientName(cid))}</strong> · ${SOURCE_LABEL[k] || k}: ${esc(v)}</li>`));
      return `<div class="card"><p style="margin:0 0 6px"><span class="badge ${r.ok ? 'admin' : r.ok === false ? 'owner' : ''}">${r.ok ? 'Tudo certo' : r.ok === false ? 'Com avisos' : 'Em andamento'}</span>
        <span class="muted small"> ${ctx.fmtDateTime(r.started_at)} · ${r.trigger === 'agendado' ? 'automática' : 'manual'}</span></p>
        ${lines.length ? `<ul class="sync-lines">${lines.join('')}</ul>` : '<p class="muted small" style="margin:0">Nenhuma conta de cliente preenchida ainda.</p>'}</div>`;
    }).join('')}</div>`;
  }
  loadRuns();
}

// ---------------------------------------------------------------------
// INTEGRAÇÕES (somente Proprietário)
// ---------------------------------------------------------------------
const PUBLIC_FIELDS = [
  { key: 'int_meta_pixel_id', label: 'ID do Pixel da Meta (da True Elo)', ph: '1234567890123456', help: 'Gerenciador de Eventos da Meta → Fontes de dados → seu Pixel.' },
  { key: 'int_meta_test_event_code', label: 'Código de teste de eventos (opcional)', ph: 'TEST12345', help: 'Use só enquanto testa no Gerenciador de Eventos → Testar eventos. Depois apague.' },
  { key: 'int_ga4_measurement_id', label: 'ID de medição do Google Analytics 4', ph: 'G-XXXXXXXXXX', help: 'Analytics → Administrador → Fluxos de dados → seu site.' },
  { key: 'int_gads_conversion_id', label: 'ID do Google Ads', ph: 'AW-123456789', help: 'Google Ads → Metas → Conversões → Configurar a tag.' },
  { key: 'int_gads_lead_label', label: 'Rótulo da conversão "pediu extensão"', ph: 'AbCdEfGhIjk', help: 'Parte depois da barra em "AW-123456789/AbCdEfGhIjk".' },
];
const SECRET_FIELDS = [
  { key: 'meta_capi_token', label: 'Token da API de Conversões (Meta)', help: 'Gerenciador de Eventos → seu Pixel → Configurações → API de Conversões → Gerar token de acesso.' },
  { key: 'meta_api_token', label: 'Token de acesso da Meta para ler as campanhas', help: 'Configurações do Negócio → Usuários do sistema → Gerar token (permissões ads_read e business_management).' },
  { key: 'google_client_id', label: 'Google: Client ID (OAuth)', help: 'Google Cloud → APIs e serviços → Credenciais → ID do cliente OAuth.' },
  { key: 'google_client_secret', label: 'Google: Client Secret (OAuth)', help: 'Mesma tela do Client ID.' },
  { key: 'google_developer_token', label: 'Google Ads: Developer token (opcional)', help: 'Não é mais exigido: desde 09/09/2026 o acesso à API do Google Ads é liberado no próprio projeto do Google Cloud (Google Ads API → Visão geral → nível de acesso). Só preencha se tiver um token antigo.' },
  { key: 'google_login_customer_id', label: 'Google Ads: ID da conta de administrador (MCC)', help: 'Número da conta de administrador da True Elo, formato 123-456-7890 (a da True Elo é 928-057-9742).' },
];
const ADVANCED_FIELDS = [
  { key: 'int_meta_api_version', label: 'Versão da API da Meta', ph: 'v23.0' },
  { key: 'int_google_ads_api_version', label: 'Versão da API do Google Ads', ph: 'v26' },
];

export async function renderIntegrations(el) {
  const { $, $$, esc, sb, toast, busy, callFunction } = ctx;
  const redirectUri = new URL('oauth/google.html', location.href.split('#')[0]).href;

  const [{ data: settingsRows }, { data: status }] = await Promise.all([
    sb.from('settings').select('key, value').like('key', 'int_%'),
    sb.rpc('integration_status'),
  ]);
  const settings = Object.fromEntries((settingsRows || []).map((r) => [r.key, r.value || '']));
  const st = Object.fromEntries((status || []).map((s) => [s.key, s.updated_at]));
  const googleConnected = !!st.google_refresh_token;

  const pub = (f) => `<label>${f.label}<input data-pub="${f.key}" value="${esc(settings[f.key] || '')}" placeholder="${f.ph || ''}"><span class="field-help">${f.help || ''}</span></label>`;
  const sec = (f) => `
    <div class="secret-field">
      <label>${f.label}
        <input type="password" data-sec="${f.key}" autocomplete="off" placeholder="${st[f.key] ? '•••••••• (já configurado, cole um novo para trocar)' : 'Cole aqui'}">
        <span class="field-help">${f.help}</span>
      </label>
      <div class="secret-status">${st[f.key] ? `<span class="badge admin">Configurado em ${ctx.fmtDate(st[f.key])}</span> <button type="button" class="btn-link" data-remove="${f.key}">Remover</button>` : '<span class="badge">Não configurado</span>'}</div>
    </div>`;

  el.innerHTML = `
    <div class="page-head"><div><h1>Integrações</h1><p class="muted">Conecte o portal à Meta e ao Google. Só o Administrador Proprietário vê esta tela.</p></div></div>

    <form class="card form" id="int-public" novalidate>
      <h3>1. Medição do portal (Pixel, API de Conversões e tags do Google)</h3>
      <p class="muted small" style="margin:0">Mede o que os clientes fazem no portal (entrar, ver relatórios, pedir extensão) para melhorar as campanhas da própria True Elo. Só funciona para quem aceitar os cookies.</p>
      ${PUBLIC_FIELDS.map(pub).join('')}
      <div><button type="submit" class="btn btn-primary">Salvar medição</button></div>
    </form>

    <form class="card form" id="int-secrets" novalidate>
      <h3>2. Chaves secretas</h3>
      <p class="muted small" style="margin:0">Ficam trancadas no servidor. Depois de salvas, ninguém consegue ver de novo, nem você. Para trocar, é só colar uma nova.</p>
      ${SECRET_FIELDS.map(sec).join('')}
      <div><button type="submit" class="btn btn-primary">Salvar chaves</button></div>
    </form>

    <div class="card form">
      <h3>3. Conexão com o Google (Google Ads e Analytics)</h3>
      <p class="muted small" style="margin:0">Depois de salvar o Client ID e o Client Secret, clique em conectar e autorize com a conta Google que acessa as contas dos clientes.</p>
      <p style="margin:0">Situação: ${googleConnected ? `<span class="badge admin">Conectado em ${ctx.fmtDate(st.google_refresh_token)}</span>` : '<span class="badge">Não conectado</span>'}</p>
      <label>URI de redirecionamento (cole no Google Cloud, em "URIs de redirecionamento autorizados")
        <div class="copy-row"><input readonly value="${redirectUri}" id="int-redirect"><button type="button" class="btn btn-ghost btn-sm" id="int-copy">Copiar</button></div>
      </label>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" id="int-google-connect">${googleConnected ? 'Reconectar Google' : 'Conectar Google'}</button>
        ${googleConnected ? '<button type="button" class="btn btn-ghost" id="int-google-disconnect" style="color:var(--danger)">Desconectar</button>' : ''}
      </div>
    </div>

    <details class="card form">
      <summary><strong>Avançado: versões das APIs</strong> <span class="muted small">(só mexa se as plataformas pedirem atualização)</span></summary>
      <form id="int-advanced" class="form" style="margin-top:14px" novalidate>
        ${ADVANCED_FIELDS.map(pub).join('')}
        <div><button type="submit" class="btn btn-ghost">Salvar versões</button></div>
      </form>
    </details>`;

  const savePublic = async (form, btn) => {
    const rows = $$('[data-pub]', form).map((i) => ({ key: i.dataset.pub, value: i.value.trim(), updated_at: new Date().toISOString() }));
    await busy(btn, async () => {
      const toDelete = rows.filter((r) => !r.value).map((r) => r.key);
      const toSave = rows.filter((r) => r.value);
      if (toSave.length) { const { error } = await sb.from('settings').upsert(toSave); if (error) { toast('Não foi possível salvar.', 'error'); return; } }
      if (toDelete.length) await sb.from('settings').delete().in('key', toDelete);
      toast('Salvo! As tags passam a valer na próxima vez que o portal for aberto.');
    });
  };
  $('#int-public', el).addEventListener('submit', (e) => { e.preventDefault(); savePublic(e.currentTarget, e.currentTarget.querySelector('[type=submit]')); });
  $('#int-advanced', el).addEventListener('submit', (e) => { e.preventDefault(); savePublic(e.currentTarget, e.currentTarget.querySelector('[type=submit]')); });

  $('#int-secrets', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const filled = $$('[data-sec]', e.currentTarget).filter((i) => i.value.trim());
    if (!filled.length) { toast('Cole pelo menos uma chave.', 'error'); return; }
    await busy(e.currentTarget.querySelector('[type=submit]'), async () => {
      for (const i of filled) {
        const { error } = await sb.rpc('set_integration_secret', { secret_key: i.dataset.sec, secret_value: i.value.trim() });
        if (error) { toast('Não foi possível salvar uma das chaves.', 'error'); return; }
      }
      toast('Chaves salvas com segurança!');
      renderIntegrations(el);
    });
  });
  $$('[data-remove]', el).forEach((b) => b.addEventListener('click', async () => {
    const ok = await ctx.confirmModal({ title: 'Remover chave?', text: 'A integração que usa esta chave deixa de funcionar até você colar uma nova.', confirmLabel: 'Remover' });
    if (!ok) return;
    const { error } = await sb.rpc('set_integration_secret', { secret_key: b.dataset.remove, secret_value: '' });
    if (error) { toast('Não foi possível remover.', 'error'); return; }
    toast('Chave removida.');
    renderIntegrations(el);
  }));

  $('#int-copy', el).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(redirectUri); toast('Copiado!'); }
    catch { $('#int-redirect', el).select(); toast('Selecione e copie com Ctrl+C.', 'info'); }
  });
  $('#int-google-connect', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const res = await callFunction('google-oauth', { action: 'start', siteUrl: ctx.SITE_URL });
      window.location.href = res.url;
    } catch (err) { toast(err.message, 'error'); }
  }));
  $('#int-google-disconnect', el)?.addEventListener('click', async () => {
    const ok = await ctx.confirmModal({ title: 'Desconectar o Google?', text: 'O portal para de buscar os números do Google Ads e do Analytics até você conectar de novo.', confirmLabel: 'Desconectar' });
    if (!ok) return;
    try { await callFunction('google-oauth', { action: 'disconnect' }); toast('Google desconectado.'); renderIntegrations(el); }
    catch (err) { toast(err.message, 'error'); }
  });
}
