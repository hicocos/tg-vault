import fs from 'node:fs';
import path from 'node:path';
import { resolveStoragePath, safeJoin, safeUnlink } from '../../utils/localPath.js';
import { type IStorageProvider, type StorageReadOptions, type StorageUploadProgress, type StorageWriteOptions, StorageProbeError } from './contracts.js';

export class LocalStorageProvider implements IStorageProvider {
    name = 'local';
    private uploadDir: string;

    constructor(uploadDir: string = process.env.UPLOAD_DIR || './data/uploads') {
        this.uploadDir = path.resolve(uploadDir);
        if (!fs.existsSync(this.uploadDir)) {
            fs.mkdirSync(this.uploadDir, { recursive: true });
        }
    }

    async probe(): Promise<void> {
        const stats = await fs.promises.stat(this.uploadDir);
        if (!stats.isDirectory()) throw new StorageProbeError(this.name, '本地存储路径不是目录');
        await fs.promises.access(this.uploadDir, fs.constants.R_OK | fs.constants.W_OK);
    }

    async fileExists(fileName: string, folder?: string | null): Promise<boolean> {
        const destDir = folder ? safeJoin(this.uploadDir, folder) : this.uploadDir;
        const candidate = safeJoin(destDir, fileName);
        try {
            // lstat also reserves dangling symlinks, which exclusive creation cannot replace.
            const parent = await resolveStoragePath(this.uploadDir, path.dirname(candidate));
            await fs.promises.lstat(path.join(parent, path.basename(candidate)));
            return true;
        } catch (error: unknown) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
            throw error;
        }
    }

    // 创建每一级前先验证父目录，避免递归创建时沿已有的链接写到存储区外。
    private async ensureDirectory(directory: string): Promise<string> {
        try {
            return await resolveStoragePath(this.uploadDir, directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || directory === this.uploadDir) throw error;
        }
        const parent = await this.ensureDirectory(path.dirname(directory));
        try {
            await fs.promises.mkdir(path.join(parent, path.basename(directory)));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        return resolveStoragePath(this.uploadDir, directory);
    }

    async prepareSaveFile(tempPath: string, fileName: string, mimeType: string, folder?: string | null) {
        const destDir = folder ? safeJoin(this.uploadDir, folder) : this.uploadDir;
        return { storedPath: safeJoin(destDir, fileName), save: async (signal?: AbortSignal, onProgress?: StorageUploadProgress) => {
            signal?.throwIfAborted();
            return this.saveFile(tempPath, fileName, mimeType, folder, { signal, onProgress });
        } };
    }

    async saveFile(tempPath: string, fileName: string, _mimeType?: string, folder?: string | null, options?: StorageWriteOptions): Promise<string> {
        options?.signal?.throwIfAborted();
        const destDir = folder ? safeJoin(this.uploadDir, folder) : this.uploadDir;
        const storedPath = safeJoin(destDir, fileName);
        const parent = await this.ensureDirectory(path.dirname(storedPath));
        const destPath = path.join(parent, path.basename(storedPath));
        options?.signal?.throwIfAborted();
        try {
            await fs.promises.link(tempPath, destPath);
        } catch (error: unknown) {
            // Cross-device copies must also create exclusively; a conflict leaves the source intact.
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EXDEV') throw error;
            await fs.promises.copyFile(tempPath, destPath, fs.constants.COPYFILE_EXCL);
        }
        await fs.promises.unlink(tempPath);
        if (options?.onProgress) {
            const { size } = await fs.promises.stat(destPath);
            options.onProgress(size, size);
        }
        return storedPath; // 索引沿用管理员配置的存储根路径
    }

    async getFileStream(storedPath: string, options?: StorageReadOptions): Promise<NodeJS.ReadableStream> {
        const safePath = await resolveStoragePath(this.uploadDir, storedPath);
        const handle = await fs.promises.open(safePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            if (!(await handle.stat()).isFile()) throw new Error('Not a regular storage file');
            return handle.createReadStream({ signal: options?.signal });
        } catch (error) {
            await handle.close();
            throw error;
        }
    }

    async getPreviewUrl(): Promise<string> {
        // 本地文件由受保护的媒体路由读取。
        return '';
    }

    async deleteFile(storedPath: string): Promise<void> {
        await safeUnlink(safeJoin(this.uploadDir, path.resolve(storedPath)), this.uploadDir);
    }

    async createShareLink(storedPath: string, password?: string, expiration?: string): Promise<{ link: string; error?: string }> {
        // 本地存储暂不支持生成外部访问链接，除非我们自己实现一个分享页面
        // 这里返回错误提示
        return { link: '', error: '本地存储暂不支持生成分享链接，请使用 OneDrive 存储。' };
    }
}
