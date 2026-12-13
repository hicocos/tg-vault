import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import type { IStorageProvider } from './storage/contracts.js';
import { classifyMediaProxyError, MediaSourceMissingError } from './mediaProxyError.js';
import { buildCloudMediaResponse, firstHeader, type CloudMediaResponseInput } from './cloudMediaResponse.js';
import { resetMediaHeaders, setLocalMediaHeaders } from './mediaResponseHeaders.js';

/** A failed media response must never become a second JSON response. */
export function sendMediaError(res: Response, error: unknown): void {
    const upstream = error as { code?: unknown; response?: { status?: unknown } } | null;
    const safeToken = (value: unknown) => typeof value === 'number' ? value
        : typeof value === 'string' && /^[A-Za-z0-9_ .-]{1,80}$/.test(value) ? value : undefined;
    console.error('[Media] request failed', {
        route: res.req?.route?.path,
        headersSent: res.headersSent,
        destroyed: res.destroyed,
        code: safeToken(upstream?.code),
        upstreamStatus: safeToken(upstream?.response?.status),
    });
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
        res.destroy();
        return;
    }
    resetMediaHeaders(res);
    if (sendUnsatisfiedRange(res, error)) return;
    const response = classifyMediaProxyError(error);
    if (response.retryAfter) res.set('Retry-After', String(response.retryAfter));
    res.status(response.status).json({
        code: response.code,
        error: response.error,
        ...(response.reason ? { reason: response.reason } : {}),
    });
}

type RangeFailure = {
    cause?: unknown;
    status?: number;
    headers?: CloudMediaResponseInput['upstreamHeaders'];
    response?: { status?: number; headers?: CloudMediaResponseInput['upstreamHeaders'] };
    $response?: { statusCode?: number; headers?: CloudMediaResponseInput['upstreamHeaders'] };
};

export function sendUnsatisfiedRange(res: Response, error: unknown): boolean {
    let unsatisfied = false;
    for (let current = error; current && typeof current === 'object'; current = (current as RangeFailure).cause) {
        const failure = current as RangeFailure;
        if ((failure.response?.status ?? failure.$response?.statusCode ?? failure.status) !== 416) continue;
        unsatisfied = true;
        const range = firstHeader(failure.response?.headers ?? failure.$response?.headers ?? failure.headers, 'content-range');
        if (range && /^bytes \*\/\d+$/.test(range)) {
            res.set('Content-Range', range);
            break;
        }
    }
    if (unsatisfied) res.status(416).set('Accept-Ranges', 'bytes').end();
    return unsatisfied;
}

function parseRangeHeader(range: string | undefined, size: number): { start: number; end: number } | null {
    if (!range) return null;
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!match) return null;
    let start: number;
    let end: number;
    if (match[1] === '' && match[2] === '') return null;
    if (match[1] === '') {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
        start = Math.max(size - suffixLength, 0);
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Number(match[2]);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
        return null;
    }
    return { start, end: Math.min(end, size - 1) };
}

export async function serveLocalMedia(
    req: Request, res: Response, filePath: string, mimeType: string | null,
    { name = path.basename(filePath), cacheControl = 'private, no-cache', download = false }:
        { name?: string; cacheControl?: string; download?: boolean },
): Promise<void> {
    // 范围、缓存校验和响应正文必须来自同一个已打开的普通文件。
    await using handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) {
        res.status(404).json({ error: '文件不存在于服务器' });
        return;
    }
    const { etag, lastModified } = setLocalMediaHeaders(res, stat, mimeType, name, cacheControl, download);
    res.set('Accept-Ranges', 'bytes');
    if (req.fresh) {
        res.status(304).end();
        return;
    }

    const ifRange = req.headers['if-range'];
    const range = !ifRange || ifRange === etag || ifRange === lastModified ? req.headers.range : undefined;
    const bounds = range ? parseRangeHeader(range, stat.size) : null;
    if (range && !bounds) {
        resetMediaHeaders(res);
        res.status(416).set({ 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${stat.size}` }).end();
        return;
    }
    if (bounds) {
        const { start, end } = bounds;
        res.status(206).set({
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': String(end - start + 1),
        });
    } else {
        res.set('Content-Length', String(stat.size));
    }
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    await streamMediaResponse(req, res, handle.createReadStream(bounds ?? undefined));
}

export async function checkCloudMedia(provider: IStorageProvider, storedPath: string) {
    if (provider.probeFileReadable) await provider.probeFileReadable(storedPath);
    else if (provider.getFileAvailability) await provider.getFileAvailability(storedPath);
    // 按对象路径读取的存储可直接检查对象。使用不透明文件 ID 的存储自行实现上面的元数据接口。
    else if (!await provider.fileExists(storedPath)) throw new MediaSourceMissingError('not_found');
}

export async function streamCloudMedia(
    req: Request, res: Response, provider: IStorageProvider, storedPath: string,
): Promise<void> {
    if (req.method === 'HEAD') {
        await checkCloudMedia(provider, storedPath);
        res.end();
        return;
    }

    // 代理没有可比较的上游版本时，If-Range 必须退回完整响应。
    const range = req.headers['if-range'] ? undefined : req.headers.range;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (res.destroyed) return;
    res.once('close', abort);
    try {
        const stream = await provider.getFileStream(storedPath, { range, signal: controller.signal }) as Readable & CloudMediaResponseInput;
        const upstream = buildCloudMediaResponse({
            upstreamStatus: stream.upstreamStatus, upstreamHeaders: stream.upstreamHeaders, requestedRange: range,
        });
        res.status(upstream.status).set(upstream.headers);
        await streamMediaResponse(req, res, stream);
    } finally {
        res.off('close', abort);
    }
}

/** Unlike pipeline(source, res), preserve an uncommitted HTTP response on source failure. */
export async function streamMediaResponse(req: Request, res: Response, source: Readable): Promise<void> {
    if (req.aborted || res.destroyed || res.writableEnded) {
        source.destroy();
        return;
    }
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (error?: Error) => {
            if (settled) return;
            settled = true;
            source.unpipe(res);
            req.off('aborted', onAbort);
            res.off('close', onAbort);
            res.off('finish', onFinish);
            res.off('error', onError);
            source.off('close', onSourceClose);
            // Keep the error listener through destroy/late provider errors.
            source.destroy();
            if (error) reject(error);
            else resolve();
        };
        const onError = (error: Error) => settle(error);
        const onAbort = () => { settle(); if (!res.destroyed) res.destroy(); };
        const onFinish = () => settle();
        const onSourceClose = () => {
            if (!source.readableEnded) settle(new Error('Media source closed before completion'));
        };
        source.on('error', onError);
        source.once('close', onSourceClose);
        req.once('aborted', onAbort);
        res.once('close', onAbort);
        res.once('finish', onFinish);
        res.once('error', onError);
        source.pipe(res);
    });
}
