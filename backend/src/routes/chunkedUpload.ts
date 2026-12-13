import { Router, Request, Response } from 'express';
import crypto from 'node:crypto';
import { validate as isUuid } from 'uuid';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { rateLimit } from 'express-rate-limit';
import checkDiskSpaceModule from 'check-disk-space';
import { pool, query } from '../db/index.js';
import { getAuthToken } from './auth.js';
import { storageManager } from '../services/storage.js';
import { assertStorageTargetWritable, isStorageCooldownError, sendStorageCooldownHttpError } from '../services/storageCooldownGuard.js';

import { getSignedUrl } from '../middleware/signedUrl.js';
import { reserveStoredName, type StoredNameReservation } from '../utils/fileUtils.js';
import { getFileType, uploadFilenameError } from '../utils/fileMetadata.js';
import { buildUploadCapabilities } from '../utils/uploadCapabilities.js';
import { buildStorageFolderWithRules, getStoragePathRules } from '../utils/storagePath.js';
import { findDuplicateFile, getDuplicateMode } from '../utils/duplicatePolicy.js';
import { acquireStorageAccountOperationLease, type StorageAccountOperationLease } from '../services/storageAccountOperation.js';
import { lockStorageTargetForUse } from '../services/storageAccountLifecycle.js';
import {
    beginChunkCompletionReconciliation, claimChunkReconciliations, resolveClaimedChunkReconciliation,
    compensateChunkCompletionFailure,
    markChunkReconciliationIndexPresent,
    markChunkReconciliationObjectPresent,
    updateChunkReconciliationAfterCompensation,
} from '../services/chunkUploadReconciliation.js';
import {
    ChunkUploadProtocolError,
    ChunkUploadSessionStore,
    PostgresChunkUploadSessionRepository,
    readVerifiedChunk,
    type ChunkUploadSession,
} from '../services/chunkUploadSessions.js';
import { normalizeFolderPath } from '../utils/folderPath.js';
import { enqueueMediaDerivatives } from '../services/mediaDerivatives.js';

const router = Router();
const checkDiskSpace = (checkDiskSpaceModule as any).default || checkDiskSpaceModule;
const UPLOAD_DIR = process.env.UPLOAD_DIR || './data/uploads';
const THUMBNAIL_DIR = process.env.THUMBNAIL_DIR || './data/thumbnails';
const CHUNK_DIR = process.env.CHUNK_DIR || './data/chunks';
const {
    chunkBytes: MAX_CHUNK_BYTES, maxChunkUploadBytes: MAX_TOTAL_BYTES, maxChunks: MAX_TOTAL_CHUNKS,
    globalSessionBudgetBytes: GLOBAL_BUDGET_BYTES, sessionTtlMs: SESSION_TTL_MS,
} = buildUploadCapabilities();
const DISK_RESERVE_BYTES = Math.max(1024 ** 3, (parseInt(process.env.CHUNK_DISK_RESERVE_GB || '8', 10) || 8) * 1024 ** 3);
const COMPLETION_LEASE_MS = Math.max(60_000, parseInt(process.env.CHUNK_COMPLETION_LEASE_MS || String(30 * 60 * 1000), 10));

[UPLOAD_DIR, THUMBNAIL_DIR, CHUNK_DIR].forEach(dir => fs.mkdirSync(dir, { recursive: true }));

const chunkRepository = new PostgresChunkUploadSessionRepository(pool);
const chunkStore = new ChunkUploadSessionStore(chunkRepository, {
    maxTotalBytes: MAX_TOTAL_BYTES,
    globalBudgetBytes: GLOBAL_BUDGET_BYTES,
    diskReserveBytes: DISK_RESERVE_BYTES,
    getDiskFreeBytes: async () => (await checkDiskSpace(path.resolve(CHUNK_DIR))).free,
});
const runChunkMaintenance = async () => {
    const reconciliationLease = crypto.randomUUID();
    const pending = await claimChunkReconciliations(pool, reconciliationLease, 100);
    for (const row of pending) {
        const target = storageManager.getTarget(row.provider, row.accountId);
        await resolveClaimedChunkReconciliation({
            db: pool,
            leaseToken: reconciliationLease,
            row,
            deleteObject: storedPath => target.provider.deleteFile(storedPath),
        }).catch(error => console.error(`分块 journal resolve 失败: ${row.operationId}`, error));
    }
    const expiredIds = await chunkRepository.deleteExpiredSessions(100);
    await Promise.all(expiredIds.map(uploadId =>
        fsPromises.rm(path.join(CHUNK_DIR, uploadId), { recursive: true, force: true })
            .catch(error => console.error(`清理过期分块目录失败: ${uploadId}`, error)),
    ));
    await chunkRepository.recoverExpiredCompletions(100);
};
const completionRecoveryTimer = setInterval(() => {
    void runChunkMaintenance().catch(error => console.error('分块上传维护失败:', error));
}, Math.max(60_000, Math.floor(COMPLETION_LEASE_MS / 2)));
completionRecoveryTimer.unref?.();

router.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    // 正常写入受会话分块数和容量预算约束。控制请求、重复分块和失败请求仍计入限流。
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.locals.recordedChunk === true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: '分块上传请求过于频繁，请稍后再试' },
}));

router.param('uploadId', (_req, res, next, value) => {
    if (!isUuid(value)) return res.status(400).json({ error: '上传会话 ID 无效' });
    next();
});

function ownerId(req: Request): string {
    const token = getAuthToken(req);
    if (!token) throw new ChunkUploadProtocolError('ChunkOwnerError', '缺少认证会话');
    return stableWebAdminPrincipalId();
}

function stableWebAdminPrincipalId(): string {
    return crypto.createHash('sha256').update('tg-vault:web-admin:v1').digest('hex');
}

function safeChunkPath(uploadId: string, chunkIndex: number): string {
    return path.join(path.resolve(CHUNK_DIR), uploadId, `chunk_${chunkIndex}`);
}


function sendProtocolError(res: Response, error: unknown): Response {
    if (error instanceof ChunkUploadProtocolError) {
        const status = error.name === 'ChunkNotFoundError' ? 404 : error.name === 'ChunkOwnerError' ? 401
            : /TooLarge|TotalSize/.test(error.name) ? 413
                : error.name === 'ChunkDiskReserveError' ? 507
                    : error.name === 'ChunkBudgetError' ? 429
                        : /State|Conflict/.test(error.name) ? 409 : 400;
        return res.status(status).json({ error: error.message, code: error.name });
    }
    console.error('分块上传协议失败:', error);
    return res.status(500).json({ error: '分块上传失败' });
}

router.post('/init', async (req: Request, res: Response) => {
    let uploadDirectory = '';
    let admissionLease: StorageAccountOperationLease | null = null;
    try {
        const { filename, mimeType, totalSize, folder, targetProvider, targetAccountId } = req.body;
        const bytes = Number(totalSize);
        const chunks = Math.ceil(bytes / MAX_CHUNK_BYTES);
        if (typeof filename !== 'string' || !filename.trim() || typeof mimeType !== 'string') {
            return res.status(400).json({ error: '缺少必要参数' });
        }
        const nameError = uploadFilenameError(filename);
        if (nameError) return res.status(400).json({ error: nameError });
        if (!Number.isSafeInteger(chunks) || chunks < 1 || chunks > MAX_TOTAL_CHUNKS || !Number.isSafeInteger(bytes) || bytes < 1) {
            return res.status(400).json({ error: '上传参数无效' });
        }
        let normalizedFolder: string | null = null;
        try {
            normalizedFolder = folder == null || folder === '' ? null : normalizeFolderPath(folder);
        } catch (error) {
            return res.status(400).json({ error: error instanceof Error ? error.message : '文件夹路径无效' });
        }
        let target;
        if (targetProvider) {
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                const selected = await lockStorageTargetForUse(
                    client,
                    String(targetProvider),
                    targetAccountId ? String(targetAccountId) : null,
                );
                admissionLease = await acquireStorageAccountOperationLease(pool, selected.accountId, 'chunk_admission');
                await client.query('COMMIT');
                target = storageManager.getTarget(selected.provider, selected.accountId);
            } catch (error) {
                await client.query('ROLLBACK').catch(() => undefined);
                throw error;
            } finally {
                client.release();
            }
        } else {
            target = storageManager.getActiveTarget();
        }
        const now = new Date();
        const session: ChunkUploadSession = {
            uploadId: crypto.randomUUID(),
            ownerId: ownerId(req),
            filename,
            mimeType: mimeType.slice(0, 100),
            folder: normalizedFolder,
            totalSize: bytes,
            totalChunks: chunks,
            receivedBytes: 0,
            status: 'open',
            targetProvider: target.provider.name,
            targetAccountId: target.accountId,
            expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
            completionToken: null,
            completionExpiresAt: null,
            completedFileId: null,
            lastError: null,
            createdAt: now,
            updatedAt: now,
        };
        uploadDirectory = path.join(CHUNK_DIR, session.uploadId);
        await fsPromises.mkdir(uploadDirectory, { recursive: true });
        await chunkStore.reserve(session);
        res.json({
            success: true,
            uploadId: session.uploadId,
            expiresAt: session.expiresAt.toISOString(),
            maxChunkBytes: MAX_CHUNK_BYTES,
            totalChunks: chunks,
            target: {
                provider: target.provider.name,
                accountId: target.accountId,
                folder: normalizedFolder,
            },
        });
    } catch (error) {
        if (uploadDirectory) await fsPromises.rm(uploadDirectory, { recursive: true, force: true }).catch(() => undefined);
        if (/上传目标|存储账户/.test(error instanceof Error ? error.message : '')) {
            res.status(409).json({ error: error instanceof Error ? error.message : '上传目标无效' });
        } else {
            sendProtocolError(res, error);
        }
    } finally {
        await admissionLease?.release();
    }
});

router.post('/chunk', async (req: Request, res: Response) => {
    try {
        const uploadId = String(req.headers['x-upload-id'] || '');
        const chunkIndex = Number(req.headers['x-chunk-index']);
        const expectedSize = Number(req.headers['x-chunk-size'] ?? req.headers['content-length']);
        const expectedSha256 = String(req.headers['x-chunk-sha256'] || '').toLowerCase();
        if (!isUuid(uploadId) || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= MAX_TOTAL_CHUNKS ||
            !Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_CHUNK_BYTES || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
            req.resume();
            return res.status(400).json({ error: '分块索引、大小或 SHA-256 无效' });
        }
        const result = await chunkStore.writeChunk({
            uploadId,
            ownerId: ownerId(req),
            index: chunkIndex,
            expectedSize,
            expectedSha256,
            finalPath: safeChunkPath(uploadId, chunkIndex),
            input: req,
            maxChunkBytes: MAX_CHUNK_BYTES,
        });
        res.locals.recordedChunk = result.status === 'recorded';
        res.json({
            success: true,
            chunkIndex,
            duplicate: result.status === 'duplicate',
            receivedBytes: result.receivedBytes,
            totalSize: result.totalSize,
            progress: Math.round(result.receivedBytes / result.totalSize * 100),
        });
    } catch (error) {
        req.resume();
        sendProtocolError(res, error);
    }
});

async function mergeChunks(uploadId: string, chunks: Awaited<ReturnType<typeof chunkStore.chunks>>, targetPath: string, expectedBytes: number): Promise<void> {
    if (chunks.length === 0) throw new Error('分块不完整');
    const temporary = `${targetPath}.${crypto.randomUUID()}.part`;
    const expectedDirectory = path.dirname(safeChunkPath(uploadId, 0));
    await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
    async function* contents() {
        for (const [index, chunk] of chunks.entries()) {
            if (chunk.index !== index) throw new Error(`分块 ${index} 元数据无效`);
            yield* readVerifiedChunk(chunk, expectedDirectory, MAX_CHUNK_BYTES);
        }
    }
    try {
        await pipeline(contents(), fs.createWriteStream(temporary, { flags: 'wx' }));
        const stat = await fsPromises.stat(temporary);
        if (stat.size !== expectedBytes) throw new Error('合并后文件大小与声明大小不一致');
        await fsPromises.rename(temporary, targetPath);
    } catch (error) {
        await fsPromises.rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
}

router.post('/complete', async (req: Request, res: Response) => {
    const uploadId = String(req.body?.uploadId || '');
    if (!isUuid(uploadId)) return res.status(400).json({ error: '上传会话 ID 无效' });
    let owner = '';
    let token = '';
    let tempMergedPath = '';
    let storageLease: StorageAccountOperationLease | null = null;
    let nameReservation: StoredNameReservation | undefined;
    let completionHeartbeat: ReturnType<typeof setInterval> | null = null;
    let completionLeaseError: unknown = null;
    try {
        owner = ownerId(req);
        const current = await chunkStore.status(uploadId, owner);
        if (!current) return res.status(404).json({ error: '上传会话不存在' });
        if (current.status === 'completed' && current.completedFileId) {
            const existing = await query('SELECT id, name, type, size, created_at, source, folder, thumbnail_path FROM files WHERE id = $1', [current.completedFileId]);
            if (!existing.rows[0]) return res.status(409).json({ error: '完成记录指向的文件不存在' });
            const file = existing.rows[0];
            return res.json({
                success: true,
                idempotent: true,
                file: {
                    id: file.id,
                    name: file.name,
                    type: file.type,
                    size: file.size,
                    thumbnailUrl: file.thumbnail_path ? getSignedUrl(file.id, 'thumbnail', undefined, current.targetAccountId ?? 'local') : undefined,
                    previewUrl: getSignedUrl(file.id, 'preview', undefined, current.targetAccountId ?? 'local'),
                    date: file.created_at,
                    source: file.source,
                    folder: file.folder,
                },
            });
        }
        if (current.status === 'failed') {
            return res.status(409).json({ error: '上次完成失败，请先重试上传会话', retryable: true, lastError: current.lastError });
        }
        token = crypto.randomUUID();
        const claim = await chunkStore.claimCompletion(uploadId, owner, token, new Date(Date.now() + COMPLETION_LEASE_MS));
        if (!claim) return res.status(409).json({ error: '上传未完整、已由其他请求处理或状态不可完成' });
        completionHeartbeat = setInterval(() => {
            void chunkStore.renewCompletion(uploadId, owner, token, new Date(Date.now() + COMPLETION_LEASE_MS))
                .then(renewed => { if (!renewed) completionLeaseError = new Error('完成租约已失效'); })
                .catch(error => { completionLeaseError = error; });
        }, Math.max(30_000, Math.floor(COMPLETION_LEASE_MS / 3)));
        completionHeartbeat.unref?.();

        const session = claim.session;
        storageLease = await acquireStorageAccountOperationLease(pool, session.targetAccountId, 'chunk_completion');
        const target = storageManager.getTarget(session.targetProvider, session.targetAccountId);
        await assertStorageTargetWritable(target);
        const storageFolder = buildStorageFolderWithRules({
            source: 'web', folder: session.folder, mimeType: session.mimeType, fileName: session.filename,
        }, await getStoragePathRules());
        tempMergedPath = path.join(path.resolve(UPLOAD_DIR), `${uploadId}.merged`);
        await mergeChunks(uploadId, claim.chunks, tempMergedPath, session.totalSize);

        const duplicate = (await getDuplicateMode()) === 'skip'
            ? await findDuplicateFile(session.filename, storageFolder, session.totalSize, session.targetAccountId) : null;
        if (duplicate) {
            await fsPromises.rm(tempMergedPath, { force: true });
            if (!(await chunkStore.complete(uploadId, owner, token, duplicate.id))) throw new Error('完成租约已失效');
            await fsPromises.rm(path.join(CHUNK_DIR, uploadId), { recursive: true, force: true })
                .catch(error => console.error('清理已完成重复上传的分块失败:', error));
            return res.json({
                success: true,
                skipped: true,
                reason: 'duplicate',
                file: {
                    id: duplicate.id,
                    name: duplicate.name,
                    size: duplicate.size,
                    folder: duplicate.folder,
                    date: duplicate.created_at,
                },
            });
        }
        nameReservation = await reserveStoredName(target.provider, session.filename, storageFolder, session.targetAccountId);
        const { storedName } = nameReservation;

        const type = getFileType(session.mimeType);
        const derivativeStatus = type === 'image' || type === 'video' ? 'queued' : 'not_required';
        const operationId = await beginChunkCompletionReconciliation(pool, {
            uploadId,
            completionToken: token,
            provider: target.provider.name,
            accountId: session.targetAccountId,
        });
        let storedPath = '';
        let file: any = null;
        const compensateAfterSideEffectFailure = async (reason: unknown) => {
            if (!storedPath) {
                await updateChunkReconciliationAfterCompensation(pool, operationId, {
                    objectState: 'unknown', indexState: 'deleted',
                    reason: `provider 保存结果不确定: ${reason instanceof Error ? reason.message : String(reason)}`,
                });
                throw new Error(`分块完成保存结果不确定，需要人工对账: operation=${operationId}`, { cause: reason });
            }
            const outcome = await compensateChunkCompletionFailure({
                uploadId,
                completionToken: token,
                provider: target.provider.name,
                accountId: session.targetAccountId,
                storedPath,
                fileId: file ? String(file.id) : '',
                deleteObject: () => target.provider.deleteFile(storedPath),
                deleteIndex: async () => !file || (await query('DELETE FROM files WHERE id = $1', [file.id])).rowCount === 1,
                persist: evidence => updateChunkReconciliationAfterCompensation(pool, operationId, evidence),
                initialIndexState: file ? 'present' : 'deleted',
            });
            if (!outcome.reconciled) {
                throw new Error(`分块完成补偿结果不确定，需要人工对账: operation=${outcome.operationId}`, { cause: reason });
            }
        };
        try {
            storedPath = await target.provider.saveFile(tempMergedPath, storedName, session.mimeType, storageFolder);
            await markChunkReconciliationObjectPresent(pool, operationId, storedPath);
            const indexed = await query(
                `INSERT INTO files
                 (name, stored_name, type, mime_type, size, path, source, folder, storage_account_id,
                  derivative_status, derivative_source_path, derivative_cleanup_source)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                 RETURNING id, created_at, name, type, size, source`,
                [session.filename, storedName, type, session.mimeType, session.totalSize, storedPath,
                    target.provider.name, storageFolder, session.targetAccountId, derivativeStatus,
                    derivativeStatus === 'queued' ? (target.provider.name === 'local' ? storedPath : tempMergedPath) : null,
                    derivativeStatus === 'queued' && target.provider.name !== 'local'],
            );
            file = indexed.rows[0];
            await markChunkReconciliationIndexPresent(pool, operationId, String(file.id));
        } catch (sideEffectError) {
            await compensateAfterSideEffectFailure(sideEffectError);
            throw sideEffectError;
        }
        const compensateAfterCompletionFailure = compensateAfterSideEffectFailure;
        let completed = false;
        try {
            if (completionLeaseError) throw completionLeaseError;
            completed = await chunkStore.completeWithReconciliation(uploadId, owner, token, file.id, operationId);
        } catch (completionError) {
            await compensateAfterCompletionFailure(completionError);
            throw completionError;
        }
        if (!completed) {
            const completionError = new Error('永久文件已保存，但完成租约失效');
            await compensateAfterCompletionFailure(completionError);
            throw completionError;
        }
        await fsPromises.rm(path.join(CHUNK_DIR, uploadId), { recursive: true, force: true })
            .catch(error => console.error('清理已完成上传的分块失败:', error));
        if (derivativeStatus === 'queued') {
            enqueueMediaDerivatives({
                fileId: String(file.id),
                sourcePath: target.provider.name === 'local' ? storedPath : tempMergedPath,
                storedName,
                mimeType: session.mimeType,
                cleanupSource: target.provider.name !== 'local',
            });
        } else {
            await fsPromises.rm(tempMergedPath, { force: true }).catch(error => console.error('清理合并临时文件失败:', error));
        }
        res.json({
            success: true,
            file: {
                id: file.id,
                name: file.name,
                type: file.type,
                size: file.size,
                derivativeStatus,
                previewUrl: getSignedUrl(file.id, 'preview', undefined, session.targetAccountId ?? 'local'),
                date: file.created_at,
                source: target.provider.name,
                folder: storageFolder,
                storageAccountId: session.targetAccountId,
                target: { provider: target.provider.name, accountId: session.targetAccountId, folder: storageFolder },
            },
        });
    } catch (error) {
        if (uploadId && owner && token) {
            await chunkStore.failCompletion(uploadId, owner, token, error)
                .catch(err => console.error('记录分块完成失败状态出错:', err));
        }
        if (tempMergedPath) await fsPromises.rm(tempMergedPath, { force: true }).catch(() => undefined);
        if (isStorageCooldownError(error)) return sendStorageCooldownHttpError(res, error);
        sendProtocolError(res, error);
    } finally {
        if (completionHeartbeat) clearInterval(completionHeartbeat);
        try { await nameReservation?.release(); }
        finally { await storageLease?.release(); }
    }
});

router.post('/:uploadId/retry', async (req: Request<{ uploadId: string }>, res: Response) => {
    try {
        const reopened = await chunkStore.retryFailed(req.params.uploadId, ownerId(req));
        res.status(reopened ? 200 : 409).json({ success: reopened });
    } catch (error) { sendProtocolError(res, error); }
});

function sessionSummary(session: ChunkUploadSession) {
    return {
        uploadId: session.uploadId,
        filename: session.filename,
        mimeType: session.mimeType,
        folder: session.folder,
        status: session.status,
        totalChunks: session.totalChunks,
        receivedBytes: session.receivedBytes,
        totalSize: session.totalSize,
        progress: Math.round((session.receivedBytes / session.totalSize) * 100),
        maxChunkBytes: MAX_CHUNK_BYTES,
        targetProvider: session.targetProvider,
        targetAccountId: session.targetAccountId,
        expiresAt: session.expiresAt,
        error: session.lastError,
    };
}

async function chunkIdentities(session: ChunkUploadSession) {
    const chunks = await chunkStore.chunks(session.uploadId, session.ownerId);
    return {
        uploadedChunks: chunks.map(chunk => chunk.index),
        uploadedChunkHashes: Object.fromEntries(chunks.map(chunk => [chunk.index, chunk.sha256])),
    };
}

router.get('/sessions', async (req: Request, res: Response) => {
    try {
        const sessions = await chunkStore.list(ownerId(req));
        const accountIds = [...new Set(sessions.map(session => session.targetAccountId).filter((id): id is string => !!id))];
        const accountRows = accountIds.length > 0
            ? await query('SELECT id, name FROM storage_accounts WHERE id = ANY($1::uuid[])', [accountIds])
            : { rows: [] as Array<{ id: string; name: string }> };
        const accountNames = new Map(accountRows.rows.map(row => [String(row.id), String(row.name)]));
        // 页面启动只展示进度。旧客户端仍可获取完整列表，续传按 ID 单独获取哈希。
        const payload = await Promise.all(sessions.map(async session => ({
            ...sessionSummary(session),
            targetAccountName: session.targetAccountId ? accountNames.get(session.targetAccountId) || null : '服务器本地目录',
            ...(req.query.view === 'summary' ? {} : await chunkIdentities(session)),
        })));
        res.json({ sessions: payload });
    } catch (error) {
        sendProtocolError(res, error);
    }
});

router.delete('/:uploadId', async (req: Request<{ uploadId: string }>, res: Response) => {
    try {
        const result = await chunkStore.cancel(req.params.uploadId, ownerId(req));
        if (result === 'busy') return res.status(409).json({ error: '上传正在完成，暂时不能取消', status: result });
        if (result === 'cancelled') await fsPromises.rm(path.join(CHUNK_DIR, req.params.uploadId), { recursive: true, force: true });
        res.status(result === 'not_found' ? 404 : 200).json({ success: result !== 'not_found', status: result });
    } catch (error) { sendProtocolError(res, error); }
});

router.get('/:uploadId/status', async (req: Request<{ uploadId: string }>, res: Response) => {
    try {
        const session = await chunkStore.status(req.params.uploadId, ownerId(req));
        if (!session) return res.status(404).json({ error: '上传会话不存在' });
        res.json({
            ...sessionSummary(session),
            ...await chunkIdentities(session),
            expired: session.expiresAt.getTime() <= Date.now(),
            completedFileId: session.completedFileId,
        });
    } catch (error) { sendProtocolError(res, error); }
});

export default router;
