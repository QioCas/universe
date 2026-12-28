// chat.js — chat view shared by swarm boards and session conversations, and the conversation window.
import { Marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.js';
import { drawMath, mathInMarkdown } from './math.js';
import { LOGOS } from './stats.js';

const GROUP_MS = 10 * 60 * 1000;
const LONG_TEXT = 1100;
const LONG_LINES = 16;
const AVATAR_COLORS = ['#7fb3ff', '#f0a07e', '#6fd3b5', '#e6c06a', '#d79bf0', '#f08fb0', '#9fd06f', '#8fc7dc'];

let suggestCount = 0; // for the ids of the command lists
const expanded = new Set(); // keys of long messages the reader has opened

const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

let el = null; // DOM helper, set from app

const withHtml = new Marked({ gfm: true, breaks: false }, mathInMarkdown);
// In chats <file> or List<String> is text, not markup.
const withoutHtml = new Marked({ gfm: true, breaks: false, tokenizer: { html() {}, tag() {} } }, mathInMarkdown);

export function renderMarkdown(text, allowHtml) {
  const wrap = document.createElement('div');
  wrap.className = 'md';
  const source = String(text == null ? '' : text);
  try {
    const raw = (allowHtml ? withHtml : withoutHtml).parse(source, { async: false });
    wrap.innerHTML = DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'script', 'button', 'select', 'textarea'],
      FORBID_ATTR: ['style', 'class', 'id', 'name'],
    });
    for (const a of wrap.querySelectorAll('a')) {
      a.setAttribute('rel', 'noopener noreferrer');
      a.setAttribute('target', '_blank');
    }
    for (const inp of wrap.querySelectorAll('input')) {
      inp.setAttribute('disabled', '');
      inp.setAttribute('tabindex', '-1');
    }
    drawMath(wrap);
  } catch (e) {
    wrap.textContent = source;
  }
  return wrap;
}

// tool: claude, agy, opencode or swarm
export function buildLogo(app, tool, size, alt = '') {
  return app.el('img', { src: './logos/' + (LOGOS[tool] || 'swarm') + '.svg', alt, width: size, height: size });
}

// The logo of the tool, or a letter when it is not known; index = place in the team, so that letters differ in colour.
export function buildAvatar(app, name, tool, index = 0) {
  if (tool) return app.el('span', { class: 'chat-avatar is-logo', 'aria-hidden': 'true' }, buildLogo(app, tool, 20));
  const node = app.el('span', { class: 'chat-avatar', 'aria-hidden': 'true', text: String(name).trim().slice(0, 1).toUpperCase() || '?' });
  node.style.setProperty('--who', AVATAR_COLORS[Math.max(0, index) % AVATAR_COLORS.length]);
  return node;
}

// Who writes on a swarm board: the boss is always Claude, and the board speaks for the swarm.
export function boardPerson(members, name) {
  const index = members.findIndex((m) => m.name === name);
  const tool = name === 'boss' ? 'claude' : name === 'board' ? 'swarm' : index < 0 ? null : members[index].tool;
  return { name, tool, color: index };
}

function toolsText(tools) {
  const names = Object.entries(tools).sort((a, b) => b[1] - a[1]);
  const total = names.reduce((n, [, c]) => n + c, 0);
  const list = names.slice(0, 4).map(([n, c]) => (c > 1 ? n + ' ×' + c : n)).join(', ');
  return 'Used tools ' + total + (total === 1 ? ' time: ' : ' times: ') + list + (names.length > 4 ? '…' : '');
}

function buildBubble(m) {
  const bubble = el('div', { class: 'chat-bubble' });
  const text = renderMarkdown(m.text);
  bubble.append(text);
  if (m.truncated) bubble.append(el('p', { class: 'chat-cut', text: 'This message is very long. Only its start is shown.' }));
  const isLong = m.text.length > LONG_TEXT || m.text.split('\n').length > LONG_LINES;
  if (isLong) {
    const more = el('button', { type: 'button', class: 'chat-more' });
    const paint = () => {
      const open = expanded.has(m.key);
      text.classList.toggle('is-clipped', !open);
      more.textContent = open ? 'Show less' : 'Show more';
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    more.addEventListener('click', () => {
      if (expanded.has(m.key)) expanded.delete(m.key); else expanded.add(m.key);
      paint();
    });
    paint();
    bubble.append(more);
  }
  return bubble;
}

function buildThinking(app, people) {
  const names = people.map((p) => p.name);
  const text = (names.length > 3 ? names.length + ' members' : names.join(', ')) + (names.length > 1 ? ' are' : ' is') + ' thinking';
  return el('div', { class: 'chat-row chat-thinking' }, [
    buildAvatar(app, people[0].name, people[0].tool, people[0].color),
    el('p', { class: 'chat-bubble' }, [text, el('span', { class: 'chat-dots', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i')])]),
  ]);
}

// messages: [{key, who, name, tool, color, mine, at, text, truncated, to: [name], tag, tools, status, failed, actions: [{label, run}]}]
// opts.thinking: [{name, tool, color}] of those at work, shown like someone who is typing
export function buildChat(app, messages, opts = {}) {
  el = app.el;
  const list = el('div', { class: 'chat', tabindex: '0', role: 'log', 'aria-label': opts.label || 'Messages' });
  let day = '';
  let prev = null;
  for (const m of messages) {
    const date = m.at ? new Date(m.at) : null;
    const valid = date && !Number.isNaN(date.getTime());
    if (valid && date.toDateString() !== day) {
      day = date.toDateString();
      list.append(el('div', { class: 'chat-day' }, el('span', { text: dayFmt.format(date) })));
      prev = null;
    }
    if (m.tools) {
      list.append(el('div', { class: 'chat-tools', text: toolsText(m.tools) }));
      continue;
    }
    const to = (m.to || []).join(', ');
    const grouped = prev && prev.who === m.who && prev.to === to && valid && prev.time && date - prev.time < GROUP_MS;
    const row = el('div', { class: 'chat-row' + (m.mine ? ' is-mine' : '') + (m.own ? ' is-own' : '') + (grouped ? ' is-grouped' : '') });
    if (!m.mine) row.append(grouped ? el('span', { class: 'chat-avatar is-blank' }) : buildAvatar(app, m.name, m.tool, m.color));
    const stack = el('div', { class: 'chat-stack' });
    if (!grouped) {
      const head = el('div', { class: 'chat-name' }, el('strong', { text: m.name }));
      if (to) head.append(el('span', { text: '→ ' + to }));
      stack.append(head);
    }
    stack.append(buildBubble(m));
    const foot = el('div', { class: 'chat-time' });
    const clock = valid ? timeFmt.format(date) : '';
    if (m.tag) foot.append(el('span', { class: 'chat-tag', text: m.tag }));
    if (valid) foot.append(el('time', { datetime: m.at, text: clock }));
    if (m.status) foot.append(el('span', { class: 'chat-status' + (m.failed ? ' is-failed' : ''), text: m.status }));
    for (const a of m.actions || []) foot.append(el('button', { type: 'button', class: 'chat-action', text: a.label, onclick: a.run }));
    stack.append(foot);
    // Messages sent together show their time once, under the last one.
    if (grouped && prev.clock === clock && !prev.tag && !prev.failed) prev.foot.remove();
    row.append(stack);
    list.append(row);
    prev = { who: m.who, to, time: valid ? date : null, clock, tag: m.tag, failed: m.failed, foot };
  }
  if (opts.thinking && opts.thinking.length) list.append(buildThinking(app, opts.thinking));
  return list;
}

// What the page knows about the last message of the user, like in a messenger.
function statusOf(live, to) {
  if (live.status === 'seen') return 'Seen';
  if (live.status === 'failed') return 'Not delivered';
  if (live.status !== 'delivered') return '';
  return live.seen_by.length && to.length > 1 ? 'Seen by ' + live.seen_by.join(', ') : 'Delivered';
}

export function swarmMessages(boardId, posts, members, live) {
  return posts.slice().sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0)).map((p) => {
    const from = p.from || '—';
    const to = Array.isArray(p.to) ? p.to : [];
    // The names and the [done] mark at the start are shown around the bubble instead.
    let text = String(p.text || '').trimStart();
    let done = false;
    for (;;) {
      const mark = /^(?:\[done\]|@([\w-]+))\s+/i.exec(text);
      if (!mark || (mark[1] && !to.includes(mark[1]))) break;
      if (!mark[1]) done = true;
      text = text.slice(mark[0].length);
    }
    return {
      ...boardPerson(members, from),
      key: boardId + '#' + p.seq, seq: p.seq, who: from, name: from === 'user' ? 'You' : from,
      mine: from === 'user', own: from === 'user', at: p.at,
      text, to, tag: done ? '✓ Done' : '',
      status: live && live.seq === p.seq ? statusOf(live, to) : '', failed: !!live && live.seq === p.seq && live.status === 'failed',
    };
  });
}

// The commands that fit what is typed after the /: first those whose name, or a part of it after a : or -, starts so.
function matchCommands(commands, typed) {
  const word = typed.toLowerCase();
  const rank = ({ name }) => {
    const at = name.toLowerCase().indexOf(word);
    if (at <= 0) return at < 0 ? 3 : 0;
    return name.toLowerCase().split(/[:-]/).some((part) => part.startsWith(word)) ? 1 : 2;
  };
  return commands.map((command) => [rank(command), command]).filter(([r]) => r < 3).sort((a, b) => a[0] - b[0]).map(([, command]) => command);
}

// The list above the writing box while its text is a / and the start of a command.
function suggestCommands(app, form, box, getCommands) {
  const list = app.el('div', { class: 'suggest', id: 'suggest-' + (++suggestCount), role: 'listbox', 'aria-label': 'Commands', hidden: true });
  form.append(list);
  box.setAttribute('aria-autocomplete', 'list');
  box.setAttribute('aria-controls', list.id);
  let commands = null; // or the promise of them
  let found = [];
  let at = 0;
  const typed = () => { const m = /^\/(\S*)$/.exec(box.value); return m && m[1]; };
  const close = () => { list.hidden = true; box.removeAttribute('aria-activedescendant'); };
  const mark = (next) => {
    at = next;
    [...list.children].forEach((node, i) => node.setAttribute('aria-selected', String(i === at)));
    box.setAttribute('aria-activedescendant', list.children[at].id);
  };
  const take = (command) => {
    box.value = '/' + command.name + ' ';
    box.dispatchEvent(new Event('input'));
    box.focus();
  };
  async function update() {
    if (typed() === null) { close(); return; }
    if (!commands) commands = getCommands();
    let all;
    try { all = await commands; } catch (e) { commands = null; return; } // without the list a command can still be typed
    if (typed() === null) return;
    found = matchCommands(all, typed());
    list.replaceChildren(...found.map((command, i) => app.el('div', {
      class: 'suggest-item', id: list.id + '-' + i, role: 'option', title: command.about,
      onclick: () => take(command), onpointermove: () => { if (at !== i) mark(i); },
    }, [
      app.el('span', { class: 'suggest-name' }, ['/' + command.name, command.hint ? app.el('span', { class: 'muted', text: ' ' + command.hint }) : null]),
      app.el('span', { class: 'suggest-about', text: command.about }),
    ])));
    if (!found.length) { close(); return; }
    list.hidden = false;
    list.scrollTop = 0;
    mark(0);
  }
  list.addEventListener('pointerdown', (ev) => ev.preventDefault()); // the box keeps the focus
  box.addEventListener('blur', close);
  box.addEventListener('focus', update);
  // True when the key was for the list.
  function onKey(ev) {
    if (list.hidden || ev.isComposing || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return false;
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (step) {
      mark((at + step + found.length) % found.length);
      list.children[at].scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Escape') close();
    else if (ev.key === 'Enter' || ev.key === 'Tab') {
      // A command typed in full is sent, unless it still needs something after it.
      if (ev.key === 'Enter' && found[at].name === typed() && !found[at].hint.startsWith('<')) { close(); return false; }
      take(found[at]);
    } else return false;
    ev.preventDefault();
    ev.stopPropagation(); // Escape would also close the panel
    return true;
  }
  return { update, onKey };
}

// The writing box under a chat. It keeps what is written in draft.text, which outlives the box.
// opts: {placeholder, send(text), lead: node before the box, blocked: () => true when nothing can be sent,
// commands: async () => [{name, hint, about}] to suggest after a /}
export function buildComposer(app, draft, opts) {
  el = app.el;
  const box = el('textarea', { rows: '1', 'aria-label': 'Message', placeholder: opts.placeholder, maxlength: '7900' });
  const send = el('button', { type: 'submit', class: 'btn btn-primary', text: 'Send' });
  const form = el('form', { class: 'composer' }, [opts.lead, box, send]);
  const suggest = opts.commands && suggestCommands(app, form, box, opts.commands);
  const paint = () => {
    send.disabled = !draft.text.trim() || !!(opts.blocked && opts.blocked());
    box.style.height = 'auto';
    box.style.height = Math.min(160, box.scrollHeight + 2) + 'px';
  };
  box.value = draft.text;
  box.addEventListener('input', () => { draft.text = box.value; paint(); if (suggest) suggest.update(); });
  form.addEventListener('change', paint);
  // Enter sends and Shift+Enter starts a new line, but not while an input method is composing a word.
  box.addEventListener('keydown', (ev) => {
    if (suggest && suggest.onKey(ev)) return;
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (send.disabled) return;
    const text = draft.text.trim();
    draft.text = box.value = '';
    paint();
    if (suggest) suggest.update();
    box.focus();
    opts.send(text);
  });
  queueMicrotask(paint);
  return form;
}

// ---------------------------------------------------------------------------
// The open conversation of one session
// ---------------------------------------------------------------------------
// state: "working", "waiting", "idle", "closed" or null; changed: tells one version of the log from the next
// top, follow: where the reader is; follow = at the end, so new messages scroll into view
const NOTHING = {
  id: null, planet: null, body: null, messages: [], start: 0, total: 0, changed: null, state: null,
  loading: false, polling: false, error: null, top: 0, follow: true,
};
const win = { ...NOTHING, token: 0 };
const drafts = new Map(); // session id -> { text }
const outbox = new Map(); // session id -> { items: [{ text, at, after, sent, error }], running } of messages not in the log yet

export function closeConversation() { Object.assign(win, NOTHING, { token: win.token + 1 }); }

// Returns the messages and the writing box.
export function openConversation(app, planet) {
  el = app.el;
  closeConversation();
  const { id } = planet;
  if (!drafts.has(id)) drafts.set(id, { text: '' });
  Object.assign(win, { id, planet, body: el('div', { class: 'convo-body' }) });
  load(app, null).then(() => { if (win.id === id) updateConversation(app, 0); });
  return [win.body, buildComposer(app, drafts.get(id), {
    placeholder: 'Write to ' + app.toolName(planet.tool) + '…',
    blocked: () => win.id === id && win.changed === null, // the log tells old messages from this one, so it comes first
    send: (text) => sendMessage(app, id, { text }),
    commands: () => app.getCommands(id),
  })];
}

// A hidden page forgets where it was scrolled to.
export function placeConversation() {
  const chat = win.body && win.body.querySelector('.chat');
  if (chat) chat.scrollTop = win.follow ? chat.scrollHeight : win.top;
}

// The newest messages (before = null), or the page of older ones before an index.
async function load(app, before) {
  const { token } = win;
  win.loading = true;
  win.error = null;
  if (before != null || !win.messages.length) paint(app);
  let data = null;
  let error = null;
  try { data = await app.getConversation(win.id, before); } catch (e) { error = e.message || 'Could not read the conversation.'; }
  if (token !== win.token) return;
  win.loading = false;
  win.error = error;
  if (data && before != null) {
    win.messages = data.messages.concat(win.messages);
    win.start = data.start;
  } else if (data) {
    // Keep the older messages that are already on the screen, if the new ones follow them.
    const kept = data.start >= win.start && data.start <= win.start + win.messages.length ? win.messages.slice(0, data.start - win.start) : [];
    win.messages = kept.concat(data.messages);
    win.start = data.start - kept.length;
    win.total = data.total;
    const first = win.changed === null;
    win.changed = data.changed;
    if (first && win.body.nextElementSibling) win.body.nextElementSibling.dispatchEvent(new Event('change')); // the writing box may send now
  }
  paint(app, before != null);
}

// Called every 2 seconds. Looks at a session at work each time, at a quiet one every 6 seconds.
export async function updateConversation(app, tick) {
  if (win.id === null || win.loading || win.polling || !win.body.getClientRects().length) return; // only on the screen
  if (win.state !== 'working' && !waitingItems(win.id).length && tick % 3) return;
  const picked = window.getSelection();
  if (!picked.isCollapsed && win.body.contains(picked.anchorNode)) return; // someone is copying text
  const { token } = win;
  win.polling = true;
  let live = null;
  try { live = await app.getSessionState(win.id); } catch (e) { /* the next one may work */ }
  if (token !== win.token) return;
  win.polling = false;
  if (!live) return;
  const moved = live.state !== win.state;
  win.state = live.state;
  if ((live.changed !== win.changed || win.error) && !win.loading) await load(app, null);
  else if (moved) paint(app);
}

function waitingItems(id) { return (outbox.get(id) || { items: [] }).items.filter((i) => !i.error); }

// Show the message at once, then send one after the other so that they keep their order.
async function sendMessage(app, id, item) {
  if (!outbox.has(id)) outbox.set(id, { items: [], running: false });
  const box = outbox.get(id);
  Object.assign(item, { at: new Date().toISOString(), after: win.total, started: false, sent: false, read: false, error: null });
  box.items = [...box.items.filter((i) => i !== item), item];
  win.follow = true;
  paint(app);
  if (box.running) return;
  box.running = true;
  for (let next; (next = box.items.find((i) => !i.sent && !i.error));) {
    next.started = true;
    if (win.id === id && win.changed !== null) next.after = win.total;
    next.error = await app.postToSession(id, next.text);
    next.sent = !next.error;
    if (win.id === id) paint(app);
  }
  box.running = false;
}

const bare = (text) => text.replace(/\s+/g, '');

// Messages from this page that are in the log by now were read: marks the last one, returns the others.
function unreadItems(messages) {
  const box = outbox.get(win.id);
  if (!box) return [];
  let from = 0;
  for (const item of box.items.slice()) {
    if (item.error || !item.started) { item.read = false; continue; }
    const at = messages.findIndex((m, i) => i >= from && m.mine && win.start + i >= item.after && bare(m.text) === bare(item.text));
    if (at < 0) continue;
    from = at + 1;
    if (messages.slice(from).some((m) => m.mine)) box.items = box.items.filter((i) => i !== item);
    else messages[at].status = 'Seen';
    item.read = true;
  }
  return box.items.filter((i) => !i.read);
}

function paint(app, older = false) {
  const { body, planet } = win;
  const tool = app.toolName(planet.tool);
  const messages = win.messages.map((m, i) => ({
    key: planet.id + '@' + (win.start + i), who: m.role, name: m.role === 'user' ? 'You' : tool, tool: planet.tool,
    mine: m.role === 'user', at: m.at, text: m.text || '', truncated: m.truncated, tools: m.tools,
  }));
  for (const item of unreadItems(messages)) {
    messages.push({
      key: planet.id + '@' + item.at, who: 'user', name: 'You', mine: true, at: item.at, text: item.text, failed: !!item.error,
      status: item.error ? 'Not sent: ' + item.error : item.sent ? 'Delivered' : 'Sending…',
      actions: item.error ? [
        { label: 'Try again', run: () => sendMessage(app, planet.id, item) },
        { label: 'Remove', run: () => { const box = outbox.get(planet.id); box.items = box.items.filter((i) => i !== item); paint(app); } },
      ] : [],
    });
  }

  const nodes = [];
  if (win.error) {
    nodes.push(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: win.error }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Try again', onclick: () => load(app, null) }),
    ]));
  }
  if (win.loading && !messages.length) nodes.push(el('div', { class: 'loading', text: 'Reading the conversation…' }));
  else if (!messages.length && !win.error) nodes.push(el('div', { class: 'empty', text: 'No messages yet.' }));
  if (messages.length) {
    const chat = buildChat(app, messages, { label: 'Conversation', thinking: win.state === 'working' ? [{ name: tool, tool: planet.tool }] : [] });
    if (win.start > 0) {
      chat.prepend(el('div', { class: 'chat-older' }, el('button', {
        type: 'button', class: 'btn btn-small', disabled: win.loading,
        text: win.loading ? 'Reading…' : 'Show older messages (' + app.fmtShort(win.start) + ')',
        onclick: () => load(app, win.start),
      })));
    }
    nodes.push(chat);
  }
  if (win.state === 'waiting') {
    nodes.push(el('div', { class: 'convo-note' }, [
      el('span', { text: tool + ' is asking you something. Answer it in Orca.' }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Reveal in Orca', onclick: () => app.openInOrca(planet) }),
    ]));
  }

  // Newest message first in view; a reader further up stays where they are, also when older messages come in above.
  const old = body.querySelector('.chat');
  const below = old ? old.scrollHeight - old.scrollTop : 0;
  app.keepFocus(body, () => body.replaceChildren(...nodes));
  const chat = body.querySelector('.chat');
  if (!chat) return;
  if (older) Object.assign(win, { top: chat.scrollHeight - below, follow: false });
  placeConversation();
  chat.addEventListener('scroll', () => {
    if (!chat.isConnected || !chat.clientHeight || win.body !== body) return;
    win.top = chat.scrollTop;
    win.follow = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 60;
  });
}
