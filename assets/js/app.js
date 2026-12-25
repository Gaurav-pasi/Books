/* ============================================================
   Private Library — Client-side AES-256-GCM decryption + book reader
   ============================================================ */

const subtle = window.crypto.subtle;

// ------------------------------------------------------------
// Key persistence
//
// The password is NEVER stored. We derive a non-extractable AES CryptoKey and
// persist the key object itself in IndexedDB — CryptoKey is structured-
// cloneable, so it survives a browser restart while staying unreadable to any
// script (including anything that might get injected). This is both safer than
// the old sessionStorage-password approach and less friction: unlock once per
// device instead of once per tab.
// ------------------------------------------------------------
const IDB_NAME = 'private-library';
const IDB_STORE = 'keys';
const IDB_KEY_ID = 'library-key-v1';

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(id, value) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, id);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* non-fatal: user just re-enters the password next time */
  }
}

async function idbGet(id) {
  try {
    const db = await idbOpen();
    const value = await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return value;
  } catch {
    return undefined;
  }
}

async function idbDelete(id) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {}
}

// ------------------------------------------------------------
// Crypto helpers
// ------------------------------------------------------------
function b64ToBuf(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}

async function deriveKey(password, salt, iterations, hash) {
  const km = await subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash },
    km,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// Distinguishes "couldn't fetch the library" from "password was wrong" so the
// UI can stop blaming the password for network failures.
class LibraryLoadError extends Error {}

async function fetchLibraryMeta() {
  // version.json is tiny and always fetched fresh; the large encrypted blob is
  // content-addressed via ?v=<hash>, so the browser caches it until it changes.
  let version = '';
  try {
    const vres = await fetch('data/version.json', { cache: 'no-store' });
    if (vres.ok) version = (await vres.json()).hash || '';
  } catch {
    /* fall through to a cache-busted fetch */
  }

  let res;
  try {
    res = version
      ? await fetch(`data/library.json?v=${encodeURIComponent(version)}`)
      : await fetch(`data/library.json?ts=${Date.now()}`, { cache: 'no-store' });
  } catch {
    throw new LibraryLoadError('Network error');
  }
  if (!res.ok) throw new LibraryLoadError('Library file missing');
  return await res.json();
}

async function decryptWithKey(key, meta) {
  const iv = b64ToBuf(meta.library.iv);
  const ct = b64ToBuf(meta.library.data);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

// Unlock by typing the password. On success the derived (non-extractable) key
// is persisted so later visits skip this step; the password itself is discarded.
async function unlockWithPassword(password) {
  const meta = await fetchLibraryMeta();
  const key = await deriveKey(
    password,
    b64ToBuf(meta.salt),
    meta.iterations,
    meta.hash || 'SHA-256'
  );
  const lib = await decryptWithKey(key, meta);
  libraryKey = key;
  // Store the salt too: a rebuild generates a fresh salt, which invalidates
  // any previously derived key.
  await idbSet(IDB_KEY_ID, { key, salt: meta.salt });
  return lib;
}

// Unlock from the stored key. Returns null when there's nothing usable.
async function unlockWithStoredKey() {
  const stored = await idbGet(IDB_KEY_ID);
  if (!stored || !stored.key) return null;
  const meta = await fetchLibraryMeta();
  if (stored.salt !== meta.salt) {
    await idbDelete(IDB_KEY_ID); // library was rebuilt — key no longer applies
    return null;
  }
  const lib = await decryptWithKey(stored.key, meta);
  libraryKey = stored.key;
  return lib;
}

// ------------------------------------------------------------
// State
// ------------------------------------------------------------
let library = null;
// The non-extractable AES key, kept in memory after unlock so full books
// (separate encrypted files) can be decrypted when opened.
let libraryKey = null;
let pageFlip = null;
let currentBook = null;
// Maps heading id (e.g. "1-the-bedrock--why-most-men-drift") → flipbook page index.
// Rebuilt on every (re)init of the flipbook because pagination is device-dependent.
let headingIdMap = {};
// Inverse lookup: flipbook page index → first element id on that page. Used to
// record a reflow-proof reading position.
let pageAnchors = [];
// anchor id → { text, level } for every heading, in document order. Drives the
// contents list and gives bookmarks/notes a human-readable label.
let anchorLabels = {};
let anchorOrder = [];
// flipbook page index -> chapter (h1) title, for the header and progress.
let chapterAt = [];

// ------------------------------------------------------------
// DOM refs
// ------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const loginScreen = $('login-screen');
const libraryScreen = $('library-screen');
const readerScreen = $('reader-screen');
const loginForm = $('login-form');
const passwordInput = $('password');
const unlockBtn = $('unlock-btn');
const loginError = $('login-error');
const bookGrid = $('book-grid');
const libraryCount = $('library-count');
const logoutBtn = $('logout-btn');
const readerTitle = $('reader-title');
const flipbookEl = $('flipbook');
const pageIndicator = $('page-indicator');
const pageSlider = $('page-slider');
const prevBtn = $('prev-page');
const nextBtn = $('next-page');
const backBtn = $('back-to-library');
const loadingOverlay = $('loading-overlay');
const loadingText = $('loading-text');
const fontSmaller = $('font-smaller');
const fontLarger = $('font-larger');
const bookmarkBtn = $('bookmark-btn');
const panelBtn = $('panel-btn');
const panelClose = $('panel-close');
const panelBackdrop = $('panel-backdrop');
const sidePanel = $('side-panel');
const tabContents = $('tab-contents');
const tabMarks = $('tab-marks');
const tabSearch = $('tab-search');
const marksList = $('marks-list');
const noteText = $('note-text');
const noteSave = $('note-save');
const noteDelete = $('note-delete');
const noteSectionLabel = $('note-section-label');
const searchInput = $('search-input');
const searchResults = $('search-results');
const themeBtn = $('theme-btn');
const fullscreenBtn = $('fullscreen-btn');
const readerChapter = $('reader-chapter');
const settingsBtn = $('settings-btn');
const settingsPop = $('settings-pop');
const fontSizeOut = $('font-size-out');
const progressPct = $('progress-pct');
const readProgressBar = $('read-progress-bar');
const toastEl = $('toast');
const continueEl = $('continue-reading');
const deviceGrid = $('device-grid');
const fullGrid = $('full-grid');
const extraShelves = $('extra-shelves');
const fullShelf = $('full-shelf');
const deviceEmpty = $('device-empty');
const deviceShelf = $('device-shelf');
const epubInput = $('epub-input');

// ------------------------------------------------------------
// Reading preferences + saved position (localStorage, per device)
// ------------------------------------------------------------
const PREFS_KEY = 'lib_prefs_v1';
const POS_KEY = 'lib_positions_v1';
const FONT_STEPS = [0.85, 0.925, 1, 1.1, 1.22, 1.35, 1.5];
const DEFAULT_FONT_STEP = 2; // 1.0×

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

const prefs = loadJson(PREFS_KEY, {});
if (typeof prefs.fontStep !== 'number' || !FONT_STEPS[prefs.fontStep]) {
  prefs.fontStep = DEFAULT_FONT_STEP;
}

function applyFontScale() {
  document.documentElement.style.setProperty(
    '--reader-font-scale',
    String(FONT_STEPS[prefs.fontStep])
  );
  if (fontSmaller) fontSmaller.disabled = prefs.fontStep === 0;
  if (fontLarger) fontLarger.disabled = prefs.fontStep === FONT_STEPS.length - 1;
  if (fontSizeOut) fontSizeOut.textContent = Math.round(FONT_STEPS[prefs.fontStep] * 100) + '%';
}

const PAGE_THEMES = ['day', 'sepia', 'night'];
if (!PAGE_THEMES.includes(prefs.pageTheme)) prefs.pageTheme = 'day';
const LINE_HEIGHTS = { compact: 1.55, normal: 1.72, relaxed: 1.9 };
if (!LINE_HEIGHTS[prefs.lineHeight]) prefs.lineHeight = 'normal';

function applyPageTheme() {
  const theme = prefs.pageTheme;
  document.documentElement.setAttribute('data-page-theme', theme);
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.content = theme === 'night' ? '#17201e' : theme === 'sepia' ? '#f5ead4' : '#faf8f2';
  if (themeBtn) themeBtn.textContent = theme === 'night' ? 'Use light pages' : 'Use night pages';
  document.querySelectorAll('.swatch').forEach((b) =>
    b.setAttribute('aria-checked', String(b.dataset.theme === theme))
  );
}

function applyLineHeight() {
  document.documentElement.style.setProperty('--reader-lh', String(LINE_HEIGHTS[prefs.lineHeight]));
  document.querySelectorAll('[data-lh]').forEach((b) =>
    b.setAttribute('aria-checked', String(b.dataset.lh === prefs.lineHeight))
  );
}

// Brief confirmation for actions with no other visible result.
let toastTimer;
function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  toastEl.classList.remove('is-out');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add('is-out');
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 250);
  }, 1600);
}

// ------------------------------------------------------------
// Bookmarks + notes
//
// Everything is anchored to a heading id rather than a page number: page
// indices move whenever the book re-paginates (font size, rotation, a bigger
// screen), but heading ids are stable for the life of the text.
// ------------------------------------------------------------
const MARKS_KEY = 'lib_marks_v1';

function getMarks(bookId) {
  const all = loadJson(MARKS_KEY, {});
  const entry = all[bookId] || {};
  return { bookmarks: entry.bookmarks || [], notes: entry.notes || {} };
}
function setMarks(bookId, marks) {
  const all = loadJson(MARKS_KEY, {});
  all[bookId] = marks;
  saveJson(MARKS_KEY, all);
}

// Position is stored as {page, anchor}. Pagination depends on device size and
// font scale, so the raw page index is only a fallback — the anchor (id of the
// first element on that page) is what actually survives a reflow.
function savePosition(bookId, pageIndex, total) {
  if (!bookId) return;
  const all = loadJson(POS_KEY, {});
  const prev = all[bookId] || {};
  all[bookId] = {
    page: pageIndex,
    anchor: pageAnchors[pageIndex] || null,
    total: total || prev.total || 0,
    at: Date.now(),
  };
  saveJson(POS_KEY, all);
}
function getPosition(bookId) {
  return loadJson(POS_KEY, {})[bookId] || null;
}

// ------------------------------------------------------------
// Screen routing
// ------------------------------------------------------------
function showScreen(name) {
  loginScreen.hidden = name !== 'login';
  libraryScreen.hidden = name !== 'library';
  readerScreen.hidden = name !== 'reader';
}

function showLoading(text = 'Decrypting…') {
  document.querySelectorAll('.screen').forEach(el=>el.inert=true);
  loadingText.textContent = text;
  loadingOverlay.hidden = false;
}
function hideLoading() {
  document.querySelectorAll('.screen').forEach(el=>el.inert=false);
  loadingOverlay.hidden = true;
}

// ------------------------------------------------------------
// Login flow
// ------------------------------------------------------------
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pwd = passwordInput.value;
  if (!pwd) return;

  revealKey(false);
  unlockBtn.disabled = true;
  unlockBtn.textContent = 'Unlocking…';
  loginError.textContent = '';
  showLoading('Decrypting library…');

  try {
    library = await unlockWithPassword(pwd);
    passwordInput.value = '';
    renderLibrary();
    showScreen('library');
  } catch (err) {
    loginError.textContent =
      err instanceof LibraryLoadError
        ? 'Could not load the library file. Check your connection and try again.'
        : 'That key didn’t work. Try again.';
    passwordInput.select();
  } finally {
    unlockBtn.disabled = false;
    unlockBtn.textContent = 'Unlock library';
    hideLoading();
  }
});

// Auto-unlock using the stored key, if this device has one.
async function tryAutoUnlock() {
  const stored = await idbGet(IDB_KEY_ID);
  if (!stored || !stored.key) return;

  showLoading('Decrypting library…');
  try {
    const lib = await unlockWithStoredKey();
    if (!lib) return;
    library = lib;
    renderLibrary();
    showScreen('library');
  } catch {
    await idbDelete(IDB_KEY_ID);
  } finally {
    hideLoading();
  }
}

// ------------------------------------------------------------
// Library rendering
// ------------------------------------------------------------
// Reading progress, if this book has been opened before. Page counts are
// device-dependent, so the stored total is only a rough guide — good enough
// to show "you're part way in", which is what pulls you back.
function readingHistory() {
  const positions=loadJson(POS_KEY,{});
  const modes=loadJson('lib_pdfmode_v1',{});
  for (const [id,pos] of Object.entries(loadJson('lib_pdf_progress_v1',{}))) {
    if (modes[id]) positions[id]=pos;
  }
  return positions;
}
function bookProgress(book) {
  const pos = (shelfHistory || readingHistory())[book.id];
  return pos && pos.total > 1
    ? (pos.page >= pos.total-1 ? 100 : pos.page ? Math.min(99,Math.max(1,Math.round((pos.page/(pos.total-1))*100))) : 0)
    : 0;
}

// Rough reading time at ~200 words a minute (Hinglish reads a bit slower than
// English prose). Cached on the book — it never changes within a build.
function readingMinutes(book) {
  if (book._minutes == null) {
    const words = book.words || (book.html || '').replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
    book._minutes = Math.max(1, Math.round(words / 200));
  }
  return book._minutes;
}
function formatDuration(min) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Chapter title around a stored anchor, read from the book HTML so it works
// without paginating the book first.
function chapterNameForAnchor(book, anchor) {
  const html = book.html || '';
  const at = anchor ? html.indexOf(`id="${anchor}"`) : -1;
  if (at < 0) return '';
  let name = '';
  const re = /<h1[^>]*>([\s\S]*?)<\/h1>/g;
  let m;
  while ((m = re.exec(html)) && m.index <= at) name = m[1];
  const tmp = document.createElement('template'); // inert: never loads or runs anything
  tmp.innerHTML = name;
  return (tmp.content.textContent || '').replace(/\s+/g, ' ').trim();
}

// The library has three destinations. Keep search and shelf state when returning from a book.
const drawings = {
  download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  reading:'M12 6C9 4 6 3 2 4v15c4-1 7 0 10 2 3-2 6-3 10-2V4c-4-1-7 0-10 2v15',
  shelf:'M3 4h4v16H3zM10 4v16M13 5l4-1 4 15-4 1z',
  bookmark:'M6 4q0-1 1-1h10q1 0 1 1v17l-6-4-6 4Z',
  key:'M13 11a5 5 0 1 0-1-4L2 17v4h4v-3h3v-3zM17 7h.1',
  lock:'M7 10V7a5 5 0 0 1 10 0v3M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM12 15v2',
  plus:'M5 12h14M12 5v14', close:'M6 6l12 12M6 18 18 6',
  next:'M9 5l7 7-7 7',back:'M15 5l-7 7 7 7',
  arrow:'M4 12h16M13 5l7 7-7 7',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM15 15l6 6',
  list:'M4 5h1m4 0h12M4 12h1m4 0h12M4 19h1m4 0h12',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  expand:'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
  shrink:'M4 9h5V4M15 4v5h5M4 15h5v5M15 20v-5h5',
  eye:'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  hide:'M3 3l18 18M7 7q-3 2-5 5 5 8 14 6M10 5q7-1 12 7l-2 3',
  note:'M14 5H5v16h15v-9M10 15l1-4 9-9 3 3-9 9z',
};
function icon(name) {
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${drawings[name]}"/></svg>`;
}
document.querySelectorAll('[data-icon]').forEach(el => el.innerHTML = icon(el.dataset.icon));
function revealKey(on) {
  passwordInput.type = on ? 'text' : 'password';
  $('reveal').innerHTML = icon(on ? 'hide' : 'eye');
  $('reveal').setAttribute('aria-label', on ? 'Hide key' : 'Show key');
}
$('reveal').onclick = () => revealKey(passwordInput.type === 'password');
$('import-btn').onclick = () => $('import-sheet').showModal();
$('import-close').onclick = () => $('import-sheet').close();
$('pick-file').onclick = () => { $('import-sheet').close(); epubInput.click(); };

// Original two-colour jackets. The title always has a separate, unclipped list view.
const inks = [
  ['#1d4743','#ffe9bd','#ec9058'], ['#b6492f','#fff1cc','#ffb464'],
  ['#edcd91','#402b23','#a43f2a'], ['#343958','#f9e9d6','#b6b5db'],
  ['#712f3b','#ffebc9','#ed967c'], ['#b9c8ab','#172e25','#386655'],
  ['#263f5d','#ffe7be','#edaa54'], ['#784627','#fff0c8','#f3a759']
];
function designFor(book) {
  const i = allBooks().findIndex(b => b.id === book.id);
  return i < 0 ? 0 : i;
}
function jacketStyle(i) {
  const [cover, type, accent] = inks[i % inks.length];
  return `--cover:${cover};--type:${type};--foil:${accent}`;
}
function engraving(i) {
  const repeat = (n, f) => Array.from({length:n}, (_,k)=>f(k)).join('');
  let art;
  switch(i % 6) {
    case 0: // classical column
      art = `<path d="M20 15h60M23 19h54M28 34h44M32 38h36M30 76h40M26 80h48" stroke-width="2"/>
        <path d="M38 28c0-10-21-10-15 1 4 7 14 0 8-3M62 28c0-10 21-10 15 1-4 7-14 0-8-3M34 23h32M38 28h24"/>
        ${repeat(7,k=>`<path d="M${35+k*5} 40v34"/>`)}`;
      break;
    case 1: // rising sun
      art = `<circle cx="50" cy="44" r="16" fill="var(--type)" stroke="none"/>${repeat(37,k=>`<path d="M50 23V${k%2?10:3}" transform="rotate(${k*5-90} 50 44)"/>`)}
        <path d="M4 45h92v22H4z" fill="var(--cover)" stroke="none"/>${repeat(8,k=>`<path d="M${6+k*5} ${45+k*5}h${88-10*k}" stroke-width="2"/>`)}`;
      break;
    case 2: art = repeat(12,k=>`<ellipse cx="50" cy="44" rx="17" ry="40" transform="rotate(${15*k} 50 44)"/>`); break;
    case 3: art = repeat(11,k=>`<path d="M${10+3*k} 80V42a${40-3*k} ${40-3*k} 0 0 1 ${80-6*k} 0v38"/>`); break;
    case 4: art = repeat(18,k=>`<path d="M5 ${25+k*3}Q30 ${k*3-12} 50 ${25+k*3}T95 ${25+k*3}"/>`);break;
    default: art = repeat(10,k=>`<rect x="20" y="14" width="60" height="60" transform="rotate(${k*9} 50 44)"/>`);
  }
  return `<svg class="engraving" aria-hidden="true" viewBox="0 0 100 88" fill="none" stroke="var(--foil)" stroke-width="1.3">${art}</svg>`;
}
function coverArt(book) {
  const i=designFor(book);
  // Never bundle private titles with the public artwork.
  const index=library?.books.filter(b=>b.kind!=='full').findIndex(b=>b.id===book.id) ?? -1;
  if(index<0 || index>8) {
    const full=library?.books.filter(b=>b.kind==='full' && (!b.shelf || b.shelf==='Full books')).findIndex(b=>b.id===book.id) ?? -1;
    if(full<0 || full>=16) return engraving(i);
    const offsets=[0.9,33.65,66.35,99.1];
    return `<span aria-hidden="true" class="illustration collection" style="background-position:${offsets[full%4]}% ${offsets[Math.floor(full/4)]}%"></span>`;
  }
  return `<span aria-hidden="true" class="illustration" style="background-position:${[0.8,50,99.2][index%3]}% ${[0.8,50,99.2][Math.floor(index/3)]}%"></span>`;
}
function bookCard(book, preview=false) {
  const card = document.createElement('div');
  card.className = 'book-card' + (book.local ? ' is-local' : '');
  const i=designFor(book), pct=bookProgress(book);
  const meta = pct >= 100 ? 'Finished' : pct > 0 ? `${pct}% read` : formatDuration(readingMinutes(book));
  const title = escapeHtml(book.title);
  const length = book.title.length;
  const subtitle = book.subtitle || book.author || '';
  card.innerHTML = `<button class="open-book" type="button" aria-label="Open ${title}" title="${title}">
    <span class="jacket" style="${jacketStyle(i)}">
      <span class="jacket-title" style="--size:${length>45?9:length>23?11.5:length>12?14:16}cqi">${title}</span>
      ${coverArt(book)}
    </span>
    <span class="details"><strong>${title}</strong><span>${escapeHtml(subtitle)}</span>
      <small>${pct>0?'<i></i>':''}${meta}</small>
    </span>
    </button>`;
  card.querySelector('.open-book').onclick = () => openBook(book);
  if (book.local && !preview) addRemoveControl(card,book);
  if (book.src) card.dataset.src=book.src;
  if (!preview) card.dataset.match = [book.title,book.author,book.subtitle].join(' ').toLowerCase();
  return card;
}

let view='home', filterShelf='', listMode=loadJson('lib_list_v1',false);
const navTitles = {home:'Reading Room',catalog:'Library',saved:'Saved'};
const scroller = $('library-body');
function switchView(next, shelf='') {
  view=next;
  $('view-title').textContent=navTitles[view];
  for(const key of Object.keys(navTitles)) $(key+'-view').hidden = key!==view;
  document.querySelectorAll('[data-view]').forEach(b=>{
    if(b.dataset.view===view) b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  });
  if(view==='catalog') {
    filterShelf=shelf;
    $('filter').value='';
    applyFilters();
  }
  if(view==='saved') renderSaved();
  scroller.scrollTop=0;
}
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>switchView(b.dataset.view));
function updateLayout() {
  $('catalog-view').classList.toggle('is-list',listMode);
  $('layout').innerHTML = icon(listMode?'grid':'list');
  $('layout').setAttribute('aria-label',listMode?'Show covers':'Show list');
}
$('layout').onclick=()=>{
  listMode=!listMode;
  saveJson('lib_list_v1',listMode);
  updateLayout();
  scroller.scrollTop=0;
};
function applyFilters() {
  const q=$('filter').value.trim().toLowerCase();
  let count=0;
  for (const grid of $('catalog-view').querySelectorAll('.book-grid')) {
    const section=grid.parentElement;
    const label=section.querySelector('h2').textContent;
    const active=!filterShelf || filterShelf===label;
    let hits=0;
    for (const card of grid.children) {
      card.hidden=!card.dataset.match.includes(q);
      if (!card.hidden) hits++;
    }
    section.hidden=!active || (!hits && !(section===deviceShelf && !q && filterShelf===label));
    if(active) count+=hits;
  }
  for(const b of $('filters').children) b.setAttribute('aria-pressed',String(b.dataset.name===filterShelf));
  const activeChip=$('filters').querySelector('[aria-pressed="true"]');
  if (activeChip && !activeChip.offsetParent?.hidden) {
    const bar=$('filters');
    if(activeChip.offsetLeft<bar.scrollLeft || activeChip.offsetLeft+activeChip.offsetWidth>bar.scrollLeft+bar.clientWidth)
      bar.scrollLeft=Math.max(0,activeChip.offsetLeft-20);
  }
  $('no-results').hidden=!!count || !deviceShelf.hidden;
  const full=library.books.filter(b=>b.kind==='full').length;
  libraryCount.textContent=`${count} book${count===1?'':'s'}` + (!q && !filterShelf && full ? ` · ${full} full book${full===1?'':'s'}` : '');
}
$('filter').oninput=()=>{applyFilters(); scroller.scrollTop=0;};
// Check the existing ciphertext cache, without downloading a single book.
async function refreshDownloads() {
  if (!('caches' in window)) return;
  try {
    const cache=await caches.open('library-data-v1');
    const hits=new Set((await cache.keys()).map(r=>r.url));
    for(const card of libraryScreen.querySelectorAll('[data-src]')) {
      const ready=hits.has(new URL(card.dataset.src,location.href).href);
      const target=card.querySelector('small');
      if(!target || !ready || target.querySelector('svg')) continue;
      target.insertAdjacentHTML('beforeend',icon('download'));
      target.title='Text available offline';
      card.querySelector('button').setAttribute('aria-description','Text available offline');
    }
  } catch { /* Reading stays available when the browser blocks cache access. */ }
}
function renderShelves() {
  const groups=new Map([['Your shelf',[]]]);
  for(const book of library.books){
    const label=book.kind==='full' ? book.shelf || 'Full books' : 'Your shelf';
    if(!groups.has(label)) groups.set(label,[]);
    groups.get(label).push(book);
  }
  groups.set('On this device',localBooks);
  const rows=$('home-rows'), filters=$('filters');
  rows.replaceChildren(); filters.replaceChildren();
  const options=['', ...Array.from(groups.keys()).filter(k=>groups.get(k).length || k==='On this device')];
  if (!options.includes(filterShelf)) filterShelf='';
  for (const label of options) {
    const chip=document.createElement('button');
    chip.dataset.name=label;
    chip.textContent=label||'All';
    chip.onclick=()=>{filterShelf=label;applyFilters();scroller.scrollTop=0;};
    filters.append(chip);
    const books=groups.get(label);
    if(!books?.length) continue;
    const row=document.createElement('section');
    row.innerHTML=`<div class="row-title"><h2>${escapeHtml(label)}</h2><button>See all ${icon('next')}</button></div><div class="rail"></div>`;
    row.querySelector('button').onclick=()=>switchView('catalog',label);
    const rail=row.querySelector('.rail');
    books.slice(0,8).forEach(book=>rail.append(bookCard(book,true)));
    rows.append(row);
  }
  updateLayout();
  applyFilters();
  if(view==='saved') renderSaved();
}
function renderContinue() {
  const books=allBooks();
  continueEl.hidden=!books.length;
  if(!books.length) return;
  const history=shelfHistory || readingHistory();
  const recent=books.filter(b=>history[b.id]?.page>0 && bookProgress(b)<100)
    .sort((a,b)=>(history[b.id].at || 0)-(history[a.id].at || 0))[0];
  const day=new Date();
  const pool=books.filter(b=>!b.src && !b.local && !history[b.id]?.page);
  const book=recent || pool[Math.floor(Date.UTC(day.getFullYear(),day.getMonth(),day.getDate())/86400000)%pool.length] || books[0];
  const pct=bookProgress(book);
  let chapter=recent && !history[book.id].pdf ? chapterNameForAnchor(book,history[book.id].anchor) : '';
  if (chapter && chapter.toLowerCase()===book.title.toLowerCase()) chapter='';
  if (recent && history[book.id].pdf) chapter=`Original PDF · Page ${history[book.id].page+1} of ${history[book.id].total}`;
  const meta=recent ? `${pct}% read${history[book.id].pdf?'':' · '+formatDuration(Math.max(1,Math.round(readingMinutes(book)*(1-pct/100))))+' left'}` : formatDuration(readingMinutes(book))+' read';
  continueEl.innerHTML=`<button class="feature">
    <span class="print"></span>
    <span class="feature-body">
      <span class="eyebrow">${recent?'Continue reading':'Today’s pick'}</span>
      <strong>${escapeHtml(book.title)}</strong>
      <span class="hint">${escapeHtml(chapter || book.subtitle || book.author || '')}</span>
      <span class="feature-foot">${recent?'Resume':'Start reading'} ${icon('arrow')}<small>${meta}</small></span>
      ${recent?`<span class="meter"><span style="width:${pct}%"></span></span>`:''}
    </span></button>`;
  continueEl.firstElementChild.onclick=()=>openBook(book);
}
function renderSaved() {
  const root=$('saved-items');
  root.replaceChildren();
  const entries=[];
  for (const book of allBooks()) {
    const marks=getMarks(book.id);
    for (const mark of marks.bookmarks) entries.push({book,...mark});
    for (const [anchor,note] of Object.entries(marks.notes)) entries.push({book,anchor,...note});
  }
  if (!entries.length) {
    root.innerHTML=`<div class="blank">${icon('bookmark')}<h2>Keep your place</h2><p>Tap the bookmark in a book or write a note in Marks. Both will appear here.</p><button class="primary">Browse library</button></div>`;
    root.querySelector('button').onclick=()=>switchView('catalog');
  }
  for(const {book,anchor,text,at} of entries.sort((a,b)=>b.at-a.at)) {
    const btn=document.createElement('button');
    const heading=chapterNameForAnchor(book,anchor);
    const label=heading?.toLowerCase()===book.title.toLowerCase()
      ? 'Opening section' : heading || anchor.replace(/[-_]/g,' ');
    btn.className='saved-item';
    btn.innerHTML=`${icon(text?'note':'bookmark')}<span><small>${text?'Note':'Bookmark'} · ${new Date(at).toLocaleDateString(undefined,{day:'numeric',month:'short'})}</small><strong>${escapeHtml(book.title)}</strong><span>${escapeHtml(text||label)}</span></span>${icon('next')}`;
    btn.onclick=()=>openAtSection(book,anchor);
    root.append(btn);
  }
}
async function openAtSection(book,anchor) {
  if(!await ensureBookHtml(book)) return;
  if(hasPdfView() && pdfRemembered(book)) rememberPdfMode(book,false);
  await openBook(book);
  if (currentBook!==book || !pageFlip || readerScreen.hidden) return;
  if (typeof headingIdMap[anchor]!=='number') {showToast('Section unavailable. Opening your last page.'); return;}
  pageFlip.turnToPage(headingIdMap[anchor]);
  const page=headingIdMap[anchor], total=pageFlip.getPageCount();
  pageSlider.value=page;
  updatePageIndicator(page,total);
  updateBookmarkButton();
  savePosition(book.id,page,total);
}



// Each rebuild that changes a book gives it a new file name, so old cached
// ciphertext would pile up on the phone forever. Once per unlock, drop cached
// book files the current library no longer points to.
let prunedFor = null;
async function pruneBookCache() {
  if (!library || prunedFor === library || !('caches' in window)) return;
  prunedFor = library;
  try {
    const keep = new Set(library.books.flatMap(book => [book.src,book.pdf])
      .filter(Boolean).map(url => new URL(url,location.href).href));
    const prefix = new URL('data/books/',location.href).href;
    const cache = await caches.open('library-data-v1');
    for (const req of await cache.keys()) {
      if (req.url.startsWith(prefix) && !keep.has(req.url)) await cache.delete(req);
    }
  } catch {
    /* cache cleanup is best-effort */
  }
}

let shelfHistory;
function renderLibrary() {
  shelfHistory=readingHistory();
  if (!localLoaded) loadLocalBooks();
  pruneBookCache();
  renderContinue();
  bookGrid.innerHTML = '';
  const fullBooks = library.books.filter((b) => b.kind === 'full');
  for (const book of library.books) if (book.kind !== 'full') bookGrid.appendChild(bookCard(book));
  // Full books go on the shelf named in their metadata ("Full books" by
  // default); any other name ("Interview prep") gets its own shelf.
  const shelves = new Map();
  for (const book of fullBooks) {
    const name = book.shelf || 'Full books';
    if (!shelves.has(name)) shelves.set(name, []);
    shelves.get(name).push(book);
  }
  if (fullGrid) {
    fullGrid.innerHTML = '';
    for (const book of shelves.get('Full books') || []) fullGrid.appendChild(bookCard(book));
    fullShelf.hidden = !shelves.has('Full books');
  }
  if (extraShelves) {
    extraShelves.innerHTML = '';
    let i = 0;
    for (const [name, books] of shelves) {
      if (name === 'Full books') continue;
      const sec = document.createElement('section');
      sec.className = 'full-shelf';
      const h = document.createElement('h2');
      h.className = 'shelf-title';
      h.id = `extra-shelf-${i++}`;
      h.textContent = name;
      const grid = document.createElement('div');
      grid.className = 'book-grid';
      grid.setAttribute('aria-labelledby', h.id);
      for (const book of books) grid.appendChild(bookCard(book));
      sec.append(h, grid);
      extraShelves.appendChild(sec);
    }
  }
  if (deviceGrid) {
    deviceGrid.innerHTML = '';
    for (const book of localBooks) deviceGrid.appendChild(bookCard(book));
    if (deviceEmpty) deviceEmpty.hidden = localBooks.length > 0;
    // With no device-only books the section shrinks to one small link.
    if (deviceShelf) deviceShelf.classList.toggle('is-empty', localBooks.length === 0);
  }
  renderShelves();
  shelfHistory=null;
  refreshDownloads();
}

// ------------------------------------------------------------
// On-device EPUBs (assets/js/epub.js). Stored in this browser only — never
// uploaded, never part of the encrypted library or either repo.
// ------------------------------------------------------------
let localBooks = [];
let localLoaded = false;
const allBooks = () => (library ? library.books.concat(localBooks) : localBooks.slice());

async function loadLocalBooks() {
  localLoaded = true;
  if (!window.LocalBooks) return;
  localBooks = await window.LocalBooks.list();
  if (library && !libraryScreen.hidden) renderLibrary();
}

// Two-step remove inside the card — no blocking browser dialog.
function addRemoveControl(card, book) {
  const box = document.createElement('div');
  box.className = 'local-remove';
  box.innerHTML = '<button type="button" class="local-remove-btn" aria-label="Remove from this device" title="Remove from this device">✕</button>';
  card.appendChild(box);
  box.addEventListener('click', (e) => e.stopPropagation());
  box.addEventListener('keydown', (e) => e.stopPropagation());
  box.querySelector('.local-remove-btn').addEventListener('click', () => {
    box.classList.add('is-confirming');
    box.innerHTML = `
      <p>Remove from this device?</p>
      <div><button type="button" class="lr-yes">Remove</button><button type="button" class="lr-no">Keep</button></div>`;
    box.querySelector('.lr-no').addEventListener('click', () => renderLibrary());
    box.querySelector('.lr-yes').addEventListener('click', async () => {
      try {
        await window.LocalBooks.remove(book.id);
      } catch {
        showToast('Could not remove the book. Try again.');
        return;
      }
      localBooks = localBooks.filter((b) => b.id !== book.id);
      const pos = loadJson(POS_KEY, {}); delete pos[book.id]; saveJson(POS_KEY, pos);
      const marks = loadJson(MARKS_KEY, {}); delete marks[book.id]; saveJson(MARKS_KEY, marks);
      sectionCache.delete(book.id);
      renderLibrary();
      showToast(`Removed “${book.title}” from this device`);
    });
    box.querySelector('.lr-no').focus();
  });
}

if (epubInput) {
  epubInput.addEventListener('change', async () => {
    const file = epubInput.files && epubInput.files[0];
    epubInput.value = '';
    if (!file || !window.LocalBooks) return;
    showLoading('Opening EPUB…');
    try {
      const book = await window.LocalBooks.parseEpub(file);
      await window.LocalBooks.save(book);
      localBooks = localBooks.filter((b) => b.id !== book.id).concat(book);
      sectionCache.delete(book.id);
      renderLibrary();
      switchView('catalog', 'On this device');
      showToast(`Added “${book.title}” to this device`);
    } catch (err) {
      console.error(err);
      showToast(err && err.message ? err.message : 'Could not open that EPUB.');
    } finally {
      hideLoading();
    }
  });
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ------------------------------------------------------------
// Reader
// ------------------------------------------------------------
// Full books live in their own encrypted file (data/books/<hmac>.json) and are
// fetched + decrypted with the library key only when first opened. The service
// worker keeps the ciphertext, so a book opened once also reads offline.
// One download per book even if it's opened twice quickly (double tap).
const bookLoads = new Map();
function ensureBookHtml(book) {
  if (book.html || !book.src) return Promise.resolve(true);
  if (!bookLoads.has(book.id)) {
    bookLoads.set(book.id, loadBookHtml(book).finally(() => bookLoads.delete(book.id)));
  }
  return bookLoads.get(book.id);
}

async function loadBookHtml(book) {
  if (!libraryKey) return false;
  showLoading(`Loading ${book.title}…`);
  try {
    const res = await fetch(book.src);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const enc = await res.json();
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBuf(enc.iv) },
      libraryKey,
      b64ToBuf(enc.data)
    );
    book.html = JSON.parse(new TextDecoder().decode(plain)).html;
    sectionCache.delete(book.id);
    return true;
  } catch (err) {
    console.error(err);
    showToast(navigator.onLine === false
      ? 'Connect to the internet once to download this book.'
      : 'Could not open this book. Try again.');
    return false;
  } finally {
    hideLoading();
  }
}

// A second open of the same book while the first is still loading joins it
// instead of laying the book out twice.
let opening = null;
function openBook(book) {
  if (opening && opening.id === book.id) return opening.promise;
  const promise = openBookNow(book).finally(() => {
    if (opening && opening.promise === promise) opening = null;
  });
  opening = { id: book.id, promise };
  return promise;
}

const hasPdfView = () => typeof enterPdfMode === 'function';

async function openBookNow(book) {
  // Reopen in the view used last time; the PDF view doesn't need the text.
  const wantPdf = hasPdfView() && pdfRemembered(book) && !!libraryKey;
  if (!wantPdf && !(await ensureBookHtml(book))) return;
  if (hasPdfView()) exitPdfMode(true);
  currentBook = book;
  readerTitle.textContent = book.title;
  showScreen('reader');
  if (hasPdfView()) updatePdfButton(book);
  if (wantPdf) {
    if (pageFlip) { try { pageFlip.destroy(); } catch {} pageFlip = null; }
    if (await enterPdfMode(book)) return;
    // PDF unavailable (offline, not downloaded yet): fall back to the text.
    if (!(await ensureBookHtml(book))) { showScreen('library'); return; }
    updatePdfButton(book);
  }
  // Layout can take a moment on a large book: show the loader and let it paint.
  const session = readerSession;
  showLoading('Preparing pages…');
  await nextPaint();
  if (session !== readerSession) return; // left the reader before layout began
  try {
    await initFlipbook(book, getPosition(book.id));
  } catch (err) {
    console.error(err);
    readerTitle.textContent = book.title;
    flipbookEl && (flipbookEl.innerHTML = '');
    alert('Could not open this book. Try reloading the page.');
    showScreen('library');
  } finally {
    hideLoading();
  }
}

// Resolves after the browser has had a chance to paint.
function nextPaint() {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))
  );
}

// Re-lay-out the current book (font-size change, resize, orientation) while
// holding the reader's place. Capture `restoreTo` before calling.
async function repaginate(restoreTo) {
  if (!currentBook) return;
  showLoading('Preparing pages…');
  await nextPaint();
  if (readerScreen.hidden || !currentBook || (hasPdfView() && isPdfMode())) { hideLoading(); return; }
  const gen = layoutGen + 1;
  try {
    await initFlipbook(currentBook, restoreTo);
  } catch (err) {
    console.error(err);
  } finally {
    // A newer layout (another resize) may still be running: leave its loader up.
    if (layoutGen === gen) hideLoading();
  }
}

// Snapshot of where the reader currently is, in a form that survives
// re-pagination (font-size change, resize, orientation flip).
function currentAnchorState() {
  if (!pageFlip) return null;
  const page = pageFlip.getCurrentPageIndex();
  return { page, anchor: pageAnchors[page] || null };
}

// Compute target page dimensions based on stage size.
// Pages fill the space they are given rather than holding a fixed 2:3 book
// shape — on a phone that shape wasted a third of the screen. The aspect is
// only clamped at the extremes, and width is capped so lines never get so
// long they are tiring to read on a big monitor.
const PAGE_MAX_W = 680;
function computePageSize(stage) {
  const stageW = Math.max(stage.clientWidth, 260);
  const stageH = Math.max(stage.clientHeight - 4, 150);
  const availW = stageW;
  let pageW, pageH;
  if (isSpread(stage)) {
    pageH = stageH;
    pageW = Math.min(availW / 2, PAGE_MAX_W);
    if (pageW < pageH * 0.55) pageH = pageW / 0.55; // very narrow: keep a book shape
  } else {
    pageH = stageH;
    pageW = Math.min(availW, PAGE_MAX_W);
    if (pageW < pageH * 0.42) pageH = pageW / 0.42;
  }
  return { pageW: Math.floor(pageW), pageH: Math.floor(Math.min(pageH, stageH)) };
}

// Two-page spread once there is room for two comfortably wide pages.
function isSpread(stage) {
  return stage.clientWidth >= 760 && stage.clientHeight >= 480 && stage.clientWidth / Math.max(stage.clientHeight, 1) > 1.05;
}

// paginateHtmlForBox() lives in assets/js/paginate.js (loaded before this
// file) so it can be unit-tested — see scripts/test-paginate.mjs.

// ------------------------------------------------------------
// Layout cache. Laying out a 250k-word book takes seconds (far longer on a
// phone), so the finished pages of big books are kept per device and per
// exact layout (page size, text size, spacing). They're encrypted with the
// library key like everything else stored, so no plain text sits on disk.
// ------------------------------------------------------------
const LAYOUT_CACHE = 'library-layout-v1';
const LAYOUT_VERSION = 4;      // bump when paginate.js output changes
const LAYOUT_MIN_CHARS = 150000;
const LAYOUT_KEEP = 8;         // most recent books kept
let layoutGen = 0;
let readerSession = 0;

// Pages are measured with the real reading fonts. Measuring while a web font
// is still loading uses the fallback font's metrics, and when the real font
// arrives the text no longer fits — lines get cut off at the page bottom.
let fontsLoaded = null;
function readingFontsReady() {
  if (!fontsLoaded) {
    const faces = ['400 1em "Crimson Text"', 'italic 400 1em "Crimson Text"', '700 1em "Crimson Text"',
      '600 1em "Cinzel"', '700 1em "Cinzel"'];
    const load = document.fonts && document.fonts.load
      ? Promise.all(faces.map((f) => document.fonts.load(f).catch(() => null)))
      : Promise.resolve();
    // Never wait forever (offline with an uncached font): fall back after 3 s.
    fontsLoaded = Promise.race([load, new Promise((r) => setTimeout(r, 3000))]);
  }
  return fontsLoaded;
}

function layoutCacheable(book) {
  return !!libraryKey && 'caches' in window && (book.html || '').length >= LAYOUT_MIN_CHARS;
}
async function layoutUrl(book, contentW, contentH) {
  const rs = document.documentElement.style;
  const sig = [LAYOUT_VERSION, book.id, book.html.length, contentW, contentH,
    rs.getPropertyValue('--page-font'), rs.getPropertyValue('--reader-font-scale'),
    rs.getPropertyValue('--reader-lh')].join('|');
  const d = await subtle.digest('SHA-256', new TextEncoder().encode(sig));
  const hex = Array.from(new Uint8Array(d)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  return new URL(`__layout/${encodeURIComponent(book.id)}/${hex}`, location.href).href;
}
async function readLayout(url) {
  try {
    const res = await (await caches.open(LAYOUT_CACHE)).match(url);
    if (!res) return null;
    const enc = await res.json();
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(enc.iv) }, libraryKey, b64ToBuf(enc.data));
    const pages = JSON.parse(new TextDecoder().decode(plain));
    return Array.isArray(pages) && pages.length ? pages : null;
  } catch {
    return null; // stale key, corrupt entry: just lay out again
  }
}
async function writeLayout(url, book, pages) {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, libraryKey, new TextEncoder().encode(JSON.stringify(pages)));
    const b64 = (u8) => {
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const cache = await caches.open(LAYOUT_CACHE);
    const prefix = new URL(`__layout/${encodeURIComponent(book.id)}/`, location.href).href;
    const keys = await cache.keys();
    for (const k of keys) if (k.url.startsWith(prefix)) await cache.delete(k); // one layout per book
    await cache.put(url, new Response(JSON.stringify({ iv: b64(iv), data: b64(new Uint8Array(ct)), at: Date.now() })));
    // Keep only the most recently laid-out books.
    const rest = (await cache.keys()).filter((k) => !k.url.startsWith(prefix));
    if (rest.length >= LAYOUT_KEEP) {
      const dated = await Promise.all(rest.map(async (k) => [k, (await (await cache.match(k)).json()).at || 0]));
      dated.sort((a, b) => a[1] - b[1]);
      for (const [k] of dated.slice(0, rest.length - LAYOUT_KEEP + 1)) await cache.delete(k);
    }
  } catch {
    /* storage full or unavailable: the book still opens, just not cached */
  }
}

async function initFlipbook(book, restoreTo) {
  if (typeof St === 'undefined' || !St.PageFlip) {
    throw new Error('Page-flip library failed to load (assets/vendor/page-flip.browser.js)');
  }
  const gen = ++layoutGen;
  await readingFontsReady();
  if (gen !== layoutGen) return false;
  const stage = document.querySelector('.flipbook-stage');
  const { pageW, pageH } = computePageSize(stage);
  // Type and margins scale with the page, so a big full-screen page gets
  // bigger, easier text instead of the same small text and empty space.
  // ~26 page-widths per em keeps lines around 50–65 characters.
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--page-font', `${Math.min(21, Math.max(18, pageW / 26)).toFixed(2)}px`);
  rootStyle.setProperty('--page-pad-x', `${Math.round(Math.min(56, Math.max(18, pageW * 0.061)))}px`);
  rootStyle.setProperty('--page-pad-y', `${Math.round(Math.min(52, Math.max(10, pageH * 0.029)))}px`);

  // Read padding from CSS by inspecting a temporary .page element
  const sample = document.createElement('div');
  sample.className = 'page';
  sample.style.cssText = `position:fixed;left:-99999px;top:0;width:${pageW}px;height:${pageH}px;visibility:hidden;`;
  const sampleC = document.createElement('div');
  sampleC.className = 'page-content';
  sample.appendChild(sampleC);
  document.body.appendChild(sample);
  const sStyle = getComputedStyle(sample);
  const padTop = parseFloat(sStyle.paddingTop) || 24;
  const padBottom = parseFloat(sStyle.paddingBottom) || 24;
  const padLeft = parseFloat(sStyle.paddingLeft) || 22;
  const padRight = parseFloat(sStyle.paddingRight) || 22;
  sample.remove();

  const contentW = Math.max(pageW - padLeft - padRight, 200);
  const contentH = Math.max(pageH - padTop - padBottom, 110);

  // Paginate in slices (the page stays responsive and the loader shows
  // progress), or reuse this device's cached layout for a big book.
  let pageHtml = null;
  const cacheable = layoutCacheable(book);
  const url = cacheable ? await layoutUrl(book, contentW, contentH) : null;
  if (url) pageHtml = await readLayout(url);
  if (gen !== layoutGen) return false;
  if (!pageHtml) {
    pageHtml = await paginateHtmlForBoxAsync(
      book.html || '', contentW, contentH,
      (p) => { if (gen === layoutGen) loadingText.textContent = `Preparing pages… ${Math.round(p * 100)}%`; },
      () => gen !== layoutGen
    );
    if (!pageHtml || gen !== layoutGen) return false; // superseded by a newer layout
    if (url) writeLayout(url, book, pageHtml); // in the background
  }

  if (pageFlip) {
    try { pageFlip.destroy(); } catch {}
    pageFlip = null;
  }
  let fb = document.getElementById('flipbook');
  if (!fb) {
    fb = document.createElement('div');
    fb.id = 'flipbook';
    fb.className = 'flipbook';
    fb.setAttribute('role', 'document');
    stage.appendChild(fb);
  }
  fb.innerHTML = '';

  // Build page DOM nodes + heading-id → flipbook-page-index map for TOC navigation.
  // Cover sits at flipbook index 0, so content page i lives at index i+1.
  headingIdMap = {};
  pageAnchors = [];
  anchorLabels = {};
  anchorOrder = [];
  chapterAt = [''];
  let chapterNow = '';
  const frag = document.createDocumentFragment();

  const front = document.createElement('div');
  front.className = 'page page-cover page-cover-top';
  front.dataset.density = 'hard';
  // PageFlip resets inline styles on each leaf. Inherit the book inks from its parent.
  fb.style.cssText = jacketStyle(designFor(book));
  front.innerHTML = `
    <div class="page-content">
      ${coverArt(book)}
      <h1>${escapeHtml(book.title)}</h1>
      ${book.subtitle ? `<p class="cover-subtitle">${escapeHtml(book.subtitle)}</p>` : ''}
      ${book.author ? `<p class="cover-author">— ${escapeHtml(book.author)}</p>` : ''}
    </div>
  `;
  frag.appendChild(front);

  for (let i = 0; i < pageHtml.length; i++) {
    const p = document.createElement('div');
    p.className = 'page';
    p.innerHTML = `<div class="page-content">${pageHtml[i]}</div>`;
    const h1 = p.querySelector('h1');
    if (h1) chapterNow = (h1.textContent || '').trim();
    chapterAt[i + 1] = chapterNow;
    // Index every element with an id on this page → its flipbook page index
    const flipIndex = i + 1;
    p.querySelectorAll('[id]').forEach((el) => {
      const id = el.getAttribute('id');
      if (!id) return;
      if (headingIdMap[id] === undefined) headingIdMap[id] = flipIndex;
      if (!pageAnchors[flipIndex]) pageAnchors[flipIndex] = id;
      const m = /^H([1-6])$/.exec(el.tagName);
      if (m && !anchorLabels[id]) {
        anchorLabels[id] = {
          text: (el.textContent || '').trim(),
          level: Number(m[1]),
        };
        anchorOrder.push(id);
      }
    });
    frag.appendChild(p);
  }

  const back = document.createElement('div');
  back.className = 'page page-cover page-cover-bottom';
  back.dataset.density = 'hard';
  back.innerHTML = `
    <div class="page-content">
      <h1>The End</h1>
      <p class="cover-subtitle">${escapeHtml(book.title)}</p>
    </div>
  `;
  frag.appendChild(back);
  chapterAt.push('');

  fb.appendChild(frag);

  // Single-page on narrow viewports, spread on tablet+
  const wantSpread = isSpread(stage);

  pageFlip = new St.PageFlip(fb, {
    width: pageW,
    height: pageH,
    size: 'fixed',
    minWidth: 240,
    maxWidth: 900,
    minHeight: 140,
    maxHeight: 1300,
    drawShadow: true,
    flippingTime: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 1 : 390,
    showCover: true,
    mobileScrollSupport: false,
    swipeDistance: 30,
    usePortrait: !wantSpread,
    autoSize: false,
    maxShadowOpacity: 0.6,
    showPageCorners: true,
    disableFlipByClick: false,
  });

  pageFlip.loadFromHTML(fb.querySelectorAll('.page'));

  const total = pageFlip.getPageCount();
  pageSlider.min = 0;
  pageSlider.max = total - 1;

  // Resume: the anchor is authoritative because page indices shift whenever
  // the book is re-paginated. Fall back to the stored index, clamped.
  let startPage = 0;
  if (restoreTo) {
    if (restoreTo.anchor && typeof headingIdMap[restoreTo.anchor] === 'number') {
      startPage = headingIdMap[restoreTo.anchor];
    } else if (typeof restoreTo.page === 'number') {
      startPage = restoreTo.page;
    }
  }
  startPage = Math.min(Math.max(startPage, 0), Math.max(total - 1, 0));

  if (startPage > 0) {
    // Jump without animating through every intervening page.
    if (typeof pageFlip.turnToPage === 'function') pageFlip.turnToPage(startPage);
    else pageFlip.flip(startPage);
  }
  pageSlider.value = startPage;
  updatePageIndicator(startPage, total);

  const instance = pageFlip;
  pageFlip.on('flip', (e) => {
    if (instance !== pageFlip || readerScreen.hidden) return;
    pageSlider.value = e.data;
    updatePageIndicator(e.data, total);
    if (currentBook) savePosition(currentBook.id, e.data, total);
    updateBookmarkButton();
    if (!sidePanel.hidden) renderActiveTab();
  });

  updateBookmarkButton();
}

function updatePageIndicator(current, total) {
  pageIndicator.textContent = `${current + 1} / ${total}`;
  const pct = total > 1 ? Math.round((current / (total - 1)) * 100) : 0;
  if (progressPct) progressPct.textContent = `${pct}%`;
  if (readProgressBar) readProgressBar.style.width = `${pct}%`;
  if (readerChapter) readerChapter.textContent = chapterAt[current]?.toLowerCase() === currentBook?.title.toLowerCase() ? '' : chapterAt[current] || '';
  pageSlider.style.setProperty('--fill', `${pct}%`);
}

backBtn.addEventListener('click', () => {
  closePanel();
  setSettingsOpen(false);
  setImmersive(false);
  clearTimeout(resizeTimer);
  layoutGen++;      // cancel a layout still in progress…
  readerSession++;  // …or one that hasn't started yet
  if (hasPdfView()) exitPdfMode(true);
  hideLoading();
  const scroll = scroller.scrollTop;
  const rails = Array.from(document.querySelectorAll('.rail'),r=>r.scrollLeft);
  if (library) renderLibrary(); // refresh progress + "continue reading"
  if (pageFlip) {
    try { pageFlip.destroy(); } catch {}
    pageFlip = null;
  }
  showScreen('library');
  scroller.scrollTop = scroll;
  document.querySelectorAll('.rail').forEach((r,i)=>r.scrollLeft=rails[i]||0);
});

// Intercept TOC / in-book anchor clicks → flip to the target page instead of
// letting the browser try (and fail) to scroll to a hidden, paginated heading.
// Delegated at document level because StPageFlip can replace the #flipbook node
// during resize, which would orphan a listener bound to the old element.
document.addEventListener('click', (e) => {
  if (readerScreen.hidden) return;
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a || !pageFlip) return;
  // Only handle clicks originating inside the flipbook stage
  if (!a.closest('.flipbook-stage')) return;
  const href = a.getAttribute('href') || '';
  const id = decodeURIComponent(href.slice(1));
  if (!id) return;
  const target = headingIdMap[id];
  if (typeof target === 'number') {
    e.preventDefault();
    e.stopPropagation();
    pageFlip.flip(target);
  }
}, true);

function turnPage(dir) {
  if (hasPdfView() && isPdfMode()) return pdfStep(dir);
  if (!pageFlip) return;
  if (dir>0) pageFlip.flipNext(); else pageFlip.flipPrev();
}
prevBtn.addEventListener('click', () => turnPage(-1));
nextBtn.addEventListener('click', () => turnPage(1));

// ------------------------------------------------------------
// Side panel — contents, bookmarks/notes, search
// ------------------------------------------------------------

// The section a page belongs to. Continuation pages carry no id of their own,
// so walk back to the nearest preceding heading.
function sectionAnchorForPage(pageIdx) {
  for (let i = pageIdx; i >= 0; i--) {
    const a = pageAnchors[i];
    if (a && anchorLabels[a]) return a;
  }
  return anchorOrder[0] || null;
}

function currentSectionAnchor() {
  if (!pageFlip) return null;
  return sectionAnchorForPage(pageFlip.getCurrentPageIndex());
}

function labelFor(anchor) {
  return (anchorLabels[anchor] && anchorLabels[anchor].text) || anchor || 'Section';
}

function goToAnchor(anchor) {
  const target = headingIdMap[anchor];
  if (typeof target === 'number' && pageFlip) {
    pageFlip.flip(target);
    closePanel();
  }
}

function openPanel(tab) {
  if (!currentBook) return;
  toastEl.hidden=true;
  setSettingsOpen(false);
  sidePanel.hidden = false;
  panelBackdrop.hidden = false;
  // The PDF view only has Contents (the PDF's own bookmarks).
  if (hasPdfView() && isPdfMode()) tab = 'contents';
  if (tab) selectTab(tab);
  else renderActiveTab();
  syncSheets();
  sidePanel.querySelector('.panel-body').scrollTop=0;
  panelClose.focus({preventScroll:true});
}
function closePanel() {
  sidePanel.hidden = true;
  panelBackdrop.hidden = true;
  syncSheets();
  if (sidePanel.contains(document.activeElement)) panelBtn.focus({preventScroll:true});
}

function activeTab() {
  const el = document.querySelector('.panel-tab.is-active');
  return el ? el.dataset.tab : 'contents';
}
function selectTab(name) {
  document.querySelectorAll('.panel-tab').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tab === name);
    b.setAttribute('aria-selected',String(b.dataset.tab===name));
  });
  sidePanel.querySelector('.panel-body').scrollTop=0;
  tabContents.hidden = name !== 'contents';
  tabMarks.hidden = name !== 'marks';
  tabSearch.hidden = name !== 'search';
  renderActiveTab();
}
function renderActiveTab() {
  const name = activeTab();
  if (name === 'contents') renderContents();
  else if (name === 'marks') renderMarks();
  else if (name === 'search') renderSearch();
}

function entryButton(label, sub, onClick, extraClass) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'panel-entry' + (extraClass ? ' ' + extraClass : '');
  b.textContent = label;
  if (sub) {
    const s = document.createElement('span');
    s.className = 'entry-sub';
    s.textContent = sub;
    b.appendChild(s);
  }
  b.addEventListener('click', onClick);
  return b;
}

function renderContents() {
  tabContents.innerHTML = '';
  if (hasPdfView() && isPdfMode()) {
    renderPdfContents(tabContents);
    return;
  }
  if (anchorOrder.length === 0) {
    tabContents.innerHTML = '<p class="panel-empty">No headings found in this book.</p>';
    return;
  }
  const here = currentSectionAnchor();
  // Keep the list navigable: books with hundreds of section labels (a verse
  // per heading) show chapters only, then chapters + sections if that fits.
  const count = (max) => anchorOrder.filter((id) => anchorLabels[id].level <= max).length;
  const maxLevel = count(3) <= 150 ? 3 : count(2) <= 150 ? 2 : 1;
  if (maxLevel < 3) {
    const note = document.createElement('p');
    note.className = 'panel-hint';
    note.textContent = `Showing ${maxLevel === 1 ? 'chapters' : 'chapters and main sections'} only — use Search to find anything inside.`;
    tabContents.appendChild(note);
  }
  for (const id of anchorOrder) {
    const { text, level } = anchorLabels[id];
    if (level > maxLevel) continue;
    const btn = entryButton(text, id === here ? 'you are here' : '', () => goToAnchor(id), `lvl-${level}`);
    tabContents.appendChild(btn);
  }
}

function renderMarks() {
  const bookId = currentBook && currentBook.id;
  if (!bookId) return;
  const here = currentSectionAnchor();
  const marks = getMarks(bookId);

  // Note editor targets the section you're currently reading.
  noteSectionLabel.textContent = here ? `Note on: ${labelFor(here)}` : 'Note on this section';
  noteText.value = (marks.notes[here] && marks.notes[here].text) || '';

  marksList.innerHTML = '';

  const bm = marks.bookmarks.filter((b) => anchorLabels[b.anchor]);
  const noteEntries = Object.entries(marks.notes).filter(([a]) => anchorLabels[a]);

  if (bm.length) {
    const t = document.createElement('p');
    t.className = 'marks-group-title';
    t.textContent = `Bookmarks (${bm.length})`;
    marksList.appendChild(t);
    for (const b of bm) {
      marksList.appendChild(entryButton(labelFor(b.anchor), 'Bookmarked', () => goToAnchor(b.anchor)));
    }
  }

  if (noteEntries.length) {
    const t = document.createElement('p');
    t.className = 'marks-group-title';
    t.textContent = `Notes (${noteEntries.length})`;
    marksList.appendChild(t);
    for (const [anchor, note] of noteEntries) {
      const preview = note.text.length > 90 ? note.text.slice(0, 90) + '…' : note.text;
      marksList.appendChild(entryButton(labelFor(anchor), preview, () => goToAnchor(anchor)));
    }
  }

  if (!bm.length && !noteEntries.length) {
    const p = document.createElement('p');
    p.className = 'panel-empty';
    p.textContent = 'No bookmarks or notes yet. Use the bookmark button to bookmark, or write a note above.';
    marksList.appendChild(p);
  }
}

function updateBookmarkButton() {
  if (!currentBook) return;
  const here = currentSectionAnchor();
  const marks = getMarks(currentBook.id);
  const on = !!here && marks.bookmarks.some((b) => b.anchor === here);
  bookmarkBtn.innerHTML = icon('bookmark');
  bookmarkBtn.setAttribute('aria-pressed',String(on));
  bookmarkBtn.setAttribute('aria-label',on?'Remove bookmark':'Bookmark this section');
  bookmarkBtn.classList.toggle('is-marked', on);
  bookmarkBtn.title = on ? 'Remove bookmark' : 'Bookmark this section';
}

bookmarkBtn.addEventListener('click', () => {
  if (!currentBook) return;
  const here = currentSectionAnchor();
  if (!here) { showToast('This page has no section to save.'); return; }
  const marks = getMarks(currentBook.id);
  const idx = marks.bookmarks.findIndex((b) => b.anchor === here);
  if (idx >= 0) marks.bookmarks.splice(idx, 1);
  else marks.bookmarks.push({ anchor: here, at: Date.now() });
  setMarks(currentBook.id, marks);
  showToast(idx >= 0 ? 'Bookmark removed' : 'Bookmark saved');
  updateBookmarkButton();
  if (!sidePanel.hidden && activeTab() === 'marks') renderMarks();
});

noteSave.addEventListener('click', () => {
  if (!currentBook) return;
  const here = currentSectionAnchor();
  if (!here) { showToast('This page has no section to save.'); return; }
  const marks = getMarks(currentBook.id);
  const text = noteText.value.trim();
  if (text) marks.notes[here] = { text, at: Date.now() };
  else delete marks.notes[here];
  setMarks(currentBook.id, marks);
  renderMarks();
  showToast(text ? 'Note saved' : 'Note removed');
});

noteDelete.addEventListener('click', () => {
  if (!currentBook) return;
  const here = currentSectionAnchor();
  if (!here) { showToast('This page has no section to save.'); return; }
  const marks = getMarks(currentBook.id);
  delete marks.notes[here];
  setMarks(currentBook.id, marks);
  noteText.value = '';
  renderMarks();
});

// Search runs over the decrypted HTML of every book, section by section, so a
// hit can be turned into a jump target.
function bookSections(book) {
  // <template> content is inert: nothing in it loads or runs while we read it.
  const doc = document.createElement('template');
  doc.innerHTML = book.html || '';
  const sections = [];
  let current = { anchor: null, title: book.title, text: '' };
  for (const node of Array.from(doc.content.childNodes)) {
    if (node.nodeType === 1 && /^H[1-6]$/.test(node.tagName)) {
      if (current.text.trim()) sections.push(current);
      current = {
        anchor: node.getAttribute('id'),
        title: (node.textContent || '').trim(),
        text: '',
      };
    } else {
      current.text += ' ' + (node.textContent || '');
    }
  }
  if (current.text.trim()) sections.push(current);
  return sections;
}

const sectionCache = new Map();
function sectionsFor(book) {
  if (!sectionCache.has(book.id)) sectionCache.set(book.id, bookSections(book));
  return sectionCache.get(book.id);
}

function renderSearch() {
  const q = (searchInput.value || '').trim();
  searchResults.innerHTML = '';
  if (q.length < 2) {
    searchResults.innerHTML = '<p class="panel-hint">Type at least 2 characters.</p>';
    return;
  }
  const needle = q.toLowerCase();
  let total = 0;

  for (const book of allBooks()) {
    const hits = [];
    for (const sec of sectionsFor(book)) {
      const hay = (sec.title + ' ' + sec.text).toLowerCase();
      const at = hay.indexOf(needle);
      if (at === -1) continue;
      const raw = (sec.title + ' ' + sec.text).replace(/\s+/g, ' ');
      const start = Math.max(0, at - 45);
      hits.push({
        anchor: sec.anchor,
        title: sec.title,
        snippet: (start > 0 ? '…' : '') + raw.slice(start, at + needle.length + 60).trim() + '…',
      });
      if (hits.length >= 25) break;
    }
    if (!hits.length) continue;
    total += hits.length;

    const t = document.createElement('p');
    t.className = 'marks-group-title';
    t.textContent = `${book.title} (${hits.length})`;
    searchResults.appendChild(t);

    for (const h of hits) {
      const sameBook = currentBook && currentBook.id === book.id;
      const btn = entryButton(h.title || '(untitled section)', h.snippet, () => {
        if (sameBook && h.anchor) goToAnchor(h.anchor);
        else if (h.anchor) {
          closePanel();
          openAtSection(book,h.anchor);
        }
      });
      searchResults.appendChild(btn);
    }
  }

  if (!total) {
    searchResults.innerHTML = `<p class="panel-empty">Nothing found for “${escapeHtml(q)}”.</p>`;
  }
  // Full books are only downloaded when opened, so their text can't be
  // searched before that — say so instead of silently missing them.
  const unopened = allBooks().filter((b) => b.src && !b.html).length;
  if (unopened) {
    const note = document.createElement('p');
    note.className = 'panel-hint';
    note.textContent = `${unopened} full book${unopened === 1 ? ' is' : 's are'} not searched yet. Open them once to include them.`;
    searchResults.appendChild(note);
  }
}

let searchTimer;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderSearch, 180);
});

panelBtn.addEventListener('click', () => (sidePanel.hidden ? openPanel() : closePanel()));
panelClose.addEventListener('click', closePanel);
panelBackdrop.addEventListener('click', closePanel);
document.querySelectorAll('.panel-tab').forEach((b) => {
  b.addEventListener('click', () => selectTab(b.dataset.tab));
});

themeBtn.addEventListener('click', () => {
  prefs.pageTheme = prefs.pageTheme === 'night' ? 'day' : 'night';
  saveJson(PREFS_KEY, prefs);
  applyPageTheme();
});

function fitKeyboard() {
  const viewport=window.visualViewport;
  if(!viewport) return;
  const inset=viewport.scale===1 ? Math.max(0,window.innerHeight-viewport.height-viewport.offsetTop) : 0;
  document.documentElement.style.setProperty('--keyboard',inset+'px');
}
window.visualViewport?.addEventListener('resize',fitKeyboard);
window.visualViewport?.addEventListener('scroll',fitKeyboard);

function syncSheets() {
  const shown=!settingsPop.hidden || !sidePanel.hidden;
  for (const child of readerScreen.children) {
    if (![settingsPop,sidePanel,panelBackdrop,$('settings-shade')].includes(child)) child.inert=shown;
  }
}
$('settings-done').onclick=()=>setSettingsOpen(false);
$('settings-shade').onclick=()=>setSettingsOpen(false);
// Reading settings popover
function setSettingsOpen(open) {
  if (!settingsPop) return;
  if (open) toastEl.hidden=true;
  if(open && !sidePanel.hidden) closePanel();
  settingsPop.hidden = !open;
  $('settings-shade').hidden = !open;
  syncSheets();
  if(open) $('settings-done').focus({preventScroll:true});
  else if(settingsPop.contains(document.activeElement)) settingsBtn.focus({preventScroll:true});
  settingsBtn.setAttribute('aria-expanded', String(open));
}
if (settingsBtn) {
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setSettingsOpen(settingsPop.hidden);
  });
}
document.addEventListener('click', (e) => {
  if (settingsPop && !settingsPop.hidden && !settingsPop.contains(e.target) && e.target !== settingsBtn) {
    setSettingsOpen(false);
  }
});
document.querySelectorAll('.swatch').forEach((b) =>
  b.addEventListener('click', () => {
    prefs.pageTheme = b.dataset.theme;
    saveJson(PREFS_KEY, prefs);
    applyPageTheme();
  })
);
document.querySelectorAll('[data-lh]').forEach((b) =>
  b.addEventListener('click', () => {
    if (prefs.lineHeight === b.dataset.lh) return;
    prefs.lineHeight = b.dataset.lh;
    saveJson(PREFS_KEY, prefs);
    applyLineHeight();
    if (currentBook && pageFlip) repaginate(currentAnchorState());
  })
);

// Text size. Re-paginates at the new scale, holding the reader's place.
function changeFontStep(delta) {
  const next = prefs.fontStep + delta;
  if (next < 0 || next >= FONT_STEPS.length) return;
  prefs.fontStep = next;
  saveJson(PREFS_KEY, prefs);
  applyFontScale();
  if (currentBook && pageFlip) repaginate(currentAnchorState());
}
fontSmaller.addEventListener('click', () => changeFontStep(-1));
fontLarger.addEventListener('click', () => changeFontStep(1));

pageSlider.addEventListener('input', (e) => {
  if (hasPdfView() && isPdfMode()) { pdfGoToPage(parseInt(e.target.value, 10) + 1); return; }
  if (!pageFlip) return;
  const target = parseInt(e.target.value, 10);
  pageFlip.turnToPage(target);
  updatePageIndicator(target,pageFlip.getPageCount());
  savePosition(currentBook.id,target,pageFlip.getPageCount());
  updateBookmarkButton();
});

document.addEventListener('keydown', (e) => {
  if (readerScreen.hidden || (!loadingOverlay.hidden && e.key !== 'Escape')) return;
  const typing = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA';
  if (e.key === 'Escape') {
    // Escape backs out one layer at a time: panel first, then the reader.
    if (settingsPop && !settingsPop.hidden) setSettingsOpen(false);
    else if (!sidePanel.hidden) closePanel();
    else if (immersive) setImmersive(false);
    else backBtn.click();
    return;
  }
  if (typing || !sidePanel.hidden || !settingsPop.hidden) return;
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  const k = (e.key || '').toLowerCase();
  if (plain && k === 'f') { e.preventDefault(); setImmersive(!immersive); return; }
  if (plain && k === 'b') { e.preventDefault(); bookmarkBtn.click(); return; }
  if (plain && k === 'c') { e.preventDefault(); openPanel('contents'); return; }
  if (plain && k === 'p' && hasPdfView() && currentBook && currentBook.pdf) { e.preventDefault(); togglePdfMode(); return; }
  if (hasPdfView() && isPdfMode()) {
    // In the PDF view, ←/→ (and PageUp/PageDown) move a whole page; ↑/↓ scroll.
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); pdfStep(-1); }
    else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); pdfStep(1); }
    return;
  }
  if (e.key === 'ArrowLeft') { e.preventDefault(); pageFlip && pageFlip.flipPrev(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); pageFlip && pageFlip.flipNext(); }
});

// Reflow page-flip on resize / orientation / full-screen changes
let resizeTimer;
function scheduleRelayout() {
  // The PDF view has its own layout (and may be open with no text pageFlip).
  if (hasPdfView() && isPdfMode()) { pdfRelayout(); return; }
  if (!pageFlip || !currentBook) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => repaginate(currentAnchorState()), 250);
}
window.addEventListener('resize', scheduleRelayout);

// ------------------------------------------------------------
// Full-screen reading
// Hides the header, slider and arrows so the page gets the whole screen, and
// asks the browser for real full screen where it can (desktop, Android).
// iPhone Safari has no element full screen, so there the reader still gets
// the chrome-free layout — and "Add to Home Screen" removes the browser bar.
// ------------------------------------------------------------
let immersive = false;
const fsTarget = document.documentElement;
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
function enterBrowserFullscreen() {
  try {
    const req = fsTarget.requestFullscreen || fsTarget.webkitRequestFullscreen;
    if (req && !fsElement()) {
      const p = req.call(fsTarget, { navigationUI: 'hide' });
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
function exitBrowserFullscreen() {
  try {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit && fsElement()) {
      const p = exit.call(document);
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
function setImmersive(on) {
  if (immersive === on) return;
  immersive = on;
  readerScreen.classList.toggle('is-immersive', on);
  fullscreenBtn.setAttribute('aria-pressed', String(on));
  fullscreenBtn.innerHTML = icon(on ? 'shrink' : 'expand');
  fullscreenBtn.setAttribute('aria-label',on?'Exit full screen':'Full-screen reading');
  fullscreenBtn.title = on ? 'Exit full screen (F)' : 'Full-screen reading (F)';
  if (on) enterBrowserFullscreen(); else exitBrowserFullscreen();
  scheduleRelayout();
}
fullscreenBtn.addEventListener('click', () => setImmersive(!immersive));
// The browser's own exit (Esc, swipe-down, F11) must drop the reader out too.
['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) =>
  document.addEventListener(ev, () => { if (!fsElement() && immersive) setImmersive(false); })
);

// Logout
logoutBtn.addEventListener('click', async () => {
  await idbDelete(IDB_KEY_ID);
  library = null;
  libraryKey = currentBook = null;
  clearTimeout(searchTimer);
  sectionCache.clear();
  if (hasPdfView()) pdfByteCache.clear();
  localBooks=[]; localLoaded=false;
  anchorLabels={}; anchorOrder=[]; chapterAt=[]; headingIdMap={}; pageAnchors=[];
  toastEl.hidden=true;
  noteSectionLabel.textContent='Note on this section';
  loginError.textContent='';
  for(const el of [bookGrid,fullGrid,deviceGrid,extraShelves,continueEl,$('home-rows'),$('saved-items'),tabContents,marksList,searchResults,readerTitle,readerChapter]) el.replaceChildren();
  noteText.value=searchInput.value=$('filter').value='';
  filterShelf='';
  switchView('home');
  revealKey(false);
  if (pageFlip) {
    try { pageFlip.destroy(); } catch {}
    pageFlip = null;
  }
  passwordInput.value = '';
  showScreen('login');
  if (!window.matchMedia?.('(pointer: coarse)').matches) passwordInput.focus();
});

// ------------------------------------------------------------
// Boot
// ------------------------------------------------------------
showScreen('login');
applyFontScale();
applyPageTheme();
applyLineHeight();

// Offline support. Fails harmlessly on file:// or any non-secure origin.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

if (typeof St !== 'undefined') {
  tryAutoUnlock();
} else {
  // Wait for StPageFlip script to load
  window.addEventListener('load', tryAutoUnlock);
}

// Do not summon the iPhone keyboard before the user taps the field.
if (!window.matchMedia?.("(pointer: coarse)").matches) passwordInput.focus();
