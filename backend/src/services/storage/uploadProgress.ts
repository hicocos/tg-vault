import type { Readable } from 'node:stream';
import type { StorageUploadProgress } from './contracts.js';

// 直接监听 data 会让流在调用方接入前开始传输，丢失已读字节。
export function observeStreamData<T extends NodeJS.ReadableStream>(source: T, onData: (chunk: Buffer | string) => void): T {
    const emit = source.emit;
    source.emit = function (event: string | symbol, ...args: unknown[]): boolean {
        if (event === 'data') onData(args[0] as Buffer | string);
        return emit.call(this, event, ...args);
    };
    return source;
}

export function trackUploadProgress<T extends Readable>(source: T, totalBytes: number, onProgress?: StorageUploadProgress): T {
    if (!onProgress) return source;
    let transferredBytes = 0;
    onProgress(0, totalBytes);
    return observeStreamData(source, chunk => {
        transferredBytes = Math.min(totalBytes, transferredBytes + Buffer.byteLength(chunk));
        onProgress(transferredBytes, totalBytes);
    });
}
