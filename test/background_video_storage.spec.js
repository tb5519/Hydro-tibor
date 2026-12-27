const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { describe, it } = require('node:test');
const { transformSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const appRequire = createRequire(path.join(root, 'packages/hydrooj/package.json'));
class ValidationError extends Error {}
class NotFoundError extends Error {}
const stamp = '1791763200000-12345678-1234-4234-8234-123456789abc';
const prefix = 'domain/class-a/home-video';
const videoPath = `${prefix}-${stamp}.mp4`;
const framePath = `${prefix}-poster-${stamp}.jpg`;
const badgePrefix = 'domain/class-a/badge/12/profile-video';
const webpPath = `${badgePrefix}-${stamp}.webp`;
const lossy = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const lossless = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAfQsRL1sP+BiOh/AAA=', 'base64');
function riffChunk(tag, ...parts) {
    const payload = Buffer.concat(parts);
    const header = Buffer.alloc(8);
    header.write(tag);
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}
const riff = (...chunks) => riffChunk('RIFF', Buffer.from('WEBP'), ...chunks);
const extended = (flags, size = 1) => riffChunk('VP8X', Buffer.from([flags, 0, 0, 0, size - 1, 0, 0, size - 1, 0, 0]));
const animation = riffChunk('ANIM', Buffer.alloc(6));
const frame = (image = lossy, size = 1) => riffChunk('ANMF', Buffer.from([0, 0, 0, 0, 0, 0, size - 1, 0, 0, size - 1, 0, 0, 100, 0, 0, 0]), image.subarray(12));
const animated = riff(extended(2, 2), animation, frame(lossless, 2), frame());
function load(relative, dependencies = {}) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, relative), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
        module, exports: module.exports, Buffer, Date, URL, process, setTimeout, clearTimeout, setImmediate, AbortController,
        __dirname: path.dirname(path.join(root, relative)),
        require: (name) => { if (Object.hasOwn(dependencies, name)) return dependencies[name]; throw Error(`Unexpected dependency: ${name}`); },
    });
    return module.exports;
}
const paths = load('packages/hydrooj/src/lib/background_video_path.ts');
const quickTime = load('packages/hydrooj/src/lib/quicktime_background.ts', { 'fs/promises': require('node:fs/promises') });
const webp = load('packages/hydrooj/src/lib/webp_background.ts');
function fixture(t, options = {}) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-background-video-'));
    t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
    // Header fixtures exercise server admission; the browser separately decodes a real frame before upload.
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('isomiso2'), Buffer.alloc(24)]);
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(8), Buffer.from('webm'), Buffer.alloc(24)]);
    const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=', 'base64');
    const file = (filename, bytes) => {
        const filepath = path.join(temporary, filename);
        fs.writeFileSync(filepath, bytes);
        return { filepath, originalFilename: filename, size: bytes.length };
    };
    const calls = { put: [], del: [], meta: [], signed: [], pathSigned: [], delivery: [], get: [] };
    const defaultMeta = { 'Content-Type': 'video/mp4', size: 1024, remoteAsset: {
        key: `media/v1/${'a'.repeat(64)}.mp4`, sha256: 'b'.repeat(64), contentType: 'video/mp4', size: 1024,
        bucket: 'test-media', region: 'cn-wulanchabu',
    } };
    const storage = {
        put: async (...args) => { calls.put.push(args); if (options.failPutAt === calls.put.length) throw new Error('OSS write failed'); },
        del: async (...args) => calls.del.push(args),
        getMeta: async (target) => {
            calls.meta.push(target);
            if (options.replacedAfterRead && calls.meta.length > 1) return { size: 1024, 'Content-Type': 'video/mp4' };
            return options.meta === undefined ? defaultMeta : options.meta;
        },
        signDownloadLink: async (target) => { calls.pathSigned.push(target); throw new Error('Do not resolve the mutable storage path again'); },
        get: async (...args) => { calls.get.push(args); throw new Error('Must not load media bytes'); },
    };
    const assetStorage = {
        signDownloadLink: async (descriptor) => {
            calls.signed.push(descriptor);
            if (options.signError) throw new Error('OSS unavailable');
            return 'https://test-media.oss.example/media.mp4?signature=fixture';
        },
    };
    const helper = load('packages/hydrooj/src/lib/background_video.ts', {
        crypto: { randomUUID }, 'fs/promises': require('node:fs/promises'), path: require('node:path'),
        '../error': { ValidationError, NotFoundError }, '../model/storage': { __esModule: true, default: storage },
        './background_video_path': paths,
        './quicktime_background': quickTime,
        './webp_background': webp,
        './asset_storage': { __esModule: true, default: assetStorage },
        './asset_delivery': { tryRedirectAsset: (handler, source) => {
            calls.delivery.push(source);
            if (source.decoration === 'home-video') {
                if (!options.publicCopy) return false;
                handler.response.redirect = `https://static.example/static/home-videos/v1/${'b'.repeat(64)}.mp4`;
                handler.response.status = 302;
                return true;
            }
            if (!options.cdn) return false;
            handler.response.redirect = 'https://static.example/media.mp4?auth_key=fixture';
            handler.response.status = 302;
            return true;
        } },
    });
    const handler = { request: { method: options.method || 'GET', query: { v: options.queryVersion } },
        response: { headers: {}, addHeader(name, value) { this.headers[name] = value; } } };
    return { helper, calls, handler, file, mp4, webm, jpeg, temporary, defaultMeta };
}

describe('generated background media paths', () => {
    it('admits WebP exclusively as a badge background, never a poster or a homepage video', () => {
        for (const target of ['badge/1/profile-video', badgePrefix]) {
            const name = `${target}-${stamp}.webp`;
            assert.equal(paths.backgroundVideoMediaType(name), 'image/webp');
            assert.equal(paths.isBackgroundVideoPath(target, name), true);
            assert.equal(paths.isBackgroundVideoPath(target, name, true), false);
            assert.equal(paths.backgroundVideoMediaType(`${target}-poster-${stamp}.webp`), '');
        }
        assert.equal(paths.isBackgroundVideoPath('badge/12/profile-video', webpPath), false);
        for (const name of [`${prefix}-${stamp}.webp`, `${badgePrefix}-old.webp`, `${webpPath}?foo`, `${webpPath}/more`,
            `badge/../profile-video-${stamp}.webp`, `badge/abc/profile-video-${stamp}.webp`]) {
            assert.equal(paths.backgroundVideoMediaType(name), '');
        }
    });
    it('recognizes only generated domain home and numeric badge namespaces', () => {
        for (const target of ['domain/课堂 A/home-video', 'badge/1/profile-video', 'domain/class-a/badge/12/profile-video']) {
            assert.equal(paths.isBackgroundVideoPrefix(target), true);
            assert.equal(paths.backgroundVideoMediaType(`${target}-${stamp}.mp4`), 'video/mp4');
            assert.equal(paths.backgroundVideoMediaType(`${target}-${stamp}.webm`), 'video/webm');
            assert.equal(paths.backgroundVideoMediaType(`${target}-poster-${stamp}.jpg`), 'image/jpeg');
            assert.equal(paths.isBackgroundVideoPath(target, `${target}-${stamp}.mp4`), true);
            assert.equal(paths.isBackgroundVideoPath(target, `${target}-poster-${stamp}.jpg`, true), true);
            assert.equal(paths.isBackgroundVideoPath(target, `${target}-poster-${stamp}.jpg`), false);
            assert.equal(paths.isBackgroundVideoPath(target, `${target}-${stamp}.mp4`, true), false);
        }
    });
    it('rejects path traversal, unsafe encoding, foreign prefixes and arbitrary attachments', () => {
        for (const target of ['domain/../home-video', 'domain/a%2fb/home-video', 'domain/a\\b/home-video', 'badge/name/profile-video',
            'user/1/video', 'domain/a/home-video?x', 'domain/a/home-video/extra']) {
            assert.equal(paths.isBackgroundVideoPrefix(target), false, target);
            assert.equal(paths.backgroundVideoMediaType(`${target}-${stamp}.mp4`), '', target);
        }
        assert.equal(paths.isBackgroundVideoPath('domain/class-b/home-video', videoPath), false);
        assert.equal(paths.backgroundVideoMediaType(`${prefix}-old.mp4`), '');
        assert.equal(paths.backgroundVideoMediaType(`${prefix}-${stamp}.avi`), '');
    });
});

describe('object-storage-only background upload', () => {
    it('keeps still and animated WebP byte-for-byte in a single versioned remote object without a poster', async (t) => {
        const f = fixture(t);
        const transparent = riff(extended(0x10), riffChunk('ALPH', Buffer.from([0, 127])), lossy.subarray(12));
        const long = riff(extended(2), animation, ...Array.from({ length: 1400 }, () => frame()));
        for (const [i, data] of [lossy, lossless, transparent, animated, long].entries()) {
            const target = i % 2 ? 'badge/13/profile-video' : badgePrefix;
            const file = f.file(`image-${i}.WEBP`, data);
            const result = await f.helper.storeBackgroundVideo(file, i === 0 ? f.file('ignored.jpg', f.jpeg) : undefined, 20, target);
            assert.equal(result.videoPosterPath, '');
            assert.equal(paths.isBackgroundVideoPath(target, result.videoPath), true);
            assert.equal(paths.backgroundVideoMediaType(result.videoPath), 'image/webp');
            assert.ok(Number.isFinite(Date.parse(result.videoUpdatedAt)));
            assert.equal(f.calls.put.length, i + 1);
            const [name, source, uid, options] = f.calls.put[i];
            assert.equal(name, result.videoPath);
            assert.equal(source, file.filepath);
            assert.deepEqual(fs.readFileSync(source), data);
            assert.equal(uid, 20);
            assert.equal(options.remoteOnly, true);
        }
    });
    it('allows exactly 100 MiB for badge WebP only and checks the real size even if the form claims one byte', async (t) => {
        const f = fixture(t);
        const limit = 100 * 1024 * 1024;
        assert.equal(f.helper.BACKGROUND_WEBP_MAX_SIZE, limit);
        assert.equal(paths.BACKGROUND_VIDEO_MAX_SIZE, 40 * 1024 * 1024);
        assert.equal(paths.BACKGROUND_POSTER_MAX_SIZE, 8 * 1024 * 1024);
        // Extend a valid animation with a sparse metadata chunk so boundary cases need no large allocation.
        function sparseWebp(size) {
            const head = riff(extended(0x06, 2), animation, frame(lossless, 2), frame(), riffChunk('XMP '));
            head.writeUInt32LE(size - 8, 4);
            head.writeUInt32LE(size - head.length, head.length - 4);
            const image = f.file(`large-${size}.webp`, head);
            fs.truncateSync(image.filepath, size);
            return { ...image, size: 1 };
        }
        const image = sparseWebp(limit);
        const saved = await f.helper.storeBackgroundVideo(image, undefined, 20, badgePrefix);
        assert.equal(saved.videoPosterPath, '');
        assert.equal(f.calls.put[0][1], image.filepath);
        assert.equal(f.calls.put[0][3].remoteOnly, true);
        // +2 is also rejected even though its RIFF chunks have valid even lengths.
        for (const extra of [1, 2]) {
            await assert.rejects(f.helper.storeBackgroundVideo(sparseWebp(limit + extra), undefined, 20, badgePrefix), ValidationError);
        }
        assert.equal(f.calls.put.length, 1);
    });
    it('rejects fake, malformed and truncated WebP and never accepts WebP on home pages', async (t) => {
        const f = fixture(t);
        const altered = (data, offset, byte) => { const copy = Buffer.from(data); copy[offset] = byte; return copy; };
        for (const data of [
            f.mp4, f.jpeg, Buffer.from('RIFF0000WEBPxxxx'), riff(), riff(riffChunk('VP8 ', Buffer.alloc(20))),
            altered(lossless, 20, 0), altered(lossless, 37, 1), altered(lossy, 23, 0), altered(lossy, 16, 0xff),
            altered(lossless, 24, 0xe0), riff(extended(0, 2), lossy.subarray(12)), riff(extended(2), animation),
            riff(extended(2), frame()), riff(extended(2), animation, frame(lossless, 2)),
            riff(extended(2, 2), animation, frame(lossy, 2)), riff(extended(2), animation, frame(), frame(extended(0))),
            riff(extended(2), animation, frame(), altered(frame(), 28, 0xff)), animated.subarray(0, -2),
            riff(extended(2), animation, ...Array.from({ length: 100 }, () => frame()), altered(frame(), 35, 0)),
            Buffer.concat([animated, Buffer.from('<html>')]),
        ]) await assert.rejects(f.helper.storeBackgroundVideo(f.file('invalid.webp', data), undefined, 20, badgePrefix), ValidationError);
        const file = f.file('image.webp', animated);
        await assert.rejects(f.helper.storeBackgroundVideo(file, f.file('poster.jpg', f.jpeg), 20, prefix), ValidationError);
        assert.equal(f.calls.put.length, 0);
    });
    it('cleans only the generated WebP on a write failure or replacement', async (t) => {
        const f = fixture(t, { failPutAt: 1 });
        await assert.rejects(f.helper.storeBackgroundVideo(f.file('image.webp', animated), undefined, 20, badgePrefix), /OSS write failed/);
        assert.deepEqual(Array.from(f.calls.del[0][0]), [f.calls.put[0][0]]);
        assert.equal(f.calls.del[0][1], 20);
        await f.helper.deleteBackgroundVideo([webpPath, '', `${prefix}-${stamp}.webp`], 20);
        assert.deepEqual(Array.from(f.calls.del[1][0]), [webpPath]);
    });
    it('recognizes Apple H.264 exports by their track, even when movie metadata follows the media bytes', async (t) => {
        const f = fixture(t);
        const u32 = (number) => { const buffer = Buffer.alloc(4); buffer.writeUInt32BE(number); return buffer; };
        const box = (name, ...parts) => {
            const payload = Buffer.concat(parts);
            return Buffer.concat([u32(8 + payload.length), Buffer.from(name), payload]);
        };
        const ftyp = box('ftyp', Buffer.from('qt  '), u32(0), Buffer.from('qt  '));
        const wide = box('wide');
        const chunk = ftyp.length + wide.length + 8;
        const mdat = box('mdat', u32(12), Buffer.from([0x65]), Buffer.alloc(8187));
        const sampleEntry = Buffer.alloc(78);
        sampleEntry.writeUInt16BE(1, 6);
        sampleEntry.writeUInt16BE(640, 24);
        sampleEntry.writeUInt16BE(480, 26);
        const avcC = box('avcC', Buffer.from('0164001fffe100046764001f01000268ee', 'hex'));
        const entry = box('avc1', sampleEntry, avcC);
        const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide'));
        const movie = (type = hdlr, desc = entry, firstOffset = chunk) => box('moov', box('trak', box('mdia', type, box('minf', box('stbl',
            box('stsd', u32(0), u32(1), desc), box('stsz', u32(0), u32(16), u32(1)), box('stco', u32(0), u32(1), u32(firstOffset)),
        )))));
        const poster = f.file('frame.jpg', f.jpeg);
        const valid = f.file('apple.mp4', Buffer.concat([ftyp, wide, mdat, movie()]));
        await f.helper.storeBackgroundVideo(valid, poster, 20, 'badge/7/profile-video');
        assert.equal(f.calls.put[0][1], valid.filepath);
        assert.match(f.calls.put[0][0], /\.mp4$/);
        const wrongConfig = Buffer.from(avcC);
        wrongConfig[wrongConfig.length - 2] = 0x07;
        for (const invalid of [
            Buffer.concat([ftyp, Buffer.from('isom avc1 not a movie')]),
            Buffer.concat([ftyp, mdat, movie(box('hdlr', Buffer.alloc(8), Buffer.from('soun')))]),
            Buffer.concat([ftyp, wide, mdat, movie(hdlr, box('apch', sampleEntry, avcC))]),
            Buffer.concat([ftyp, wide, mdat, movie(hdlr, box('avc1', sampleEntry, wrongConfig))]),
            Buffer.concat([ftyp, wide, mdat, movie(hdlr, entry, chunk - 1)]),
            Buffer.concat([ftyp, wide, box('mdat', Buffer.alloc(8192)), movie()]),
            Buffer.concat([ftyp, wide, mdat, movie().subarray(0, -1)]),
        ]) {
            await assert.rejects(f.helper.storeBackgroundVideo(f.file('invalid.mp4', invalid), poster, 20, prefix), ValidationError);
        }
        assert.equal(f.calls.put.length, 2);
    });
    it('stores validated video and generated poster with remoteOnly and unique paired names', async (t) => {
        const f = fixture(t);
        const result = await f.helper.storeBackgroundVideo(f.file('upload.mp4', f.mp4), f.file('frame.jpg', f.jpeg), 20, prefix);
        assert.equal(f.calls.put.length, 2);
        assert.equal(paths.isBackgroundVideoPath(prefix, result.videoPath), true);
        assert.equal(paths.isBackgroundVideoPath(prefix, result.videoPosterPath, true), true);
        assert.equal(result.videoPath.slice(prefix.length + 1, -4), result.videoPosterPath.slice(prefix.length + 8, -4));
        assert.ok(Number.isFinite(Date.parse(result.videoUpdatedAt)));
        for (const call of f.calls.put) {
            assert.equal(call[2], 20);
            assert.equal(call[3].remoteOnly, true);
        }
        assert.equal(f.calls.del.length, 0);
    });
    it('supports WebM and server-derived extension while ignoring a forged reported byte count', async (t) => {
        const f = fixture(t);
        const file = f.file('VIDEO.WEBM', f.webm);
        file.size = 1;
        const result = await f.helper.storeBackgroundVideo(file, f.file('frame.jpg', f.jpeg), 20, 'badge/3/profile-video');
        assert.match(result.videoPath, /\.webm$/);
    });
    it('rejects missing files, unsupported content and forged extensions before any storage write', async (t) => {
        const f = fixture(t);
        const frame = f.file('frame.jpg', f.jpeg);
        for (const file of [undefined, f.file('empty.mp4', Buffer.alloc(0)), f.file('bad.mp4', Buffer.from('<html>not video</html>')),
            f.file('wrong.webm', f.mp4), f.file('bad.avi', f.mp4), f.file('short.mp4', f.mp4.subarray(0, 10))]) {
            await assert.rejects(f.helper.storeBackgroundVideo(file, frame, 20, prefix), ValidationError);
        }
        await assert.rejects(f.helper.storeBackgroundVideo(f.file('good.mp4', f.mp4), undefined, 20, prefix), ValidationError);
        await assert.rejects(f.helper.storeBackgroundVideo(f.file('good2.mp4', f.mp4), f.file('not-image.jpg', Buffer.from('<script>bad</script>')), 20, prefix), ValidationError);
        assert.equal(f.calls.put.length, 0);
    });
    it('uses actual file size to reject oversized video and frame without trusting request metadata', async (t) => {
        const f = fixture(t);
        const video = f.file('huge.mp4', f.mp4);
        fs.truncateSync(video.filepath, paths.BACKGROUND_VIDEO_MAX_SIZE + 1);
        video.size = 1;
        await assert.rejects(f.helper.storeBackgroundVideo(video, f.file('frame.jpg', f.jpeg), 20, prefix), ValidationError);
        const frame = f.file('huge.jpg', f.jpeg);
        fs.truncateSync(frame.filepath, paths.BACKGROUND_POSTER_MAX_SIZE + 1);
        frame.size = 1;
        await assert.rejects(f.helper.storeBackgroundVideo(f.file('good.mp4', f.mp4), frame, 20, prefix), ValidationError);
        assert.equal(f.calls.put.length, 0);
    });
    it('rejects unsupported destination prefix before touching files', async (t) => {
        const f = fixture(t);
        await assert.rejects(f.helper.storeBackgroundVideo({ filepath: '/does-not-exist' }, undefined, 20, 'user/1/media'), ValidationError);
        assert.equal(f.calls.put.length, 0);
    });
    it('cleans both newly assigned paths when either object-store write fails', async (t) => {
        for (const failPutAt of [1, 2]) {
            const f = fixture(t, { failPutAt });
            await assert.rejects(f.helper.storeBackgroundVideo(f.file('video.mp4', f.mp4), f.file('frame.jpg', f.jpeg), 20, prefix), /OSS write failed/);
            assert.equal(f.calls.del.length, 1);
            assert.equal(f.calls.del[0][0].length, 2);
            assert.ok(f.calls.del[0][0].includes(f.calls.put[0][0]));
            assert.equal(f.calls.del[0][1], 20);
        }
    });
    it('cleanup ignores private files and malformed generated paths', async (t) => {
        const f = fixture(t);
        await f.helper.deleteBackgroundVideo(['user/1/private.jpg', 'badge/1/profile-video-old.mp4', videoPath, framePath], 20);
        assert.deepEqual(Array.from(f.calls.del[0][0]), [videoPath, framePath]);
        await f.helper.deleteBackgroundVideo(['user/1/private.jpg'], 20);
        assert.equal(f.calls.del.length, 1);
    });
});

describe('background remote delivery', () => {
    it('signs 100 MiB WebP privately, with the current version and matching metadata only', async (t) => {
        const size = paths.BACKGROUND_WEBP_MAX_SIZE;
        const meta = { 'Content-Type': 'image/webp', size, remoteAsset: { size, contentType: 'image/webp' } };
        const f = fixture(t, { meta, publicCopy: true, queryVersion: 'current' });
        await f.helper.redirectBackgroundVideo(f.handler, webpPath, 'current', true);
        assert.equal(f.handler.response.headers['Cache-Control'], 'private, max-age=300');
        assert.equal(f.calls.delivery.length, 1);
        assert.equal(f.calls.delivery[0].decoration, undefined);
        assert.deepEqual(f.calls.signed, [meta.remoteAsset]);
        assert.equal(f.calls.get.length, 0);
        for (const bad of [{ ...meta, 'Content-Type': 'video/mp4' }, { ...meta, remoteAsset: { ...meta.remoteAsset, contentType: 'image/jpeg' } },
            { ...meta, size: size + 1, remoteAsset: { size: size + 1, contentType: 'image/webp' } }]) {
            const g = fixture(t, { meta: bad });
            await assert.rejects(g.helper.redirectBackgroundVideo(g.handler, webpPath), NotFoundError);
            assert.equal(g.calls.signed.length, 0);
        }
    });
    it('long-caches only a verified public homepage copy with the exact current version', async (t) => {
        const f = fixture(t, { publicCopy: true, queryVersion: 'current' });
        await f.helper.redirectBackgroundVideo(f.handler, videoPath, 'current', true);
        assert.equal(f.handler.response.headers['Cache-Control'], 'public, max-age=31536000, immutable');
        assert.equal(f.handler.response.headers.Vary, undefined);
        assert.match(f.handler.response.redirect, /\/static\/home-videos\/v1\//);
        assert.equal(f.calls.delivery.length, 1);
        assert.equal(f.calls.get.length, 0);
        assert.equal(f.calls.signed.length, 0);
        for (const queryVersion of [undefined, 'old']) {
            const mismatch = fixture(t, { publicCopy: true, queryVersion });
            await mismatch.helper.redirectBackgroundVideo(mismatch.handler, videoPath, 'current', true);
            assert.equal(mismatch.handler.response.headers['Cache-Control'], 'private, no-store');
        }
    });
    it('keeps signed fallback short-lived until a public copy is ready and never promotes private backgrounds', async (t) => {
        for (const cdn of [true, false]) {
            const f = fixture(t, { cdn, queryVersion: 'current' });
            await f.helper.redirectBackgroundVideo(f.handler, videoPath, 'current', true);
            assert.equal(f.handler.response.headers['Cache-Control'], 'private, max-age=300');
            assert.equal(f.handler.response.headers.Vary, 'Cookie, Authorization');
            assert.equal(f.calls.delivery[0].decoration, 'home-video');
            assert.equal(f.calls.delivery[1].decoration, undefined);
            assert.equal(f.calls.get.length, 0);
        }
        const privateMedia = fixture(t, { cdn: true, publicCopy: true, queryVersion: 'current' });
        await privateMedia.helper.redirectBackgroundVideo(privateMedia.handler, videoPath, 'current');
        assert.equal(privateMedia.calls.delivery.length, 1);
        assert.equal(privateMedia.calls.delivery[0].decoration, undefined);
        assert.equal(privateMedia.handler.response.headers['Cache-Control'], 'private, max-age=300');
    });
    it('privately caches only the exact authorized version below signed URL validity and isolates credentials', async (t) => {
        for (const cdn of [true, false]) {
            for (const method of ['GET', 'HEAD']) {
                const f = fixture(t, { cdn, method, queryVersion: '2026-10-12T01:02:03Z' });
                await f.helper.redirectBackgroundVideo(f.handler, videoPath, '2026-10-12T01:02:03Z');
                assert.equal(f.handler.response.headers['Cache-Control'], 'private, max-age=300');
                assert.equal(f.handler.response.headers.Vary, 'Cookie, Authorization');
                assert.equal(f.handler.response.status, 302);
                assert.equal(f.calls.get.length, 0);
            }
        }
        for (const options of [{}, { queryVersion: 'old' }, { queryVersion: ['current'] },
            { queryVersion: 'current', method: 'POST' }]) {
            const f = fixture(t, options);
            await f.helper.redirectBackgroundVideo(f.handler, videoPath, 'current');
            assert.equal(f.handler.response.headers['Cache-Control'], 'private, no-store');
            assert.equal(f.handler.response.headers.Vary, 'Cookie, Authorization');
        }
    });
    it('uses a ready CDN redirect without fetching or copying bytes', async (t) => {
        const f = fixture(t, { cdn: true });
        await f.helper.redirectBackgroundVideo(f.handler, videoPath);
        assert.match(f.handler.response.redirect, /^https:\/\/static\.example\//);
        assert.equal(f.calls.get.length, 0);
        assert.equal(f.calls.signed.length, 0);
        assert.equal(f.handler.response.headers['Cache-Control'], 'private, no-store');
    });
    it('uses a signed object-store URL when CDN is off, still without proxying bytes', async (t) => {
        const f = fixture(t);
        await f.helper.redirectBackgroundVideo(f.handler, videoPath);
        assert.match(f.handler.response.redirect, /^https:\/\/test-media\.oss\.example\//);
        assert.deepEqual(f.calls.signed, [f.defaultMeta.remoteAsset]);
        assert.deepEqual(f.calls.meta, [videoPath]);
        assert.equal(f.calls.pathSigned.length, 0);
        assert.equal(f.handler.response.status, 302);
        assert.equal(f.handler.response.body, undefined);
        assert.equal(f.calls.get.length, 0);
    });
    it('rejects missing, local-only, mismatched and oversized metadata instead of falling back to the website', async (t) => {
        for (const meta of [null, { size: 12, 'Content-Type': 'video/mp4' },
            { size: 12, 'Content-Type': 'text/html', remoteAsset: { size: 12, contentType: 'video/mp4' } },
            { size: 12, 'Content-Type': 'video/mp4', remoteAsset: { size: 13, contentType: 'video/mp4' } },
            { size: 12, 'Content-Type': 'video/mp4', remoteAsset: { size: 12, contentType: 'video/webm' } },
            { size: paths.BACKGROUND_VIDEO_MAX_SIZE + 1, 'Content-Type': 'video/mp4', remoteAsset: { size: paths.BACKGROUND_VIDEO_MAX_SIZE + 1, contentType: 'video/mp4' } },
        ]) {
            const f = fixture(t, { meta });
            await assert.rejects(f.helper.redirectBackgroundVideo(f.handler, videoPath), NotFoundError);
            assert.equal(f.calls.get.length, 0);
            assert.equal(f.calls.signed.length, 0);
            assert.equal(f.calls.delivery.length, 0);
        }
    });
    it('applies the independent cover size limit and rejects unsafe paths before metadata reads', async (t) => {
        const f = fixture(t, { meta: { 'Content-Type': 'image/jpeg', size: 12, remoteAsset: { size: 12, contentType: 'image/jpeg' } } });
        await f.helper.redirectBackgroundVideo(f.handler, framePath);
        assert.equal(f.calls.signed[0].contentType, 'image/jpeg');
        assert.deepEqual(f.calls.meta, [framePath]);
        const size = paths.BACKGROUND_POSTER_MAX_SIZE + 1;
        const large = fixture(t, { meta: { 'Content-Type': 'image/jpeg', size, remoteAsset: { size, contentType: 'image/jpeg' } } });
        await assert.rejects(large.helper.redirectBackgroundVideo(large.handler, framePath), NotFoundError);
        assert.equal(large.calls.signed.length, 0);
        const g = fixture(t);
        await assert.rejects(g.helper.redirectBackgroundVideo(g.handler, 'user/1/private.jpg'), NotFoundError);
        assert.equal(g.calls.meta.length, 0);
    });
    it('surfaces object-store signing failure without local fallback', async (t) => {
        const f = fixture(t, { signError: true });
        await assert.rejects(f.helper.redirectBackgroundVideo(f.handler, videoPath), /OSS unavailable/);
        assert.equal(f.calls.get.length, 0);
        assert.equal(f.handler.response.redirect, undefined);
    });
    it('signs the already validated immutable descriptor when the current storage path is replaced concurrently', async (t) => {
        const f = fixture(t, { replacedAfterRead: true });
        await f.helper.redirectBackgroundVideo(f.handler, videoPath);
        assert.deepEqual(f.calls.meta, [videoPath], 'the selected storage path is read only once');
        assert.equal(f.calls.pathSigned.length, 0, 'path signer would re-query a possibly local replacement');
        assert.equal(f.calls.signed[0], f.defaultMeta.remoteAsset);
        assert.equal(f.calls.get.length, 0);
        assert.match(f.handler.response.redirect, /^https:\/\/test-media\.oss\.example\//);
    });
});

it('the real CDN signer accepts verified badge WebP and MP4/WebM objects and never mirrors local video', async (t) => {
    const dependencies = Object.fromEntries(['crypto', 'fs', 'os', 'path', '@aws-sdk/client-s3'].map((name) => [name, appRequire(name)]));
    dependencies['./media_cache'] = load('packages/hydrooj/src/lib/media_cache.ts', {
        crypto: require('crypto'), path: require('path'), stream: require('stream'),
    });
    const { AssetDelivery } = load('packages/hydrooj/src/lib/asset_delivery.ts', dependencies);
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-background-cdn-'));
    t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
    const configPath = path.join(temporary, 'assets.json');
    fs.writeFileSync(configPath, JSON.stringify({ enabled: true, mediaBaseUrl: 'https://static.example/',
        mediaSigningKey: 'fixturesecretkey123456', bucket: 'test-media', region: 'cn-wulanchabu',
        endpoint: 'https://s3.oss-cn-wulanchabu.aliyuncs.com', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' }));
    let networkCalls = 0;
    const delivery = new AssetDelivery({ configPath, publicRoot: temporary, client: () => ({ send: async () => { networkCalls++; throw Error('No upload allowed'); } }) });
    const webpHandler = { response: { addHeader: () => {} } };
    const size = paths.BACKGROUND_WEBP_MAX_SIZE;
    const remoteAsset = { key: `media/v1/${'a'.repeat(64)}.webp`, sha256: 'b'.repeat(64), size, contentType: 'image/webp',
        bucket: 'test-media', region: 'cn-wulanchabu' };
    assert.equal(delivery.tryRedirectAsset(webpHandler, { path: webpPath, meta: {
        etag: 'fixture-revision', size, 'Content-Type': 'image/webp', remoteAsset,
    } }), true);
    assert.equal(new URL(webpHandler.response.redirect).pathname, `/${remoteAsset.key}`);
    for (const extension of ['mp4', 'webm']) {
        const contentType = `video/${extension}`;
        const source = { path: `${prefix}-${stamp}.${extension}`, meta: { etag: 'fixture-revision', size: 1024, 'Content-Type': contentType,
            remoteAsset: { key: `media/v1/${'a'.repeat(64)}.${extension}`, sha256: 'b'.repeat(64), size: 1024,
                contentType, bucket: 'test-media', region: 'cn-wulanchabu' } }, load: () => { throw Error('No source bytes'); } };
        const handler = { response: { addHeader: () => {} } };
        assert.equal(delivery.tryRedirectAsset(handler, source), true);
        assert.equal(new URL(handler.response.redirect).pathname, `/${source.meta.remoteAsset.key}`);
        assert.equal(delivery.queueAssetMirror(source), false);
        const localSource = { ...source, meta: { ...source.meta, remoteAsset: undefined } };
        assert.equal(delivery.tryRedirectAsset({ response: { addHeader: () => {} } }, localSource), false);
        assert.equal(delivery.queueAssetMirror(localSource), false);
        assert.equal(delivery.tryRedirectAsset({ response: { addHeader: () => {} } }, { ...source, variant: 'preview' }), false);
    }
    await delivery.waitForAssetMirrors();
    assert.equal(networkCalls, 0);
    assert.equal(delivery.status().pending, 0);
    assert.equal(fs.existsSync(path.join(temporary, 'asset-mirror-index.json')), false);
});
