// Build script: reads source MD files, renders to HTML, paginates, encrypts with AES-256-GCM
// using PBKDF2-derived key, writes data/library.json (the encrypted blob served publicly).
//
// Run with: npm run encrypt
// Requires: .env file with LIBRARY_PASSWORD

import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import 'dotenv/config';
import { parseEpubFile, countWords } from './lib-epub.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT = path.join(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'source');
const EPUB_DIR = path.join(SOURCE_DIR, 'epub');           // full books (private, gitignored)
const PDF_DIR = path.join(SOURCE_DIR, 'pdf');             // their original PDFs (optional)
const DATA_DIR = path.join(ROOT, 'data');
const BOOKS_DIR = path.join(DATA_DIR, 'books');            // one encrypted file per full book

const PASSWORD = process.env.LIBRARY_PASSWORD;
if (!PASSWORD) {
  console.error('❌ LIBRARY_PASSWORD missing. Create a .env file (see .env.example).');
  process.exit(1);
}

const ITERATIONS = 310000;          // OWASP-recommended for PBKDF2-SHA256 (2024+)
const SALT_BYTES = 16;
const IV_BYTES = 12;

const subtle = globalThis.crypto.subtle;

function bufToB64(buf) {
  return Buffer.from(buf).toString('base64');
}

async function deriveKey(password, salt) {
  const km = await subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    km,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptString(plaintext, key) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return { iv: bufToB64(iv), data: bufToB64(new Uint8Array(ct)) };
}

// GFM-compatible slugify: matches the format used by GitHub-style anchor links
// in the source MD's TOC (e.g., "1. The Bedrock — Why" → "1-the-bedrock--why").
// Single \s (not \s+) is intentional so consecutive spaces from stripped
// punctuation (em-dashes, periods) produce double hyphens like GFM.
function addHeadingIds(html) {
  const seen = Object.create(null);
  return html.replace(/<(h[1-6])>([\s\S]*?)<\/\1>/g, (_m, tag, inner) => {
    const text = inner.replace(/<[^>]+>/g, '');
    let slug = text.toLowerCase().trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s/g, '-');
    if (!slug) slug = 'section';
    if (seen[slug] !== undefined) {
      seen[slug]++;
      slug = `${slug}-${seen[slug]}`;
    } else {
      seen[slug] = 0;
    }
    return `<${tag} id="${slug}">${inner}</${tag}>`;
  });
}

// Pre-process MD-rendered HTML into a clean stream the client can paginate.
// We do NOT pre-split into fixed pages here — the client paginates dynamically
// based on actual rendered height per device, so content reflows like a real book.
function preparePages(html) {
  return addHeadingIds(html.trim());
}

async function main() {
  console.log('📖 Building encrypted library...\n');

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const metaPath = path.join(SOURCE_DIR, 'books-meta.json');
  if (!fs.existsSync(metaPath)) {
    console.error(`❌ books-meta.json not found at ${metaPath}`);
    process.exit(1);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));

  marked.setOptions({ gfm: true, breaks: false });

  const books = [];
  for (const bookMeta of meta.books) {
    const mdPath = path.join(SOURCE_DIR, bookMeta.file);
    if (!fs.existsSync(mdPath)) {
      console.warn(`⚠ Skipping ${bookMeta.id}: source file missing (${mdPath})`);
      continue;
    }

    const md = fs.readFileSync(mdPath, 'utf-8');
    const html = marked.parse(md);
    const bookHtml = preparePages(html);

    books.push({
      id: bookMeta.id,
      title: bookMeta.title,
      subtitle: bookMeta.subtitle || '',
      author: bookMeta.author || '',
      cover: bookMeta.cover || 'linear-gradient(135deg, #2c1810, #6b3410)',
      html: bookHtml,
    });

    const kb = (bookHtml.length / 1024).toFixed(1);
    console.log(`  ✓ ${bookMeta.title} → ${kb} KB of HTML (paginated client-side)`);
  }

  if (books.length === 0) {
    console.error('❌ No books built. Check source/books-meta.json and source/*.md.');
    process.exit(1);
  }

  // Keep the salt across rebuilds. A new salt changes the derived key, which
  // logs every device out; reusing it means adding a book never forces you to
  // retype the password on your phone. (The salt is public by design, and
  // every payload still gets a fresh random IV.) REKEY=1 forces a new salt,
  // e.g. after changing the password.
  const outPath = path.join(DATA_DIR, 'library.json');
  let salt = null;
  let prevPlain = null;
  if (process.env.REKEY !== '1' && fs.existsSync(outPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
      const prevSalt = Buffer.from(prev.salt, 'base64');
      const prevKey = await deriveKey(PASSWORD, prevSalt);
      const prevBytes = await subtle.decrypt(
        { name: 'AES-GCM', iv: Buffer.from(prev.library.iv, 'base64') },
        prevKey,
        Buffer.from(prev.library.data, 'base64')
      ); // proves the password still matches this salt
      prevPlain = new TextDecoder().decode(prevBytes);
      salt = new Uint8Array(prevSalt);
      console.log('🔑 Reusing existing salt — unlocked devices stay unlocked.');
    } catch {
      console.log('🔑 Existing library uses a different password — generating a new salt.');
    }
  }
  if (!salt) salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await deriveKey(PASSWORD, salt);

  // ---- Full books from source/epub/*.epub -------------------------------
  // Each is encrypted into its own file, downloaded only when opened. File
  // names are an HMAC of the content under the password, so the public repo
  // shows no titles, and an unchanged book keeps its file (no re-download).
  // A new salt means a new key, so every book file must be re-encrypted.
  const epubMetaPath = path.join(SOURCE_DIR, 'epub-meta.json');
  const epubMeta = fs.existsSync(epubMetaPath) ? JSON.parse(fs.readFileSync(epubMetaPath, 'utf-8')) : {};
  if (!fs.existsSync(BOOKS_DIR)) fs.mkdirSync(BOOKS_DIR, { recursive: true });
  const saltTag = Buffer.from(salt).toString('base64');
  const liveFiles = new Set();
  const epubs = fs.existsSync(EPUB_DIR)
    ? fs.readdirSync(EPUB_DIR).filter((f) => f.toLowerCase().endsWith('.epub')).sort()
    : [];
  if (epubs.length) console.log(`\n📚 Full books (${epubs.length}):`);
  const seenTitles = new Map();   // "title|author" -> file, to skip duplicates
  const usedIds = new Set(books.map((b) => b.id));
  for (const f of epubs) {
    let parsed;
    try {
      parsed = await parseEpubFile(path.join(EPUB_DIR, f));
    } catch (err) {
      console.warn(`  ⚠ Skipping ${f}: ${err.message}`);
      continue;
    }
    const over = epubMeta[f] || {};
    // The same book from two folders (or two downloads) appears once.
    const dupKey = `${(over.title || parsed.title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}|${(over.author || parsed.author || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`;
    if (seenTitles.has(dupKey)) {
      console.warn(`  ⚠ Skipping ${f}: same book as ${seenTitles.get(dupKey)}`);
      continue;
    }
    seenTitles.set(dupKey, f);
    const name = createHmac('sha256', `${PASSWORD}|${saltTag}|book-file`).update(parsed.html).digest('hex').slice(0, 32);
    const rel = `data/books/${name}.json`;
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      const enc = await encryptString(JSON.stringify({ html: parsed.html }), key);
      fs.writeFileSync(abs, JSON.stringify(enc));
    }
    liveFiles.add(`${name}.json`);
    const title = over.title || parsed.title;
    // Stable id (reading position + bookmarks key off it). Non-Latin titles
    // slug to nothing, so fall back to the file name; never reuse an id.
    let slug = title.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60);
    if (!slug) slug = createHash('sha256').update(f).digest('hex').slice(0, 12);
    let id = `full-${slug}`;
    for (let n = 2; usedIds.has(id); n++) id = `full-${slug}-${n}`;
    usedIds.add(id);
    const words = countWords(parsed.html);

    // The original PDF (source/pdf/<same name>.pdf), for the "Original PDF"
    // view: raw bytes, encrypted as binary (12-byte IV + AES-GCM ciphertext)
    // so a 6 MB PDF doesn't grow by a third as base64.
    let pdf = null;
    let pdfSize = 0;
    const pdfPath = path.join(PDF_DIR, f.replace(/\.epub$/i, '.pdf'));
    if (fs.existsSync(pdfPath)) {
      const bytes = fs.readFileSync(pdfPath);
      const pname = createHmac('sha256', `${PASSWORD}|${saltTag}|pdf-file`).update(bytes).digest('hex').slice(0, 32);
      pdf = `data/books/${pname}.bin`;
      const pabs = path.join(ROOT, pdf);
      if (!fs.existsSync(pabs)) {
        const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
        fs.writeFileSync(pabs, Buffer.concat([Buffer.from(iv), Buffer.from(ct)]));
      }
      liveFiles.add(`${pname}.bin`);
      pdfSize = bytes.length;
    }

    books.push({
      id,
      kind: 'full',
      shelf: over.shelf || 'Full books',
      title,
      subtitle: over.subtitle || '',
      author: over.author || parsed.author,
      cover: over.cover || parsed.cover,
      src: rel,
      words,
      ...(pdf ? { pdf, pdfSize } : {}),
    });
    console.log(`  ✓ ${title} — ${words.toLocaleString()} words${pdf ? ` + original PDF (${(pdfSize / 1048576).toFixed(1)} MB)` : ''}`);
  }
  // Drop encrypted files for books that were removed or changed.
  for (const f of fs.readdirSync(BOOKS_DIR)) {
    if (/\.(json|bin)$/.test(f) && !liveFiles.has(f)) fs.unlinkSync(path.join(BOOKS_DIR, f));
  }

  // Encrypt the library index (notes books inline + full-book pointers)
  const library = JSON.stringify({ books });
  if (prevPlain === library) {
    // Same content: keep the existing ciphertext so nothing changes on disk,
    // nothing gets committed, and no device re-downloads the library.
    console.log(`\n🔒 Library unchanged (${books.length} books) — data/library.json left as is.\n`);
    return;
  }
  const encrypted = await encryptString(library, key);

  const output = {
    v: 1,
    kdf: 'PBKDF2',
    iterations: ITERATIONS,
    hash: 'SHA-256',
    cipher: 'AES-GCM',
    saltBytes: SALT_BYTES,
    ivBytes: IV_BYTES,
    salt: bufToB64(salt),
    library: encrypted,
  };

  const payload = JSON.stringify(output);
  fs.writeFileSync(outPath, payload);

  // Content hash lets the client request library.json?v=<hash> and cache the
  // (large, growing) blob indefinitely, instead of re-downloading it on every
  // unlock. Only this tiny file needs to be fetched fresh.
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16);
  fs.writeFileSync(
    path.join(DATA_DIR, 'version.json'),
    JSON.stringify({ hash, builtAt: new Date().toISOString() })
  );

  const sizeKB = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`\n🔒 Encrypted library written to data/library.json (${sizeKB} KB)`);
  console.log(`   Content hash: ${hash}`);
  console.log(`   Cipher: AES-256-GCM | KDF: PBKDF2-SHA256 × ${ITERATIONS.toLocaleString()} iterations`);
  console.log(`   ${books.length} book(s) packed.\n`);
}

main().catch((err) => {
  console.error('❌ Build failed:', err);
  process.exit(1);
});
