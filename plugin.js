/**
 * tx5dr-spot-board — TX-5DR DX 报点板插件
 *
 * 报点源：
 *   - DX Cluster / SSB 集群：两个在线节点，节点清单参考 ng3k 公开目录
 *   - RBN：telnet.reversebeacon.net:7000（CW）/ :7001（数字）
 *   - PSK Reporter：mqtt.pskreporter.info:1883，订阅本台呼号与周边网格
 * 功能：
 *   - 读取本地日志（logbook:read），标记未通 DXCC 与新波段
 *   - 面板展示未通 DXCC 列表和全部报点，点击即可 QSY
 */

import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_NAME = 'tx5dr-spot-board';
const PAGE_ID = 'spot-board';
const PANEL_GROUP = 'spot-board-panel';
const TOGGLE_PAGE_ID = 'spot-toggle';
const MAIN_PANEL = {
    id: 'spot-board-panel',
    title: 'DX 报点',
    component: 'iframe',
    pageId: PAGE_ID,
    slot: 'main-right',
    width: 'full',
    icon: 'tower-broadcast',
};
const TOOLBAR_PANEL = {
    id: 'spot-board-toolbar',
    title: 'DX 报点',
    component: 'iframe',
    pageId: TOGGLE_PAGE_ID,
    slot: 'radio-control-toolbar',
    icon: 'tower-broadcast',
    openMode: 'popover',
    uiSize: 'sm',
};
let panelVisible = true;

function applyPanelContributions(ctx, visible) {
    if (!ctx?.ui?.setPanelContributions) return;
    panelVisible = visible !== false;
    ctx.ui.setPanelContributions(PANEL_GROUP, panelVisible ? [MAIN_PANEL, TOOLBAR_PANEL] : [TOOLBAR_PANEL]);
}

const DEFAULT_SETTINGS = {
    myCall: '',
    myGrid: '',
    clusterEnabled: true,
    clusterCustom: '',
    rbnEnabled: true,
    pskrEnabled: true,
    pskrRadiusKm: 300,
    spotTtlMinutes: 30,
    maxSpots: 300,
};

// 节点清单来自 ng3k 公开目录（2026-07-31 版）
const BUILTIN_NODES = [
    { host: 'dxspots.com', port: 7300, name: 'AE5E' },
    { host: 'dxc.ai9t.com', port: 7300, name: 'AI9T' },
    { host: 'cluster.n2wq.com', port: 7373, name: 'N2WQ' },
    { host: 'nd4x.com', port: 7373, name: 'ND4X' },
    { host: 'dx.w1nr.net', port: 23, name: 'W1NR' },
    { host: 'dxc.w4mya.us', port: 7373, name: 'W4MYA' },
    { host: 'dx.svs.com', port: 7300, name: 'W9AEK' },
    { host: 'dxc.wb3ffv.us', port: 7300, name: 'W9AEK2' },
];
const RBN_ENDPOINTS = [
    { host: 'telnet.reversebeacon.net', port: 7000, name: 'RBN CW', kind: 'cw' },
    { host: 'telnet.reversebeacon.net', port: 7001, name: 'RBN 数字', kind: 'digital' },
];

const BAND_RANGES = [
    ['160m', 1800, 2000], ['80m', 3500, 4000], ['60m', 5330, 5410], ['40m', 7000, 7300],
    ['30m', 10100, 10150], ['20m', 14000, 14350], ['17m', 18068, 18168], ['15m', 21000, 21450],
    ['12m', 24890, 24990], ['10m', 28000, 29700], ['6m', 50000, 54000], ['4m', 70000, 70500],
    ['2m', 144000, 148000],
];
const BAND_CENTER_KHZ = {
    '160m': 1825, '80m': 3573, '60m': 5357, '40m': 7074, '30m': 10136, '20m': 14074,
    '17m': 18100, '15m': 21074, '12m': 24915, '10m': 28074, '6m': 50313, '4m': 70100, '2m': 144174,
};
const REGION_BANDS = ['40m', '20m', '17m', '15m', '12m', '10m', '6m', '4m', '2m'];
const CLUSTER_SPOT_RE = /^DX de\s+([A-Z0-9/#-]+):\s+([\d.]+)\s+([A-Z0-9/]+)\s*(.*?)\s+(\d{4})Z\s*$/i;
const MODE_RE = /\b(CW|FT8|FT4|SSB|PHONE|USB|LSB|RTTY|PSK|PSK31|PSK63|FM|AM|JS8|WSPR|SSTV|DIGITAL)\b/i;

let log = null;
let ctxRef = null;
let settings = { ...DEFAULT_SETTINGS };

// ── DXCC / 核心库 ───────────────────────────────────────────────────────────
let core = null;
let entityByAdif = new Map();

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function appRootCandidates() {
    const self = fileURLToPath(import.meta.url);
    const selfDir = path.dirname(self);
    const roots = [];
    const push = (dir) => {
        if (dir && !roots.includes(dir)) roots.push(dir);
    };
    if (process.env.TX5DR_HOME) push(process.env.TX5DR_HOME);
    if (process.resourcesPath) {
        push(process.resourcesPath);
        push(path.join(process.resourcesPath, 'app'));
    }
    const exeDir = path.dirname(process.execPath);
    push(exeDir);
    push(path.join(exeDir, 'app'));
    push(path.join(exeDir, 'resources', 'app'));
    for (const arg of process.argv.slice(1)) {
        if (!arg || !arg.includes(path.sep)) continue;
        let dir = path.dirname(arg);
        for (let i = 0; i < 8; i += 1) {
            push(dir);
            dir = path.dirname(dir);
        }
    }
    let cwd = process.cwd();
    for (let i = 0; i < 5; i += 1) {
        push(cwd);
        cwd = path.dirname(cwd);
    }
    let d = selfDir;
    for (let i = 0; i < 5; i += 1) {
        push(d);
        d = path.dirname(d);
    }
    return roots;
}

async function loadCore() {
    if (core) return true;
    const fs = await import('node:fs');
    const roots = appRootCandidates();
    for (const root of roots) {
        for (const rel of ['node_modules/@tx5dr/core/dist/index.js', 'app/node_modules/@tx5dr/core/dist/index.js']) {
            const file = path.join(root, rel);
            if (!fs.existsSync(file)) continue;
            try {
                const mod = await import(pathToFileURL(file).href);
                if (typeof mod.getCallsignInfo === 'function' && typeof mod.listDXCCEntities === 'function') {
                    core = mod;
                    entityByAdif = new Map();
                    for (const e of mod.listDXCCEntities()) {
                        const code = Number(e.entityCode);
                        if (Number.isFinite(code)) entityByAdif.set(code, e);
                    }
                    log?.info?.(`[SpotBoard] 已载入 DXCC 索引 ${entityByAdif.size} 个实体`);
                    return true;
                }
            } catch (error) {
                log?.warn?.('[SpotBoard] 载入 core 失败', { file, error: errText(error) });
            }
        }
    }
    log?.warn?.('[SpotBoard] 找不到宿主 @tx5dr/core，未通 DXCC 判定将不可用');
    return false;
}

function resolveCall(call) {
    if (!core || !call) return null;
    try {
        const info = core.getCallsignInfo(String(call).toUpperCase());
        if (!info) return null;
        return {
            adif: Number(info.entityCode) || 0,
            nameZh: info.countryZh || info.country || '',
            nameEn: info.countryEn || info.country || '',
            flag: info.flag || '🌐',
            continent: Array.isArray(info.continent) ? (info.continent[0] || '') : (info.continent || ''),
            cqZone: Number(info.cqZone) || 0,
        };
    } catch {
        return null;
    }
}

function entityForAdif(adif) {
    const e = entityByAdif.get(Number(adif));
    if (!e) return null;
    return {
        adif: Number(adif),
        nameZh: e.countryZh || e.name || '',
        nameEn: e.countryEn || e.name || '',
        flag: e.flag || '🌐',
    };
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function readSettings(config) {
    const text = (key, fallback) => (typeof config?.[key] === 'string' && config[key].trim() ? config[key].trim() : fallback);
    const num = (key, fallback, min, max) => {
        const n = typeof config?.[key] === 'number' ? config[key] : Number.parseFloat(config?.[key]);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
    };
    const gridRaw = text('myGrid', DEFAULT_SETTINGS.myGrid).toUpperCase();
    return {
        myCall: text('myCall', DEFAULT_SETTINGS.myCall).toUpperCase().replace(/[^A-Z0-9/]/g, ''),
        myGrid: /^[A-R]{2}\d\d([A-X]{2})?$/.test(gridRaw) ? gridRaw : '',
        clusterEnabled: config?.clusterEnabled !== false,
        clusterCustom: text('clusterCustom', ''),
        rbnEnabled: config?.rbnEnabled !== false,
        pskrEnabled: config?.pskrEnabled !== false,
        pskrRadiusKm: num('pskrRadiusKm', DEFAULT_SETTINGS.pskrRadiusKm, 50, 800),
        spotTtlMinutes: num('spotTtlMinutes', DEFAULT_SETTINGS.spotTtlMinutes, 5, 180),
        maxSpots: num('maxSpots', DEFAULT_SETTINGS.maxSpots, 50, 1000),
    };
}

// ── 日志（已通 DXCC） ───────────────────────────────────────────────────────
const worked = {
    loaded: false, loading: false, at: 0, total: 0,
    dxcc: new Set(), byBand: new Map(), calls: new Set(), error: '',
};

function normBand(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (/^\d+m$/.test(s)) return s;
    return '';
}

async function refreshWorked(ctx) {
    if (worked.loading) return;
    worked.loading = true;
    try {
        if (!settings.myCall) {
            worked.error = '未设置本台呼号';
            return;
        }
        const access = ctx?.logbook?.forCallsign?.(settings.myCall);
        if (!access || typeof access.queryQSOs !== 'function') {
            worked.error = 'logbook 不可用（缺 logbook:read 权限或插件未启用）';
            return;
        }
        if (typeof access.awaitReady === 'function') {
            try { await access.awaitReady({ timeoutMs: 4000 }); } catch { /* 继续尝试查询 */ }
        }
        const list = await access.queryQSOs({});
        const dxcc = new Set();
        const byBand = new Map();
        const calls = new Set();
        let total = 0;
        for (const q of Array.isArray(list) ? list : []) {
            total += 1;
            const call = String(q?.callsign ?? q?.call ?? '').trim().toUpperCase();
            const band = normBand(q?.band);
            let id = Number(q?.dxccId ?? q?.dxcc ?? 0) || 0;
            if (!id && call) id = resolveCall(call)?.adif || 0;
            if (call) calls.add(call);
            if (id > 0) {
                dxcc.add(id);
                if (band) {
                    if (!byBand.has(band)) byBand.set(band, new Set());
                    byBand.get(band).add(id);
                }
            }
        }
        worked.dxcc = dxcc;
        worked.byBand = byBand;
        worked.calls = calls;
        worked.total = total;
        worked.at = Date.now();
        worked.loaded = true;
        worked.error = '';
        log?.info?.(`[SpotBoard] 日志已读：${total} 条，已通 DXCC ${dxcc.size} 个`);
    } catch (error) {
        worked.error = errText(error);
        log?.warn?.('[SpotBoard] 读日志失败：' + worked.error);
    } finally {
        worked.loading = false;
    }
}

// ── 报点池 ──────────────────────────────────────────────────────────────────
const spots = new Map();
let receivedCount = 0;
let firstSpotLogged = false;

function bandOfKhz(khz) {
    const f = Number(khz);
    if (!Number.isFinite(f) || f <= 0) return '';
    for (const [name, lo, hi] of BAND_RANGES) {
        if (f >= lo && f <= hi) return name;
    }
    return '';
}

function normalizeMode(value) {
    const v = String(value || '').trim().toUpperCase();
    if (!v) return '';
    if (v === 'PHONE' || v === 'USB' || v === 'LSB' || v === 'SSB') return 'SSB';
    return v;
}

function inferMode(comment) {
    const m = MODE_RE.exec(String(comment || ''));
    if (!m) return '';
    return normalizeMode(m[1]);
}

function upsertSpot(raw) {
    const call = String(raw.call || '').trim().toUpperCase().replace(/^[=:]+/, '');
    if (!call || !/^[A-Z0-9/]{3,15}$/.test(call) || call === settings.myCall) return;
    const khz = Math.round(Number(raw.khz) * 100) / 100;
    const band = raw.band || bandOfKhz(khz);
    if (!band) return;
    const key = `${call}|${band}`;
    const prev = spots.get(key);
    const now = Date.now();
    const hit = resolveCall(call);
    const adif = (hit?.adif) || Number(raw.adif) || prev?.adif || 0;
    const ent = adif ? entityForAdif(adif) : null;
    const spot = {
        call,
        khz: Number.isFinite(khz) && khz > 0 ? khz : (prev?.khz || BAND_CENTER_KHZ[band] || 0),
        band,
        mode: normalizeMode(raw.mode) || inferMode(raw.comment) || prev?.mode || '',
        comment: String(raw.comment || '').trim().slice(0, 80),
        spotter: String(raw.spotter || '').trim().slice(0, 24),
        source: raw.source || 'cluster',
        snr: typeof raw.snr === 'number' && Number.isFinite(raw.snr) ? raw.snr : (prev?.snr ?? null),
        hits: (prev?.hits || 0) + 1,
        firstAt: prev?.firstAt || now,
        at: now,
        adif,
        nameZh: hit?.nameZh || ent?.nameZh || '',
        nameEn: hit?.nameEn || ent?.nameEn || '',
        flag: hit?.flag || ent?.flag || '🌐',
        continent: hit?.continent || '',
        cqZone: hit?.cqZone || 0,
    };
    spots.set(key, spot);
    receivedCount += 1;
    if (spots.size > settings.maxSpots * 2) pruneSpots(true);
}

function pruneSpots(forceTrim) {
    const now = Date.now();
    const cut = now - settings.spotTtlMinutes * 60000;
    for (const [key, s] of spots) {
        if (s.at < cut) spots.delete(key);
    }
    if (forceTrim && spots.size > settings.maxSpots) {
        const sorted = [...spots.entries()].sort((a, b) => a[1].at - b[1].at);
        const remove = sorted.length - settings.maxSpots;
        for (let i = 0; i < remove; i += 1) spots.delete(sorted[i][0]);
    }
}

// ── 节点池：DX Cluster + RBN ────────────────────────────────────────────────
function makeNode(def, kind) {
    return {
        key: `${def.host}:${def.port}`,
        host: def.host,
        port: def.port,
        name: def.name,
        kind,
        socket: null,
        status: 'standby',
        loggedIn: false,
        lastData: 0,
        spots: 0,
        bytes: 0,
        retryAt: 0,
        skipUntil: 0,
        connectTimer: null,
        loginTimer: null,
        buffer: '',
    };
}

const clusterNodes = new Map();
const rbnNodes = new Map();

function parseCustomNodes(text) {
    const out = [];
    for (const part of String(text || '').split(/[\s,;]+/)) {
        const p = part.trim();
        if (!p) continue;
        const m = /^([^:\s]+)(?::(\d+))?$/.exec(p);
        if (!m) continue;
        out.push({ host: m[1], port: Number(m[2]) || 7373, name: m[1].slice(0, 12) });
    }
    return out;
}

function desiredClusterNodes() {
    const custom = parseCustomNodes(settings.clusterCustom);
    const list = custom.length ? custom : BUILTIN_NODES;
    return list.map((n) => makeNode(n, 'cluster'));
}

function syncClusterPool() {
    const desired = desiredClusterNodes();
    const wanted = new Set(desired.map((n) => n.key));
    for (const [key, node] of clusterNodes) {
        if (!wanted.has(key)) {
            closeNode(node);
            clusterNodes.delete(key);
        }
    }
    for (const node of desired) {
        if (!clusterNodes.has(node.key)) clusterNodes.set(node.key, node);
    }
}

function syncRbnPool() {
    const wanted = new Set(RBN_ENDPOINTS.map((n) => `${n.host}:${n.port}`));
    for (const [key, node] of rbnNodes) {
        if (!wanted.has(key)) {
            closeNode(node);
            rbnNodes.delete(key);
        }
    }
    for (const def of RBN_ENDPOINTS) {
        const key = `${def.host}:${def.port}`;
        if (!rbnNodes.has(key)) rbnNodes.set(key, makeNode(def, 'rbn'));
    }
}

function loginName(node) {
    if (node.kind === 'rbn') return settings.myCall;
    return `${settings.myCall}-${10 + Math.floor(Math.random() * 80)}`;
}

function closeNode(node) {
    if (!node) return;
    try { if (node.connectTimer) clearTimeout(node.connectTimer); } catch { /* ignore */ }
    try { if (node.loginTimer) clearTimeout(node.loginTimer); } catch { /* ignore */ }
    node.connectTimer = null;
    node.loginTimer = null;
    const sock = node.socket;
    node.socket = null;
    node.status = 'standby';
    node.loggedIn = false;
    node.buffer = '';
    if (sock) {
        try { sock.destroy(); } catch { /* ignore */ }
    }
}

function sendLogin(node) {
    const sock = node.socket;
    if (!sock || node.loggedIn) return;
    try {
        sock.write(`${loginName(node)}\r\n`);
        log?.info?.(`[SpotBoard] ${node.kind} 登录已发送 ${node.host}:${node.port}`);
    } catch { /* ignore */ }
}

function nodePostLogin(node) {
    if (node.loggedIn) return;
    node.loggedIn = true;
    node.lastData = Date.now();
    if (node.kind === 'cluster') {
        // 让 DXSpider/CC Cluster 附带 RBN skimmer 报点；不支持的节点忽略报错
        setTimeout(() => {
            if (node.socket && node.loggedIn) {
                try { node.socket.write('SET/SKIMMER\r\n'); } catch { /* ignore */ }
            }
        }, 900);
    }
}

function connectNode(node) {
    if (node.socket || node.status === 'connecting') return;
    node.status = 'connecting';
    node.loggedIn = false;
    node.buffer = '';
    node.bytes = 0;
    let sock;
    try {
        sock = net.createConnection({ host: node.host, port: node.port });
    } catch (error) {
        node.status = 'standby';
        node.retryAt = Date.now() + 30000;
        log?.warn?.(`[SpotBoard] 连接失败 ${node.host}:${node.port}: ${errText(error)}`);
        return;
    }
    node.socket = sock;
    sock.setEncoding('utf8');
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    node.connectTimer = setTimeout(() => {
        if (node.socket === sock && !node.loggedIn) {
            log?.warn?.(`[SpotBoard] 连接/登录超时 ${node.host}:${node.port}`);
            try { sock.destroy(); } catch { /* ignore */ }
        }
    }, 12000);
    sock.on('connect', () => {
        node.status = 'connected';
        node.lastData = Date.now();
        log?.info?.(`[SpotBoard] ${node.kind} 已连接 ${node.host}:${node.port}`);
        const tryLogin = () => {
            if (node.socket === sock && !node.loggedIn) sendLogin(node);
        };
        node.loginTimer = setTimeout(tryLogin, 700);
        setTimeout(tryLogin, 2200);
    });
    sock.on('data', (chunk) => {
        node.lastData = Date.now();
        node.bytes += chunk.length;
        node.buffer += chunk;
        if (node.buffer.length > 65536) node.buffer = node.buffer.slice(-32768);
        let idx;
        while ((idx = node.buffer.indexOf('\n')) >= 0) {
            const line = node.buffer.slice(0, idx).replace(/\r$/, '').trim();
            node.buffer = node.buffer.slice(idx + 1);
            if (line) handleNodeLine(node, line);
        }
        if (/login:\s*$/i.test(node.buffer) || /please enter your call:\s*$/i.test(node.buffer)) {
            node.buffer = '';
            if (!node.loggedIn) sendLogin(node);
        }
    });
    sock.on('error', (error) => {
        log?.warn?.(`[SpotBoard] ${node.kind} 错误 ${node.host}:${node.port}: ${errText(error)}`);
    });
    sock.on('close', () => {
        const wasLogged = node.loggedIn;
        const lastData = node.lastData;
        if (node.connectTimer) clearTimeout(node.connectTimer);
        if (node.loginTimer) clearTimeout(node.loginTimer);
        node.connectTimer = null;
        node.loginTimer = null;
        if (node.socket === sock) node.socket = null;
        node.status = 'standby';
        node.loggedIn = false;
        node.retryAt = Date.now() + 30000;
        if (wasLogged && lastData && Date.now() - lastData > 5 * 60000) {
            node.skipUntil = Date.now() + 12 * 3600 * 1000;
            log?.warn?.(`[SpotBoard] 节点静默超 5 分钟，跳过 12 小时：${node.host}:${node.port}`);
        }
    });
}

function handleNodeLine(node, line) {
    if (node.kind === 'rbn') {
        if (/hello|connected|welcome/i.test(line)) nodePostLogin(node);
    } else if (!node.loggedIn && (/hello\b|logged in|login: welcome|welcome to/i.test(line))) {
        nodePostLogin(node);
    }
    if (/login refused|too many|invalid callsign/i.test(line) && !node.loggedIn) {
        log?.warn?.(`[SpotBoard] ${node.host} 登录被拒：${line.slice(0, 120)}`);
    }
    const m = CLUSTER_SPOT_RE.exec(line);
    if (!m) return;
    if (!node.loggedIn) nodePostLogin(node);
    const [, spotter, freqText, callText, comment] = m;
    const khz = Number.parseFloat(freqText);
    const cleanCall = callText.toUpperCase();
    if (!Number.isFinite(khz) || !cleanCall || cleanCall === settings.myCall) return;
    const band = bandOfKhz(khz);
    if (!band) return;
    node.spots += 1;
    upsertSpot({
        call: cleanCall,
        khz,
        band,
        comment,
        spotter: spotter.replace(/-#?$/, ''),
        mode: node.kind === 'rbn' && node.port === 7000 ? 'CW' : inferMode(comment),
        source: node.kind === 'rbn' ? 'rbn' : 'cluster',
    });
}

function tickNodes() {
    const now = Date.now();
    if (settings.clusterEnabled && settings.myCall) {
        let active = 0;
        for (const node of clusterNodes.values()) {
            if (node.socket && node.status === 'connected') active += 1;
            else if (node.status === 'connecting') active += 1;
            if (node.socket && node.status === 'connected' && node.lastData && now - node.lastData > 5 * 60000) {
                log?.warn?.(`[SpotBoard] 集群节点 5 分钟无数据，切换：${node.host}:${node.port}`);
                node.skipUntil = now + 12 * 3600 * 1000;
                closeNode(node);
            }
        }
        if (active < 2) {
            const candidates = [...clusterNodes.values()]
                .filter((n) => !n.socket && n.status !== 'connecting' && n.retryAt <= now && n.skipUntil <= now)
                .sort((a, b) => (a.skipUntil - b.skipUntil) || a.spots - b.spots);
            for (const node of candidates) {
                if (active >= 2) break;
                connectNode(node);
                active += 1;
            }
        }
    } else {
        for (const node of clusterNodes.values()) if (node.socket || node.status !== 'standby') closeNode(node);
    }
    if (settings.rbnEnabled && settings.myCall) {
        for (const node of rbnNodes.values()) {
            if (!node.socket && node.retryAt <= now && node.skipUntil <= now) connectNode(node);
        }
    } else {
        for (const node of rbnNodes.values()) if (node.socket || node.status !== 'standby') closeNode(node);
    }
    pruneSpots(true);
    if (!firstSpotLogged && spots.size > 0) {
        firstSpotLogged = true;
        log?.info?.(`[SpotBoard] 已收到报点 ${spots.size} 条（累计 ${receivedCount} 次）`);
    }
    if (spots.size > 0 && now - lastSummaryLog > 60000) {
        lastSummaryLog = now;
        try {
            const s = buildState();
            const cl = s.sources.cluster.nodes.map((n) => `${n.name}${n.status === '使用中' ? '✓' : '·'}`).join(' ');
            log?.info?.(`[SpotBoard] 状态：报点 ${s.summary.spotCount} / 未通DXCC ${s.summary.targetCount} / 新波段 ${s.summary.newBandCount} / 已通 ${s.summary.workedDxcc} | 集群[${cl}] RBN ${s.sources.rbn.nodes.filter((n) => n.loggedIn).length}/2 PSKR ${s.sources.pskr.status}(${s.sources.pskr.msgs}帧)`);
        } catch { /* ignore */ }
    }
}

let lastSummaryLog = 0;

function nodeStatus(node) {
    if (node.socket) return node.loggedIn ? '使用中' : '连接中';
    if (node.skipUntil > Date.now()) return '跳过';
    return '待命';
}

// ── PSK Reporter MQTT ───────────────────────────────────────────────────────
const pskr = {
    sock: null,
    status: 'off', // off | connecting | connected | error
    error: '',
    retryAt: 0,
    topics: [],
    subQueue: [],
    subTimer: null,
    pingTimer: null,
    connectTimer: null,
    buf: Buffer.alloc(0),
    seen: new Map(),
    msgs: 0,
    spots: 0,
    connectedAt: 0,
};

function mqttRemLen(n) {
    const out = [];
    let v = n;
    do {
        let b = v % 128;
        v = Math.floor(v / 128);
        if (v > 0) b |= 0x80;
        out.push(b);
    } while (v > 0);
    return Buffer.from(out);
}
function mqttStr(s) {
    const b = Buffer.from(String(s), 'utf8');
    const l = Buffer.alloc(2);
    l.writeUInt16BE(b.length);
    return Buffer.concat([l, b]);
}
function mqttConnectPacket(clientId) {
    const body = Buffer.concat([mqttStr('MQTT'), Buffer.from([4, 2]), Buffer.from([0, 60]), mqttStr(clientId)]);
    return Buffer.concat([Buffer.from([0x10]), mqttRemLen(body.length), body]);
}
function mqttSubscribePacket(id, topics) {
    const parts = [Buffer.from([(id >> 8) & 0xff, id & 0xff])];
    for (const t of topics) parts.push(mqttStr(t), Buffer.from([0]));
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([0x82]), mqttRemLen(body.length), body]);
}

function grid4ToCenter(grid) {
    const g = String(grid || '').toUpperCase();
    if (!/^[A-R]{2}\d\d/.test(g)) return null;
    const lon = -180 + (g.charCodeAt(0) - 65) * 20 + (g.charCodeAt(2) - 48) * 2 + 1;
    const lat = -90 + (g.charCodeAt(1) - 65) * 10 + (g.charCodeAt(3) - 48) * 1 + 0.5;
    return { lat, lon };
}
function haversineKm(a, b) {
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
}
function grid4FromCell(latIdx, lonIdx) {
    const f2 = Math.floor(latIdx / 10);
    const d2 = latIdx % 10;
    const f1 = Math.floor(lonIdx / 10);
    const d1 = lonIdx % 10;
    if (f1 < 0 || f1 > 17 || f2 < 0 || f2 > 17 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9) return null;
    return `${String.fromCharCode(65 + f1)}${String.fromCharCode(65 + f2)}${d1}${d2}`;
}

function buildPskrTopics() {
    const topics = [];
    const call = settings.myCall;
    if (call) {
        // 我听到谁（rxCall=我）：直接作为报点候选
        topics.push(`pskr/filter/v2/+/+/+/${call}/#`);
    }
    const center = grid4ToCenter(settings.myGrid.slice(0, 4));
    if (center && settings.pskrRadiusKm > 0) {
        const latSpan = settings.pskrRadiusKm / 111;
        const lonSpan = settings.pskrRadiusKm / (111 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
        const latIdxLo = Math.floor((center.lat - latSpan + 90) / 1);
        const latIdxHi = Math.floor((center.lat + latSpan + 90) / 1);
        const lonIdxLo = Math.floor((center.lon - lonSpan + 180) / 2);
        const lonIdxHi = Math.floor((center.lon + lonSpan + 180) / 2);
        const grids = [];
        for (let li = latIdxLo; li <= latIdxHi; li += 1) {
            for (let oi = lonIdxLo; oi <= lonIdxHi; oi += 1) {
                const g = grid4FromCell(li, oi);
                if (!g) continue;
                const c = grid4ToCenter(g);
                if (c && haversineKm(center, c) <= settings.pskrRadiusKm + 40) grids.push(g);
            }
        }
        const limited = grids.slice(0, 90);
        for (const g of limited) {
            for (const band of REGION_BANDS) {
                // 接收方位于该网格：附近友台听到了谁 = 可抓的 DX 目标
                topics.push(`pskr/filter/v2/${band}/+/+/+/+/${g}/#`);
            }
        }
    }
    return topics;
}

function stopPskr() {
    if (pskr.subTimer) clearTimeout(pskr.subTimer);
    if (pskr.pingTimer) clearInterval(pskr.pingTimer);
    if (pskr.connectTimer) clearTimeout(pskr.connectTimer);
    pskr.subTimer = null;
    pskr.pingTimer = null;
    pskr.connectTimer = null;
    const sock = pskr.sock;
    pskr.sock = null;
    if (sock) { try { sock.destroy(); } catch { /* ignore */ } }
    pskr.status = settings.pskrEnabled ? 'error' : 'off';
}

function flushPskrSub() {
    const sock = pskr.sock;
    if (!sock || pskr.status !== 'connected' || !pskr.subQueue.length) return;
    const chunk = pskr.subQueue.shift();
    const id = 2 + (pskr.subId = (pskr.subId || 0) + 1);
    try {
        sock.write(mqttSubscribePacket(id & 0xffff, chunk));
    } catch { /* ignore */ }
    pskr.subTimer = setTimeout(flushPskrSub, 30);
}

function startPskr() {
    stopPskr();
    if (!settings.pskrEnabled) { pskr.status = 'off'; return; }
    const topics = buildPskrTopics();
    pskr.topics = topics;
    pskr.subQueue = [];
    if (!topics.length) {
        pskr.status = 'off';
        log?.warn?.('[SpotBoard] 未配置本台呼号或网格，PSK Reporter 未订阅');
        return;
    }
    for (let i = 0; i < topics.length; i += 25) pskr.subQueue.push(topics.slice(i, i + 25));
    pskr.error = '';
    pskr.retryAt = Date.now() + 5000;
    connectPskr();
}

function connectPskr() {
    if (!settings.pskrEnabled) { pskr.status = 'off'; return; }
    if (pskr.sock) return;
    pskr.status = 'connecting';
    pskr.buf = Buffer.alloc(0);
    let sock;
    try {
        sock = net.createConnection({ host: 'mqtt.pskreporter.info', port: 1883 });
    } catch (error) {
        pskr.status = 'error';
        pskr.error = errText(error);
        pskr.retryAt = Date.now() + 15000;
        return;
    }
    pskr.sock = sock;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    pskr.connectTimer = setTimeout(() => {
        if (pskr.sock === sock && pskr.status !== 'connected') {
            try { sock.destroy(); } catch { /* ignore */ }
        }
    }, 10000);
    sock.on('connect', () => {
        try { sock.write(mqttConnectPacket(`tx5dr-${settings.myCall}-${Math.floor(Math.random() * 9999)}`)); } catch { /* ignore */ }
    });
    sock.on('data', (chunk) => {
        pskr.buf = Buffer.concat([pskr.buf, chunk]);
        try {
            parseMqtt();
        } catch (error) {
            pskr.error = errText(error);
            log?.warn?.('[SpotBoard] PSKR MQTT 解析异常：' + pskr.error);
        }
    });
    sock.on('error', (error) => {
        pskr.error = errText(error);
        log?.warn?.('[SpotBoard] PSKR MQTT 错误：' + pskr.error);
    });
    sock.on('close', () => {
        if (pskr.sock === sock) {
            pskr.sock = null;
            pskr.status = 'error';
            if (pskr.subTimer) clearTimeout(pskr.subTimer);
            if (pskr.pingTimer) clearInterval(pskr.pingTimer);
            pskr.retryAt = Date.now() + 20000;
        }
    });
}

function parseMqtt() {
    // 逐个取出完整 MQTT 包
    while (pskr.buf.length >= 2) {
        const header = pskr.buf[0];
        const type = header >> 4;
        let mult = 1;
        let len = 0;
        let i = 1;
        let complete = false;
        while (i < pskr.buf.length && i <= 5) {
            const b = pskr.buf[i];
            i += 1;
            len += (b & 0x7f) * mult;
            mult *= 128;
            if ((b & 0x80) === 0) { complete = true; break; }
        }
        if (!complete) return;
        const total = i + len;
        if (pskr.buf.length < total) return;
        const body = pskr.buf.subarray(i, total);
        pskr.buf = pskr.buf.subarray(total);
        if (type === 2) {
            const code = body[1] ?? 0xff;
            if (code === 0) {
                if (pskr.connectTimer) clearTimeout(pskr.connectTimer);
                pskr.connectTimer = null;
                pskr.status = 'connected';
                pskr.connectedAt = Date.now();
                pskr.error = '';
                log?.info?.(`[SpotBoard] PSKR MQTT 已连接，订阅 ${pskr.topics.length} 条主题`);
                pskr.subQueue = [];
                for (let k = 0; k < pskr.topics.length; k += 25) pskr.subQueue.push(pskr.topics.slice(k, k + 25));
                flushPskrSub();
                if (pskr.pingTimer) clearInterval(pskr.pingTimer);
                pskr.pingTimer = setInterval(() => {
                    const s = pskr.sock;
                    if (s && pskr.status === 'connected') { try { s.write(Buffer.from([0xc0, 0])); } catch { /* ignore */ } }
                }, 30000);
            } else {
                pskr.status = 'error';
                pskr.error = `CONNACK ${code}`;
                try { pskr.sock?.destroy(); } catch { /* ignore */ }
            }
        } else if (type === 3) {
            const qos = (header >> 1) & 0x03;
            if (body.length < 2) continue;
            const tlen = body.readUInt16BE(0);
            if (body.length < 2 + tlen) continue;
            const topic = body.subarray(2, 2 + tlen).toString('utf8');
            let p = 2 + tlen;
            if (qos > 0) p += 2;
            const payload = body.subarray(p);
            handlePskrPublish(topic, payload);
        }
    }
}

function handlePskrPublish(topic, payloadBuf) {
    pskr.msgs += 1;
    const parts = String(topic).split('/');
    if (parts.length < 11) return;
    if (parts[0] !== 'pskr' || parts[1] !== 'filter' || parts[2] !== 'v2') return;
    const band = parts[3];
    const mode = parts[4];
    const txCall = parts[5];
    const rxCall = parts[6];
    const txDxcc = Number(parts[9]) || 0;
    if (!txCall || txCall === settings.myCall) return;
    if (!BAND_RANGES.some(([name]) => name === band)) return;
    let data = {};
    try { data = JSON.parse(payloadBuf.toString('utf8')); } catch { /* 只靠 topic 也能处理 */ }
    const sq = data.sq;
    const now = Date.now();
    if (sq !== undefined) {
        const prev = pskr.seen.get(sq);
        if (prev && now - prev < 60000) return;
        pskr.seen.set(sq, now);
        if (pskr.seen.size > 20000) {
            for (const [k, t] of pskr.seen) if (now - t > 60000) pskr.seen.delete(k);
        }
    }
    const freqHz = Number(data.f);
    const khz = Number.isFinite(freqHz) && freqHz > 0 ? freqHz / 1000 : (BAND_CENTER_KHZ[band] || 0);
    const snr = Number(data.rp);
    pskr.spots += 1;
    upsertSpot({
        call: txCall,
        khz,
        band,
        mode: normalizeMode(data.md) || normalizeMode(mode),
        comment: `heard by ${rxCall}`.slice(0, 80),
        spotter: rxCall,
        source: 'pskr',
        snr: Number.isFinite(snr) ? snr : null,
        adif: txDxcc,
    });
    void payloadBuf;
}

// ── 状态输出 ────────────────────────────────────────────────────────────────
function buildState() {
    pruneSpots(true);
    const now = Date.now();
    const list = [];
    const targetMap = new Map();
    let newBandKeys = new Set();
    for (const s of spots.values()) {
        const workedEver = s.adif > 0 && worked.dxcc.has(s.adif);
        const workedBand = s.adif > 0 && Boolean(worked.byBand.get(s.band)?.has(s.adif));
        // 日志还没读到时不下「未通」结论，避免把已通实体标成新目标
        const newDxcc = worked.loaded && s.adif > 0 && !workedEver;
        const newBand = worked.loaded && s.adif > 0 && workedEver && !workedBand;
        if (newBand) newBandKeys.add(`${s.adif}|${s.band}`);
        const row = {
            call: s.call, khz: s.khz, band: s.band, mode: s.mode, source: s.source,
            spotter: s.spotter, snr: s.snr, hits: s.hits, at: s.at,
            adif: s.adif, flag: s.flag, nameZh: s.nameZh, nameEn: s.nameEn,
            newDxcc, newBand, workedEver, workedBand,
        };
        list.push(row);
        if (newDxcc) {
            let t = targetMap.get(s.adif);
            if (!t) {
                t = {
                    adif: s.adif, flag: s.flag, nameZh: s.nameZh, nameEn: s.nameEn,
                    latestAt: 0, spots: [], bands: new Set(), calls: new Set(),
                };
                targetMap.set(s.adif, t);
            }
            t.latestAt = Math.max(t.latestAt, s.at);
            t.bands.add(s.band);
            t.calls.add(s.call);
            if (t.spots.length < 6) {
                t.spots.push({ call: s.call, khz: s.khz, band: s.band, mode: s.mode, source: s.source, at: s.at });
            }
        }
    }
    for (const t of targetMap.values()) {
        t.spots.sort((a, b) => b.at - a.at);
        t.bands = [...t.bands];
    }
    const targets = [...targetMap.values()].sort((a, b) => b.latestAt - a.latestAt || a.adif - b.adif);
    list.sort((a, b) => Number(b.newDxcc) - Number(a.newDxcc) || Number(b.newBand) - Number(a.newBand) || b.at - a.at);
    const nodes = (map) => [...map.values()].map((n) => ({
        key: n.key, host: n.host, port: n.port, name: n.name, status: nodeStatus(n),
        loggedIn: n.loggedIn, spots: n.spots, lastData: n.lastData || 0,
    }));
    return {
        now,
        settings: { myCall: settings.myCall, myGrid: settings.myGrid },
        summary: {
            spotCount: spots.size,
            targetCount: targets.length,
            newBandCount: newBandKeys.size,
            logTotal: worked.total,
            workedDxcc: worked.dxcc.size,
            totalDxcc: entityByAdif.size || 340,
            received: receivedCount,
        },
        sources: {
            cluster: { enabled: settings.clusterEnabled, nodes: nodes(clusterNodes) },
            rbn: { enabled: settings.rbnEnabled, nodes: nodes(rbnNodes) },
            pskr: {
                enabled: settings.pskrEnabled, status: pskr.status, error: pskr.error,
                topics: pskr.topics.length, msgs: pskr.msgs, spots: pskr.spots,
                grid: settings.myGrid, radius: settings.pskrRadiusKm,
            },
        },
        worked: { loaded: worked.loaded, at: worked.at, total: worked.total, dxcc: worked.dxcc.size, error: worked.error },
        targets: targets.slice(0, 120),
        spots: list.slice(0, Math.max(settings.maxSpots, 100)),
    };
}

// ── 插件定义 ────────────────────────────────────────────────────────────────
export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: '1.0.8',
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'DX 报点板：聚合 DX Cluster、RBN 与 PSK Reporter 报点，标出未通 DXCC 与新波段，点击即可 QSY。',
    permissions: ['network', 'logbook:read', 'radio:control'],
    panels: [],
    quickActions: [
        { id: 'reconnect', label: '重连报点源' },
        { id: 'reloadLog', label: '重读日志' },
    ],
    settings: {
        myCall: { type: 'string', default: DEFAULT_SETTINGS.myCall, label: '本台呼号（日志与登录用）', scope: 'global' },
        myGrid: { type: 'string', default: DEFAULT_SETTINGS.myGrid, label: '网格定位（PSKR 近区订阅）', scope: 'global' },
        clusterEnabled: { type: 'boolean', default: DEFAULT_SETTINGS.clusterEnabled, label: '启用 DX/SSB 集群节点', scope: 'global' },
        clusterCustom: { type: 'string', default: '', label: '自定义节点（host:port，逗号分隔；留空=内置 8 个）', scope: 'global' },
        rbnEnabled: { type: 'boolean', default: DEFAULT_SETTINGS.rbnEnabled, label: '启用 RBN 报点', scope: 'global' },
        pskrEnabled: { type: 'boolean', default: DEFAULT_SETTINGS.pskrEnabled, label: '启用 PSK Reporter MQTT', scope: 'global' },
        pskrRadiusKm: { type: 'number', default: DEFAULT_SETTINGS.pskrRadiusKm, min: 50, max: 800, label: 'PSKR 近区半径(km)', scope: 'global' },
        spotTtlMinutes: { type: 'number', default: DEFAULT_SETTINGS.spotTtlMinutes, min: 5, max: 180, label: '报点保留时长(分钟)', scope: 'global' },
        maxSpots: { type: 'number', default: DEFAULT_SETTINGS.maxSpots, min: 50, max: 1000, label: '面板最大报点数', scope: 'global' },
    },
    ui: {
        dir: 'ui',
        pages: [{
            id: PAGE_ID,
            title: 'DX 报点',
            entry: 'board.html',
            accessScope: 'operator',
            resourceBinding: 'none',
        }, {
            id: TOGGLE_PAGE_ID,
            title: 'DX 报点',
            entry: 'toggle.html',
            accessScope: 'operator',
            resourceBinding: 'none',
        }],
    },
    async onLoad(ctx) {
        log = ctx.log;
        ctxRef = ctx;
        settings = readSettings(ctx.config);
        if (!settings.myCall) {
            log?.warn?.('[SpotBoard] 未设置本台呼号：集群、RBN 与日志判定不会启动，请到插件设置填写呼号与网格');
        }
        try {
            applyPanelContributions(ctx, true);
        } catch (error) {
            log?.warn?.('[SpotBoard] 面板注册失败：' + errText(error));
        }
        try {
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    switch (action) {
                        case 'getState': {
                            if (!worked.loaded || Date.now() - worked.at > 45000) await refreshWorked(ctxRef);
                            return buildState();
                        }
                        case 'refresh': {
                            tickNodes();
                            await refreshWorked(ctxRef);
                            return buildState();
                        }
                        case 'qsy': {
                            const khz = Number(payload?.khz);
                            const hz = Math.round(khz * 1000);
                            if (!Number.isFinite(hz) || hz <= 0) throw new Error('无效频率');
                            if (!ctxRef.radioCommands?.submit) throw new Error('缺 radio:control 权限');
                            await ctxRef.radioCommands.submit({ type: 'set-frequency', frequency: hz });
                            log?.info?.(`[SpotBoard] QSY ${khz} kHz`);
                            return { ok: true };
                        }
                        case 'hidePanel': {
                            applyPanelContributions(ctxRef, false);
                            log?.info?.('[SpotBoard] 已隐藏 DX 报点面板（工具栏图标可重新显示）');
                            return { ok: true, visible: false };
                        }
                        case 'showPanel': {
                            applyPanelContributions(ctxRef, true);
                            log?.info?.('[SpotBoard] 已显示 DX 报点面板');
                            return { ok: true, visible: true };
                        }
                        case 'panelState': {
                            return { visible: panelVisible };
                        }
                        default:
                            throw new Error(`Unknown action: ${action}`);
                    }
                },
            });
        } catch (error) {
            log?.warn?.('[SpotBoard] 页面处理器注册失败：' + errText(error));
        }
        await loadCore();
        await refreshWorked(ctx);
        syncClusterPool();
        syncRbnPool();
        if (settings.pskrEnabled) startPskr();
        ctx.timers.set('tick', 5000);
        ctx.timers.set('logbook', 60000);
        tickNodes();
        log?.info?.(`[SpotBoard] 插件已加载：cluster=${settings.clusterEnabled} rbn=${settings.rbnEnabled} pskr=${settings.pskrEnabled} grid=${settings.myGrid} r=${settings.pskrRadiusKm}km`);
    },
    onUnload() {
        for (const node of clusterNodes.values()) closeNode(node);
        for (const node of rbnNodes.values()) closeNode(node);
        stopPskr();
        pskr.status = 'off';
        log?.info?.('[SpotBoard] 插件已卸载');
    },
    hooks: {
        onTimer(timerId, ctx) {
            if (timerId === 'tick') {
                tickNodes();
                if (pskr.status === 'error' && pskr.retryAt <= Date.now()) connectPskr();
                return undefined;
            }
            if (timerId === 'logbook') {
                return refreshWorked(ctx);
            }
            return undefined;
        },
        onConfigChange(_changes, ctx) {
            const prev = settings;
            settings = readSettings(ctx.config);
            syncClusterPool();
            syncRbnPool();
            if (!settings.clusterEnabled) for (const n of clusterNodes.values()) closeNode(n);
            if (!settings.rbnEnabled) for (const n of rbnNodes.values()) closeNode(n);
            if (prev.pskrEnabled !== settings.pskrEnabled
                || prev.myCall !== settings.myCall
                || prev.myGrid !== settings.myGrid
                || prev.pskrRadiusKm !== settings.pskrRadiusKm) {
                startPskr();
            }
            if (prev.myCall !== settings.myCall || !worked.loaded) {
                worked.loaded = false;
                return refreshWorked(ctx);
            }
            tickNodes();
            log?.info?.('[SpotBoard] 配置已更新');
            return undefined;
        },
        async onUserAction(actionId, _payload, ctx) {
            if (actionId === 'reconnect') {
                for (const n of clusterNodes.values()) { n.retryAt = 0; n.skipUntil = 0; closeNode(n); }
                for (const n of rbnNodes.values()) { n.retryAt = 0; n.skipUntil = 0; closeNode(n); }
                stopPskr();
                if (settings.pskrEnabled) startPskr();
                tickNodes();
                log?.info?.('[SpotBoard] 已手动重连全部报点源');
            } else if (actionId === 'reloadLog') {
                await refreshWorked(ctx);
            }
        },
    },
};
