// menu.js — the context menu and the small question dialog.
let closeMenu = null;

// The page rebuilds its lists on every refresh, so the button that was used may be a new one by now.
function focusAgain(opener, id) {
  const view = document.querySelector('.view:not([hidden])');
  const again = opener.isConnected ? opener
    : view.querySelector('[data-chat="' + CSS.escape(id) + '"]') || view.querySelector('.room-pick[aria-current]');
  if (again) again.focus({ preventScroll: true });
}

// Opens at a button of a list, or on a planet: then the canvas is the opener, and it takes no focus.
// items: [{label, danger, run}]. id: what the menu is about, as in data-chat of its button.
export function openMenu(app, ev, id, label, items) {
  ev.preventDefault();
  if (closeMenu) closeMenu();
  const opener = ev.currentTarget;
  const scroller = opener.closest('.room-list, .panel-inner');
  const scrolled = scroller ? scroller.scrollTop : 0;
  const buttons = items.map((item) => app.el('button', {
    type: 'button', role: 'menuitem', tabindex: '-1', class: item.danger ? 'is-danger' : null, text: item.label,
    onclick: () => { close(); focusAgain(opener, id); item.run(); },
  }));
  const menu = app.el('div', { class: 'menu', role: 'menu', tabindex: '-1', 'aria-label': label }, buttons);

  const away = (e) => { if (!menu.contains(e.target)) close(); };
  // A refresh puts the list back where it was; only a real scroll moves it.
  const onScroll = (e) => {
    if (e.target.matches && e.target.matches('.room-list, .panel-inner') && Math.abs(e.target.scrollTop - scrolled) > 2) close();
  };
  const onBlur = (e) => { if (e.target === window) close(); }; // not when the focus moves within the page
  const still = (e) => { if (!menu.contains(e.target)) e.stopPropagation(); }; // else the scene shows the title of a planet again
  const listeners = [['pointerdown', away], ['pointermove', still], ['wheel', away], ['scroll', onScroll], ['resize', close], ['blur', onBlur], ['hashchange', close]];
  function close() {
    for (const [type, run] of listeners) window.removeEventListener(type, run, true);
    menu.remove();
    closeMenu = null;
  }

  menu.addEventListener('contextmenu', (e) => e.preventDefault());
  menu.addEventListener('keydown', (e) => {
    const at = buttons.indexOf(document.activeElement);
    const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
    if (next === undefined && e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
    if (next === undefined) { close(); focusAgain(opener, id); } else buttons.at(next % buttons.length).focus();
  });

  document.body.append(menu);
  // The menu key has no place of its own: open at the button.
  const rect = opener.getBoundingClientRect();
  const [x, y] = ev.button === 2 ? [ev.clientX, ev.clientY] : [rect.left + 20, rect.bottom - 6];
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px';
  for (const [type, run] of listeners) window.addEventListener(type, run, true);
  closeMenu = close;
  // With the mouse nothing is marked until the pointer or an arrow key gets there.
  (ev.button === 2 ? menu : buttons[0]).focus({ preventScroll: true });
}

// A question with Cancel and one action. With value it asks for a text, which run gets.
export function askDialog(app, { id, title, text, value, action, run }) {
  const { el } = app;
  const opener = document.activeElement;
  const input = value == null ? null : el('input', { type: 'text', value, maxlength: '200', required: true, autocomplete: 'off', 'aria-labelledby': 'ask-title' });
  const form = el('form', { method: 'dialog' }, [
    el('h2', { id: 'ask-title', text: title }),
    text ? el('p', { text }) : null,
    input,
    el('div', { class: 'modal-actions' }, [
      el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => dialog.close() }),
      el('button', { type: 'submit', class: 'btn btn-primary', text: action }),
    ]),
  ]);
  const dialog = el('dialog', { class: 'modal ask-dialog', 'aria-labelledby': 'ask-title' }, form);
  form.addEventListener('submit', (ev) => {
    const answer = input && input.value.replace(/\p{Cc}/gu, ' ').trim().slice(0, 200);
    if (input && !answer) { ev.preventDefault(); input.value = ''; input.reportValidity(); return; }
    run(answer);
  });
  dialog.addEventListener('close', () => { dialog.remove(); focusAgain(opener, id); });
  document.body.append(dialog);
  dialog.showModal();
  if (input) input.select();
}
