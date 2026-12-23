// panels.js — side panel, note editor/modal, notes list, swarm board.
import {
  TOOL_COLOR, buildAvatar, buildChat, buildComposer, closeConversation, conversationState, openConversation, placeConversation, renderMarkdown, swarmMessages,
} from './chat.js';
import { LOGOS } from './stats.js';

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
  confirm: false,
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

// kind: what the list shows; showList: what a narrow screen shows; planet: the open session as last seen
const chatsTab = { openId: null, kind: 'all', showList: true, fromHome: false, focus: false, planet: null };
const drafts = new Map(); // board id -> { text, to } of a message being written
const outbox = new Map(); // board id -> { items: [{ text, to, at, after, error }], running } of messages not on the board yet
const notesTab = { filter: 'all', confirmId: null, busyId: null, conflict: null };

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

// Esc first closes an open "Destroy" question.
export function cancelConfirm(app, tab) {
  if (tab === 'notes' && notesTab.confirmId && !notesTab.busyId) {
    notesTab.confirmId = null;
    renderNotesTab(app);
    return true;
  }
  if (tab === 'home' && panel.confirm && !panel.busy) {
    panel.confirm = false;
    renderSidePanel(app);
    return true;
  }
  return false;
}

// Post lists are rebuilt on every refresh: keep the reader's place, follow new posts only at the end.
const postScroll = {};
function keepPostScroll(slot, id, node) {
  const saved = postScroll[slot] && postScroll[slot].id === id ? postScroll[slot] : null;
  queueMicrotask(() => {
    node.scrollTop = saved && !saved.atEnd ? saved.top : node.scrollHeight;
    node.addEventListener('scroll', () => {
      if (!node.isConnected) return;
      postScroll[slot] = { id, top: node.scrollTop, atEnd: node.scrollTop + node.clientHeight >= node.scrollHeight - 24 };
    });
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
  panel.confirm = false;
  panel.busy = false;
  panel.saving = false;
  panel.error = null;
  panel.conflict = null;
  panel.token += 1;
  const host = document.getElementById('side-panel');
  if (host) host.scrollTop = 0;
}

function rerenderPanel(app) {
  renderSidePanel(app);
}

function buildPanelHeader(app, planet) {
  const close = el('button', {
    type: 'button', class: 'panel-close', 'aria-label': 'Close details', text: '×',
    onclick: () => app.closePanel(),
  });
  return el('div', { class: 'panel-head' }, [
    el('h2', { text: planet.title || planet.id || '' }),
    close,
  ]);
}

function destroyQuestion(planet) {
  if (planet.kind === 'note') return 'Destroy this note? Its file goes to the computer\'s trash.';
  return planet.kind === 'swarm'
    ? 'Destroy this swarm run? The folder of its board goes to the computer\'s trash.'
    : 'Destroy this session? Its log goes to the computer\'s trash. The statistics stay.';
}

// The list of what was destroyed, each with a way back.
export function openTrash(app) {
  const list = el('ul', { class: 'trash-list' });
  const problem = el('div', { class: 'error-text', role: 'alert', hidden: true });
  const closeBtn = el('button', { type: 'button', class: 'btn btn-small', text: 'Close', onclick: () => dialog.close() });
  const dialog = el('dialog', { class: 'modal trash-dialog', 'aria-labelledby': 'trash-title' }, [
    el('div', { class: 'modal-head' }, [el('h2', { id: 'trash-title', text: 'Destroyed' }), closeBtn]),
    el('p', { text: 'Empty the computer\'s trash to delete these for good.' }),
    problem,
    list,
  ]);

  async function act(button, run) {
    for (const b of list.querySelectorAll('button')) b.disabled = true;
    button.textContent = 'Working…';
    const res = await run();
    problem.hidden = res.ok;
    problem.textContent = res.error || '';
    draw();
  }

  function draw() {
    const items = (app.state.trash && app.state.trash.items) || [];
    if (!items.length) { dialog.close(); return; }
    list.replaceChildren(...items.map((item) => {
      const button = (text, run) => {
        const b = el('button', { type: 'button', class: 'btn btn-small', text });
        b.addEventListener('click', () => act(b, run));
        return b;
      };
      const where = item.in_trash ? 'in the trash' : 'only hidden, not deleted';
      return el('li', {}, [
        el('div', { class: 'trash-what' }, [
          el('strong', { text: item.title }),
          el('span', { text: (item.kind === 'swarm' ? 'Swarm' : 'Session') + ' · ' + app.fmtWhen(item.destroyed_at) + ' · ' + where }),
        ]),
        ...(item.in_trash ? [] : [button('Move to trash', () => app.destroyPlanet(item.id))]),
        button(item.in_trash ? 'Restore' : 'Show again', () => app.restorePlanet(item.id)),
      ]);
    }));
  }

  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  draw();
}

function buildDestroySection(app, parent, planet) {
  const actions = el('div', { class: 'panel-actions' });
  const destroyBtn = el('button', {
    type: 'button', class: 'btn btn-danger', text: 'Destroy', disabled: panel.busy,
    onclick: () => { panel.confirm = true; panel.error = null; rerenderPanel(app); },
  });
  actions.append(el('span', { class: 'spacer' }), destroyBtn);
  parent.append(actions);

  if (panel.confirm) {
    const cancel = el('button', {
      type: 'button', class: 'btn btn-small', text: 'Cancel', disabled: panel.busy,
      onclick: () => { panel.confirm = false; panel.error = null; rerenderPanel(app); },
    });
    const okBtn = el('button', {
      type: 'button', class: 'btn btn-danger-solid btn-small',
      text: panel.busy ? 'Destroying…' : 'Destroy', disabled: panel.busy,
    });
    okBtn.addEventListener('click', async () => {
      panel.busy = true;
      panel.error = null;
      rerenderPanel(app);
      const token = panel.token;
      const res = await app.destroyPlanet(planet.id);
      if (res && !res.ok && token === panel.token) {
        panel.busy = false;
        panel.confirm = false;
        panel.error = res.error || 'Could not destroy it.';
        rerenderPanel(app);
      }
    });
    const box = el('div', { class: 'confirm-box' }, [
      el('p', { text: destroyQuestion(planet) }),
      el('div', { class: 'confirm-actions' }, [cancel, okBtn]),
    ]);
    parent.append(box);
  }
  if (panel.error) {
    parent.append(el('div', { class: 'error-text', role: 'alert', text: panel.error }));
  }
}

function buildSessionPanel(app, planet) {
  const inner = el('div', { class: 'panel-inner' });
  inner.append(buildPanelHeader(app, planet));

  const tool = planet.tool || '';
  const badges = el('div', { class: 'badges' }, [
    buildBadge(app.toolName(tool), 'badge-tool-' + tool),
    buildBadge('Session'),
    buildBadge(systemName(planet.system)),
  ]);
  inner.append(badges);

  const shareLine = el('p', { class: 'share-line' });
  if (planet.share != null) {
    shareLine.append(
      el('strong', { text: app.fmtPercent(planet.share) }),
      ' of all ' + app.toolName(tool) + ' use ' + app.rangePhrase()
    );
  } else {
    shareLine.textContent = app.toolName(tool) + ' has no usage numbers in this range.';
  }
  inner.append(shareLine);

  inner.append(el('div', { class: 'session-actions' }, [
    el('button', { type: 'button', class: 'btn btn-primary', text: 'Open conversation', onclick: () => app.openChat(planet.id) }),
    el('button', { type: 'button', class: 'btn', text: 'Continue in Orca', onclick: () => app.openInOrca(planet) }),
  ]));

  const kv = el('dl', { class: 'kv' }, [
    el('dt', { text: 'Model' }), el('dd', { text: planet.model || '—' }),
    el('dt', { text: 'Project' }), el('dd', { text: systemName(planet.system) }),
    el('dt', { text: 'Folder' }), el('dd', { class: 'mono', text: planet.cwd || '—' }),
    el('dt', { text: 'Started' }), el('dd', { text: app.fmtDateTime(planet.started) }),
    el('dt', { text: 'Last used' }), el('dd', { text: app.fmtDateTime(planet.last) }),
  ]);
  if (planet.steps != null) kv.append(el('dt', { text: 'Steps' }), el('dd', { text: app.fmtShort(planet.steps) }));
  inner.append(kv);

  const tokenSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Tokens' }),
  ]);
  if (planet.tokens) {
    const table = el('table', { class: 'token-table' });
    const tbody = el('tbody');
    for (const [label, value] of app.tokenRows(planet.tokens)) {
      tbody.append(el('tr', null, [
        el('th', { scope: 'row', text: label }),
        el('td', { text: app.fmtShort(value), title: app.fmtNumber(value) }),
      ]));
    }
    table.append(tbody);
    tokenSection.append(table);
  } else {
    tokenSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'This session has no token counts in this range.' }));
  }
  inner.append(tokenSection);

  buildDestroySection(app, inner, planet);
  return inner;
}

function buildSwarmPanel(app, planet) {
  const inner = el('div', { class: 'panel-inner' });
  inner.append(buildPanelHeader(app, planet));

  inner.append(el('div', { class: 'badges' }, [
    buildBadge('Swarm'),
    buildBadge('Level: ' + app.swarmLevelLabel(planet.level)),
    buildBadge(systemName(planet.system)),
  ]));

  inner.append(el('div', { class: 'session-actions' },
    el('button', { type: 'button', class: 'btn btn-primary', text: 'Open conversation', onclick: () => app.openChat(planet.id) })));

  inner.append(el('dl', { class: 'kv' }, [
    el('dt', { text: 'Board' }), el('dd', { class: 'mono', text: planet.board_path || '—' }),
    el('dt', { text: 'Started' }), el('dd', { text: app.fmtDateTime(planet.started) }),
    el('dt', { text: 'Last used' }), el('dd', { text: app.fmtDateTime(planet.last) }),
  ]));

  let entry = app.getSwarmEntry(planet.id);
  if (!entry) {
    app.ensureSwarm(planet.id);
    entry = app.getSwarmEntry(planet.id);
  }

  const membersData = (entry && entry.data && entry.data.members) ||
    (Array.isArray(planet.moons) ? planet.moons : []);

  const memberSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Members' }),
  ]);
  if (membersData.length) {
    const list = el('div', { class: 'member-list' });
    for (const m of membersData) {
      const state = m.state || 'idle';
      list.append(el('div', { class: 'member' }, [
        el('span', { class: 'state-dot state-' + state, 'aria-hidden': 'true' }),
        el('span', { class: 'member-name', text: m.name || '—' }),
        el('span', { class: 'member-role', text: m.role || '' }),
        el('span', { class: 'state-label', text: app.swarmStateLabel(state) }),
        el('span', { class: 'member-model', text: m.model || '' }),
      ]));
    }
    memberSection.append(list);
  } else {
    memberSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'No members yet.' }));
  }
  inner.append(memberSection);

  const postSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Messages' }),
  ]);
  let postsScroller = null;

  if (!entry || (entry.loading && !entry.data)) {
    postSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Loading the board…' }));
  } else if (entry.error && !entry.data) {
    const retry = el('button', {
      type: 'button', class: 'btn btn-small', text: 'Try again',
      onclick: () => {
        app.ensureSwarm(planet.id, { force: true });
        rerenderPanel(app);
      },
    });
    postSection.append(el('p', { class: 'error-text', role: 'alert', text: entry.error }), retry);
  } else if (entry.data) {
    if (entry.error) {
      postSection.append(el('div', { class: 'error-text', text: 'Could not refresh: ' + entry.error }));
    }
    const posts = entry.data.posts || [];
    postsScroller = posts.length
      ? buildChat(app, swarmMessages(planet.id, posts, entry.data.members || []), { compact: true, label: 'Messages on the swarm board' })
      : el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'No messages yet.' });
    postSection.append(postsScroller);
  }
  inner.append(postSection);

  buildDestroySection(app, inner, planet);
  const posts = inner.querySelector('.chat');
  if (posts) keepPostScroll('panel', planet.id, posts);
  return inner;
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

  // Destroy controls live below the note actions.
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
  if (!id || !planet) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  if (panel.editing && (!panel.draft || panel.draft._id !== planet.id)) {
    panel.editing = false;
    panel.draft = null;
    panel.conflict = null;
  }
  const prevScroll = host.scrollTop;
  host.hidden = false;
  let body;
  if (planet.kind === 'session') body = buildSessionPanel(app, planet);
  else if (planet.kind === 'swarm') body = buildSwarmPanel(app, planet);
  else if (planet.kind === 'note') body = buildNotePanel(app, planet);
  else body = el('div', { class: 'panel-inner' }, [buildPanelHeader(app, planet), el('p', { text: 'Unknown kind of planet.' })]);
  if (panel.saving) lockFields(body);
  host.replaceChildren(body);
  if (prevScroll > 0) host.scrollTop = prevScroll;
}

// ---------------------------------------------------------------------------
// Chats tab: swarm boards and the conversations of single sessions
// ---------------------------------------------------------------------------
const CHAT_KINDS = [['all', 'All'], ['session', 'Conversations'], ['swarm', 'Swarms']];

export function getOpenBoardId() {
  return chatsTab.openId && chatsTab.openId.startsWith('swarm:') ? chatsTab.openId : null;
}

// From a planet: Esc goes back to it.
export function openChat(id) {
  Object.assign(chatsTab, { openId: id, showList: false, fromHome: true, focus: true });
}

export function leaveChat() {
  const back = chatsTab.fromHome;
  chatsTab.fromHome = false;
  return back;
}

function boardFromId(app, id) {
  const planet = app.findPlanet(id);
  const entry = app.getSwarmEntry(id);
  const data = entry && entry.data;
  return {
    planet,
    data,
    title: (data && data.title) || (planet && planet.title) || id,
    level: (planet && planet.level) || (data && data.level) || '',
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

function chatsOf(app) {
  return ((app.state.universe && app.state.universe.planets) || [])
    .filter((p) => (chatsTab.kind === 'all' ? p.kind !== 'note' : p.kind === chatsTab.kind))
    .sort((a, b) => new Date(b.last) - new Date(a.last));
}

function buildChatList(app, chats) {
  return el('nav', { class: 'room-list', 'aria-label': 'Chats' }, [
    el('div', { class: 'range-switch', role: 'group', 'aria-label': 'Kind of chat' }, CHAT_KINDS.map(([kind, label]) => el('button', {
      type: 'button', class: 'range-btn', text: label, 'aria-pressed': chatsTab.kind === kind ? 'true' : 'false',
      onclick: () => { chatsTab.kind = kind; renderChatsTab(app); },
    }))),
    chats.length ? el('ul', null, chats.map((chat) => el('li', null, el('button', {
      type: 'button', class: 'room-pick', 'aria-current': chat.id === chatsTab.openId ? 'true' : null,
      onclick: () => {
        Object.assign(chatsTab, { openId: chat.id, showList: false, fromHome: false });
        renderChatsTab(app);
      },
    }, [
      el('img', { src: './logos/' + (LOGOS[chat.tool] || 'swarm') + '.svg', alt: chat.kind === 'swarm' ? 'Swarm' : app.toolName(chat.tool), width: '18', height: '18' }),
      el('span', { class: 'room-pick-title', text: chat.title || chat.id }),
      liveNames(chat.moons || []).length ? el('span', { class: 'state-dot state-active', role: 'img', 'aria-label': 'working' }) : null,
      el('span', { class: 'room-pick-meta', text: systemName(chat.system) + ' · ' + app.fmtWhen(chat.last), title: app.fmtDateTime(chat.last) }),
    ])))) : el('p', { class: 'muted', text: 'No ' + (chatsTab.kind === 'swarm' ? 'swarms' : 'conversations') + ' in this time range.' }),
  ]);
}

function buildMember(app, m, index) {
  const state = m.state || 'idle';
  return el('li', { class: 'chat-member' }, [
    buildAvatar(app, m.name || '?', index),
    el('span', { class: 'chat-member-text' }, [
      el('span', { class: 'member-name', text: m.name || '—' }),
      el('span', { class: 'member-model', text: [m.role, m.model].filter(Boolean).join(' · ') }),
    ]),
    el('span', { class: 'state-label' }, [
      el('span', { class: 'state-dot state-' + state, 'aria-hidden': 'true' }),
      m.stateText || app.swarmStateLabel(state),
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
  Object.assign(form.dataset, { board: id, live: names.join() });
  return form;
}

// Show the message at once, then send one after the other so that they keep their order.
async function sendMessage(app, id, item) {
  if (!outbox.has(id)) outbox.set(id, { items: [], running: false });
  const box = outbox.get(id);
  const { data } = boardFromId(app, id);
  Object.assign(item, { at: new Date().toISOString(), error: null, after: Math.max(0, ...((data && data.posts) || []).map((p) => p.seq)) });
  box.items = [...box.items.filter((i) => i !== item), item];
  postScroll.tab = null; // show the end of the chat
  renderChatsTab(app);
  if (box.running) return;
  box.running = true;
  for (let next; (next = box.items.find((i) => !i.error));) {
    next.error = await app.postToSwarm(id, '@' + next.to + ' ' + next.text);
    if (!next.error) box.items = box.items.filter((i) => i !== next);
    if (chatsTab.openId === id) renderChatsTab(app);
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
        { label: 'Remove', run: () => { box.items = box.items.filter((i) => i !== item); renderChatsTab(app); } },
      ] : [],
    });
  }
  return rest;
}

function liveNames(members) {
  return members.filter((m) => m.state === 'active' || m.state === 'starting').map((m) => m.name);
}

function buildBoardChat(app, id, data, members) {
  const posts = data.posts || [];
  const messages = swarmMessages(id, posts, members, data.live);
  messages.push(...unsentMessages(app, id, messages));
  if (!messages.length) return el('div', { class: 'empty', text: 'No messages yet.' });
  const thinking = ((data.live && data.live.working) || []).map((name) => ({ name, color: members.findIndex((m) => m.name === name) }));
  const chat = buildChat(app, messages, { label: 'Messages on the board', thinking });
  keepPostScroll('tab', id, chat);
  return chat;
}

function buildMemberList(app, members) {
  return el('ul', null, members.map((m, i) => buildMember(app, m, i)));
}

// New messages must not take the writing box away while someone is typing in it.
function updateOpenBoard(app, host, id) {
  const composer = host.querySelector('.composer');
  if (!composer || !composer.contains(document.activeElement) || composer.dataset.board !== id) return false;
  const { planet, data } = boardFromId(app, id);
  if (!data || !planet) return false;
  const members = data.members || [];
  if (composer.dataset.live !== ['boss', ...liveNames(members)].join()) return false;
  host.querySelector('.room-main > .chat, .room-main > .empty').replaceWith(buildBoardChat(app, id, data, members));
  host.querySelector('.room-side ul').replaceWith(buildMemberList(app, members));
  replaceChatList(host, buildChatList(app, chatsOf(app)));
  return true;
}

function replaceChatList(host, list) {
  const old = host.querySelector('.room-list');
  const top = old.scrollTop;
  old.replaceWith(list);
  list.scrollTop = top;
}

function buildRoomHead(app, { id, title, sub, planet, action }) {
  return el('div', { class: 'room-head' }, [
    el('button', {
      type: 'button', class: 'panel-close room-back', 'aria-label': 'Back to the list', text: '←',
      onclick: () => { chatsTab.showList = true; renderChatsTab(app); },
    }),
    el('div', { class: 'convo-title' }, [el('h2', { id: 'room-title', text: title }), el('p', { text: sub })]),
    action,
    planet ? el('button', {
      type: 'button', class: 'btn btn-small room-home', text: 'Show in Home',
      onclick: () => app.selectPlanet(id, { focus: true }),
    }) : null,
  ]);
}

const SESSION_STATE = {
  working: ['active', 'working'], waiting: ['starting', 'waiting for your answer in Orca'], idle: ['idle', 'open'], closed: ['idle', 'closed'],
};

function buildSessionSide(app, planet) {
  const [state, stateText] = SESSION_STATE[conversationState()] || ['idle', 'not known'];
  const facts = [
    ['Project', systemName(planet.system)],
    ['Folder', planet.cwd || '—'],
    ['Started', app.fmtDateTime(planet.started)],
    ['Last used', app.fmtDateTime(planet.last)],
    planet.steps == null ? null : ['Steps', app.fmtShort(planet.steps)],
  ];
  return el('aside', { class: 'room-side', 'aria-labelledby': 'room-members' }, [
    el('h2', { id: 'room-members', text: 'Member' }),
    el('ul', null, buildMember(app, { name: app.toolName(planet.tool), model: planet.model, state, stateText }, TOOL_COLOR[planet.tool])),
    el('h2', { text: 'About this chat' }),
    el('dl', { class: 'kv' }, facts.filter(Boolean).flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })])),
    planet.tokens ? el('h2', { text: 'Tokens' }) : null,
    planet.tokens ? el('dl', { class: 'kv' }, app.tokenRows(planet.tokens).flatMap(([name, n]) => [
      el('dt', { text: name }), el('dd', { text: app.fmtShort(n), title: app.fmtNumber(n) }),
    ])) : null,
  ]);
}

function renderSession(app, host, id) {
  const open = host.querySelector('.room-main');
  const known = open && open.dataset.session === id;
  // Outside the chosen time range now: go on with what was known when it was opened.
  const planet = app.findPlanet(id) || (known ? chatsTab.planet : null);
  if (!planet) return false;
  chatsTab.planet = planet;
  const tool = app.toolName(planet.tool);
  const head = buildRoomHead(app, {
    id, planet: app.findPlanet(id), title: planet.title || id, sub: [tool, planet.model, app.fmtDateTime(planet.last)].filter(Boolean).join(' · '),
    action: el('button', { type: 'button', class: 'btn btn-primary btn-small', text: 'Continue in Orca', onclick: () => app.openInOrca(planet) }),
  });
  if (known) {
    // The messages and the writing box look after themselves.
    open.querySelector('.room-head').replaceWith(head);
    host.querySelector('.room-side').replaceWith(buildSessionSide(app, planet));
    replaceChatList(host, buildChatList(app, chatsOf(app)));
  } else {
    const chat = openConversation(app, planet, () => {
      const side = host.querySelector('.room-side');
      if (side && chatsTab.openId === id) side.replaceWith(buildSessionSide(app, chatsTab.planet));
    });
    showRoom(app, host, [el('section', { class: 'room-main', 'aria-labelledby': 'room-title', dataset: { session: id } }, [head, ...chat]), buildSessionSide(app, planet)]);
  }
  placeConversation();
  return true;
}

function showRoom(app, host, room) {
  const before = host.querySelector('.room-list');
  const top = before ? before.scrollTop : 0;
  const list = buildChatList(app, chatsOf(app));
  host.replaceChildren(list, ...room);
  list.scrollTop = top;
}

function buildRoom(app, id) {
  const { planet, data, title, level } = boardFromId(app, id);
  if (!app.getSwarmEntry(id)) app.ensureSwarm(id);
  const entry = app.getSwarmEntry(id);
  const started = (data && data.started) || (planet && planet.started) || '';
  const boardPath = (data && data.board_path) || (planet && planet.board_path) || '';
  const members = (data && data.members) || (planet && planet.moons) || [];

  const main = el('section', { class: 'room-main', 'aria-labelledby': 'room-title' }, buildRoomHead(app, {
    id, planet, title, sub: 'Level ' + app.swarmLevelLabel(level) + ' · started ' + app.fmtDateTime(started),
  }));
  if (!planet) main.append(el('div', { class: 'warn-box', text: 'This board is outside the chosen time range or was destroyed.' }));
  if (data) {
    if (entry.error) main.append(el('div', { class: 'error-text', text: 'Could not refresh: ' + entry.error }));
    main.append(buildBoardChat(app, id, data, members));
    main.append(buildBoardComposer(app, id, liveNames(members)));
  } else if (entry && entry.error) {
    main.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Could not load the board: ' + entry.error }),
      el('button', {
        type: 'button', class: 'btn btn-small', text: 'Try again',
        onclick: () => { app.ensureSwarm(id, { force: true }); renderChatsTab(app); },
      }),
    ]));
  } else main.append(el('div', { class: 'loading', text: 'Loading the board…' }));

  const side = el('aside', { class: 'room-side', 'aria-labelledby': 'room-members' }, [
    el('h2', { id: 'room-members', text: 'Members' }),
    buildMemberList(app, members),
    boardPath ? el('p', { class: 'room-path mono', text: boardPath }) : null,
  ]);
  return [main, side];
}

export function renderChatsTab(app) {
  app.keepFocus(app.els.tabChats, () => renderChatsTabNow(app));
  const box = chatsTab.focus && app.els.tabChats.querySelector('.composer textarea');
  if (!box) return;
  chatsTab.focus = false;
  // On a touch screen this would open the keyboard over the conversation.
  if (!window.matchMedia('(pointer: coarse)').matches) box.focus({ preventScroll: true });
}

function renderChatsTabNow(app) {
  const host = app.els.tabChats;
  const chats = chatsOf(app);
  if (!chatsTab.openId && chats.length) chatsTab.openId = chats[0].id;
  const id = chatsTab.openId;
  host.classList.toggle('is-list', chatsTab.showList);
  if (id && id === getOpenBoardId()) {
    closeConversation();
    if (!updateOpenBoard(app, host, id)) showRoom(app, host, buildRoom(app, id));
    return;
  }
  if (id && renderSession(app, host, id)) return;
  chatsTab.openId = null; // nothing to show, so look again next time
  if (app.state.universe) {
    showRoom(app, host, [el('section', { class: 'room-main' }, el('div', { class: 'empty', text: 'Choose a chat on the left.' }))]);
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
  const destroyBtn = el('button', {
    type: 'button', class: 'btn btn-danger btn-small', text: 'Destroy', disabled: busy,
    onclick: () => { notesTab.confirmId = note.id; renderNotesTab(app); },
  });
  card.append(el('div', { class: 'note-actions' }, [editBtn, doneBtn, destroyBtn]));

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

  if (notesTab.confirmId === note.id) {
    const cancel = el('button', {
      type: 'button', class: 'btn btn-small', text: 'Cancel', disabled: busy,
      onclick: () => { notesTab.confirmId = null; renderNotesTab(app); },
    });
    const okBtn = el('button', {
      type: 'button', class: 'btn btn-danger-solid btn-small',
      text: busy ? 'Destroying…' : 'Destroy', disabled: busy,
    });
    okBtn.addEventListener('click', async () => {
      if (notesTab.busyId) return;
      notesTab.busyId = note.id;
      renderNotesTab(app);
      const res = await app.destroyPlanet(note.id);
      notesTab.busyId = null;
      if (res && res.ok) notesTab.confirmId = null;
      renderNotesTab(app);
    });
    card.append(el('div', { class: 'confirm-box' }, [
      el('p', { text: destroyQuestion(note) }),
      el('div', { class: 'confirm-actions' }, [cancel, okBtn]),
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
      onclick: () => { notesTab.filter = value; notesTab.confirmId = null; renderNotesTab(app); },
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
