import type { FileHandle } from 'fs/promises';

interface Dimensions { width: number; height: number }

function imageSize(type: string, header: Buffer, length: number): Dimensions | undefined {
    if (type === 'VP8L' && length >= 6 && header[0] === 0x2f) {
        const bits = header.readUInt32LE(1);
        if (!(bits >>> 29)) return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (type === 'VP8 ' && length > 10 && header.readUIntBE(3, 3) === 0x9d012a) {
        const tag = header.readUIntLE(0, 3);
        const partition = tag >>> 5;
        const width = header.readUInt16LE(6) & 0x3fff, height = header.readUInt16LE(8) & 0x3fff;
        if (!(tag & 1) && (tag & 16) && partition && partition <= length - 10 && width && height) return { width, height };
    }
    return undefined;
}

// Walk RIFF boundaries, including the subchunks of every animation frame. Only
// headers are needed to validate the container; never decode or re-encode frames.
export async function isWebpBackground(file: FileHandle, header: Buffer, size: number) {
    if (header.length < 20 || header.toString('latin1', 0, 4) !== 'RIFF' || header.readUInt32LE(4) !== size - 8
        || header.toString('latin1', 8, 12) !== 'WEBP' || size % 2) return false;
    let base = 0, cache = header;
    async function read(offset: number, length: number) {
        if (offset < base || offset + length > base + cache.length) {
            base = offset;
            cache = Buffer.alloc(Math.min(size - base, 64 * 1024));
            const { bytesRead } = await file.read(cache, 0, cache.length, base);
            if (bytesRead !== cache.length) return null;
        }
        return cache.subarray(offset - base, offset - base + length);
    }

    // The top level may contain a still image or an animation. Inside ANMF
    // only a single image with optional alpha is allowed, never another ANMF.
    async function inspect(start: number, end: number, frame?: Dimensions): Promise<boolean> {
        let canvas = frame, flags = 0, metadata = 0;
        let image = false, alpha = false, animation = false, frames = 0;
        for (let offset = start; offset < end;) {
            if (end - offset < 8) return false;
            const chunk = await read(offset, Math.min(24, end - offset)); // eslint-disable-line no-await-in-loop
            if (!chunk) return false;
            const type = chunk.toString('latin1', 0, 4), length = chunk.readUInt32LE(4);
            const payload = offset + 8, next = payload + length + (length % 2);
            if (next > end || !length) return false;
            if (length % 2 && (await read(next - 1, 1))?.[0] !== 0) return false; // eslint-disable-line no-await-in-loop
            const data = chunk.subarray(8);
            if (type === 'VP8X') {
                if (frame || offset !== 12 || length !== 10 || (data.readUInt32LE(0) & ~0x3e)) return false;
                flags = data[0];
                canvas = { width: data.readUIntLE(4, 3) + 1, height: data.readUIntLE(7, 3) + 1 };
                if (canvas.width * canvas.height > 0xffffffff) return false;
            } else if (type === 'ANIM') {
                if (!(flags & 2) || length !== 6 || animation) return false;
                animation = true;
            } else if (type === 'ANMF') {
                if (!animation || length < 24 || (data[15] & ~3)) return false;
                const width = data.readUIntLE(6, 3) + 1, height = data.readUIntLE(9, 3) + 1;
                if (data.readUIntLE(0, 3) * 2 + width > canvas.width || data.readUIntLE(3, 3) * 2 + height > canvas.height) return false;
                if (!await inspect(payload + 16, payload + length, { width, height })) return false; // eslint-disable-line no-await-in-loop
                frames++;
            } else if (type === 'ALPH') {
                if (!canvas || image || alpha || (flags & 2) || length < 2 || (data[0] & 0xe2)) return false;
                if (!(data[0] & 1) && length !== 1 + canvas.width * canvas.height) return false;
                alpha = true;
            } else if (type === 'VP8 ' || type === 'VP8L') {
                if (image || (flags & 2) || (alpha && type === 'VP8L')) return false;
                const dimensions = imageSize(type, data, length);
                if (!dimensions || (canvas && (dimensions.width !== canvas.width || dimensions.height !== canvas.height))) return false;
                image = true;
            } else {
                const field = type === 'ICCP' ? 0x20 : type === 'EXIF' ? 8 : type === 'XMP ' ? 4 : 0;
                if (!(flags & field) || (metadata & field) || (type === 'ICCP' && (image || animation || alpha))) return false;
                metadata |= field;
            }
            offset = next;
        }
        return (flags & 0x2c) === metadata && (flags & 2 ? frames > 0 : image);
    }
    return inspect(12, size);
}
