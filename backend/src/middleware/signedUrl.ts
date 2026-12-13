import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { SESSION_SECRET } from '../utils/config.js';
import { isUuid } from '../utils/typeGuards.js';
import { requireAuth } from '../routes/auth.js';

export const MAX_SIGNED_URL_EXPIRES_IN_SECONDS = {
    thumbnail: 24 * 60 * 60,
    preview: 60 * 60,
    download: 60 * 60,
};
export type SignedUrlType = keyof typeof MAX_SIGNED_URL_EXPIRES_IN_SECONDS;

export function normalizeSignedUrlType(value: unknown): SignedUrlType | null {
    return typeof value === 'string' && Object.hasOwn(MAX_SIGNED_URL_EXPIRES_IN_SECONDS, value)
        ? value as SignedUrlType : null;
}

// 生成签名
export function generateSignature(fileId: string, type: SignedUrlType, expires: number, storage?: string): string;
export function generateSignature(fileId: string, expires: number): string;
export function generateSignature(fileId: string, typeOrExpires: SignedUrlType | number, expires?: number, storage?: string): string {
    const type = typeof typeOrExpires === 'number' ? 'preview' : typeOrExpires;
    const expiresTimestamp = typeof typeOrExpires === 'number' ? typeOrExpires : expires;
    if (typeof expiresTimestamp !== 'number') {
        throw new Error('Missing signed URL expiration timestamp');
    }
    const data = `${fileId}:${type}:${expiresTimestamp}${storage ? `:${storage}` : ''}`;
    return crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('hex');
}

const MEDIA_URL_WINDOW_MS = 5 * 60 * 1000;

export function getSignedUrl(fileId: string, type: SignedUrlType, expiresIn?: number, storage?: string) {
    // 默认预览和缩略图在五分钟内共用缓存键，向下取整不延长有效期。
    const now = Date.now();
    const issued = expiresIn === undefined && type !== 'download' ? now - now % MEDIA_URL_WINDOW_MS : now;
    const maxAge = MAX_SIGNED_URL_EXPIRES_IN_SECONDS[type];
    const expires = issued + Math.min(expiresIn ?? maxAge, maxAge) * 1000;
    const sign = generateSignature(fileId, type, expires, storage);
    return `/api/files/${fileId}/${type}?sign=${sign}&expires=${expires}${storage ? `&storage=${encodeURIComponent(storage)}` : ''}`;
}

// 验证签名中间件
export function verifySignedUrl(req: Request): boolean {
    const sign = req.query.sign;
    const expires = req.query.expires;
    // 中间件挂载在 /api/files，只接受完整的单文件读取路径。
    const match = /^\/([^/]+)\/([^/]+)\/?$/.exec(req.path);
    if (!match) return false;
    const id = match[1];
    const type = normalizeSignedUrlType(match[2]);

    if (typeof sign !== 'string' || !/^[a-f0-9]{64}$/i.test(sign) ||
        typeof expires !== 'string' || !/^\d+$/.test(expires) || !isUuid(id) || !type) {
        return false;
    }

    const expiresTimestamp = Number(expires);
    if (!Number.isSafeInteger(expiresTimestamp) || Date.now() >= expiresTimestamp) return false;

    // 验证签名
    const storage = req.query.storage;
    if (storage !== undefined && storage !== 'local' && !isUuid(storage)) return false;
    const expectedSign = generateSignature(id, type, expiresTimestamp, storage);
    return crypto.timingSafeEqual(Buffer.from(sign, 'hex'), Buffer.from(expectedSign, 'hex'));
}

// 媒体读取可以使用限定用途的签名，其他请求仍验证登录会话。
export function requireAuthOrSignedUrl(req: Request, res: Response, next: NextFunction) {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.query.sign && verifySignedUrl(req)) {
        res.locals.signedUrlExpiresAt = Number(req.query.expires);
        return next();
    }
    return requireAuth(req, res, next);
}
