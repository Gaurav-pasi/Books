// Tidy an HTML page into reading material for the app: drop scripts, styles,
// controls and other non-content, and give it a <title>.
// Usage: node scripts/clean-html.mjs <in.html> <out.html> "<Title>" [css selectors to drop, comma-separated]
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const [, , src, out, title, drop = ''] = process.argv;
const dom = new JSDOM(fs.readFileSync(src, 'utf8'));
const doc = dom.window.document;
const always = 'script, style, link, meta, noscript, template, button, input, select, textarea, nav, svg, iframe, [hidden], [aria-hidden="true"]';
for (const sel of [always, drop].filter(Boolean)) doc.querySelectorAll(sel).forEach((el) => el.remove());
// Elements kept only for search/data (huge data-* attributes) bloat the book.
doc.querySelectorAll('*').forEach((el) => {
  for (const a of Array.from(el.attributes)) if (a.name.startsWith('data-') || a.name === 'style') el.removeAttribute(a.name);
});
const body = doc.body ? doc.body.innerHTML : doc.documentElement.innerHTML;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
fs.writeFileSync(out, `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body}</body></html>`);
console.log(`${out}: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
