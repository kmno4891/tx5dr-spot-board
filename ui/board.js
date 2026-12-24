/* TX-5DR DX 报点面板 */
'use strict';

const $ = (id) => document.getElementById(id);
const el = {
  callTag: $('callTag'),
  summary: $('summary'),
  statusline: $('statusline'),
  content: $('content'),
  footer: $('footer'),
  tabTargets: $('tabTargets'),
  tabSpots: $('tabSpots'),
  countTargets: $('countTargets'),
  countSpots: $('countSpots'),
  onlyNew: $('onlyNew'),
  bandFilter: $('bandFilter'),
  modeFilter: $('modeFilter'),
  callSearch: $('callSearch'),
  refreshBtn: $('refreshBtn'),
  hideBtn: $('hideBtn'),
  refreshTimer: $('refreshTimer'),
  refreshInterval: $('refreshInterval'),
  toast: $('toast'),
};

let state = null;
let activeTab = 'targets';
let bandOptionsKey = '';
let modeOptionsKey = '';
let toastTimer = null;
let busy = false;
let lastOkAt = 0;
let lastError = '';
let refreshMs = 15000;
let nextRefreshAt = Date.now() + refreshMs;
let hoverPaused = false;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function invoke(action, data = {}) {
  const bridge = window.tx5dr;
  if (!bridge || typeof bridge.invoke !== 'function') throw new Error('TX-5DR bridge 不可用');
  if (bridge.ready && typeof bridge.ready.then === 'function') await bridge.ready;
  return bridge.invoke(action, data);
}

function toast(message, isError) {
  el.toast.textContent = message;
  el.toast.className = isError ? 'toast err' : 'toast';
  el.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2200);
}

function fmtAge(ts) {
  if (!ts) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.floor(min / 60)} 小时前`;
}

function fmtFreq(khz) {
  const n = Number(khz);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(3)} MHz`;
  return `${n.toFixed(1)} kHz`;
}

function srcLabel(source) {
  if (source === 'rbn') return 'RBN';
  if (source === 'pskr') return 'PSKR';
  return '集群';
}

function dotFor(status) {
  if (status === 'ok') return 'ok';
  if (status === 'warn') return 'warn';
  if (status === 'err') return 'err';
  return '';
}

function renderStatus() {
  if (!state) return;
  const { sources, summary, worked } = state;
  const clusterActive = sources.cluster.nodes.filter((n) => n.status === '使用中').length;
  const clusterConn = sources.cluster.nodes.filter((n) => n.loggedIn).length;
  const rbnActive = sources.rbn.nodes.filter((n) => n.loggedIn).length;
  const pskr = sources.pskr;
  const pskrOk = pskr.status === 'connected';
  const pskrWarn = pskr.status === 'connecting';
  const logOk = worked.loaded && !worked.error;
  const items = [
    { label: `集群 ${clusterActive}/${Math.min(2, sources.cluster.enabled ? sources.cluster.nodes.length : 0)}`, title: sources.cluster.enabled ? (sources.cluster.nodes.length ? 'DX/SSB 集群节点' : '未配置节点') : '已关闭', cls: !sources.cluster.enabled ? '' : (clusterActive >= 1 ? 'ok' : (sources.cluster.nodes.some((n) => n.status === '连接中') ? 'warn' : 'err')) },
    { label: `RBN ${rbnActive}/${sources.rbn.enabled ? sources.rbn.nodes.length : 0}`, title: 'Reverse Beacon Network (CW/数字)', cls: !sources.rbn.enabled ? '' : (rbnActive >= 1 ? 'ok' : (sources.rbn.nodes.some((n) => n.status === '连接中') ? 'warn' : 'err')) },
    { label: `PSKR ${pskrOk ? '已连' : (pskrWarn ? '连接中' : (pskr.enabled ? '断开' : '关闭'))} · ${pskr.topics}主题`, title: `mqtt.pskreporter.info 近区 ${pskr.radius}km 网格 ${pskr.grid}`, cls: !pskr.enabled ? '' : (pskrOk ? 'ok' : (pskrWarn ? 'warn' : 'err')) },
    { label: `日志 ${logOk ? worked.dxcc + ' DXCC / ' + worked.total + ' QSO' : (worked.error ? '读取失败' : '读取中')}`, title: worked.error || '本地 TX-5DR 日志', cls: logOk ? 'ok' : 'err' },
  ];
  el.statusline.innerHTML = items.map((it) => `<span class="src-item" title="${esc(it.title)}"><span class="dot ${dotFor(it.cls)}"></span>${esc(it.label)}</span>`).join('');
  el.callTag.textContent = `${state.settings.myCall} · ${state.settings.myGrid}`;

  const chips = [
    `<span class="chip new">未通 DXCC 候选 ${summary.targetCount}</span>`,
    `<span class="chip band">新波段 ${summary.newBandCount}</span>`,
    `<span class="chip">已通 DXCC ${summary.workedDxcc}/${summary.totalDxcc}</span>`,
    `<span class="chip">报点 ${summary.spotCount}</span>`,
  ];
  el.summary.innerHTML = chips.join('');
  el.countTargets.textContent = String(summary.targetCount);
  el.countSpots.textContent = String(summary.spotCount);
}

function renderFooter() {
  if (!state) return;
  const { sources, worked } = state;
  const nodeText = (list) => list.map((n) => `${n.host}:${n.port} [${n.status}${n.spots ? ' ' + n.spots : ''}]`).join(' · ') || '—';
  const parts = [];
  if (sources.cluster.enabled) parts.push(`集群: ${nodeText(sources.cluster.nodes)}`);
  if (sources.rbn.enabled) parts.push(`RBN: ${nodeText(sources.rbn.nodes)}`);
  if (sources.pskr.enabled) {
    parts.push(`PSKR: ${sources.pskr.status} · 收到 ${sources.pskr.msgs} 帧 / ${sources.pskr.spots} 点${sources.pskr.error ? ' · ' + sources.pskr.error : ''}`);
  }
  if (worked.error) parts.push(`日志错误: ${worked.error}`);
  if (sources.pskr.error && sources.pskr.status === 'error') parts.push(`PSKR错误: ${sources.pskr.error}`);
  el.footer.innerHTML = parts.map((p) => `<div>${esc(p)}</div>`).join('');
}

function renderBandOptions() {
  if (!state) return;
  const set = new Set();
  for (const s of state.spots) if (s.band) set.add(s.band);
  const bands = [...set].sort((a, b) => {
    const order = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m', '4m', '2m'];
    return (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99);
  });
  const key = bands.join(',');
  if (key === bandOptionsKey) return;
  bandOptionsKey = key;
  const current = el.bandFilter.value;
  el.bandFilter.innerHTML = '<option value="">全部波段</option>' + bands.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join('');
  if (bands.includes(current)) el.bandFilter.value = current;
}

function renderModeOptions() {
  if (!state) return;
  const set = new Set(['CW', 'SSB', 'FT8', 'FT4', 'RTTY']);
  for (const s of state.spots) if (s.mode) set.add(String(s.mode).toUpperCase());
  const order = ['CW', 'SSB', 'FT8', 'FT4', 'RTTY', 'PSK', 'PSK31', 'PSK63', 'AM', 'FM'];
  const modes = [...set].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  const key = modes.join(',');
  if (key === modeOptionsKey) return;
  modeOptionsKey = key;
  const current = el.modeFilter.value;
  el.modeFilter.innerHTML = '<option value="">全部模式</option>' + modes.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
  if (modes.includes(current)) el.modeFilter.value = current;
}

function lookupSelect(call) {
  const c = encodeURIComponent(call);
  return `<select class="lookup-select" title="查询 ${esc(call)}">
    <option value="">查</option>
    <option value="https://www.qrz.com/db/${c}">QRZ</option>
    <option value="https://www.hamqth.com/${c}">HamQTH</option>
    <option value="https://clublog.org/logsearch/${c}">Club Log</option>
    <option value="https://www.eqsl.cc/Member.cfm?${c}">eQSL</option>
  </select>`;
}

function openExternal(url) {
  const bridge = window.tx5dr;
  if (bridge && typeof bridge.openExternal === 'function') {
    bridge.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener');
}

function callMatches(call, q) {
  return !q || String(call || '').toUpperCase().includes(q);
}

function qsyRowHtml(s) {
  const badge = s.newDxcc
    ? '<span class="badge new-dxcc" title="新 DXCC">新</span>'
    : (s.newBand
      ? '<span class="badge new-band" title="新波段">新波</span>'
      : (s.workedEver ? '<span class="badge worked" title="已通">已通</span>' : '<span class="badge muted" title="DXCC 未知">?</span>'));
  const flag = s.flag || '🌐';
  const name = s.nameZh || s.nameEn || '未知实体';
  const src = srcLabel(s.source);
  const age = fmtAge(s.at);
  const mode = s.mode ? ` ${esc(s.mode)}` : '';
  const hits = s.hits > 1 ? ` ×${s.hits}` : '';
  return `<div class="flat-row" role="button" tabindex="0" data-khz="${esc(s.khz)}" title="点击 QSY 到 ${esc(fmtFreq(s.khz))}｜${esc(s.nameEn || '')}">
    <span class="call">${esc(s.call)}</span>
    <span class="freq">${esc(fmtFreq(s.khz))}</span>
    <span class="band">${esc(s.band)}${mode}</span>
    <span class="ent" title="${esc(name)} · ${esc(src)} · ${esc(age)}">${badge} ${flag} ${esc(name)}${hits} <span class="meta-inline">· ${esc(src)} · ${esc(age)}</span></span>
    ${lookupSelect(s.call)}
  </div>`;
}

function renderTargets() {
  const bandFilter = el.bandFilter.value;
  const modeFilter = el.modeFilter.value;
  const q = el.callSearch.value.trim().toUpperCase();
  const targets = state.targets.map((t) => {
    let spots = t.spots;
    if (bandFilter) spots = spots.filter((s) => s.band === bandFilter);
    if (modeFilter) spots = spots.filter((s) => String(s.mode || '').toUpperCase() === modeFilter);
    if (q) spots = spots.filter((s) => callMatches(s.call, q));
    if ((bandFilter || modeFilter || q) && !spots.length) return null;
    return { ...t, spots };
  }).filter(Boolean);
  if (!targets.length) {
    const hints = [];
    if (!state.worked.loaded) hints.push('日志尚未读取成功');
    if (!state.worked.total) hints.push('日志里还没有 QSO');
    if (q) hints.push(`没有呼号包含 ${q} 的未通报点`);
    else if (state.sources.cluster.enabled === false && state.sources.rbn.enabled === false && state.sources.pskr.enabled === false) hints.push('三个报点源都关闭了');
    else if (state.summary.spotCount === 0) hints.push('尚未收到报点（可等待几秒或点右上角刷新）');
    else hints.push('当前报点都属于已通 DXCC / 已通波段');
    el.content.innerHTML = `<div class="empty">当前没有可补的未通 DXCC 报点<div style="margin-top:4px;font-size:11px">${hints.map(esc).join(' · ')}</div></div>`;
    return;
  }
  const html = targets.map((t) => {
    const spotRows = t.spots.map((s) => `<div class="spot-row" role="button" tabindex="0" data-khz="${esc(s.khz)}" title="点击 QSY 到 ${esc(fmtFreq(s.khz))}">
      <span class="call">${esc(s.call)}</span>
      <span class="freq">${esc(fmtFreq(s.khz))}</span>
      <span class="band">${esc(s.band)}</span>
      <span class="mode">${esc(s.mode || '—')}</span>
      <span class="meta">${esc(srcLabel(s.source))} · ${esc(fmtAge(s.at))}</span>
      ${lookupSelect(s.call)}
    </div>`).join('');
    return `<section class="target-card">
      <div class="target-head">
        <span class="flag">${t.flag || '🌐'}</span>
        <span class="target-name">${esc(t.nameZh || t.nameEn || '未知实体')}</span>
        <span class="target-en">${esc(t.nameEn || '')}</span>
        <span class="dxcc-no">DXCC #${esc(t.adif)}</span>
        <span class="target-bands">${esc(t.bands.join(' / '))}</span>
        <span class="target-meta">${t.spots.length} 个报点 · ${esc(fmtAge(t.latestAt))}</span>
      </div>
      <div class="spot-list">${spotRows}</div>
    </section>`;
  }).join('');
  el.content.innerHTML = html;
}

function renderSpots() {
  const bandFilter = el.bandFilter.value;
  const modeFilter = el.modeFilter.value;
  const q = el.callSearch.value.trim().toUpperCase();
  const onlyNew = el.onlyNew.checked;
  let list = state.spots;
  if (bandFilter) list = list.filter((s) => s.band === bandFilter);
  if (modeFilter) list = list.filter((s) => String(s.mode || '').toUpperCase() === modeFilter);
  if (q) list = list.filter((s) => callMatches(s.call, q));
  if (onlyNew) list = list.filter((s) => s.newDxcc || s.newBand);
  if (!list.length) {
    const hint = q
      ? `没有呼号包含 ${q} 的报点`
      : (onlyNew
        ? '没有符合条件的新目标报点；取消「只看新目标」可查看全部报点'
        : '当前没有报点');
    el.content.innerHTML = `<div class="empty">${esc(hint)}</div>`;
    return;
  }
  el.content.innerHTML = list.map(qsyRowHtml).join('');
}

function render() {
  if (!state) return;
  const scrollTop = el.content.scrollTop;
  renderStatus();
  renderBandOptions();
  renderModeOptions();
  if (activeTab === 'targets') renderTargets();
  else renderSpots();
  renderFooter();
  el.content.scrollTop = scrollTop;
}

function resetRefreshTimer() {
  nextRefreshAt = Date.now() + refreshMs;
}

function tickRefresh() {
  if (busy) {
    el.refreshTimer.textContent = '刷新中…';
    return;
  }
  if (hoverPaused) {
    el.refreshTimer.textContent = '悬停暂停';
    return;
  }
  const left = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
  el.refreshTimer.textContent = `${left}s 后刷新`;
  if (Date.now() >= nextRefreshAt) {
    resetRefreshTimer();
    void poll();
  }
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    state = await invoke('getState');
    lastOkAt = Date.now();
    lastError = '';
    render();
  } catch (error) {
    lastError = error && error.message ? error.message : String(error);
    if (!state) {
      el.statusline.textContent = `读取失败：${lastError}`;
    } else {
      el.statusline.innerHTML += ` <span class="err">· 更新失败 ${esc(lastError)}</span>`;
    }
  } finally {
    busy = false;
    resetRefreshTimer();
  }
}

async function doQsy(khz) {
  const n = Number(khz);
  if (!Number.isFinite(n) || n <= 0) return;
  try {
    await invoke('qsy', { khz: n });
    toast(`已 QSY → ${fmtFreq(n)}`);
  } catch (error) {
    toast(`QSY 失败：${error && error.message ? error.message : error}`, true);
  }
}

function bind() {
  el.tabTargets.addEventListener('click', () => {
    activeTab = 'targets';
    el.tabTargets.classList.add('active');
    el.tabSpots.classList.remove('active');
    render();
  });
  el.tabSpots.addEventListener('click', () => {
    activeTab = 'spots';
    el.tabSpots.classList.add('active');
    el.tabTargets.classList.remove('active');
    render();
  });
  el.onlyNew.addEventListener('change', render);
  el.bandFilter.addEventListener('change', render);
  el.modeFilter.addEventListener('change', render);
  el.callSearch.addEventListener('input', render);
  el.refreshInterval.addEventListener('change', () => {
    refreshMs = Math.max(3, Number(el.refreshInterval.value) || 15) * 1000;
    resetRefreshTimer();
    tickRefresh();
  });
  el.hideBtn.addEventListener('click', async () => {
    try {
      await invoke('hidePanel');
    } catch (error) {
      toast(`隐藏失败：${error && error.message ? error.message : error}`, true);
    }
  });
  el.content.addEventListener('mouseenter', () => { hoverPaused = true; tickRefresh(); });
  el.content.addEventListener('mouseleave', () => {
    hoverPaused = false;
    resetRefreshTimer();
    tickRefresh();
  });
  el.refreshBtn.addEventListener('click', async () => {
    try {
      state = await invoke('refresh');
      render();
      resetRefreshTimer();
      toast('已刷新');
    } catch (error) {
      toast(`刷新失败：${error && error.message ? error.message : error}`, true);
    }
  });
  el.content.addEventListener('click', (event) => {
    if (event.target.closest('select')) return;
    const btn = event.target.closest('[data-khz]');
    if (!btn) return;
    const khz = Number(btn.getAttribute('data-khz'));
    void doQsy(khz);
  });
  el.content.addEventListener('change', (event) => {
    const sel = event.target.closest('select.lookup-select');
    if (!sel || !sel.value) return;
    openExternal(sel.value);
    sel.value = '';
  });
}

bind();
void poll();
tickRefresh();
setInterval(tickRefresh, 1000);
