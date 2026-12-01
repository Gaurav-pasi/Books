// Runs the browser EPUB parser (assets/js/epub.js) under jsdom, so the build
// and the in-app "Open EPUB" shelf share one parser and one allow-list
// sanitiser.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let win = null;
export function epubWindow() {
  if (win) return win;
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  win = dom.window;
  Object.assign(win, {
    Blob: globalThis.Blob,
    Response: globalThis.Response,
    DecompressionStream: globalThis.DecompressionStream,
    TextDecoder: globalThis.TextDecoder,
  });
  Object.defineProperty(win, 'crypto', { value: globalThis.crypto });
  win.eval(fs.readFileSync(path.join(ROOT, 'assets/js/epub.js'), 'utf8'));
  return win;
}

export async function parseEpubBytes(bytes, name) {
  const w = epubWindow();
  const file = {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
  return w.LocalBooks.parseEpub(file);
}

export async function parseEpubFile(filePath) {
  return parseEpubBytes(fs.readFileSync(filePath), path.basename(filePath));
}

export function countWords(html) {
  const div = epubWindow().document.createElement('div');
  div.innerHTML = html;
  return div.textContent.split(/\s+/).filter(Boolean).length;
}
