import { deduplicateFilename } from './utils.js';

const UINT32_MAX = 0xffffffff;
const UTF8_FLAG = 0x0800;
const DOS_DATE = 0x0021; // 1980-01-01

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value;
});

async function crc32(blob) {
  let crc = UINT32_MAX;
  for await (const chunk of blob.stream()) {
    for (const byte of chunk) {
      crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    }
  }
  return (crc ^ UINT32_MAX) >>> 0;
}

export async function createZip(files) {
  if (files.length >= 0xffff) throw new RangeError('Too many ZIP entries');

  const encoder = new TextEncoder();
  const names = new Set();
  let localSize = 0;
  let directorySize = 0;
  const entries = files.map(({ name, blob }) => {
    const safeName = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '_').trim();
    const filename = encoder.encode(deduplicateFilename(
      /^\.*$/.test(safeName) ? 'unnamed-file' : safeName,
      names
    ));
    if (filename.length > 0xffff) throw new RangeError('ZIP filename is too long');

    const offset = localSize;
    localSize += 30 + filename.length + blob.size;
    directorySize += 46 + filename.length;
    return { filename, blob, offset };
  });

  if (localSize + directorySize + 22 >= UINT32_MAX) {
    throw new RangeError('ZIP exceeds the 4 GiB size limit');
  }

  const contents = [];
  const directory = [];
  for (const { filename, blob, offset } of entries) {
    const crc = await crc32(blob);

    // ZIP method 0 stores the original bytes, including already compressed media.
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, UTF8_FLAG, true);
    local.setUint16(12, DOS_DATE, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, filename.length, true);
    contents.push(local.buffer, filename, blob);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    // The central directory repeats the local metadata after its extra version field.
    new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(local.buffer, 4, 26));
    central.setUint32(42, offset, true);
    directory.push(central.buffer, filename);
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, localSize, true);

  return new Blob(contents.concat(directory, end.buffer), { type: 'application/zip' });
}
