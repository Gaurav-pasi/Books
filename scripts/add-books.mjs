// One command to add full books to the encrypted library and publish them.
//
//   npm run add -- "C:\path\Book.pdf" "C:\path\Other.epub" "C:\folder\of\books"
//   npm run add -- --no-push ...      (build locally, don't push)
//   npm run add -- --force ...        (re-convert PDFs that were converted before)
//   npm run sync                      (rebuild + push, no new books)
//
// What it does:
//   1. PDF  -> EPUB via scripts/pdf2epub.py, saved in source/epub/
//      EPUB -> copied into source/epub/
//   2. Rebuilds the encrypted library (scripts/encrypt.mjs). Unlocked devices
//      stay unlocked: the salt is reused.
//   3. Runs the tests.
//   4. Pushes the PUBLIC repo (ciphertext only, generic commit message, so no
//      titles appear there) and syncs the PRIVATE Books-source repo (the
//      EPUBs + sources), cloned next to this folder as ../Books-source.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeEpub } from './lib-epub.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EPUB_DIR = path.join(ROOT, 'source', 'epub');
const PDF_DIR = path.join(ROOT, 'source', 'pdf');
const META_PATH = path.join(ROOT, 'source', 'epub-meta.json');
const PRIVATE_DIR = path.join(ROOT, '..', 'Books-source');
const PRIVATE_URL = 'https://github.com/Gaurav-pasi/Books-source.git';
const CO_AUTHOR = '\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]));
const flagValue = (name) => { const a = args.find((x) => x.startsWith(`${name}=`)); return a ? a.slice(name.length + 1) : ''; };
const inputs = args.filter((a) => !a.startsWith('--'));
const push = !flags.has('--no-push');
const force = flags.has('--force');
const shelf = flagValue('--shelf');      // e.g. --shelf="Interview prep"
const author = flagValue('--author');    // default author for .html inputs

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    if (opts.capture) process.stderr.write((r.stdout || '') + (r.stderr || ''));
    throw new Error(`${cmd} ${cmdArgs.join(' ')} failed`);
  }
  return r;
}
const git = (cwd, ...a) => run('git', a, { cwd, capture: true, allowFail: true });

// Tidy names from download sites: "_OceanofPDF.com_Foo_-_Bar", "(Z-Library)".
function cleanStem(file) {
  return path.basename(file, path.extname(file))
    .replace(/_?OceanofPDF[._]com_?/gi, '')
    .replace(/\(Z-Library\)( \(\d+\))?/gi, '')
    .replace(/\bz[ _]?library[ _]sk,?|\b1lib\b/gi, '')
    .replace(/@\w+/g, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s,]+$/, '')
    .trim();
}

// "Atomic Habits (James Clear)" -> title + author hints for the converter.
// "(ENGLISH)" and similar are language tags, not authors.
function hintsFromStem(stem) {
  const m = stem.match(/^(.*?)\s*\(([^)]+)\)/);
  if (!m) return { title: '', author: '' };
  const author = m[2].replace(/[,\s]+$/, '').trim();
  const isLang = /^(english|hindi|en|hi|translated|unabridged)$/i.test(author);
  return { title: m[1].trim(), author: isLang ? '' : author };
}

function expand(p) {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) { console.warn(`⚠ Not found: ${p}`); return []; }
  if (fs.statSync(abs).isDirectory()) {
    return fs.readdirSync(abs).filter((f) => /\.(pdf|epub|html?)$/i.test(f)).map((f) => path.join(abs, f));
  }
  if (!/\.(pdf|epub|html?)$/i.test(abs)) { console.warn(`⚠ Skipping ${path.basename(abs)}: only .pdf, .epub and .html files can be added`); return []; }
  return [abs];
}

const meta = fs.existsSync(META_PATH) ? JSON.parse(fs.readFileSync(META_PATH, 'utf8')) : {};
function setMeta(epubName, patch) {
  meta[epubName] = { ...(meta[epubName] || {}), ...patch };
}

// Below this many words a "book" is almost certainly a scanned PDF (images of
// pages, no text layer). Adding it would publish an empty book, so skip it.
const MIN_WORDS = 1500;

fs.mkdirSync(EPUB_DIR, { recursive: true });
fs.mkdirSync(PDF_DIR, { recursive: true });
const added = [];
const flagged = [];
const files = inputs.flatMap(expand);
// "Guide.html" + "Guide.pdf": the HTML gives the clean reflowed text, the
// PDF is kept only as the "Original PDF" view.
const htmlStems = new Set(files.filter((f) => /\.html?$/i.test(f)).map((f) => cleanStem(f)));
for (const file of files) {
  const stem = cleanStem(file);
  const out = path.join(EPUB_DIR, `${stem}.epub`);
  const epubName = path.basename(out);
  if (shelf) setMeta(epubName, { shelf });
  if (/\.epub$/i.test(file)) {
    fs.copyFileSync(file, out);
    added.push(epubName);
    console.log(`📗 ${path.basename(file)} → source/epub/`);
    continue;
  }
  if (/\.html?$/i.test(file)) {
    const src = fs.readFileSync(file, 'utf8');
    const rawTitle = (src.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || stem;
    // <title> text is HTML-encoded ("&amp;"); makeEpub encodes it again.
    const title = rawTitle.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
    fs.writeFileSync(out, makeEpub({ title: title.replace(/\s+/g, ' ').trim(), author: author || 'Unknown', html: src }));
    added.push(epubName);
    console.log(`🌐 ${path.basename(file)} → source/epub/${epubName}`);
    continue;
  }
  // PDF: always keep the original for the "Original PDF" view.
  fs.copyFileSync(file, path.join(PDF_DIR, `${stem}.pdf`));
  if (htmlStems.has(stem)) {
    console.log(`📎 ${path.basename(file)} kept as the original PDF for ${stem}`);
    continue;
  }
  if (fs.existsSync(out) && !force) {
    console.log(`↷ ${path.basename(out)} already converted (use --force to redo)`);
    continue;
  }
  console.log(`📄 Converting ${path.basename(file)} …`);
  const hint = hintsFromStem(cleanStem(file));
  const pyArgs = [path.join(ROOT, 'scripts', 'pdf2epub.py'), file, out];
  if (hint.title) pyArgs.push('--title', hint.title);
  if (hint.author) pyArgs.push('--author', hint.author);
  const r = run('python', pyArgs, {
    capture: true, allowFail: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error) {
    throw new Error('Python is not installed or not on PATH (needed to convert PDFs; install Python 3 and `pip install pypdf`).');
  }
  if (r.status !== 0) {
    const why = (r.stderr || '').trim().split('\n').pop() || 'unknown error';
    const hint = /No module named 'pypdf'/.test(r.stderr || '') ? ' — run: pip install pypdf'
      : /encrypt|decrypt|password/i.test(r.stderr || '') ? ' — the PDF is password-protected' : '';
    console.warn(`  ✗ failed: ${why}${hint}`);
    flagged.push(`${path.basename(file)}: conversion failed${hint}`);
    fs.rmSync(out, { force: true });
    continue;
  }
  const summary = (r.stdout || '').split('\n')[0];
  const m = summary.match(/(\d+) chapters, (\d+) words/);
  if (!m || +m[2] < MIN_WORDS) {
    fs.rmSync(out, { force: true });
    console.warn(`  ✗ skipped: only ${m ? m[2] : 0} words of text — probably a scanned PDF (pages are images).`);
    flagged.push(`${path.basename(file)}: skipped — no text layer (scanned). Needs OCR first.`);
    continue;
  }
  console.log(`  ✓ ${summary}`);
  if (+m[1] <= 1) {
    flagged.push(`${path.basename(file)}: added as one long chapter (no chapter list found) — use Contents to jump between sections`);
  }
  added.push(path.basename(out));
}

if (Object.keys(meta).length) fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + '\n');

console.log('\n🔒 Rebuilding encrypted library…');
run('node', ['scripts/encrypt.mjs']);
console.log('🧪 Running tests…');
run('npm', ['test', '--silent'], { shell: true });
console.log('🔎 Verifying what will be published…');
run('node', ['scripts/verify-library.mjs']); // decrypts every file; stops before any push on failure

if (flagged.length) {
  console.log('\n⚠ Check these:');
  for (const f of flagged) console.log(`  - ${f}`);
}

if (!push) {
  console.log('\n✅ Built locally (not pushed).');
  process.exit(0);
}

// ---- Public repo: ciphertext + app code only. Generic message (no titles).
console.log('\n⬆ Publishing public repo…');
git(ROOT, 'add', '-A', 'data', 'assets', 'index.html', 'sw.js', 'manifest.webmanifest', 'favicon.svg', 'scripts', 'package.json', 'package-lock.json', '.gitignore');
if (git(ROOT, 'diff', '--cached', '--quiet').status !== 0) {
  git(ROOT, 'commit', '-q', '-m', `Update encrypted library${CO_AUTHOR}`);
}
pushIfAhead(ROOT, 'public');

// Push whenever local is ahead of GitHub — including a commit left behind by
// an earlier run whose push failed (e.g. offline).
function pushIfAhead(dir, label) {
  git(dir, 'fetch', '-q', 'origin');
  const ahead = +(git(dir, 'rev-list', '--count', 'origin/main..HEAD').stdout || '0').trim();
  if (!ahead) { console.log('  (nothing new)'); return; }
  const p = git(dir, 'push', '-q', 'origin', 'main');
  if (p.status !== 0) throw new Error(`${label} push failed (${(p.stderr || '').trim()}). Your commit is saved; run \`npm run sync\` again when online.`);
  console.log(`  ✓ pushed ${ahead} commit${ahead === 1 ? '' : 's'}`);
}

// ---- Private repo: everything except secrets and dependencies.
console.log('⬆ Syncing private Books-source repo…');
if (!fs.existsSync(path.join(PRIVATE_DIR, '.git'))) {
  const c = run('git', ['clone', '-q', PRIVATE_URL, PRIVATE_DIR], { capture: true, allowFail: true });
  if (c.status !== 0) throw new Error('could not clone private repo: ' + c.stderr);
}
git(PRIVATE_DIR, 'pull', '-q', '--ff-only');
// File-by-file mirror (fs.cpSync trips over some Unicode names on Windows).
// Only copies files that are new or changed; never copies secrets/deps.
const SKIP_TOP = new Set(['.git', 'node_modules', '.env']);
function mirror(srcDir, dstDir, top) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (top && SKIP_TOP.has(ent.name)) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) { mirror(s, d, false); continue; }
    if (!ent.isFile()) continue;
    const ss = fs.statSync(s);
    if (fs.existsSync(d)) {
      const ds = fs.statSync(d);
      if (ds.size === ss.size && ds.mtimeMs >= ss.mtimeMs) continue;
    }
    fs.copyFileSync(s, d);
  }
}
mirror(ROOT, PRIVATE_DIR, true);
// The mirror only adds/updates. In folders the build manages, also delete
// what's gone locally (a removed book, a replaced ciphertext file).
for (const rel of ['data/books', 'source/epub']) {
  const src = path.join(ROOT, rel);
  const dst = path.join(PRIVATE_DIR, rel);
  if (!fs.existsSync(dst)) continue;
  const keep = new Set(fs.existsSync(src) ? fs.readdirSync(src) : []);
  for (const f of fs.readdirSync(dst)) if (!keep.has(f)) fs.rmSync(path.join(dst, f), { force: true });
}
git(PRIVATE_DIR, 'add', '-A');
// Force-add the private-only (gitignored) folders that exist; a missing one
// would make `git add` fail as a whole and silently add nothing.
const privateOnly = ['source', '_ledger', 'docs', 'Transcripts', 'Books Pdf', 'SESSION_LOG.md', 'test-screenshots']
  .filter((p) => fs.existsSync(path.join(PRIVATE_DIR, p)));
const fa = git(PRIVATE_DIR, 'add', '-A', '-f', ...privateOnly);
if (fa.status !== 0) throw new Error('could not stage private files: ' + fa.stderr);
if (git(PRIVATE_DIR, 'ls-files', '.env').stdout.trim()) throw new Error('refusing: .env is tracked in private repo');
if (git(PRIVATE_DIR, 'diff', '--cached', '--quiet').status !== 0) {
  const msg = added.length ? `Add books: ${added.map((f) => f.replace(/\.epub$/i, '')).join(', ')}` : 'Sync library';
  git(PRIVATE_DIR, 'commit', '-q', '-m', msg + CO_AUTHOR);
}
pushIfAhead(PRIVATE_DIR, 'private');
console.log('\n✅ Done. Open the app on any unlocked device — new books are on the "Full books" shelf.');
