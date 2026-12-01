/* ============================================================
   On-device EPUB books.

   An EPUB opened here is parsed in the browser and stored in this browser's
   IndexedDB only. It is never uploaded, never encrypted into
   data/library.json, and never enters either git repo — it is a personal
   reading copy on one device, like opening a file in any e-reader app.

   No external libraries (the app loads nothing from a CDN): the zip is read
   with the built-in DecompressionStream, and the XHTML is parsed with
   DOMParser, which never runs scripts. Content is rebuilt through a strict
   allow-list, so nothing from the file except plain text and basic structure
   reaches the page.
   ============================================================ */
(function () {
  'use strict';

  // ---------- Zip ----------
  const u16 = (v, o) => v.getUint16(o, true);
  const u32 = (v, o) => v.getUint32(o, true);

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot unzip EPUB files (needs DecompressionStream).');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function readZip(buffer) {
    const view = new DataView(buffer);
    let eocd = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 66000); i--) {
      if (u32(view, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid EPUB (zip directory missing).');
    const count = u16(view, eocd + 10);
    let p = u32(view, eocd + 16);
    if (count === 0xffff || p === 0xffffffff) {
      throw new Error('This EPUB uses a very large zip format (ZIP64) that is not supported.');
    }
    const dec = new TextDecoder();
    const entries = new Map();
    try {
      for (let n = 0; n < count; n++) {
        if (u32(view, p) !== 0x02014b50) throw new Error('bad entry');
        const flags = u16(view, p + 8);
        const method = u16(view, p + 10);
        const csize = u32(view, p + 20);
        const nameLen = u16(view, p + 28);
        const extraLen = u16(view, p + 30);
        const commentLen = u16(view, p + 32);
        const local = u32(view, p + 42);
        const name = dec.decode(new Uint8Array(buffer, p + 46, nameLen));
        entries.set(name, { method, csize, local, encrypted: (flags & 1) === 1 });
        p += 46 + nameLen + extraLen + commentLen;
      }
    } catch {
      throw new Error('Damaged EPUB (the zip file is incomplete or corrupt).');
    }
    return {
      has: (name) => entries.has(name),
      async text(name) {
        const e = entries.get(name);
        if (!e) return null;
        if (e.encrypted) throw new Error('This EPUB is password-protected.');
        let raw;
        try {
          if (u32(view, e.local) !== 0x04034b50) throw new Error('bad header');
          const start = e.local + 30 + u16(view, e.local + 26) + u16(view, e.local + 28);
          if (start + e.csize > buffer.byteLength) throw new Error('truncated');
          raw = new Uint8Array(buffer, start, e.csize);
        } catch {
          throw new Error('Damaged EPUB (the zip file is incomplete or corrupt).');
        }
        if (e.method !== 0 && e.method !== 8) throw new Error(`Unsupported compression in ${name}.`);
        let bytes;
        try {
          bytes = e.method === 0 ? raw : await inflateRaw(raw);
        } catch (err) {
          if (/DecompressionStream/.test(err && err.message)) throw err;
          throw new Error(`Damaged EPUB (could not unzip ${name}).`);
        }
        return new TextDecoder('utf-8').decode(bytes);
      },
    };
  }

  // ---------- Paths / XML ----------
  function resolvePath(base, href) {
    const parts = (base ? base.split('/').slice(0, -1) : []).concat(href.split('#')[0].split('/'));
    const out = [];
    for (const seg of parts) {
      if (seg === '..') out.pop();
      else if (seg && seg !== '.') out.push(decodeURIComponent(seg));
    }
    return out.join('/');
  }
  const parseXml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  function parseDoc(s) {
    let d = new DOMParser().parseFromString(s, 'application/xhtml+xml');
    if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(s, 'text/html');
    return d;
  }
  const byLocal = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));
  const textOf = (el) => (el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '');

  // ---------- Sanitising ----------
  const KEEP = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
    'em', 'strong', 'b', 'i', 'u', 'small', 'sub', 'sup', 'br', 'hr', 'pre', 'code',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'figcaption', 'dl', 'dt', 'dd']);
  const DROP = new Set(['script', 'style', 'link', 'meta', 'head', 'title', 'iframe', 'object',
    'embed', 'form', 'input', 'button', 'select', 'textarea', 'svg', 'math', 'img', 'image',
    'video', 'audio', 'canvas', 'template', 'noscript', 'nav']);
  const BLOCKISH = new Set(['div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'figure', 'body']);

  // Rebuild `src` into `dst` keeping only allow-listed tags and no attributes
  // (except <ol start>). Text is copied as text, so nothing executable survives.
  function cleanInto(src, dst, doc) {
    for (const node of Array.from(src.childNodes)) {
      if (node.nodeType === 3) {
        dst.appendChild(doc.createTextNode(node.nodeValue));
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = (node.localName || node.nodeName).toLowerCase();
      if (DROP.has(tag)) continue;
      if (KEEP.has(tag)) {
        const map = { b: 'strong', i: 'em', u: 'em' };
        const el = doc.createElement(map[tag] || tag);
        if (tag === 'ol' && /^\d+$/.test(node.getAttribute('start') || '')) el.setAttribute('start', node.getAttribute('start'));
        cleanInto(node, el, doc);
        dst.appendChild(el);
      } else if (BLOCKISH.has(tag)) {
        // Unwrap containers. A container holding only inline text becomes a <p>.
        const hasBlock = Array.from(node.children).some((c) => {
          const t = c.localName.toLowerCase();
          return KEEP.has(t) && !['em', 'strong', 'b', 'i', 'u', 'small', 'sub', 'sup', 'br', 'code'].includes(t) || BLOCKISH.has(t);
        });
        if (hasBlock) cleanInto(node, dst, doc);
        else if (textOf(node)) {
          const p = doc.createElement('p');
          cleanInto(node, p, doc);
          dst.appendChild(p);
        }
      } else {
        cleanInto(node, dst, doc); // inline wrappers (span, a, font…): keep the text
      }
    }
  }

  // ---------- EPUB ----------
  async function tocTitles(zip, opfPath, opf, manifest) {
    const titles = new Map();
    const add = (href, label) => {
      const key = resolvePath(href.navBase, href.value);
      if (label && !titles.has(key)) titles.set(key, label);
    };
    const navItem = byLocal(opf, 'item').find((i) => /\bnav\b/.test(i.getAttribute('properties') || ''));
    if (navItem) {
      const navPath = resolvePath(opfPath, navItem.getAttribute('href'));
      const nav = await zip.text(navPath);
      if (nav) for (const a of byLocal(parseDoc(nav), 'a')) {
        if (a.getAttribute('href')) add({ navBase: navPath, value: a.getAttribute('href') }, textOf(a));
      }
    }
    const ncxId = (byLocal(opf, 'spine')[0] || { getAttribute: () => null }).getAttribute('toc');
    if (ncxId && manifest.get(ncxId)) {
      const ncxPath = manifest.get(ncxId).path;
      const ncx = await zip.text(ncxPath);
      if (ncx) for (const np of byLocal(parseXml(ncx), 'navPoint')) {
        const src = byLocal(np, 'content')[0];
        const label = byLocal(np, 'text')[0];
        if (src) add({ navBase: ncxPath, value: src.getAttribute('src') || '' }, textOf(label));
      }
    }
    return titles;
  }

  function slug(s, used) {
    let base = (s || 'section').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'section';
    let id = base, n = 2;
    while (used.has(id)) id = `${base}-${n++}`;
    used.add(id);
    return id;
  }

  async function hashBuffer(buffer) {
    const d = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(d)).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  const COVERS = [
    'linear-gradient(135deg, #1b2a24 0%, #2f4a3f 45%, #7aa08c 100%)',
    'linear-gradient(135deg, #261a2e 0%, #4a2f5c 45%, #9b7bb5 100%)',
    'linear-gradient(135deg, #2b1a10 0%, #5c3a1e 45%, #c28a4e 100%)',
    'linear-gradient(135deg, #10202b 0%, #1f3f55 45%, #5f8fa8 100%)',
    'linear-gradient(135deg, #2a1216 0%, #5a2430 45%, #b06a6f 100%)',
  ];

  async function parseEpub(file) {
    const buffer = await file.arrayBuffer();
    const zip = await readZip(buffer);
    const container = await zip.text('META-INF/container.xml');
    if (!container) throw new Error('Not an EPUB (META-INF/container.xml missing).');

    // DRM (Adobe, Apple, Kobo…) encrypts the chapter files themselves; they'd
    // decode to garbage. Font obfuscation is also listed here and is harmless.
    if (zip.has('META-INF/rights.xml')) {
      throw new Error('This EPUB is DRM-protected, so it can’t be opened here. Use a DRM-free copy.');
    }
    const encXml = zip.has('META-INF/encryption.xml') ? await zip.text('META-INF/encryption.xml') : '';
    if (encXml) {
      const uris = [...encXml.matchAll(/CipherReference[^>]*URI\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
      if (uris.some((u) => !/\.(ttf|otf|woff2?|eot)$/i.test(u))) {
        throw new Error('This EPUB is DRM-protected, so it can’t be opened here. Use a DRM-free copy.');
      }
    }
    const rootfile = byLocal(parseXml(container), 'rootfile')[0];
    const opfPath = rootfile && rootfile.getAttribute('full-path');
    const opfText = opfPath && (await zip.text(opfPath));
    if (!opfText) throw new Error('EPUB package file missing.');
    const opf = parseXml(opfText);

    const title = textOf(byLocal(opf, 'title')[0]) || file.name.replace(/\.epub$/i, '');
    const author = textOf(byLocal(opf, 'creator')[0]);
    const manifest = new Map();
    for (const it of byLocal(opf, 'item')) {
      manifest.set(it.getAttribute('id'), {
        path: resolvePath(opfPath, it.getAttribute('href') || ''),
        type: it.getAttribute('media-type') || '',
      });
    }
    const titles = await tocTitles(zip, opfPath, opf, manifest);

    const out = document.implementation.createHTMLDocument('');
    const root = out.createElement('div');
    for (const ref of byLocal(opf, 'itemref')) {
      if ((ref.getAttribute('linear') || 'yes') === 'no') continue;
      const item = manifest.get(ref.getAttribute('idref'));
      if (!item || !/html/.test(item.type)) continue;
      const src = await zip.text(item.path);
      if (!src) continue;
      const doc = parseDoc(src);
      const body = doc.body || byLocal(doc, 'body')[0];
      if (!body) continue;
      const part = out.createElement('div');
      cleanInto(body, part, out);
      if (!textOf(part)) continue;

      // Every spine document starts a chapter: make sure it opens with an <h1>
      // (the reader breaks pages and builds Contents from h1–h3).
      const tocName = titles.get(item.path) || '';
      const first = part.firstElementChild;
      if (!part.querySelector('h1')) {
        if (first && /^H[2-6]$/.test(first.tagName)) {
          const h1 = out.createElement('h1');
          while (first.firstChild) h1.appendChild(first.firstChild);
          first.replaceWith(h1);
        } else if (tocName) {
          const h1 = out.createElement('h1');
          h1.textContent = tocName;
          part.insertBefore(h1, part.firstChild);
        }
      }
      while (part.firstChild) root.appendChild(part.firstChild);
    }
    if (!textOf(root)) throw new Error('No readable text found in this EPUB.');

    // Drop empty paragraphs and give headings stable ids for Contents/bookmarks.
    root.querySelectorAll('p').forEach((p) => { if (!textOf(p) && !p.querySelector('br')) p.remove(); });
    const used = new Set();
    root.querySelectorAll('h1, h2, h3').forEach((h) => h.setAttribute('id', slug(textOf(h), used)));

    const hash = await hashBuffer(buffer);
    return {
      id: `local-${hash}`,
      title,
      author: author || 'Unknown author',
      subtitle: '',
      cover: COVERS[parseInt(hash.slice(0, 2), 16) % COVERS.length],
      html: root.innerHTML,
      local: true,
      addedAt: Date.now(),
    };
  }

  // ---------- Storage (separate DB from the decryption key) ----------
  const DB = 'private-library-local';
  const STORE = 'books';
  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function run(mode, fn) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Storage aborted (device storage full?)'));
      });
    } finally {
      db.close();
    }
  }

  window.LocalBooks = {
    parseEpub,
    async list() {
      try {
        const all = (await run('readonly', (s) => s.getAll())) || [];
        return all.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
      } catch {
        return [];
      }
    },
    save: (book) => run('readwrite', (s) => s.put(book)),
    remove: (id) => run('readwrite', (s) => s.delete(id)),
  };
})();
