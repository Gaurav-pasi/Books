/* ============================================================
   Original PDF view.

   A full book can carry its original PDF (data/books/<hmac>.bin: 12-byte IV
   + AES-GCM ciphertext under the library key). It is downloaded and
   decrypted only when you switch to this view, then rendered with the
   self-hosted PDF.js (assets/vendor/pdfjs).

   Two layouts:
   - Book (default): the real PDF pages in the same page-flip book as the
     text view — a two-page spread with the cover on its own on wide
     screens, one page with swipe on phones. Only the pages around the one
     you're on are drawn.
   - Scroll: pages one under another, with zoom (for small print on phones).
   Loaded after app.js and uses its globals (libraryKey, subtle,
   pageIndicator, pageSlider, St, …).
   ============================================================ */

const pdfBtn = document.getElementById('pdf-btn');
const pdfView = document.getElementById('pdf-view');
const pdfZoomBar = document.getElementById('pdf-zoom');
const pdfZoomLevel = document.getElementById('pdf-zoom-level');
const pdfLayoutBtn = document.getElementById('pdf-layout-btn');

const PDF_MODE_KEY = 'lib_pdfmode_v1';     // { bookId: true } — remembered view
const PDF_POS_KEY = 'lib_pdfpos_v1';       // { bookId: pageNumber }
const PDF_LAYOUT_KEY = 'lib_pdflayout_v1'; // 'book' | 'scroll'
const ZOOMS = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];
const BOOK_KEEP = 4; // pages drawn on each side of the open spread

let pdfjsLib = null;
// { book, doc, layout, pages: [{n, el, w, h, rendered, task, cssW, cssH}], zoomIdx, observer, current, flip, leafW, leafH }
let pdf = null;

function vendorUrl(p) {
  return new URL(`assets/vendor/pdfjs/${p}`, location.href).href;
}
async function loadPdfJs() {
  if (!pdfjsLib) {
    pdfjsLib = await import(vendorUrl('pdf.min.mjs'));
    pdfjsLib.GlobalWorkerOptions.workerSrc = vendorUrl('pdf.worker.min.mjs');
  }
  return pdfjsLib;
}

const pdfByteCache = new Map(); // bookId -> Uint8Array (this session)
async function loadPdfBytes(book) {
  if (pdfByteCache.has(book.id)) return pdfByteCache.get(book.id);
  const res = await fetch(book.pdf);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = new Uint8Array(await res.arrayBuffer());
  const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, libraryKey, raw.subarray(12)));
  // Keep only the most recent PDF in memory.
  pdfByteCache.clear();
  pdfByteCache.set(book.id, plain);
  return plain;
}

function isPdfMode() {
  return !!pdf;
}
function pdfRemembered(book) {
  return !!(book && book.pdf && loadJson(PDF_MODE_KEY, {})[book.id]);
}
function rememberPdfMode(book, on) {
  const all = loadJson(PDF_MODE_KEY, {});
  if (on) all[book.id] = true; else delete all[book.id];
  saveJson(PDF_MODE_KEY, all);
}
function preferredLayout() {
  try { return localStorage.getItem(PDF_LAYOUT_KEY) === 'scroll' ? 'scroll' : 'book'; } catch { return 'book'; }
}

function updatePdfButton(book) {
  if (!pdfBtn) return;
  pdfBtn.hidden = !(book && book.pdf);
  pdfBtn.setAttribute('aria-pressed', String(isPdfMode()));
  pdfBtn.textContent = isPdfMode() ? 'Text' : 'PDF';
  pdfBtn.title = isPdfMode() ? 'Back to reflowed text (P)' : 'Original PDF pages (P)';
  pdfBtn.setAttribute('aria-label', isPdfMode() ? 'Back to reflowed text' : 'Show the original PDF pages');
}

function updatePdfBar() {
  if (!pdf) return;
  const book = pdf.layout === 'book';
  pdfZoomBar.classList.toggle('is-book', book);
  if (pdfLayoutBtn) {
    pdfLayoutBtn.textContent = book ? 'Scroll' : 'Book';
    pdfLayoutBtn.title = book ? 'Scroll the pages (with zoom)' : 'Turn the pages like a book';
  }
  if (pdfZoomLevel) pdfZoomLevel.textContent = `${Math.round(ZOOMS[pdf.zoomIdx] * 100)}%`;
}

// Where you are: indicator, slider, progress, saved position.
function setCurrent(n) {
  if (!pdf || n === pdf.current) return;
  pdf.current = n;
  const total = pdf.pages.length;
  pageIndicator.textContent = `${n} / ${total}`;
  const pct = total > 1 ? Math.round(((n - 1) / (total - 1)) * 100) : 0;
  if (progressPct) progressPct.textContent = `${pct}%`;
  if (readProgressBar) readProgressBar.style.width = `${pct}%`;
  pageSlider.value = n - 1;
  pageSlider.style.setProperty('--fill', `${pct}%`);
  const all = loadJson(PDF_POS_KEY, {});
  all[pdf.book.id] = n;
  saveJson(PDF_POS_KEY, all);
  const history=loadJson('lib_pdf_progress_v1',{});
  history[pdf.book.id]={page:n-1,total,at:Date.now(),pdf:true};
  saveJson('lib_pdf_progress_v1',history);
  if (readerChapter) readerChapter.textContent = `Original PDF · page ${n}`;
}

// ---------------------------------------------------------------- drawing
// Draws page p into its element at p.cssW × p.cssH, keeping the PDF page's
// own proportions (a page shaped unlike the book sits centred on paper).
async function renderPage(p) {
  if (!pdf || p.rendered || p.task) return;
  const mine = pdf;
  const page = await mine.doc.getPage(p.n);
  if (pdf !== mine) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fit = Math.min(p.cssW / p.w, p.cssH / p.h);
  const viewport = page.getViewport({ scale: fit * dpr });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = `${Math.round(p.w * fit)}px`;
  canvas.style.height = `${Math.round(p.h * fit)}px`;
  p.task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
  try {
    await p.task.promise;
    if (pdf !== mine || !p.el.isConnected) return;
    p.el.replaceChildren(canvas);
    p.rendered = true;
  } catch {
    /* cancelled (moved away / resized) */
  } finally {
    p.task = null;
  }
}
function unrenderPage(p) {
  if (p.task) { try { p.task.cancel(); } catch {} p.task = null; }
  p.el.replaceChildren();
  p.rendered = false;
}

// ---------------------------------------------------------------- scroll layout
function baseWidth() {
  const w = pdfView.clientWidth - 24;
  return Math.max(240, Math.min(w, 900));
}
function layoutScroll() {
  const width = Math.round(baseWidth() * ZOOMS[pdf.zoomIdx]);
  for (const p of pdf.pages) {
    p.cssW = width;
    p.cssH = Math.round((width * p.h) / p.w);
    p.el.style.width = `${p.cssW}px`;
    p.el.style.height = `${p.cssH}px`;
    if (p.rendered) unrenderPage(p);
  }
  updatePdfBar();
}
// Draw the pages in or near view (an IntersectionObserver alone misses pages
// cleared while already visible, after a zoom or resize).
function renderNearby() {
  if (!pdf || pdf.layout !== 'scroll') return;
  const top = pdfView.scrollTop - pdfView.clientHeight;
  const bottom = pdfView.scrollTop + pdfView.clientHeight * 2;
  for (const p of pdf.pages) {
    const y = p.el.offsetTop;
    if (y + p.cssH >= top && y <= bottom) renderPage(p);
    else if (y > bottom) break;
  }
}
function onPdfScroll() {
  if (!pdf || pdf.layout !== 'scroll') return;
  renderNearby();
  const mark = pdfView.scrollTop + pdfView.clientHeight / 3;
  let cur = 1;
  for (const p of pdf.pages) {
    if (p.el.offsetTop <= mark) cur = p.n; else break;
  }
  setCurrent(cur);
  const top = pdfView.scrollTop - pdfView.clientHeight * 3;
  const bottom = pdfView.scrollTop + pdfView.clientHeight * 4;
  for (const p of pdf.pages) {
    if (p.rendered && (p.el.offsetTop + p.cssH < top || p.el.offsetTop > bottom)) unrenderPage(p);
  }
}
function buildScroll(startPage) {
  pdfView.classList.remove('is-book');
  pdfView.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const p of pdf.pages) {
    p.el = document.createElement('div');
    p.el.className = 'pdf-page';
    p.el.dataset.n = String(p.n);
    p.rendered = false;
    frag.appendChild(p.el);
  }
  pdfView.appendChild(frag);
  layoutScroll();
  pdf.observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting || !pdf) continue;
      const p = pdf.pages[Number(e.target.dataset.n) - 1];
      if (p) renderPage(p);
    }
  }, { root: pdfView, rootMargin: '120% 0px' });
  for (const p of pdf.pages) pdf.observer.observe(p.el);
  pdf.current = 0;
  scrollToPage(startPage);
}
function scrollToPage(n) {
  const p = pdf.pages[Math.min(Math.max(n, 1), pdf.pages.length) - 1];
  pdfView.scrollTop = p.el.offsetTop - 8;
  onPdfScroll();
}

// ---------------------------------------------------------------- book layout
// The book's page size: the PDF's usual page shape, as large as fits.
function bookPageSize() {
  const sample = pdf.pages.slice(0, Math.min(pdf.pages.length, 30)).map((p) => p.w / p.h).sort((a, b) => a - b);
  const aspect = sample[Math.floor(sample.length / 2)] || 0.7;
  const W = Math.max(pdfView.clientWidth - 16, 240);
  const H = Math.max(pdfView.clientHeight - 16, 135);
  const spread = pdfView.clientWidth >= 760 && pdfView.clientWidth / Math.max(pdfView.clientHeight, 1) > 1.05;
  let pageH = H;
  let pageW = pageH * aspect;
  const room = spread ? W / 2 : W;
  if (pageW > room) { pageW = room; pageH = pageW / aspect; }
  return { pageW: Math.floor(pageW), pageH: Math.floor(pageH), spread };
}
function renderAround(index) {
  if (!pdf || pdf.layout !== 'book') return;
  // The open spread first, then outwards, so what you see draws first.
  const order = [index, index + 1, index - 1, index + 2, index + 3, index - 2, index + 4, index - 3];
  for (const i of order) if (pdf.pages[i]) renderPage(pdf.pages[i]);
  for (const p of pdf.pages) {
    const i = p.n - 1;
    if (p.rendered && (i < index - BOOK_KEEP - 1 || i > index + BOOK_KEEP + 1)) unrenderPage(p);
  }
}
function buildBook(startPage) {
  if (typeof St === 'undefined' || !St.PageFlip) {
    pdf.layout = 'scroll';
    return buildScroll(startPage);
  }
  pdfView.classList.add('is-book');
  pdfView.replaceChildren();
  const { pageW, pageH, spread } = bookPageSize();
  const holder = document.createElement('div');
  holder.className = 'pdf-book';
  pdfView.appendChild(holder);
  const last = pdf.pages.length;
  for (const p of pdf.pages) {
    p.el = document.createElement('div');
    p.el.className = 'pdf-leaf';
    if (p.n === 1 || p.n === last) p.el.dataset.density = 'hard'; // covers
    p.cssW = pageW;
    p.cssH = pageH;
    p.rendered = false;
    holder.appendChild(p.el);
  }
  const flip = new St.PageFlip(holder, {
    width: pageW,
    height: pageH,
    size: 'fixed',
    minWidth: 90,
    maxWidth: 2000,
    minHeight: 130,
    maxHeight: 3000,
    drawShadow: true,
    maxShadowOpacity: 0.45,
    flippingTime: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 1 : 390,
    showCover: true,
    usePortrait: !spread,
    mobileScrollSupport: false,
    swipeDistance: 30,
    showPageCorners: true,
    disableFlipByClick: false,
    autoSize: false,
  });
  flip.loadFromHTML(pdf.pages.map((p) => p.el));
  pdf.flip = flip;
  pdf.current = 0;
  flip.on('flip', (e) => {
    if (!pdf || pdf.flip !== flip) return;
    setCurrent(e.data + 1);
    renderAround(e.data);
  });
  const start = Math.min(Math.max(startPage, 1), last) - 1;
  if (start > 0) flip.turnToPage(start);
  setCurrent(start + 1);
  renderAround(start);
}
function destroyLayout() {
  if (!pdf) return;
  if (pdf.observer) { pdf.observer.disconnect(); pdf.observer = null; }
  for (const p of pdf.pages) if (p.task) { try { p.task.cancel(); } catch {} p.task = null; }
  if (pdf.flip) { try { pdf.flip.destroy(); } catch {} pdf.flip = null; }
  pdfView.replaceChildren();
}
function buildLayout(startPage) {
  destroyLayout();
  for (const p of pdf.pages) p.rendered = false;
  if (pdf.layout === 'book') buildBook(startPage); else buildScroll(startPage);
  updatePdfBar();
}

// ---------------------------------------------------------------- navigation
function pdfGoToPage(n) {
  if (!pdf) return;
  const target = Math.min(Math.max(n, 1), pdf.pages.length);
  if (pdf.layout === 'book' && pdf.flip) {
    const cur = pdf.flip.getCurrentPageIndex();
    // A near page turns like a page; a far jump (slider, contents) lands directly.
    if (Math.abs(target - 1 - cur) <= 2) pdf.flip.flip(target - 1);
    else {
      pdf.flip.turnToPage(target - 1);
      setCurrent(target);
      renderAround(target - 1);
    }
    return;
  }
  pdf.current = 0;
  scrollToPage(target);
}
function pdfStep(dir) {
  if (!pdf) return;
  if (pdf.layout === 'book' && pdf.flip) {
    if (dir > 0) pdf.flip.flipNext(); else pdf.flip.flipPrev();
    return;
  }
  pdfGoToPage((pdf.current || 1) + dir);
}

// ---------------------------------------------------------------- enter / exit
async function enterPdfMode(book) {
  if (!book || !book.pdf || !libraryKey) return false;
  showLoading('Opening the original PDF…');
  let doc;
  try {
    const [lib, bytes] = await Promise.all([loadPdfJs(), loadPdfBytes(book)]);
    loadingText.textContent = 'Opening the original PDF…';
    doc = await lib.getDocument({
      data: bytes.slice(), // PDF.js takes ownership of the buffer it's given
      cMapUrl: vendorUrl('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: vendorUrl('standard_fonts/'),
      isEvalSupported: false,
    }).promise;
  } catch (err) {
    console.error(err);
    hideLoading();
    showToast(navigator.onLine === false
      ? 'Connect to the internet once to download this PDF.'
      : 'Could not open the original PDF.');
    return false;
  }
  exitPdfMode(true);
  pdf = { book, doc, layout: preferredLayout(), pages: [], zoomIdx: ZOOMS.indexOf(1), current: 0, flip: null, observer: null };
  readerScreen.classList.add('is-pdf');
  pdfView.hidden = false;
  pdfZoomBar.hidden = false;

  // Every page's size up front (cheap), so layouts are right before drawing.
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    pdf.pages.push({ n, el: null, w: vp.width, h: vp.height, rendered: false, task: null, cssW: 0, cssH: 0 });
    if (n % 50 === 0) loadingText.textContent = `Opening the original PDF… ${Math.round((n / doc.numPages) * 100)}%`;
  }
  pageSlider.min = 0;
  pageSlider.max = doc.numPages - 1;
  buildLayout(loadJson(PDF_POS_KEY, {})[book.id] || 1);
  rememberPdfMode(book, true);
  updatePdfButton(book);
  hideLoading();
  pdfView.focus({ preventScroll: true });
  return true;
}

// `quiet`: just tear down (switching books / reopening), don't touch the UI.
function exitPdfMode(quiet) {
  if (!pdf) return;
  destroyLayout();
  try { pdf.doc.destroy(); } catch {}
  pdf = null;
  pdfView.hidden = true;
  pdfView.classList.remove('is-book');
  pdfZoomBar.hidden = true;
  readerScreen.classList.remove('is-pdf');
  if (!quiet) updatePdfButton(currentBook);
}

async function togglePdfMode() {
  if (!currentBook || !currentBook.pdf) return;
  if (isPdfMode()) {
    const book = currentBook;
    if (!pageFlip && !(await ensureBookHtml(book))) return;
    exitPdfMode();
    rememberPdfMode(book, false);
    // The text view may never have been laid out if the book opened in PDF mode.
    if (!pageFlip) {
      showLoading('Laying out pages…');
      await nextPaint();
      try { await initFlipbook(book, getPosition(book.id)); } finally { hideLoading(); }
    } else {
      await repaginate(currentAnchorState());
      updatePageIndicator(pageFlip.getCurrentPageIndex(), pageFlip.getPageCount());
      pageSlider.max = pageFlip.getPageCount() - 1;
      pageSlider.value = pageFlip.getCurrentPageIndex();
    }
    updatePdfButton(book);
  } else {
    await enterPdfMode(currentBook);
  }
}

function togglePdfLayout() {
  if (!pdf) return;
  const keep = pdf.current || 1;
  pdf.layout = pdf.layout === 'book' ? 'scroll' : 'book';
  try { localStorage.setItem(PDF_LAYOUT_KEY, pdf.layout); } catch {}
  buildLayout(keep);
}

// Contents from the PDF's own bookmarks.
async function renderPdfContents(container) {
  container.innerHTML = '';
  let outline = null;
  try { outline = await pdf.doc.getOutline(); } catch {}
  if (!outline || !outline.length) {
    container.innerHTML = '<p class="panel-empty">This PDF has no contents list. Use the slider to move through it.</p>';
    return;
  }
  const items = [];
  const walk = (nodes, level) => {
    for (const n of nodes) {
      items.push({ title: n.title, dest: n.dest, level });
      if (n.items && n.items.length && level < 2) walk(n.items, level + 1);
    }
  };
  walk(outline, 1);
  const shown = items.length > 150 ? items.filter((i) => i.level === 1) : items;
  for (const it of shown) {
    const b = entryButton(it.title || '(untitled)', '', async () => {
      try {
        const dest = typeof it.dest === 'string' ? await pdf.doc.getDestination(it.dest) : it.dest;
        if (!dest) return;
        const idx = await pdf.doc.getPageIndex(dest[0]);
        closePanel();
        pdfGoToPage(idx + 1);
      } catch {}
    }, `lvl-${it.level}`);
    container.appendChild(b);
  }
}

// ---------------------------------------------------------------- wiring
if (pdfBtn) pdfBtn.addEventListener('click', togglePdfMode);
if (pdfLayoutBtn) pdfLayoutBtn.addEventListener('click', togglePdfLayout);
if (pdfView) {
  let raf = 0;
  pdfView.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; onPdfScroll(); });
  }, { passive: true });
}
function pdfZoom(delta) {
  if (!pdf || pdf.layout !== 'scroll') return;
  const next = Math.min(Math.max(pdf.zoomIdx + delta, 0), ZOOMS.length - 1);
  if (next === pdf.zoomIdx) return;
  const keep = pdf.current || 1;
  pdf.zoomIdx = next;
  layoutScroll();
  pdf.current = 0;
  scrollToPage(keep);
}
document.getElementById('pdf-zoom-in').addEventListener('click', () => pdfZoom(1));
document.getElementById('pdf-zoom-out').addEventListener('click', () => pdfZoom(-1));
// Re-fit to the space available: window resize, rotation, and the reader's
// full-screen mode (which hides the bars without resizing the window).
let pdfResizeTimer;
function pdfRelayout() {
  if (!pdf) return;
  clearTimeout(pdfResizeTimer);
  pdfResizeTimer = setTimeout(() => {
    if (!pdf) return;
    const keep = pdf.current || 1;
    if (pdf.layout === 'book') buildLayout(keep);
    else { layoutScroll(); pdf.current = 0; scrollToPage(keep); }
  }, 200);
}
window.addEventListener('resize', pdfRelayout);
