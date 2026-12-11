import { jpegDimensions, pngTileDimensions, webpDimensions } from './lesson';
import { LiveShareError, shareId } from './live_share';

export interface BoardItem {
    id: string; kind: 'stroke' | 'rect' | 'ellipse' | 'text' | 'image';
    x: number; y: number; width: number; height: number; version?: number;
    color?: string; points?: [number, number][]; breaks?: number[]; text?: string; imageId?: string;
}
export type BoardMessage =
    | { type: 'board:sync', sessionId: string }
    | { type: 'board:presentation-sync', sessionId: string }
    | { type: 'board:presentation', sessionId: string, presentationId: string, open: boolean }
    | { type: 'board:visibility', sessionId: string, presentationId: string, open: boolean }
    | { type: 'board:permissions', sessionId: string, studentCanEdit: boolean, permissionId: string }
    | { type: 'board:image', sessionId: string, imageId: string }
    | { type: 'board:edit', sessionId: string, requestId: string, base: number, item?: BoardItem, removeId?: string, imageData?: string };
type BoardDraft = Omit<BoardItem, 'id' | 'version' | 'imageId'> & { editBase?: number };
export type BoardPreview =
    | { type: 'board:preview', sessionId: string, previewId: string, item: BoardDraft | null }
    | { type: 'board:preview', sessionId: string, strokeId: string, color: string, points: [number, number][] };
export interface BoardViewport { type: 'board:viewport', sessionId: string, top: number, viewportId?: string }

export function isBoardRealtime(payload: any): payload is BoardPreview | BoardViewport {
    return payload?.type === 'board:preview' || payload?.type === 'board:viewport';
}

const dataUrlLimit = 240 * 1024 * 4 / 3 + 23;
const common = ['id', 'kind', 'x', 'y', 'width', 'height', 'version'];
const fields = { stroke: ['color', 'points', 'breaks'], rect: ['color'], ellipse: ['color'], text: ['color', 'text'], image: ['imageId'] };
const object = (o: unknown): o is Record<string, any> => !!o && typeof o === 'object' && !Array.isArray(o);
const keys = (v: object, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));
const coordinate = (v: number) => Number.isFinite(v) && Math.abs(v) <= 1e9;
const dimension = (v: number) => Number.isFinite(v) && v >= 0 && v <= 100000;

type ValidationMode = 'draft' | 'erasing';

function validStroke(points: unknown, breaks: unknown, mode?: ValidationMode) {
    const hasBreaks = Array.isArray(breaks) && breaks.length > 0;
    const limit = mode === 'erasing' ? 256 : mode === 'draft' ? 128 : hasBreaks ? 4096 : 2048;
    if (!Array.isArray(points) || (!points.length && mode !== 'erasing') || points.length > limit
        || !points.every((point) => Array.isArray(point) && point.length === 2 && point.every(coordinate))) return false;
    if (breaks === undefined) return true;
    // Each offset starts another path within the same board item, which is saved atomically.
    return Array.isArray(breaks) && breaks.length <= Math.max(0, points.length - 1)
        && breaks.every((offset, index) => Number.isSafeInteger(offset) && offset > (index ? breaks[index - 1] : 0) && offset < points.length);
}

function validItem(item: any, mode?: ValidationMode): item is BoardItem {
    if (!object(item) || !shareId(item.id) || typeof item.kind !== 'string' || !Object.hasOwn(fields, item.kind)
        || !keys(item, [...common, ...fields[item.kind]]) || !coordinate(item.x) || !coordinate(item.y)
        || !dimension(item.width) || !dimension(item.height)
        || (item.version !== undefined && (!Number.isSafeInteger(item.version) || item.version < 0))) return false;
    if (item.kind === 'image') return item.imageId === item.id && item.width > 0 && item.height > 0;
    if (typeof item.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(item.color)) return false;
    if (item.kind === 'text') return typeof item.text === 'string' && (mode === 'draft' || item.text.length > 0) && item.text.length <= 4000;
    if (item.kind === 'stroke') return validStroke(item.points, item.breaks, mode);
    return true;
}

function validDraft(item: unknown, id: string) {
    if (!object(item) || Object.hasOwn(item, 'id') || Object.hasOwn(item, 'version') || item.kind === 'image') return false;
    const { editBase, ...content } = item;
    const erasing = Object.hasOwn(item, 'editBase');
    if (erasing && (item.kind !== 'stroke' || !Number.isSafeInteger(editBase) || editBase <= 0)) return false;
    return validItem({ ...content, id }, erasing ? 'erasing' : 'draft');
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
    if (['board:presentation', 'board:visibility'].includes(m.type) && shareId(m.presentationId) && typeof m.open === 'boolean'
        && keys(m, ['type', 'sessionId', 'presentationId', 'open'])) return;
    if (m.type === 'board:permissions' && shareId(m.permissionId) && typeof m.studentCanEdit === 'boolean'
        && keys(m, ['type', 'sessionId', 'permissionId', 'studentCanEdit'])) return;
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

/** Drafts use board coordinates and are relayed without persisting the intermediate content. */
export function validateBoardRealtime(m: BoardPreview | BoardViewport) {
    if (shareId(m.sessionId)) {
        if (m.type === 'board:viewport') {
            if (coordinate(m.top) && (!Object.hasOwn(m, 'viewportId') || shareId(m.viewportId))
                && keys(m, ['type', 'sessionId', 'top', 'viewportId'])) return;
        } else if ('previewId' in m) {
            if (shareId(m.previewId) && keys(m, ['type', 'sessionId', 'previewId', 'item']) && (m.item === null
                || validDraft(m.item, m.previewId))) return;
        } else if (shareId(m.strokeId) && keys(m, ['type', 'sessionId', 'strokeId', 'color', 'points'])
            && typeof m.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(m.color)
            && Array.isArray(m.points) && m.points.length <= 128
            && m.points.every((p: any) => Array.isArray(p) && p.length === 2 && p.every(coordinate))) return;
    }
    throw new LiveShareError('INVALID_BOARD', '演示板同步内容无效。');
}
