import { createHash } from 'node:crypto';
import { openSync, closeSync, readSync, writeSync } from 'node:fs';

const [archive] = process.argv.slice(2);
const fd = openSync(archive, 'r+');
const assert = (value, message) => { if (!value) throw new Error(message); };
const digest = (data) => createHash('sha256').update(data).digest('hex');
function read(position, length) {
  const buffer = Buffer.alloc(length);
  assert(readSync(fd, buffer, 0, length, position) === length, 'Truncated OpenCode ASAR');
  return buffer;
}

try {
  const prefix = read(0, 16);
  const size = prefix.readUInt32LE(12);
  assert(prefix.readUInt32LE(0) === 4 && size > 0 && size < 8 * 1024 ** 2, 'Unexpected OpenCode ASAR header');
  const header = JSON.parse(read(16, size).toString('utf8'));
  const main = header.files.out.files.main.files;
  const candidates = Object.entries(main).filter(([name]) => /^desktop-[\w-]+\.js$/u.test(name));
  assert(candidates.length === 1, 'Unexpected OpenCode Desktop entry');
  const dataStart = 8 + prefix.readUInt32LE(4);
  const writes = [];
  function patch(entry, source, pattern, replacement, already) {
    const matches = [...source.matchAll(pattern)];
    if (matches.length === 0 && source.includes(already)) return;
    assert(matches.length === 1, `Unsupported OpenCode patch ${already}`);
    const offset = dataStart + Number(entry.offset);
    const original = read(offset, entry.size);
    assert(entry.integrity.algorithm === 'SHA256' && entry.integrity.hash === digest(original), 'Unexpected OpenCode integrity record');
    const patched = Buffer.from(source.replace(pattern, (match) => {
      assert(Buffer.byteLength(replacement) <= Buffer.byteLength(match), 'OpenCode patch exceeds its archive slot');
      return replacement + ' '.repeat(Buffer.byteLength(match) - Buffer.byteLength(replacement));
    }), 'utf8');
    assert(patched.length === original.length, 'OpenCode patch changed archive layout');
    entry.integrity.hash = digest(patched);
    entry.integrity.blocks = entry.integrity.blocks.map((_, index) => {
      const start = index * entry.integrity.blockSize;
      return digest(patched.subarray(start, start + entry.integrity.blockSize));
    });
    writes.push({ offset, patched });
  }
  const [, desktop] = candidates[0];
  patch(desktop, read(dataStart + Number(desktop.offset), desktop.size).toString('utf8'),
    /\([\w$]+\.isPackaged\|\|process\.env\.OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION!==`1`\)&&(?=[\w$]+\.setAsDefaultProtocolClient\(`opencode`\))/gu,
    'false&&', 'false&&                                                                           L.setAsDefaultProtocolClient(`opencode`)');

  const modeMarker = 'fitMenuToOptions:!0,get title(){return t.t(`ui.promptInput.chooseAgent`)},keybind:[`Mod`,`.`],control:e';
  const modeBridge = 'fitMenuToOptions:!0,title:`Режим`,keybind:[`Mod`,`.`],get control(){return window.hMode?.(e)??e}';
  const previousBridge = 'fitMenuToOptions:!0,title:"Режим",keybind:[`Mod`,`.`],control:window.hMode?.(e)??e';
  const previousPadded = previousBridge + ' '.repeat(Buffer.byteLength(modeMarker) - Buffer.byteLength(previousBridge));
  const renderer = header.files.out.files.renderer.files.assets.files;
  const selectors = Object.entries(renderer).flatMap(([name, entry]) => {
    if (!name.endsWith('.js') || !entry.offset || entry.unpacked) return [];
    const bytes = read(dataStart + Number(entry.offset), entry.size);
    return [modeMarker, modeBridge, previousPadded].some((marker) => bytes.includes(marker))
      ? [{ entry, source: bytes.toString('utf8') }] : [];
  });
  assert(selectors.length === 1, 'Unsupported OpenCode composer mode selector');
  const [{ entry, source }] = selectors;
  patch(entry, source, new RegExp([modeMarker, previousPadded].map(RegExp.escape).join('|'), 'gu'), modeBridge, modeBridge);
  const updated = Buffer.from(JSON.stringify(header), 'utf8');
  assert(updated.length === size, 'OpenCode Desktop patch changed header length');
  for (const { offset, patched } of writes) writeSync(fd, patched, 0, patched.length, offset);
  writeSync(fd, updated, 0, updated.length, 16);
} finally {
  closeSync(fd);
}
