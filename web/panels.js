// panels.js — side panel, note editor/modal, notes list, swarm board.
import {
  boardPerson, buildAvatar, buildChat, buildComposer, buildLogo, closeConversation, openConversation, placeConversation, renderMarkdown, swarmMessages,
} from './chat.js';
import { askDialog, openMenu } from './menu.js';

const COLOR_OPTIONS = [
  ['gold', 'Gold'],
  ['pink', 'Pink'],
  ['cyan', 'Cyan'],
  ['lime', 'Lime'],
  ['orange', 'Orange'],
  ['violet', 'Violet'],
];

const panel = {
  editing: false,
  draft: null,
  busy: false,
  saving: false,
  error: null,
  conflict: null,
  scroll: 0,
  token: 0,
};

const modal = {
  open: false,
  noteId: null,
  draft: null,
  error: null,
  conflict: null,
  busy: false,
  token: 0,
};

// focus: put the cursor in the writing box; reveal: scroll the list to the open chat; kind: what the list shows; showList: what a narrow screen shows; unfolded: projects and swarms that a chat was open in; shown: the chats in the order of the list
const chatsTab = { openId: null, kind: 'all', showList: true, fromHome: false, focus: false, reveal: false, unfolded: new Set(), shown: [] };
const drafts = new Map(); // board id -> { text, to } of a message being written
const outbox = new Map(); // board id -> { items: [{ text, to, at, after, error }], running } of messages not on the board yet
const notesTab = { filter: 'all', busyId: null, conflict: null };

let formCounter = 0;

// ---------------------------------------------------------------------------
// Small helpers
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

const NEW_SYSTEM = '__new__';

// The folder id `lab` is shown as `Lab` (see CONTRACT.md, Projects).
function systemName(id) {
  if (!id) return 'Other';
  return id === 'lab' ? 'Lab' : String(id);
}

function projectName(note) {
  return note.system ? systemName(note.system) : 'No project';
}

function draftSignature(d) {
  return JSON.stringify([d.title, d.body, d.color, d.system || null, !!d._newSystem]);
}

function withBase(draft) {
  draft._base = draftSignature(draft);
  return draft;
}

function draftFromNote(note) {
  return withBase({
    title: note.title || '',
    body: note.body || '',
    color: note.color || 'gold',
    system: note.system == null ? null : note.system,
    rev: note.rev,
  });
}

function emptyDraft() {
  return withBase({ title: '', body: '', color: 'gold', system: null });
}

function isDirty(draft) {
  return !!draft && draftSignature(draft) !== draft._base;
}

function draftProblem(draft) {
  if (!String(draft.title || '').trim()) return 'Enter a title.';
  if (draft._newSystem && !draft.system) return 'Enter a name for the new project.';
  return null;
}

const DISCARD_TEXT = 'This note has unsaved changes. Discard them?';

// True when nothing would be lost, or the owner agrees to lose it.
export function confirmDiscardPanel() {
  return !(panel.editing && isDirty(panel.draft)) || window.confirm(DISCARD_TEXT);
}

export function hasUnsavedNote() {
  return (panel.editing && isDirty(panel.draft)) || (modal.open && isDirty(modal.draft));
}

export function requestCloseModal(app) {
  if (modal.busy) return;
  if (isDirty(modal.draft) && !window.confirm(DISCARD_TEXT)) return;
  closeModal(app);
}

// Where the reader of the open board is; null = at the end. New posts scroll into view only at the end.
let postPlace = null;
function placePosts(node) {
  node.scrollTop = postPlace && !postPlace.atEnd ? postPlace.top : node.scrollHeight;
}
function watchPosts(node) {
  node.addEventListener('scroll', () => {
    if (!node.isConnected || !node.clientHeight) return; // a hidden page forgets where it was scrolled to
    postPlace = { top: node.scrollTop, atEnd: node.scrollTop + node.clientHeight >= node.scrollHeight - 24 };
  });
}

function buildConflictBox(buttons) {
  const actions = el('div', { class: 'confirm-actions' }, buttons.map((b) => el('button', {
    type: 'button',
    class: 'btn btn-small' + (b.primary ? ' btn-primary' : ''),
    text: b.label,
    disabled: !!b.disabled,
    onclick: b.onClick,
  })));
  return el('div', { class: 'confirm-box conflict-box', role: 'alert' }, [
    el('p', { text: 'This note was changed somewhere else.' }),
    actions,
  ]);
}

function buildBadge(text, extraClass) {
  return el('span', { class: 'badge' + (extraClass ? ' ' + extraClass : ''), text });
}

function buildChecklist(items, opts) {
  const onlyOpen = opts && opts.onlyOpen;
  const list = el('ul', { class: 'checklist' });
  for (const item of items || []) {
    if (onlyOpen && item.done) continue;
    const li = el('li', { class: item.done ? 'done' : '' }, [
      el('span', { class: 'box' + (item.done ? ' done' : ''), 'aria-hidden': 'true' }),
      el('span', { text: item.text || '' }),
    ]);
    list.append(li);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Note form (shared by side panel and modal)
// ---------------------------------------------------------------------------
function buildNoteForm(app, draft) {
  formCounter += 1;
  const formId = 'note-form-' + formCounter;
  const form = el('form', { class: 'note-form', id: formId, novalidate: true });

  const titleId = formId + '-title';
  const titleInput = el('input', {
    type: 'text', id: titleId, value: draft.title, placeholder: 'Short title', maxlength: '200',
    autocomplete: 'off',
  });
  titleInput.addEventListener('input', () => { draft.title = titleInput.value; });
  form.append(el('label', { class: 'field' }, [
    el('span', { text: 'Title' }),
    titleInput,
  ]));

  const bodyId = formId + '-body';
  const bodyInput = el('textarea', {
    id: bodyId, placeholder: 'Write your idea. Use - [ ] for a to-do.', rows: '8',
  });
  bodyInput.value = draft.body;
  bodyInput.addEventListener('input', () => { draft.body = bodyInput.value; });
  form.append(el('label', { class: 'field' }, [
    el('span', { text: 'Text (Markdown)' }),
    bodyInput,
  ]));

  const colorField = el('fieldset', { class: 'field', style: 'border:0;padding:0;margin:0 0 12px;' }, [
    el('span', { text: 'Color', style: 'display:block;margin-bottom:5px;font-size:12.5px;color:var(--muted);' }),
  ]);
  const colorPicker = el('div', { class: 'color-picker', role: 'radiogroup', 'aria-label': 'Note color' });
  for (const [value, label] of COLOR_OPTIONS) {
    const inputId = formId + '-color-' + value;
    const input = el('input', { type: 'radio', name: formId + '-color', id: inputId, value });
    input.checked = draft.color === value;
    input.addEventListener('change', () => {
      if (input.checked) draft.color = value;
    });
    const swatch = el('label', { class: 'color-swatch', for: inputId }, [
      el('span', { class: 'color-dot color-' + value, 'aria-hidden': 'true' }),
      label,
    ]);
    colorPicker.append(el('span', { class: 'color-option' }, [input, swatch]));
  }
  colorField.append(colorPicker);
  form.append(colorField);

  const systemSelect = el('select', { id: formId + '-system' });
  systemSelect.append(el('option', { value: '', text: 'No project' }));
  const seen = new Set();
  for (const s of app.getSystems()) {
    if (!s || s.id == null || seen.has(s.id)) continue;
    seen.add(s.id);
    systemSelect.append(el('option', { value: s.id, text: s.name != null ? s.name : s.id }));
  }
  if (draft.system && !draft._newSystem && !seen.has(draft.system)) {
    systemSelect.append(el('option', { value: draft.system, text: systemName(draft.system) }));
  }
  // A note may name a project that has no session yet: it gets its own star.
  systemSelect.append(el('option', { value: NEW_SYSTEM, text: '+ New project…' }));
  const newSystem = el('input', {
    type: 'text', maxlength: '40', placeholder: 'Name of the new project, for example MATH-1', 'aria-label': 'Name of the new project',
  });
  newSystem.hidden = !draft._newSystem;
  if (draft._newSystem) newSystem.value = draft.system || '';
  systemSelect.value = draft._newSystem ? NEW_SYSTEM : (draft.system == null ? '' : String(draft.system));
  newSystem.addEventListener('input', () => { draft.system = newSystem.value.trim() || null; });
  systemSelect.addEventListener('change', () => {
    const isNew = systemSelect.value === NEW_SYSTEM;
    newSystem.hidden = !isNew;
    draft._newSystem = isNew;
    if (isNew) {
      draft.system = newSystem.value.trim() || null;
      newSystem.focus();
    } else {
      draft.system = systemSelect.value === '' ? null : systemSelect.value;
    }
  });
  form.append(el('label', { class: 'field' }, [
    el('span', { text: 'Project' }),
    systemSelect,
  ]));
  form.append(newSystem);

  form.addEventListener('submit', (ev) => ev.preventDefault());
  form._noteDraft = draft;
  return form;
}

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------
export function isEditingNote() {
  return panel.editing;
}

export function resetPanel() {
  panel.editing = false;
  panel.draft = null;
  panel.busy = false;
  panel.saving = false;
  panel.error = null;
  panel.conflict = null;
  panel.token += 1;
  const inner = document.querySelector('#side-panel .panel-inner');
  if (inner) inner.scrollTop = 0;
}

function rerenderPanel(app) {
  renderSidePanel(app);
}

function buildPanelHeader(app, planet) {
  const close = el('button', {
    type: 'button', class: 'panel-close', 'aria-label': 'Close details', text: '×',
    onclick: () => app.closePanel(),
  });
  const star = app.findStar(planet.system);
  return el('div', { class: 'panel-head' }, [
    star ? el('button', {
      type: 'button', class: 'panel-up', 'aria-label': 'Back to ' + star.name,
      onclick: () => {
        if (!app.openStar(star.id, { focus: true })) return;
        const row = app.els.sidePanel.querySelector('[data-chat="' + CSS.escape(planet.id) + '"]') || app.els.sidePanel.querySelector('.panel-close');
        row.focus();
      },
    }, [el('span', { class: 'chevron', 'aria-hidden': 'true' }), star.name]) : null,
    close,
    el('h2', { text: planet.title || planet.id || '' }),
  ]);
}

// What it runs on, under the title: "Antigravity · gemini-helium-high · 77 steps".
function buildSubtitle(app, tool, facts) {
  return el('p', { class: 'panel-sub' }, [buildLogo(app, tool, 16), el('span', { text: facts.filter(Boolean).join(' · ') })]);
}

function buildTokens(app, planet) {
  if (!planet.tokens) return el('p', { class: 'muted small', text: 'This session has no token counts.' });
  return el('table', { class: 'token-table' }, el('tbody', null, app.tokenRows(planet.tokens).map(([label, value]) => el('tr', null, [
    el('th', { scope: 'row', text: label }),
    el('td', { text: app.fmtShort(value), title: app.fmtNumber(value) }),
  ]))));
}

// Each swarm with its sessions after it, and every other chat alone. From chats with the newest first,
// a team gets the place of the newest in it.
function chatTeams(chats) {
  const ids = new Set(chats.map((c) => c.id));
  const teams = new Map();
  for (const chat of chats) {
    const lead = chat.swarm && ids.has(chat.swarm.id) ? chat.swarm.id : chat.id;
    if (!teams.has(lead)) teams.set(lead, []);
    if (chat.id === lead) teams.get(lead).unshift(chat); else teams.get(lead).push(chat);
  }
  return Array.from(teams.values());
}

// What the user folds or unfolds stays that way; else a project or swarm is unfolded once one of its chats was open.
function isUnfolded(key) { return layout.folds.has(key) ? layout.folds.get(key) : chatsTab.unfolded.has(key); }

// The list of Chats or of a star. pick(chat) runs on a click, redraw() after a swarm was folded or unfolded.
function buildPickList(app, chats, pick, redraw, currentId) {
  const item = (chat) => buildChatButton(app, chat, () => pick(chat), chat.id === currentId);
  return el('ul', { class: 'pick-list' }, chatTeams(chats).map(([lead, ...sessions]) => {
    const row = item(lead);
    if (!sessions.length) return row;
    const open = isUnfolded(lead.id);
    row.classList.add('pick-team');
    row.append(el('button', {
      type: 'button', class: 'team-fold' + (!open && sessions.some((c) => c.id === currentId) ? ' has-current' : ''),
      'aria-expanded': String(open), 'aria-label': 'Sessions of ' + (lead.title || lead.id) + ': ' + sessions.length, title: open ? 'Hide its sessions' : 'Show its sessions',
      onclick: () => { layout.folds.set(lead.id, !open); saveLayout(); redraw(); },
    }, [String(sessions.length), el('span', { class: 'chevron', 'aria-hidden': 'true' })]));
    if (open) row.append(el('ul', { class: 'pick-list', 'aria-label': 'Sessions of this swarm' }, sessions.map(item)));
    return row;
  }));
}

// One conversation in that list.
function buildChatButton(app, chat, onclick, current) {
  return el('li', null, el('button', {
    type: 'button', class: 'room-pick', dataset: { chat: chat.id }, 'aria-current': current ? 'true' : null, onclick,
    oncontextmenu: (ev) => openChatMenu(app, ev, chat),
  }, [
    buildLogo(app, chat.tool, 18, chat.kind === 'swarm' ? 'Swarm' : app.toolName(chat.tool)),
    el('span', { class: 'room-pick-title', text: chat.title || chat.id, title: chat.title }),
    liveNames(chat.moons || []).length ? el('span', { class: 'state-dot state-active', role: 'img', 'aria-label': 'working' }) : null,
    el('span', { class: 'room-pick-meta', text: app.fmtWhen(chat.last), title: app.fmtDateTime(chat.last) }),
  ]));
}

export function openChatMenu(app, ev, chat) {
  const name = app.toolName(chat.tool);
  openMenu(app, ev, chat.id, chat.title || chat.id, [
    { label: 'Focus', run: () => { document.body.classList.add('focus-mode'); app.openChat(chat.id); } },
    ...(chat.kind === 'swarm' ? [] : [
      { label: 'Reveal in Orca', run: () => app.openInOrca(chat) },
      { label: 'Fork', run: () => app.forkSession(chat) },
      {
        label: 'Rename',
        run: () => askDialog(app, {
          id: chat.id, title: 'Rename this session', text: 'The name goes to ' + name + ' as /rename. A closed session opens in Orca for this.', value: chat.title || '', action: 'Rename',
          run: (title) => app.sendCommand(chat, '/rename ' + title),
        }),
      },
      { label: 'Compact', run: () => app.sendCommand(chat, '/compact') },
    ]),
    { label: 'Delete', danger: true, run: () => deleteNow(app, chat) },
  ]);
}

// Nothing is asked first: the message after it offers Undo.
function deleteNow(app, planet) {
  app.toast('Deleting…');
  return app.destroyPlanet(planet.id);
}

// The next chat takes the place of a deleted one, with its Delete under the pointer and in focus: a double click or a held key must not reach it.
function buildDeleteButton(app, planet, small) {
  return el('button', {
    type: 'button', class: 'btn btn-danger' + (small ? ' btn-small' : ''), text: 'Delete',
    onclick: (ev) => { if (ev.detail < 2) deleteNow(app, planet); },
    onkeydown: (ev) => { if (ev.repeat) ev.preventDefault(); },
  });
}

function buildDestroySection(app, parent, planet) {
  parent.append(el('div', { class: 'panel-actions' }, [el('span', { class: 'spacer' }), buildDeleteButton(app, planet)]));
  if (panel.error) {
    parent.append(el('div', { class: 'error-text', role: 'alert', text: panel.error }));
  }
}

// The conversations of one project, newest first.
function buildStarPanel(app, star) {
  const chats = chatsOf(app.shownPlanets()).filter((p) => p.system === star.id);
  const swarms = chats.filter((p) => p.kind === 'swarm').length;
  const count = (n, word) => (n ? n + ' ' + word + (n === 1 ? '' : 's') : null);
  return el('div', { class: 'panel-inner' }, [
    buildPanelHeader(app, { title: star.name }),
    el('p', { class: 'panel-sub', text: [count(chats.length - swarms, 'conversation'), count(swarms, 'swarm')].filter(Boolean).join(' · ') || 'No conversations yet' }),
    buildPickList(app, chats, (chat) => {
      if (app.selectPlanet(chat.id, { focus: true })) app.els.sidePanel.querySelector('.panel-up').focus();
    }, () => renderSidePanel(app)),
  ]);
}

// Above the chat of a session or board in Home.
function buildChatPanelHead(app, planet) {
  const isSwarm = planet.kind === 'swarm';
  return el('div', { class: 'panel-top' }, [
    buildPanelHeader(app, planet),
    isSwarm ? buildSubtitle(app, 'swarm', ['Swarm', 'Level ' + app.swarmLevelLabel(planet.level)])
      : buildSubtitle(app, planet.tool, [app.toolName(planet.tool), planet.model]),
    el('div', { class: 'panel-tools' }, [
      el('button', { type: 'button', class: 'btn btn-small', text: 'Open conversation', onclick: () => app.openChat(planet.id) }),
      isSwarm ? null : el('button', { type: 'button', class: 'btn btn-small', text: 'Reveal in Orca', onclick: () => app.openInOrca(planet) }),
      buildDeleteButton(app, planet, true),
    ]),
  ]);
}

function applyFreshConflict(app, planet) {
  if (!panel.conflict) return;
  const current = panel.conflict.current;
  if (panel.editing) {
    panel.draft = draftFromNote(current);
    panel.draft._id = planet.id;
  }
  panel.conflict = null;
  panel.error = null;
  rerenderPanel(app);
  app.refresh().then(() => {
    if (String(app.state.selectedId) === String(planet.id) && !panel.editing) {
      rerenderPanel(app);
    }
  });
}

function buildNotePanel(app, planet) {
  const inner = el('div', { class: 'panel-inner' });
  inner.append(buildPanelHeader(app, planet));

  if (panel.editing) {
    panel.note = planet;
    if (!panel.draft || panel.draft._id !== planet.id) {
      panel.draft = draftFromNote(planet);
      panel.draft._id = planet.id;
    }
    const form = buildNoteForm(app, panel.draft);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      await savePanelNote(app, planet);
    });
    inner.append(form);
    if (panel.error) {
      inner.append(el('div', { class: 'error-text', role: 'alert', text: panel.error }));
      if (!app.findPlanet(planet.id)) {
        inner.append(el('button', {
          type: 'button', class: 'btn btn-small', text: 'Save as a new note', disabled: panel.saving,
          onclick: () => savePanelAsNew(app),
        }));
      }
    }
    if (panel.conflict) {
      inner.append(buildConflictBox([
        { label: 'Load the new version', onClick: () => applyFreshConflict(app, planet), disabled: panel.saving },
        {
          label: 'Save mine anyway', primary: true, disabled: panel.saving,
          onClick: () => { if (panel.conflict) savePanelNote(app, planet, panel.conflict.current.rev); },
        },
      ]));
    }
    const cancel = el('button', {
      type: 'button', class: 'btn', text: 'Cancel', disabled: panel.saving,
      onclick: () => {
        if (!confirmDiscardPanel()) return;
        panel.editing = false; panel.draft = null; panel.error = null; panel.conflict = null;
        rerenderPanel(app);
        focusEditButton(app);
      },
    });
    const save = el('button', {
      type: 'submit', class: 'btn btn-primary', text: panel.saving ? 'Saving…' : 'Save',
      disabled: panel.saving || !!panel.conflict,
      form: form.id,
    });
    inner.append(el('div', { class: 'panel-actions' }, [el('span', { class: 'spacer' }), cancel, save]));
    return inner;
  }

  inner.append(el('div', { class: 'badges' }, [
    buildBadge(projectName(planet), planet.system ? '' : 'badge-warn'),
    planet.done ? buildBadge('Done', 'badge-done') : buildBadge('Open'),
  ]));

  const md = renderMarkdown(planet.body || '', true);
  inner.append(el('div', { class: 'panel-section' }, md));

  const editBtn = el('button', {
    type: 'button', class: 'btn btn-small', text: 'Edit', dataset: { role: 'edit' },
    onclick: () => {
      panel.editing = true;
      panel.draft = draftFromNote(planet);
      panel.draft._id = planet.id;
      panel.error = null;
      panel.conflict = null;
      rerenderPanel(app);
    },
  });
  const doneBtn = el('button', {
    type: 'button', class: 'btn btn-small', text: planet.done ? 'Mark as open' : 'Mark as done',
    disabled: panel.busy,
  });
  doneBtn.addEventListener('click', async () => {
    if (panel.busy) return;
    panel.busy = true;
    panel.error = null;
    panel.conflict = null;
    rerenderPanel(app);
    const pending = { done: !planet.done };
    const patch = { ...pending };
    if (planet.rev !== undefined) patch.rev = planet.rev;
    const res = await updateOpenNote(app, planet, patch);
    if (!res) return;
    panel.busy = false;
    if (res && res.ok) {
      panel.conflict = null;
      app.toast(planet.done ? 'Marked as open.' : 'Marked as done.', 'good');
    } else if (res && res.conflict) {
      panel.conflict = { current: res.current, pending };
    } else if (res) {
      panel.error = res.error || 'Could not update it.';
    }
    rerenderPanel(app);
  });
  const actions = el('div', { class: 'panel-actions' }, [editBtn, doneBtn]);
  inner.append(actions);

  if (panel.conflict && panel.conflict.pending) {
    inner.append(buildConflictBox([
      { label: 'Load the new version', onClick: () => applyFreshConflict(app, planet), disabled: panel.busy },
      { label: 'Save mine anyway', primary: true, disabled: panel.busy, onClick: () => retryPanelDone(app, planet) },
    ]));
  }

  // The delete controls live below the note actions.
  buildDestroySection(app, inner, planet);
  return inner;
}

// Save, then say whether the same note is still open; if not, its result must not land on another one.
async function updateOpenNote(app, planet, patch) {
  const token = panel.token;
  const res = await app.updateNote(planet.id, patch);
  if (token === panel.token) return res;
  if (res && res.conflict) app.toast('"' + planet.title + '" was changed somewhere else, so your change was not saved.', 'error');
  return null;
}

async function retryPanelDone(app, planet) {
  if (panel.busy || !panel.conflict || !panel.conflict.pending) return;
  const pending = panel.conflict.pending;
  const rev = panel.conflict.current.rev;
  panel.busy = true;
  panel.error = null;
  panel.conflict = null;
  rerenderPanel(app);
  const patch = { ...pending };
  if (rev !== undefined) patch.rev = rev;
  const res = await updateOpenNote(app, planet, patch);
  if (!res) return;
  panel.busy = false;
  if (res && res.ok) {
    panel.conflict = null;
    app.toast(pending.done ? 'Marked as done.' : 'Marked as open.', 'good');
  } else if (res && res.conflict) {
    panel.conflict = { current: res.current, pending };
  } else if (res) {
    panel.error = res.error || 'Could not update it.';
  }
  rerenderPanel(app);
}

async function savePanelNote(app, planet, revOverride) {
  if (panel.saving) return;
  const draft = panel.draft || draftFromNote(planet);
  const title = String(draft.title || '').trim();
  const problem = draftProblem(draft);
  if (problem) {
    panel.error = problem;
    rerenderPanel(app);
    return;
  }
  const rev = revOverride !== undefined && revOverride !== null ? revOverride : draft.rev;
  const patch = {
    title,
    body: draft.body || '',
    color: draft.color || 'gold',
    system: draft.system == null ? null : draft.system,
  };
  if (rev !== undefined && rev !== null) patch.rev = rev;
  panel.saving = true;
  panel.error = null;
  rerenderPanel(app);
  const res = await updateOpenNote(app, planet, patch);
  if (!res) return;
  panel.saving = false;
  if (res && res.ok) {
    panel.editing = false;
    panel.draft = null;
    panel.error = null;
    panel.conflict = null;
    app.toast('Note saved.', 'good');
    rerenderPanel(app);
    focusEditButton(app);
  } else if (res && res.conflict) {
    panel.conflict = { current: res.current };
    panel.error = null;
    rerenderPanel(app);
  } else {
    panel.error = (res && res.error) || 'Could not save the note.';
    rerenderPanel(app);
  }
}

async function savePanelAsNew(app) {
  if (panel.saving || !panel.draft) return;
  const draft = panel.draft;
  const problem = draftProblem(draft);
  if (problem) {
    panel.error = problem;
    rerenderPanel(app);
    return;
  }
  panel.saving = true;
  rerenderPanel(app);
  const res = await app.createNote({
    title: String(draft.title).trim(), body: draft.body || '', color: draft.color || 'gold',
    system: draft.system == null ? null : draft.system,
  });
  panel.saving = false;
  if (res && res.ok) {
    panel.editing = false;
    panel.draft = null;
    panel.error = null;
    app.toast('New note created.', 'good');
    app.selectPlanet(res.note.id, { focus: true });
  } else {
    panel.error = (res && res.error) || 'Could not create the note.';
    rerenderPanel(app);
  }
}

// What is typed after the text has been sent would be lost.
function lockFields(root) {
  for (const field of root.querySelectorAll('input, textarea, select')) field.disabled = true;
}

export function renderSidePanel(app) {
  app.keepFocus(app.els.sidePanel, () => renderSidePanelNow(app));
}

// After an edit ends, put the keyboard focus on "Edit" unless the reader has moved elsewhere.
function focusEditButton(app) {
  const host = app.els.sidePanel;
  const active = document.activeElement;
  if (active && active !== document.body && !host.contains(active)) return;
  const btn = host.querySelector('[data-role="edit"]');
  if (btn) btn.focus({ preventScroll: true });
}

function renderSidePanelNow(app) {
  const host = app.els.sidePanel;
  const id = app.state.selectedId;
  let planet = app.findPlanet(id);
  // The note's file can disappear (Obsidian) while it is edited here: keep the form and its text.
  if (!planet && panel.editing && panel.note && panel.note.id === id) planet = panel.note;
  const star = planet ? null : app.findStar(app.state.starId);
  if (!planet && !star) {
    host.hidden = true;
    host.replaceChildren();
    app.syncInset();
    return;
  }
  if (planet && panel.editing && (!panel.draft || panel.draft._id !== planet.id)) {
    panel.editing = false;
    panel.draft = null;
    panel.conflict = null;
  }
  if (planet && planet.kind !== 'note') {
    host.hidden = false;
    const room = getRoom(app, host, planet, buildChatPanelHead(app, planet));
    if (room.parentNode !== host) host.replaceChildren(room);
    host.classList.add('has-chat');
    placeRoom(planet);
    app.syncInset();
    return;
  }
  host.classList.remove('has-chat');
  const old = host.querySelector('.panel-inner');
  const prevScroll = old ? old.scrollTop : 0;
  host.hidden = false;
  const body = star ? buildStarPanel(app, star) : buildNotePanel(app, planet);
  if (panel.saving) lockFields(body);
  host.replaceChildren(body);
  if (prevScroll > 0) body.scrollTop = prevScroll;
  app.syncInset();
}

// ---------------------------------------------------------------------------
// Chats tab: swarm boards and the conversations of single sessions
// ---------------------------------------------------------------------------
const CHAT_KINDS = [['all', 'All'], ['session', 'Conversations'], ['swarm', 'Swarms']];

// The board whose chat is on the screen, in Home or in Chats.
export function getOpenBoardId(app) {
  const id = { home: app.state.selectedId, chats: chatsTab.openId }[app.state.tab];
  return id && id.startsWith('swarm:') ? id : null;
}

// From a planet: Esc goes back to it. Its row must be in sight, also when the user had folded the project or chosen another kind.
export function openChat(planet, fromHome) {
  layout.folds.delete(String(planet.system));
  if (planet.swarm) layout.folds.delete(planet.swarm.id);
  saveLayout();
  if (chatsTab.kind !== planet.kind) chatsTab.kind = 'all';
  Object.assign(chatsTab, { openId: planet.id, showList: false, fromHome, focus: true, reveal: true });
}

export function leaveChat() {
  const back = chatsTab.fromHome;
  chatsTab.fromHome = false;
  return back;
}

// Focus mode: only the messages and the writing box, everything else is hidden by style.css.
export function leaveFocus(app) {
  if (!document.body.classList.contains('focus-mode')) return false;
  document.body.classList.remove('focus-mode');
  Object.assign(chatsTab, { reveal: true, focus: true }); // the hidden list forgot how far it was scrolled
  renderChatsTab(app);
  return true;
}

function boardFromId(app, id) {
  const planet = app.findPlanet(id);
  const entry = app.getSwarmEntry(id);
  const data = entry && entry.data;
  return {
    planet,
    data,
    title: (data && data.title) || (planet && planet.title) || id,
  };
}

// Waiting for an answer: worth looking more often.
export function isWaiting(app, id) {
  const { data } = boardFromId(app, id);
  const live = data && data.live;
  return !!live && (live.working.length > 0 || (live.seq !== null && live.status !== 'seen'));
}

export function isLive(app, id) {
  const { data } = boardFromId(app, id);
  if (!data) return false;
  if (liveNames(data.members || []).length) return true;
  // A finished team whose boss may still be writing.
  const last = (data.posts || []).at(-1);
  return !!last && (last.from === 'user' || Date.now() - new Date(last.at) < 30 * 60 * 1000);
}

// Every session and swarm run, last used first.
function chatsOf(planets) {
  return planets.filter((p) => p.kind !== 'note').sort((a, b) => new Date(b.last) - new Date(a.last));
}

// The chats of the list by project, the last used project first.
function chatGroups(app) {
  const groups = new Map();
  for (const chat of chatsOf(app.getPlanets())) {
    if (chatsTab.kind !== 'all' && chat.kind !== chatsTab.kind) continue;
    if (!groups.has(chat.system)) groups.set(chat.system, []);
    groups.get(chat.system).push(chat);
  }
  return groups;
}

function buildChatGroup(app, system, chats) {
  const key = String(system);
  const open = isUnfolded(key);
  const hides = !open && chats.some((c) => c.id === chatsTab.openId);
  return el('section', null, [
    el('button', {
      type: 'button', class: 'room-fold' + (hides ? ' has-current' : ''), 'aria-expanded': String(open),
      dataset: { chat: 'project:' + key },
      onclick: () => { layout.folds.set(key, !open); saveLayout(); renderChatsTab(app); },
      oncontextmenu: (ev) => openMenu(app, ev, 'project:' + key, systemName(system), ['claude', 'opencode', 'agy'].map((tool) => (
        { label: 'New ' + app.toolName(tool) + ' chat', run: () => app.newChat(system, systemName(system), tool) }))),
    }, [
      el('span', { class: 'chevron', 'aria-hidden': 'true' }),
      el('span', { class: 'room-fold-name', text: systemName(system) }),
      el('span', { class: 'room-fold-count', text: String(chats.length), 'aria-label': chats.length + (chats.length === 1 ? ' chat' : ' chats') }),
    ]),
    open ? buildPickList(app, chats, (chat) => {
      Object.assign(chatsTab, { openId: chat.id, showList: false, fromHome: false });
      renderChatsTab(app);
    }, () => renderChatsTab(app), chatsTab.openId) : null,
  ]);
}

function buildChatList(app) {
  const groups = chatGroups(app);
  chatsTab.shown = Array.from(groups.values()).flatMap((chats) => chatTeams(chats).flat());
  return el('nav', { class: 'room-list', 'aria-label': 'Chats' }, [
    el('div', { class: 'seg', role: 'group', 'aria-label': 'Kind of chat' }, CHAT_KINDS.map(([kind, label]) => el('button', {
      type: 'button', text: label, 'aria-pressed': chatsTab.kind === kind ? 'true' : 'false',
      onclick: () => { chatsTab.kind = kind; renderChatsTab(app); },
    }))),
    ...Array.from(groups, ([system, chats]) => buildChatGroup(app, system, chats)),
    groups.size ? null : el('p', { class: 'muted small', text: chatsTab.kind === 'swarm' ? 'No swarms yet.' : 'No conversations yet.' }),
  ]);
}

// The chat below a deleted one in the same project, or the one above it.
function nextChat(app, goneId) {
  const at = chatsTab.shown.findIndex((c) => c.id === goneId);
  if (at < 0) return null;
  const near = [...chatsTab.shown.slice(at + 1), ...chatsTab.shown.slice(0, at).reverse()];
  const next = near.find((c) => c.system === chatsTab.shown[at].system && app.findPlanet(c.id));
  return next ? next.id : null;
}

// ---------------------------------------------------------------------------
// Side columns of the Chats tab: width, list hidden or not, folded projects
// ---------------------------------------------------------------------------
const LAYOUT_KEY = 'universe.chats';
const COLUMN = { min: 240, max: 480, chat: 340 }; // chat: what the middle keeps; as in style.css
const layout = loadLayout();

function loadLayout() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LAYOUT_KEY)); } catch (e) { /* broken or blocked: the defaults */ }
  const { list, side, noList, folds } = saved || {};
  const width = (n, normal) => (Number.isFinite(n) ? Math.max(COLUMN.min, Math.min(COLUMN.max, n)) : normal);
  return {
    list: width(list, 280), side: width(side, 260), noList: noList === true,
    folds: new Map(Object.entries(folds || {}).filter(([, open]) => typeof open === 'boolean')),
  };
}

function saveLayout() {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...layout, folds: Object.fromEntries(layout.folds) })); } catch (e) { /* it lasts until the page closes */ }
}

function applyLayout(host) {
  host.style.setProperty('--list-w', layout.list + 'px');
  host.style.setProperty('--side-w', layout.side + 'px');
  host.classList.toggle('no-list', layout.noList);
  host.classList.toggle('no-side', !host.querySelector('.room-side'));
  for (const [name, grip] of grips) { // the width on the screen, which is less than the wanted one in a small window
    const column = host.querySelector(name === 'list' ? '.room-list' : '.room-side');
    grip.setAttribute('aria-valuenow', (column && column.offsetWidth) || layout[name]);
  }
}

export function toggleList(app) {
  const host = app.els.tabChats;
  const hadFocus = document.activeElement.closest('.room-list, .grip-list');
  layout.noList = !layout.noList;
  chatsTab.reveal = !layout.noList; // a hidden list forgets how far it was scrolled
  saveLayout();
  applyLayout(host);
  renderChatsTab(app);
  const box = hadFocus && host.querySelector('.composer textarea');
  if (box) box.focus({ preventScroll: true });
}

// The edge between a side column and the chat. One node for the life of the page, so that a refresh does not end a drag.
const grips = new Map();
function getGrip(app, name) {
  if (grips.has(name)) return grips.get(name);
  const host = app.els.tabChats;
  const outward = name === 'list' ? 1 : -1; // which way the pointer goes to make the column wider
  const widthOf = (selector) => { const node = host.querySelector(selector); return node ? node.offsetWidth : 0; };
  const own = name === 'list' ? '.room-list' : '.room-side';
  const other = name === 'list' ? '.room-side' : '.room-list';
  const resize = (px) => {
    const room = host.clientWidth - widthOf(other) - COLUMN.chat;
    layout[name] = Math.round(Math.max(COLUMN.min, Math.min(COLUMN.max, room, px)));
    applyLayout(host);
  };
  const done = () => { saveLayout(); renderChatsTab(app); };

  const grip = el('div', {
    class: 'grip grip-' + name, role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
    'aria-label': name === 'list' ? 'Width of the list' : 'Width of the right column',
    'aria-valuemin': COLUMN.min, 'aria-valuemax': COLUMN.max,
  });
  grip.addEventListener('pointerdown', (ev) => {
    if (ev.button) return;
    ev.preventDefault();
    grip.focus({ preventScroll: true });
    const from = widthOf(own);
    const move = (e) => resize(from + outward * (e.clientX - ev.clientX));
    const end = () => {
      window.removeEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'blur']) window.removeEventListener(type, end);
      document.body.classList.remove('is-resizing');
      done();
    };
    window.addEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, end);
    document.body.classList.add('is-resizing');
  });
  grip.addEventListener('focus', () => applyLayout(host)); // the window may have another size now
  grip.addEventListener('keydown', (ev) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[ev.key];
    const px = step ? widthOf(own) + outward * step : { Home: COLUMN.min, End: COLUMN.max }[ev.key];
    if (px === undefined) return;
    ev.preventDefault();
    resize(px);
    done();
  });
  grips.set(name, grip);
  return grip;
}

function buildMember(app, m, index) {
  const state = m.state || 'idle';
  return el('li', { class: 'chat-member' }, [
    buildAvatar(app, m.name || '?', m.tool, index),
    el('span', { class: 'chat-member-text' }, [
      el('span', { class: 'member-name', text: m.name || '—' }),
      el('span', { class: 'member-model', text: [m.role, m.model].filter(Boolean).join(' · ') }),
    ]),
    el('span', { class: 'state-label' }, [
      el('span', { class: 'state-dot state-' + state, 'aria-hidden': 'true' }),
      app.swarmStateLabel(state),
    ]),
  ]);
}

// Writing box of a board. Drafts outlive leaving the board.
function buildBoardComposer(app, id, live) {
  if (!drafts.has(id)) drafts.set(id, { text: '', to: 'boss' });
  const draft = drafts.get(id);
  const names = ['boss', ...live];
  const gone = draft.to !== 'all' && !names.includes(draft.to) ? draft.to : null; // never sent to someone else

  const to = el('select', { 'aria-label': 'Send to' }, [
    ...names.map((n) => el('option', { value: n, text: 'To ' + n })),
    live.length || draft.to === 'all' ? el('option', { value: 'all', text: 'To everyone' }) : null,
    gone ? el('option', { value: gone, text: gone + ' has stopped' }) : null,
  ]);
  to.value = draft.to;
  to.hidden = to.options.length === 1;
  to.addEventListener('change', () => { draft.to = to.value; });

  const form = buildComposer(app, draft, {
    placeholder: live.length ? 'Write a message…' : 'Give the team more work…',
    lead: to,
    blocked: () => draft.to === gone,
    send: (text) => sendMessage(app, id, { text, to: draft.to }),
  });
  form.dataset.live = names.join();
  return form;
}

// Show the message at once, then send one after the other so that they keep their order.
async function sendMessage(app, id, item) {
  if (!outbox.has(id)) outbox.set(id, { items: [], running: false });
  const box = outbox.get(id);
  const { data } = boardFromId(app, id);
  Object.assign(item, { at: new Date().toISOString(), error: null, after: Math.max(0, ...((data && data.posts) || []).map((p) => p.seq)) });
  box.items = [...box.items.filter((i) => i !== item), item];
  postPlace = null; // show the end of the chat
  repaintRoom(app);
  if (box.running) return;
  box.running = true;
  for (let next; (next = box.items.find((i) => !i.error));) {
    next.error = await app.postToSwarm(id, '@' + next.to + ' ' + next.text);
    if (!next.error) box.items = box.items.filter((i) => i !== next);
    repaintRoom(app);
  }
  box.running = false;
}

function unsentMessages(app, id, posts) {
  const box = outbox.get(id);
  const rest = [];
  for (const item of box ? box.items : []) {
    // The board can show it before the server has answered.
    const shown = posts.find((p) => p.own && p.seq > item.after && p.text === item.text);
    if (shown && !item.error) { shown.status = 'Sending…'; continue; }
    rest.push({
      key: id + '#' + item.at, who: 'user', name: 'You', mine: true, own: true, at: item.at, text: item.text, to: [item.to],
      status: item.error ? 'Not sent: ' + item.error : 'Sending…', failed: !!item.error,
      actions: item.error ? [
        { label: 'Try again', run: () => sendMessage(app, id, item) },
        { label: 'Remove', run: () => { box.items = box.items.filter((i) => i !== item); repaintRoom(app); } },
      ] : [],
    });
  }
  return rest;
}

function liveNames(members) {
  return members.filter((m) => m.state === 'active' || m.state === 'starting').map((m) => m.name);
}

// old: the chat on the screen, which stays when it shows the same.
function buildBoardChat(app, id, data, members, old) {
  const messages = swarmMessages(id, data.posts || [], members, data.live);
  messages.push(...unsentMessages(app, id, messages));
  const thinking = ((data.live && data.live.working) || []).map((name) => boardPerson(members, name));
  const content = JSON.stringify([messages, thinking]);
  if (old && old.content === content) return old;
  const chat = messages.length ? buildChat(app, messages, { label: 'Messages on the board', thinking }) : el('div', { class: 'empty', text: 'No messages yet.' });
  chat.content = content;
  watchPosts(chat);
  return chat;
}

function buildMemberList(app, members) {
  return el('ul', { class: 'member-list' }, members.map((m, i) => buildMember(app, m, i)));
}

// ---------------------------------------------------------------------------
// The open chat: the middle of Chats, or the panel of a planet in Home
// ---------------------------------------------------------------------------
let openRoom = null; // there is only one, so that two writing boxes never hold different versions of a draft

// The chat of a session or board under this head. When it is open here already, everything else in it stays:
// the text being typed, focus, caret, selection and the reader's place.
function getRoom(app, host, planet, head) {
  const { id } = planet;
  const isSwarm = planet.kind === 'swarm';
  if (openRoom && openRoom.dataset.room === id && host.contains(openRoom)) openRoom.firstElementChild.replaceWith(head);
  else {
    closeConversation();
    postPlace = null;
    openRoom = el('section', { class: 'room-main', dataset: { room: id } }, [head, ...(isSwarm ? [] : openConversation(app, planet))]);
  }
  openRoom.setAttribute('aria-label', planet.title || id);
  if (isSwarm) fillBoard(app, openRoom, id);
  return openRoom;
}

// Once it is on the page.
function placeRoom(planet) {
  if (planet.kind !== 'swarm') { placeConversation(); return; }
  const chat = openRoom.querySelector('.chat');
  if (chat) placePosts(chat);
}

function repaintRoom(app) {
  if (app.state.tab === 'chats') renderChatsTab(app);
  else if (app.state.tab === 'home' && !panel.editing) renderSidePanel(app);
}

function fillBoard(app, room, id) {
  if (!app.getSwarmEntry(id)) app.ensureSwarm(id);
  const { data, error } = app.getSwarmEntry(id);
  let nodes;
  if (data) {
    const live = liveNames(data.members || []);
    const composer = room.querySelector('.composer');
    nodes = [
      buildBoardChat(app, id, data, data.members || [], room.querySelector('.chat, .empty')),
      composer && composer.dataset.live === ['boss', ...live].join() ? composer : buildBoardComposer(app, id, live),
    ];
    if (error) nodes.unshift(el('div', { class: 'error-text', text: 'Could not refresh: ' + error }));
  } else if (error) {
    nodes = [el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Could not load the board: ' + error }),
      el('button', {
        type: 'button', class: 'btn btn-small', text: 'Try again',
        onclick: () => { app.ensureSwarm(id, { force: true }); repaintRoom(app); },
      }),
    ])];
  } else nodes = [el('div', { class: 'loading', text: 'Loading the board…' })];

  // Moving a node would take its focus and its place away, so those that stay are not touched.
  for (const old of [...room.children].slice(1)) if (!nodes.includes(old)) old.remove();
  nodes.forEach((node, i) => { if (room.children[i + 1] !== node) room.insertBefore(node, room.children[i + 1] || null); });
}

function replaceChatList(host, list) {
  const old = host.querySelector('.room-list');
  const top = old.scrollTop;
  old.replaceWith(list);
  list.scrollTop = top;
}

function buildRoomHead(app, tool, title) {
  return el('div', { class: 'room-head' }, [
    el('button', {
      type: 'button', class: 'panel-close room-back', 'aria-label': 'Back to the list', text: '←',
      onclick: () => { chatsTab.showList = true; renderChatsTab(app); },
    }),
    buildLogo(app, tool, 22, tool === 'swarm' ? 'Swarm' : app.toolName(tool)),
    el('h2', { text: title, title }),
  ]);
}

// The right column: what there is to know, and what can be done with the chat always in view under it.
function buildSide(title, content, actions) {
  return el('aside', { class: 'room-side', 'aria-labelledby': 'room-side-title' }, [
    el('div', { class: 'room-side-body' }, [el('h2', { id: 'room-side-title', text: title }), content]),
    el('div', { class: 'room-side-actions' }, actions),
  ]);
}

function buildSessionSide(app, planet) {
  return buildSide('Tokens', buildTokens(app, planet), [
    el('button', { type: 'button', class: 'btn btn-wide', text: 'Reveal in Orca', onclick: () => app.openInOrca(planet) }),
    el('button', {
      type: 'button', class: 'btn', text: 'Compact', 'aria-disabled': app.isCompacting(planet.id) ? 'true' : null,
      onclick: () => app.sendCommand(planet, '/compact'),
    }),
    buildDeleteButton(app, planet),
  ]);
}

function buildBoardSide(app, planet) {
  const { data } = boardFromId(app, planet.id);
  return buildSide('Members', buildMemberList(app, (data && data.members) || planet.moons || []), buildDeleteButton(app, planet));
}

function showRoom(app, host, room) {
  const before = host.querySelector('.room-list');
  const top = before ? before.scrollTop : 0;
  const list = buildChatList(app);
  host.replaceChildren(list, getGrip(app, 'list'), ...room, ...(room.length > 1 ? [getGrip(app, 'side')] : []));
  list.scrollTop = top;
  applyLayout(host);
}

export function renderChatsTab(app) {
  app.keepFocus(app.els.tabChats, () => renderChatsTabNow(app));
  const pick = chatsTab.reveal && app.els.tabChats.querySelector('.room-pick[aria-current]');
  if (pick && pick.offsetParent) { // on a narrow window the list comes later
    chatsTab.reveal = false;
    pick.scrollIntoView({ block: 'center' });
  }
  const box = chatsTab.focus && app.els.tabChats.querySelector('.composer textarea');
  if (!box) return;
  chatsTab.focus = false;
  // On a touch screen this would open the keyboard over the conversation.
  if (!window.matchMedia('(pointer: coarse)').matches) box.focus({ preventScroll: true });
}

function renderChatsTabNow(app) {
  const host = app.els.tabChats;
  if (app.state.universe) {
    if (chatsTab.openId && !app.findPlanet(chatsTab.openId)) chatsTab.openId = nextChat(app, chatsTab.openId);
    if (!chatsTab.openId) chatsTab.openId = ([...chatGroups(app).values()][0] || [{ id: null }])[0].id;
  }
  const planet = app.findPlanet(chatsTab.openId);
  host.classList.toggle('is-list', chatsTab.showList);
  if (planet) {
    chatsTab.unfolded.add(String(planet.system));
    if (planet.swarm) chatsTab.unfolded.add(planet.swarm.id);
    const isSwarm = planet.kind === 'swarm';
    const title = isSwarm ? boardFromId(app, planet.id).title : planet.title || planet.id;
    const room = getRoom(app, host, planet, buildRoomHead(app, isSwarm ? 'swarm' : planet.tool, title));
    const side = isSwarm ? buildBoardSide(app, planet) : buildSessionSide(app, planet);
    if (room.parentNode === host) {
      host.querySelector('.room-side').replaceWith(side);
      replaceChatList(host, buildChatList(app));
    } else showRoom(app, host, [room, side]);
    placeRoom(planet);
    return;
  }
  if (app.state.universe) {
    showRoom(app, host, [el('section', { class: 'room-main' }, el('div', { class: 'empty', text: chatsOf(app.getPlanets()).length ? 'Choose a chat on the left.' : 'No chats yet.' }))]);
    return;
  }
  host.replaceChildren(app.state.errors.universe
    ? el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Could not load the chats: ' + app.state.errors.universe }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Try again', onclick: () => app.refresh() }),
    ])
    : el('div', { class: 'loading', text: 'Loading the chats…' }));
}

// ---------------------------------------------------------------------------
// Notes tab
// ---------------------------------------------------------------------------
function buildNoteCard(app, note) {
  const card = el('div', {
    class: 'note-card' + (note.done ? ' is-done' : ''),
    dataset: { color: note.color || 'gold' },
  });
  card.append(el('div', { class: 'card-title', text: note.title || note.id }));
  card.append(el('div', { class: 'card-meta' }, [
    buildBadge(projectName(note), note.system ? '' : 'badge-warn'),
    note.done ? buildBadge('Done', 'badge-done') : buildBadge('Open'),
    el('span', { text: 'Last edited: ' + app.fmtDateTime(note.last) }),
  ]));

  const openItems = (note.moons || []).filter((m) => !m.done);
  const allItems = note.moons || [];
  if (openItems.length) {
    card.append(buildChecklist(openItems, { onlyOpen: true }));
  } else if (allItems.length) {
    card.append(el('div', { class: 'card-desc', text: 'Nothing left to do.' }));
  }
  if (openItems.length) {
    card.append(el('div', { class: 'card-desc', text: openItems.length + ' to do' }));
  }

  const busy = notesTab.busyId === note.id;
  const editBtn = el('button', {
    type: 'button', class: 'btn btn-small', text: 'Edit', dataset: { noteId: String(note.id) },
    onclick: () => app.openNoteModal(note.id),
  });
  const doneBtn = el('button', {
    type: 'button', class: 'btn btn-small',
    text: note.done ? 'Mark as open' : 'Mark as done',
    disabled: busy,
  });
  doneBtn.addEventListener('click', async () => {
    if (notesTab.busyId) return;
    notesTab.busyId = note.id;
    notesTab.conflict = null;
    renderNotesTab(app);
    const pending = { done: !note.done };
    const patch = { ...pending };
    if (note.rev !== undefined) patch.rev = note.rev;
    const res = await app.updateNote(note.id, patch);
    notesTab.busyId = null;
    if (res && res.ok) {
      notesTab.conflict = null;
      app.toast(note.done ? 'Marked as open.' : 'Marked as done.', 'good');
    } else if (res && res.conflict) {
      notesTab.conflict = { id: String(note.id), current: res.current, pending };
    }
    renderNotesTab(app);
  });
  card.append(el('div', { class: 'note-actions' }, [editBtn, doneBtn, buildDeleteButton(app, note, true)]));

  if (notesTab.conflict && String(notesTab.conflict.id) === String(note.id)) {
    const conflict = notesTab.conflict;
    card.append(buildConflictBox([
      {
        label: 'Load the new version',
        disabled: busy,
        onClick: () => {
          notesTab.conflict = null;
          renderNotesTab(app);
          app.refresh().then(() => renderNotesTab(app));
        },
      },
      {
        label: 'Save mine anyway',
        primary: true,
        disabled: busy,
        onClick: async () => {
          if (notesTab.busyId) return;
          const pending = conflict.pending;
          notesTab.busyId = note.id;
          notesTab.conflict = null;
          renderNotesTab(app);
          const patch = { ...pending };
          if (conflict.current.rev !== undefined) patch.rev = conflict.current.rev;
          const res = await app.updateNote(note.id, patch);
          notesTab.busyId = null;
          if (res && res.ok) {
            notesTab.conflict = null;
            app.toast(pending.done ? 'Marked as done.' : 'Marked as open.', 'good');
          } else if (res && res.conflict) {
            notesTab.conflict = { id: String(note.id), current: res.current, pending };
          }
          renderNotesTab(app);
        },
      },
    ]));
  }

  return card;
}

export function renderNotesTab(app) {
  app.keepFocus(app.els.tabNotes, () => renderNotesTabNow(app));
}

function renderNotesTabNow(app) {
  const host = app.els.tabNotes;
  host.replaceChildren();
  const inner = el('div', { class: 'page-inner' });

  const addBtn = el('button', {
    type: 'button', class: 'btn btn-primary', text: '+ Note',
    onclick: () => app.openNoteModal(null),
  });
  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: 'Notes' }),
      el('p', { class: 'sub', text: 'Ideas and to-dos. Use Edit to change the text, color or project.' }),
    ]),
    el('span', { class: 'spacer' }),
    addBtn,
  ]));

  const filters = [
    ['all', 'All'],
    ['open', 'Open'],
    ['done', 'Done'],
  ];
  const seg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Filter notes' });
  for (const [value, label] of filters) {
    seg.append(el('button', {
      type: 'button', text: label,
      'aria-pressed': notesTab.filter === value ? 'true' : 'false',
      onclick: () => { notesTab.filter = value; renderNotesTab(app); },
    }));
  }
  inner.append(el('div', { class: 'filters' }, [seg]));

  if (app.state.loading.universe && !app.state.loaded.universe) {
    inner.append(el('div', { class: 'loading', text: 'Loading notes…' }));
    host.append(inner);
    return;
  }
  if (app.state.errors.universe && !app.state.universe) {
    inner.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Could not load the notes: ' + app.state.errors.universe }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Try again', onclick: () => app.refresh() }),
    ]));
    host.append(inner);
    return;
  }

  let notes = ((app.state.universe && app.state.universe.planets) || []).filter((p) => p.kind === 'note');
  if (notesTab.filter === 'open') notes = notes.filter((n) => !n.done);
  else if (notesTab.filter === 'done') notes = notes.filter((n) => n.done);

  if (!notes.length) {
    const msg = notesTab.filter === 'done'
      ? 'No finished notes yet.'
      : notesTab.filter === 'open'
        ? 'No open notes left.'
        : 'No notes yet. Press + Note to add an idea.';
    inner.append(el('div', { class: 'empty', text: msg }));
  } else {
    const grid = el('div', { class: 'card-grid' });
    for (const note of notes) grid.append(buildNoteCard(app, note));
    inner.append(grid);
  }
  host.append(inner);
}

// ---------------------------------------------------------------------------
// Note modal (create / edit)
// ---------------------------------------------------------------------------
export function isModalOpen() {
  return modal.open;
}

export function isModalOpenNote(id) {
  return modal.open && modal.noteId != null && String(modal.noteId) === String(id);
}

export function closeModal(app) {
  if (modal.busy) return;
  modal.open = false;
  modal.noteId = null;
  modal.draft = null;
  modal.error = null;
  modal.conflict = null;
  modal.token += 1;
  const root = app.els.modalRoot;
  root.hidden = true;
  root.replaceChildren();
  app.setPageInert(false);
  const opener = modal.opener && modal.opener.isConnected ? modal.opener
    : Array.from(document.querySelectorAll('#view-notes [data-note-id]')).find((b) => b.dataset.noteId === modal.openerNoteId);
  modal.opener = null;
  modal.openerNoteId = null;
  (opener && opener.offsetParent ? opener : app.els.addNoteBtn).focus({ preventScroll: true });
}

export function openNoteModal(app, noteId) {
  modal.opener = document.activeElement;
  modal.openerNoteId = noteId == null ? null : String(noteId);
  if (noteId == null) {
    modal.open = true;
    modal.noteId = null;
    modal.draft = emptyDraft();
    modal.error = null;
    modal.conflict = null;
    modal.busy = false;
    modal.token += 1;
    renderModal(app);
    return;
  }
  const planet = app.findPlanet(noteId);
  if (!planet || planet.kind !== 'note') {
    app.toast('Note not found.', 'error');
    return;
  }
  modal.open = true;
  modal.noteId = planet.id;
  modal.draft = draftFromNote(planet);
  modal.error = null;
  modal.conflict = null;
  modal.busy = false;
  modal.token += 1;
  renderModal(app);
}

function renderModal(app) {
  const root = app.els.modalRoot;
  if (!modal.open) {
    root.hidden = true;
    root.replaceChildren();
    return;
  }
  root.hidden = false;
  root.replaceChildren();
  app.setPageInert(true);

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onclick: () => { requestCloseModal(app); },
  });
  const isEdit = modal.noteId != null;
  const heading = isEdit ? 'Edit note' : 'New note';
  const formId = 'modal-note-form-' + (modal.token || 0);

  const form = buildNoteForm(app, modal.draft);
  form.id = formId;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    await saveModal(app);
  });

  const body = el('div', null, [form]);
  if (modal.error) body.append(el('div', { class: 'error-text', role: 'alert', text: modal.error }));
  if (modal.conflict) {
    body.append(buildConflictBox([
      {
        label: 'Load the new version',
        disabled: modal.busy,
        onClick: () => {
          if (!modal.conflict || modal.busy) return;
          modal.draft = draftFromNote(modal.conflict.current);
          modal.conflict = null;
          modal.error = null;
          modal.token += 1;
          renderModal(app);
          app.refresh();
        },
      },
      {
        label: 'Save mine anyway',
        primary: true,
        disabled: modal.busy,
        onClick: () => { if (modal.conflict) saveModal(app, modal.conflict.current.rev); },
      },
    ]));
  }

  const cancel = el('button', {
    type: 'button', class: 'btn', text: 'Cancel', disabled: modal.busy,
    onclick: () => requestCloseModal(app),
  });
  const save = el('button', {
    type: 'submit', form: formId, class: 'btn btn-primary',
    text: modal.busy ? 'Saving…' : (isEdit ? 'Save' : 'Create note'),
    disabled: modal.busy || !!modal.conflict,
  });

  const dialog = el('div', {
    class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'modal-title',
  }, [
    el('div', { class: 'modal-head' }, [
      el('h2', { id: 'modal-title', text: heading }),
      el('button', {
        type: 'button', class: 'panel-close', 'aria-label': 'Close', text: '×',
        disabled: modal.busy,
        onclick: () => requestCloseModal(app),
      }),
    ]),
    body,
    el('div', { class: 'modal-actions' }, [cancel, save]),
  ]);

  if (modal.busy) lockFields(dialog);
  root.append(backdrop, dialog);
  const titleInput = dialog.querySelector('input[type="text"]');
  if (titleInput) titleInput.focus();
}

async function saveModal(app, revOverride) {
  if (modal.busy) return;
  const draft = modal.draft || emptyDraft();
  const title = String(draft.title || '').trim();
  const problem = draftProblem(draft);
  if (problem) {
    modal.error = problem;
    renderModal(app);
    return;
  }
  modal.busy = true;
  modal.error = null;
  renderModal(app);

  const payload = {
    title,
    body: draft.body || '',
    color: draft.color || 'gold',
    system: draft.system == null ? null : draft.system,
  };
  let res;
  if (modal.noteId == null) {
    res = await app.createNote(payload);
    if (res && res.ok) {
      const created = res.note;
      modal.busy = false;
      closeModal(app);
      app.toast('Note created.', 'good');
      if (created && app.state.tab === 'home' && app.findPlanet(created.id)) {
        app.selectPlanet(created.id, { focus: true });
      }
      return;
    }
  } else {
    const rev = revOverride !== undefined && revOverride !== null ? revOverride : draft.rev;
    if (rev !== undefined && rev !== null) payload.rev = rev;
    res = await app.updateNote(modal.noteId, payload);
    if (res && res.ok) {
      modal.busy = false;
      closeModal(app);
      app.toast('Note saved.', 'good');
      return;
    }
    if (res && res.conflict) {
      modal.busy = false;
      modal.conflict = { current: res.current };
      modal.error = null;
      renderModal(app);
      return;
    }
  }
  modal.busy = false;
  modal.error = (res && res.error) || 'Could not save the note.';
  renderModal(app);
}
