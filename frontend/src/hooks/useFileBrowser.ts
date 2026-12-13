import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { fileApi, type FileData, type FileQueryOptions } from '../services/api';
import { createBrowserFileQueryCache, type FileQuerySnapshot } from '../services/fileQueryCache';
import { folderDestinations } from '../services/folderNavigation';
import { LatestRequest } from '../services/latestRequest';
import { errorMessage } from '../services/unknownError';

const emptyPage: FileQuerySnapshot = { files: [], folders: [], nextCursor: null, hasMore: false };

export function useFileBrowser(options: FileQueryOptions | null) {
    const [cache] = useState(createBrowserFileQueryCache);
    const [requests] = useState(() => new LatestRequest());
    const [snapshot, setSnapshot] = useState<FileQuerySnapshot | null>(null);
    const [pending, setPending] = useState<'first' | 'more' | null>(null);
    const [queryError, setQueryError] = useState<string | null>(null);
    const key = JSON.stringify(options);
    const refreshing = useRef(false);

    const refresh = useCallback(async () => {
        if (!options) return;
        const request = requests.begin();
        refreshing.current = true;
        setPending('first');
        setQueryError(null);
        try {
            const query = { ...options, signal: request.signal };
            const [page, folders] = await Promise.all([
                fileApi.getFilesPage(query),
                fileApi.getFolderAggregations(query),
            ]);
            if (!request.isCurrent()) return;
            const result = { ...page, folders };
            setSnapshot(result);
            cache.set(key, result);
        } catch (error) {
            if (request.isCurrent()) setQueryError(errorMessage(error));
        } finally {
            if (request.isCurrent()) {
                refreshing.current = false;
                setPending(null);
            }
        }
    }, [cache, key, options, requests]);

    // 切换目录、筛选或账户时，首帧只允许显示当前查询的缓存。
    // 后台上传结束时也只刷新此刻打开的视图。
    const currentRefresh = useRef<typeof refresh | null>(null);
    useLayoutEffect(() => {
        currentRefresh.current = refresh;
        setSnapshot(options ? cache.get(key) : null);
        setQueryError(null);
        setPending(null);
        void refresh();
        return () => {
            currentRefresh.current = null;
            refreshing.current = false;
            requests.cancel();
        };
    }, [cache, key, options, refresh, requests]);

    const invalidate = useCallback(() => cache.invalidate(), [cache]);
    const refreshAfterMutation = useCallback(async () => {
        invalidate();
        await currentRefresh.current?.();
    }, [invalidate]);

    const updateFiles = useCallback((update: (files: FileData[]) => FileData[]) => {
        invalidate();
        setSnapshot(current => current && { ...current, files: update(current.files) });
        // 缓存命中后用户可立即操作。旧的后台查询不能把刚删除的文件或收藏状态写回来。
        if (refreshing.current) void currentRefresh.current?.();
    }, [invalidate]);

    const loadMore = async () => {
        if (!options || pending || !snapshot?.hasMore || !snapshot.nextCursor) return;
        const request = requests.begin();
        setPending('more');
        try {
            const page = await fileApi.getFilesPage({ ...options, signal: request.signal, cursor: snapshot.nextCursor });
            if (!request.isCurrent()) return;
            setSnapshot(current => {
                if (!current) return current;
                const seen = new Set(current.files.map(file => file.id));
                return { ...current, ...page, files: [...current.files, ...page.files.filter(file => !seen.has(file.id))] };
            });
            setQueryError(null);
            return page.files.length > 0;
        } catch (error) {
            if (request.isCurrent()) setQueryError(errorMessage(error));
        } finally {
            if (request.isCurrent()) setPending(null);
        }
    };

    return {
        ...(snapshot ?? emptyPage), updateFiles, refresh, refreshAfterMutation, invalidate, loadMore,
        loading: pending === 'first', loadingMore: pending === 'more',
        queryError, isStale: !!queryError && snapshot !== null,
    };
}

export function useFolderPaths(enabled: boolean) {
    const [paths, setPaths] = useState<string[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [revision, setRevision] = useState(0);
    const reload = useCallback(() => setRevision(value => value + 1), []);

    useLayoutEffect(() => {
        if (!enabled) {
            setPaths(previous => previous.length ? [] : previous);
            setLoading(false);
            setError(null);
            return;
        }
        const controller = new AbortController();
        setLoading(true);
        setError(null);
        void fileApi.getFolderPaths(controller.signal).then(result => {
            if (!controller.signal.aborted) setPaths(folderDestinations(result));
        }).catch(error => {
            if (!controller.signal.aborted) setError(errorMessage(error));
        }).finally(() => {
            if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [enabled, revision]);

    return { paths, error, loading, reload };
}

export type FolderDestinations = ReturnType<typeof useFolderPaths>;
