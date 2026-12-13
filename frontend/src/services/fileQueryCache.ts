import type { FileData, FolderAggregation } from './api.js';

export interface FileQuerySnapshot {
    files: FileData[];
    folders: FolderAggregation[];
    nextCursor: string | null;
    hasMore: boolean;
}

export interface KeyValueStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

interface CacheEntry {
    savedAt: number;
    snapshot?: FileQuerySnapshot;
}

interface FileQueryCacheOptions {
    storage?: KeyValueStorage | null;
    now?: () => number;
    ttlMs?: number;
    maxEntries?: number;
    storageKey?: string;
}

const DEFAULT_STORAGE_KEY = 'tg-vault:file-query-cache:v1';

export class FileQueryCache {
    private readonly storage: KeyValueStorage | null;
    private readonly now: () => number;
    private readonly ttlMs: number;
    private readonly maxEntries: number;
    private readonly storageKey: string;
    private readonly entries = new Map<string, CacheEntry>();

    constructor(options: FileQueryCacheOptions = {}) {
        this.storage = options.storage ?? null;
        this.now = options.now ?? Date.now;
        this.ttlMs = options.ttlMs ?? 30_000;
        this.maxEntries = options.maxEntries ?? 12;
        this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
        this.restore();
    }

    get(key: string): FileQuerySnapshot | null {
        const entry = this.entries.get(key);
        if (!entry) return null;
        if (this.now() - entry.savedAt > this.ttlMs) {
            this.remove(key);
            return null;
        }
        // 刷新页面只恢复索引，访问某个目录时再解析它的文件列表。
        if (!entry.snapshot) {
            try {
                const raw = this.storage?.getItem(this.pageKey(key));
                const snapshot = raw && JSON.parse(raw);
                if (Array.isArray(snapshot?.files) && Array.isArray(snapshot?.folders)) entry.snapshot = snapshot;
            } catch { /* 当前页缓存损坏或浏览器禁用了存储。 */ }
            if (!entry.snapshot) {
                this.remove(key);
                return null;
            }
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.snapshot;
    }

    set(key: string, snapshot: FileQuerySnapshot): void {
        const savedAt = this.now();
        this.entries.delete(key);
        this.entries.set(key, { savedAt, snapshot });
        for (const [name, entry] of this.entries) {
            if (savedAt - entry.savedAt > this.ttlMs || this.entries.size > this.maxEntries) this.remove(name);
        }
        if (!this.storage || !this.entries.has(key)) return;
        // 先记索引再写单页。即使配额不足，退出登录时也能按索引清理缓存。
        try {
            const index = Array.from(this.entries, ([name, entry]) => [name, entry.savedAt]);
            this.storage.setItem(this.storageKey, JSON.stringify(index));
            this.storage.setItem(this.pageKey(key), JSON.stringify(snapshot));
        } catch {
            // 避免下次刷新误用同名旧页；保留内存里的最新结果。
            this.removeStoredPage(key);
        }
    }

    invalidate(): void {
        for (const key of this.entries.keys()) this.removeStoredPage(key);
        this.entries.clear();
        try { this.storage?.removeItem(this.storageKey); } catch { /* Storage access can be disabled. */ }
    }

    private pageKey(key: string) {
        return `${this.storageKey}:${key}`;
    }

    private removeStoredPage(key: string) {
        try { this.storage?.removeItem(this.pageKey(key)); } catch { /* Storage access can be disabled. */ }
    }

    private remove(key: string) {
        this.entries.delete(key);
        this.removeStoredPage(key);
    }

    private restore(): void {
        if (!this.storage) return;
        try {
            const raw = this.storage.getItem(this.storageKey);
            if (!raw) return;
            const index = JSON.parse(raw);
            if (!Array.isArray(index)) return this.invalidate();
            const now = this.now();
            for (const [key, savedAt] of index) {
                if (typeof key !== 'string') continue;
                if (Number.isFinite(savedAt) && now - savedAt <= this.ttlMs && this.entries.size < this.maxEntries) {
                    this.entries.set(key, { savedAt });
                } else {
                    this.removeStoredPage(key);
                }
            }
        } catch {
            this.invalidate();
        }
    }
}

// 退出登录时也清理索引丢失或损坏后遗留的页面，保留其他功能的会话数据。
export function clearBrowserFileQueryCache(): void {
    try {
        const storage = window.sessionStorage;
        for (let i = storage.length - 1; i >= 0; i--) {
            const key = storage.key(i);
            if (key === DEFAULT_STORAGE_KEY || key?.startsWith(`${DEFAULT_STORAGE_KEY}:`)) {
                storage.removeItem(key);
            }
        }
    } catch { /* 浏览器可能禁止访问会话存储。 */ }
}

export function createBrowserFileQueryCache(): FileQueryCache {
    let storage: KeyValueStorage | null = null;
    try {
        storage = window.sessionStorage;
    } catch {
        storage = null;
    }
    return new FileQueryCache({ storage });
}
