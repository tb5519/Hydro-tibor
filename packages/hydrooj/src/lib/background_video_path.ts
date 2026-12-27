/** Generated background media are the only videos admitted to primary asset storage. */
const badgePattern = '(?:domain/[^/]+/)?badge/[0-9]+/profile-video';
const prefixPattern = `(?:domain/[^/]+/home-video|${badgePattern})`;
const stampPattern = '[0-9]+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export const BACKGROUND_VIDEO_MAX_SIZE = 40 * 1024 * 1024;
export const BACKGROUND_WEBP_MAX_SIZE = 100 * 1024 * 1024;
export const BACKGROUND_POSTER_MAX_SIZE = 8 * 1024 * 1024;
const safe = (path: unknown): path is string => typeof path === 'string' && !/[\\\u0000-\u001f?#%]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..');
export function backgroundVideoMediaType(path: string) {
    if (!safe(path)) return '';
    if (new RegExp(`^${prefixPattern}-${stampPattern}\\.mp4$`).test(path)) return 'video/mp4';
    if (new RegExp(`^${prefixPattern}-${stampPattern}\\.webm$`).test(path)) return 'video/webm';
    if (new RegExp(`^${badgePattern}-${stampPattern}\\.webp$`).test(path)) return 'image/webp';
    if (new RegExp(`^${prefixPattern}-poster-${stampPattern}\\.jpg$`).test(path)) return 'image/jpeg';
    return '';
}
export function isBackgroundVideoPrefix(prefix: string) {
    return safe(prefix) && new RegExp(`^${prefixPattern}$`).test(prefix);
}
export function isBackgroundVideoPath(prefix: string, value: unknown, poster = false) {
    if (!isBackgroundVideoPrefix(prefix) || !safe(value) || !value.startsWith(`${prefix}-`)) return false;
    const type = backgroundVideoMediaType(value);
    return poster ? type === 'image/jpeg' : type.startsWith('video/') || type === 'image/webp';
}
