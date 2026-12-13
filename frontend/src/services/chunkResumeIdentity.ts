import { sha256Hex } from './chunkHash.js';
import { tr } from '../i18n/runtime';

export { sha256Hex } from './chunkHash.js';

export interface ResumeIdentity {
    totalSize: number;
    maxChunkBytes: number;
    uploadedChunks: number[];
    uploadedChunkHashes: Record<number, string>;
}

export async function verifyResumeFileIdentity(file: Blob, session: ResumeIdentity, signal?: AbortSignal): Promise<void> {
    if (file.size !== session.totalSize) throw new Error(tr('errors.services.upload.resumeSizeMismatch'));
    for (const index of session.uploadedChunks) {
        signal?.throwIfAborted();
        const expected = session.uploadedChunkHashes[index];
        if (!expected) throw new Error(tr('errors.services.upload.resumeIdentityMissing'));
        const start = index * session.maxChunkBytes;
        const actual = await sha256Hex(file.slice(start, Math.min(file.size, start + session.maxChunkBytes)));
        signal?.throwIfAborted();
        if (actual !== expected) throw new Error(tr('errors.services.upload.resumeContentMismatch'));
    }
}
