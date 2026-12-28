// Run by test_universe.py when Node.js is installed: node tests/math_check.mjs
import assert from 'node:assert/strict';
import { Marked } from '../web/vendor/marked.esm.js';
import katex from '../web/vendor/katex/katex.mjs';
import { inlineToTex, mathInMarkdown, plainBlockToTex } from '../web/math.js';

console.warn = () => {}; // KaTeX has no sizes for Vietnamese letters
const md = new Marked({ gfm: true, breaks: false }, mathInMarkdown);
const formulas = (text) => [...md.parse(text).matchAll(/data-tex="([^"]*)"/g)].map((m) => m[1]);
const draws = (tex) => katex.renderToString(tex, { strict: 'ignore' });

// LaTeX that Markdown alone would damage
assert.deepEqual(formulas('Với $a_1 * b_2 * c$ và \\(x_{i}\\), giá trị $\\{x\\}$.'), ['a_1 * b_2 * c', 'x_{i}', '\\{x\\}']);
assert.deepEqual(formulas('Text\n$$\nL\n= a \\\\\n- b\n$$\nmore'), ['L\n= a \\\\\n- b']);
assert.deepEqual(formulas('1. Loss:\n\n   \\[ p = \\frac{a}{b} \\]\n\n2. Next'), ['p = \\frac{a}{b}']);
assert.match(md.parse('$$x$$'), /data-display/);
// Money, shell variables, code
for (const text of [
  'It costs $5 and $10.', '$5-$10', 'US$5, US$6', '$HOME/$USER and $PATH', 'bảng $deadline và lệnh $models', '`$a$`', '```sh\necho $A $B$\n```',
  '\\$x\\$', '"${CMD:-orca}" run "${B}" x "$"', '[a](b) \\[ not closed',
]) assert.deepEqual(formulas(text), [], text);

// Plain-text formulas
const plain = (text, tex) => { assert.equal(plainBlockToTex(text)?.replace(/ +/g, ' '), tex); draws(tex); };
plain('p_{i,c} = exp(s_{i,c} / τ) / Σ_{t=1..C} exp(s_{i,t} / τ)        τ = 0.1',
  'p_{i,c} = \\frac{\\exp (s_{i,c} / τ)}{\\sum _{t=1..C}\\exp (s_{i,t} / τ)}\\qquad τ = 0.1');
plain('D_{α,c} = (1 / V_{α,c}) · Σ_f ⟨f, f̄⟩', 'D_{α,c} = \\frac{1}{V_{α,c}} \\cdot \\sum _{f} ⟨f, f̄⟩');
plain('N(t) = Q( {f^l_{s}} ∪ {g} )', 'N(t) = Q( \\{f^{l}_{s}\\} ∪ \\{g\\} )');
plain('p(y | x) = α · y', 'p(y | x) = α \\cdot y');
plain('x = (a + b) / (c − d)', 'x = \\frac{a + b}{c - d}');
for (const text of [
  'a = b', 'x = foo(a_b) / 2', 'epoch 0   →   epoch 1   →   λ', 'pip install torch>=2.0', 'if (a <= b) { return x_{1}; }',
  'α = "x"', 'A = 1   B = 2   γ = 3', 'const λ = (x) => x * 2', 'lr = 0.1\nα.step()',
]) assert.equal(plainBlockToTex(text), null, text);
for (const text of ['report_{date}.md', 'user_{id}', 'src/x_{a}/b.py', 'npm run build', 'a_b', 'c', 'Ctrl+B', '--λ']) assert.equal(inlineToTex(text, false), null, text);
for (const text of ['c', 'L_pro', 'r(0)', 'f^u', 'ŷ', '1(·)', 'η_t', '0.99²³⁰ ≈ 0.1']) draws(inlineToTex(text, true) ?? assert.fail(text));
assert.equal(inlineToTex('max_iter_num', true), null);
