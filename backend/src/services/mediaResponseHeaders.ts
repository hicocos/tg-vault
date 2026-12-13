import type { Response } from 'express';
import type { Stats } from 'node:fs';

// 只返回明确允许的类型，不把上传方提供的 MIME 参数拼进响应头。
const inlineTypes = new Set([
    'image/jpeg', 'image/png', 'image/apng', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
    'image/tiff', 'image/heic', 'image/heif', 'image/x-icon', 'image/vnd.microsoft.icon',
    'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/mpeg', 'video/mp2t', 'video/3gpp',
    'video/x-m4v', 'video/x-matroska', 'video/x-msvideo', 'video/x-ms-wmv', 'video/x-flv',
    'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/opus',
    'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/wav', 'audio/x-wav', 'audio/aiff', 'audio/x-aiff',
    'text/plain',
]);

export function inlineMediaType(mimeType: string | null, name: string): string | undefined {
    // 云盘可能按扩展名推断类型，即使上传时声明了另一种 MIME。
    if (/\.(?:svgz?|s?html?|xhtml?|xml|xslt?|[cm]?js|css)$/i.test(name.trimEnd())) return;
    const type = mimeType?.split(';', 1)[0].trim().toLowerCase();
    return type && inlineTypes.has(type) ? type : undefined;
}

function mediaSandbox(type: string | undefined): string {
    // 浏览器的独立播放器会重新请求媒体分段，需要原站身份。所有分支都禁止脚本。
    if (type?.startsWith('video/') || type?.startsWith('audio/')) {
        return "sandbox allow-same-origin; default-src 'none'; media-src 'self'";
    }
    // 浏览器内置的图片查看器使用 style 属性缩放原图。
    if (type?.startsWith('image/')) {
        return "sandbox; default-src 'none'; img-src 'self'; style-src-attr 'unsafe-inline'";
    }
    return "sandbox; default-src 'none'";
}

export function setMediaResponseHeaders(res: Response, mimeType: string | null, name: string, download = false) {
    const type = inlineMediaType(mimeType, name);
    const inline = download ? undefined : type;
    if (!inline) {
        res.attachment(name);
        res.set('Cache-Control', 'private, no-store');
    } else {
        const encodedName = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
        res.set('Content-Disposition', `inline; filename*=UTF-8''${encodedName}`);
    }
    // attachment() 会按文件名设置 MIME，最后覆盖它，避免上传的脚本被当作站内资源加载。
    res.set({
        'Content-Type': type || 'application/octet-stream',
        'Content-Security-Policy': mediaSandbox(inline),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
    });
    return inline;
}

export function setLocalMediaHeaders(res: Response, stat: Stats, mimeType: string | null, name: string, cacheControl: string, download: boolean) {
    res.set('Cache-Control', cacheControl);
    const inline = setMediaResponseHeaders(res, mimeType, name, download);
    // 旧版缓存可能仍标记为 HTML 或脚本。类型变化时必须重新发送内容，不能仅按修改时间返回 304。
    const etag = `"${inline || 'attachment'}-${stat.ino.toString(16)}-${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
    const lastModified = inline ? stat.mtime.toUTCString() : undefined;
    res.set('ETag', etag);
    if (lastModified) res.set('Last-Modified', lastModified);
    return { etag, lastModified };
}

// 发送错误前清除已暂存的文件类型、下载文件名和缓存校验信息，保留沙箱。
export function resetMediaHeaders(res: Response): void {
    for (const header of ['Content-Type', 'Content-Disposition', 'Content-Length', 'Content-Range', 'Content-Encoding', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
        res.removeHeader(header);
    }
    res.set('Cache-Control', 'no-store');
}
