// stats.js — statistics tab. Claude and opencode are always shown separately.
const TOOLS = [
  { id: 'claude', label: 'Claude' },
  { id: 'opencode', label: 'opencode' },
];

const RANK_PREVIEW = 8;
const expanded = { claude: false, opencode: false };
let openDetailId = null;
let tooltipEl = null;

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

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------
function ensureTooltip() {
  if (!tooltipEl) {
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'chart-tooltip';
    tooltipEl.hidden = true;
    tooltipEl.setAttribute('role', 'tooltip');
    document.body.append(tooltipEl);
  }
  return tooltipEl;
}

function showTooltip(anchor, nodes) {
  const tt = ensureTooltip();
  tt.replaceChildren(...nodes);
  tt.hidden = false;
  const r = anchor.getBoundingClientRect();
  const tw = tt.offsetWidth;
  const th = tt.offsetHeight;
  let left = r.right + 10;
  if (left + tw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - tw - 8);
  let top = r.top + (r.height - th) / 2;
  top = Math.max(8, Math.min(window.innerHeight - th - 8, top));
  tt.style.left = left + 'px';
  tt.style.top = top + 'px';
}

function hideTooltip() {
  if (tooltipEl) tooltipEl.hidden = true;
}

if (typeof window !== 'undefined') {
  window.addEventListener('scroll', hideTooltip, true);
  window.addEventListener('resize', hideTooltip);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') hideTooltip();
  });
}

function tokenText(tokens) {
  if (!tokens) return 'Không có dữ liệu token.';
  const parts = [
    'vào ' + fmtNumber(tokens.input),
    'ra ' + fmtNumber(tokens.output),
  ];
  if (tokens.reasoning) parts.push('suy luận ' + fmtNumber(tokens.reasoning));
  parts.push('đọc cache ' + fmtNumber(tokens.cache_read));
  parts.push('ghi cache ' + fmtNumber(tokens.cache_write));
  return 'Token: ' + parts.join(' · ');
}

// Local formatting helpers mirror app.js; app is passed into renderStats.
let numberFmt = null;
function fmtNumber(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  if (!numberFmt) numberFmt = new Intl.NumberFormat('vi-VN');
  return numberFmt.format(Number(n));
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(d);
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
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: digits }).format(p) + '%';
}

// The folder id `lab` is shown as `Lab` (see CONTRACT.md, Projects).
function systemName(id) {
  if (!id) return 'Khác';
  return id === 'lab' ? 'Lab' : id;
}

function widthPercent(value, max) {
  if (!(value > 0) || !(max > 0)) return '0%';
  return Math.max(1.5, Math.min(100, (value / max) * 100)).toFixed(2) + '%';
}

// ---------------------------------------------------------------------------
// Daily share chart
// ---------------------------------------------------------------------------
function buildDailyChart(app, toolId, days) {
  const wrap = el('div', { class: 'chart-scroll' });
  const chart = el('div', { class: 'bar-chart', role: 'list', 'aria-label': 'Mức dùng theo ngày của ' + toolId });

  if (!days.length) {
    wrap.append(el('p', { class: 'muted', text: 'Chưa có dữ liệu ngày.' }));
    return wrap;
  }

  let maxShare = 0;
  for (const d of days) {
    const s = d && d[toolId] && Number(d[toolId].share) || 0;
    if (s > maxShare) maxShare = s;
  }

  for (const d of days) {
    const info = (d && d[toolId]) || {};
    const share = Number(info.share) || 0;
    const messages = Number(info.messages) || 0;
    const tokens = info.tokens || null;
    const dateText = fmtDate(d && d.date);
    const shareText = app.fmtPercent(share);

    const aria = 'Ngày ' + dateText + ': ' + shareText + ' mức dùng, ' + fmtNumber(messages) + ' tin nhắn. ' + tokenText(tokens);
    const row = el('div', {
      class: 'bar-row', tabindex: '0', role: 'listitem', 'aria-label': aria,
    });
    const label = el('span', { class: 'bar-label', text: dateText });
    const track = el('div', { class: 'bar-track', 'aria-hidden': 'true' });
    const fill = el('div', {
      class: 'bar-fill ' + toolId + (share <= 0 ? ' zero' : ''),
      style: 'width:' + widthPercent(share, maxShare),
    });
    track.append(fill);
    const value = el('span', { class: 'bar-value' + (share <= 0 ? ' muted' : ''), text: shareText });
    row.append(label, track, value);

    const show = () => {
      const nodes = [
        el('strong', { text: 'Ngày ' + dateText + ' · ' + shareText }),
        el('div', { class: 'tt-sub', text: 'Tin nhắn: ' + fmtNumber(messages) }),
        el('div', { class: 'tt-sub', text: tokenText(tokens) }),
      ];
      showTooltip(row, nodes);
    };
    row.addEventListener('mouseenter', show);
    row.addEventListener('focus', show);
    row.addEventListener('mouseleave', hideTooltip);
    row.addEventListener('blur', hideTooltip);
    chart.append(row);
  }
  wrap.append(chart);
  return wrap;
}

// ---------------------------------------------------------------------------
// Share list (projects, models)
// ---------------------------------------------------------------------------
function buildShareList(rows, toolId, emptyText) {
  if (!rows.length) {
    return el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: emptyText });
  }
  let max = 0;
  for (const r of rows) if (r.share > max) max = r.share;
  const list = el('div', { class: 'share-list' });
  for (const r of rows) {
    const pct = fmtPercent(r.share);
    const head = el('div', { class: 'share-head' }, [
      el('span', { class: 'share-name', text: r.name }),
      el('span', { class: 'share-value', text: pct }),
    ]);
    if (r.sub) head.append(el('span', { class: 'share-sub', text: r.sub }));
    const track = el('div', { class: 'bar-track', 'aria-hidden': 'true' });
    track.append(el('div', {
      class: 'bar-fill ' + toolId + (r.share <= 0 ? ' zero' : ''),
      style: 'width:' + widthPercent(r.share, max),
    }));
    const row = el('div', {
      class: 'share-row', tabindex: '0',
      'aria-label': r.name + ': ' + pct + (r.sub ? ', ' + r.sub : ''),
    }, [head, track]);
    list.append(row);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Session detail (when the session is not a planet in the current space)
// ---------------------------------------------------------------------------
function buildSessionDetail(app, session, toolId) {
  const box = el('div', { class: 'detail-box', role: 'region', 'aria-label': 'Chi tiết phiên' });
  const close = el('button', {
    type: 'button', class: 'btn btn-small', text: 'Đóng',
    onclick: () => { openDetailId = null; renderStats(app.els.tabStats, app); },
  });
  box.append(el('div', { class: 'detail-head' }, [
    el('h3', { text: session.title || session.id }),
    close,
  ]));
  box.append(el('p', { class: 'muted', style: 'margin:0 0 10px;font-size:12.5px;', text: 'Phiên này không có trong vũ trụ hiện tại (có thể đã bị phá hủy, quá nhỏ hoặc ngoài khoảng đang chọn).' }));
  box.append(el('dl', { class: 'kv' }, [
    el('dt', { text: 'Công cụ' }), el('dd', { text: app.toolName(session.tool || toolId) }),
    el('dt', { text: 'Dự án' }), el('dd', { text: systemName(session.system) }),
    el('dt', { text: 'Dùng gần nhất' }), el('dd', { text: fmtDateTime(session.last) }),
    el('dt', { text: 'Số lượt' }), el('dd', { text: fmtNumber(session.turns) }),
    el('dt', { text: 'Tỷ lệ dùng' }), el('dd', { text: fmtPercent(session.share) }),
    el('dt', { text: 'Mã phiên' }), el('dd', { class: 'mono', text: session.id }),
  ]));
  if (session.tokens) {
    const t = session.tokens;
    const table = el('table', { class: 'token-table' });
    const tbody = el('tbody');
    for (const [label, value] of [
      ['Đầu vào', t.input], ['Đầu ra', t.output], ['Suy luận', t.reasoning],
      ['Đọc cache', t.cache_read], ['Ghi cache', t.cache_write],
    ]) {
      tbody.append(el('tr', null, [el('th', { scope: 'row', text: label }), el('td', { text: fmtNumber(value) })]));
    }
    table.append(tbody);
    box.append(el('div', { class: 'panel-section' }, [el('h3', { text: 'Token' }), table]));
  } else {
    box.append(el('p', { class: 'muted', text: 'Không có dữ liệu token.' }));
  }
  return box;
}

function buildRanking(app, toolId, sessions) {
  const list = el('div', { class: 'rank-list' });
  const sorted = sessions.slice().sort((a, b) => (Number(b.share) || 0) - (Number(a.share) || 0));
  if (!sorted.length) {
    return el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Chưa có phiên nào trong khoảng này.' });
  }
  const maxShare = Number(sorted[0].share) || 0;
  const limit = expanded[toolId] ? sorted.length : Math.min(RANK_PREVIEW, sorted.length);
  const visible = sorted.slice(0, limit);

  visible.forEach((s, idx) => {
    const pct = fmtPercent(s.share);
    const item = el('button', {
      type: 'button', class: 'rank-item' + (openDetailId === s.id ? ' is-open' : ''),
      'aria-label': 'Hạng ' + (idx + 1) + ': ' + (s.title || s.id) + ', dự án ' + systemName(s.system) + ', ' + pct + ' mức dùng',
    });
    item.append(el('div', { class: 'rank-top' }, [
      el('span', { class: 'rank-num', text: '#' + (idx + 1) }),
      el('span', { class: 'rank-title', text: s.title || s.id }),
    ]));
    item.append(el('div', { class: 'rank-meta' }, [
      el('span', { text: systemName(s.system) }),
      el('span', { text: 'Dùng gần nhất: ' + fmtDateTime(s.last) }),
      el('span', { text: fmtNumber(s.turns) + ' lượt' }),
    ]));
    const track = el('div', { class: 'bar-track', 'aria-hidden': 'true' });
    track.append(el('div', {
      class: 'bar-fill ' + toolId + (Number(s.share) <= 0 ? ' zero' : ''),
      style: 'width:' + widthPercent(Number(s.share) || 0, maxShare),
    }));
    item.append(el('div', { class: 'rank-bar-row' }, [
      track,
      el('span', { class: 'bar-value', text: pct }),
    ]));

    item.addEventListener('click', () => {
      if (app.findPlanet(s.id)) {
        app.selectPlanet(s.id, { focus: true });
      } else {
        openDetailId = s.id;
        renderStats(app.els.tabStats, app);
      }
    });
    list.append(item);
    if (openDetailId === s.id && !app.findPlanet(s.id)) list.append(buildSessionDetail(app, s, toolId));
  });

  if (sorted.length > RANK_PREVIEW) {
    const more = el('button', {
      type: 'button', class: 'btn btn-small rank-more', id: 'rank-more-' + toolId,
      text: expanded[toolId] ? 'Thu gọn' : 'Hiện tất cả ' + sorted.length + ' phiên',
      onclick: () => {
        expanded[toolId] = !expanded[toolId];
        renderStats(app.els.tabStats, app);
        const again = document.getElementById('rank-more-' + toolId);
        if (again) again.focus({ preventScroll: true });
      },
    });
    // Place the button after the list by returning a fragment container.
    const wrap = el('div', null, [list, el('div', { class: 'rank-more-wrap' }, [more])]);
    return wrap;
  }
  return list;
}

// ---------------------------------------------------------------------------
// Tool section and agy section
// ---------------------------------------------------------------------------
function buildToolSection(app, tool, stats) {
  const toolId = tool.id;
  const section = el('section', { class: 'tool-section', 'aria-labelledby': 'stats-title-' + toolId });

  const head = el('div', { class: 'tool-head' }, [
    el('span', { class: 'dot dot-' + toolId, 'aria-hidden': 'true' }),
    el('h2', { id: 'stats-title-' + toolId, text: tool.label }),
    el('span', { class: 'tool-sub', text: 'Tách riêng, không cộng với công cụ khác.' }),
  ]);
  section.append(head);

  const days = Array.isArray(stats.days) ? stats.days : [];
  const sessions = (Array.isArray(stats.sessions) ? stats.sessions : []).filter((s) => s.tool === toolId);
  const systems = (Array.isArray(stats.systems) ? stats.systems : [])
    .map((s) => ({ name: systemName(s.system), share: Number(s[toolId + '_share']) || 0 }))
    .sort((a, b) => b.share - a.share);
  const models = (Array.isArray(stats.models) ? stats.models : [])
    .filter((m) => m.tool === toolId)
    .map((m) => ({ name: m.model || '—', share: Number(m.share) || 0, sub: fmtNumber(m.messages) + ' tin nhắn' }))
    .sort((a, b) => b.share - a.share);

  const columns = el('div', { class: 'tool-columns' });
  columns.append(el('div', { class: 'tool-block' }, [
    el('h3', { text: 'Mức dùng theo ngày (%)' }),
    buildDailyChart(app, toolId, days),
  ]));

  const projectRows = systems.filter((s) => s.share > 0);
  columns.append(el('div', { class: 'tool-block' }, [
    el('h3', { text: 'Tỷ lệ theo dự án' }),
    buildShareList(projectRows, toolId, 'Chưa có dữ liệu dự án trong khoảng này.'),
  ]));
  section.append(columns);

  const rankBlock = el('div', { class: 'tool-block' }, [
    el('h3', { text: sessions.length >= 50 ? '50 phiên tốn nhất' : 'Phiên tốn nhất' }),
  ]);
  rankBlock.append(buildRanking(app, toolId, sessions));
  section.append(rankBlock);

  section.append(el('div', { class: 'tool-block' }, [
    el('h3', { text: 'Tỷ lệ theo model' }),
    buildShareList(models, toolId, 'Chưa có dữ liệu model trong khoảng này.'),
  ]));

  return section;
}

function buildAgySection(app, stats) {
  const section = el('section', { class: 'tool-section', 'aria-labelledby': 'stats-title-agy' });
  section.append(el('div', { class: 'tool-head' }, [
    el('span', { class: 'dot dot-agy', 'aria-hidden': 'true' }),
    el('h2', { id: 'stats-title-agy', text: 'agy' }),
    el('span', { class: 'tool-sub', text: 'Chỉ đếm phiên và bước · agy không ghi token.' }),
  ]));

  const days = Array.isArray(stats.days) ? stats.days : [];
  const block = el('div', { class: 'tool-block' }, [el('h3', { text: 'Phiên và bước theo ngày' })]);

  if (!days.length) {
    block.append(el('p', { class: 'muted', style: 'margin:0;font-size:13px;', text: 'Chưa có dữ liệu ngày.' }));
    section.append(block);
    return section;
  }

  let maxSessions = 0;
  let maxSteps = 0;
  for (const d of days) {
    const a = (d && d.agy) || {};
    const s = Number(a.sessions) || 0;
    const st = Number(a.steps) || 0;
    if (s > maxSessions) maxSessions = s;
    if (st > maxSteps) maxSteps = st;
  }

  const wrap = el('div', { class: 'chart-scroll' });
  const chart = el('div', { class: 'agy-chart', role: 'list', 'aria-label': 'Số phiên và số bước của agy theo ngày' });
  for (const d of days) {
    const a = (d && d.agy) || {};
    const sessionsN = Number(a.sessions) || 0;
    const stepsN = Number(a.steps) || 0;
    const dateText = fmtDate(d && d.date);
    const row = el('div', {
      class: 'agy-row', tabindex: '0', role: 'listitem',
      'aria-label': 'Ngày ' + dateText + ': ' + sessionsN + ' phiên, ' + stepsN + ' bước',
    }, [
      el('span', { class: 'bar-label', text: dateText }),
      el('div', { class: 'agy-metrics' }, [
        buildAgyMetric('Phiên', sessionsN, maxSessions),
        buildAgyMetric('Bước', stepsN, maxSteps),
      ]),
    ]);
    chart.append(row);
  }
  wrap.append(chart);
  block.append(wrap);
  section.append(block);
  return section;
}

function buildAgyMetric(label, value, max) {
  const track = el('div', { class: 'bar-track', 'aria-hidden': 'true' });
  track.append(el('div', {
    class: 'bar-fill agy' + (value <= 0 ? ' zero' : ''),
    style: 'width:' + widthPercent(value, max),
  }));
  return el('div', { class: 'agy-metric' }, [
    el('span', { class: 'm-label', text: label }),
    track,
    el('span', { class: 'bar-value', text: fmtNumber(value) }),
  ]);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export function renderStats(host, app) {
  app.keepFocus(host, () => renderStatsNow(host, app));
}

function renderStatsNow(host, app) {
  hideTooltip();
  host.replaceChildren();
  const inner = el('div', { class: 'page-inner' });

  inner.append(el('div', { class: 'page-head' }, [
    el('div', null, [
      el('h1', { text: 'Thống kê' }),
      el('p', { class: 'sub', text: 'Claude và opencode luôn tách riêng, không cộng gộp. Chọn một phiên để mở hành tinh của nó.' }),
    ]),
  ]));

  inner.append(el('div', {
    class: 'stats-note',
    text: 'Phần trăm là ước tính theo giá API niêm yết, không phải số tiền đã trả. Mỗi công cụ tính tỷ lệ trong phạm vi riêng của nó.',
  }));

  const st = app.state;
  if (st.loading.stats && !st.stats) {
    inner.append(el('div', { class: 'loading', text: 'Đang tải thống kê…' }));
    host.append(inner);
    return;
  }
  if (st.errors.stats && !st.stats) {
    inner.append(el('div', { class: 'error-box', role: 'alert' }, [
      el('div', { text: 'Không tải được thống kê: ' + st.errors.stats }),
      el('button', { type: 'button', class: 'btn btn-small', text: 'Thử lại', onclick: () => app.refresh() }),
    ]));
    host.append(inner);
    return;
  }
  if (st.errors.stats && st.stats) {
    inner.append(el('div', { class: 'error-box', text: 'Không làm mới được thống kê: ' + st.errors.stats }));
  }

  const stats = st.stats;
  if (!stats) {
    inner.append(el('div', { class: 'empty', text: 'Chưa có dữ liệu thống kê.' }));
    host.append(inner);
    return;
  }

  const unknown = Array.isArray(stats.unknown_models) ? stats.unknown_models : [];
  if (unknown.length) {
    inner.append(el('div', {
      class: 'warn-box',
      role: 'status',
      text: 'Có model Claude chưa có trong bảng giá (tạm tính theo giá sonnet-5-6): ' + unknown.join(', ') + '.',
    }));
  }

  const days = Array.isArray(stats.days) ? stats.days : [];
  if (!days.length) {
    inner.append(el('div', { class: 'empty', text: 'Chưa có dữ liệu thống kê trong khoảng này.' }));
    host.append(inner);
    return;
  }

  const sections = el('div', { class: 'tool-sections' });
  for (const tool of TOOLS) sections.append(buildToolSection(app, tool, stats));
  sections.append(buildAgySection(app, stats));
  inner.append(sections);

  inner.append(el('p', {
    class: 'stats-footnote',
    text: 'Tỷ lệ % dựa trên giá API niêm yết (ước tính), không phải tiền đã trả. Nguồn log chỉ đọc, không bao gồm nội dung hội thoại.',
  }));

  host.append(inner);
}
