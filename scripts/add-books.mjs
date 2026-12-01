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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EPUB_DIR = path.join(ROOT, 'source', 'epub');
const PRIVATE_DIR = path.join(ROOT, '..', 'Books-source');
const PRIVATE_URL = 'https://github.com/Gaurav-pasi/Books-source.git';
const CO_AUTHOR = '\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const inputs = args.filter((a) => !a.startsWith('--'));
const push = !flags.has('--no-push');
const force = flags.has('--force');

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
    return fs.readdirSync(abs).filter((f) => /\.(pdf|epub)$/i.test(f)).map((f) => path.join(abs, f));
  }
  return [abs];
}

fs.mkdirSync(EPUB_DIR, { recursive: true });
const added = [];
const flagged = [];
for (const file of inputs.flatMap(expand)) {
  const out = path.join(EPUB_DIR, `${cleanStem(file)}.epub`);
  if (/\.epub$/i.test(file)) {
    fs.copyFileSync(file, out);
    added.push(path.basename(out));
    console.log(`📗 ${path.basename(file)} → source/epub/`);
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
  if (r.status !== 0) {
    console.warn(`  ✗ failed: ${(r.stderr || '').trim().split('\n').pop()}`);
    flagged.push(`${path.basename(file)}: conversion failed`);
    continue;
  }
  const summary = (r.stdout || '').split('\n')[0];
  console.log(`  ✓ ${summary}`);
  const m = summary.match(/(\d+) chapters, (\d+) words/);
  if (m && (+m[1] <= 1 || +m[2] < 3000)) {
    flagged.push(`${path.basename(file)}: ${m[1]} chapter(s), ${m[2]} words — may be scanned or have no chapter list`);
  }
  added.push(path.basename(out));
}

console.log('\n🔒 Rebuilding encrypted library…');
run('node', ['scripts/encrypt.mjs']);
console.log('🧪 Running tests…');
run('npm', ['test', '--silent'], { shell: true });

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
git(ROOT, 'add', 'data', 'assets', 'index.html', 'sw.js', 'scripts', 'package.json', 'package-lock.json', '.gitignore');
if (git(ROOT, 'diff', '--cached', '--quiet').status !== 0) {
  git(ROOT, 'commit', '-q', '-m', `Update encrypted library${CO_AUTHOR}`);
  const p = git(ROOT, 'push', '-q', 'origin', 'main');
  if (p.status !== 0) throw new Error('public push failed: ' + p.stderr);
  console.log('  ✓ pushed');
} else {
  console.log('  (no changes)');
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
git(PRIVATE_DIR, 'add', '-A');
git(PRIVATE_DIR, 'add', '-f', 'source', '_ledger', 'docs', 'Transcripts', 'Books Pdf', 'SESSION_LOG.md', 'test-screenshots');
if (git(PRIVATE_DIR, 'ls-files', '.env').stdout.trim()) throw new Error('refusing: .env is tracked in private repo');
if (git(PRIVATE_DIR, 'diff', '--cached', '--quiet').status !== 0) {
  const msg = added.length ? `Add books: ${added.map((f) => f.replace(/\.epub$/i, '')).join(', ')}` : 'Sync library';
  git(PRIVATE_DIR, 'commit', '-q', '-m', msg + CO_AUTHOR);
  const p = git(PRIVATE_DIR, 'push', '-q', 'origin', 'main');
  if (p.status !== 0) throw new Error('private push failed: ' + p.stderr);
  console.log('  ✓ pushed');
} else {
  console.log('  (no changes)');
}
console.log('\n✅ Done. Open the app on any unlocked device — new books are on the "Full books" shelf.');
