// A small, uncompressed ZIP for the playground's already compressed assets.
// Inputs have short ASCII names, fit in memory and never exceed four entries.
export async function bundle(files) {
  const parts = [], directory = [];
  let offset = 0, length = 0;
  for (const {name, blob} of files) {
    const filename = new TextEncoder().encode(name);
    let crc = -1;
    for (const b of new Uint8Array(await blob.arrayBuffer())) {
      crc ^= b;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(12, 33, true); // 1980-01-01
    local.setUint32(14, ~crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, filename.length, true);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(local.buffer, 4));
    central.setUint32(42, offset, true);
    parts.push(local.buffer, filename, blob);
    directory.push(central.buffer, filename);
    offset += 30 + filename.length + blob.size;
    length += 46 + filename.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, length, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], {type:"application/zip"});
}
