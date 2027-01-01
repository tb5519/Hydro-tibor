import { LiveShareError } from '../lib/live_share';
import type { BoardItem, BoardMessage } from '../lib/share_board';
import { boards, boardViewports } from './live_share';

export type BoardPresenter = 'primary' | 'companion';
export interface ShareBoardDoc {
    _id: string; revision: number; itemBytes: number; imageBytes: number; issued: number; expiresAt: Date;
    items: Record<string, BoardItem>; images: Record<string, string>; removed: Record<string, boolean>; sizes: Record<string, number>;
    top?: number; viewportVersion?: number; viewportId?: string;
    presentationId?: string; presentationVersion?: number; recentPresentationIds?: string[];
    presenters?: Partial<Record<BoardPresenter, string>>;
    studentCanEdit?: boolean; permissionVersion?: number; permissionId?: string; recentPermissionIds?: string[];
}
export interface BoardViewportDoc { _id: string, top: number, viewportVersion: number, viewportId?: string, expiresAt: Date }

// Leave room for the message envelope. Image payloads are projected out of every snapshot.
const MAX_ITEM_BYTES = 340 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ISSUED_IDS = 16384;
export const boardExpiry = (now = Date.now()) => new Date(now + 24 * 60 * 60 * 1000);
const conflict = () => new LiveShareError('BOARD_CONFLICT', '这项内容已经改变，请同步后再修改。');
export const boardReadOnly = () => new LiveShareError('BOARD_READ_ONLY', '老师已将演示板设为仅观看。');

async function ensureBoard(id: string) {
    try {
        await boards.updateOne({ _id: id }, { $setOnInsert: {
            revision: 0, itemBytes: 0, imageBytes: 0, issued: 0, viewportVersion: 0, expiresAt: boardExpiry(),
        } }, { upsert: true });
    } catch (err) { if (err.code !== 11000) throw err; }
}

const permissionProjection = { permissionId: 1, permissionVersion: 1, studentCanEdit: 1 };
const permissionState = (board: ShareBoardDoc | null) => ({
    permissionId: board?.permissionId, permissionVersion: board?.permissionVersion || 0, studentCanEdit: board?.studentCanEdit !== false,
});
const viewportProjection = { top: 1, viewportVersion: 1, viewportId: 1 };
const viewportState = (doc: Pick<ShareBoardDoc, 'top' | 'viewportVersion' | 'viewportId'> | null) => ({
    top: doc?.top || 0, viewportVersion: doc?.viewportVersion || 0, viewportId: doc?.viewportId,
});
const presentationProjection = { presentationId: 1, presentationVersion: 1, ...permissionProjection, ...viewportProjection };
async function presentationState(id: string, board: ShareBoardDoc | null) {
    // Pre-upgrade connections may still have their last position in the old, separate collection.
    const viewport = board?.viewportVersion === undefined ? await boardViewports.findOne({ _id: id }) : board;
    return {
        presentationId: board?.presentationId || null, presentationVersion: board?.presentationVersion || 0,
        ...permissionState(board), ...viewportState(viewport),
    };
}

export async function boardPresentation(id: string) {
    return presentationState(id, await boards.findOne({ _id: id }, { projection: presentationProjection }));
}

// Only the teacher passes no version. Recheck at commit time, even across a rapid lock + unlock.
const writeGuard = (version?: number) => version === undefined ? {} : {
    studentCanEdit: { $ne: false }, permissionVersion: version || { $in: [null, 0] },
};

export async function desktopBoardPresentation(id: string) {
    const board = await boards.findOne({ _id: id }, { projection: { 'presenters.primary': 1 } });
    return board?.presenters?.primary || null;
}

export async function setBoardPresentation(id: string, presenter: BoardPresenter, presentationId: string, open: boolean) {
    if (open) await ensureBoard(id);
    const field = `presenters.${presenter}`;
    const other = presenter === 'primary' ? '$presenters.companion' : '$presenters.primary';
    // Retain recent open IDs so a lost acknowledgment cannot revive a superseded or closed presentation.
    const query = open ? { recentPresentationIds: { $ne: presentationId } } : { [field]: presentationId };
    const updated = await boards.findOneAndUpdate({ _id: id, ...query }, open ? {
        $set: { expiresAt: boardExpiry(), [field]: presentationId, presentationId }, $inc: { presentationVersion: 1 },
        $push: { recentPresentationIds: { $each: [presentationId], $slice: -64 } },
    } : [{ $set: {
        expiresAt: boardExpiry(), [field]: '$$REMOVE', presentationId: { $ifNull: [other, '$$REMOVE'] },
        presentationVersion: { $add: ['$presentationVersion', 1] },
    } }], { returnDocument: 'after', projection: presentationProjection });
    return { changed: !!updated, state: updated ? await presentationState(id, updated) : await boardPresentation(id) };
}

export async function setBoardVisibility(id: string, presentationId: string, open: boolean, studentVersion?: number) {
    await ensureBoard(id);
    const updated = await boards.findOneAndUpdate({ _id: id, ...writeGuard(studentVersion), recentPresentationIds: { $ne: presentationId } }, {
        $set: { expiresAt: boardExpiry(), ...(open && { presentationId, presenters: { primary: presentationId } }) },
        ...(!open && { $unset: { presentationId: '', presenters: '' } }),
        $inc: { presentationVersion: 1 },
        $push: { recentPresentationIds: { $each: [presentationId], $slice: -64 } },
    }, { returnDocument: 'after', projection: presentationProjection });
    const state = updated ? await presentationState(id, updated) : await boardPresentation(id);
    if (studentVersion !== undefined && (!state.studentCanEdit || state.permissionVersion !== studentVersion)) throw boardReadOnly();
    return { changed: !!updated, state };
}

export async function boardPermissions(id: string) {
    return permissionState(await boards.findOne({ _id: id }, { projection: permissionProjection }));
}

export async function setBoardPermissions(id: string, permissionId: string, studentCanEdit: boolean) {
    await ensureBoard(id);
    const updated = await boards.findOneAndUpdate({ _id: id, recentPermissionIds: { $ne: permissionId } }, {
        $set: { expiresAt: boardExpiry(), permissionId, studentCanEdit }, $inc: { permissionVersion: 1 },
        $push: { recentPermissionIds: { $each: [permissionId], $slice: -64 } },
    }, { returnDocument: 'after', projection: presentationProjection });
    return { changed: !!updated, state: updated ? await presentationState(id, updated) : await boardPresentation(id) };
}

export async function setBoardViewport(id: string, top: number, viewportId?: string, studentVersion?: number) {
    // Guard the scroll and permission on one document. A projected version read + updateOne
    // avoids retryable findAndModify copying the full image-bearing board on every wheel tick.
    const guard = writeGuard(studentVersion);
    const projection = { viewportVersion: 1, permissionVersion: 1, studentCanEdit: 1 };
    for (let attempt = 0; attempt < 6; attempt++) {
        // eslint-disable-next-line no-await-in-loop
        const board = await boards.findOne({ _id: id }, { projection });
        if (studentVersion !== undefined && (board?.studentCanEdit === false || (board?.permissionVersion || 0) !== studentVersion)) return null;
        if (!board) {
            // eslint-disable-next-line no-await-in-loop
            await ensureBoard(id);
            continue;
        }
        // Old in-progress lessons keep their sequence, including after a reconnect.
        // eslint-disable-next-line no-await-in-loop
        const previous = board.viewportVersion ?? (await boardViewports.findOne({ _id: id }))?.viewportVersion ?? 0;
        const viewportVersion = previous + 1;
        // eslint-disable-next-line no-await-in-loop
        const result = await boards.updateOne({ _id: id, ...guard, viewportVersion: board.viewportVersion ?? { $exists: false } }, {
            $set: { top, viewportVersion, expiresAt: boardExpiry(), ...(viewportId && { viewportId }) },
            ...(!viewportId && { $unset: { viewportId: '' as const } }),
        });
        if (result.matchedCount) return { top, viewportId, viewportVersion, permissionVersion: board.permissionVersion || 0 };
    }
    // Do not stall the ordered socket queue under a storm of simultaneous scrolls.
    return null;
}

export async function boardState(id: string) {
    const board = await boards.findOne({ _id: id }, { projection: { items: 1, revision: 1, ...permissionProjection } });
    return { ...permissionState(board), revision: board?.revision || 0, items: Object.values(board?.items || {}) };
}

export async function boardImage(id: string, imageId: string) {
    const key = `i_${imageId}`;
    const board = await boards.findOne({ _id: id }, { projection: { [`images.${key}`]: 1 } });
    const data = board?.images?.[key];
    if (!data) throw new LiveShareError('BOARD_IMAGE_MISSING', '这张图片已被移除。');
    return data;
}

export async function editBoard(id: string, m: Extract<BoardMessage, { type: 'board:edit' }>, studentVersion?: number) {
    const key = `i_${m.removeId || m.item.id}`;
    // Keep the current image outside the projection even when moving a large pasted image.
    const itemPath = `items.${key}`;
    const imagePath = `images.${key}`;
    const removedPath = `removed.${key}`;
    if (!m.base) await ensureBoard(id);
    const previous = await boards.findOne({ _id: id }, { projection: { [itemPath]: 1, [removedPath]: 1, [`sizes.${key}`]: 1 } });
    const old = previous?.items?.[key];
    // Partially erasing a shape leaves a collection of freehand paths under the original ID.
    const clippedShape = m.item?.kind === 'stroke' && (old?.kind === 'rect' || old?.kind === 'ellipse');
    if (!previous || previous.removed?.[key] || (old?.version || 0) !== m.base
        || (old && m.item && old.kind !== m.item.kind && !clippedShape)) throw conflict();
    const item = m.item && { ...m.item, version: m.base + 1 };
    const bytes = (item ? Buffer.byteLength(JSON.stringify(item)) + 1 : 0) - (old ? Buffer.byteLength(JSON.stringify(old)) + 1 : 0);
    const imageBytes = m.imageData?.length || (m.removeId ? -(previous.sizes?.[key] || 0) : 0);
    const versionFilter = old ? { [`${itemPath}.version`]: m.base } : { [itemPath]: { $exists: false }, [removedPath]: { $exists: false } };
    const changed = await boards.findOneAndUpdate({
        _id: id, ...versionFilter, ...(!old && { issued: { $lt: MAX_ISSUED_IDS } }),
        ...writeGuard(studentVersion),
        ...(bytes > 0 && { itemBytes: { $lte: MAX_ITEM_BYTES - bytes } }),
        ...(imageBytes > 0 && { imageBytes: { $lte: MAX_IMAGE_BYTES - imageBytes } }),
    }, {
        $inc: { revision: 1, itemBytes: bytes, imageBytes, issued: old ? 0 : 1 },
        $set: { expiresAt: boardExpiry(), ...(item ? { [itemPath]: item } : { [removedPath]: true }),
            ...(m.imageData && { [imagePath]: m.imageData, [`sizes.${key}`]: imageBytes }) },
        ...(m.removeId && { $unset: { [itemPath]: '', [imagePath]: '', [`sizes.${key}`]: '' } }),
    }, { projection: { revision: 1 }, returnDocument: 'after' });
    if (!changed) {
        if (studentVersion !== undefined) {
            const state = await boardPermissions(id);
            if (!state.studentCanEdit || state.permissionVersion !== studentVersion) throw boardReadOnly();
        }
        if (!await boards.findOne({ _id: id, ...versionFilter }, { projection: { _id: 1 } })) throw conflict();
        throw new LiveShareError('BOARD_FULL', '演示板内容较多，请删除不需要的内容后再试。');
    }
    return { revision: changed.revision, ...(item ? { item } : { removeId: m.removeId }) };
}
