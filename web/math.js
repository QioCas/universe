// math.js — formulas in chats and notes: LaTeX, and the plain-text formulas that agents write for a terminal.
let katex = null;
// Loaded beside the page, so that opening the page never waits for it.
const ready = import('./vendor/katex/katex.mjs').then((m) => { katex = m.default; }, () => {});

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// The source stays inside until KaTeX has drawn the formula, and for good when it cannot.
function placeholder(tex, source, display, isPlain) {
  const attrs = ` data-tex="${escapeHtml(tex)}"${display ? ' data-display' : ''}${isPlain ? ` title="${escapeHtml(source)}"` : ''}`;
  return isPlain
    ? `<div${attrs}><pre><code>${escapeHtml(source)}</code></pre></div>`
    : `<span${attrs}>${escapeHtml(source)}</span>`;
}

const BLOCK = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/;
// "$5 and $10", "$HOME/$USER" and "${A}" "${B}" are not formulas.
const INLINE = /^(?:\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?![\s$])((?:\\.|[^\\$\n"`])*?(?:\\.|[^\\$\s"`]))\$(?![\w$]))/;

function token(type, m) {
  const display = m[1] ?? m[2];
  return { type, raw: m[0], tex: (display ?? m[3] ?? m[4]).trim(), display: display !== undefined };
}
const renderer = (t) => placeholder(t.tex, t.raw.trim(), t.display);

// For new Marked(...)
export const mathInMarkdown = {
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start: (src) => src.match(/^ {0,3}(?:\$\$|\\\[)/m)?.index,
      tokenizer(src) { const m = BLOCK.exec(src); return m ? token('mathBlock', m) : undefined; },
      renderer: (t) => `<p>${renderer(t)}</p>`,
    },
    {
      name: 'mathInline',
      level: 'inline',
      start: (src) => src.match(/(?<![\\\w$])\$|\\[([]/)?.index,
      tokenizer(src) { const m = INLINE.exec(src); return m ? token('mathInline', m) : undefined; },
      renderer,
    },
  ],
  renderer: {
    code({ text, lang }) {
      if (/^(math|latex|tex)$/i.test(lang || '')) return placeholder(text, text, true, true);
      const tex = lang && lang !== 'text' ? null : plainBlockToTex(text);
      return tex ? placeholder(tex, text, true, true) : false;
    },
  },
};

const FUNCTIONS = /^(?:exp|log|ln|min|max|sup|inf|lim|det|dim|sin|cos|tan|tanh|arg)$/;
const SIGNS = { '·': '\\cdot ', '×': '\\times ', '‖': '\\Vert ', '~': '\\sim ', '%': '\\%', '−': '-', '∑': '\\sum ', '∏': '\\prod ', '√': '\\surd ' };
// What only a formula has: x_{…}, Greek letters, operators, brackets, superscripts, accents.
const STRONG = /(?:^|[^A-Za-z])[A-Za-z][_^]\{|[\u0370-\u03ff\u2200-\u22ff⟨⟩‖×²³¹⁰-ⁿ₀-₉\u0300-\u030c]/;
const ALLOWED = /^[\p{Script=Latin}\p{Script=Greek}\d\s_^{}()[\]<>=+\-*/,.:;!'|%~·×−±…⟨⟩‖²³¹⁰-ⁿ₀-₉\u0300-\u030c\u2200-\u22ff⌈⌉⌊⌋ℝ]+$/u;
const RELATION = /[=<>≈≤≥≠≡∝∈~]/;
const WORDS = /^( *)(\p{Script=Latin}{2,}(?: (?:\p{Script=Latin}{2,}|[à-ỹ])(?![\p{Script=Latin}_^(\u0300-\u030c]))*)/u;

// A piece without a top-level fraction, in LaTeX; null when its braces do not match.
function pieceToTex(s) {
  let out = '';
  const braces = []; // true: a group after _ or ^, false: a brace of the formula itself
  for (let i = 0; i < s.length;) {
    const rest = s.slice(i);
    const script = /^([_^])(\{|\p{Script=Latin}+|\d+)/u.exec(rest);
    const gap = /^ {3,}/.exec(rest);
    const words = WORDS.exec(rest);
    if (script) {
      const [all, sign, body] = script;
      if (body === '{') { braces.push(true); out += sign + '{'; }
      else out += sign + (body.length > 1 && !/\d/.test(body) ? `{\\text{${body}}}` : `{${body}}`);
      i += all.length;
    } else if (gap) {
      out += '\\qquad ';
      i += gap[0].length;
    } else if (words) {
      const [, before, text] = words;
      const parts = text.split(' ');
      const at = parts.findIndex((w) => FUNCTIONS.test(w));
      const kept = at < 0 ? text : at ? parts.slice(0, at).join(' ') : parts[0];
      i += before.length + kept.length;
      if (at === 0) out += `\\${kept} `;
      else {
        // Operators bring their own space, words next to a symbol do not.
        const left = before && /[\p{L}\d)}]$/u.test(s.slice(0, i - before.length - kept.length)) ? ' ' : '';
        const right = /^ {1,2}[\p{L}\d(]/u.test(s.slice(i)) ? ' ' : '';
        out += `\\text{${left}${kept}${right}}`;
      }
    } else {
      const c = s[i];
      if (c === '{') { braces.push(false); out += '\\{'; }
      else if (c === '}') {
        if (!braces.length) return null;
        out += braces.pop() ? '}' : '\\}';
      } else if (c === 'Σ') out += /^Σ(?:_| ?[\p{L}\d⟨(‖])/u.test(rest) ? '\\sum ' : '\\Sigma ';
      else if (c === 'Π') out += /^Π_/.test(rest) ? '\\prod ' : '\\Pi ';
      else out += SIGNS[c] ?? c;
      i += 1;
    }
  }
  return braces.length ? null : out;
}

// Cuts at the separators that are outside all brackets: [piece, separator, piece, …]
function splitTop(s, separator) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i += 1) {
    if ('{([⟨'.includes(s[i])) depth += 1;
    else if ('})]⟩'.includes(s[i])) depth -= 1;
    const m = depth === 0 && separator.exec(s.slice(i));
    if (!m) continue;
    parts.push(s.slice(from, i), m[0]);
    i += m[0].length - 1;
    from = i + 1;
  }
  return [...parts, s.slice(from)];
}

const unwrap = (s) => (/^\(.*\)$/.test(s) && splitTop(s, /^\)(?=.)/).length === 1 && splitTop(s.slice(1, -1), /^[()]/).length === 1 ? s.slice(1, -1).trim() : s);

function termToTex(term, next) {
  const whole = splitTop(unwrap(term.trim()), /^ \/ /);
  // "a / Σ b · c" can be read in two ways: it stays as written.
  if (whole.length !== 3 || (/[Σ∑]/.test(whole[2]) && /[·×]/.test(next || ''))) return pieceToTex(term);
  const [top, bottom] = [whole[0], whole[2]].map((s) => pieceToTex(unwrap(s.trim())));
  return top === null || bottom === null ? null : `\\frac{${top}}{${bottom}}`;
}

// One line such as "s_{i,c} = max_k ⟨f_i, r_{c,k}⟩" in LaTeX, or null when it is not surely a formula.
export function plainToTex(source, { display = false, align = false } = {}) {
  const s = source.normalize('NFC').trim().replace(/ {2,}(?=[=≈≤≥<>])/g, ' ');
  if (!s || !ALLOWED.test(s) || /\.[a-z]{2,4}$|:\/\/|\/\/|--|=>|[<>!=+*-]=|\S\/\S*\//.test(s)) return null;
  if (!display) return pieceToTex(s);
  let aligned = !align;
  let out = '';
  const parts = splitTop(s, /^(?: {3,}| [=<>≈≤≥≠≡∝∈+\-−·×] |, )/);
  for (let i = 0; i < parts.length; i += 1) {
    const tex = i % 2 ? pieceToTex(parts[i]) : termToTex(parts[i], parts[i + 1]);
    if (tex === null) return null;
    if (i % 2 && !aligned && RELATION.test(parts[i])) { out += '&'; aligned = true; }
    out += tex;
  }
  return aligned ? out : '&' + out;
}

export function plainBlockToTex(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  // Several wide gaps in a line are columns or a drawing.
  if (!lines.length || lines.length > 12 || !STRONG.test(text)) return null;
  const isFormula = (l) => (RELATION.test(l) || /^\s*(?:min|max|[Σ∑∏∫])/.test(l)) && l.trim().replace(/ +=/, ' =').split(/ {3,}/).length <= 2;
  if (!lines.every(isFormula)) return null;
  const tex = lines.map((l) => plainToTex(l, { display: true, align: lines.length > 1 }));
  if (tex.includes(null)) return null;
  return tex.length > 1 ? `\\begin{aligned}${tex.join('\\\\[4pt]')}\\end{aligned}` : tex[0];
}

// `c`, `L_pro`, `ŷ` or `r(0)` is a symbol only in a text that has formulas.
const SYMBOL = /^(?:\p{Script=Latin}(?:[_^][A-Za-z0-9]+)?(?:\([\w ,+·-]*\))?|1\(·\))$/u;
export const inlineToTex = (text, hasFormulas) => (STRONG.test(text) || (hasFormulas && SYMBOL.test(text)) ? plainToTex(text) : null);

// Draws the formulas in a rendered and sanitized text.
export function drawMath(wrap) {
  const codes = [...wrap.querySelectorAll('code')].filter((c) => !c.closest('pre, [data-tex]'));
  const hasFormulas = !!wrap.querySelector('[data-tex]') || codes.some((c) => inlineToTex(c.textContent, false));
  for (const code of codes) {
    const tex = inlineToTex(code.textContent, hasFormulas);
    if (tex) { code.dataset.tex = tex; code.title = code.textContent; }
  }
  const nodes = wrap.querySelectorAll('[data-tex]');
  if (!nodes.length) return;
  const draw = () => {
    for (const node of nodes) {
      const box = document.createElement('span');
      try {
        katex.render(node.dataset.tex, box, { displayMode: 'display' in node.dataset, strict: 'ignore' });
      } catch (e) { continue; }
      // KaTeX's fonts have no Vietnamese letters.
      for (const t of box.querySelectorAll('.text')) t.classList.toggle('is-words', /[^\x00-\x7f]/.test(t.textContent));
      box.title = node.title;
      node.replaceWith(box);
    }
  };
  if (katex) draw(); else ready.then(() => { if (katex) draw(); });
}
