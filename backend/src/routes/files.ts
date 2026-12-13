import express, { Router, Request, Response } from 'express';
import { buildStorageCapabilities } from '../utils/storageProductContract.js';
import { query } from '../db/index.js';
import path from 'path';
import { getSignedUrl } from '../middleware/signedUrl.js';
import { isUuid } from '../utils/typeGuards.js';
import { CLOUD_SOURCES, getCurrentStorageScope, getScopedFileById, nextParam, removePhysicalFile, updateScopedFileById } from '../utils/fileScope.js';
import { FileOperationError, normalizeFileName } from '../services/scopedFiles.js';
import { createFileDeletionService } from '../services/fileDeletion.js';
import { webDestructiveConfirmationStore } from '../services/webDestructiveConfirmation.js';
import { getAuthToken } from './auth.js';
import { resolveStorageFile, UnsafeLocalPathError } from '../utils/localPath.js';
import { generateMediaPreview } from '../utils/thumbnail.js';
import {
    buildFilePageQuery,
    buildFolderAggregationQuery,
    cursorForFile,
    decodeFileQueryCursor,
    normalizeFileQuery,
    type FileQueryScope,
} from '../services/fileQuery.js';
import { normalizeFolderPath } from '../utils/folderPath.js';
import { formatBytes } from '../utils/fileMetadata.js';
import { inlineMediaType, setMediaResponseHeaders } from '../services/mediaResponseHeaders.js';
import { checkCloudMedia, sendMediaError, streamCloudMedia, serveLocalMedia } from '../services/mediaStreamResponse.js';
import type { IStorageProvider } from '../services/storage/contracts.js';

const router = Router();

router.use((req, res, next) => {
    const storage = req.query.storage;
    if (storage !== undefined && (
        !['GET', 'HEAD'].includes(req.method)
        || (storage !== 'local' && !isUuid(storage))
    )) {
        return res.status(400).json({ error: 'invalid file storage scope' });
    }
    res.locals.readStorage = storage;
    next();
});

function getReadFileById(id: string, storage?: string) {
    const scope = storage === 'local' ? { clause: "source = 'local'", params: [] }
        : storage ? { clause: 'storage_account_id = $1', params: [storage] } : undefined;
    return getScopedFileById(id, scope);
}

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || './data/uploads');
const THUMBNAIL_DIR = path.resolve(process.env.THUMBNAIL_DIR || './data/thumbnails');
const PREVIEW_DIR = path.resolve(process.env.PREVIEW_DIR || './data/previews');

async function existingMediaPath(directory: string, candidate: string): Promise<string | null> {
    try {
        return await resolveStorageFile(directory, candidate);
    } catch (error) {
        if (error instanceof UnsafeLocalPathError ||
            ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code || '')) return null;
        throw error;
    }
}

// 历史路径也走 API 使用的真实路径校验和分段读取，不提供隐藏文件或目录索引。
export function legacyMediaHandler(directory: string): express.RequestHandler {
    return async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        try {
            const relative = decodeURIComponent(req.path).slice(1);
            if (/[\\\0]/.test(relative) || relative.split('/').some(part => !part || part.startsWith('.'))) return next();
            const real = await existingMediaPath(directory, path.join(directory, relative));
            if (!real) return res.status(404).end();
            await serveLocalMedia(req, res, real, express.static.mime.lookup(real), { name: path.basename(relative) });
        } catch (error) {
            if (error instanceof URIError) return res.status(400).end();
            sendMediaError(res, error);
        }
    };
}

function getSafeLocalFilePath(file: { path: string; stored_name: string }) {
    return existingMediaPath(UPLOAD_DIR, file.path || path.join(UPLOAD_DIR, file.stored_name));
}

function getCachedPreviewPath(file: { preview_path: string | null; type: string }) {
    return file.preview_path && (file.type === 'image' || file.type === 'video')
        ? existingMediaPath(PREVIEW_DIR, path.join(PREVIEW_DIR, path.basename(file.preview_path)))
        : null;
}

function derivativeCacheControl(res: Response): string {
    // 只有签名仍有效时才能免验证复用。仅靠 Cookie 的请求每次都要核对会话。
    const expiresAt = res.locals.signedUrlExpiresAt;
    if (!expiresAt) return 'private, no-cache';
    const seconds = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    return `private, max-age=${Math.min(86400, seconds)}, must-revalidate`;
}

type CloudMediaFile = { path: string; source: string; storage_account_id: string; name: string; stored_name: string; mime_type: string | null };

const appHosts = new Set([
    ...(process.env.CORS_ORIGIN || '').split(','),
    process.env.VITE_API_URL, process.env.OAUTH_CALLBACK_BASE_URL, process.env.OAUTH_FRONTEND_ORIGIN,
].map(origin => origin && URL.parse(origin)?.hostname).filter(Boolean));

// 云盘自行决定响应头。文件改名后仍要检查存储名，分域部署也要排除 Web 与 API 主机。
async function directMediaUrl(req: Request, provider: IStorageProvider, file: CloudMediaFile) {
    if (!inlineMediaType(file.mime_type, file.name) || !inlineMediaType(file.mime_type, file.stored_name)) return '';
    const url = await provider.getPreviewUrl(file.path);
    if (!url) return '';
    const target = URL.parse(url);
    if (!target || target.protocol !== 'https:' || target.username || target.password) return '';
    if (appHosts.has(target.hostname) || target.hostname === req.hostname?.toLowerCase()
        || target.hostname === URL.parse(`https://${req.get('host')}`)?.hostname) return '';
    return target.href;
}

async function serveCloudMedia(req: Request, res: Response, file: CloudMediaFile, purpose: 'preview' | 'original' | 'download'): Promise<void> {
    const { storageManager } = await import('../services/storage.js');
    const provider = storageManager.getProvider(`${file.source}:${file.storage_account_id}`);
    // 签名预览和下载不能换取一条有效期更长的云盘直链。只有登录后打开原件才允许跳转。
    const url = purpose === 'original' ? await directMediaUrl(req, provider, file) : '';
    res.set('Cache-Control', 'private, no-store');
    if (url) {
        res.set('Referrer-Policy', 'no-referrer');
        res.redirect(url);
        return;
    }
    setMediaResponseHeaders(res, file.mime_type, file.name, purpose === 'download');
    await streamCloudMedia(req, res, provider, file.path);
}

function mapFileForList(file: any, storage?: string) {
    const signedStorage = storage ?? file.storage_account_id ?? 'local';
    return {
        ...file,
        size: formatBytes(Number(file.size)),
        date: formatRelativeTime(file.created_at),
        browseStorage: storage,
        thumbnailUrl: file.thumbnail_path
            ? getSignedUrl(file.id, 'thumbnail', undefined, signedStorage)
            : undefined,
        previewUrl: getSignedUrl(file.id, 'preview', undefined, signedStorage),
    };
}

async function getFileQueryScope(storage?: string): Promise<FileQueryScope> {
    if (storage) return storage === 'local' ? { kind: 'local' } : { kind: 'account', accountId: storage };
    const { storageManager } = await import('../services/storage.js');
    const provider = storageManager.getProvider();
    return provider.name === 'local'
        ? { kind: 'local' }
        : { kind: 'account', accountId: storageManager.getActiveAccountId() || '' };
}

async function queryFilesPage(rawOptions: Record<string, unknown>, storage?: string) {
    const options = normalizeFileQuery(rawOptions);
    if (options.cursor && !decodeFileQueryCursor(options.cursor, options.sort, options.direction)) {
        throw new Error('invalid cursor');
    }
    const scope = await getFileQueryScope(storage);
    const built = buildFilePageQuery(scope, options, rawOptions.page === 'cursor' ? ["name <> '.folder'"] : []);
    const result = await query(built.text, built.params);
    const rows = result.rows.slice(0, options.limit);
    return {
        files: rows.map(row => mapFileForList(row, storage)),
        nextCursor: result.rows.length > options.limit && rows.length > 0
            ? cursorForFile(rows[rows.length - 1], options.sort, options.direction)
            : null,
        hasMore: result.rows.length > options.limit,
    };
}

function shouldReturnPagedEnvelope(req: Request): boolean {
    return req.query.page === 'cursor' || req.query.cursor !== undefined || req.query.limit !== undefined
        || ['q', 'type', 'folder', 'favorite', 'sort', 'direction'].some(key => req.query[key] !== undefined);
}

// 获取文件列表（所有过滤/排序在服务端全局执行）
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = await queryFilesPage(req.query as Record<string, unknown>, res.locals.readStorage);
        if (shouldReturnPagedEnvelope(req)) {
            return res.json(page);
        }
        res.json(page.files);
    } catch (error) {
        if (error instanceof Error && /invalid|too long|singular/.test(error.message)) {
            return res.status(400).json({ error: error.message });
        }
        console.error('获取文件列表失败:', error);
        res.status(500).json({ error: '获取文件列表失败' });
    }
});

router.get('/folders/aggregation', async (req: Request, res: Response) => {
    try {
        const options = normalizeFileQuery(req.query as Record<string, unknown>);
        const scope = await getFileQueryScope(res.locals.readStorage);
        const view = req.query.view ?? 'full';
        if (view !== 'full' && view !== 'children' && view !== 'paths') {
            return res.status(400).json({ error: 'invalid folder view' });
        }
        const built = buildFolderAggregationQuery(scope, options, view);
        const result = await query(built.text, built.params);
        if (view === 'paths') return res.json({ folders: result.rows.map(row => ({ name: row.folder })) });
        res.json({
            folders: result.rows.map((row: any) => ({
                name: row.folder,
                fileCount: Number(row.file_count || 0),
                totalSizeBytes: Number(row.total_size_bytes || 0),
                latestDate: row.latest_at,
                isFavorite: !!row.is_favorite,
                coverFile: row.cover_id ? mapFileForList({
                    id: row.cover_id,
                    name: row.cover_name,
                    type: row.cover_type,
                    mime_type: row.cover_mime_type,
                    thumbnail_path: row.cover_thumbnail_path,
                    storage_account_id: scope.kind === 'account' ? scope.accountId : null,
                    preview_path: row.cover_preview_path,
                    created_at: row.cover_created_at,
                    size: 0,
                }, res.locals.readStorage) : null,
            })),
        });
    } catch (error) {
        if (error instanceof Error && /invalid|too long|singular/.test(error.message)) {
            return res.status(400).json({ error: error.message });
        }
        console.error('获取文件夹聚合失败:', error);
        res.status(500).json({ error: '获取文件夹聚合失败' });
    }
});

// 创建空文件夹
router.post('/folders', async (req: Request, res: Response) => {
    try {
        const { folderName } = req.body;
        if (!folderName || typeof folderName !== 'string' || folderName.trim().length === 0) {
            return res.status(400).json({ error: '文件夹名称不能为空' });
        }

        let trimmedName: string;
        try {
            trimmedName = normalizeFolderPath(folderName);
        } catch (error) {
            return res.status(400).json({ error: error instanceof Error ? error.message : '文件夹路径无效' });
        }

        const { storageManager } = await import('../services/storage.js');
        const activeAccountId = storageManager.getActiveAccountId();
        const provider = storageManager.getProvider();

        // 检查文件夹是否已存在 (是否有任何文件在其下面)
        let checkQuery = '';
        let checkParams: any[] = [];

        if (provider.name === 'local') {
            checkQuery = 'SELECT COUNT(*)::int as cnt FROM files WHERE source = \'local\' AND folder = $1';
            checkParams = [trimmedName];
        } else {
            checkQuery = 'SELECT COUNT(*)::int as cnt FROM files WHERE storage_account_id = $1 AND folder = $2';
            checkParams = [activeAccountId, trimmedName];
        }

        const checkResult = await query(checkQuery, checkParams);
        if (checkResult.rows[0].cnt > 0) {
            return res.status(400).json({ error: '该文件夹已存在' });
        }

        // 插入占位文件
        const insertQuery = `
            INSERT INTO files (
                name, stored_name, type, mime_type, size,
                path, source, folder, storage_account_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id
        `;

        const source = provider.name === 'local' ? 'local' : provider.name;
        const accountId = provider.name === 'local' ? null : activeAccountId;

        await query(insertQuery, [
            '.folder',             // name
            '.folder',             // stored_name
            'other',               // type
            'application/x-directory', // mime_type
            0,                     // size
            '.folder',             // path
            source,                // source
            trimmedName,           // folder
            accountId              // storage_account_id
        ]);

        res.json({ success: true, folder: trimmedName });
    } catch (error) {
        console.error('创建空文件夹失败:', error);
        res.status(500).json({ error: '创建空文件夹失败' });
    }
});

router.post('/folders/favorite', async (req: Request, res: Response) => {
    try {
        const { folderName, favorite } = req.body;
        if (typeof folderName !== 'string' || !folderName || (favorite !== undefined && typeof favorite !== 'boolean')) {
            return res.status(400).json({ error: '参数错误' });
        }
        let normalizedFolder: string;
        try {
            normalizedFolder = normalizeFolderPath(folderName);
        } catch (error) {
            return res.status(400).json({ error: error instanceof Error ? error.message : '文件夹路径无效' });
        }

        // 收藏视图可能只包含目录的一部分。按用户选择的目标状态更新，兼容旧客户端的切换请求。
        const scope = await getCurrentStorageScope();
        const folder = nextParam(scope, 1);
        const matches = `${scope.clause} AND (folder = ${folder} OR starts_with(folder, ${folder} || '/'))`;
        const result = await query(
            `WITH desired AS (
                SELECT COALESCE(${nextParam(scope, 2)}::boolean, NOT BOOL_AND(is_favorite), TRUE) AS favorite
                FROM files WHERE ${matches} HAVING COUNT(*) > 0
            ), changed AS (
                UPDATE files SET is_favorite = desired.favorite, updated_at = NOW()
                FROM desired WHERE ${matches} AND is_favorite IS DISTINCT FROM desired.favorite
            )
            SELECT favorite FROM desired`,
            [...scope.params, normalizedFolder, favorite],
        );
        if (!result.rows.length) return res.status(404).json({ error: '文件夹不存在或为空' });
        res.json({ success: true, isFavorite: result.rows[0].favorite });
    } catch (error) {
        console.error('切换文件夹收藏状态失败:', error);
        res.status(500).json({ error: '切换文件夹收藏状态失败' });
    }
});

// 获取单个文件信息
router.get('/:id([0-9a-fA-F-]{36})', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        res.json(mapFileForList(file, res.locals.readStorage));
    } catch (error) {
        console.error('获取文件信息失败:', error);
        res.status(500).json({ error: '获取文件信息失败' });
    }
});

// 查询媒体源状态（媒体标签本身无法读取错误响应正文）
router.get('/:id([0-9a-fA-F-]{36})/media-status', async (req: Request, res: Response) => {
    try {
        const file = await getReadFileById(req.params.id, res.locals.readStorage);
        if (!file) return res.status(404).json({ code: 'FILE_NOT_FOUND', error: '文件记录不存在' });

        if (await getCachedPreviewPath(file)) {
            return res.json({ available: true, source: 'local_preview' });
        }

        if (file.source === 'local' || file.source === 'web') {
            const filePath = await getSafeLocalFilePath(file);
            return filePath
                ? res.json({ available: true, source: 'local' })
                : res.status(410).json({ code: 'MEDIA_SOURCE_MISSING', error: '服务器中的源文件已不存在。', reason: 'not_found' });
        }

        const { storageManager } = await import('../services/storage.js');
        const provider = storageManager.getProvider(`${file.source}:${file.storage_account_id}`);
        await checkCloudMedia(provider, file.path);
        return res.json({ available: true, source: file.source });
    } catch (error) {
        return sendMediaError(res, error);
    }
});

// 预览文件
router.get('/:id([0-9a-fA-F-]{36})/preview', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }

        const cached = await getCachedPreviewPath(file);
        if (cached) {
            await serveLocalMedia(req, res, cached, file.type === 'video' ? 'video/mp4' : 'image/webp', { cacheControl: derivativeCacheControl(res) });
            return;
        }
        if (CLOUD_SOURCES.has(file.source)) {
            await serveCloudMedia(req, res, file, 'preview');
            return;
        }

        const filePath = await getSafeLocalFilePath(file);
        if (!filePath) return res.status(404).json({ error: '文件不存在于服务器' });

        const generate = async () => {
            const generated = await generateMediaPreview(filePath, file.stored_name || file.name, file.mime_type || 'application/octet-stream', file.id);
            if (generated) {
                await query('UPDATE files SET preview_path = $1, updated_at = NOW() WHERE id = $2', [path.basename(generated), file.id]);
            }
            return generated;
        };
        // 首次请求视频时直接返回原始流，避免等待转码。HEAD 不启动媒体任务。
        if (req.method !== 'HEAD' && file.type === 'image') {
            const preview = await generate().catch(error => {
                console.error('懒生成图片预览失败:', error);
                return null;
            });
            if (preview) {
                await serveLocalMedia(req, res, preview, 'image/webp', { cacheControl: derivativeCacheControl(res) });
                return;
            }
        } else if (req.method !== 'HEAD' && file.type === 'video') {
            void generate().catch(error => console.error('懒生成视频预览失败:', error));
        }
        await serveLocalMedia(req, res, filePath, file.mime_type, { name: file.name });
    } catch (error) {
        sendMediaError(res, error);
    }
});

// 原始媒体流（不使用预览缓存，用于“查看原图/原视频”）
router.get('/:id([0-9a-fA-F-]{36})/original', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);
        if (!file) return res.status(404).json({ error: '文件不存在' });

        if (CLOUD_SOURCES.has(file.source)) {
            await serveCloudMedia(req, res, file, 'original');
            return;
        }

        const filePath = await getSafeLocalFilePath(file);
        if (!filePath) return res.status(404).json({ error: '文件不存在于服务器' });
        await serveLocalMedia(req, res, filePath, file.mime_type, { name: file.name });
    } catch (error) {
        sendMediaError(res, error);
    }
});

// 获取云盘直链或后端签名下载链接
router.get('/:id([0-9a-fA-F-]{36})/download-url', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }

        if (CLOUD_SOURCES.has(file.source)) {
            const { storageManager } = await import('../services/storage.js');
            const provider = storageManager.getProvider(`${file.source}:${file.storage_account_id}`);
            const url = await directMediaUrl(req, provider, file);
            if (url) return res.json({ url });
        }

        // 本地文件和需要代理的云盘文件使用一小时有效的签名链接。
        const signedUrl = getSignedUrl(file.id, 'download', undefined, file.storage_account_id ?? 'local');
        return res.json({ url: signedUrl, isRelative: true });

    } catch (error) {
        sendMediaError(res, error);
    }
});

// 下载文件 (支持签名 URL 访问)
router.get('/:id([0-9a-fA-F-]{36})/download', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);
        if (!file) return res.status(404).json({ error: '文件不存在' });
        if (CLOUD_SOURCES.has(file.source)) {
            await serveCloudMedia(req, res, file, 'download');
            return;
        }

        const filePath = await getSafeLocalFilePath(file);
        if (!filePath) return res.status(404).json({ error: '文件不存在于服务器' });
        await serveLocalMedia(req, res, filePath, file.mime_type, { name: file.name, download: true });
    } catch (error) {
        sendMediaError(res, error);
    }
});

// 获取缩略图
router.get('/:id([0-9a-fA-F-]{36})/thumbnail', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const file = await getReadFileById(id, res.locals.readStorage);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }

        if (!file.thumbnail_path) {
            // 如果是 OneDrive 且没有本地缩略图，可以尝试重定向到 OneDrive 的缩略图（如果有 API）
            // 目前暂不支持，返回 404 或默认图
            return res.status(404).json({ error: '无缩略图' });
        }

        const thumbPath = await existingMediaPath(THUMBNAIL_DIR, path.join(THUMBNAIL_DIR, path.basename(file.thumbnail_path)));

        if (!thumbPath) {
            return res.status(404).json({ error: '缩略图文件不存在' });
        }

        await serveLocalMedia(req, res, thumbPath, 'image/webp', { cacheControl: derivativeCacheControl(res) });
    } catch (error) {
        sendMediaError(res, error);
    }
});

// 为单文件物理删除签发一次性确认令牌
router.post('/:id([0-9a-fA-F-]{36})/delete-confirmation', async (req: Request, res: Response) => {
    const file = await getScopedFileById(req.params.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    if (file.source === 'openlist') return res.status(403).json({ error: 'OpenList 存储不提供用户删除功能', code: 'USER_DELETE_UNSUPPORTED' });
    const authToken = getAuthToken(req);
    if (!authToken) return res.status(401).json({ error: '未认证' });
    res.json(webDestructiveConfirmationStore.issue({ authToken, action: 'delete_file', objectId: req.params.id }));
});

// 删除文件
router.delete('/:id([0-9a-fA-F-]{36})', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const authToken = getAuthToken(req);
        const confirmationToken = String(req.header('x-confirmation-token') || '');
        if (!authToken || !confirmationToken || webDestructiveConfirmationStore.consume(confirmationToken, { authToken, action: 'delete_file', objectId: id }).status !== 'ok') {
            return res.status(409).json({ error: '需要一次性删除确认令牌', code: 'CONFIRMATION_REQUIRED' });
        }
        const file = await getScopedFileById(id);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        if (file.source === 'openlist') {
            return res.status(403).json({ error: 'OpenList 存储不提供用户删除功能', code: 'USER_DELETE_UNSUPPORTED' });
        }

        const deletionService = createFileDeletionService({
            removePhysicalFile,
            deleteIndex: async (fileId) => {
                const deleted = await query('DELETE FROM files WHERE id = $1', [fileId]);
                return deleted.rowCount === 1;
            },
        });
        const outcome = await deletionService.deleteIndexedFile(file);
        if (outcome.status === 'failed') {
            console.error(`删除文件失败，保留数据库索引 (ID: ${id}):`, outcome.error);
            return res.status(502).json({
                status: 'failed',
                error: '物理文件或索引删除失败，数据库索引已保留以便重试',
                details: outcome.error,
            });
        }

        res.json({
            status: 'complete',
            deletedIds: [id],
            message: outcome.status === 'not_found' ? '物理文件已不存在，索引已清理' : '文件已删除',
        });
    } catch (error) {
        console.error('删除文件失败:', error);
        res.status(500).json({ error: '删除文件失败' });
    }
});

// 保留旧客户端使用的中文日期。新版界面按用户语言格式化 created_at。
const fileDateFormatter = new Intl.DateTimeFormat('zh-CN');
function formatRelativeTime(date: Date): string {
    const diff = Date.now() - date.getTime();
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    if (hours < 24) return `${hours} 小时前`;
    if (days < 7) return `${days} 天前`;
    return fileDateFormatter.format(date);
}

// 重命名文件
router.patch('/:id([0-9a-fA-F-]{36})/rename', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { name } = req.body;

        if (!name || typeof name !== 'string' || name.trim().length === 0) {
            return res.status(400).json({ error: '文件名不能为空' });
        }

        let trimmedName: string;
        try {
            trimmedName = normalizeFileName(name);
        } catch (error) {
            if (!(error instanceof FileOperationError)) throw error;
            return res.status(400).json({ error: '文件名无效或包含非法字符' });
        }

        const file = await getScopedFileById(id);
        if (!file || file.name === '.folder') {
            return res.status(404).json({ error: '文件不存在' });
        }
        // 检查后缀是否一致
        const getExt = (n: string) => {
            const dotIndex = n.lastIndexOf('.');
            return dotIndex > 0 ? n.slice(dotIndex).toLowerCase() : '';
        };

        const oldExt = getExt(file.name);
        const newExt = getExt(trimmedName);

        if (oldExt !== newExt) {
            return res.status(400).json({ error: '不允许修改文件后缀' });
        }

        await updateScopedFileById(id, 'name = $1', [trimmedName]);

        res.json({ success: true, name: trimmedName });
    } catch (error) {
        console.error('重命名文件失败:', error);
        res.status(500).json({ error: '重命名文件失败' });
    }
});

// 移动文件
router.patch('/:id([0-9a-fA-F-]{36})/move', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { folder } = req.body;

        if (folder !== null && typeof folder !== 'string') {
            return res.status(400).json({ error: '文件夹名称格式错误' });
        }

        let trimmedFolder: string | null = null;
        try {
            trimmedFolder = folder ? normalizeFolderPath(folder) : null;
        } catch (error) {
            return res.status(400).json({ error: error instanceof Error ? error.message : '文件夹路径无效' });
        }

        if (trimmedFolder) {
            const scope = await getCurrentStorageScope();
            const folderParam = nextParam(scope, 1);
            const exists = await query(
                `SELECT 1 FROM files WHERE ${scope.clause}
                 AND (folder = ${folderParam} OR LEFT(folder, LENGTH(${folderParam}) + 1) = ${folderParam} || '/') LIMIT 1`,
                [...scope.params, trimmedFolder],
            );
            if (!exists.rows[0]) return res.status(404).json({ error: '目标文件夹不存在' });
        }

        const file = await getScopedFileById(id);

        if (!file || file.name === '.folder') {
            return res.status(404).json({ error: '文件不存在' });
        }
        await updateScopedFileById(id, 'folder = $1, updated_at = NOW()', [trimmedFolder]);

        res.json({ success: true, folder: trimmedFolder });
    } catch (error) {
        console.error('移动文件失败:', error);
        res.status(500).json({ error: '移动文件失败' });
    }
});

// 创建分享链接
router.post('/:id([0-9a-fA-F-]{36})/share', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { password, expiration } = req.body;

        const file = await getScopedFileById(id);

        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }

        const capabilities = buildStorageCapabilities(String(file.source));
        if (!capabilities.share) {
            return res.status(400).json({ error: '当前存储源暂不支持文件分享', code: 'SHARE_UNSUPPORTED' });
        }
        if (password && !capabilities.sharePassword) {
            return res.status(400).json({ error: '当前存储源不支持分享密码', code: 'SHARE_PASSWORD_UNSUPPORTED' });
        }
        if (expiration && !capabilities.shareExpiration) {
            return res.status(400).json({ error: '当前存储源不支持分享过期时间', code: 'SHARE_EXPIRATION_UNSUPPORTED' });
        }

        const { storageManager } = await import('../services/storage.js');
        const provider = storageManager.getProvider(`${file.source}:${file.storage_account_id}`);

        if (!provider || !provider.createShareLink) {
            return res.status(400).json({ error: '当前存储提供商不支持分享' });
        }

        const resultLink = await provider.createShareLink(file.path, password, expiration);

        if (resultLink.error) {
            return res.status(400).json({ error: resultLink.error });
        }

        res.json({ link: resultLink.link });

    } catch (error) {
        console.error('创建分享链接失败:', error);
        res.status(500).json({ error: '创建分享链接失败' });
    }
});

// 获取收藏的文件
router.get('/favorites', async (req: Request, res: Response) => {
    try {
        const page = await queryFilesPage({ ...req.query, favorite: 'true' }, res.locals.readStorage);
        if (shouldReturnPagedEnvelope(req)) {
            return res.json(page);
        }
        res.json(page.files);
    } catch (error) {
        console.error('获取收藏文件失败:', error);
        res.status(500).json({ error: '获取收藏文件失败' });
    }
});

// 切换文件收藏状态
router.post('/:id([0-9a-fA-F-]{36})/favorite', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;

        const scope = await getCurrentStorageScope();
        const result = await query(
            `UPDATE files SET is_favorite = NOT COALESCE(is_favorite, FALSE), updated_at = NOW()
             WHERE ${scope.clause} AND id = ${nextParam(scope, 1)} AND name <> '.folder'
             RETURNING is_favorite`,
            [...scope.params, id],
        );
        if (!result.rows.length) return res.status(404).json({ error: '文件不存在' });
        res.json({ success: true, isFavorite: result.rows[0].is_favorite });
    } catch (error) {
        console.error('切换收藏状态失败:', error);
        res.status(500).json({ error: '切换收藏状态失败' });
    }
});

export default router;
