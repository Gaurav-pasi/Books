// Integration smoke test for the reader.
//
// Loads the real index.html and the real app.js in jsdom, with the browser
// bits the app depends on (WebCrypto, IndexedDB, fetch, StPageFlip, layout)
// replaced by minimal stubs. It exists to catch the class of bug that unit
// tests miss and that would otherwise ship silently: a DOM id that doesn't
// match, a listener bound to null, a handler that throws on first click.

import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

let failures = 0;
// Tests are registered, then run sequentially — several are async and must not
// overlap, since they share one window and one open book.
const TESTS = [];
function test(name, fn) {
  TESTS.push([name, fn]);
}

// ---------------------------------------------------------------- environment
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// 'dangerously' so injected <script> blocks execute as real global scripts.
// (Evaluating via window.eval instead would put app.js's top-level `let` state
// in an eval-local scope that disappears, leaving it unreachable from tests.)
// External <script src> tags in index.html are NOT fetched — resources are not
// 'usable' — so the test controls exactly what runs.
const dom = new JSDOM(html, {
  url: 'https://example.test/',
  runScripts: 'dangerously',
  pretendToBeVisual: true, // provides requestAnimationFrame
});
const { window } = dom;

// Deterministic fake layout so pagination produces real page breaks.
Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get() {
    const t = this.textContent || '';
    return t.trim() ? Math.ceil(t.length / 40) * 20 : 0;
  },
});
// jsdom's window.crypto is getter-only, so redefine it.
Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });

// Minimal in-memory IndexedDB shim (the app only does get/put/delete by key).
const idbData = new Map();
window.indexedDB = {
  open() {
    const req = {};
    setTimeout(() => {
      req.result = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        transaction() {
          return {
            objectStore() {
              return {
                get(k) {
                  const r = {};
                  setTimeout(() => {
                    r.result = idbData.get(k);
                    r.onsuccess && r.onsuccess();
                  }, 0);
                  return r;
                },
                put(v, k) { idbData.set(k, v); },
                delete(k) { idbData.delete(k); },
              };
            },
            set oncomplete(fn) { setTimeout(fn, 0); },
            set onerror(_fn) {},
          };
        },
        close() {},
      };
      req.onsuccess && req.onsuccess();
    }, 0);
    return req;
  },
};

window.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });

// Fake StPageFlip with the surface app.js actually uses.
let fakePages = [];
let fakeIndex = 0;
const flipHandlers = {};
window.St = {
  PageFlip: class {
    loadFromHTML(nodes) { fakePages = Array.from(nodes); fakeIndex = 0; }
    getPageCount() { return fakePages.length; }
    getCurrentPageIndex() { return fakeIndex; }
    flip(i) { fakeIndex = i; flipHandlers.flip && flipHandlers.flip({ data: i }); }
    turnToPage(i) { fakeIndex = i; }
    flipNext() { this.flip(Math.min(fakeIndex + 1, fakePages.length - 1)); }
    flipPrev() { this.flip(Math.max(fakeIndex - 1, 0)); }
    on(evt, fn) { flipHandlers[evt] = fn; }
    destroy() { fakePages = []; }
  },
};

function runScript(rel) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const el = window.document.createElement('script');
  el.textContent = src;
  window.document.body.appendChild(el);
}

// app.js declares its state with `let`, which lives in the global *lexical*
// scope — not as properties on window. Indirect eval can see that scope, so
// read and write app state through here rather than via window.foo.
const get = (expr) => window.eval(expr);
const run = (code) => window.eval(code);

// openBook yields to two animation frames before paginating, so a fixed sleep
// is a race under load. Poll instead.
async function waitFor(cond, label, ms = 5000) {
  const start = Date.now();
  for (;;) {
    let ok = false;
    try { ok = !!cond(); } catch { ok = false; }
    if (ok) return;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

console.log('\nreader integration\n');

// ---------------------------------------------------------------- load
test('paginate.js and app.js evaluate without throwing', () => {
  runScript('assets/js/paginate.js');
  runScript('assets/js/app.js');
});

// ---------------------------------------------------------------- DOM wiring
test('every element app.js looks up actually exists in index.html', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  const ids = [...appSrc.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 10, 'expected to find id lookups');
  const missing = ids.filter((id) => !window.document.getElementById(id));
  assert.equal(missing.length, 0, `index.html is missing: ${missing.join(', ')}`);
});

// ---------------------------------------------------------------- reader flow
const BOOK = {
  id: 'test-book',
  title: 'Test Book',
  subtitle: 'sub',
  author: 'author',
  cover: '#000',
  html:
    '<h1 id="chapter-one">Chapter One</h1>' +
    `<p>${'Stoicism sikhata hai control. '.repeat(30)}</p>` +
    '<h2 id="the-dichotomy">The Dichotomy of Control</h2>' +
    `<p>Epictetus ne kaha ki kuch cheezein hamare control mein hain. ${'Aur baaki nahi. '.repeat(30)}</p>` +
    '<h2 id="amor-fati">On Fate</h2>' +
    '<p>A short closing section about accepting what happens.</p>',
};

test('opening a book paginates and builds the contents list', async () => {
  window.__book = BOOK;
  run('library = { books: [window.__book] }');
  run('openBook(window.__book)');
  await waitFor(() => get('pageFlip'), 'pageFlip to be created');
  assert.ok(get('pageFlip'), 'pageFlip was not created');
  assert.ok(fakePages.length > 3, `expected several pages, got ${fakePages.length}`);
  const labels = get('anchorLabels');
  assert.ok(
    Object.keys(labels).length >= 3,
    `expected headings to be indexed, got ${Object.keys(labels).length}`
  );
});

test('gloss spans survive pagination in a real book render', () => {
  const withGloss = {
    ...BOOK,
    id: 'gloss-book',
    html:
      '<h1 id="g">G</h1><p>' +
      Array.from(
        { length: 24 },
        (_, i) =>
          `Line ${i} yahan hai. <span class="gloss">("Term ${i}" matlab explanation.)</span> `
      ).join('') +
      '</p>',
  };
  window.__gloss = withGloss;
  const pages = get('paginateHtmlForBox(window.__gloss.html, 400, 200)');
  const n = (pages.join('').match(/class="gloss"/g) || []).length;
  assert.ok(pages.length > 1, 'needs a split to be meaningful');
  assert.equal(n, 24, `expected 24 gloss spans to survive, found ${n}`);
});

test('contents panel lists headings and jumps to them', () => {
  run("openPanel('contents')");
  const entries = window.document.querySelectorAll('#tab-contents .panel-entry');
  assert.ok(entries.length >= 3, `expected heading entries, got ${entries.length}`);
  const before = get('pageFlip').getCurrentPageIndex();
  const last = entries[entries.length - 1];
  last.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.notEqual(get('pageFlip').getCurrentPageIndex(), before, 'clicking contents did not move');
});

test('bookmark toggles on, persists, and toggles off', () => {
  const btn = window.document.getElementById('bookmark-btn');
  get('pageFlip').flip(2);

  btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  let stored = JSON.parse(window.localStorage.getItem('lib_marks_v1'));
  assert.equal(stored['test-book'].bookmarks.length, 1, 'bookmark was not saved');
  assert.equal(btn.getAttribute('aria-pressed'), 'true', 'button did not show the marked state');

  btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  stored = JSON.parse(window.localStorage.getItem('lib_marks_v1'));
  assert.equal(stored['test-book'].bookmarks.length, 0, 'bookmark was not removed');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
});

test('notes save and delete against the current section', () => {
  run("openPanel('marks')");
  const ta = window.document.getElementById('note-text');
  ta.value = 'This is the thing I keep failing at.';
  window.document.getElementById('note-save').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  let stored = JSON.parse(window.localStorage.getItem('lib_marks_v1'));
  const notes = stored['test-book'].notes;
  assert.equal(Object.keys(notes).length, 1, 'note was not saved');
  assert.match(Object.values(notes)[0].text, /keep failing/);

  window.document.getElementById('note-delete').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  stored = JSON.parse(window.localStorage.getItem('lib_marks_v1'));
  assert.equal(Object.keys(stored['test-book'].notes).length, 0, 'note was not deleted');
});

test('search finds text and renders jumpable results', () => {
  run("openPanel('search')");
  const input = window.document.getElementById('search-input');
  input.value = 'Epictetus';
  run('renderSearch()');
  const hits = window.document.querySelectorAll('#search-results .panel-entry');
  assert.ok(hits.length >= 1, 'search found nothing for a term that is present');
});

test('search reports no results for an absent term', () => {
  const input = window.document.getElementById('search-input');
  input.value = 'zzzznotpresent';
  run('renderSearch()');
  const hits = window.document.querySelectorAll('#search-results .panel-entry');
  assert.equal(hits.length, 0);
  assert.match(window.document.getElementById('search-results').textContent, /Nothing found/);
});

test('font-size control changes scale and persists', () => {
  const before = window.document.documentElement.style.getPropertyValue('--reader-font-scale');
  window.document.getElementById('font-larger').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const after = window.document.documentElement.style.getPropertyValue('--reader-font-scale');
  assert.notEqual(before, after, 'font scale did not change');
  const prefs = JSON.parse(window.localStorage.getItem('lib_prefs_v1'));
  assert.equal(typeof prefs.fontStep, 'number', 'font step was not persisted');
});

test('night mode toggles the page theme and persists', () => {
  const btn = window.document.getElementById('theme-btn');
  btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(window.document.documentElement.getAttribute('data-page-theme'), 'night');
  const prefs = JSON.parse(window.localStorage.getItem('lib_prefs_v1'));
  assert.equal(prefs.pageTheme, 'night');
  btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(window.document.documentElement.getAttribute('data-page-theme'), 'day');
});

test('reading position is saved on flip and restored on reopen', () => {
  get('pageFlip').flip(3);
  const saved = JSON.parse(window.localStorage.getItem('lib_positions_v1'));
  assert.ok(saved['test-book'], 'no position stored');
  assert.equal(saved['test-book'].page, 3);

  run('window.__pos = getPosition("test-book"); initFlipbook(window.__book, window.__pos)');
  assert.equal(
    get('pageFlip').getCurrentPageIndex(),
    3,
    'did not resume at the saved page'
  );
});

test('resume survives re-pagination via the anchor, not the page number', () => {
  // Move to a known section, then re-paginate at a different page height so
  // indices shift. The anchor should still land us in the same section.
  const anchor = 'the-dichotomy';
  const idMap = get('headingIdMap');
  get('pageFlip').flip(idMap[anchor]);
  const state = get('currentAnchorState()');
  assert.equal(state.anchor, anchor, 'anchor snapshot did not resolve to the section');

  window.__state = state;
  run('initFlipbook(window.__book, window.__state)');
  assert.equal(
    get('pageFlip').getCurrentPageIndex(),
    get('headingIdMap')[anchor],
    'anchor restore landed on the wrong page'
  );
});

test('panel closes on Escape before leaving the reader', () => {
  run("openPanel('contents')");
  assert.equal(window.document.getElementById('side-panel').hidden, false);
  window.document.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  );
  assert.equal(window.document.getElementById('side-panel').hidden, true, 'panel did not close');
  assert.equal(window.document.getElementById('reader-screen').hidden, false, 'left the reader too early');
});

// ---------------------------------------------------------------- full books
// A "full book" is listed in the library index with `src` and no `html`; its
// text lives in its own AES-GCM file fetched + decrypted on first open.
const b64 = (u8) => Buffer.from(u8).toString('base64');
const FULL_HTML =
  '<h1 id="one">Part One</h1>' + `<p>${'Full book text here. '.repeat(40)}</p>` +
  '<h1 id="two">Part Two</h1>' + `<p>${'More of the full book. '.repeat(40)}</p>`;
let fetchCalls = [];
let fetchDelay = 0;
let serveFiles = new Map();

async function makeKeyAndFile(html) {
  const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify({ html })));
  return { key, file: { iv: b64(iv), data: b64(new Uint8Array(ct)) } };
}
function installFetch() {
  window.fetch = async (url) => {
    fetchCalls.push(String(url));
    if (fetchDelay) await new Promise((r) => setTimeout(r, fetchDelay));
    const body = serveFiles.get(String(url));
    if (!body) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
  };
}
const fullBook = (id, src) => ({ id, kind: 'full', title: `Full ${id}`, subtitle: '', author: 'A', cover: '#123', src, words: 400 });
const toastText = () => window.document.getElementById('toast').textContent;
const closeReader = () => { if (!window.document.getElementById('reader-screen').hidden) window.document.getElementById('back-to-library').click(); };

test('full book: fetched, decrypted and opened on first open', async () => {
  closeReader();
  const { key, file } = await makeKeyAndFile(FULL_HTML);
  serveFiles = new Map([['data/books/a.json', file]]);
  fetchCalls = [];
  installFetch();
  window.__key = key;
  window.__fb = fullBook('full-a', 'data/books/a.json');
  run('libraryKey = window.__key; library = { books: [window.__book, window.__fb] }; renderLibrary(); showScreen("library")');
  await run('openBook(window.__fb)');
  await waitFor(() => get('currentBook') && get('currentBook').id === 'full-a' && get('pageFlip'), 'full book to open');
  assert.match(window.__fb.html, /Part Two/, 'html not attached to the book');
  assert.equal(fetchCalls.filter((u) => u.includes('a.json')).length, 1);
  assert.equal(window.document.getElementById('reader-screen').hidden, false);
});

test('full book: second open uses the already-decrypted text (no refetch)', async () => {
  closeReader();
  fetchCalls = [];
  await run('openBook(window.__fb)');
  await waitFor(() => get('pageFlip'), 'reopen');
  assert.equal(fetchCalls.length, 0, 'should not fetch again');
});

test('full book: library groups full books on their own shelf', () => {
  closeReader();
  assert.equal(window.document.getElementById('full-shelf').hidden, false);
  assert.equal(window.document.querySelectorAll('#full-grid .book-card').length, 1);
  assert.equal(window.document.querySelectorAll('#book-grid .book-card').length, 1);
  assert.match(window.document.getElementById('library-count').textContent, /1 full book\b/);
});

test('full book: missing file shows a message and stays on the library', async () => {
  closeReader();
  window.__missing = fullBook('full-missing', 'data/books/nope.json');
  run('library.books.push(window.__missing); currentBook = null');
  await run('openBook(window.__missing)');
  assert.equal(window.document.getElementById('reader-screen').hidden, true, 'must not enter the reader');
  assert.equal(get('currentBook'), null, 'currentBook must not change on failure');
  assert.match(toastText(), /Could not open|internet/i);
  assert.equal(window.document.getElementById('loading-overlay').hidden, true, 'loader left on screen');
});

test('full book: wrong key / tampered file fails cleanly', async () => {
  const { file } = await makeKeyAndFile(FULL_HTML); // encrypted under a different key
  serveFiles.set('data/books/bad.json', file);
  window.__bad = fullBook('full-bad', 'data/books/bad.json');
  run('library.books.push(window.__bad)');
  await run('openBook(window.__bad)');
  assert.equal(window.document.getElementById('reader-screen').hidden, true);
  assert.equal(window.__bad.html, undefined, 'no html should be attached');
});

test('full book: double-click opens once (no duplicate fetch or layout)', async () => {
  const { file } = await makeKeyAndFile(FULL_HTML);
  // same key as libraryKey is needed: re-encrypt under the live key
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, window.__key, new TextEncoder().encode(JSON.stringify({ html: FULL_HTML })));
  serveFiles.set('data/books/c.json', { iv: b64(iv), data: b64(new Uint8Array(ct)) });
  void file;
  window.__c = fullBook('full-c', 'data/books/c.json');
  run('library.books.push(window.__c)');
  fetchCalls = [];
  fetchDelay = 30;
  await Promise.all([run('openBook(window.__c)'), run('openBook(window.__c)')]);
  fetchDelay = 0;
  assert.equal(fetchCalls.filter((u) => u.includes('c.json')).length, 1, `fetched ${fetchCalls.length}x`);
  await waitFor(() => get('currentBook') && get('currentBook').id === 'full-c', 'open c');
});

test('full book: search covers opened full books and says when some are not searched', () => {
  run("openPanel('search')");
  const input = window.document.getElementById('search-input');
  input.value = 'full book';
  run('renderSearch()'); // the input handler is debounced; call it directly
  const text = window.document.getElementById('search-results').textContent;
  assert.match(text, /Full full-c|Full full-a/, 'opened full book should be searchable');
  assert.match(text, /not searched|open them/i, 'should mention unopened full books');
  run('closePanel()');
});

test('titles from EPUB metadata are escaped on the shelf', () => {
  closeReader();
  window.__evil = { ...fullBook('full-evil', 'data/books/x.json'), title: '<img src=x onerror="window.__pwn=1">Evil', author: '<b>x</b>' };
  run('library.books.push(window.__evil); renderLibrary()');
  const grid = window.document.getElementById('full-grid');
  assert.equal(grid.querySelector('img'), null, 'markup in a title must not become elements');
  assert.equal(grid.querySelector('b'), null);
  assert.match(grid.textContent, /<img src=x/);
});

test('continue-reading chapter name ignores markup in headings', () => {
  const name = get('chapterNameForAnchor')({ html: '<h1 id="h">Hello <em>there</em></h1><p id="p">x</p>' }, 'p');
  assert.equal(name, 'Hello there');
});

test('removing a device book clears its progress, marks and card', async () => {
  const removed = [];
  window.LocalBooks = { list: async () => [], remove: async (id) => { removed.push(id); }, save: async () => {} };
  window.__loc = { id: 'local-zz', title: 'Local', author: 'A', cover: '#222', html: '<h1 id="l">L</h1><p>t</p>', local: true };
  run("localBooks = [window.__loc]; localLoaded = true; renderLibrary()");
  window.localStorage.setItem('lib_positions_v1', JSON.stringify({ 'local-zz': { page: 3, total: 9 } }));
  window.localStorage.setItem('lib_marks_v1', JSON.stringify({ 'local-zz': { bookmarks: [{ anchor: 'l' }], notes: {} } }));
  const card = window.document.querySelector('#device-grid .book-card');
  card.querySelector('.local-remove-btn').click();
  assert.equal(window.document.getElementById('reader-screen').hidden, true, 'clicking ✕ must not open the book');
  card.querySelector('.lr-yes').click();
  await waitFor(() => removed.length === 1, 'remove call');
  await waitFor(() => !window.document.querySelector('#device-grid .book-card'), 'card gone');
  assert.equal(JSON.parse(window.localStorage.getItem('lib_positions_v1'))['local-zz'], undefined);
  assert.equal(JSON.parse(window.localStorage.getItem('lib_marks_v1'))['local-zz'], undefined);
});

test('async layout gives exactly the same pages as the sync layout', async () => {
  const html = BOOK.html.repeat(6);
  window.__h = html;
  const sync = get('paginateHtmlForBox(window.__h, 300, 200)');
  const asyncPages = await run('paginateHtmlForBoxAsync(window.__h, 300, 200)');
  assert.deepEqual(asyncPages, sync);
});

test('a superseded layout stops and leaves no measuring element behind', async () => {
  const before = window.document.querySelectorAll('body > .page').length;
  window.__h = BOOK.html.repeat(80);
  const out = await run('paginateHtmlForBoxAsync(window.__h, 300, 200, null, () => true)');
  assert.equal(out, null, 'cancelled layout should return null');
  assert.equal(window.document.querySelectorAll('body > .page').length, before, 'probe element leaked');
});

test('contents for a heading-heavy book shows chapters only, with a note', async () => {
  closeReader();
  const many = Array.from({ length: 4 }, (_, c) =>
    `<h1 id="c${c}">Chapter ${c}</h1>` + Array.from({ length: 60 }, (_, v) => `<h2 id="c${c}v${v}">TEXT ${v}</h2><p>Verse ${v}.</p>`).join('')
  ).join('');
  window.__many = { id: 'many', title: 'Many', author: 'x', cover: '#000', html: many };
  await run('openBook(window.__many)');
  await waitFor(() => get('currentBook') && get('currentBook').id === 'many' && get('anchorOrder').length > 200, 'many-headings book');
  run("openPanel('contents')");
  const entries = window.document.querySelectorAll('#tab-contents .panel-entry');
  assert.equal(entries.length, 4, `expected 4 chapters, got ${entries.length}`);
  assert.match(window.document.getElementById('tab-contents').textContent, /chapters only/);
  run('closePanel()');
});

test('leaving the reader cancels a layout still in progress', async () => {
  closeReader();
  window.__slow = { id: 'slow', title: 'Slow', author: 'x', cover: '#000', html: BOOK.html.repeat(400) };
  const p = run('openBook(window.__slow)');
  await new Promise((r) => setTimeout(r, 30));
  window.document.getElementById('back-to-library').click();
  await p;
  assert.equal(window.document.getElementById('reader-screen').hidden, true, 'reader reappeared');
  assert.equal(window.document.getElementById('loading-overlay').hidden, true, 'loader stuck on');
  // The cancelled layout must not have built pages for the slow book.
  // (the previous book had no "chapter-one" heading; the slow one does)
  assert.equal(get('headingIdMap')['chapter-one'], undefined, 'cancelled layout still built the book');
});

test('pdfview.js loads, and every element it uses exists', () => {
  runScript('assets/js/pdfview.js');
  const src = fs.readFileSync(path.join(ROOT, 'assets/js/pdfview.js'), 'utf8');
  const ids = [...src.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.length >= 5);
  const missing = ids.filter((id) => !window.document.getElementById(id));
  assert.equal(missing.length, 0, `index.html is missing: ${missing.join(', ')}`);
});

test('PDF button shows only for books that have an original PDF', async () => {
  closeReader();
  window.__noPdf = { id: 'np', title: 'No PDF', author: 'x', cover: '#000', html: BOOK.html };
  await run('openBook(window.__noPdf)');
  await waitFor(() => get('currentBook') && get('currentBook').id === 'np', 'open no-pdf book');
  assert.equal(window.document.getElementById('pdf-btn').hidden, true);
  closeReader();
  window.__withPdf = { ...window.__noPdf, id: 'wp', title: 'With PDF', pdf: 'data/books/p.bin' };
  await run('openBook(window.__withPdf)');
  await waitFor(() => get('currentBook') && get('currentBook').id === 'wp', 'open pdf book');
  assert.equal(window.document.getElementById('pdf-btn').hidden, false);
  assert.equal(window.document.getElementById('pdf-btn').textContent, 'PDF');
});

test('a failed PDF download stays in the text view with a message', async () => {
  // fetch for p.bin 404s in this test environment
  await run('togglePdfMode()');
  assert.equal(get('isPdfMode()'), false);
  assert.equal(window.document.getElementById('pdf-view').hidden, true);
  assert.match(toastText(), /Could not open the original PDF|internet/);
  assert.equal(window.document.getElementById('loading-overlay').hidden, true);
});

test('shelves: books with a shelf name get their own section', () => {
  closeReader();
  run(`library = { books: [window.__book,
    { id: 'f1', kind: 'full', title: 'Novel', author: 'a', cover: '#111', src: 'x', words: 10 },
    { id: 'f2', kind: 'full', shelf: 'Interview prep', title: 'Guide', author: 'a', cover: '#111', src: 'y', words: 10 }] }; renderLibrary()`);
  const extra = window.document.getElementById('extra-shelves');
  assert.match(extra.textContent, /Interview prep/);
  assert.match(extra.textContent, /Guide/);
  assert.doesNotMatch(window.document.getElementById('full-grid').textContent, /Guide/);
  assert.match(window.document.getElementById('full-grid').textContent, /Novel/);
});

test('search combines shelf, title and author and handles empty results', () => {
  const el = id => window.document.getElementById(id);
  run("switchView('catalog','Interview prep')");
  assert.equal(el('full-shelf').hidden,true);
  el('filter').value='guiDE';
  run('applyFilters()');
  assert.equal(el('no-results').hidden,true);
  el('filter').value='xyz';
  run('applyFilters()');
  assert.equal(el('no-results').hidden,false);
  run("switchView('catalog','Full books')");
  el('filter').value='a';
  run('applyFilters()');
  assert.equal(el('full-shelf').hidden,false);
  el('layout').click();
  assert.ok(el('catalog-view').classList.contains('is-list'));
  el('layout').click();
  run("switchView('home')");
});

test('saved view unifies notes and bookmarks, preserving text safely', () => {
  run(`setMarks('test-book',{bookmarks:[{anchor:'intro',at:10}],notes:{intro:{at:11,text:'<em>keep</em>'}}}); switchView('saved')`);
  const el=window.document.getElementById('saved-items');
  assert.equal(el.children.length,2);
  assert.match(el.firstChild.textContent,/<em>keep/);
  assert.equal(el.querySelector('em'),null);
  run("switchView('home')");
});

test('cleanup keeps the active PDF, text, and unrelated cache paths', async () => {
  const removed=[];
  const urls=['book.json','pages.bin','old.bin'].map(name=>'https://example.test/data/books/'+name);
  urls.push('https://example.test/elsewhere/data/books/unrelated.bin');
  window.caches={open:async name=>({
    keys:async()=>urls.map(url=>({url})),
    delete:async req=>removed.push(req.url)
  })};
  run("library={books:[{id:'pdf',title:'Test',src:'data/books/book.json',pdf:'data/books/pages.bin'}]}");
  await run('pruneBookCache()');
  assert.deepEqual(removed,[urls[2]]);
  delete window.caches;
});

test('PDF progress drives resume without overwriting text position', () => {
  run(`saveJson(POS_KEY,{pdf:{page:4,total:20,at:1}});
       saveJson(PDF_MODE_KEY,{pdf:true});
       saveJson('lib_pdf_progress_v1',{pdf:{page:9,total:20,pdf:true,at:10}}); renderContinue()`);
  assert.match(window.document.getElementById('continue-reading').textContent,/Page 10 of 20/);
  assert.equal(get("getPosition('pdf').page"),4);
  run("saveJson(PDF_MODE_KEY,{}); renderContinue()");
  assert.doesNotMatch(window.document.getElementById('continue-reading').textContent,/Original PDF/);
});

test('logout forgets the in-memory key', async () => {
  window.document.getElementById('logout-btn').click();
  await waitFor(() => get('libraryKey') === null, 'key cleared');
});

(async () => {
  for (const [name, fn] of TESTS) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failures++;
      console.error(`  ✗ ${name}\n      ${err.message}`);
    }
  }
  console.log('');
  if (failures > 0) {
    console.error(`${failures} test(s) failed\n`);
    process.exit(1);
  }
  console.log('all reader integration tests passed\n');
  process.exit(0);
})();
