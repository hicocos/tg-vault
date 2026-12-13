import { Router, Request, Response, type RequestHandler } from 'express';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { pool } from '../db/index.js';
import { validateApiKey, requireApiKeyPermission } from '../middleware/apiKey.js';

import { uploadIndexedFile } from '../services/indexedUpload.js';
import { isStorageCooldownError, sendStorageCooldownHttpError } from '../services/storageCooldownGuard.js';
import { storageManager } from '../services/storage.js';
import { getSignedUrl } from '../middleware/signedUrl.js';
import { rateLimit } from 'express-rate-limit';
import { lockStorageAccountForUse } from '../services/storageAccountLifecycle.js';
import { normalizeFolderPath } from '../utils/folderPath.js';
import { uploadFilenameError } from '../utils/fileMetadata.js';
import { buildUploadCapabilities, SIMPLE_UPLOAD_MAX_BYTES } from '../utils/uploadCapabilities.js';

const router = Router();
export const apiRouter = Router();

const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    // 在接收文件前拒绝，浏览器可按 Retry-After 安全地重新排队。
    message: { error: '上传请求过于频繁，请稍后再试', code: 'SIMPLE_UPLOAD_RATE_LIMITED' },
});

// 兼容直接调用上传 API 的客户端。Multer 2 会还原表单头中的三个转义字符，
// 旧接口将这些序列视为文件名的一部分，不能再对文件名做通用 URL 解码。
function multipartFilename(filename: string): string {
    return filename.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
}

const TEMP_DIR = path.join(process.cwd(), 'data', 'temp');
fs.mkdirSync(TEMP_DIR, { recursive: true });

// 配置 multer 存储到临时目录
const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        cb(null, TEMP_DIR);
    },
    filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname);
        const storedName = `${uuidv4()}${ext.length <= 15 ? ext : ''}`;
        cb(null, storedName);
    }
});

const upload = multer({
    storage,
    defParamCharset: 'utf8',
    limits: {
        files: 1,
        fields: 8,
        fieldSize: 16 * 1024,
        fileSize: SIMPLE_UPLOAD_MAX_BYTES,
    }
}).single('file');

// Busboy 的表单解析失败没有 MulterError 错误码。磁盘和系统错误继续交给错误中间件。
const invalidMultipart = new Set([
    'Multipart: Boundary not found', 'Malformed content type', 'Malformed part header',
    'Unexpected end of form', 'Unexpected end of file',
]);

const receiveFile: RequestHandler = (req, res, next) => {
    upload(req, res, error => {
        if (error instanceof multer.MulterError) {
            const tooLarge = error.code === 'LIMIT_FILE_SIZE';
            res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? '文件超过单次上传限制' : '上传表单无效', code: error.code });
            return;
        }
        if (error instanceof Error && invalidMultipart.has(error.message)) {
            res.status(400).json({ error: '上传表单无效', code: 'INVALID_MULTIPART' });
            return;
        }
        next(error);
    });
};

// 处理上传请求
const handleUpload = async (req: Request, res: Response, source: string = 'web') => {
    if (!req.file) {
        return res.status(400).json({ error: '没有上传文件' });
    }

    const file = req.file;
    const { folder, targetProvider, targetAccountId } = req.body;
    const originalName = source === 'web' && typeof req.body.originalName === 'string'
        ? req.body.originalName : multipartFilename(file.originalname);
    const mimeType = file.mimetype;
    const size = file.size;
    const tempPath = path.resolve(file.path);

    const discardTemp = () => fs.promises.rm(tempPath, { force: true })
        .catch(error => console.error('清理上传临时文件失败:', error));
    const nameError = uploadFilenameError(originalName);
    if (nameError) {
        await discardTemp();
        return res.status(400).json({ error: nameError });
    }

    let target;
    try {
        if (targetProvider) {
            if (targetAccountId) {
                const client = await pool.connect();
                try {
                    await client.query('BEGIN');
                    const account = await lockStorageAccountForUse(client, String(targetAccountId));
                    if (account.type !== String(targetProvider)) throw new Error('上传目标账户与 provider 不匹配');
                    await client.query('COMMIT');
                } catch (error) {
                    await client.query('ROLLBACK').catch(() => undefined);
                    throw error;
                } finally {
                    client.release();
                }
            } else if (String(targetProvider) !== 'local') {
                throw new Error('云存储上传目标缺少账户');
            }
            target = storageManager.getTarget(String(targetProvider), targetAccountId ? String(targetAccountId) : null);
        } else {
            target = storageManager.getActiveTarget();
        }
    } catch (error) {
        await discardTemp();
        return res.status(409).json({ error: error instanceof Error ? error.message : '上传目标无效' });
    }
    let requestedFolder: string | null;
    try {
        requestedFolder = folder ? normalizeFolderPath(folder) : null;
    } catch (error) {
        await discardTemp();
        return res.status(400).json({ error: error instanceof Error ? error.message : '文件夹路径无效' });
    }
    try {
        const result = await uploadIndexedFile({ target, source: source === 'api' ? 'api' : 'web',
            originalName, mimeType, size, tempPath, folder: requestedFolder });
        // 仅上传凭证不签发可独立读取文件的链接。
        if (source === 'api' || 'skipped' in result) return res.json(result);
        res.json({ ...result, file: { ...result.file,
            previewUrl: getSignedUrl(result.file.id, 'preview', undefined, target.accountId ?? 'local') } });
    } catch (error) {
        console.error('上传处理失败:', error);
        await discardTemp();
        if (isStorageCooldownError(error)) return sendStorageCooldownHttpError(res, error);
        res.status(500).json({ error: '文件上传失败' });
    }

};

// 服务端上传能力契约（前端必须以此决定直传/分片与展示真实限制）
router.get('/capabilities', (_req: Request, res: Response) => {
    res.json(buildUploadCapabilities());
});

// 内部上传接口（前端使用）
router.post('/', uploadLimiter, receiveFile, async (req: Request, res: Response) => {
    await handleUpload(req, res, 'web');
});

// 外部 API 上传接口（仅 API Key + upload 权限）
apiRouter.post('/', uploadLimiter, validateApiKey, requireApiKeyPermission('upload'), receiveFile, async (req: Request, res: Response) => {
    await handleUpload(req, res, 'api');
});

export default router;
