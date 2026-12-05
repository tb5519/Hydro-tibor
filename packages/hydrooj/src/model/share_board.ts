import { LiveShareError } from '../lib/live_share';
import type { BoardItem, BoardMessage } from '../lib/share_board';
import { boards } from './live_share';

export interface ShareBoardDoc {
    _id: string; revision: number; itemBytes: number; imageBytes: number; issued: number; expiresAt: Date;
    items: Record<string, BoardItem>; images: Record<string, string>; removed: Record<string, boolean>; sizes: Record<string, number>;
}

// Leave room for the message envelope. Image payloads are projected out of every snapshot.
const MAX_ITEM_BYTES = 340 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ISSUED_IDS = 16384;
export const boardExpiry = (now = Date.now()) => new Date(now + 24 * 60 * 60 * 1000);
const conflict = () => new LiveShareError('BOARD_CONFLICT', '这项内容已经改变，请同步后再修改。');

export async function boardState(id: string) {
    const board = await boards.findOne({ _id: id }, { projection: { items: 1, revision: 1 } });
    return { revision: board?.revision || 0, items: Object.values(board?.items || {}) };
}

export async function boardImage(id: string, imageId: string) {
    const key = `i_${imageId}`;
    const board = await boards.findOne({ _id: id }, { projection: { [`images.${key}`]: 1 } });
    const data = board?.images?.[key];
    if (!data) throw new LiveShareError('BOARD_IMAGE_MISSING', '这张图片已被移除。');
    return data;
}

export async function editBoard(id: string, m: Extract<BoardMessage, { type: 'board:edit' }>) {
    const key = `i_${m.removeId || m.item.id}`;
    // Keep the current image outside the projection even when moving a large pasted image.
    const itemPath = `items.${key}`;
    const imagePath = `images.${key}`;
    const removedPath = `removed.${key}`;
    if (!m.base) {
        try {
            await boards.updateOne({ _id: id }, { $setOnInsert: {
                revision: 0, itemBytes: 0, imageBytes: 0, issued: 0, expiresAt: boardExpiry(),
            } }, { upsert: true });
        } catch (err) { if (err.code !== 11000) throw err; }
    }
    const previous = await boards.findOne({ _id: id }, { projection: { [itemPath]: 1, [removedPath]: 1, [`sizes.${key}`]: 1 } });
    const old = previous?.items?.[key];
    if (!previous || previous.removed?.[key] || (old?.version || 0) !== m.base || (old && m.item && old.kind !== m.item.kind)) throw conflict();
    const item = m.item && { ...m.item, version: m.base + 1 };
    const bytes = (item ? Buffer.byteLength(JSON.stringify(item)) + 1 : 0) - (old ? Buffer.byteLength(JSON.stringify(old)) + 1 : 0);
    const imageBytes = m.imageData?.length || (m.removeId ? -(previous.sizes?.[key] || 0) : 0);
    const versionFilter = old ? { [`${itemPath}.version`]: m.base } : { [itemPath]: { $exists: false }, [removedPath]: { $exists: false } };
    const changed = await boards.findOneAndUpdate({
        _id: id, ...versionFilter, ...(!old && { issued: { $lt: MAX_ISSUED_IDS } }),
        ...(bytes > 0 && { itemBytes: { $lte: MAX_ITEM_BYTES - bytes } }),
        ...(imageBytes > 0 && { imageBytes: { $lte: MAX_IMAGE_BYTES - imageBytes } }),
    }, {
        $inc: { revision: 1, itemBytes: bytes, imageBytes, issued: old ? 0 : 1 },
        $set: { expiresAt: boardExpiry(), ...(item ? { [itemPath]: item } : { [removedPath]: true }),
            ...(m.imageData && { [imagePath]: m.imageData, [`sizes.${key}`]: imageBytes }) },
        ...(m.removeId && { $unset: { [itemPath]: '', [imagePath]: '', [`sizes.${key}`]: '' } }),
    }, { projection: { revision: 1 }, returnDocument: 'after' });
    if (!changed) {
        if (!await boards.findOne({ _id: id, ...versionFilter }, { projection: { _id: 1 } })) throw conflict();
        throw new LiveShareError('BOARD_FULL', '演示板内容较多，请删除不需要的内容后再试。');
    }
    return { revision: changed.revision, ...(item ? { item } : { removeId: m.removeId }) };
}
