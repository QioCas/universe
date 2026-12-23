// app.js — page state, mock store, requests, tabs, polling and scene wiring.
import * as panels from './panels.js';
import { renderStats } from './stats.js';

const TABS = ['universe', 'stats', 'swarm', 'notes', 'trash'];
const RANGE_LABEL = { '7d': '7 ngày', '30d': '30 ngày', all: 'Tất cả' };
const RANGE_PHRASE = { '7d': 'trong 7 ngày', '30d': 'trong 30 ngày', all: 'trong tất cả' };
const REFRESH_MS = 30000;
const MOCK_MODE = new URLSearchParams(location.search).get('mock') === '1';

const els = {
  tabUniverse: document.getElementById('view-universe'),
  tabStats: document.getElementById('view-stats'),
  tabSwarm: document.getElementById('view-swarm'),
  tabNotes: document.getElementById('view-notes'),
  tabTrash: document.getElementById('view-trash'),
  sceneHost: document.getElementById('scene-host'),
  sceneFallback: document.getElementById('scene-fallback'),
  sidePanel: document.getElementById('side-panel'),
  legend: document.getElementById('legend'),
  hoverLabel: document.getElementById('hover-label'),
  scanBanner: document.getElementById('scan-banner'),
  rangeSwitch: document.getElementById('range-switch'),
  addNoteBtn: document.getElementById('add-note-btn'),
  toastRegion: document.getElementById('toast-region'),
  modalRoot: document.getElementById('modal-root'),
  tabs: Array.from(document.querySelectorAll('.tab')),
};

const state = {
  mock: MOCK_MODE,
  tab: tabFromHash(),
  range: '7d',
  universe: null,
  stats: null,
  trash: null,
  loading: { universe: true, stats: true, trash: true },
  loaded: { universe: false, stats: false, trash: false },
  errors: { universe: null, stats: null, trash: null },
  selectedId: null,
  refreshing: false,
  refreshQueued: false,
  destroying: new Set(),
  swarmDetails: new Map(), // id -> {data, error, loading, at}
  sceneReady: false,
  sceneFailed: false,
  sceneMessage: '',
};

let scene = null;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
const numberFmt = new Intl.NumberFormat('vi-VN');
const dateTimeFmt = new Intl.DateTimeFormat('vi-VN', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

function fmtNumber(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return numberFmt.format(Number(n));
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return dateTimeFmt.format(d);
}

function fmtDate(dateStr) {
  if (!dateStr) return '—';
  const parts = String(dateStr).split('-');
  if (parts.length === 3) return parts[2] + '/' + parts[1];
  return String(dateStr);
}

function fmtPercent(share) {
  if (share == null || Number.isNaN(Number(share))) return '—';
  const p = Number(share) * 100;
  if (p <= 0) return '0%';
  if (p < 0.1) return '<0,1%';
  const digits = p < 1 ? 2 : 1;
  const text = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: digits }).format(p);
  return text + '%';
}

function toolName(tool) {
  if (tool === 'claude') return 'Claude';
  if (tool === 'opencode') return 'opencode';
  if (tool === 'agy') return 'agy';
  return tool ? String(tool) : '—';
}

const SWARM_STATE_LABEL = {
  active: 'đang làm',
  starting: 'đang khởi động',
  released: 'đã dừng',
  idle: 'rảnh',
  done: 'xong',
};

function swarmStateLabel(s) {
  return SWARM_STATE_LABEL[s] || (s ? String(s) : 'không rõ');
}

const SWARM_LEVEL_LABEL = { low: 'thấp', mid: 'trung bình', high: 'cao' };

function swarmLevelLabel(level) {
  if (!level) return '—';
  return SWARM_LEVEL_LABEL[level] || String(level);
}

function tabFromHash() {
  const h = location.hash.replace(/^#/, '').toLowerCase();
  return TABS.includes(h) ? h : 'universe';
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------
function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  if (children != null) {
    const list = Array.isArray(children) ? children : [children];
    for (const c of list) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }
  return node;
}

function toast(message, kind) {
  const node = el('div', { class: 'toast' + (kind ? ' toast-' + kind : ''), text: message });
  els.toastRegion.append(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6500 : 3800);
}

// ---------------------------------------------------------------------------
// Mock store (in-memory note / destroy / restore changes)
// ---------------------------------------------------------------------------
const mock = {
  ready: null,
  baseUniverse: null,
  baseStats: null,
  baseSwarm: null,
  baseTrash: null,
  removed: new Set(),
  overrides: new Map(),
  extras: [],
  destroyed: new Map(),
  trashExtra: [],
  baseTrashRemoved: new Set(),
  seq: 0,
};

function parseChecklist(body) {
  const out = [];
  for (const line of String(body || '').split('\n')) {
    const m = /^- \[([ xX])\] (.*)$/.exec(line.trim());
    if (m) out.push({ text: m[2], done: m[1].toLowerCase() === 'x' });
  }
  return out;
}

async function loadMock() {
  if (!mock.ready) {
    mock.ready = Promise.all([
      fetch('./mock/universe.json').then((r) => r.json()),
      fetch('./mock/stats.json').then((r) => r.json()),
      fetch('./mock/swarm.json').then((r) => r.json()),
      fetch('./mock/trash.json').then((r) => r.json()),
    ]).then(([u, s, sw, t]) => {
      mock.baseUniverse = u;
      mock.baseStats = s;
      mock.baseSwarm = sw;
      mock.baseTrash = t;
    });
  }
  await mock.ready;
}

function mockCurrentPlanets() {
  const planets = [];
  const seen = new Set();
  const add = (p) => {
    const id = String(p.id);
    if (seen.has(id) || mock.removed.has(id)) return;
    seen.add(id);
    planets.push(mock.overrides.get(id) || p);
  };
  for (const p of mock.baseUniverse.planets) add(p);
  for (const p of mock.extras) add(p);
  return planets;
}

function mockUniverse(range) {
  const planets = mockCurrentPlanets();
  const sysMap = new Map();
  for (const s of mock.baseUniverse.systems || []) sysMap.set(s.id, { id: s.id, name: s.name });
  for (const p of planets) {
    if (p.system && !sysMap.has(p.system)) sysMap.set(p.system, { id: p.system, name: p.system });
  }
  return {
    generated_at: new Date().toISOString(),
    range,
    systems: Array.from(sysMap.values()),
    planets,
    scanning: !!(mock.baseUniverse && mock.baseUniverse.scanning),
  };
}

function mockStats(range) {
  const copy = JSON.parse(JSON.stringify(mock.baseStats));
  copy.range = range;
  return copy;
}

function mockSwarm() {
  return JSON.parse(JSON.stringify(mock.baseSwarm));
}

function mockTrash() {
  const items = [];
  for (const it of mock.baseTrash.items || []) {
    if (!mock.baseTrashRemoved.has(it.id)) items.push(it);
  }
  for (const it of mock.trashExtra) {
    if (!mock.baseTrashRemoved.has(it.id)) items.push(it);
  }
  return { items };
}

function mockNextRev() {
  mock.revSeq = (mock.revSeq || 0) + 1;
  return 'ee' + mock.revSeq.toString(16).padStart(10, '0');
}

function mockConflictError(note) {
  const err = new Error('Ghi chú vừa được sửa ở nơi khác.');
  err.status = 409;
  err.data = { error: err.message, note: JSON.parse(JSON.stringify(note)) };
  return err;
}

function mockCreateNote(payload) {
  const now = new Date().toISOString();
  const stem = 'mock-' + (++mock.seq) + '-' + Date.now().toString(36);
  const body = payload.body || '';
  const note = {
    id: 'note:' + stem,
    kind: 'note',
    title: payload.title || 'Ghi chú không tên',
    system: payload.system == null ? null : payload.system,
    started: now,
    last: now,
    moons: parseChecklist(body),
    color: payload.color || 'gold',
    done: false,
    body,
    rev: mockNextRev(),
  };
  mock.extras.push(note);
  return JSON.parse(JSON.stringify(note));
}

function mockFindNote(id) {
  const key = String(id);
  if (mock.removed.has(key)) return null;
  const inExtras = mock.extras.find((p) => String(p.id) === key);
  if (inExtras) return mock.overrides.get(key) || inExtras;
  const base = mock.baseUniverse.planets.find((p) => String(p.id) === key);
  if (base) return mock.overrides.get(key) || base;
  return null;
}

function mockUpdateNote(stem, patch) {
  const id = 'note:' + stem;
  const cur = mockFindNote(id);
  if (!cur) throw new Error('Không tìm thấy ghi chú.');
  if (patch.rev !== undefined && cur.rev !== undefined && patch.rev !== cur.rev) {
    throw mockConflictError(cur);
  }
  const next = { ...cur, last: new Date().toISOString(), rev: mockNextRev() };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.body !== undefined) { next.body = patch.body; next.moons = parseChecklist(patch.body); }
  if (patch.color !== undefined) next.color = patch.color;
  if (patch.system !== undefined) next.system = patch.system;
  if (patch.done !== undefined) next.done = !!patch.done;
  mock.overrides.set(id, next);
  return JSON.parse(JSON.stringify(next));
}

// Mock-only helper to simulate an edit made outside the page (for 409 testing).
function mockBumpNoteRev(id, changes) {
  const key = String(id);
  const cur = mockFindNote(key);
  if (!cur) return null;
  const next = { ...cur, ...(changes || {}), last: new Date().toISOString(), rev: mockNextRev() };
  if (changes && changes.body !== undefined) next.moons = parseChecklist(changes.body);
  mock.overrides.set(key, next);
  return JSON.parse(JSON.stringify(next));
}

function mockDestroy(id) {
  const key = String(id);
  const planet = mockCurrentPlanets().find((p) => String(p.id) === key);
  if (!planet) throw new Error('Không tìm thấy hành tinh để phá hủy.');
  mock.destroyed.set(key, planet);
  mock.removed.add(key);
  mock.trashExtra.push({
    id: planet.id,
    kind: planet.kind,
    title: planet.title,
    destroyed_at: new Date().toISOString(),
  });
  return { ok: true };
}

function mockRestore(id) {
  const key = String(id);
  let item = (mock.baseTrash.items || []).find((x) => String(x.id) === key);
  if (item) mock.baseTrashRemoved.add(key);
  const extraIdx = mock.trashExtra.findIndex((x) => String(x.id) === key);
  if (extraIdx !== -1) {
    if (!item) item = mock.trashExtra[extraIdx];
    mock.trashExtra.splice(extraIdx, 1);
  }
  mock.baseTrashRemoved.add(key);
  mock.removed.delete(key);

  const knownDestroyed = mock.destroyed.get(key);
  const knownBase = (mock.baseUniverse.planets || []).find((p) => String(p.id) === key);
  const knownExtra = mock.extras.find((p) => String(p.id) === key);
  if (!knownDestroyed && !knownBase && !knownExtra) {
    // A base trash item that was never in the visible universe (mock only): synthesize it.
    const now = new Date().toISOString();
    const src = item || { id: key, kind: 'note', title: 'Đã khôi phục' };
    if (src.kind === 'note') {
      mock.extras.push({
        id: key, kind: 'note', title: src.title, system: null,
        started: src.destroyed_at || now, last: now, moons: [], color: 'gold', done: false, body: '',
        rev: mockNextRev(),
      });
    } else if (src.kind === 'swarm') {
      mock.extras.push({
        id: key, kind: 'swarm', title: src.title, system: null,
        started: src.destroyed_at || now, last: now, moons: [], board_path: '', level: 'high', posts_count: 0,
      });
    } else {
      mock.extras.push({
        id: key, kind: 'session', title: src.title, system: null,
        started: src.destroyed_at || now, last: now, moons: [], tool: 'claude', cwd: '~',
        model: 'claude-sonnet-5-6', turns: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
        steps: null, weight: 0, share: 0,
        resume: 'claude --resume ' + String(key).replace(/^claude:/, ''),
      });
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------
async function getJson(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new Error('Không kết nối được máy chủ.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) throw new Error((data && data.error) || 'Lỗi máy chủ (' + res.status + ').');
  return data;
}

async function sendJson(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Universe': '1', Accept: 'application/json' },
      body: JSON.stringify(body == null ? {} : body),
    });
  } catch (e) {
    throw new Error('Không kết nối được máy chủ.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'Lỗi máy chủ (' + res.status + ').');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const api = {
  async getUniverse(range) {
    if (MOCK_MODE) return mockUniverse(range);
    return getJson('/api/universe?range=' + encodeURIComponent(range));
  },
  async getStats(range) {
    if (MOCK_MODE) return mockStats(range);
    return getJson('/api/stats?range=' + encodeURIComponent(range));
  },
  async getSwarm(id) {
    if (MOCK_MODE) return mockSwarm();
    const full = String(id);
    try {
      return await getJson('/api/swarm/' + encodeURIComponent(full));
    } catch (err) {
      if (full.startsWith('swarm:')) {
        try {
          return await getJson('/api/swarm/' + encodeURIComponent(full.slice(6)));
        } catch (err2) { throw err; }
      }
      throw err;
    }
  },
  async getTrash() {
    if (MOCK_MODE) return mockTrash();
    return getJson('/api/trash');
  },
  async createNote(payload) {
    if (MOCK_MODE) {
      await loadMock();
      return mockCreateNote(payload);
    }
    return sendJson('POST', '/api/notes', payload);
  },
  async updateNote(stem, patch) {
    if (MOCK_MODE) {
      await loadMock();
      return mockUpdateNote(stem, patch);
    }
    return sendJson('PUT', '/api/notes/' + encodeURIComponent(stem), patch);
  },
  async destroy(id) {
    if (MOCK_MODE) {
      await loadMock();
      return mockDestroy(id);
    }
    return sendJson('POST', '/api/destroy', { id });
  },
  async restore(id) {
    if (MOCK_MODE) {
      await loadMock();
      return mockRestore(id);
    }
    return sendJson('POST', '/api/restore', { id });
  },
};

// ---------------------------------------------------------------------------
// App public object (passed to panels.js and stats.js)
// ---------------------------------------------------------------------------
const app = {
  state,
  els,
  mock: MOCK_MODE,
  get range() { return state.range; },
  rangeLabel() { return RANGE_LABEL[state.range] || state.range; },
  // The range the shown data was loaded for, which may lag behind the switch.
  rangePhrase() { return RANGE_PHRASE[(state.universe && state.universe.range) || state.range] || ''; },
  fmtNumber, fmtDateTime, fmtDate, fmtPercent, toolName, swarmStateLabel, swarmLevelLabel,
  el,
  toast,
  keepFocus,

  getUniverse() { return state.universe; },
  getSystems() { return (state.universe && state.universe.systems) || []; },
  findPlanet(id) {
    if (!id || !state.universe) return null;
    const key = String(id);
    return (state.universe.planets || []).find((p) => String(p.id) === key) || null;
  },

  async refresh(opts) { return refresh(opts); },
  async ensureSwarm(id, opts) { return ensureSwarm(id, opts); },
  getSwarmEntry(id) { return state.swarmDetails.get(String(id)) || null; },
  openNoteModal(noteId) { panels.openNoteModal(app, noteId); },

  selectPlanet(id, opts) {
    const key = id == null ? null : String(id);
    if (!key) { closePanel({ overview: false }); return; }
    if (state.selectedId !== key) {
      if (!panels.confirmDiscardPanel()) return;
      panels.resetPanel();
    }
    state.selectedId = key;
    if (state.tab !== 'universe') {
      if (location.hash === '#universe') applyTab('universe');
      else location.hash = '#universe';
    } else {
      renderActiveView(true);
    }
    if (opts && opts.focus && scene) scene.focus(key);
  },

  closePanel() { if (panels.confirmDiscardPanel()) closePanel({ overview: false }); },

  async updateNote(id, patch) {
    const stem = String(id).replace(/^note:/, '');
    try {
      const updated = await api.updateNote(stem, patch);
      await refresh();
      return { ok: true, note: updated };
    } catch (err) {
      if (err && err.status === 409 && err.data && err.data.note) {
        return {
          ok: false,
          conflict: true,
          current: err.data.note,
          error: err.data.error || 'Ghi chú vừa được sửa ở nơi khác.',
        };
      }
      toast('Không lưu được ghi chú: ' + (err.message || 'lỗi không rõ'), 'error');
      return { ok: false, error: err.message || 'Không lưu được ghi chú.' };
    }
  },

  async createNote(payload) {
    try {
      const note = await api.createNote(payload);
      await refresh();
      return { ok: true, note };
    } catch (err) {
      return { ok: false, error: err.message || 'Không tạo được ghi chú.' };
    }
  },

  async destroyPlanet(id) {
    const key = String(id);
    if (state.destroying.has(key)) return { ok: false, error: 'Đang phá hủy.' };
    state.destroying.add(key);
    try {
      // Send the request at once; the explosion only delays the refresh, never the removal.
      const show = scene && state.tab === 'universe' && state.sceneReady
        ? Promise.race([
          Promise.resolve(scene.explode(key)).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ])
        : Promise.resolve();
      try {
        await Promise.all([api.destroy(key).finally(() => show), show]);
      } catch (err) {
        // Bring the planet back with fresh data.
        await refresh();
        const msg = 'Không phá hủy được: ' + (err.message || 'lỗi không rõ') + '. Hành tinh đã được giữ lại.';
        toast(msg, 'error');
        return { ok: false, error: msg };
      }
      if (state.selectedId === key) closePanel({ overview: false });
      if (panels.isModalOpenNote && panels.isModalOpenNote(key)) panels.closeModal(app);
      await refresh();
      toast('Đã phá hủy. Có thể khôi phục trong Thùng rác.', 'good');
      return { ok: true };
    } finally {
      state.destroying.delete(key);
    }
  },

  async restorePlanet(id) {
    try {
      await api.restore(String(id));
      await refresh();
      toast('Đã khôi phục.', 'good');
      return { ok: true };
    } catch (err) {
      const msg = 'Không khôi phục được: ' + (err.message || 'lỗi không rõ');
      toast(msg, 'error');
      return { ok: false, error: msg };
    }
  },
};

// ---------------------------------------------------------------------------
// Scene wiring
// ---------------------------------------------------------------------------
function showSceneFallback(message, isError) {
  els.sceneFallback.hidden = false;
  els.sceneFallback.replaceChildren(
    el('div', { class: 'fallback-card' }, [
      el('h2', { text: isError ? 'Không hiển thị được cảnh 3D' : 'Vũ trụ' }),
      el('p', { text: message }),
    ])
  );
}

function hideSceneFallback() {
  els.sceneFallback.hidden = true;
  els.sceneFallback.replaceChildren();
}

async function initScene() {
  try {
    const mod = await import('./scene.js');
    scene = mod.createScene(els.sceneHost, {
      onSelect(planet) {
        if (!planet) {
          // Dropped by new data, not by a click: keep a note that is being edited.
          if (syncingScene && panels.isEditingNote()) return;
          if (state.selectedId) app.closePanel();
          return;
        }
        app.selectPlanet(planet.id, { focus: false });
      },
      onHover() {
        // The scene draws its own hover label; keep the page one hidden.
        els.hoverLabel.hidden = true;
      },
    });
    state.sceneReady = true;
    state.sceneFailed = false;
    if (state.universe) {
      scene.setData({ systems: state.universe.systems || [], planets: state.universe.planets || [] });
    }
    scene.setPaused(state.tab !== 'universe');
    updateUniverseOverlay();
  } catch (err) {
    state.sceneFailed = true;
    state.sceneMessage = 'Không tải được cảnh 3D. Các thẻ Thống kê, Swarm, Ghi chú và Thùng rác vẫn dùng được.';
    showSceneFallback(state.sceneMessage, true);
  }
}

function updateUniverseOverlay() {
  if (state.sceneFailed) {
    showSceneFallback(state.sceneMessage, true);
    return;
  }
  if (!state.loaded.universe && state.loading.universe && !state.universe) {
    showSceneFallback('Đang tải vũ trụ…', false);
    return;
  }
  if (state.errors.universe && !state.universe) {
    els.sceneFallback.hidden = false;
    const box = el('div', { class: 'fallback-card' }, [
      el('h2', { text: 'Không tải được vũ trụ' }),
      el('p', { text: state.errors.universe }),
      el('p', { class: 'muted', text: 'Kiểm tra máy chủ rồi thử lại.' }),
    ]);
    const retry = el('button', { type: 'button', class: 'btn', text: 'Thử lại', onclick: () => refresh() });
    box.append(el('div', { style: 'margin-top:12px' }, retry));
    els.sceneFallback.replaceChildren(box);
    return;
  }
  if (state.loaded.universe && state.universe && (state.universe.planets || []).length === 0) {
    // Keep the scene visible; put a small note over it.
    let note = document.getElementById('universe-empty');
    if (!note) {
      note = el('div', { id: 'universe-empty', class: 'scene-note', role: 'status' });
      els.tabUniverse.append(note);
    }
    note.textContent = 'Chưa có hành tinh nào trong khoảng này. Thử đổi khoảng thời gian hoặc thêm ghi chú.';
    note.hidden = false;
    hideSceneFallback();
    return;
  }
  const emptyNote = document.getElementById('universe-empty');
  if (emptyNote) emptyNote.hidden = true;
  hideSceneFallback();
}

// ---------------------------------------------------------------------------
// Refresh cycle
// ---------------------------------------------------------------------------
function renderScanBanner() {
  const scanning = !!(state.universe && state.universe.scanning);
  // Old data stays on screen when a refresh fails, so say that it is old.
  const stale = !!(state.errors.universe && state.universe);
  els.scanBanner.classList.toggle('is-error', stale);
  els.scanBanner.textContent = stale
    ? 'Không kết nối được máy chủ. Đang hiện dữ liệu cũ ' + app.rangePhrase() + '.'
    : 'Đang đọc log lần đầu…';
  els.scanBanner.hidden = !scanning && !stale;
}

let syncingScene = false;
function renderSceneData() {
  syncingScene = true;
  if (scene && state.sceneReady && state.universe) {
    try {
      scene.setData({ systems: state.universe.systems || [], planets: state.universe.planets || [] });
    } catch (e) { /* keep UI usable */ }
  }
  syncingScene = false;
}

async function doRefresh() {
  const range = state.range;
  const [uRes, sRes, tRes] = await Promise.allSettled([
    api.getUniverse(range),
    api.getStats(range),
    api.getTrash(),
  ]);

  if (uRes.status === 'fulfilled') {
    state.universe = uRes.value;
    state.errors.universe = null;
    state.loaded.universe = true;
  } else {
    state.errors.universe = (uRes.reason && uRes.reason.message) || 'Không tải được vũ trụ.';
  }
  state.loading.universe = false;

  if (sRes.status === 'fulfilled') {
    state.stats = sRes.value;
    state.errors.stats = null;
    state.loaded.stats = true;
  } else {
    state.errors.stats = (sRes.reason && sRes.reason.message) || 'Không tải được thống kê.';
  }
  state.loading.stats = false;

  if (tRes.status === 'fulfilled') {
    state.trash = tRes.value;
    state.errors.trash = null;
    state.loaded.trash = true;
  } else {
    state.errors.trash = (tRes.reason && tRes.reason.message) || 'Không tải được thùng rác.';
  }
  state.loading.trash = false;

  // Keep the selection only while its planet still exists.
  if (state.selectedId && !app.findPlanet(state.selectedId)) {
    if (panels.isEditingNote() || state.destroying.has(state.selectedId)) {
      // Note being edited or destroy in progress: leave the panel alone for now.
    } else {
      closePanel({ overview: false });
    }
  }

  renderSceneData();
  renderTopbar();
  renderScanBanner();
  renderActiveView(false);

  // Refresh open swarm details in the background.
  const swarmIds = new Set();
  if (state.selectedId) {
    const sel = app.findPlanet(state.selectedId);
    if (sel && sel.kind === 'swarm') swarmIds.add(sel.id);
  }
  const openBoard = panels.getOpenBoardId && panels.getOpenBoardId();
  if (openBoard && state.tab === 'swarm') swarmIds.add(openBoard);
  for (const id of swarmIds) {
    ensureSwarm(id, { force: true, silent: true });
  }
}

function refresh() {
  state.refreshQueued = true;
  if (state.refreshing) return refreshPromise;
  state.refreshing = true;
  refreshPromise = (async () => {
    while (state.refreshQueued) {
      state.refreshQueued = false;
      try { await doRefresh(); } catch (e) { /* defensive */ }
    }
  })().finally(() => {
    state.refreshing = false;
    refreshPromise = null;
  });
  return refreshPromise;
}
let refreshPromise = null;

function ensureSwarm(id, opts) {
  const key = String(id);
  const force = !!(opts && opts.force);
  const silent = !!(opts && opts.silent);
  const entry = state.swarmDetails.get(key);
  if (entry && entry.loading) return Promise.resolve(entry);
  const fresh = entry && entry.data && !entry.error && (Date.now() - entry.at) < 25000;
  if (fresh && !force) return Promise.resolve(entry);

  const next = { data: entry ? entry.data : null, error: null, loading: true, at: entry ? entry.at : 0 };
  state.swarmDetails.set(key, next);
  return api.getSwarm(key).then(
    (data) => {
      state.swarmDetails.set(key, { data, error: null, loading: false, at: Date.now() });
      onSwarmUpdated(key);
      return state.swarmDetails.get(key);
    },
    (err) => {
      const prev = state.swarmDetails.get(key) || {};
      const message = (err && err.message) || 'Không tải được bảng swarm.';
      state.swarmDetails.set(key, { data: prev.data || null, error: message, loading: false, at: 0 });
      if (!silent || !prev.data) onSwarmUpdated(key);
      return state.swarmDetails.get(key);
    }
  );
}

function onSwarmUpdated(id) {
  const key = String(id);
  if (state.tab === 'universe' && state.selectedId === key && !panels.isEditingNote()) {
    panels.renderSidePanel(app);
  }
  if (state.tab === 'swarm') {
    panels.renderSwarmTab(app);
  }
}

// ---------------------------------------------------------------------------
// Tabs and views
// ---------------------------------------------------------------------------
function renderTopbar() {
  for (const b of els.tabs) {
    const active = b.dataset.tab === state.tab;
    b.setAttribute('aria-selected', active ? 'true' : 'false');
    b.tabIndex = active ? 0 : -1;
  }
  for (const b of els.rangeSwitch.querySelectorAll('.range-btn')) {
    b.setAttribute('aria-pressed', b.dataset.range === state.range ? 'true' : 'false');
  }
}

function renderTabVisibility() {
  const map = {
    universe: els.tabUniverse,
    stats: els.tabStats,
    swarm: els.tabSwarm,
    notes: els.tabNotes,
    trash: els.tabTrash,
  };
  for (const [name, node] of Object.entries(map)) {
    node.hidden = name !== state.tab;
  }
}

// Views are rebuilt on every refresh. Put the keyboard focus back on the same control,
// or on its nearest neighbour if that control is gone.
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]';
function focusKey(node) {
  return node.tagName + '|' + (node.getAttribute('aria-label') || node.textContent.trim());
}
function keepFocus(host, render) {
  const active = document.activeElement;
  if (!active || active === document.body || !host.contains(active)) { render(); return; }
  const before = Array.from(host.querySelectorAll(FOCUSABLE));
  const index = Math.max(0, before.indexOf(active));
  const key = focusKey(active);
  const nth = before.slice(0, index).filter((n) => focusKey(n) === key).length;
  render();
  if (host.contains(document.activeElement)) return;
  const after = Array.from(host.querySelectorAll(FOCUSABLE));
  const target = after.filter((n) => focusKey(n) === key)[nth] || after[Math.min(index, after.length - 1)];
  if (target) target.focus({ preventScroll: true });
}

function activeHost() {
  return { universe: els.sidePanel, stats: els.tabStats, swarm: els.tabSwarm, notes: els.tabNotes, trash: els.tabTrash }[state.tab];
}

function renderActiveView(forcePanel) {
  keepFocus(activeHost(), () => renderActiveViewNow(forcePanel));
}

function renderActiveViewNow(forcePanel) {
  renderScanBanner();
  if (state.tab === 'universe') {
    updateUniverseOverlay();
    if (state.selectedId) {
      if (forcePanel || !panels.isEditingNote()) panels.renderSidePanel(app);
    } else {
      panels.renderSidePanel(app);
    }
  } else if (state.tab === 'stats') {
    renderStats(els.tabStats, app);
  } else if (state.tab === 'swarm') {
    panels.renderSwarmTab(app);
  } else if (state.tab === 'notes') {
    panels.renderNotesTab(app);
  } else if (state.tab === 'trash') {
    panels.renderTrashTab(app);
  }
}

function applyTab(tab) {
  const next = TABS.includes(tab) ? tab : 'universe';
  state.tab = next;
  renderTopbar();
  renderTabVisibility();
  if (scene && state.sceneReady) {
    try { scene.setPaused(next !== 'universe'); } catch (e) { /* ignore */ }
  }
  if (next === 'universe') {
    const sel = app.findPlanet(state.selectedId);
    if (state.selectedId && !sel && !panels.isEditingNote()) closePanel({ overview: false });
  }
  renderActiveView(true);
}

function closePanel(opts) {
  const hadFocus = els.sidePanel.contains(document.activeElement);
  state.selectedId = null;
  panels.resetPanel();
  panels.renderSidePanel(app);
  els.hoverLabel.hidden = true;
  if (opts && opts.overview && scene && state.sceneReady) {
    try { scene.focus(null); } catch (e) { /* ignore */ }
  }
  if (hadFocus) {
    const tab = els.tabs.find((b) => b.dataset.tab === state.tab);
    if (tab) tab.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------
for (const b of els.tabs) {
  b.addEventListener('click', () => {
    const tab = b.dataset.tab;
    if (location.hash === '#' + tab) applyTab(tab);
    else location.hash = '#' + tab;
  });
  b.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
    ev.preventDefault();
    const dir = ev.key === 'ArrowRight' ? 1 : -1;
    const idx = TABS.indexOf(b.dataset.tab);
    const nextTab = TABS[(idx + dir + TABS.length) % TABS.length];
    const nextBtn = els.tabs.find((x) => x.dataset.tab === nextTab);
    if (location.hash === '#' + nextTab) applyTab(nextTab);
    else location.hash = '#' + nextTab;
    if (nextBtn) nextBtn.focus();
  });
}

els.rangeSwitch.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.range-btn');
  if (!btn) return;
  const r = btn.dataset.range;
  if (!RANGE_LABEL[r] || r === state.range) return;
  state.range = r;
  renderTopbar();
  state.loading.stats = true;
  state.loading.universe = true;
  if (state.tab === 'universe' || state.tab === 'stats') {
    renderActiveView(true);
  }
  refresh();
});

els.addNoteBtn.addEventListener('click', () => panels.openNoteModal(app, null));

window.addEventListener('hashchange', () => {
  applyTab(tabFromHash());
});

document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (panels.isModalOpen()) {
    ev.preventDefault();
    panels.requestCloseModal(app);
    return;
  }
  if (panels.cancelConfirm(app, state.tab)) {
    ev.preventDefault();
    return;
  }
  if (state.tab === 'universe' && state.selectedId) {
    ev.preventDefault();
    if (panels.confirmDiscardPanel()) closePanel({ overview: true });
  }
});

document.querySelector('.skip-link').addEventListener('click', (ev) => {
  ev.preventDefault();
  document.getElementById('main').focus();
});

window.addEventListener('beforeunload', (ev) => {
  if (panels.hasUnsavedNote()) ev.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refresh();
  }
});

// Poll only while the tab is visible.
setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, REFRESH_MS);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  if (MOCK_MODE) {
    try { await loadMock(); } catch (e) { /* request layer will surface errors */ }
    // Test hook for the 409 note flow: simulate an edit from outside the page.
    // Example: __universeMock.bumpNoteRev('note:fake-note-0', { body: 'bản khác' })
    window.__universeMock = {
      bumpNoteRev(id, changes) {
        return mockBumpNoteRev(id, changes);
      },
    };
  }
  renderTopbar();
  renderTabVisibility();
  renderScanBanner();
  updateUniverseOverlay();
  initScene();
  refresh();
}

boot();
