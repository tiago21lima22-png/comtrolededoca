// ════════════════════════════════════════════════════════
// app.js
// Lógica principal do painel: formulário, histórico (Firestore),
// dashboard, meta editável, exportação CSV/PDF e utilitários.
// ════════════════════════════════════════════════════════

import { auth, db } from "./firebase-config.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  doc,
  addDoc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

/* ──────────────────────────────────────────────────────
   ESTADO EM MEMÓRIA
   `reportsCache` é mantido sincronizado pelo listener do
   Firestore (onSnapshot) — qualquer colega que gerar ou
   apagar um relatório atualiza essa lista para todos.
   ────────────────────────────────────────────────────── */
let reportsCache = [];
const metaAtual = 99; // meta fixa de OOT/SLA usada em todos os cálculos de status
let unsubscribeReports = null;
let chartInst = null;

const REPORTS_COLLECTION = 'relatorios';

/* ──────────────────────────────────────────────────────
   TOAST
   ────────────────────────────────────────────────────── */
function showToast(message, type = 'success') {
  const icons = { success: 'circle-check', error: 'circle-x', warning: 'alert-triangle', info: 'info-circle' };
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <div class="toast-icon"><i class="ti ti-${icons[type] || 'info-circle'}"></i></div>
    <div class="toast-message">${message}</div>
    <button class="toast-close" aria-label="Fechar"><i class="ti ti-x"></i></button>`;
  toast.querySelector('.toast-close').addEventListener('click', () => toast.remove());
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

/* ──────────────────────────────────────────────────────
   MODAL DE CONFIRMAÇÃO
   ────────────────────────────────────────────────────── */
const modalOverlay  = document.getElementById('confirm-modal');
const modalTitleEl  = document.getElementById('modal-title-el');
const modalMsgEl    = document.getElementById('modal-message-el');
const modalCancelBtn  = document.getElementById('modal-cancel-btn');
const modalConfirmBtn = document.getElementById('modal-confirm-btn');
let modalCallback = null;

function abrirModalConfirmacao(titulo, mensagem, callback) {
  modalTitleEl.innerHTML = `<i class="ti ti-alert-triangle" style="color:var(--err);font-size:18px;"></i>${titulo}`;
  modalMsgEl.textContent = mensagem;
  modalCallback = callback;
  modalOverlay.classList.add('show');
}
function closeConfirmModal(confirmado) {
  modalOverlay.classList.remove('show');
  if (confirmado && modalCallback) modalCallback();
  modalCallback = null;
}
modalCancelBtn.addEventListener('click', () => closeConfirmModal(false));
modalConfirmBtn.addEventListener('click', () => closeConfirmModal(true));
modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeConfirmModal(false); });

/* ──────────────────────────────────────────────────────
   NAVEGAÇÃO ENTRE ABAS
   ────────────────────────────────────────────────────── */
function switchTab(t) {
  ['form', 'hist', 'dash', 'operator', 'admin-tickets'].forEach(id => {
    const panel = document.getElementById('panel-' + id);
    if (panel) panel.classList.toggle('active', id === t);
    const nav = document.getElementById('nav-' + id);
    if (nav) nav.classList.toggle('active', id === t);
    const mnav = document.getElementById('mnav-' + id);
    if (mnav) mnav.classList.toggle('active', id === t);
  });
  if (t === 'hist') renderHist();
  if (t === 'dash') { populateMes(); renderDash(); }
  if (t === 'admin-tickets') { renderTicketsAdmin(); }
  if (t === 'operator') { renderTicketsOperator(); }
}
document.querySelectorAll('[data-tab]').forEach(el => {
  el.addEventListener('click', () => switchTab(el.dataset.tab));
});

/* ──────────────────────────────────────────────────────
   INDICADOR DE STATUS DE SINCRONIZAÇÃO (nuvem)
   ────────────────────────────────────────────────────── */
const syncIndicator = document.getElementById('header-sync');
function setSyncStatus(status) {
  // status: 'ok' | 'syncing' | 'error' | 'offline'
  const map = {
    ok:      { icon: 'cloud-check',  cls: '', title: 'Sincronizado com a nuvem' },
    syncing: { icon: 'cloud-upload', cls: 'sync-busy', title: 'Sincronizando…' },
    error:   { icon: 'cloud-off',    cls: 'sync-error', title: 'Erro de sincronização' },
    offline: { icon: 'wifi-off',     cls: 'sync-error', title: 'Sem conexão — alterações serão enviadas quando voltar' },
  };
  const s = map[status] || map.ok;
  syncIndicator.innerHTML = `<i class="ti ti-${s.icon}"></i>`;
  syncIndicator.className = 'header-sync ' + s.cls;
  syncIndicator.title = s.title;
}
window.addEventListener('online',  () => setSyncStatus('ok'));
window.addEventListener('offline', () => setSyncStatus('offline'));

/* ──────────────────────────────────────────────────────
   RELÓGIO E DATA — atualiza sozinho na virada do dia
   ────────────────────────────────────────────────────── */
function updateHeaderClock() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  const clockEl = document.getElementById('header-clock');
  if (clockEl) clockEl.textContent = `${h}:${m}:${s}`;
}
function updateDateDisplay() {
  const now = new Date();
  const dias = ['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado'];
  const meses = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
  const dataFormatada = `${dias[now.getDay()]}, ${now.getDate()} de ${meses[now.getMonth()]} de ${now.getFullYear()}`;
  const dateEl = document.getElementById('header-date');
  if (dateEl) dateEl.textContent = dataFormatada;
  const pgDateEl = document.getElementById('pg-date-display');
  if (pgDateEl) pgDateEl.textContent = dataFormatada;
}
function scheduleNextDateUpdate() {
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  const msUntilMidnight = nextMidnight - now;
  setTimeout(() => {
    updateDateDisplay();
    setInterval(updateDateDisplay, 24 * 60 * 60 * 1000);
  }, msUntilMidnight);
}
updateDateDisplay();
scheduleNextDateUpdate();
updateHeaderClock();
setInterval(updateHeaderClock, 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') updateDateDisplay();
});

/* ──────────────────────────────────────────────────────
   VALIDAÇÃO DO FORMULÁRIO
   Só os campos essenciais bloqueiam o botão de gerar.
   ────────────────────────────────────────────────────── */
const REQUIRED_FIELDS = ['totalPedidos', 'totalShippados', 'oot', 'sla'];

function validarFormulario() {
  let vazios = 0;
  REQUIRED_FIELDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const vazio = el.value.trim() === '';
    if (vazio) vazios++;
    const fld = el.closest('.fld') || el.closest('.kpi-meta-card') || el.closest('.kpi-info-card');
    if (fld) fld.classList.toggle('fld-missing', vazio);
  });

  const btn = document.getElementById('btnGerar');
  const counter = document.getElementById('validationCounter');
  const counterText = document.getElementById('validationText');

  if (vazios === 0) {
    btn.disabled = false;
    counter.className = 'validation-counter complete';
    counter.querySelector('i').className = 'ti ti-circle-check';
    counterText.textContent = 'Campos essenciais preenchidos ✓';
  } else {
    btn.disabled = true;
    counter.className = 'validation-counter';
    counter.querySelector('i').className = 'ti ti-alert-circle';
    counterText.textContent = `Falta${vazios > 1 ? 'm' : ''} ${vazios} campo${vazios > 1 ? 's' : ''} essencial${vazios > 1 ? 'is' : ''} para gerar`;
  }
}
document.getElementById('panel-form').addEventListener('input', validarFormulario);
document.getElementById('panel-form').addEventListener('change', validarFormulario);

/* ──────────────────────────────────────────────────────
   FLAGS DE META AO VIVO (OOT / SLA) — usam a meta configurável
   ────────────────────────────────────────────────────── */
function dotCls(v) {
  if (v === null || isNaN(v)) return '';
  if (v >= metaAtual) return 'ok';
  if (v >= metaAtual - 1) return 'warn';
  return 'err';
}
function tagHTML(v) {
  if (v === null || isNaN(v)) return '';
  if (v >= metaAtual) return '<span class="meta-tag ok"><i class="ti ti-circle-check"></i>Na meta</span>';
  if (v >= metaAtual - 1) return '<span class="meta-tag warn"><i class="ti ti-alert-triangle"></i>Atenção</span>';
  return '<span class="meta-tag err"><i class="ti ti-circle-x"></i>Abaixo da meta</span>';
}
function liveFlags() {
  ['oot', 'sla'].forEach(id => {
    const v = parseFloat(document.getElementById(id).value);
    document.getElementById('d-' + id).className = 'kpi-dot ' + (isNaN(v) ? '' : dotCls(v));
    document.getElementById('tag-' + id).innerHTML = isNaN(v) ? '' : tagHTML(v);
  });
  const vals = ['oot', 'sla'].map(id => parseFloat(document.getElementById(id).value)).filter(v => !isNaN(v));
  const el = document.getElementById('liveStatus');
  if (!vals.length) { el.style.display = 'none'; return; }
  const w = Math.min(...vals);
  const cls = w >= metaAtual ? 'ok' : w >= metaAtual - 1 ? 'warn' : 'err';
  const ico = w >= metaAtual ? 'ti-circle-check' : w >= metaAtual - 1 ? 'ti-alert-triangle' : 'ti-circle-x';
  const msg = w >= metaAtual ? 'Todos os indicadores de meta dentro do objetivo' : 'Indicador(es) de meta com atenção — verifique OOT e SLA';
  el.style.display = 'flex';
  el.className = 'status-bar ' + cls;
  el.innerHTML = `<i class="ti ${ico}"></i>${msg}`;
}
['oot', 'sla'].forEach(id => document.getElementById(id).addEventListener('input', liveFlags));

/* ──────────────────────────────────────────────────────
   TAXA DE SHIPAGEM (calculada automaticamente)
   ────────────────────────────────────────────────────── */
function calcShip() {
  const tot  = parseFloat(document.getElementById('totalPedidos').value);
  const ship = parseFloat(document.getElementById('totalShippados').value);
  const el = document.getElementById('taxaShip');
  if (tot > 0 && ship >= 0) {
    const p = (ship / tot * 100);
    el.textContent = p.toFixed(2) + '%';
    el.style.color = p >= metaAtual ? 'var(--ok)' : p >= metaAtual - 1 ? 'var(--warn)' : 'var(--err)';
  } else {
    el.textContent = '—';
    el.style.color = '';
  }
}
['totalPedidos', 'totalShippados'].forEach(id => document.getElementById(id).addEventListener('input', calcShip));

/* ──────────────────────────────────────────────────────
   BOTÕES DE INCREMENTO RÁPIDO (0 / +1)
   ────────────────────────────────────────────────────── */
function setQuickVal(id, val) {
  const el = document.getElementById(id);
  el.value = val;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function addQuickVal(id, amount) {
  const el = document.getElementById(id);
  const atual = parseInt(el.value, 10) || 0;
  el.value = atual + amount;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
document.querySelectorAll('.btn-quick-inc').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.target;
    if (btn.dataset.val !== undefined) setQuickVal(target, Number(btn.dataset.val));
    else addQuickVal(target, Number(btn.dataset.add));
  });
});

/* ──────────────────────────────────────────────────────
   IMPORTADOR INTELIGENTE POR TEXTO
   ────────────────────────────────────────────────────── */
function importarTexto() {
  const txt = document.getElementById('import-input').value;
  if (!txt.trim()) { showToast('Cole um texto antes de importar!', 'warning'); return; }
  let count = 0;

  function setField(id, regex, isFloat = false) {
    const m = txt.match(regex);
    if (m && m[1] !== undefined) {
      let val = m[1].trim();
      if (isFloat) val = val.replace(',', '.');
      const el = document.getElementById(id);
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      count++;
    }
  }

  setField('totalPedidos',   /total\s+de\s+pedidos\s*:\s*([\d.,]+)/i);
  setField('totalShippados', /shippados\s*:\s*([\d.,]+)/i);
  setField('ruptura',        /ruptura\s*:\s*([\d.,]+)/i);
  setField('packedDesvio',   /packed[^:]*:\s*([\d.,]+)[\s\S]{0,40}desvio/i);
  setField('packedAtraso',   /packed[^:]*:\s*([\d.,]+)[\s\S]{0,40}atraso\s+fluxo\s+out/i);
  setField('packedTravado',  /packed[^:]*:\s*([\d.,]+)[\s\S]{0,40}travado/i);
  setField('rtpRtp',         /rtp\s*:\s*([\d.,]+)/i);
  setField('rtwReplen',      /rtw\s*:\s*([\d.,]+)/i);
  setField('huIn',           /hu\s+in\s*:\s*([\d.,]+)/i);
  setField('huClosed',       /hu\s+closed\s*:\s*([\d.,]+)/i);
  setField('sppProj',        /spp\s+projetado\s*:\s*([\d.,]+)/i, true);
  setField('sppReal',        /spp\s+real\s*:\s*([\d.,]+)/i, true);
  setField('litragem',       /litragem\s*:\s*(.*?)(?=\r?\n|$)/i);
  setField('cot',            /cot\s*:\s*([\d.,]+)/i, true);
  setField('sla',            /(?:sla\/wms|sla)\s*:\s*([\d.,]+)/i, true);
  setField('dot',            /dot\s*:\s*([\d.,]+)/i, true);
  setField('oot',            /oot\s*:\s*([\d.,]+)/i, true);
  setField('lastKey',        /last\s+key\s*(?:🚚)?\s*:\s*(.*?)(?=\r?\n|$)/i);

  if (count > 0) showToast(`${count} campo(s) importado(s) com sucesso!`, 'success');
  else showToast('Não encontrei nenhum dado reconhecível nesse texto.', 'error');
}
document.getElementById('btn-importar').addEventListener('click', importarTexto);
document.getElementById('btn-limpar-importador').addEventListener('click', () => {
  document.getElementById('import-input').value = '';
  showToast('Campo de importação limpo.', 'info');
});

/* ──────────────────────────────────────────────────────
   CALCULADORA DE CSV PARA SPP REAL
   Lê um CSV com colunas "QTDE PACOTES" e "QTDE DE POSIÇÕES"
   separadas por ";" e calcula a média automaticamente.
   ────────────────────────────────────────────────────── */
function limparNumeroCsv(valor) {
  if (!valor) return 0;
  valor = valor.replace(/"/g, '').trim();
  if (valor === '') return 0;
  valor = valor.replace(/\./g, '');
  valor = valor.replace(',', '.');
  const numero = parseFloat(valor);
  return isNaN(numero) ? 0 : numero;
}

function processarCSVParaSPP(inputEl) {
  const arquivo = inputEl.files[0];
  if (!arquivo) return;

  const leitor = new FileReader();
  leitor.onload = function (e) {
    const textoCsv = e.target.result;
    const linhas = textoCsv.split('\n');
    if (linhas.length < 2) {
      showToast('Arquivo vazio ou sem dados suficientes.', 'error');
      inputEl.value = '';
      return;
    }

    const cabecalho = linhas[0].split(';');
    let indicePacotes = -1, indicePosicoes = -1;
    for (let i = 0; i < cabecalho.length; i++) {
      const nomeColuna = cabecalho[i].replace(/"/g, '').trim();
      if (nomeColuna === 'QTDE PACOTES') indicePacotes = i;
      if (nomeColuna === 'QTDE DE POSIÇÕES') indicePosicoes = i;
    }

    if (indicePacotes === -1 || indicePosicoes === -1) {
      showToast('Colunas "QTDE PACOTES" ou "QTDE DE POSIÇÕES" não encontradas no CSV.', 'error');
      inputEl.value = '';
      return;
    }

    let somaPacotes = 0, somaPosicoes = 0;
    for (let i = 1; i < linhas.length; i++) {
      const linha = linhas[i].trim();
      if (!linha) continue;
      const colunas = linha.split(';');
      if (colunas.length > Math.max(indicePacotes, indicePosicoes)) {
        somaPacotes  += limparNumeroCsv(colunas[indicePacotes]);
        somaPosicoes += limparNumeroCsv(colunas[indicePosicoes]);
      }
    }

    let media = somaPosicoes > 0 ? somaPacotes / somaPosicoes : 0;
    const mediaFormatada = media.toFixed(2);

    const sppRealEl = document.getElementById('sppReal');
    sppRealEl.value = mediaFormatada;
    sppRealEl.dispatchEvent(new Event('input', { bubbles: true }));

    const resultEl = document.getElementById('sppCsvResult');
    resultEl.innerHTML = `
      <div class="csv-detail">
        <span>📦 Pacotes: <strong>${somaPacotes.toLocaleString('pt-BR')}</strong></span>
        <span>📍 Posições: <strong>${somaPosicoes.toLocaleString('pt-BR')}</strong></span>
      </div>
      <div style="margin-top:4px;">📊 Média: <strong>${media.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong> pacotes/posição → preenchido como SPP Real</div>`;
    resultEl.style.display = 'block';

    showToast(`SPP Real preenchido automaticamente: ${mediaFormatada}%`, 'success');
    inputEl.value = '';
  };
  leitor.readAsText(arquivo, 'utf-8');
}
document.getElementById('btn-csv-spp').addEventListener('click', () => document.getElementById('csvSppFile').click());
document.getElementById('csvSppFile').addEventListener('change', (e) => processarCSVParaSPP(e.target));

/* ──────────────────────────────────────────────────────
   GERAR RELATÓRIO E SALVAR NO FIRESTORE
   Todos os colegas conectados veem o novo relatório na hora,
   graças ao listener em tempo real (onSnapshot) configurado
   mais abaixo.
   ────────────────────────────────────────────────────── */
function getFlag(v) {
  if (v >= metaAtual) return '✅✅✅';
  if (v >= metaAtual - 1) return '⚠️⚠️⚠️';
  return '❌❌❌';
}

async function gerarRelatorio() {
  const data = new Date().toLocaleDateString('pt-BR');
  const etd = document.getElementById('etd').value;
  const oot = document.getElementById('oot').value;
  const sla = document.getElementById('sla').value;
  const cot = document.getElementById('cot').value;
  const dot = document.getElementById('dot').value;
  const metaVals = [oot, sla].map(Number);
  let si = '✅✅✅';
  if (metaVals.some(v => v < metaAtual - 1)) si = '❌❌❌';
  else if (metaVals.some(v => v < metaAtual)) si = '⚠️⚠️⚠️';

  const v = id => document.getElementById(id).value;

  const txt =
    `${si}🏁\n${data}\nETD de :${etd}:00\n\n` +
    `Total de Pedidos: ${v('totalPedidos')}\n` +
    `Total de Pedidos Shippados: ${v('totalShippados')}\n\n` +
    `Total de Ruptura: ${v('ruptura')}\n\n` +
    `Pedidos em Packed: ${v('packedDesvio')}\nMotivo: Desvio Operacional\n\n` +
    `Pedidos em Packed: ${v('packedAtraso')}\nMotivo: Atraso Fluxo OUT\n\n` +
    `Pedidos em Packed: ${v('packedTravado')}\nMotivo: Travado\n\n` +
    `Pedidos em RTP: ${v('rtpRtp')}\nMotivo: Atraso de Fluxo OUT\n\n` +
    `Pedidos em RTW: ${v('rtwReplen')}\nMotivo: Replen\n\n` +
    `Pedidos em HU In: ${v('huIn')}\n` +
    `Pedidos em HU Closed: ${v('huClosed')}\n\n` +
    `🚚 Single Dispatch: 100,00%\n` +
    `SPP PROJETADO: ${v('sppProj')}%\n` +
    `SPP REAL: ${v('sppReal')}%\n` +
    `📏 LITRAGEM: ${v('litragem')}\n` +
    `⌚ CPT: 100,00%\n` +
    `⏳ COT: ${cot}%\n⏳ SLA/WMS: ${sla}%\n⏰ DOT: ${dot}%\n🕰 OOT: ${oot}%\n` +
    `🔑 LAST KEY 🚚: ${v('lastKey')}`;

  document.getElementById('output').value = txt;
  document.getElementById('outWrap').style.display = 'block';
  setTimeout(() => document.getElementById('outWrap').scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);

  const rec = {
    data, etd,
    oot: parseFloat(oot) || null, sla: parseFloat(sla) || null,
    cot: parseFloat(cot) || null, dot: parseFloat(dot) || null,
    totalPedidos: v('totalPedidos'), totalShippados: v('totalShippados'),
    ruptura: v('ruptura'), sppProj: v('sppProj'), sppReal: v('sppReal'),
    litragem: v('litragem'), lastKey: v('lastKey'), txt,
    autorEmail: auth.currentUser ? (auth.currentUser.displayName || auth.currentUser.email) : 'desconhecido',
    criadoEm: serverTimestamp(),
    isoLocal: new Date().toISOString(), // usado para filtrar por mês no dashboard
  };

  const btnGerar = document.getElementById('btnGerar');
  btnGerar.disabled = true;
  setSyncStatus('syncing');
  try {
    await addDoc(collection(db, REPORTS_COLLECTION), rec);
    setSyncStatus('ok');
    showToast('Relatório gerado e sincronizado com a equipe!', 'success');
  } catch (err) {
    setSyncStatus('error');
    showToast('Não foi possível salvar na nuvem. Verifique sua conexão.', 'error');
    console.error(err);
  } finally {
    validarFormulario();
  }
}
document.getElementById('btnGerar').addEventListener('click', gerarRelatorio);

function copiar() {
  const ta = document.getElementById('output');
  navigator.clipboard.writeText(ta.value).catch(() => { ta.select(); document.execCommand('copy'); });
  showToast('Texto copiado para a área de transferência!', 'success');
}
document.getElementById('btn-copiar').addEventListener('click', copiar);

function enviarWA() {
  showToast('Redirecionando para o WhatsApp...', 'info');
  window.open('https://wa.me/?text=' + encodeURIComponent(document.getElementById('output').value), '_blank');
}
document.getElementById('btn-whatsapp').addEventListener('click', enviarWA);

/* ──────────────────────────────────────────────────────
   LIMPAR CAMPOS DO FORMULÁRIO
   ────────────────────────────────────────────────────── */
function limparCampos() {
  abrirModalConfirmacao('Limpar Formulário', 'Tem certeza que deseja limpar todos os campos preenchidos?', () => {
    REQUIRED_FIELDS.concat([
      'ruptura','packedDesvio','packedAtraso','packedTravado','rtpRtp','rtwReplen',
      'huIn','huClosed','sppProj','sppReal','litragem','cot','dot','lastKey'
    ]).forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    document.getElementById('etd').selectedIndex = 0;
    document.getElementById('import-input').value = '';
    document.getElementById('sppCsvResult').style.display = 'none';
    document.getElementById('outWrap').style.display = 'none';
    const taxaEl = document.getElementById('taxaShip');
    taxaEl.textContent = '—';
    taxaEl.style.color = '';
    ['oot', 'sla'].forEach(id => {
      document.getElementById('d-' + id).className = 'kpi-dot';
      document.getElementById('tag-' + id).innerHTML = '';
    });
    document.getElementById('liveStatus').style.display = 'none';
    validarFormulario();
    showToast('Todos os campos foram limpos!', 'info');
  });
}
document.getElementById('btn-limpar-campos').addEventListener('click', limparCampos);

/* ──────────────────────────────────────────────────────
   HISTÓRICO — lê de reportsCache (sincronizado via Firestore)
   ────────────────────────────────────────────────────── */
function pillCls(v) { return v === null ? 'pill-gray' : v >= metaAtual ? 'pill-ok' : v >= metaAtual - 1 ? 'pill-warn' : 'pill-err'; }

function renderHist() {
  const arr = reportsCache;
  document.getElementById('histCount').textContent =
    arr.length + ' relatório' + (arr.length !== 1 ? 's' : '') + ' salvo' + (arr.length !== 1 ? 's' : '');
  const el = document.getElementById('histList');
  if (!arr.length) {
    el.innerHTML = '<div class="empty-state"><i class="ti ti-inbox"></i><strong>Nenhum relatório salvo</strong><p>Gere o primeiro relatório na aba "Novo relatório".</p></div>';
    return;
  }
  el.innerHTML = arr.map(r => {
    const kpis = [{ k: 'OOT', v: r.oot }, { k: 'SLA', v: r.sla }, { k: 'COT', v: r.cot }, { k: 'DOT', v: r.dot }]
      .map(x => `<span class="pill ${pillCls(x.v)}">${x.k} ${x.v !== null ? x.v.toFixed(1) + '%' : '—'}</span>`).join('');
    const autor = r.autorEmail ? `<span class="hist-author"><i class="ti ti-user"></i>${r.autorEmail}</span>` : '';
    return `<div class="hist-item" data-id="${r.id}">
      <div class="hist-icon"><i class="ti ti-file-text"></i></div>
      <div style="flex:1;">
        <div class="hist-date">${r.data} · ETD ${r.etd}:00</div>
        <div class="hist-meta">Pedidos: ${r.totalPedidos || '—'} &nbsp;·&nbsp; Shippados: ${r.totalShippados || '—'} &nbsp;·&nbsp; Ruptura: ${r.ruptura || '0'} ${autor}</div>
        <div class="hist-pills">${kpis}</div>
      </div>
      <button class="hist-del" data-id="${r.id}" aria-label="Deletar"><i class="ti ti-trash"></i></button>
    </div>`;
  }).join('');

  el.querySelectorAll('.hist-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('.hist-del')) return;
      verRel(item.dataset.id);
    });
  });
  el.querySelectorAll('.hist-del').forEach(btn => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); deletar(btn.dataset.id); });
  });
}

function verRel(id) {
  const r = reportsCache.find(x => x.id === id);
  if (!r) return;
  document.getElementById('output').value = r.txt;
  document.getElementById('outWrap').style.display = 'block';
  switchTab('form');
  setTimeout(() => document.getElementById('outWrap').scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 120);
}

function deletar(id) {
  abrirModalConfirmacao('Remover Relatório', 'Tem certeza que deseja remover este relatório do histórico de toda a equipe?', async () => {
    try {
      await deleteDoc(doc(db, REPORTS_COLLECTION, id));
      showToast('Relatório removido!', 'success');
    } catch (err) {
      showToast('Não foi possível remover. Tente novamente.', 'error');
      console.error(err);
    }
  });
}

function limparTudo() {
  abrirModalConfirmacao('Limpar Histórico', 'ATENÇÃO: isso apagará TODOS os relatórios da equipe, de todos os meses. Esta ação não pode ser desfeita. Deseja continuar?', async () => {
    setSyncStatus('syncing');
    try {
      await Promise.all(reportsCache.map(r => deleteDoc(doc(db, REPORTS_COLLECTION, r.id))));
      setSyncStatus('ok');
      showToast('Histórico limpo para toda a equipe!', 'info');
    } catch (err) {
      setSyncStatus('error');
      showToast('Falha ao limpar o histórico.', 'error');
      console.error(err);
    }
  });
}
document.getElementById('btn-limpar-tudo').addEventListener('click', limparTudo);

/* ──────────────────────────────────────────────────────
   EXPORTAÇÃO CSV
   ────────────────────────────────────────────────────── */
function dlCSV(content, fname) {
  const blob = new Blob(['\uFEFF' + content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fname;
  a.click();
  URL.revokeObjectURL(url);
}
function obterDataAtualParaNome() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
}
function exportarCSV() {
  const arr = reportsCache;
  if (!arr.length) { showToast('Não há relatórios para exportar.', 'warning'); return; }
  const cols = ['Data','ETD','Total Pedidos','Total Shippados','Ruptura','SPP Proj','SPP Real','Litragem','OOT','SLA','COT','DOT','Last Key','Autor'];
  const rows = arr.map(r => [r.data, r.etd, r.totalPedidos, r.totalShippados, r.ruptura, r.sppProj, r.sppReal, r.litragem, r.oot, r.sla, r.cot, r.dot, r.lastKey, r.autorEmail]
    .map(v => `"${(v ?? '').toString().replace(/"/g, '""')}"`).join(';'));
  dlCSV([cols.join(';'), ...rows].join('\n'), `relatorios_${obterDataAtualParaNome()}.csv`);
  showToast('CSV exportado!', 'success');
}
document.getElementById('btn-export-csv').addEventListener('click', exportarCSV);

/* ──────────────────────────────────────────────────────
   DASHBOARD MENSAL — só lista meses que têm dados de fato
   ────────────────────────────────────────────────────── */
function mesKeyFromReport(r) {
  // isoLocal é gravado no momento da criação (string ISO local);
  // serve de chave estável para agrupar por mês mesmo offline.
  return r.isoLocal ? r.isoLocal.slice(0, 7) : null;
}
function formatMes(iso) {
  const [y, m] = iso.split('-');
  return ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'][parseInt(m) - 1] + ' / ' + y;
}
function valColor(v) { return v === null ? 'var(--text)' : v >= metaAtual ? 'var(--ok)' : v >= metaAtual - 1 ? 'var(--warn)' : 'var(--err)'; }

function mesesDisponiveis() {
  const now = new Date();
  const mesAtual = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  const savedMonths = [...new Set(reportsCache.map(mesKeyFromReport).filter(Boolean))];
  return [...new Set([mesAtual, ...savedMonths])].sort().reverse();
}

function populateMes() {
  const allMonths = mesesDisponiveis();
  const sel = document.getElementById('mesRef');
  const selComp = document.getElementById('mesComp');
  const curRef = sel.value, curComp = selComp.value;

  sel.innerHTML = allMonths.map(m => `<option value="${m}">${formatMes(m)}</option>`).join('');
  if (curRef && allMonths.includes(curRef)) sel.value = curRef;

  selComp.innerHTML = '<option value="">Nenhum (ver só 1 mês)</option>' +
    allMonths.map(m => `<option value="${m}">${formatMes(m)}</option>`).join('');
  if (curComp && allMonths.includes(curComp)) selComp.value = curComp;
}

function estatisticasDoMes(mes) {
  const arr = reportsCache.filter(r => mesKeyFromReport(r) === mes);
  const avg = k => {
    const v = arr.map(r => r[k]).filter(x => x !== null && !isNaN(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const minV = k => {
    const v = arr.map(r => r[k]).filter(x => x !== null && !isNaN(x));
    return v.length ? Math.min(...v) : null;
  };
  const dias99 = k => arr.filter(r => r[k] !== null && !isNaN(r[k]) && r[k] >= metaAtual).length;
  return {
    arr,
    mOOT: avg('oot'), mSLA: avg('sla'), mCOT: avg('cot'), mDOT: avg('dot'),
    minOOT: minV('oot'), d99: dias99('oot'),
  };
}

function renderDash() {
  const mes = document.getElementById('mesRef').value;
  const stats = estatisticasDoMes(mes);
  const sg = document.getElementById('kpiSummary');

  if (!stats.arr.length) {
    sg.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><i class="ti ti-chart-bar"></i><strong>Nenhum dado</strong><p>Gere relatórios para este mês.</p></div>';
    document.getElementById('chartLegend').innerHTML = '';
    if (chartInst) { chartInst.destroy(); chartInst = null; }
    renderComparativo();
    return;
  }

  const badge = v => v === null ? '' : `<span class="ks-badge" style="background:${v >= metaAtual ? 'var(--ok-bg)' : v >= metaAtual - 1 ? 'var(--warn-bg)' : 'var(--err-bg)'};color:${v >= metaAtual ? '#005e2e' : v >= metaAtual - 1 ? '#b34c00' : '#a00010'}">${v >= metaAtual ? 'Na meta' : v >= metaAtual - 1 ? 'Atenção' : 'Abaixo'}</span>`;

  sg.innerHTML = `
    <div class="kpi-stat"><div class="ks-label">OOT médio</div><div class="ks-val" style="color:${valColor(stats.mOOT)}">${stats.mOOT !== null ? stats.mOOT.toFixed(2) + '%' : '—'}</div><div class="ks-sub">${stats.arr.length} dias</div>${badge(stats.mOOT)}</div>
    <div class="kpi-stat"><div class="ks-label">SLA / WMS médio</div><div class="ks-val" style="color:${valColor(stats.mSLA)}">${stats.mSLA !== null ? stats.mSLA.toFixed(2) + '%' : '—'}</div><div class="ks-sub">Meta: ≥ ${metaAtual}%</div>${badge(stats.mSLA)}</div>
    <div class="kpi-stat"><div class="ks-label">Pior OOT</div><div class="ks-val" style="color:${valColor(stats.minOOT)}">${stats.minOOT !== null ? stats.minOOT.toFixed(2) + '%' : '—'}</div><div class="ks-sub">Mínimo registrado</div>${badge(stats.minOOT)}</div>
    <div class="kpi-stat"><div class="ks-label">Dias na meta</div><div class="ks-val" style="color:${stats.d99 === stats.arr.length ? 'var(--ok)' : 'var(--warn)'}">${stats.d99} / ${stats.arr.length}</div><div class="ks-sub">OOT ≥ ${metaAtual}%</div><span class="ks-badge" style="background:${stats.d99 === stats.arr.length ? 'var(--ok-bg)' : 'var(--warn-bg)'};color:${stats.d99 === stats.arr.length ? '#005e2e' : '#b34c00'}">${((stats.d99 / stats.arr.length) * 100).toFixed(0)}%</span></div>
    <div class="kpi-stat"><div class="ks-label">COT médio</div><div class="ks-val" style="color:var(--text2)">${stats.mCOT !== null ? stats.mCOT.toFixed(2) + '%' : '—'}</div><div class="ks-sub">Informativo</div></div>
    <div class="kpi-stat"><div class="ks-label">DOT médio</div><div class="ks-val" style="color:var(--text2)">${stats.mDOT !== null ? stats.mDOT.toFixed(2) + '%' : '—'}</div><div class="ks-sub">Informativo</div></div>`;

  const sorted = [...stats.arr].sort((a, b) => new Date(a.isoLocal) - new Date(b.isoLocal));
  const series = [
    { key: 'oot', label: 'OOT', color: '#3483FA', dash: [], w: 3 },
    { key: 'sla', label: 'SLA', color: '#00A650', dash: [], w: 3 },
    { key: 'cot', label: 'COT', color: '#FF7733', dash: [5, 4], w: 1.5 },
    { key: 'dot', label: 'DOT', color: '#888888', dash: [3, 3], w: 1.5 },
  ];
  document.getElementById('chartLegend').innerHTML = series.map(s =>
    `<span class="legend-item"><span class="legend-sq" style="background:${s.color}"></span>${s.label}</span>`).join('');

  if (chartInst) chartInst.destroy();
  chartInst = new Chart(document.getElementById('chartOOT'), {
    type: 'line',
    data: {
      labels: sorted.map(r => r.data),
      datasets: [
        ...series.map(s => ({
          label: s.label, data: sorted.map(r => r[s.key]),
          borderColor: s.color, backgroundColor: 'transparent',
          borderWidth: s.w, pointRadius: 4, pointBackgroundColor: s.color,
          borderDash: s.dash, tension: 0.3, spanGaps: true,
        })),
        {
          type: 'line', data: sorted.map(() => metaAtual),
          borderColor: 'rgba(232,34,46,0.4)', borderDash: [6, 4], borderWidth: 1,
          pointRadius: 0, label: 'Meta', fill: false, spanGaps: true,
        },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y !== null ? c.parsed.y.toFixed(2) + '%' : '—'}` } },
      },
      scales: {
        y: { min: Math.max(0, metaAtual - 6), max: 100.5, ticks: { callback: v => v + '%' } },
        x: { ticks: { autoSkip: true, maxTicksLimit: 14, maxRotation: 40 } },
      },
    },
  });

  renderComparativo();
}

// Comparativo "mês atual vs mês escolhido": mostra os dois lado a lado
// para dar profundidade analítica sem complicar o gráfico principal.
function renderComparativo() {
  const mesA = document.getElementById('mesRef').value;
  const mesB = document.getElementById('mesComp').value;
  const card = document.getElementById('compare-card');
  const grid = document.getElementById('compareGrid');

  if (!mesB) { card.style.display = 'none'; return; }
  card.style.display = '';

  const statsA = estatisticasDoMes(mesA);
  const statsB = estatisticasDoMes(mesB);

  function linhaComparativa(label, valA, valB) {
    const diff = (valA !== null && valB !== null) ? valA - valB : null;
    const diffTxt = diff === null ? '' : (diff >= 0 ? '+' : '') + diff.toFixed(2) + 'pp';
    const diffColor = diff === null ? 'var(--text3)' : diff >= 0 ? 'var(--ok)' : 'var(--err)';
    return `
      <div class="kpi-stat">
        <div class="ks-label">${label}</div>
        <div class="ks-val" style="color:${valColor(valA)}">${valA !== null ? valA.toFixed(2) + '%' : '—'}</div>
        <div class="ks-sub">${formatMes(mesA)}</div>
      </div>
      <div class="kpi-stat">
        <div class="ks-label">${label}</div>
        <div class="ks-val" style="color:${valColor(valB)}">${valB !== null ? valB.toFixed(2) + '%' : '—'}</div>
        <div class="ks-sub">${formatMes(mesB)}</div>
      </div>
      <div class="kpi-stat">
        <div class="ks-label">Diferença</div>
        <div class="ks-val" style="color:${diffColor};font-size:20px;">${diffTxt || '—'}</div>
        <div class="ks-sub">${label} (A − B)</div>
      </div>`;
  }

  grid.innerHTML =
    linhaComparativa('OOT médio', statsA.mOOT, statsB.mOOT) +
    linhaComparativa('SLA médio', statsA.mSLA, statsB.mSLA);
}

document.getElementById('mesRef').addEventListener('change', renderDash);
document.getElementById('mesComp').addEventListener('change', renderComparativo);

function exportarCSVMes() {
  const mes = document.getElementById('mesRef').value;
  if (!mes) { showToast('Selecione um mês.', 'warning'); return; }
  const arr = reportsCache.filter(r => mesKeyFromReport(r) === mes);
  if (!arr.length) { showToast('Não há dados para este mês.', 'warning'); return; }
  const cols = ['Data', 'ETD', 'Total Pedidos', 'Total Shippados', 'OOT', 'SLA', 'COT', 'DOT', 'Autor'];
  const rows = arr.map(r => [r.data, r.etd, r.totalPedidos, r.totalShippados, r.oot, r.sla, r.cot, r.dot, r.autorEmail]
    .map(v => `"${(v ?? '').toString().replace(/"/g, '""')}"`).join(';'));
  dlCSV([cols.join(';'), ...rows].join('\n'), `relatorios_${mes}_${obterDataAtualParaNome()}.csv`);
  showToast('Mês exportado!', 'success');
}
document.getElementById('btn-export-mes').addEventListener('click', exportarCSVMes);

/* ──────────────────────────────────────────────────────
   LISTENER EM TEMPO REAL DO FIRESTORE
   Inicia só depois que o usuário está autenticado, e é
   desligado no logout para não vazar dados entre sessões.
   Qualquer alteração feita por um colega (gerar, apagar)
   aparece automaticamente para todos os outros, sem reload.
   ────────────────────────────────────────────────────── */
function iniciarListenerRelatorios() {
  if (unsubscribeReports) return; // já está escutando
  setSyncStatus('syncing');
  const q = query(collection(db, REPORTS_COLLECTION), orderBy('criadoEm', 'desc'));
  unsubscribeReports = onSnapshot(q,
    (snapshot) => {
      reportsCache = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      setSyncStatus('ok');
      // Atualiza qualquer aba que esteja visível no momento.
      const histPanel = document.getElementById('panel-hist');
      const dashPanel = document.getElementById('panel-dash');
      if (histPanel.classList.contains('active')) renderHist();
      if (dashPanel.classList.contains('active')) { populateMes(); renderDash(); }
    },
    (err) => {
      console.error('Erro no listener de relatórios:', err);
      setSyncStatus('error');
      showToast('Conexão com a nuvem instável. Tentando reconectar…', 'warning');
    }
  );
}
function pararListenerRelatorios() {
  if (unsubscribeReports) { unsubscribeReports(); unsubscribeReports = null; }
  reportsCache = [];
}

// ════════════════════════════════════════════════════════
// SISTEMA DE DOCAS E CHAMADOS DE SUPORTE EMERGÊNCIAL
// ════════════════════════════════════════════════════════
let userRole = 'operador';
let userName = '';
let ticketsCache = [];
let unsubscribeTickets = null;
let activeDock = localStorage.getItem('activeDock') || '';
let currentTicketFilter = 'all';

function configurarAcessoRole(role, name) {
  userRole = role;
  userName = name;
  
  // Configura a classe no body para ativar/desativar painéis via CSS
  document.body.className = role === 'administrador' ? 'role-administrador' : 'role-operador';
  
  if (role === 'administrador') {
    switchTab('admin-tickets');
  } else {
    switchTab('operator');
    gerarSeletorDocas();
    if (activeDock) {
      selecionarDoca(activeDock);
    }
  }
}

function selecionarDoca(doca) {
  activeDock = doca;
  localStorage.setItem('activeDock', doca);
  
  document.querySelectorAll('.dock-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.dock === doca);
  });
  
  const banner = document.getElementById('active-dock-banner');
  const activeDockName = document.getElementById('active-dock-name');
  const ticketFormCard = document.getElementById('ticket-form-card');
  
  if (doca) {
    banner.style.display = 'block';
    activeDockName.textContent = doca;
    ticketFormCard.style.display = 'block';
    renderTicketsOperator();
  } else {
    banner.style.display = 'none';
    ticketFormCard.style.display = 'none';
  }
}

function gerarSeletorDocas() {
  const grid = document.getElementById('dock-selector-grid');
  if (!grid) return;
  grid.innerHTML = '';
  for (let i = 1; i <= 12; i++) {
    const docaNome = `Doca ${String(i).padStart(2, '0')}`;
    const btn = document.createElement('button');
    btn.className = 'dock-btn';
    btn.type = 'button';
    btn.dataset.dock = docaNome;
    btn.innerHTML = `<i class="ti ti-anchor"></i><span>${docaNome}</span>`;
    
    // Se a doca tiver chamado pendente no Firestore, destaca
    const hasPending = ticketsCache.some(t => t.doca === docaNome && t.status === 'pendente');
    if (hasPending) {
      btn.classList.add('has-pending-ticket');
    }
    
    if (activeDock === docaNome) {
      btn.classList.add('active');
    }
    
    btn.addEventListener('click', () => selecionarDoca(docaNome));
    grid.appendChild(btn);
  }
}

async function abrirChamadoEmergencia(e) {
  e.preventDefault();
  if (!activeDock) {
    showToast('Selecione uma doca antes de enviar!', 'warning');
    return;
  }
  
  const categoryEl = document.getElementById('ticket-category');
  const descriptionEl = document.getElementById('ticket-description');
  
  const category = categoryEl.value;
  const description = descriptionEl.value.trim();
  
  if (!category || !description) {
    showToast('Todos os campos marcados com * são obrigatórios.', 'warning');
    return;
  }
  
  setSyncStatus('syncing');
  try {
    const rec = {
      doca: activeDock,
      categoria: category,
      descricao: description,
      status: 'pendente',
      operador: userName,
      criadoEm: serverTimestamp(),
      criadoEmIso: new Date().toISOString(),
      atendidoPor: null,
      atendidoEm: null
    };
    
    await addDoc(collection(db, 'chamados'), rec);
    setSyncStatus('ok');
    showToast('Chamado emergencial aberto com sucesso!', 'success');
    descriptionEl.value = '';
    categoryEl.selectedIndex = 0;
  } catch (err) {
    setSyncStatus('error');
    showToast('Não foi possível registrar o chamado na nuvem.', 'error');
    console.error(err);
  }
}

function iniciarListenerChamados() {
  if (unsubscribeTickets) return;
  setSyncStatus('syncing');
  
  const q = query(collection(db, 'chamados'), orderBy('criadoEm', 'desc'));
  unsubscribeTickets = onSnapshot(q,
    (snapshot) => {
      ticketsCache = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      setSyncStatus('ok');
      
      const operatorPanel = document.getElementById('panel-operator');
      const adminTicketsPanel = document.getElementById('panel-admin-tickets');
      
      if (operatorPanel && operatorPanel.classList.contains('active')) {
        gerarSeletorDocas();
        renderTicketsOperator();
      }
      if (adminTicketsPanel && adminTicketsPanel.classList.contains('active')) {
        renderTicketsAdmin();
      }
    },
    (err) => {
      console.error('Erro no listener de chamados:', err);
      setSyncStatus('error');
    }
  );
}

function pararListenerChamados() {
  if (unsubscribeTickets) { unsubscribeTickets(); unsubscribeTickets = null; }
  ticketsCache = [];
}

function renderTicketsOperator() {
  const el = document.getElementById('operator-tickets-list');
  if (!el) return;
  
  if (!activeDock) {
    el.innerHTML = `
      <div class="empty-state">
        <i class="ti ti-anchor"></i>
        <strong>Doca não selecionada</strong>
        <p>Selecione uma das docas acima para ver o histórico e abrir chamados.</p>
      </div>`;
    return;
  }
  
  const filtrados = ticketsCache.filter(t => t.doca === activeDock);
  if (!filtrados.length) {
    el.innerHTML = `
      <div class="empty-state">
        <i class="ti ti-checkup-list"></i>
        <strong>Nenhuma ocorrência ativa</strong>
        <p>Tudo fluindo normalmente na ${activeDock}.</p>
      </div>`;
    return;
  }
  
  el.innerHTML = filtrados.map(t => {
    const statusMap = {
      pendente: { label: 'Pendente', cls: 'pendente' },
      em_atendimento: { label: 'Em Atendimento', cls: 'em_atendimento' },
      resolvido: { label: 'Resolvido', cls: 'resolvido' }
    };
    const st = statusMap[t.status] || { label: t.status, cls: '' };
    const dateStr = t.criadoEmIso ? new Date(t.criadoEmIso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '—';
    const atendInfo = t.atendidoPor ? ` · Atendido por: <strong>${t.atendidoPor}</strong>` : '';
    
    return `
      <div class="ticket-card status-${t.status}">
        <div class="ticket-header">
          <span class="ticket-dock-title"><i class="ti ti-anchor"></i>${t.doca}</span>
          <span class="ticket-category-tag">${t.categoria}</span>
          <span class="ticket-status-badge ${st.cls}">${st.label}</span>
        </div>
        <div class="ticket-body">${t.descricao}</div>
        <div class="ticket-footer">
          <span>Aberto por: <strong>${t.operador}</strong> às ${dateStr}${atendInfo}</span>
        </div>
      </div>`;
  }).join('');
}

function renderTicketsAdmin() {
  const el = document.getElementById('admin-tickets-list');
  if (!el) return;
  
  // Atualiza contadores
  const pendentes = ticketsCache.filter(t => t.status === 'pendente').length;
  const emAtendimento = ticketsCache.filter(t => t.status === 'em_atendimento').length;
  
  const hoje = new Date().toLocaleDateString('pt-BR');
  const resolvidosHoje = ticketsCache.filter(t => {
    if (t.status !== 'resolvido' || !t.atendidoEmIso) return false;
    return new Date(t.atendidoEmIso).toLocaleDateString('pt-BR') === hoje;
  }).length;
  
  document.getElementById('stat-pending').textContent = pendentes;
  document.getElementById('stat-progress').textContent = emAtendimento;
  document.getElementById('stat-resolved').textContent = resolvidosHoje;
  
  // Filtra de acordo com aba selecionada
  let exibidos = ticketsCache;
  if (currentTicketFilter !== 'all') {
    exibidos = ticketsCache.filter(t => t.status === currentTicketFilter);
  }
  
  if (!exibidos.length) {
    el.innerHTML = `
      <div class="empty-state">
        <i class="ti ti-ticket"></i>
        <strong>Sem ocorrências</strong>
        <p>Nenhum chamado pendente com os filtros selecionados.</p>
      </div>`;
    return;
  }
  
  el.innerHTML = exibidos.map(t => {
    const statusMap = {
      pendente: { label: 'Pendente', cls: 'pendente' },
      em_atendimento: { label: 'Em Atendimento', cls: 'em_atendimento' },
      resolvido: { label: 'Resolvido', cls: 'resolvido' }
    };
    const st = statusMap[t.status] || { label: t.status, cls: '' };
    
    let acoes = '';
    if (t.status === 'pendente') {
      acoes = `<button class="ticket-btn-action btn-attend" data-id="${t.id}"><i class="ti ti-player-play"></i>Atender</button>`;
    } else if (t.status === 'em_atendimento') {
      acoes = `<button class="ticket-btn-action btn-resolve" data-id="${t.id}"><i class="ti ti-check"></i>Resolver</button>`;
    }
    
    const dataObj = t.criadoEmIso ? new Date(t.criadoEmIso) : null;
    const horaStr = dataObj ? dataObj.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + ' (' + dataObj.toLocaleDateString('pt-BR') + ')' : '—';
    const atendInfo = t.atendidoPor ? ` · Atendido por: <strong>${t.atendidoPor}</strong>` : '';
    
    return `
      <div class="ticket-card status-${t.status}">
        <div class="ticket-header">
          <span class="ticket-dock-title"><i class="ti ti-anchor"></i>${t.doca}</span>
          <span class="ticket-category-tag">${t.categoria}</span>
          <span class="ticket-status-badge ${st.cls}">${st.label}</span>
        </div>
        <div class="ticket-body">${t.descricao}</div>
        <div class="ticket-footer">
          <div class="ticket-meta-info">
            <span>Aberto por: <strong>${t.operador}</strong> às ${horaStr}</span>
            <span>Status atual: <strong>${st.label}</strong>${atendInfo}</span>
          </div>
          <div class="ticket-actions">${acoes}</div>
        </div>
      </div>`;
  }).join('');
  
  el.querySelectorAll('.btn-attend').forEach(b => {
    b.addEventListener('click', () => atenderChamado(b.dataset.id));
  });
  el.querySelectorAll('.btn-resolve').forEach(b => {
    b.addEventListener('click', () => resolverChamado(b.dataset.id));
  });
}

async function atenderChamado(id) {
  setSyncStatus('syncing');
  try {
    await updateDoc(doc(db, 'chamados', id), {
      status: 'em_atendimento',
      atendidoPor: userName,
      atendidoEm: serverTimestamp(),
      atendidoEmIso: new Date().toISOString()
    });
    setSyncStatus('ok');
    showToast('Atendimento iniciado!', 'info');
  } catch (err) {
    setSyncStatus('error');
    showToast('Erro ao atualizar status do chamado.', 'error');
    console.error(err);
  }
}

async function resolverChamado(id) {
  setSyncStatus('syncing');
  try {
    await updateDoc(doc(db, 'chamados', id), {
      status: 'resolvido',
      atendidoEm: serverTimestamp(),
      atendidoEmIso: new Date().toISOString()
    });
    setSyncStatus('ok');
    showToast('Chamado finalizado e resolvido com sucesso!', 'success');
  } catch (err) {
    setSyncStatus('error');
    showToast('Erro ao fechar o chamado.', 'error');
    console.error(err);
  }
}

// Configura listeners do form do operador
const ticketForm = document.getElementById('ticket-form');
if (ticketForm) {
  ticketForm.addEventListener('submit', abrirChamadoEmergencia);
}

// Configura filtros dos chamados do administrador
document.querySelectorAll('.tickets-filter-bar button').forEach(b => {
  b.addEventListener('click', (e) => {
    document.querySelectorAll('.tickets-filter-bar button').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    currentTicketFilter = b.dataset.filter;
    renderTicketsAdmin();
  });
});

// Atualiza data do operador
const opDateEl = document.getElementById('operator-date-display');
if (opDateEl) {
  const now = new Date();
  const dias = ['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado'];
  const meses = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
  opDateEl.textContent = `${dias[now.getDay()]}, ${now.getDate()} de ${meses[now.getMonth()]} de ${now.getFullYear()}`;
}


onAuthStateChanged(auth, (user) => {
  if (user) {
    iniciarListenerRelatorios();
    iniciarListenerChamados();
    validarFormulario();
    
    const parts = user.displayName ? user.displayName.split('|') : [user.email, 'operador'];
    const nome = parts[0];
    const role = parts[1] || 'operador';
    
    configurarAcessoRole(role, nome);
  } else {
    pararListenerRelatorios();
    pararListenerChamados();
    activeDock = '';
    localStorage.removeItem('activeDock');
  }
});






