import { open } from 'fs/promises';

interface Box { type: string, start: number, end: number }

// Read a box header independently of its payload so a large mdat can be skipped.
function boxAt(header: Buffer, offset: number, limit: number): Box | null {
    if (header.length < 8) return null;
    let size = header.readUInt32BE(0);
    const headerSize = size === 1 ? 16 : 8;
    if (header.length < headerSize) return null;
    if (size === 1) size = Number(header.readBigUInt64BE(8));
    else size ||= limit - offset;
    if (!Number.isSafeInteger(size) || size < headerSize || size > limit - offset) return null;
    return { type: header.toString('latin1', 4, 8), start: offset + headerSize, end: offset + size };
}

function* children(bytes: Buffer, parent: Box, skip = 0) {
    for (let offset = parent.start + skip; offset < parent.end;) {
        const box = boxAt(bytes.subarray(offset, parent.end), offset, parent.end);
        if (!box) return;
        yield box;
        offset = box.end;
    }
}

function child(bytes: Buffer, parent: Box, type: string, skip = 0) {
    for (const box of children(bytes, parent, skip)) if (box.type === type) return box;
    return null;
}

function hasAvcParameters(bytes: Buffer, config: Box) {
    if (config.end - config.start < 7 || bytes[config.start] !== 1) return false;
    let offset = config.start + 6;
    for (const type of [7, 8]) { // AVC sequence and picture parameter sets.
        if (offset >= config.end) return false;
        const count = type === 7 ? bytes[config.start + 5] & 31 : bytes[offset++];
        if (!count) return false;
        for (let i = 0; i < count; i++) {
            if (offset + 2 >= config.end) return false;
            const length = bytes.readUInt16BE(offset);
            offset += 2;
            if (!length || length > config.end - offset || (bytes[offset] & 31) !== type) return false;
            offset += length;
        }
    }
    return true;
}

function firstAvcSample(movie: Buffer, data: Box[]) {
    for (const track of children(movie, { type: 'moov', start: 0, end: movie.length })) {
        if (track.type !== 'trak') continue;
        const media = child(movie, track, 'mdia');
        const handler = media && child(movie, media, 'hdlr');
        if (!handler || handler.end - handler.start < 12 || movie.toString('latin1', handler.start + 8, handler.start + 12) !== 'vide') continue;
        const info = child(movie, media, 'minf');
        const table = info && child(movie, info, 'stbl');
        if (!table) continue;
        const descriptions = child(movie, table, 'stsd');
        const sizes = child(movie, table, 'stsz');
        const offsets = child(movie, table, 'stco') || child(movie, table, 'co64');
        if (!descriptions || descriptions.end - descriptions.start < 8 || movie.readUInt32BE(descriptions.start + 4) !== 1
            || !sizes || sizes.end - sizes.start < 12 || !movie.readUInt32BE(sizes.start + 8) || !offsets) continue;
        const wide = offsets.type === 'co64';
        if (offsets.end - offsets.start < (wide ? 16 : 12) || !movie.readUInt32BE(offsets.start + 4)) continue;
        const chunk = wide ? Number(movie.readBigUInt64BE(offsets.start + 8)) : movie.readUInt32BE(offsets.start + 8);
        const sampleSize = movie.readUInt32BE(sizes.start + 4) || (sizes.end - sizes.start >= 16 && movie.readUInt32BE(sizes.start + 12));
        if (!sampleSize || !data.some((box) => box.start <= chunk && chunk + sampleSize <= box.end)) continue;
        const avc = child(movie, descriptions, 'avc1', 8);
        if (!avc || avc.end - avc.start < 78 || !movie.readUInt16BE(avc.start + 24) || !movie.readUInt16BE(avc.start + 26)) continue;
        const config = child(movie, avc, 'avcC', 78);
        if (config && hasAvcParameters(movie, config)) {
            const lengthBytes = (movie[config.start + 4] & 3) + 1;
            if (lengthBytes !== 3 && sampleSize > lengthBytes) return { chunk, sampleSize, lengthBytes };
        }
    }
    return null;
}

/** Apple exports sometimes mark an H.264 MP4 with the QuickTime brand. Verify the actual video track. */
export async function isQuickTimeAvcBackground(path: string) {
    const file = await open(path, 'r');
    try {
        const { size } = await file.stat();
        const data: Box[] = [];
        let movie: Box | undefined;
        const header = Buffer.alloc(16);
        let offset = 0;
        for (let count = 0; offset < size && count < 512; count++) {
            // Each header gives the offset of the next read.
            const { bytesRead } = await file.read(header, 0, header.length, offset); // eslint-disable-line no-await-in-loop
            const box = boxAt(header.subarray(0, bytesRead), offset, size);
            if (!box) return false;
            if (box.type === 'moov') {
                if (movie || box.end - box.start > 4 * 1024 * 1024) return false;
                movie = box;
            }
            if (box.type === 'mdat' && box.end > box.start) data.push(box);
            offset = box.end;
        }
        if (offset !== size || !data.length || !movie) return false;
        const bytes = Buffer.alloc(movie.end - movie.start);
        const read = await file.read(bytes, 0, bytes.length, movie.start);
        const sample = read.bytesRead === bytes.length && firstAvcSample(bytes, data);
        if (!sample) return false;
        const { chunk, sampleSize, lengthBytes } = sample;
        const prefix = await file.read(header, 0, lengthBytes + 1, chunk);
        if (prefix.bytesRead !== lengthBytes + 1) return false;
        const nalSize = header.readUIntBE(0, lengthBytes);
        const nalType = header[lengthBytes] & 31;
        return nalSize > 0 && nalSize <= sampleSize - lengthBytes && !(header[lengthBytes] & 128) && nalType > 0 && nalType < 24;
    } finally { await file.close(); }
}
