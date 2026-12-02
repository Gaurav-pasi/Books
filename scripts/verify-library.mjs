// Decrypts what would be published and checks it end to end, the way a
// device would see it. Run before every push (add-books does this) or with
// `npm run verify`. Needs LIBRARY_PASSWORD in .env.
//
// Fails (exit 1) when:
//   - library.json doesn't decrypt with the password
//   - a full book points at a missing file, or its file doesn't decrypt
//   - a book has no text, no chapter heading, or duplicate heading ids
//   - two books share an id
//   - data/books holds files no book points to
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const subtle = globalThis.crypto.subtle;
const problems = [];
const fail = (m) => problems.push(m);

const PASSWORD = process.env.LIBRARY_PASSWORD;
if (!PASSWORD) {
  console.error('❌ LIBRARY_PASSWORD missing (.env)');
  process.exit(1);
}

const b = (s) => Buffer.from(s, 'base64');
async function decrypt(key, enc) {
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b(enc.iv) }, key, b(enc.data));
  return JSON.parse(new TextDecoder().decode(plain));
}

const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8'));
const km = await subtle.importKey('raw', new TextEncoder().encode(PASSWORD), 'PBKDF2', false, ['deriveKey']);
const key = await subtle.deriveKey(
  { name: 'PBKDF2', salt: b(meta.salt), iterations: meta.iterations, hash: meta.hash || 'SHA-256' },
  km, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
);

let lib;
try {
  lib = await decrypt(key, meta.library);
} catch {
  console.error('❌ data/library.json does not decrypt with the password in .env');
  process.exit(1);
}

const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/version.json'), 'utf8'));
const { createHash } = await import('node:crypto');
const actual = createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data/library.json'), 'utf8')).digest('hex').slice(0, 16);
if (version.hash !== actual) fail(`data/version.json hash ${version.hash} ≠ library.json ${actual} (devices would cache the wrong file)`);

function checkHtml(book, html) {
  if (!html || !html.replace(/<[^>]+>/g, '').trim()) return fail(`${book.title}: no text`);
  if (!/<h1[\s>]/.test(html)) fail(`${book.title}: no chapter (h1) heading`);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) fail(`${book.title}: duplicate heading ids (${[...new Set(dup)].slice(0, 3).join(', ')})`);
  if (/<script|\son\w+=|javascript:/i.test(html)) fail(`${book.title}: unsafe markup in book text`);
}

const ids = new Set();
const referenced = new Set();
let full = 0;
for (const book of lib.books) {
  if (ids.has(book.id)) fail(`duplicate book id ${book.id}`);
  ids.add(book.id);
  if (book.src) {
    full++;
    referenced.add(path.basename(book.src));
    const file = path.join(ROOT, book.src);
    if (!fs.existsSync(file)) { fail(`${book.title}: missing ${book.src}`); continue; }
    try {
      const { html } = await decrypt(key, JSON.parse(fs.readFileSync(file, 'utf8')));
      checkHtml(book, html);
    } catch {
      fail(`${book.title}: ${book.src} does not decrypt`);
    }
    if (book.pdf) {
      referenced.add(path.basename(book.pdf));
      const pfile = path.join(ROOT, book.pdf);
      if (!fs.existsSync(pfile)) { fail(`${book.title}: missing ${book.pdf}`); continue; }
      try {
        const raw = fs.readFileSync(pfile);
        const plain = Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12)));
        if (plain.subarray(0, 5).toString() !== '%PDF-') fail(`${book.title}: original PDF decrypts but isn't a PDF`);
        if (book.pdfSize && plain.length !== book.pdfSize) fail(`${book.title}: PDF size mismatch`);
      } catch {
        fail(`${book.title}: ${book.pdf} does not decrypt`);
      }
    }
  } else {
    checkHtml(book, book.html);
  }
}

const booksDir = path.join(ROOT, 'data/books');
if (fs.existsSync(booksDir)) {
  for (const f of fs.readdirSync(booksDir)) {
    if (!referenced.has(f)) fail(`orphan file data/books/${f} (no book points to it)`);
  }
}

if (problems.length) {
  console.error(`❌ Library check failed (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`✅ Library verified: ${lib.books.length - full} notes books + ${full} full books decrypt and look right.`);
