// app.js — page state, mock store, requests, tabs, polling and scene wiring.
import * as panels from './panels.js';
import { updateConversation } from './chat.js';
import { closeDay, renderStats } from './stats.js';

const SHOW_NOTES = false; // hidden for now: the tab, the button, the notes in Home
const TABS = ['home', 'stats', 'chats', ...(SHOW_NOTES ? ['notes'] : [])];
const REFRESH_MS = 30000;
const MOCK_MODE = new URLSearchParams(location.search).get('mock') === '1';

const els = {
  tabHome: document.getElementById('view-home'),
  tabStats: document.getElementById('view-stats'),
  tabChats: document.getElementById('view-chats'),
  tabNotes: document.getElementById('view-notes'),
  sceneHost: document.getElementById('scene-host'),
  sceneFallback: document.getElementById('scene-fallback'),
  sidePanel: document.getElementById('side-panel'),
  legend: document.getElementById('legend'),
  scanBanner: document.getElementById('scan-banner'),
  addNoteBtn: document.getElementById('add-note-btn'),
  toastRegion: document.getElementById('toast-region'),
  modalRoot: document.getElementById('modal-root'),
  tabs: Array.from(document.querySelectorAll('.tab')),
};

const state = {
  mock: MOCK_MODE,
  tab: tabFromHash(),
  universe: null,
  stats: null,
  loading: { universe: true, stats: true },
  loaded: { universe: false, stats: false },
  errors: { universe: null, stats: null },
  selectedId: null, // the planet in the side panel
  starId: null, // the project whose list the side panel shows, or showed before the planet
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
const numberFmt = new Intl.NumberFormat('en-GB');
const shortFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
const dateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

function fmtNumber(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return numberFmt.format(Number(n));
}

// 24.4K, 1.2M
function fmtShort(n) {
  return n == null || Number.isNaN(Number(n)) ? '—' : shortFmt.format(Number(n));
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return dateTimeFmt.format(d);
}

// As short as it can be for a list: 03:08, 22 Dec, 22 Dec 2025
function fmtWhen(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

function fmtPercent(share) {
  if (share == null || Number.isNaN(Number(share))) return '—';
  const p = Number(share) * 100;
  if (p <= 0) return '0%';
  if (p < 0.1) return '<0.1%';
  const digits = p < 1 ? 2 : 1;
  const text = new Intl.NumberFormat('en-GB', { maximumFractionDigits: digits }).format(p);
  return text + '%';
}

const TOKEN_ROWS = [
  ['input', 'Input'], ['output', 'Output'], ['reasoning', 'Reasoning'],
  ['cache_read', 'Cache read'], ['cache_write', 'Cache write'],
];

// [label, count] of every kind of token there is; not every tool reports every kind.
function tokenRows(tokens) {
  return TOKEN_ROWS.filter(([key]) => tokens[key]).map(([key, label]) => [label, tokens[key]]);
}

function toolName(tool) {
  if (tool === 'claude') return 'Claude';
  if (tool === 'opencode') return 'opencode';
  if (tool === 'agy') return 'Antigravity';
  return tool ? String(tool) : '—';
}

const SWARM_STATE_LABEL = {
  active: 'working',
  starting: 'starting',
  released: 'stopped',
  idle: 'idle',
  done: 'done',
};

function swarmStateLabel(s) {
  return SWARM_STATE_LABEL[s] || (s ? String(s) : 'unknown');
}

const SWARM_LEVEL_LABEL = { low: 'low', mid: 'medium', high: 'high' };

function swarmLevelLabel(level) {
  if (!level) return '—';
  return SWARM_LEVEL_LABEL[level] || String(level);
}

function tabFromHash() {
  const h = location.hash.replace(/^#/, '').toLowerCase();
  return TABS.includes(h) ? h : h === 'swarm' ? 'chats' : 'home'; // swarm: its name in old bookmarks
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

function toast(message, kind, action) {
  const node = el('div', { class: 'toast' + (kind ? ' toast-' + kind : '') }, el('span', { text: message }));
  if (action) {
    node.append(el('button', {
      type: 'button', class: 'btn btn-small', text: action.label,
      onclick: () => { node.remove(); action.run(); },
    }));
  }
  els.toastRegion.append(node);
  setTimeout(() => node.remove(), action ? 10000 : kind === 'error' ? 6500 : 3800);
}

// ---------------------------------------------------------------------------
// Mock store (changes are kept in memory)
// ---------------------------------------------------------------------------
const mock = {
  ready: null,
  baseUniverse: null,
  baseStats: null,
  baseSwarm: null,
  removed: new Set(),
  overrides: new Map(),
  extras: [],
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
    ]).then(([u, s, sw]) => {
      mock.baseUniverse = u;
      mock.baseStats = s;
      mock.baseSwarm = sw;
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

function mockUniverse() {
  const planets = mockCurrentPlanets();
  const sysMap = new Map();
  for (const s of mock.baseUniverse.systems || []) sysMap.set(s.id, { id: s.id, name: s.name });
  for (const p of planets) {
    if (p.system && !sysMap.has(p.system)) sysMap.set(p.system, { id: p.system, name: p.system });
  }
  return {
    generated_at: new Date().toISOString(),
    range: 'all',
    systems: Array.from(sysMap.values()),
    planets,
    scanning: !!(mock.baseUniverse && mock.baseUniverse.scanning),
  };
}

function mockStats() {
  return JSON.parse(JSON.stringify(mock.baseStats));
}

function mockSwarm() {
  return JSON.parse(JSON.stringify(mock.baseSwarm));
}

function mockSession(planet) {
  const now = new Date().toISOString();
  const id = planet.tool + ':demo-' + (mock.extras.length + 1);
  mock.extras.push({ ...planet, id, started: now, last: now });
  return { id, opened: 'demo' };
}

const MOCK_COMMANDS = [
  { name: 'compact', hint: '[what to keep]', about: 'Summarize the conversation to free up context' },
  { name: 'rename', hint: '<name>', about: 'Rename this session' },
  { name: 'init', hint: '', about: 'Write a CLAUDE.md for this project' },
  ...Array.from({ length: 12 }, (_, i) => ({ name: 'demo-plugin:skill-' + (i + 1), hint: '', about: 'A demo skill with a description that is too long for one line of the list, so that its end is cut off' })),
];

async function mockConversation(before) {
  const all = await fetch('./mock/conversation.json').then((r) => r.json());
  const end = before == null ? all.length : before;
  const start = Math.max(0, end - 40);
  return { messages: all.slice(start, end), start, total: all.length };
}

function mockNextRev() {
  mock.revSeq = (mock.revSeq || 0) + 1;
  return 'ee' + mock.revSeq.toString(16).padStart(10, '0');
}

function mockConflictError(note) {
  const err = new Error('This note was changed somewhere else.');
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
    title: payload.title || 'Untitled note',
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
  if (!cur) throw new Error('Note not found.');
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

function mockRename(id, title) {
  mock.overrides.set(id, { ...mockCurrentPlanets().find((p) => p.id === id), title });
}

function mockDestroy(id) {
  if (!mockCurrentPlanets().some((p) => p.id === id)) throw new Error('Planet not found.');
  mock.removed.add(id);
  return { ok: true };
}

function mockRestore(id) {
  mock.removed.delete(id);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------
// The page is read from disk on every load, but a running server keeps its old code.
function errorText(res, data) {
  const text = (data && data.error) || 'Server error (' + res.status + ').';
  return res.status === 404 && /\bAPI\b/.test(text)
    ? 'The running server is older than this page. Stop it with Ctrl+C, run "universe" again, then reload the page.' : text;
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new Error('Cannot reach the server.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) throw new Error(errorText(res, data));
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
    throw new Error('Cannot reach the server.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) {
    const err = new Error(errorText(res, data));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const api = {
  async getUniverse() {
    if (MOCK_MODE) return mockUniverse();
    return getJson('/api/universe?range=all');
  },
  async getStats() {
    if (MOCK_MODE) return mockStats();
    return getJson('/api/stats');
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
  async getConversation(id, before) {
    if (MOCK_MODE) return { ...app.findPlanet(id).isEmpty ? { messages: [], start: 0, total: 0 } : await mockConversation(before), changed: 'demo' };
    return getJson('/api/conversation/' + encodeURIComponent(id) + (before == null ? '' : '?before=' + before));
  },
  async openInOrca(id) {
    if (MOCK_MODE) return { opened: 'demo' };
    return sendJson('POST', '/api/open', { id });
  },
  async forkSession(id) {
    if (MOCK_MODE) return mockSession({ ...app.findPlanet(id), title: app.findPlanet(id).title + ' (fork)' });
    return sendJson('POST', '/api/fork', { id });
  },
  async newChat(system, tool) {
    if (MOCK_MODE) return mockSession({ title: 'New chat', system, tool, kind: 'session', moons: [], swarm: null, tokens: null, isEmpty: true });
    return sendJson('POST', '/api/new', { system, tool });
  },
  async getCommands(id) {
    if (MOCK_MODE) return MOCK_COMMANDS;
    return (await getJson('/api/conversation/' + encodeURIComponent(id) + '/commands')).commands;
  },
  async getSessionState(id) {
    if (MOCK_MODE) return { changed: 'demo', state: 'closed' };
    return getJson('/api/conversation/' + encodeURIComponent(id) + '/live');
  },
  async postToSession(id, text) {
    if (MOCK_MODE) {
      if (text.startsWith('/rename ')) mockRename(id, text.slice(8));
      else if (text !== '/compact') throw new Error('this is a demo.');
      return { opened: null };
    }
    return sendJson('POST', '/api/conversation/' + encodeURIComponent(id) + '/message', { text });
  },
  async postToSwarm(id, text, newBoss) {
    if (MOCK_MODE) {
      const { posts, members } = mock.baseSwarm;
      const to = ['boss', 'all', ...members.map((m) => m.name)].filter((n) => text.startsWith('@' + n + ' '));
      posts.push({ seq: posts.length + 1, at: new Date().toISOString(), from: 'user', to, text });
      mock.baseSwarm.live = { seq: posts.length, status: 'delivered', seen_by: [], working: ['boss'] };
      return { seq: posts.length, to, failed: [], opened: null, resumed: false };
    }
    return sendJson('POST', '/api/swarm/' + encodeURIComponent(id) + '/message', { text, new_boss: !!newBoss });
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
let openingSession = false;

// Asks Orca for a tab. One at a time, so that a double click does not open two.
async function openTab(request, starting, done) {
  if (openingSession) return;
  openingSession = true;
  toast(starting);
  try {
    const answer = await request();
    toast(done(answer), 'good');
    return answer;
  } catch (err) {
    toast(err.message || 'Could not open Orca.', 'error');
  } finally {
    openingSession = false;
  }
}

// Starts a session that has no log yet, and shows it.
async function startChat(request, starting, done) {
  const made = await openTab(request, starting, done);
  if (!made) return;
  await refresh();
  if (app.findPlanet(made.id)) app.openChat(made.id);
}

const commands = new Map(); // session id + command -> when it was sent; for as long as the same one must not be sent again
const commandQueue = new Map(); // session id -> its last command, which the next one waits for

const app = {
  state,
  els,
  mock: MOCK_MODE,
  fmtNumber, fmtShort, fmtDateTime, fmtWhen, fmtPercent, tokenRows, toolName, swarmStateLabel, swarmLevelLabel,
  el,
  toast,
  keepFocus,
  setPageInert,
  syncInset,

  getPlanets() { return (state.universe && state.universe.planets) || []; },
  // The planets of Home. A session that a swarm started circles around that swarm; without it, it stands only in Chats.
  shownPlanets() {
    return app.getPlanets().filter((p) => (SHOW_NOTES || p.kind !== 'note') && (!p.swarm || app.findPlanet(p.swarm.id)));
  },
  getSystems() { return (state.universe && state.universe.systems) || []; },
  findPlanet(id) {
    if (!id || !state.universe) return null;
    const key = String(id);
    return (state.universe.planets || []).find((p) => String(p.id) === key) || null;
  },

  isShown(id) { return app.shownPlanets().some((p) => String(p.id) === String(id)); },

  // A project is a star as long as it has a planet.
  findStar(id) {
    if (id == null || !app.shownPlanets().some((p) => p.system === id)) return null;
    return app.getSystems().find((s) => s.id === id) || null;
  },

  async refresh(opts) { return refresh(opts); },
  async ensureSwarm(id, opts) { return ensureSwarm(id, opts); },
  getSwarmEntry(id) { return state.swarmDetails.get(String(id)) || null; },
  getConversation(id, before) { return api.getConversation(id, before); },
  getSessionState(id) { return api.getSessionState(id); },
  getCommands(id) { return api.getCommands(id); },
  openChat(id) {
    panels.openChat(app.findPlanet(id), state.tab === 'home');
    if (location.hash === '#chats') applyTab('chats');
    else location.hash = '#chats';
  },

  // Resolves to null when the session has the message, else to what went wrong.
  async postToSession(id, text) {
    try {
      const { opened } = await api.postToSession(id, text);
      if (opened) toast('The session is open again in Orca, workspace ' + opened + '. The answer will appear here.', 'good');
      return null;
    } catch (err) {
      return err.message || 'something went wrong.';
    }
  },

  // Resolves to null when the message is on the board, else to what went wrong.
  async postToSwarm(id, text) {
    let res;
    try { res = await api.postToSwarm(id, text); } catch (err) {
      const asks = err.data && err.data.confirm === 'new_boss';
      if (!asks || !window.confirm(err.message + ' Start it?')) return err.message || 'something went wrong.';
      try { res = await api.postToSwarm(id, text, true); } catch (err2) { return err2.message || 'something went wrong.'; }
    }
    if (res.failed.length) toast('It is on the board, but Orca could not wake ' + res.failed.join(', ') + '.', 'error');
    else if (res.opened) {
      toast((res.resumed ? 'The boss is coming back in Orca, workspace ' : 'The old session was not found, so a new boss is starting in Orca, workspace ')
        + res.opened + '. The answer will appear here.', 'good');
    }
    await ensureSwarm(id, { force: true });
    return null;
  },

  openInOrca(planet) {
    return openTab(() => api.openInOrca(planet.id), 'Opening in Orca…',
      ({ opened }) => (opened ? 'Opened a new tab in Orca, workspace ' + opened + '.' : 'It is already open. Orca shows its tab now.'));
  },
  forkSession(planet) {
    return startChat(() => api.forkSession(planet.id), 'Making a copy…', () => 'This is the copy. The original stays as it is.');
  },
  newChat(system, name, tool) {
    return startChat(() => api.newChat(system, tool), 'Starting ' + toolName(tool) + ' in ' + name + '…',
      () => 'Write the first message. ' + toolName(tool) + ' runs in a tab of Orca behind the others.');
  },

  isCompacting(id) { return commands.has(id + ' /compact'); },
  // /compact or /rename <name>. Not through the outbox of the chat: this text never comes back as a message.
  async sendCommand(planet, text) {
    const { id } = planet;
    const key = id + ' ' + text;
    const [name] = text.split(' ');
    const to = ' to ' + toolName(planet.tool);
    if (commands.has(key)) { // a double click, or impatience
      if (Date.now() - commands.get(key) > 1500) toast('Still sending ' + name + to + '…');
      return;
    }
    const mark = (on) => {
      if (on) commands.set(key, Date.now()); else commands.delete(key);
      if (state.tab === 'chats') panels.renderChatsTab(app);
    };
    mark(true);
    toast('Sending ' + name + to + '…');
    const turn = Promise.resolve(commandQueue.get(id)).then(() => api.postToSession(id, text));
    commandQueue.set(id, turn.catch(() => {}));
    try {
      const { opened } = await turn;
      toast('Sent ' + name + to + '.' + (opened ? ' The session is open again in Orca, workspace ' + opened + '.' : ''), 'good');
      commands.set(key, Date.now());
      refresh();
    } catch (err) {
      mark(false);
      toast(name + ' was not sent: ' + (err.message || 'something went wrong.'), 'error');
      return;
    }
    setTimeout(() => { // the second click of a double click comes after a fast answer
      mark(false);
      if (name === '/rename') refresh(); // by now the log may have the name
    }, 1500);
  },

  openNoteModal(noteId) { panels.openNoteModal(app, noteId); },

  selectPlanet(id, opts) {
    const key = id == null ? null : String(id);
    if (!key) { closePanel({ overview: false }); return true; }
    const planet = app.findPlanet(key);
    if (planet && planet.swarm && !app.isShown(key)) return false; // no planet in Home
    if (state.selectedId !== key) {
      if (!panels.confirmDiscardPanel()) return false;
      panels.resetPanel();
    }
    if (planet && planet.system !== state.starId) state.starId = null;
    state.selectedId = key;
    if (scene) scene.select(key);
    if (state.tab !== 'home') {
      if (location.hash === '#home') applyTab('home');
      else location.hash = '#home';
    } else {
      renderActiveView(true);
    }
    if (opts && opts.focus && scene) scene.focus(key);
    return true;
  },

  // The list of a project. Returns false when the user keeps an unsaved note.
  openStar(id, opts) {
    if (!panels.confirmDiscardPanel()) return false;
    panels.resetPanel();
    state.starId = id;
    state.selectedId = null;
    if (scene) scene.select(null);
    panels.renderSidePanel(app);
    if (opts && opts.focus && scene) scene.focus(id);
    return true;
  },

  // Returns false when the user keeps an unsaved note.
  closePanel() {
    if (!panels.confirmDiscardPanel()) return false;
    closePanel({ overview: false });
    return true;
  },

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
          error: err.data.error || 'This note was changed somewhere else.',
        };
      }
      toast('Could not save the note: ' + (err.message || 'unknown error'), 'error');
      return { ok: false, error: err.message || 'Could not save the note.' };
    }
  },

  async createNote(payload) {
    try {
      const note = await api.createNote(payload);
      await refresh();
      return { ok: true, note };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not create the note.' };
    }
  },

  async destroyPlanet(id) {
    const key = String(id);
    if (state.destroying.has(key)) return { ok: false, error: 'It is being deleted already.' };
    state.destroying.add(key);
    try {
      let res;
      try {
        res = await api.destroy(key);
      } catch (err) {
        const msg = 'Not deleted: ' + (err.message || 'unknown error');
        toast(msg, 'error');
        return { ok: false, error: msg };
      }
      if (scene && state.tab === 'home' && state.sceneReady) {
        await Promise.race([
          Promise.resolve(scene.explode(key)).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
      if (state.selectedId === key) leavePlanet();
      if (panels.isModalOpenNote && panels.isModalOpenNote(key)) panels.closeModal(app);
      await refresh();
      if (res && res.in_trash === null) { toast('Closed. It had no messages.', 'good'); return { ok: true }; }
      toast(
        res && res.in_trash === false ? 'Its log was gone already, so it is only hidden now.' : 'Moved to the computer\'s trash.',
        'good',
        { label: 'Undo', run: () => app.restorePlanet(key) },
      );
      return { ok: true };
    } finally {
      state.destroying.delete(key);
    }
  },

  async restorePlanet(id) {
    try {
      await api.restore(String(id));
      await refresh();
      toast('Restored.', 'good');
      return { ok: true };
    } catch (err) {
      const msg = 'Could not restore it: ' + (err.message || 'unknown error');
      toast(msg, 'error');
      return { ok: false, error: msg };
    }
  },
};

// ---------------------------------------------------------------------------
// Scene wiring
// ---------------------------------------------------------------------------
function showSceneFallback(message) {
  els.sceneFallback.hidden = false;
  els.sceneFallback.replaceChildren(
    el('div', { class: 'fallback-card' }, [
      el('h2', { text: 'The 3D view cannot be shown' }),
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
          // Dropped by new data or a deletion, not by a click: doRefresh and destroyPlanet look after the panel.
          if (syncingScene || state.destroying.has(state.selectedId)) return false;
          return (!state.selectedId && !state.starId) || app.closePanel();
        }
        if (planet.kind === 'system') return app.openStar(planet.id);
        return app.selectPlanet(planet.id, { focus: false });
      },
      onMenu(planet, ev) {
        if (planet.kind !== 'note') panels.openChatMenu(app, ev, planet);
      },
    });
    state.sceneReady = true;
    state.sceneFailed = false;
    if (state.universe) {
      scene.setData(sceneData());
    }
    scene.setPaused(state.tab !== 'home');
    syncInset();
    updateUniverseOverlay();
    leaveLoadingScreen();
  } catch (err) {
    state.sceneFailed = true;
    state.sceneMessage = 'The 3D view did not load. Statistics and Chats still work.';
    showSceneFallback(state.sceneMessage);
    leaveLoadingScreen();
  }
}

// The scene keeps its middle in the part that the panel on the right leaves free.
function syncInset() {
  if (!scene || state.tab !== 'home') return;
  const { sidePanel, tabHome } = els;
  const atBottom = window.matchMedia('(max-width: 820px)').matches; // as in style.css
  scene.setInset(sidePanel.hidden || atBottom ? 0 : tabHome.clientWidth - sidePanel.offsetLeft);
}

function updateUniverseOverlay() {
  if (state.sceneFailed) {
    showSceneFallback(state.sceneMessage);
    return;
  }
  if (state.errors.universe && !state.universe) {
    els.sceneFallback.hidden = false;
    const box = el('div', { class: 'fallback-card' }, [
      el('h2', { text: 'The universe did not load' }),
      el('p', { text: state.errors.universe }),
      el('p', { class: 'muted', text: 'Check the server, then try again.' }),
    ]);
    const retry = el('button', { type: 'button', class: 'btn', text: 'Try again', onclick: () => refresh() });
    box.append(el('div', { style: 'margin-top:12px' }, retry));
    els.sceneFallback.replaceChildren(box);
    return;
  }
  if (state.loaded.universe && state.universe && app.shownPlanets().length === 0) {
    // Keep the scene visible; put a small note over it.
    let note = document.getElementById('universe-empty');
    if (!note) {
      note = el('div', { id: 'universe-empty', class: 'scene-note', role: 'status' });
      els.tabHome.append(note);
    }
    note.textContent = 'Nothing here yet. Your AI sessions show up as planets.';
    note.hidden = false;
    hideSceneFallback();
    return;
  }
  const emptyNote = document.getElementById('universe-empty');
  if (emptyNote) emptyNote.hidden = true;
  hideSceneFallback();
}

const firstScan = () => !!state.universe && state.universe.scanning && !state.universe.planets.length;

// The loading screen goes as soon as the open tab has something to show.
function leaveLoadingScreen() {
  const loader = document.getElementById('loader');
  if (!loader || (!state.universe && !state.errors.universe)) return;
  if (state.tab === 'home' && ((!state.sceneReady && !state.sceneFailed) || firstScan())) return;
  loader.animate({ opacity: 0 }, { duration: 200, fill: 'forwards' }).onfinish = () => loader.remove();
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
    ? 'Cannot reach the server. Showing old data.'
    : 'Reading your logs for the first time…';
  els.scanBanner.hidden = !scanning && !stale;
}

function sceneData() {
  const planets = app.shownPlanets();
  const used = new Set(planets.map((p) => p.system));
  return { range: state.universe.range, systems: app.getSystems().filter((s) => used.has(s.id)), planets };
}

let syncingScene = false;
function renderSceneData() {
  syncingScene = true;
  if (scene && state.sceneReady && state.universe) {
    try {
      scene.setData(sceneData());
    } catch (e) { /* keep UI usable */ }
  }
  syncingScene = false;
}

let firstScanTimer = 0;
async function doRefresh() {
  const [uRes, sRes] = await Promise.allSettled([
    api.getUniverse(),
    api.getStats(),
  ]);

  if (uRes.status === 'fulfilled') {
    state.universe = uRes.value;
    state.errors.universe = null;
    state.loaded.universe = true;
  } else {
    state.errors.universe = (uRes.reason && uRes.reason.message) || 'The universe did not load.';
  }
  state.loading.universe = false;

  if (sRes.status === 'fulfilled') {
    state.stats = sRes.value;
    state.errors.stats = null;
    state.loaded.stats = true;
  } else {
    state.errors.stats = (sRes.reason && sRes.reason.message) || 'The statistics did not load.';
  }
  state.loading.stats = false;

  // Keep the selection only while its planet still exists.
  if (state.selectedId && !app.isShown(state.selectedId)) {
    if (panels.isEditingNote() || state.destroying.has(state.selectedId)) {
      // Note being edited or destroy in progress: leave the panel alone for now.
    } else {
      leavePlanet();
    }
  }
  if (state.starId && !app.findStar(state.starId)) {
    if (state.selectedId) state.starId = null;
    else closePanel({ overview: false });
  }

  renderSceneData();
  renderTopbar();
  renderScanBanner();
  renderActiveView(false);
  clearTimeout(firstScanTimer);
  if (firstScan() && !document.hidden) firstScanTimer = setTimeout(refresh, 2000);

  // Refresh the open swarm board in the background.
  const board = panels.getOpenBoardId(app);
  if (board) ensureSwarm(board, { force: true, silent: true });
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
  // A request already under way may have missed what was just written.
  if (entry && entry.loading) return force ? entry.loading.then(() => ensureSwarm(id, opts)) : Promise.resolve(entry);
  const fresh = entry && entry.data && !entry.error && (Date.now() - entry.at) < 25000;
  if (fresh && !force) return Promise.resolve(entry);

  const next = { data: entry ? entry.data : null, error: null, loading: null, at: entry ? entry.at : 0 };
  state.swarmDetails.set(key, next);
  next.loading = api.getSwarm(key).then(
    (data) => {
      const same = entry && !entry.error && JSON.stringify(entry.data) === JSON.stringify(data);
      state.swarmDetails.set(key, { data: same ? entry.data : data, error: null, loading: false, at: Date.now() });
      if (!same) onSwarmUpdated(key);
      return state.swarmDetails.get(key);
    },
    (err) => {
      const prev = state.swarmDetails.get(key) || {};
      const message = (err && err.message) || 'The swarm board did not load.';
      state.swarmDetails.set(key, { data: prev.data || null, error: message, loading: false, at: 0 });
      if (!silent || !prev.data) onSwarmUpdated(key);
      return state.swarmDetails.get(key);
    }
  );
  return next.loading;
}

function onSwarmUpdated(id) {
  const key = String(id);
  if (state.tab === 'home' && state.selectedId === key && !panels.isEditingNote()) {
    panels.renderSidePanel(app);
  }
  if (state.tab === 'chats') {
    panels.renderChatsTab(app);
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
}

function renderTabVisibility() {
  const map = {
    home: els.tabHome,
    stats: els.tabStats,
    chats: els.tabChats,
    notes: els.tabNotes,
  };
  for (const [name, node] of Object.entries(map)) {
    node.hidden = name !== state.tab;
  }
}

function setPageInert(on) {
  for (const node of document.querySelectorAll('.topbar, #main, .skip-link')) node.inert = on;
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
  const caret = active.tagName === 'TEXTAREA' ? [active.selectionStart, active.selectionEnd] : null;
  const before = Array.from(host.querySelectorAll(FOCUSABLE));
  const index = Math.max(0, before.indexOf(active));
  const key = focusKey(active);
  const nth = before.slice(0, index).filter((n) => focusKey(n) === key).length;
  render();
  if (host.contains(document.activeElement)) return;
  const after = Array.from(host.querySelectorAll(FOCUSABLE));
  const target = after.filter((n) => focusKey(n) === key)[nth] || after[Math.min(index, after.length - 1)];
  if (target) target.focus({ preventScroll: true });
  if (caret && target && target.tagName === 'TEXTAREA') target.setSelectionRange(...caret);
}

function activeHost() {
  return { home: els.sidePanel, stats: els.tabStats, chats: els.tabChats, notes: els.tabNotes }[state.tab];
}

function renderActiveView(forcePanel) {
  keepFocus(activeHost(), () => renderActiveViewNow(forcePanel));
  leaveLoadingScreen();
}

function renderActiveViewNow(forcePanel) {
  renderScanBanner();
  if (state.tab === 'home') {
    updateUniverseOverlay();
    if (forcePanel || !panels.isEditingNote()) panels.renderSidePanel(app);
  } else if (state.tab === 'stats') {
    renderStats(els.tabStats, app);
  } else if (state.tab === 'chats') {
    panels.renderChatsTab(app);
  } else if (state.tab === 'notes') {
    panels.renderNotesTab(app);
  }
}

function applyTab(tab) {
  const next = TABS.includes(tab) ? tab : 'home';
  state.tab = next;
  if (next !== 'chats') document.body.classList.remove('focus-mode');
  renderTopbar();
  renderTabVisibility();
  if (scene && state.sceneReady) {
    try { scene.setPaused(next !== 'home'); } catch (e) { /* ignore */ }
  }
  if (next === 'home') {
    if (state.selectedId && !app.isShown(state.selectedId) && !panels.isEditingNote()) leavePlanet();
  }
  renderActiveView(true);
}

// From a planet to the list of its project if the user came from there, else out of the panel.
function leavePlanet(opts) {
  if (app.findStar(state.starId)) app.openStar(state.starId, { focus: true });
  else closePanel(opts);
}

function closePanel(opts) {
  const hadFocus = els.sidePanel.contains(document.activeElement);
  state.selectedId = null;
  state.starId = null;
  if (scene) scene.select(null);
  panels.resetPanel();
  panels.renderSidePanel(app);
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

document.getElementById('rearrange-btn').addEventListener('click', () => { if (scene) scene.rearrange(); });

document.getElementById('focus-exit').addEventListener('click', () => panels.leaveFocus(app));

els.addNoteBtn.addEventListener('click', () => panels.openNoteModal(app, null));

window.addEventListener('resize', syncInset);

window.addEventListener('hashchange', () => {
  applyTab(tabFromHash());
});

document.addEventListener('keydown', (ev) => {
  if (state.tab === 'chats' && ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && ev.key.toLowerCase() === 'b') {
    ev.preventDefault();
    if (!ev.repeat && !document.querySelector('dialog[open], .focus-mode')) panels.toggleList(app);
    return;
  }
  if (ev.key !== 'Escape' || ev.isComposing) return;
  if (document.querySelector('dialog[open]')) return; // the browser closes it
  if (panels.isModalOpen()) {
    ev.preventDefault();
    panels.requestCloseModal(app);
    return;
  }
  if (state.tab === 'home' && state.selectedId) {
    ev.preventDefault();
    if (panels.confirmDiscardPanel()) leavePlanet({ overview: true });
  } else if (state.tab === 'home' && state.starId) {
    ev.preventDefault();
    closePanel({ overview: true });
  } else if (state.tab === 'home' && scene && scene.back()) {
    ev.preventDefault();
  } else if (state.tab === 'stats' && closeDay(app, els.tabStats)) {
    ev.preventDefault();
  } else if (state.tab === 'chats' && panels.leaveFocus(app)) {
    ev.preventDefault();
  } else if (state.tab === 'chats' && panels.leaveChat()) {
    ev.preventDefault();
    location.hash = '#home';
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

// The chat on the screen, in Home or in Chats, should not lag behind: every 4 seconds, or 2 while an answer is awaited.
let boardTick = 0;
setInterval(() => {
  boardTick += 1;
  if (document.visibilityState !== 'visible') return;
  updateConversation(app, boardTick);
  const id = panels.getOpenBoardId(app);
  const entry = id && app.getSwarmEntry(id);
  if (!entry || entry.loading || !panels.isLive(app, id)) return;
  if (boardTick % 2 === 0 || panels.isWaiting(app, id)) ensureSwarm(id, { force: true, silent: true });
}, 2000);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  if (MOCK_MODE) {
    try { await loadMock(); } catch (e) { /* request layer will surface errors */ }
    // Test hook for the 409 note flow: simulate an edit from outside the page.
    // Example: __universeMock.bumpNoteRev('note:fake-note-0', { body: 'other text' })
    window.__universeMock = {
      bumpNoteRev(id, changes) {
        return mockBumpNoteRev(id, changes);
      },
    };
  }
  for (const node of document.querySelectorAll('[data-notes]')) node.hidden = !SHOW_NOTES;
  renderTopbar();
  renderTabVisibility();
  renderScanBanner();
  updateUniverseOverlay();
  initScene();
  refresh();
}

boot();
