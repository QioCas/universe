// panels.js — side panel, note editor/modal, notes list, swarm board, trash.
import { marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.js';

const COLOR_OPTIONS = [
  ['gold', 'Vàng'],
  ['pink', 'Hồng'],
  ['cyan', 'Xanh ngọc'],
  ['lime', 'Xanh lá'],
  ['orange', 'Cam'],
  ['violet', 'Tím'],
];

const KIND_LABEL = { session: 'Phiên', swarm: 'Swarm', note: 'Ghi chú' };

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

const swarmTab = { openId: null };
const notesTab = { filter: 'all', confirmId: null, busyId: null, conflict: null };
const trashTab = { busyId: null, error: null };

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

function renderMarkdown(text) {
  const wrap = el('div', { class: 'md' });
  const source = String(text == null ? '' : text);
  try {
    const raw = marked.parse(source, { gfm: true, breaks: false, async: false });
    const clean = DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'script'],
      FORBID_ATTR: ['style'],
    });
    wrap.innerHTML = clean; // sanitized by DOMPurify
    for (const a of wrap.querySelectorAll('a')) {
      a.setAttribute('rel', 'noopener noreferrer');
      a.setAttribute('target', '_blank');
    }
    for (const inp of wrap.querySelectorAll('input')) {
      inp.setAttribute('disabled', '');
      inp.setAttribute('tabindex', '-1');
    }
  } catch (e) {
    wrap.textContent = source;
  }
  return wrap;
}

function copyToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) resolve(); else reject(new Error('Không chép được.'));
  });
}

const NEW_SYSTEM = '__new__';

// The folder id `lab` is shown as `Lab` (see CONTRACT.md, Projects).
function systemName(id) {
  if (!id) return 'Khác';
  return id === 'lab' ? 'Lab' : String(id);
}

function projectName(note) {
  return note.system ? systemName(note.system) : 'Ý tưởng tự do';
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
  if (!String(draft.title || '').trim()) return 'Hãy nhập tiêu đề.';
  if (draft._newSystem && !draft.system) return 'Hãy nhập tên dự án mới.';
  return null;
}

const DISCARD_TEXT = 'Ghi chú có phần chưa lưu. Bỏ phần đó?';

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

// Esc first closes an open "Phá hủy" question.
export function cancelConfirm(app, tab) {
  if (tab === 'notes' && notesTab.confirmId && !notesTab.busyId) {
    notesTab.confirmId = null;
    renderNotesTab(app);
    return true;
  }
  if (tab === 'universe' && panel.confirm && !panel.busy) {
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
  setTimeout(() => {
    node.scrollTop = saved && !saved.atEnd ? saved.top : node.scrollHeight;
    node.addEventListener('scroll', () => {
      if (!node.isConnected) return;
      postScroll[slot] = { id, top: node.scrollTop, atEnd: node.scrollTop + node.clientHeight >= node.scrollHeight - 24 };
    });
  }, 0);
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
    el('p', { text: 'Ghi chú vừa được sửa ở nơi khác.' }),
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
    type: 'text', id: titleId, value: draft.title, placeholder: 'Tiêu đề ngắn', maxlength: '200',
    autocomplete: 'off',
  });
  titleInput.addEventListener('input', () => { draft.title = titleInput.value; });
  form.append(el('label', { class: 'field' }, [
    el('span', { text: 'Tiêu đề' }),
    titleInput,
  ]));

  const bodyId = formId + '-body';
  const bodyInput = el('textarea', {
    id: bodyId, placeholder: 'Viết ý tưởng. Dùng - [ ] cho việc cần làm.', rows: '8',
  });
  bodyInput.value = draft.body;
  bodyInput.addEventListener('input', () => { draft.body = bodyInput.value; });
  form.append(el('label', { class: 'field' }, [
    el('span', { text: 'Nội dung (Markdown)' }),
    bodyInput,
  ]));

  const colorField = el('fieldset', { class: 'field', style: 'border:0;padding:0;margin:0 0 12px;' }, [
    el('span', { text: 'Màu', style: 'display:block;margin-bottom:5px;font-size:12.5px;color:var(--muted);' }),
  ]);
  const colorPicker = el('div', { class: 'color-picker', role: 'radiogroup', 'aria-label': 'Màu ghi chú' });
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
  systemSelect.append(el('option', { value: '', text: 'Ý tưởng tự do' }));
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
  systemSelect.append(el('option', { value: NEW_SYSTEM, text: '+ Dự án mới…' }));
  const newSystem = el('input', {
    type: 'text', maxlength: '40', placeholder: 'Tên môn hoặc dự án mới, ví dụ MON-A', 'aria-label': 'Tên dự án mới',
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
    el('span', { text: 'Dự án' }),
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
  panel.scroll = 0;
  panel.token += 1;
  const host = document.getElementById('side-panel');
  if (host) host.scrollTop = 0;
}

function rerenderPanel(app) {
  renderSidePanel(app);
}

function buildPanelHeader(app, planet) {
  const close = el('button', {
    type: 'button', class: 'panel-close', 'aria-label': 'Đóng bảng chi tiết', text: '×',
    onclick: () => app.closePanel(),
  });
  return el('div', { class: 'panel-head' }, [
    el('h2', { text: planet.title || planet.id || '' }),
    close,
  ]);
}

function buildDestroySection(app, parent, planet) {
  const actions = el('div', { class: 'panel-actions' });
  const destroyBtn = el('button', {
    type: 'button', class: 'btn btn-danger', text: 'Phá hủy', disabled: panel.busy,
    onclick: () => { panel.confirm = true; panel.error = null; rerenderPanel(app); },
  });
  actions.append(el('span', { class: 'spacer' }), destroyBtn);
  parent.append(actions);

  if (panel.confirm) {
    const cancel = el('button', {
      type: 'button', class: 'btn btn-small', text: 'Hủy', disabled: panel.busy,
      onclick: () => { panel.confirm = false; panel.error = null; rerenderPanel(app); },
    });
    const okBtn = el('button', {
      type: 'button', class: 'btn btn-danger-solid btn-small',
      text: panel.busy ? 'Đang phá hủy…' : 'Phá hủy', disabled: panel.busy,
    });
    okBtn.addEventListener('click', async () => {
      panel.busy = true;
      panel.error = null;
      rerenderPanel(app);
      const res = await app.destroyPlanet(planet.id);
      if (res && !res.ok) {
        panel.busy = false;
        panel.confirm = false;
        panel.error = res.error || 'Không phá hủy được.';
        rerenderPanel(app);
      }
    });
    const box = el('div', { class: 'confirm-box' }, [
      el('p', { text: 'Phá hủy hành tinh này khỏi vũ trụ? Log gốc không bị xóa. Bạn có thể khôi phục trong Thùng rác.' }),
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
    buildBadge('Phiên'),
    buildBadge(systemName(planet.system)),
  ]);
  inner.append(badges);

  const shareLine = el('p', { class: 'share-line' });
  if (tool === 'agy') {
    shareLine.textContent = 'Số bước: ' + app.fmtNumber(planet.steps) + ' · agy không ghi token';
  } else if (planet.share != null) {
    shareLine.append(
      'Chiếm ',
      el('strong', { text: app.fmtPercent(planet.share) }),
      ' mức dùng ' + app.toolName(tool) + ' ' + app.rangePhrase()
    );
  } else {
    shareLine.textContent = app.toolName(tool) + ' không có tỷ lệ dùng trong khoảng này.';
  }
  inner.append(shareLine);

  const kv = el('dl', { class: 'kv' }, [
    el('dt', { text: 'Công cụ' }), el('dd', { text: app.toolName(tool) }),
    el('dt', { text: 'Model' }), el('dd', { text: planet.model || '—' }),
    el('dt', { text: 'Dự án' }), el('dd', { text: systemName(planet.system) }),
    el('dt', { text: 'Thư mục' }), el('dd', { class: 'mono', text: planet.cwd || '—' }),
    el('dt', { text: 'Bắt đầu' }), el('dd', { text: app.fmtDateTime(planet.started) }),
    el('dt', { text: 'Dùng gần nhất' }), el('dd', { text: app.fmtDateTime(planet.last) }),
    el('dt', { text: 'Số lượt' }), el('dd', { text: app.fmtNumber(planet.turns) }),
  ]);
  inner.append(kv);

  const tokenSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Token' }),
  ]);
  if (planet.tokens) {
    const t = planet.tokens;
    const rows = [
      ['Đầu vào', t.input],
      ['Đầu ra', t.output],
      ['Suy luận', t.reasoning],
      ['Đọc cache', t.cache_read],
      ['Ghi cache', t.cache_write],
    ];
    const table = el('table', { class: 'token-table' });
    const tbody = el('tbody');
    for (const [label, value] of rows) {
      tbody.append(el('tr', null, [
        el('th', { scope: 'row', text: label }),
        el('td', { text: app.fmtNumber(value) }),
      ]));
    }
    table.append(tbody);
    tokenSection.append(table);
  } else {
    tokenSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'agy không ghi token.' }));
  }
  inner.append(tokenSection);

  if (planet.resume) {
    const resumeSection = el('div', { class: 'panel-section' }, [
      el('h3', { text: 'Lệnh tiếp tục' }),
    ]);
    const copyBtn = el('button', { type: 'button', class: 'btn btn-small copy-btn', text: 'Chép' });
    copyBtn.setAttribute('aria-label', 'Chép lệnh tiếp tục');
    copyBtn.addEventListener('click', () => {
      copyToClipboard(planet.resume).then(
        () => {
          copyBtn.textContent = 'Đã chép';
          setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Chép'; }, 1600);
        },
        () => {
          copyBtn.textContent = 'Không chép được';
          setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Chép'; }, 2000);
        }
      );
    });
    const code = el('code', { class: 'resume-code', text: planet.resume });
    resumeSection.append(el('div', { class: 'resume-box' }, [code, copyBtn]));
    inner.append(resumeSection);
  }

  buildDestroySection(app, inner, planet);
  return inner;
}

function buildSwarmPanel(app, planet) {
  const inner = el('div', { class: 'panel-inner' });
  inner.append(buildPanelHeader(app, planet));

  inner.append(el('div', { class: 'badges' }, [
    buildBadge('Swarm'),
    buildBadge('Cấp: ' + app.swarmLevelLabel(planet.level)),
    buildBadge(systemName(planet.system)),
  ]));

  inner.append(el('dl', { class: 'kv' }, [
    el('dt', { text: 'Bảng' }), el('dd', { class: 'mono', text: planet.board_path || '—' }),
    el('dt', { text: 'Bắt đầu' }), el('dd', { text: app.fmtDateTime(planet.started) }),
    el('dt', { text: 'Dùng gần nhất' }), el('dd', { text: app.fmtDateTime(planet.last) }),
  ]));

  let entry = app.getSwarmEntry(planet.id);
  if (!entry) {
    app.ensureSwarm(planet.id);
    entry = app.getSwarmEntry(planet.id);
  }

  const membersData = (entry && entry.data && entry.data.members) ||
    (Array.isArray(planet.moons) ? planet.moons : []);

  const memberSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Thành viên' }),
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
    memberSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Chưa có thành viên.' }));
  }
  inner.append(memberSection);

  const postSection = el('div', { class: 'panel-section' }, [
    el('h3', { text: 'Bài đăng' }),
  ]);
  const postsScroller = el('div', { class: 'posts-scroll', tabindex: '0', 'aria-label': 'Bài đăng của bảng swarm' });

  if (!entry || (entry.loading && !entry.data)) {
    postSection.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Đang tải bảng swarm…' }));
  } else if (entry.error && !entry.data) {
    const retry = el('button', {
      type: 'button', class: 'btn btn-small', text: 'Thử lại',
      onclick: () => {
        app.ensureSwarm(planet.id, { force: true });
        rerenderPanel(app);
      },
    });
    postSection.append(el('p', { class: 'error-text', role: 'alert', text: entry.error }), retry);
  } else if (entry.data) {
    if (entry.error) {
      postSection.append(el('div', { class: 'error-text', text: 'Không làm mới được: ' + entry.error }));
    }
    const posts = Array.isArray(entry.data.posts) ? entry.data.posts.slice() : [];
    posts.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    if (!posts.length) {
      postsScroller.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Chưa có bài đăng.' }));
    } else {
      for (const p of posts) {
        const head = el('div', { class: 'post-head' }, [
          el('span', { class: 'post-from', text: p.from || '—' }),
        ]);
        if (Array.isArray(p.to) && p.to.length) {
          head.append(el('span', { class: 'post-to', text: '→ @' + p.to.join(', @') }));
        }
        head.append(
          el('span', { text: '#' + (p.seq != null ? p.seq : '?') }),
          el('span', { text: app.fmtDateTime(p.at) })
        );
        postsScroller.append(el('div', { class: 'post' }, [
          head,
          el('p', { class: 'post-text', text: p.text || '' }),
        ]));
      }
    }
    postSection.append(postsScroller);
  }
  inner.append(postSection);

  buildDestroySection(app, inner, planet);
  const posts = inner.querySelector('.posts-scroll');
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
          type: 'button', class: 'btn btn-small', text: 'Lưu thành ghi chú mới', disabled: panel.saving,
          onclick: () => savePanelAsNew(app),
        }));
      }
    }
    if (panel.conflict) {
      inner.append(buildConflictBox([
        { label: 'Tải bản mới', onClick: () => applyFreshConflict(app, planet), disabled: panel.saving },
        {
          label: 'Vẫn lưu bản của tôi', primary: true, disabled: panel.saving,
          onClick: () => { if (panel.conflict) savePanelNote(app, planet, panel.conflict.current.rev); },
        },
      ]));
    }
    const cancel = el('button', {
      type: 'button', class: 'btn', text: 'Hủy', disabled: panel.saving,
      onclick: () => {
        if (!confirmDiscardPanel()) return;
        panel.editing = false; panel.draft = null; panel.error = null; panel.conflict = null;
        rerenderPanel(app);
        focusEditButton(app);
      },
    });
    const save = el('button', {
      type: 'submit', class: 'btn btn-primary', text: panel.saving ? 'Đang lưu…' : 'Lưu',
      disabled: panel.saving || !!panel.conflict,
      form: form.id,
    });
    inner.append(el('div', { class: 'panel-actions' }, [el('span', { class: 'spacer' }), cancel, save]));
    return inner;
  }

  inner.append(el('div', { class: 'badges' }, [
    buildBadge(projectName(planet), planet.system ? '' : 'badge-warn'),
    planet.done ? buildBadge('Đã xong', 'badge-done') : buildBadge('Chưa xong'),
  ]));

  const md = renderMarkdown(planet.body || '');
  inner.append(el('div', { class: 'panel-section' }, md));

  const editBtn = el('button', {
    type: 'button', class: 'btn btn-small', text: 'Sửa', dataset: { role: 'edit' },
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
    type: 'button', class: 'btn btn-small', text: planet.done ? 'Bỏ đánh dấu xong' : 'Đánh dấu xong',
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
    const res = await app.updateNote(planet.id, patch);
    panel.busy = false;
    if (res && res.ok) {
      panel.conflict = null;
      app.toast(planet.done ? 'Đã bỏ đánh dấu xong.' : 'Đã đánh dấu xong.', 'good');
    } else if (res && res.conflict) {
      panel.conflict = { current: res.current, pending };
    } else if (res) {
      panel.error = res.error || 'Không cập nhật được.';
    }
    rerenderPanel(app);
  });
  const actions = el('div', { class: 'panel-actions' }, [editBtn, doneBtn]);
  inner.append(actions);

  if (panel.conflict && panel.conflict.pending) {
    inner.append(buildConflictBox([
      { label: 'Tải bản mới', onClick: () => applyFreshConflict(app, planet), disabled: panel.busy },
      { label: 'Vẫn lưu bản của tôi', primary: true, disabled: panel.busy, onClick: () => retryPanelDone(app, planet) },
    ]));
  }

  // Destroy controls live below the note actions.
  buildDestroySection(app, inner, planet);
  return inner;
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
  const res = await app.updateNote(planet.id, patch);
  panel.busy = false;
  if (res && res.ok) {
    panel.conflict = null;
    app.toast(pending.done ? 'Đã đánh dấu xong.' : 'Đã bỏ đánh dấu xong.', 'good');
  } else if (res && res.conflict) {
    panel.conflict = { current: res.current, pending };
  } else if (res) {
    panel.error = res.error || 'Không cập nhật được.';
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
  const res = await app.updateNote(planet.id, patch);
  panel.saving = false;
  if (res && res.ok) {
    panel.editing = false;
    panel.draft = null;
    panel.error = null;
    panel.conflict = null;
    app.toast('Đã lưu ghi chú.', 'good');
    rerenderPanel(app);
    focusEditButton(app);
  } else if (res && res.conflict) {
    panel.conflict = { current: res.current };
    panel.error = null;
    rerenderPanel(app);
  } else {
    panel.error = (res && res.error) || 'Không lưu được ghi chú.';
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
    app.toast('Đã tạo ghi chú mới.', 'good');
    app.selectPlanet(res.note.id, { focus: true });
  } else {
    panel.error = (res && res.error) || 'Không tạo được ghi chú.';
    rerenderPanel(app);
  }
}

export function renderSidePanel(app) {
  app.keepFocus(app.els.sidePanel, () => renderSidePanelNow(app));
}

// After an edit ends, put the keyboard focus on "Sửa" unless the reader has moved elsewhere.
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
  else body = el('div', { class: 'panel-inner' }, [buildPanelHeader(app, planet), el('p', { text: 'Loại hành tinh không rõ.' })]);
  host.replaceChildren(body);
  if (prevScroll > 0) host.scrollTop = prevScroll;
}

// ---------------------------------------------------------------------------
// Swarm tab
// ---------------------------------------------------------------------------
export function getOpenBoardId() {
  return swarmTab.openId;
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

function renderBoardList(app, inner) {
  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: 'Swarm' }),
      el('p', { class: 'sub', text: 'Các bảng làm việc của đội. Mở một bảng để đọc thành viên và bài đăng.' }),
    ]),
  ]));

  if (app.state.loading.universe && !app.state.loaded.universe) {
    inner.append(el('div', { class: 'loading', text: 'Đang tải danh sách bảng…' }));
    return;
  }
  if (app.state.errors.universe && !app.state.universe) {
    inner.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Không tải được danh sách bảng: ' + app.state.errors.universe }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Thử lại', onclick: () => app.refresh() }),
    ]));
    return;
  }
  const boards = ((app.state.universe && app.state.universe.planets) || []).filter((p) => p.kind === 'swarm');
  if (!boards.length) {
    inner.append(el('div', { class: 'empty', text: 'Chưa có bảng swarm nào trong khoảng này.' }));
    return;
  }
  const grid = el('div', { class: 'card-grid' });
  for (const board of boards) {
    const card = el('button', {
      type: 'button', class: 'board-card',
      onclick: () => {
        swarmTab.openId = board.id;
        app.ensureSwarm(board.id);
        renderSwarmTab(app);
      },
    }, [
      el('span', { class: 'card-title', text: board.title || board.id }),
      el('span', { class: 'card-meta' }, [
        buildBadge('Cấp: ' + app.swarmLevelLabel(board.level)),
        el('span', { text: systemName(board.system) }),
        el('span', { text: (board.posts_count != null ? board.posts_count : 0) + ' bài' }),
        el('span', { text: 'Dùng gần nhất: ' + app.fmtDateTime(board.last) }),
      ]),
      el('span', { class: 'card-desc mono', text: board.board_path || '' }),
    ]);
    grid.append(card);
  }
  inner.append(grid);
}

function renderBoardDetail(app, inner, id) {
  const planet = app.findPlanet(id);
  let entry = app.getSwarmEntry(id);
  if (!entry) {
    app.ensureSwarm(id);
    entry = app.getSwarmEntry(id);
  }

  const back = el('button', {
    type: 'button', class: 'btn btn-ghost', text: '← Danh sách bảng',
    onclick: () => { swarmTab.openId = null; renderSwarmTab(app); },
  });
  const headBtns = [back];
  if (planet) {
    headBtns.push(el('button', {
      type: 'button', class: 'btn btn-small', text: 'Xem trong vũ trụ',
      onclick: () => app.selectPlanet(id, { focus: true }),
    }));
  }
  inner.append(el('div', { class: 'page-head' }, [
    back,
    el('span', { class: 'spacer' }),
    ...headBtns.slice(1),
  ]));

  const data = entry && entry.data;
  const title = (data && data.title) || (planet && planet.title) || id;
  const level = (data && data.level) || (planet && planet.level) || '';
  const started = (data && data.started) || (planet && planet.started) || '';
  const boardPath = (data && data.board_path) || (planet && planet.board_path) || '';
  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: title }),
      el('p', { class: 'sub', text: 'Cấp: ' + app.swarmLevelLabel(level) + ' · Bắt đầu: ' + app.fmtDateTime(started) + (boardPath ? ' · ' + boardPath : '') }),
    ]),
  ]));

  if (!planet) {
    inner.append(el('div', { class: 'warn-box', text: 'Bảng này không còn trong vũ trụ hiện tại (có thể đã bị phá hủy hoặc ngoài khoảng đang chọn).' }));
  }

  const detail = el('div', { class: 'board-detail' });
  const side = el('div', { class: 'board-side' });

  const memberBox = el('div', { class: 'board-box' }, [el('h2', { text: 'Thành viên' })]);
  const members = (data && data.members) || (planet && planet.moons) || [];
  if (!members.length && entry && entry.loading) {
    memberBox.append(el('p', { class: 'muted', text: 'Đang tải…' }));
  } else if (!members.length) {
    memberBox.append(el('p', { class: 'muted', text: 'Chưa có thành viên.' }));
  } else {
    const list = el('div', { class: 'member-list' });
    for (const m of members) {
      const state = m.state || 'idle';
      list.append(el('div', { class: 'member' }, [
        el('span', { class: 'state-dot state-' + state, 'aria-hidden': 'true' }),
        el('span', { class: 'member-name', text: m.name || '—' }),
        el('span', { class: 'member-role', text: m.role || '' }),
        el('span', { class: 'state-label', text: app.swarmStateLabel(state) }),
        el('span', { class: 'member-model', text: m.model || '' }),
      ]));
    }
    memberBox.append(list);
  }
  side.append(memberBox);

  const infoBox = el('div', { class: 'board-box' }, [
    el('h2', { text: 'Thông tin' }),
    el('dl', { class: 'kv' }, [
      el('dt', { text: 'Mã' }), el('dd', { class: 'mono', text: id }),
      el('dt', { text: 'Đường dẫn' }), el('dd', { class: 'mono', text: boardPath || '—' }),
      el('dt', { text: 'Bài đăng' }), el('dd', { text: app.fmtNumber(entry && entry.data ? (entry.data.posts || []).length : (planet && planet.posts_count) || 0) }),
    ]),
  ]);
  side.append(infoBox);
  detail.append(side);

  const chatWrap = el('div', null);
  if (!entry || (entry.loading && !data)) {
    chatWrap.append(el('div', { class: 'loading', text: 'Đang tải bảng swarm…' }));
  } else if (entry.error && !data) {
    chatWrap.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Không tải được bảng swarm: ' + entry.error }),
      el('button', {
        type: 'button', class: 'btn btn-small', text: 'Thử lại',
        onclick: () => { app.ensureSwarm(id, { force: true }); renderSwarmTab(app); },
      }),
    ]));
  } else if (data) {
    if (entry.error) {
      chatWrap.append(el('div', { class: 'error-text', text: 'Không làm mới được: ' + entry.error }));
    }
    const posts = Array.isArray(data.posts) ? data.posts.slice() : [];
    posts.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const chat = el('div', { class: 'chat', tabindex: '0', 'aria-label': 'Bài đăng trong bảng' });
    if (!posts.length) {
      chat.append(el('p', { class: 'muted', text: 'Chưa có bài đăng.' }));
    } else {
      for (const p of posts) {
        const from = p.from || '—';
        const initial = String(from).trim().slice(0, 1).toUpperCase() || '?';
        const cls = 'chat-msg' + (from === 'boss' ? ' from-boss' : '');
        const meta = el('div', { class: 'msg-meta' }, [
          el('span', { class: 'msg-from', text: from }),
          el('span', { text: '#' + (p.seq != null ? p.seq : '?') }),
          el('span', { text: app.fmtDateTime(p.at) }),
        ]);
        if (Array.isArray(p.to) && p.to.length) {
          meta.append(el('span', { class: 'msg-to', text: '→ @' + p.to.join(', @') }));
        }
        chat.append(el('div', { class: cls }, [
          el('span', { class: 'msg-avatar', 'aria-hidden': 'true', text: initial }),
          el('div', { class: 'msg-body' }, [
            meta,
            el('p', { class: 'msg-text', text: p.text || '' }),
          ]),
        ]));
      }
    }
    chatWrap.append(chat);
    keepPostScroll('tab', id, chat);
  } else {
    chatWrap.append(el('div', { class: 'empty', text: 'Không có dữ liệu bảng.' }));
  }
  detail.append(chatWrap);
  inner.append(detail);
}

export function renderSwarmTab(app) {
  app.keepFocus(app.els.tabSwarm, () => renderSwarmTabNow(app));
}

function renderSwarmTabNow(app) {
  const host = app.els.tabSwarm;
  host.replaceChildren();
  const inner = el('div', { class: 'page-inner' });
  if (swarmTab.openId) renderBoardDetail(app, inner, swarmTab.openId);
  else renderBoardList(app, inner);
  host.append(inner);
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
    note.done ? buildBadge('Đã xong', 'badge-done') : buildBadge('Chưa xong'),
    el('span', { text: 'Sửa gần nhất: ' + app.fmtDateTime(note.last) }),
  ]));

  const openItems = (note.moons || []).filter((m) => !m.done);
  const allItems = note.moons || [];
  if (openItems.length) {
    card.append(buildChecklist(openItems, { onlyOpen: true }));
  } else if (allItems.length) {
    card.append(el('div', { class: 'card-desc', text: 'Không còn việc mở.' }));
  }
  if (openItems.length) {
    card.append(el('div', { class: 'card-desc', text: openItems.length + ' việc còn mở' }));
  }

  const busy = notesTab.busyId === note.id;
  const editBtn = el('button', {
    type: 'button', class: 'btn btn-small', text: 'Sửa', dataset: { noteId: String(note.id) },
    onclick: () => app.openNoteModal(note.id),
  });
  const doneBtn = el('button', {
    type: 'button', class: 'btn btn-small',
    text: note.done ? 'Bỏ đánh dấu xong' : 'Đánh dấu xong',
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
      app.toast(note.done ? 'Đã bỏ đánh dấu xong.' : 'Đã đánh dấu xong.', 'good');
    } else if (res && res.conflict) {
      notesTab.conflict = { id: String(note.id), current: res.current, pending };
    }
    renderNotesTab(app);
  });
  const destroyBtn = el('button', {
    type: 'button', class: 'btn btn-danger btn-small', text: 'Phá hủy', disabled: busy,
    onclick: () => { notesTab.confirmId = note.id; renderNotesTab(app); },
  });
  card.append(el('div', { class: 'note-actions' }, [editBtn, doneBtn, destroyBtn]));

  if (notesTab.conflict && String(notesTab.conflict.id) === String(note.id)) {
    const conflict = notesTab.conflict;
    card.append(buildConflictBox([
      {
        label: 'Tải bản mới',
        disabled: busy,
        onClick: () => {
          notesTab.conflict = null;
          renderNotesTab(app);
          app.refresh().then(() => renderNotesTab(app));
        },
      },
      {
        label: 'Vẫn lưu bản của tôi',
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
            app.toast(pending.done ? 'Đã đánh dấu xong.' : 'Đã bỏ đánh dấu xong.', 'good');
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
      type: 'button', class: 'btn btn-small', text: 'Hủy', disabled: busy,
      onclick: () => { notesTab.confirmId = null; renderNotesTab(app); },
    });
    const okBtn = el('button', {
      type: 'button', class: 'btn btn-danger-solid btn-small',
      text: busy ? 'Đang phá hủy…' : 'Phá hủy', disabled: busy,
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
      el('p', { text: 'Phá hủy ghi chú này? Log gốc không bị xóa. Bạn có thể khôi phục trong Thùng rác.' }),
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
    type: 'button', class: 'btn btn-primary', text: '+ Ghi chú',
    onclick: () => app.openNoteModal(null),
  });
  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: 'Ghi chú' }),
      el('p', { class: 'sub', text: 'Ý tưởng và việc cần làm. Mở Sửa để đổi nội dung, màu hoặc dự án.' }),
    ]),
    el('span', { class: 'spacer' }),
    addBtn,
  ]));

  const filters = [
    ['all', 'Tất cả'],
    ['open', 'Chưa xong'],
    ['done', 'Đã xong'],
  ];
  const seg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Lọc ghi chú' });
  for (const [value, label] of filters) {
    seg.append(el('button', {
      type: 'button', text: label,
      'aria-pressed': notesTab.filter === value ? 'true' : 'false',
      onclick: () => { notesTab.filter = value; notesTab.confirmId = null; renderNotesTab(app); },
    }));
  }
  inner.append(el('div', { class: 'filters' }, [seg]));

  if (app.state.loading.universe && !app.state.loaded.universe) {
    inner.append(el('div', { class: 'loading', text: 'Đang tải ghi chú…' }));
    host.append(inner);
    return;
  }
  if (app.state.errors.universe && !app.state.universe) {
    inner.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Không tải được ghi chú: ' + app.state.errors.universe }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Thử lại', onclick: () => app.refresh() }),
    ]));
    host.append(inner);
    return;
  }

  let notes = ((app.state.universe && app.state.universe.planets) || []).filter((p) => p.kind === 'note');
  if (notesTab.filter === 'open') notes = notes.filter((n) => !n.done);
  else if (notesTab.filter === 'done') notes = notes.filter((n) => n.done);

  if (!notes.length) {
    const msg = notesTab.filter === 'done'
      ? 'Chưa có ghi chú nào đã xong.'
      : notesTab.filter === 'open'
        ? 'Không còn ghi chú nào chưa xong.'
        : 'Chưa có ghi chú nào. Bấm + Ghi chú để thêm ý tưởng.';
    inner.append(el('div', { class: 'empty', text: msg }));
  } else {
    const grid = el('div', { class: 'card-grid' });
    for (const note of notes) grid.append(buildNoteCard(app, note));
    inner.append(grid);
  }
  host.append(inner);
}

// ---------------------------------------------------------------------------
// Trash tab
// ---------------------------------------------------------------------------
export function renderTrashTab(app) {
  app.keepFocus(app.els.tabTrash, () => renderTrashTabNow(app));
}

function renderTrashTabNow(app) {
  const host = app.els.tabTrash;
  host.replaceChildren();
  const inner = el('div', { class: 'page-inner' });
  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: 'Thùng rác' }),
      el('p', { class: 'sub', text: 'Hành tinh đã phá hủy. Log gốc không bị xóa, có thể khôi phục bất cứ lúc nào.' }),
    ]),
  ]));

  if (app.state.loading.trash && !app.state.loaded.trash) {
    inner.append(el('div', { class: 'loading', text: 'Đang tải thùng rác…' }));
    host.append(inner);
    return;
  }
  if (app.state.errors.trash && !app.state.trash) {
    inner.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Không tải được thùng rác: ' + app.state.errors.trash }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Thử lại', onclick: () => app.refresh() }),
    ]));
    host.append(inner);
    return;
  }
  if (app.state.errors.trash && app.state.trash) {
    inner.append(el('div', { class: 'error-box', text: 'Không làm mới được: ' + app.state.errors.trash }));
  }
  if (trashTab.error) {
    inner.append(el('div', { class: 'error-box', role: 'alert', text: trashTab.error }));
  }

  const items = (app.state.trash && app.state.trash.items) || [];
  if (!items.length) {
    inner.append(el('div', { class: 'empty', text: 'Thùng rác trống.' }));
    host.append(inner);
    return;
  }
  const list = el('div', { class: 'card-grid' });
  for (const item of items) {
    const busy = trashTab.busyId === item.id;
    const restoreBtn = el('button', {
      type: 'button', class: 'btn btn-small', text: busy ? 'Đang khôi phục…' : 'Khôi phục', disabled: busy,
    });
    restoreBtn.addEventListener('click', async () => {
      if (trashTab.busyId) return;
      trashTab.busyId = item.id;
      trashTab.error = null;
      renderTrashTab(app);
      const res = await app.restorePlanet(item.id);
      trashTab.busyId = null;
      if (res && !res.ok) trashTab.error = res.error || 'Không khôi phục được.';
      renderTrashTab(app);
    });
    list.append(el('div', { class: 'trash-item' }, [
      el('div', { class: 'card-title', text: item.title || item.id }),
      el('div', { class: 'card-meta' }, [
        buildBadge(KIND_LABEL[item.kind] || String(item.kind || 'Khác')),
        el('span', { text: 'Đã phá hủy: ' + app.fmtDateTime(item.destroyed_at) }),
      ]),
      el('div', { class: 'card-desc mono', text: item.id }),
      el('div', { class: 'note-actions' }, [restoreBtn]),
    ]));
  }
  inner.append(list);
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
  setPageInert(false);
  const opener = modal.opener && modal.opener.isConnected ? modal.opener
    : Array.from(document.querySelectorAll('#view-notes [data-note-id]')).find((b) => b.dataset.noteId === modal.openerNoteId);
  modal.opener = null;
  modal.openerNoteId = null;
  (opener && opener.offsetParent ? opener : app.els.addNoteBtn).focus({ preventScroll: true });
}

function setPageInert(on) {
  for (const node of document.querySelectorAll('.topbar, #main, .skip-link')) node.inert = on;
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
    app.toast('Không tìm thấy ghi chú này.', 'error');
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
  setPageInert(true);

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onclick: () => { requestCloseModal(app); },
  });
  const isEdit = modal.noteId != null;
  const heading = isEdit ? 'Sửa ghi chú' : 'Ghi chú mới';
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
        label: 'Tải bản mới',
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
        label: 'Vẫn lưu bản của tôi',
        primary: true,
        disabled: modal.busy,
        onClick: () => { if (modal.conflict) saveModal(app, modal.conflict.current.rev); },
      },
    ]));
  }

  const cancel = el('button', {
    type: 'button', class: 'btn', text: 'Hủy', disabled: modal.busy,
    onclick: () => requestCloseModal(app),
  });
  const save = el('button', {
    type: 'submit', form: formId, class: 'btn btn-primary',
    text: modal.busy ? 'Đang lưu…' : (isEdit ? 'Lưu' : 'Tạo ghi chú'),
    disabled: modal.busy || !!modal.conflict,
  });

  const dialog = el('div', {
    class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'modal-title',
  }, [
    el('div', { class: 'modal-head' }, [
      el('h2', { id: 'modal-title', text: heading }),
      el('button', {
        type: 'button', class: 'panel-close', 'aria-label': 'Đóng', text: '×',
        disabled: modal.busy,
        onclick: () => requestCloseModal(app),
      }),
    ]),
    body,
    el('div', { class: 'modal-actions' }, [cancel, save]),
  ]);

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
      app.toast('Đã tạo ghi chú.', 'good');
      if (created && app.state.tab === 'universe' && app.findPlanet(created.id)) {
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
      app.toast('Đã lưu ghi chú.', 'good');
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
  modal.error = (res && res.error) || 'Không lưu được ghi chú.';
  renderModal(app);
}
