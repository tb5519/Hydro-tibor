import { jpegDimensions, pngTileDimensions, webpDimensions } from './lesson';
import { LiveShareError, shareId } from './live_share';

export interface BoardItem {
    id: string; kind: 'stroke' | 'rect' | 'ellipse' | 'text' | 'image';
    x: number; y: number; width: number; height: number; version?: number;
    color?: string; points?: [number, number][]; text?: string; imageId?: string;
}
export type BoardMessage =
    | { type: 'board:sync', sessionId: string }
    | { type: 'board:presentation-sync', sessionId: string }
    | { type: 'board:presentation', sessionId: string, presentationId: string, open: boolean }
    | { type: 'board:image', sessionId: string, imageId: string }
    | { type: 'board:edit', sessionId: string, requestId: string, base: number, item?: BoardItem, removeId?: string, imageData?: string };

const dataUrlLimit = 240 * 1024 * 4 / 3 + 23;
const common = ['id', 'kind', 'x', 'y', 'width', 'height', 'version'];
const fields = { stroke: ['color', 'points'], rect: ['color'], ellipse: ['color'], text: ['color', 'text'], image: ['imageId'] };
const object = (o: unknown): o is Record<string, any> => !!o && typeof o === 'object' && !Array.isArray(o);
const keys = (v: object, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));
const coordinate = (v: number) => Number.isFinite(v) && Math.abs(v) <= 1e9;
const dimension = (v: number) => Number.isFinite(v) && v >= 0 && v <= 100000;

function validItem(item: any): item is BoardItem {
    if (!object(item) || !shareId(item.id) || typeof item.kind !== 'string' || !Object.hasOwn(fields, item.kind)
        || !keys(item, [...common, ...fields[item.kind]]) || !coordinate(item.x) || !coordinate(item.y)
        || !dimension(item.width) || !dimension(item.height)
        || (item.version !== undefined && (!Number.isSafeInteger(item.version) || item.version < 0))) return false;
    if (item.kind === 'image') return item.imageId === item.id && item.width > 0 && item.height > 0;
    if (typeof item.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(item.color)) return false;
    if (item.kind === 'text') return typeof item.text === 'string' && item.text.length > 0 && item.text.length <= 4000;
    if (item.kind === 'stroke') {
        return Array.isArray(item.points) && item.points.length > 0 && item.points.length <= 2048
            && item.points.every((p: number[]) => Array.isArray(p) && p.length === 2 && p.every(coordinate));
    }
    return true;
}

function validImage(src: string) {
    if (typeof src !== 'string' || src.length > dataUrlLimit) return false;
    const size = jpegDimensions(src, dataUrlLimit) || pngTileDimensions(src, dataUrlLimit, 4096, 4096)
        || webpDimensions(src, dataUrlLimit, 4096, 4096, true);
    return size && size.width <= 4096 && size.height <= 4096 && size.width * size.height <= 12_000_000;
}

export function validateBoardMessage(m: any): asserts m is BoardMessage {
    const invalid = () => { throw new LiveShareError('INVALID_BOARD', '演示板内容无效，图片请使用较小的静态图片。'); };
    if (!object(m) || !shareId(m.sessionId)) invalid();
    if (['board:sync', 'board:presentation-sync'].includes(m.type) && keys(m, ['type', 'sessionId'])) return;
    if (m.type === 'board:presentation' && shareId(m.presentationId) && typeof m.open === 'boolean'
        && keys(m, ['type', 'sessionId', 'presentationId', 'open'])) return;
    if (m.type === 'board:image' && shareId(m.imageId) && keys(m, ['type', 'sessionId', 'imageId'])) return;
    if (m.type !== 'board:edit' || !shareId(m.requestId) || !Number.isSafeInteger(m.base) || m.base < 0) invalid();
    if (m.removeId !== undefined) {
        if (shareId(m.removeId) && m.base > 0 && keys(m, ['type', 'sessionId', 'requestId', 'base', 'removeId'])) return;
        invalid();
    }
    if (!keys(m, ['type', 'sessionId', 'requestId', 'base', 'item', 'imageData']) || !validItem(m.item)) invalid();
    if (m.item.kind === 'image' && !m.base) {
        if (!validImage(m.imageData)) invalid();
    } else if (m.imageData !== undefined) invalid();
}

/** An in-flight pen trace uses absolute board coordinates and is never persisted. */
export function validateBoardPreview(m: any) {
    if (!object(m) || m.type !== 'board:preview' || !shareId(m.sessionId) || !shareId(m.strokeId)
        || !keys(m, ['type', 'sessionId', 'strokeId', 'color', 'points'])
        || typeof m.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(m.color)
        || !Array.isArray(m.points) || m.points.length > 128
        || !m.points.every((p: any) => Array.isArray(p) && p.length === 2 && p.every(coordinate))) {
        throw new LiveShareError('INVALID_BOARD', '演示板笔迹无效。');
    }
}
