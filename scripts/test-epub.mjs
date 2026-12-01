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
  for (const [name, text] of files) {
    const raw = Buffer.from(text, 'utf8');
    const stored = name === 'mimetype';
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
  assert.equal(book.title, 'Test Book');
  assert.ok(!/script|onclick|onerror|iframe|<img|javascript:|style=|<a /i.test(book.html), 'unsafe markup survived: ' + book.html);
  assert.equal(w.pwned, undefined, 'script executed');
  assert.match(book.html, /<strong>bold<\/strong>/);
  assert.equal(div.querySelectorAll('h1').length, 2, 'each spine item should open with an h1');
  assert.equal(div.querySelector('h1').textContent, 'Opening', 'nav title used for a chapter with no heading');
  assert.ok(div.querySelector('ol[start="3"]'), 'ol start kept');
  assert.ok([...div.querySelectorAll('h1,h2,h3')].every((h) => h.id), 'headings need ids');
  console.log('all epub tests passed');
}
