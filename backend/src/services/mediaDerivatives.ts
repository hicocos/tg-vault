import path from 'node:path';
import { query } from '../db/index.js';
import { generateMediaPreview, generateThumbnail, getImageDimensions } from '../utils/thumbnail.js';
import { mediaConcurrency } from '../utils/mediaControl.js';
import { resolveStorageFile, safeUnlink, UnsafeLocalPathError } from '../utils/localPath.js';
import { isUuid } from '../utils/typeGuards.js';

export type MediaDerivativeStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'not_required';

interface MediaDerivativeJob {
    fileId: string;
    sourcePath: string;
    storedName: string;
    mimeType: string;
    cleanupSource?: boolean;
}

interface MediaDerivativeRow {
    id: string;
    stored_name: string;
    mime_type: string;
    path: string;
    derivative_source_path: string | null;
    derivative_cleanup_source: boolean;
}

const concurrency = mediaConcurrency;
const timeoutMs = Math.max(10_000, Number.parseInt(process.env.MEDIA_DERIVATIVE_TIMEOUT_MS || '120000', 10) || 120_000);
const queue: MediaDerivativeJob[] = [];
const queuedIds = new Set<string>();
let active = 0;

// 重启后会从索引恢复任务。清理标记只适用于各上传入口创建的暂存文件。
const uploadRoot = path.resolve(process.env.UPLOAD_DIR || './data/uploads');
const chunkRoot = path.resolve(process.env.CHUNK_DIR || './data/chunks');
const tempRoot = path.resolve('data/temp');

function derivativeSourceRoot(job: MediaDerivativeJob): string {
    if (!job.cleanupSource) return uploadRoot;
    const source = path.resolve(job.sourcePath);
    const { dir, name, ext } = path.parse(source);
    if (dir === tempRoot && isUuid(name)) return tempRoot;
    if (dir === uploadRoot && ext === '.merged' && isUuid(name)) return uploadRoot;
    if (source === path.join(chunkRoot, 'mcp', `${job.fileId}.upload`)
        || source === path.join(chunkRoot, 'qbittorrent-media', job.fileId)) return chunkRoot;
    throw new UnsafeLocalPathError();
}

/** Abort the underlying work at its deadline; do not release until it settles. */
async function settleWithDeadline<T>(work: (signal: AbortSignal) => Promise<T>, label: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${label}超时`)), timeoutMs);
    timer.unref?.();
    try {
        const value = await work(controller.signal);
        controller.signal.throwIfAborted();
        return value;
    } finally {
        clearTimeout(timer);
    }
}

function requiredResult<T>(value: T | null | undefined, label: string): T {
    if (value == null) throw new Error(`${label}未生成有效输出`);
    return value;
}

async function processJob(job: MediaDerivativeJob): Promise<void> {
    const claimed = await query(
        `UPDATE files
         SET derivative_status = 'processing', derivative_error = NULL,
             derivative_started_at = NOW(), derivative_attempts = derivative_attempts + 1, updated_at = NOW()
         WHERE id = $1 AND derivative_status = 'queued'
         RETURNING id`,
        [job.fileId],
    );
    if (!claimed.rowCount) return;

    let cleanupRoot: string | undefined;
    try {
        const root = derivativeSourceRoot(job);
        const source = await resolveStorageFile(root, job.sourcePath);
        if (job.cleanupSource) cleanupRoot = root;
        const thumbnail = requiredResult(
            await settleWithDeadline(signal => generateThumbnail(source, job.storedName, job.mimeType, signal), '缩略图生成'),
            '缩略图',
        );
        const dimensions = await settleWithDeadline(signal => getImageDimensions(source, job.mimeType, signal), '媒体尺寸读取');
        if (!(dimensions.width > 0 && dimensions.height > 0)) throw new Error('媒体尺寸无效');
        const preview = await settleWithDeadline(
            signal => generateMediaPreview(source, job.storedName, job.mimeType, job.fileId, signal), '预览生成',
        );

        await query(
            `UPDATE files
             SET thumbnail_path = $1, preview_path = $2, width = $3, height = $4,
                 derivative_status = 'ready', derivative_error = NULL,
                 derivative_source_path = NULL, derivative_cleanup_source = FALSE,
                 derivative_started_at = NULL, updated_at = NOW()
             WHERE id = $5`,
            [path.basename(thumbnail), preview ? path.basename(preview) : null, dimensions.width, dimensions.height, job.fileId],
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await query(
            `UPDATE files
             SET derivative_status = 'failed', derivative_error = $1,
                 derivative_started_at = NULL, updated_at = NOW()
             WHERE id = $2`,
            [message.slice(0, 1000), job.fileId],
        ).catch(() => undefined);
        console.error(`[MediaDerivatives] ${job.fileId} 处理失败:`, error);
    } finally {
        if (cleanupRoot) await safeUnlink(job.sourcePath, cleanupRoot).catch(error => {
            console.warn(`[MediaDerivatives] ${job.fileId} 清理暂存文件失败:`, error);
        });
    }
}

function drain(): void {
    while (active < concurrency && queue.length > 0) {
        const job = queue.shift()!;
        active += 1;
        void processJob(job).finally(() => {
            queuedIds.delete(job.fileId);
            active -= 1;
            drain();
        });
    }
}

export function enqueueMediaDerivatives(job: MediaDerivativeJob): void {
    if (queuedIds.has(job.fileId)) return;
    queuedIds.add(job.fileId);
    queue.push(job);
    drain();
}

function jobFromRow(row: MediaDerivativeRow): MediaDerivativeJob | null {
    const sourcePath = row.derivative_source_path || row.path;
    if (!sourcePath) return null;
    return {
        fileId: String(row.id),
        sourcePath: String(sourcePath),
        storedName: String(row.stored_name),
        mimeType: String(row.mime_type),
        cleanupSource: row.derivative_cleanup_source === true,
    };
}

/** Recover persisted queued jobs and stale processing jobs after a restart. */
export async function recoverMediaDerivativeJobs(): Promise<number> {
    await query(
        `UPDATE files
         SET derivative_status = 'queued', derivative_error = '上次处理被中断，已重新排队',
             derivative_started_at = NULL, updated_at = NOW()
         WHERE derivative_status = 'processing'`,
        [],
    );
    const result = await query(
        `SELECT id, stored_name, mime_type, path, derivative_source_path, derivative_cleanup_source
         FROM files
         WHERE derivative_status = 'queued'
         ORDER BY created_at ASC, id ASC
         LIMIT 1000`,
    );
    let recovered = 0;
    for (const row of result.rows as MediaDerivativeRow[]) {
        const job = jobFromRow(row);
        if (!job) continue;
        enqueueMediaDerivatives(job);
        recovered += 1;
    }
    if (recovered > 0) console.log(`[MediaDerivatives] 已恢复 ${recovered} 个持久化任务`);
    return recovered;
}

export function mediaDerivativeQueueSnapshot(): { active: number; queued: number; concurrency: number } {
    return { active, queued: queue.length, concurrency };
}
