/* ============================================================
   Original PDF view.

   A full book can carry its original PDF (data/books/<hmac>.bin: 12-byte IV
   + AES-GCM ciphertext under the library key). It is downloaded and
   decrypted only when you switch to this view, then rendered with the
   self-hosted PDF.js (assets/vendor/pdfjs). Pages render as they scroll into
   view and are released when far away, so a 500-page book stays light on a
   phone. Loaded after app.js and uses its globals (libraryKey, subtle,
   pageIndicator, pageSlider, …).
   ============================================================ */

const pdfBtn = document.getElementById('pdf-btn');
const pdfView = document.getElementById('pdf-view');
const pdfZoomBar = document.getElementById('pdf-zoom');
const pdfZoomLevel = document.getElementById('pdf-zoom-level');

const PDF_MODE_KEY = 'lib_pdfmode_v1';   // { bookId: true } — remembered view
const PDF_POS_KEY = 'lib_pdfpos_v1';     // { bookId: pageNumber }
const ZOOMS = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];

let pdfjsLib = null;
let pdf = null; // { book, doc, pages: [{el, canvas, w, h, rendered, task}], zoomIdx, observer, current }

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

function updatePdfButton(book) {
  if (!pdfBtn) return;
  pdfBtn.hidden = !(book && book.pdf);
  pdfBtn.setAttribute('aria-pressed', String(isPdfMode()));
  pdfBtn.textContent = isPdfMode() ? 'Text' : 'PDF';
  pdfBtn.title = isPdfMode() ? 'Back to reflowed text (P)' : 'Original PDF pages (P)';
  pdfBtn.setAttribute('aria-label', isPdfMode() ? 'Back to reflowed text' : 'Show the original PDF pages');
}

// Width available for a page at 100% zoom.
function baseWidth() {
  const w = pdfView.clientWidth - 24;
  return Math.max(240, Math.min(w, 900));
}

function layoutPages() {
  const scale = ZOOMS[pdf.zoomIdx];
  const width = Math.round(baseWidth() * scale);
  for (const p of pdf.pages) {
    p.cssW = width;
    p.cssH = Math.round((width * p.h) / p.w);
    p.el.style.width = `${p.cssW}px`;
    p.el.style.height = `${p.cssH}px`;
    if (p.rendered) unrenderPage(p); // re-render at the new size when visible
  }
  if (pdfZoomLevel) pdfZoomLevel.textContent = `${Math.round(scale * 100)}%`;
}

async function renderPage(p) {
  if (p.rendered || p.task) return;
  const page = await pdf.doc.getPage(p.n);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: (p.cssW / p.w) * dpr });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = `${p.cssW}px`;
  canvas.style.height = `${p.cssH}px`;
  p.task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
  try {
    await p.task.promise;
    if (!pdf || !p.el.isConnected) return;
    p.el.replaceChildren(canvas);
    p.rendered = true;
  } catch {
    /* cancelled (scrolled away / zoom changed) */
  } finally {
    p.task = null;
  }
}
function unrenderPage(p) {
  if (p.task) { try { p.task.cancel(); } catch {} p.task = null; }
  p.el.replaceChildren();
  p.rendered = false;
}

// Draw the pages in or near view. The IntersectionObserver alone misses pages
// that were cleared while already visible (zoom, resize), because nothing
// "enters" the view then, so they'd stay blank.
function renderNearby() {
  if (!pdf) return;
  const top = pdfView.scrollTop - pdfView.clientHeight;
  const bottom = pdfView.scrollTop + pdfView.clientHeight * 2;
  for (const p of pdf.pages) {
    const y = p.el.offsetTop;
    if (y + p.cssH >= top && y <= bottom) renderPage(p);
    else if (y > bottom) break;
  }
}

function onPdfScroll() {
  if (!pdf) return;
  renderNearby();
  // Current page = the one crossing the upper third of the view.
  const mark = pdfView.scrollTop + pdfView.clientHeight / 3;
  let cur = 1;
  for (const p of pdf.pages) {
    if (p.el.offsetTop <= mark) cur = p.n; else break;
  }
  if (cur !== pdf.current) {
    pdf.current = cur;
    const total = pdf.pages.length;
    pageIndicator.textContent = `${cur} / ${total}`;
    const pct = total > 1 ? Math.round(((cur - 1) / (total - 1)) * 100) : 0;
    if (progressPct) progressPct.textContent = `${pct}%`;
    if (readProgressBar) readProgressBar.style.width = `${pct}%`;
    pageSlider.value = cur - 1;
    pageSlider.style.setProperty('--fill', `${pct}%`);
    const all = loadJson(PDF_POS_KEY, {});
    all[pdf.book.id] = cur;
    saveJson(PDF_POS_KEY, all);
    if (readerChapter) readerChapter.textContent = `Original PDF · page ${cur}`;
  }
  // Release canvases far from view (memory on phones).
  const top = pdfView.scrollTop - pdfView.clientHeight * 3;
  const bottom = pdfView.scrollTop + pdfView.clientHeight * 4;
  for (const p of pdf.pages) {
    if (p.rendered && (p.el.offsetTop + p.cssH < top || p.el.offsetTop > bottom)) unrenderPage(p);
  }
}

function pdfGoToPage(n) {
  if (!pdf) return;
  const p = pdf.pages[Math.min(Math.max(n, 1), pdf.pages.length) - 1];
  pdfView.scrollTop = p.el.offsetTop - 8;
  pdf.current = 0; // force the indicator/position to refresh
  onPdfScroll();
}
function pdfStep(dir) {
  if (!pdf) return;
  pdfGoToPage((pdf.current || 1) + dir);
}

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
  pdf = { book, doc, pages: [], zoomIdx: ZOOMS.indexOf(1), current: 0 };
  readerScreen.classList.add('is-pdf');
  pdfView.hidden = false;
  pdfZoomBar.hidden = false;
  pdfView.replaceChildren();

  // Page sizes: read every page's size up front (cheap) so the scroll height
  // is right before anything is drawn.
  const frag = document.createDocumentFragment();
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.n = String(n);
    pdf.pages.push({ n, el, w: vp.width, h: vp.height, rendered: false, task: null, cssW: 0, cssH: 0 });
    frag.appendChild(el);
    if (n % 50 === 0) loadingText.textContent = `Opening the original PDF… ${Math.round((n / doc.numPages) * 100)}%`;
  }
  pdfView.appendChild(frag);
  layoutPages();

  pdf.observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const p = pdf && pdf.pages[Number(e.target.dataset.n) - 1];
      if (p) renderPage(p);
    }
  }, { root: pdfView, rootMargin: '120% 0px' });
  for (const p of pdf.pages) pdf.observer.observe(p.el);

  pageSlider.min = 0;
  pageSlider.max = doc.numPages - 1;
  const saved = loadJson(PDF_POS_KEY, {})[book.id] || 1;
  pdfGoToPage(saved);
  rememberPdfMode(book, true);
  updatePdfButton(book);
  hideLoading();
  pdfView.focus({ preventScroll: true });
  return true;
}

// `quiet`: just tear down (switching books / reopening), don't touch the UI.
function exitPdfMode(quiet) {
  if (!pdf) return;
  if (pdf.observer) pdf.observer.disconnect();
  for (const p of pdf.pages) if (p.task) { try { p.task.cancel(); } catch {} }
  try { pdf.doc.destroy(); } catch {}
  pdf = null;
  pdfView.replaceChildren();
  pdfView.hidden = true;
  pdfZoomBar.hidden = true;
  readerScreen.classList.remove('is-pdf');
  if (!quiet) updatePdfButton(currentBook);
}

async function togglePdfMode() {
  if (!currentBook || !currentBook.pdf) return;
  if (isPdfMode()) {
    const book = currentBook;
    exitPdfMode();
    rememberPdfMode(book, false);
    // The text view may never have been laid out if the book opened in PDF mode.
    if (!pageFlip) {
      if (!(await ensureBookHtml(book))) return;
      showLoading('Laying out pages…');
      await nextPaint();
      try { await initFlipbook(book, getPosition(book.id)); } finally { hideLoading(); }
    } else {
      updatePageIndicator(pageFlip.getCurrentPageIndex(), pageFlip.getPageCount());
      pageSlider.max = pageFlip.getPageCount() - 1;
      pageSlider.value = pageFlip.getCurrentPageIndex();
    }
    updatePdfButton(book);
  } else {
    await enterPdfMode(currentBook);
  }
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

// ---- wiring ----
if (pdfBtn) pdfBtn.addEventListener('click', togglePdfMode);
if (pdfView) {
  let raf = 0;
  pdfView.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; onPdfScroll(); });
  }, { passive: true });
}
function pdfZoom(delta) {
  if (!pdf) return;
  const next = Math.min(Math.max(pdf.zoomIdx + delta, 0), ZOOMS.length - 1);
  if (next === pdf.zoomIdx) return;
  const keep = pdf.current || 1;
  pdf.zoomIdx = next;
  layoutPages();
  pdfGoToPage(keep);
}
document.getElementById('pdf-zoom-in').addEventListener('click', () => pdfZoom(1));
document.getElementById('pdf-zoom-out').addEventListener('click', () => pdfZoom(-1));
window.addEventListener('resize', () => {
  if (!pdf) return;
  const keep = pdf.current || 1;
  layoutPages();
  pdfGoToPage(keep);
});
