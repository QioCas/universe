// stats.js — statistics tab: a year of days like GitHub's contribution graph, and the share of the weekly limit used.
const TOOLS = [['claude', 'Claude'], ['agy', 'Antigravity'], ['opencode', 'opencode']];
export const LOGOS = { claude: 'claude', agy: 'antigravity', opencode: 'opencode' };
const WEEKS = 53;
const WEEKDAYS = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];
let selectedDay = null;
let scrolledToToday = false;

const longDay = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortMonth = new Intl.DateTimeFormat('en-GB', { month: 'short' });
const resetTime = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// Dates are plain local days (YYYY-MM-DD); noon keeps date arithmetic clear of clock changes.
function toDate(day) { return new Date(day + 'T12:00:00'); }
function toDay(date) {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}
function shift(day, n) { const d = toDate(day); d.setDate(d.getDate() + n); return toDay(d); }
function dayTitle(day) { return longDay.format(toDate(day)); }
function allTokens(t) { return Object.values(t.tokens).reduce((a, b) => a + b, 0); }

// Four steps at the quartiles of the days with use, as GitHub does.
function makeLevel(values) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  const cut = [0.25, 0.5, 0.75].map((q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return (v) => (v > 0 ? 1 + cut.filter((c) => v >= c).length : 0);
}

function usedText(app, entry) {
  return TOOLS.filter(([id]) => entry.tools[id]).map(([id, label]) => {
    const t = entry.tools[id];
    return label + ' ' + (t.used == null ? app.fmtShort(allTokens(t)) + ' tokens' : app.fmtPercent(t.used));
  }).join(' · ');
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------
function buildCalendar(app, stats, byDay, rerender) {
  const el = app.el;
  const today = stats.today;
  const mondayOffset = (toDate(today).getDay() + 6) % 7;
  const firstDay = shift(today, -mondayOffset - 7 * (WEEKS - 1));
  const shown = stats.days.filter((d) => d.date >= firstDay);
  const level = makeLevel(shown.map((d) => d.units));

  const grid = el('div', { class: 'cal-grid', role: 'group', 'aria-label': 'AI use per day over one year. Use the arrow keys to change day.' });
  const months = el('div', { class: 'cal-months', 'aria-hidden': 'true' });
  let lastMonth = -1;
  const cells = [];
  for (let week = 0; week < WEEKS; week++) {
    const month = toDate(shift(firstDay, week * 7)).getMonth();
    const isNew = month !== lastMonth && week < WEEKS - 1;
    months.append(el('span', { text: isNew && week > 0 ? shortMonth.format(toDate(shift(firstDay, week * 7))) : '' }));
    if (isNew) lastMonth = month;
    for (let row = 0; row < 7; row++) {
      const day = shift(firstDay, week * 7 + row);
      if (day > today) break;
      const entry = byDay.get(day);
      const text = entry ? usedText(app, entry) : 'no use';
      const cell = el('button', {
        type: 'button', class: 'cal-cell', dataset: { level: String(level(entry ? entry.units : 0)), day },
        'aria-label': dayTitle(day) + ': ' + text, 'aria-pressed': selectedDay === day ? 'true' : 'false',
        tabindex: (selectedDay || today) === day ? '0' : '-1',
      });
      cells.push(cell);
      grid.append(cell);
    }
  }

  const tip = el('div', { class: 'cal-tip', 'aria-hidden': 'true', hidden: true });
  const showTip = (cell) => {
    const entry = byDay.get(cell.dataset.day);
    tip.replaceChildren(el('strong', { text: dayTitle(cell.dataset.day) }), el('span', { text: entry ? usedText(app, entry) : 'No use' }));
    tip.hidden = false;
    const c = cell.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, c.left + c.width / 2 - tip.offsetWidth / 2)) + 'px';
    tip.style.top = (c.top - tip.offsetHeight - 8) + 'px';
  };
  const cellOf = (ev) => ev.target.closest('.cal-cell');
  grid.addEventListener('mouseover', (ev) => { const c = cellOf(ev); if (c) showTip(c); });
  grid.addEventListener('mouseleave', () => { tip.hidden = true; });
  grid.addEventListener('focusin', (ev) => { const c = cellOf(ev); if (c && c.matches(':focus-visible')) showTip(c); });
  grid.addEventListener('focusout', () => { tip.hidden = true; });
  grid.addEventListener('click', (ev) => {
    const c = cellOf(ev);
    if (!c) return;
    selectedDay = selectedDay === c.dataset.day ? null : c.dataset.day;
    rerender();
  });
  grid.addEventListener('keydown', (ev) => {
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[ev.key];
    const next = step && cells[cells.indexOf(cellOf(ev)) + step];
    if (!step) return;
    ev.preventDefault();
    if (next) { cellOf(ev).tabIndex = -1; next.tabIndex = 0; next.focus(); }
  });

  const scroller = el('div', { class: 'cal-scroll' }, [
    months,
    el('div', { class: 'cal-main' }, [
      el('div', { class: 'cal-weekdays', 'aria-hidden': 'true' }, WEEKDAYS.map((d) => el('span', { text: d }))),
      grid,
    ]),
  ]);
  scroller.addEventListener('scroll', () => { tip.hidden = true; });
  const legend = el('div', { class: 'cal-legend', 'aria-hidden': 'true' }, [
    'Less', ...[0, 1, 2, 3, 4].map((n) => el('span', { class: 'cal-cell', dataset: { level: String(n) } })), 'More',
  ]);
  const card = el('section', { class: 'stat-card', 'aria-labelledby': 'cal-title' }, [
    el('div', { class: 'stat-card-head' }, [
      el('h2', { id: 'cal-title', text: 'Used AI on ' + shown.length + ' days in the last year' }),
      legend,
    ]),
    scroller, tip,
  ]);
  return { card, scroller };
}

// ---------------------------------------------------------------------------
// Tokens used of a full week: this week, or one day of it
// ---------------------------------------------------------------------------
// "223M / 698M (32%)"; the limit and the percentage are left out where they are not known.
function amount(app, tokens, limit, share) {
  return app.fmtShort(tokens)
    + (limit ? ' / ' + (limit === Infinity ? '∞' : app.fmtShort(limit)) : '')
    + (share == null ? '' : ' (' + app.fmtPercent(share) + ')');
}

// Colour of the bar: the closer to the limit, the redder.
const ALARMS = [[0.9, 'is-red'], [0.75, 'is-orange'], [0.5, 'is-yellow'], [0, 'is-green']];
function alarm(share) {
  return share === Infinity ? 'is-endless' : ALARMS.find(([from]) => share >= from)[1];
}

function buildTool(app, [id, label], big, sub, share) {
  const el = app.el;
  const box = el('div', { class: 'split-tool' + (big === null ? ' is-unused' : '') }, [
    el('h3', null, [el('img', { class: 'tool-logo', src: './logos/' + LOGOS[id] + '.svg', alt: '', width: '20', height: '20' }), label]),
    el('p', { class: 'split-amount', text: big === null ? '—' : big }),
    sub ? el('p', { class: 'split-sub', text: sub }) : null,
  ]);
  if (share != null) {
    box.append(el('div', { class: 'meter', 'aria-hidden': 'true' }, el('span', {
      class: alarm(share), style: 'width:' + Math.min(100, share * 100) + '%',
    })));
  }
  return box;
}

function buildCard(app, title, boxes) {
  const el = app.el;
  return el('section', { class: 'stat-card', 'aria-labelledby': 'split-title', 'aria-live': 'polite' }, [
    el('div', { class: 'stat-card-head' }, el('h2', { id: 'split-title', text: title })),
    el('div', { class: 'split-columns' }, boxes),
  ]);
}

function buildWeek(app, stats) {
  const el = app.el;
  const boxes = TOOLS.map((tool) => {
    const week = stats.week[tool[0]];
    if (tool[0] === 'opencode') {
      const from = shift(stats.today, -6);
      const tokens = stats.days.filter((d) => d.date >= from && d.tools.opencode).reduce((n, d) => n + allTokens(d.tools.opencode), 0);
      const box = buildTool(app, tool, amount(app, tokens, Infinity), null, Infinity);
      box.append(el('dl', { class: 'split-list' }, [el('dt', { text: 'Last 7 days' }), el('dd', { text: 'No weekly limit' })]));
      return box;
    }
    if (!week || week.percent == null) {
      return buildTool(app, tool, null, week ? 'No reading for this week yet. Open Orca to get one.' : 'Open Orca to read the weekly limit.', null);
    }
    const share = week.percent / 100, limit = week.week_tokens;
    const box = limit
      ? buildTool(app, tool, amount(app, limit * share, limit, share), null, share)
      : buildTool(app, tool, app.fmtPercent(share), 'of the weekly limit used', share);
    box.append(el('dl', { class: 'split-list' }, [
      el('dt', { text: 'Resets' }), el('dd', { text: resetTime.format(new Date(week.resets)) }),
    ]));
    return box;
  });
  return buildCard(app, 'This week', boxes);
}

function buildDay(app, stats, entry) {
  const el = app.el;
  const boxes = TOOLS.map((tool) => {
    const t = entry && entry.tools[tool[0]];
    if (!t) return buildTool(app, tool, null, 'Not used', null);
    const total = allTokens(t);
    const free = tool[0] === 'opencode'; // its free models have no weekly limit
    const limit = free ? Infinity : t.used == null ? null : stats.week[tool[0]].week_tokens;
    const box = buildTool(app, tool, amount(app, total, limit, t.used), null, free ? Infinity : t.used);
    box.append(el('dl', { class: 'split-list' }, [...app.tokenRows(t.tokens), ['Total tokens', total]].flatMap(([name, n]) => [
      el('dt', { text: name }), el('dd', { text: app.fmtShort(n), title: app.fmtNumber(n) }),
    ])));
    box.append(el('details', { class: 'split-more' }, [
      el('summary', { text: 'Show models' }),
      el('dl', { class: 'split-list' }, t.models.filter((m) => m.tokens).sort((a, b) => b.units - a.units).flatMap((m) => [
        el('dt', { text: m.model }),
        el('dd', { text: (m.used == null ? '' : app.fmtPercent(m.used) + ' · ') + app.fmtShort(m.tokens) }),
      ])),
    ]));
    return box;
  });
  return buildCard(app, dayTitle(selectedDay), boxes);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
// From a day back to this week; false when no day is chosen.
export function closeDay(app, host) {
  if (!selectedDay) return false;
  selectedDay = null;
  renderStats(host, app);
  return true;
}

export function renderStats(host, app) {
  const open = new Set(Array.from(host.querySelectorAll('.split-more')).map((d, i) => (d.open ? i : -1)));
  app.keepFocus(host, () => renderStatsNow(host, app));
  host.querySelectorAll('.split-more').forEach((d, i) => { d.open = open.has(i); });
}

function renderStatsNow(host, app) {
  const el = app.el;
  const oldScroller = host.querySelector('.cal-scroll');
  const left = oldScroller ? oldScroller.scrollLeft : 0;
  const st = app.state;
  const stats = st.stats;
  const inner = el('div', { class: 'page-inner' }, el('div', { class: 'page-head' }, el('h1', { text: 'Statistics' })));
  host.replaceChildren(inner);

  if (!stats) {
    if (st.errors.stats) {
      inner.append(el('div', { class: 'error-box', role: 'alert' }, [
        el('div', { text: 'Could not load the statistics: ' + st.errors.stats }),
        el('button', { type: 'button', class: 'btn btn-small', text: 'Try again', onclick: () => app.refresh() }),
      ]));
    } else inner.append(el('div', { class: 'loading', text: 'Loading statistics…' }));
    return;
  }
  if (st.errors.stats) inner.append(el('div', { class: 'error-box', text: 'Could not refresh the statistics: ' + st.errors.stats }));

  const byDay = new Map(stats.days.map((d) => [d.date, d]));
  const rerender = () => renderStats(host, app);
  const calendar = buildCalendar(app, stats, byDay, rerender);
  inner.append(calendar.card);
  // Start at today on narrow windows, then keep the reader's place.
  calendar.scroller.scrollLeft = scrolledToToday ? left : calendar.scroller.scrollWidth;
  if (calendar.scroller.clientWidth) scrolledToToday = true;

  if (selectedDay) inner.append(buildDay(app, stats, byDay.get(selectedDay)));
  else inner.append(buildWeek(app, stats));

  const seen = Object.values(stats.week).map((w) => w.seen).sort().pop();
  if (seen) {
    inner.append(el('p', {
      class: 'stats-footnote',
      text: 'The weekly percentages come from Orca, last read ' + app.fmtDateTime(seen) + '. The tokens of a full week are an estimate: '
        + 'the tokens found on this computer divided by that percentage, so use elsewhere (claude.ai, other computers) makes it look smaller. Tokens include cached input.',
    }));
  }
}
