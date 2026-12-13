import fs from 'fs';
import path from 'path';

export function isPathInside(baseDir: string, targetPath: string): boolean {
    const relative = path.relative(baseDir, targetPath);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export class UnsafeLocalPathError extends Error {
    constructor() { super('Unsafe local storage path'); }
}

// 允许管理员用符号链接配置存储根目录，目录内的链接不能指向根目录之外。
export async function resolveStoragePath(baseDir: string, candidate: string): Promise<string> {
    if (!isPathInside(baseDir, candidate)) throw new UnsafeLocalPathError();
    const [root, real] = await Promise.all([fs.promises.realpath(baseDir), fs.promises.realpath(candidate)]);
    if (!isPathInside(root, real)) throw new UnsafeLocalPathError();
    return real;
}

// 媒体探测和图片解码会按路径打开文件，不能把目录、管道或设备交给解码器。
export async function resolveStorageFile(baseDir: string, candidate: string): Promise<string> {
    const real = await resolveStoragePath(baseDir, candidate);
    if (!(await fs.promises.stat(real)).isFile()) throw new UnsafeLocalPathError();
    return real;
}

export function safeJoin(baseDir: string, ...segments: string[]): string {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...segments);
    if (!isPathInside(resolvedBase, resolvedTarget)) {
        throw new UnsafeLocalPathError();
    }
    return resolvedTarget;
}

export function getRelativeStoragePath(baseDir: string, targetPath: string): string | null {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    if (!isPathInside(resolvedBase, resolvedTarget)) return null;
    return path.relative(resolvedBase, resolvedTarget).split(path.sep).join('/');
}

export async function safeUnlink(filePath: string | null | undefined, baseDir: string): Promise<boolean> {
    if (!filePath) return false;
    if (!isPathInside(baseDir, filePath)) {
        console.warn(`Refusing to delete path outside storage directory: ${filePath}`);
        return false;
    }
    try {
        // 仅解析父目录，删除链接本身时不能跟随链接删除目标文件。
        const parent = await resolveStoragePath(baseDir, path.dirname(filePath));
        await fs.promises.unlink(path.join(parent, path.basename(filePath)));
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}
