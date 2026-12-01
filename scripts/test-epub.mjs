// Parses an EPUB with assets/js/epub.js inside jsdom and reports what the
// reader would get. Usage: node scripts/test-epub.mjs <file.epub>
// With no argument it builds a tiny EPUB (including hostile markup) and
// checks that only safe structure survives.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal zip writer (deflate) for the built-in fixture.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text, opts = {}] of files) {
    const raw = Buffer.from(text, 'utf8');
    const stored = name === 'mimetype' || opts.store;
    const data = stored ? raw : zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(stored ? 0 : 8, 8);
    h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(stored ? 0 : 8, 10);
    c.writeUInt32LE(crc32(raw), 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, nameBuf, data); centrals.push(c, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const fixture = () => zip([
  ['mimetype', 'application/epub+zip'],
  ['META-INF/container.xml', '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>'],
  ['OPS/book.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test Book</dc:title><dc:creator>A. Writer</dc:creator></metadata>
    <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="text/b.xhtml" media-type="application/xhtml+xml"/></manifest>
    <spine><itemref idref="a"/><itemref idref="b"/></spine></package>`],
  ['OPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="text/a.xhtml">Opening</a></li><li><a href="text/b.xhtml#x">Second Part</a></li></ol></nav></body></html>'],
  ['OPS/text/a.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><script>window.pwned=1</script></head><body>
    <div class="x"><p onclick="alert(1)" style="color:red">Hello <b>bold</b> <a href="javascript:alert(1)">link</a>.</p>
    <img src="x" onerror="window.pwned=2"/><iframe src="https://evil.example"></iframe><p>Second para.</p></div></body></html>`],
  ['OPS/text/b.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Part Two</h2><div>Inline only text</div><ol start="3"><li>three</li></ol></body></html>'],
]);

const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
const w = dom.window;
Object.assign(w, { Blob: globalThis.Blob, Response: globalThis.Response, DecompressionStream: globalThis.DecompressionStream, TextDecoder: globalThis.TextDecoder });
Object.defineProperty(w, 'crypto', { value: globalThis.crypto });
w.eval(fs.readFileSync(path.join(ROOT, 'assets/js/epub.js'), 'utf8'));

const arg = process.argv[2];
const bytes = arg ? fs.readFileSync(arg) : fixture();
const file = { name: arg ? path.basename(arg) : 'test.epub', arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
const t0 = Date.now();
const book = await w.LocalBooks.parseEpub(file);
const div = w.document.createElement('div');
div.innerHTML = book.html;
const words = div.textContent.split(/\s+/).filter(Boolean).length;
console.log(`${book.title} — ${book.author} | ${words} words | ${div.querySelectorAll('h1').length} h1, ${div.querySelectorAll('h2,h3').length} h2/h3 | ${(book.html.length / 1024).toFixed(0)} KB | ${Date.now() - t0} ms`);

if (!arg) {
  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
  };
  const parse = (buf, name = 't.epub') =>
    w.LocalBooks.parseEpub({ name, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
  const htmlOf = (b) => { const d = w.document.createElement('div'); d.innerHTML = b.html; return d; };
  const CONTAINER = ['META-INF/container.xml', '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>'];
  const opf = (items, spine, extra = '', meta = '<dc:title>T</dc:title>') =>
    ['OPS/book.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${meta}</metadata><manifest>${items}</manifest><spine ${extra}>${spine}</spine></package>`];
  const page = (body) => `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`;
  const rejects = async (buf, re) => {
    let err = null;
    try { await parse(buf); } catch (e) { err = e; }
    assert.ok(err, 'expected an error');
    assert.match(err.message, re);
  };

  await check('hostile markup is stripped, structure kept', async () => {
    assert.equal(book.title, 'Test Book');
    assert.ok(!/script|onclick|onerror|iframe|<img|javascript:|style=|<a /i.test(book.html), 'unsafe markup survived: ' + book.html);
    assert.equal(w.pwned, undefined, 'script executed');
    assert.match(book.html, /<strong>bold<\/strong>/);
    assert.ok(div.querySelector('ol[start="3"]'), 'ol start kept');
  });
  await check('every spine document opens a chapter (h1), nav title used', async () => {
    assert.equal(div.querySelectorAll('h1').length, 2);
    assert.equal(div.querySelector('h1').textContent, 'Opening');
    assert.ok([...div.querySelectorAll('h1,h2,h3')].every((h) => h.id), 'headings need ids');
  });
  await check('random bytes are rejected with a clear message', () =>
    rejects(Buffer.from('this is not a zip file at all, just text'), /Not a valid EPUB/));
  await check('a zip without container.xml is rejected', () =>
    rejects(zip([['mimetype', 'application/epub+zip'], ['hello.txt', 'hi']]), /Not an EPUB/));
  await check('a truncated EPUB is rejected as damaged (no hang/crash)', () => {
    const full = fixture();
    return rejects(full.subarray(0, Math.floor(full.length * 0.6)), /Not a valid EPUB|Damaged/);
  });
  await check('a corrupted entry is reported as damaged', () => {
    const full = Buffer.from(fixture());
    const at = full.indexOf(Buffer.from('OPS/text/a.xhtml')) + 40; // inside the first deflated chapter
    for (let i = 0; i < 30; i++) full[at + i] ^= 0xff;
    return rejects(full, /Damaged|No readable text/);
  });
  await check('DRM-protected EPUB (encryption.xml on chapters) is refused', () =>
    rejects(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      ['META-INF/encryption.xml', '<encryption><EncryptedData><CipherData><CipherReference URI="OPS/a.xhtml"/></CipherData></EncryptedData></encryption>'],
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>'),
      ['OPS/a.xhtml', page('<p>garbage</p>')]]), /DRM/));
  await check('font obfuscation alone is NOT treated as DRM', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      ['META-INF/encryption.xml', '<encryption><EncryptedData><CipherData><CipherReference URI="OPS/f.otf"/></CipherData></EncryptedData></encryption>'],
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>'),
      ['OPS/a.xhtml', page('<h1>One</h1><p>Readable.</p>')]]));
    assert.match(b.html, /Readable/);
  });
  await check('Adobe rights.xml is refused as DRM', () =>
    rejects(zip([['mimetype', 'application/epub+zip'], CONTAINER, ['META-INF/rights.xml', '<rights/>'],
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>'),
      ['OPS/a.xhtml', page('<p>x</p>')]]), /DRM/));
  await check('images-only EPUB says there is no readable text', () =>
    rejects(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>'),
      ['OPS/a.xhtml', page('<img src="p1.jpg"/><svg><text>x</text></svg>')]]), /No readable text/));
  await check('EPUB 2 with only an NCX table of contents gets chapter titles', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>',
        '<itemref idref="a"/>', 'toc="ncx"'),
      ['OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>From NCX</text></navLabel><content src="a.xhtml"/></navPoint></navMap></ncx>'],
      ['OPS/a.xhtml', page('<p>Body only.</p>')]]));
    assert.equal(htmlOf(b).querySelector('h1').textContent, 'From NCX');
  });
  await check('relative ../ and %20 paths resolve; missing spine files are skipped', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="a" href="../OPS/My%20Chapter.xhtml" media-type="application/xhtml+xml"/><item id="gone" href="nope.xhtml" media-type="application/xhtml+xml"/>',
        '<itemref idref="gone"/><itemref idref="a"/>'),
      ['OPS/My Chapter.xhtml', page('<h1>Found</h1><p>Yes.</p>')]]));
    assert.match(b.html, /Found/);
  });
  await check('uncompressed (stored) chapters are read', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>'),
      ['OPS/a.xhtml', page('<h1>Stored</h1><p>Plain.</p>'), { store: true }]]));
    assert.match(b.html, /Plain/);
  });
  await check('duplicate and non-Latin headings still get unique ids', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>', '<itemref idref="a"/>', '', '<dc:title>गीता</dc:title>'),
      ['OPS/a.xhtml', page('<h1>अध्याय</h1><p>x</p><h2>Same</h2><p>y</p><h2>Same</h2><p>z</p><h2>अध्याय</h2><p>w</p>')]]));
    const ids = [...htmlOf(b).querySelectorAll('h1,h2,h3')].map((h) => h.id);
    assert.equal(new Set(ids).size, ids.length, `ids not unique: ${ids}`);
    assert.equal(b.title, 'गीता');
  });
  await check('same file twice gets the same id (re-adding replaces, not duplicates)', async () => {
    const f = fixture();
    assert.equal((await parse(f)).id, (await parse(f)).id);
  });
  await check('linear="no" spine items (e.g. pop-up notes) are left out', async () => {
    const b = await parse(zip([['mimetype', 'application/epub+zip'], CONTAINER,
      opf('<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="n" href="n.xhtml" media-type="application/xhtml+xml"/>',
        '<itemref idref="a"/><itemref idref="n" linear="no"/>'),
      ['OPS/a.xhtml', page('<h1>Main</h1><p>Text.</p>')], ['OPS/n.xhtml', page('<p>Footnote popup</p>')]]));
    assert.doesNotMatch(b.html, /Footnote popup/);
  });

  console.log(failed ? `\n${failed} epub test(s) failed` : '\nall epub tests passed');
  if (failed) process.exit(1);
}
