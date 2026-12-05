// test/helpers/zip.mjs — read a ZIP back out of its central directory.
//
// Shared by packager.test.mjs (the ZIP writer itself) and schemaDiff.test.mjs
// (the .xlsx workbook, which is a ZIP).

import assert from 'node:assert/strict';

export async function readZipEntries(blob) {
  // Parse the central directory rather than trusting the local headers, since
  // that is what a real unzip tool reads to list contents.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const decoder = new TextDecoder();

  // End of central directory: signature 0x06054b50, scanned from the tail.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'no end-of-central-directory record found');

  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    assert.equal(view.getUint32(offset, true), 0x02014b50, 'bad central directory header signature');
    const compressionMethod = view.getUint16(offset + 10, true);
    const crc = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    entries.push({ name, compressionMethod, crc, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { bytes, view, entries };
}

/** One entry's text, inflating a deflated (method 8) entry. */
export async function entryText({ bytes, view, entries }, name) {
  const entry = entries.find((e) => e.name === name);
  assert.ok(entry, `no entry named ${name}`);
  const start = entry.localOffset + 30 + view.getUint16(entry.localOffset + 26, true) + view.getUint16(entry.localOffset + 28, true);
  let data = bytes.subarray(start, start + entry.compressedSize);
  if (entry.compressionMethod === 8) {
    data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  }
  return new TextDecoder().decode(data);
}
