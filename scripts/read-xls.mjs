/**
 * Minimal reader for legacy Excel .xls (BIFF8 inside an OLE2 compound file).
 * Returns the numeric cells of one sheet as rows[r][c]; text and blank cells
 * are left undefined. Enough for Shiller's ie_data.xls without adding a
 * dependency to the bake.
 */

const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;

function compoundStream(buf, wanted) {
  if (buf.readUInt32LE(0) !== 0xe011cfd0 || buf.readUInt32LE(4) !== 0xe11ab1a1)
    throw new Error("not an OLE2 .xls file");
  const ss = 1 << buf.readUInt16LE(0x1e);
  const sectorAt = (n) => (n + 1) * ss;

  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s !== FREE) fatSectors.push(s);
  }
  let difat = buf.readUInt32LE(0x44);
  let difatN = buf.readUInt32LE(0x48);
  while (difatN-- > 0 && difat !== END_OF_CHAIN && difat !== FREE) {
    const off = sectorAt(difat);
    for (let i = 0; i < ss / 4 - 1; i++) {
      const s = buf.readUInt32LE(off + i * 4);
      if (s !== FREE) fatSectors.push(s);
    }
    difat = buf.readUInt32LE(off + ss - 4);
  }
  const fat = [];
  for (const s of fatSectors) {
    const off = sectorAt(s);
    for (let i = 0; i < ss / 4; i++) fat.push(buf.readUInt32LE(off + i * 4));
  }
  const chain = (start) => {
    const parts = [];
    for (let s = start, guard = 0; s !== END_OF_CHAIN; s = fat[s]) {
      if (s == null || s === FREE || ++guard > fat.length) throw new Error("broken sector chain");
      parts.push(buf.subarray(sectorAt(s), sectorAt(s) + ss));
    }
    return Buffer.concat(parts);
  };

  const dir = chain(buf.readUInt32LE(0x30));
  const cutoff = buf.readUInt32LE(0x38);
  for (let off = 0; off + 128 <= dir.length; off += 128) {
    const nameLen = dir.readUInt16LE(off + 0x40);
    if (nameLen < 2) continue;
    const name = dir.toString("utf16le", off, off + nameLen - 2);
    if (!wanted.includes(name)) continue;
    const size = dir.readUInt32LE(off + 0x78);
    if (size < cutoff) throw new Error(`${name} stream is in the mini stream`);
    return chain(dir.readUInt32LE(off + 0x74)).subarray(0, size);
  }
  throw new Error(`no ${wanted.join("/")} stream`);
}

function rkValue(rk) {
  let v;
  if (rk & 0x02) {
    v = rk >> 2;
  } else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    v = b.readDoubleLE(0);
  }
  return rk & 0x01 ? v / 100 : v;
}

export function readXlsSheet(buf, sheetName) {
  const wb = compoundStream(buf, ["Workbook", "Book"]);
  let sheetPos = null;
  for (let p = 0; p + 4 <= wb.length; ) {
    const type = wb.readUInt16LE(p);
    const len = wb.readUInt16LE(p + 2);
    const d = p + 4;
    if (type === 0x0085) {
      const cch = wb.readUInt8(d + 6);
      const wide = wb.readUInt8(d + 7) & 0x01;
      const name = wide
        ? wb.toString("utf16le", d + 8, d + 8 + cch * 2)
        : wb.toString("latin1", d + 8, d + 8 + cch);
      if (name === sheetName) sheetPos = wb.readUInt32LE(d);
    }
    if (type === 0x000a) break;
    p = d + len;
  }
  if (sheetPos == null) throw new Error(`no sheet "${sheetName}"`);

  const rows = [];
  const put = (r, c, v) => {
    if (!Number.isFinite(v)) return;
    (rows[r] ||= [])[c] = v;
  };
  for (let p = sheetPos; p + 4 <= wb.length; ) {
    const type = wb.readUInt16LE(p);
    const len = wb.readUInt16LE(p + 2);
    const d = p + 4;
    if (type === 0x0203) {
      put(wb.readUInt16LE(d), wb.readUInt16LE(d + 2), wb.readDoubleLE(d + 6));
    } else if (type === 0x027e) {
      put(wb.readUInt16LE(d), wb.readUInt16LE(d + 2), rkValue(wb.readInt32LE(d + 6)));
    } else if (type === 0x00bd) {
      const r = wb.readUInt16LE(d);
      const c0 = wb.readUInt16LE(d + 2);
      const n = (len - 6) / 6;
      for (let i = 0; i < n; i++) put(r, c0 + i, rkValue(wb.readInt32LE(d + 4 + i * 6 + 2)));
    } else if (type === 0x0006) {
      // A cached formula result is a double unless its top two bytes are 0xFFFF.
      if (wb.readUInt16LE(d + 12) !== 0xffff)
        put(wb.readUInt16LE(d), wb.readUInt16LE(d + 2), wb.readDoubleLE(d + 6));
    } else if (type === 0x000a) {
      break;
    }
    p = d + len;
  }
  return rows;
}
