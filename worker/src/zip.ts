// Streamed ZIP64 writer for originals already in R2 (STORE, no compression).
// Sizes and CRC-32 come precomputed from the NAS (asset.orig_size / orig_crc32),
// so the Worker only pipes R2 bodies: almost no CPU, exact Content-Length.

export interface ZipEntry {
  name: string;
  size: number;
  crc32: number;
  /** DOS timestamp source; null = 1980-01-01. */
  date: Date | null;
}

const LOCAL_HEADER = 30;
const LOCAL_EXTRA = 20; // zip64: id, size, uncompressed(8), compressed(8)
const CENTRAL_HEADER = 46;
const CENTRAL_EXTRA = 28; // zip64: id, size, uncompressed(8), compressed(8), offset(8)
const ZIP64_EOCD = 56;
const ZIP64_LOCATOR = 20;
const EOCD = 22;
const UTF8_FLAG = 0x0800;
const VERSION = 45;
const encoder = new TextEncoder();

function dosDateTime(date: Date | null): { time: number; day: number } {
  const value = date && date.getUTCFullYear() >= 1980 ? date : new Date(Date.UTC(1980, 0, 1));
  const time = (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | Math.floor(value.getUTCSeconds() / 2);
  const day = ((value.getUTCFullYear() - 1980) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate();
  return { time, day };
}

function u64(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
  view.setUint32(offset + 4, Math.floor(value / 0x1_0000_0000), true);
}

/** Exact byte length of the archive for these entries. */
export function zipLength(entries: ZipEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name).length;
    total += LOCAL_HEADER + name + LOCAL_EXTRA + entry.size;
    total += CENTRAL_HEADER + name + CENTRAL_EXTRA;
  }
  return total + ZIP64_EOCD + ZIP64_LOCATOR + EOCD;
}

export function localHeader(entry: ZipEntry): Uint8Array {
  const name = encoder.encode(entry.name);
  const out = new Uint8Array(LOCAL_HEADER + name.length + LOCAL_EXTRA);
  const view = new DataView(out.buffer);
  const { time, day } = dosDateTime(entry.date);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, VERSION, true);
  view.setUint16(6, UTF8_FLAG, true);
  view.setUint16(8, 0, true); // STORE
  view.setUint16(10, time, true);
  view.setUint16(12, day, true);
  view.setUint32(14, entry.crc32 >>> 0, true);
  view.setUint32(18, 0xffffffff, true);
  view.setUint32(22, 0xffffffff, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, LOCAL_EXTRA, true);
  out.set(name, LOCAL_HEADER);
  const extra = LOCAL_HEADER + name.length;
  view.setUint16(extra, 0x0001, true);
  view.setUint16(extra + 2, 16, true);
  u64(view, extra + 4, entry.size);
  u64(view, extra + 12, entry.size);
  return out;
}

/** Central directory + ZIP64 end records, given each entry's local header offset. */
export function zipTrailer(entries: ZipEntry[], offsets: number[], centralStart: number): Uint8Array {
  const parts: Uint8Array[] = [];
  let centralSize = 0;
  entries.forEach((entry, index) => {
    const name = encoder.encode(entry.name);
    const out = new Uint8Array(CENTRAL_HEADER + name.length + CENTRAL_EXTRA);
    const view = new DataView(out.buffer);
    const { time, day } = dosDateTime(entry.date);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, VERSION, true);
    view.setUint16(6, VERSION, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, time, true);
    view.setUint16(14, day, true);
    view.setUint32(16, entry.crc32 >>> 0, true);
    view.setUint32(20, 0xffffffff, true);
    view.setUint32(24, 0xffffffff, true);
    view.setUint16(28, name.length, true);
    view.setUint16(30, CENTRAL_EXTRA, true);
    view.setUint16(32, 0, true); // comment
    view.setUint16(34, 0, true); // disk
    view.setUint16(36, 0, true); // internal attributes
    view.setUint32(38, 0, true); // external attributes
    view.setUint32(42, 0xffffffff, true);
    out.set(name, CENTRAL_HEADER);
    const extra = CENTRAL_HEADER + name.length;
    view.setUint16(extra, 0x0001, true);
    view.setUint16(extra + 2, 24, true);
    u64(view, extra + 4, entry.size);
    u64(view, extra + 12, entry.size);
    u64(view, extra + 20, offsets[index] ?? 0);
    parts.push(out);
    centralSize += out.length;
  });

  const end = new Uint8Array(ZIP64_EOCD + ZIP64_LOCATOR + EOCD);
  const view = new DataView(end.buffer);
  const zip64Start = centralStart + centralSize;
  view.setUint32(0, 0x06064b50, true);
  u64(view, 4, ZIP64_EOCD - 12);
  view.setUint16(12, VERSION, true);
  view.setUint16(14, VERSION, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  u64(view, 24, entries.length);
  u64(view, 32, entries.length);
  u64(view, 40, centralSize);
  u64(view, 48, centralStart);
  view.setUint32(56, 0x07064b50, true);
  view.setUint32(60, 0, true);
  u64(view, 64, zip64Start);
  view.setUint32(72, 1, true);
  view.setUint32(76, 0x06054b50, true);
  view.setUint16(80, 0, true);
  view.setUint16(82, 0, true);
  view.setUint16(84, 0xffff, true);
  view.setUint16(86, 0xffff, true);
  view.setUint32(88, 0xffffffff, true);
  view.setUint32(92, 0xffffffff, true);
  view.setUint16(96, 0, true);
  parts.push(end);

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    merged.set(part, at);
    at += part.length;
  }
  return merged;
}

/**
 * Writes the archive into `writable`, fetching each body with `open(index)`.
 * A body shorter or longer than its declared size aborts the stream, so a
 * changed file never produces a silently corrupt ZIP.
 */
export async function writeZip(
  entries: ZipEntry[],
  open: (index: number) => Promise<ReadableStream<Uint8Array> | null>,
  writable: WritableStream<Uint8Array>,
): Promise<void> {
  const writer = writable.getWriter();
  const offsets: number[] = [];
  let position = 0;
  try {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index] as ZipEntry;
      offsets.push(position);
      const header = localHeader(entry);
      await writer.write(header);
      position += header.length;
      const body = await open(index);
      if (!body) throw new Error(`missing ${entry.name}`);
      let written = 0;
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.length;
        if (written > entry.size) throw new Error(`size changed: ${entry.name}`);
        await writer.write(value);
      }
      if (written !== entry.size) throw new Error(`size changed: ${entry.name}`);
      position += written;
    }
    await writer.write(zipTrailer(entries, offsets, position));
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    throw error;
  }
}
