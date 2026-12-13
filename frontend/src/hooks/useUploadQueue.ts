import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { tr } from '../i18n/runtime';
import { fileApi, type ChunkUploadSession, type UploadCapabilities, type UploadProgress } from '../services/api';
import { ApiActionError } from '../services/apiActionError';
import { BoundedUploadQueue, summarizeUploads, type UploadStatus } from '../services/boundedUploadQueue';
import { LatestRequest } from '../services/latestRequest';
import { errorMessage, isErrorNamed } from '../services/unknownError';
import { attachUploadSession, createUploadQueueInput, type UploadQueueInput } from '../services/uploadQueueInput';
import { createUploadTelemetry, updateUploadTelemetry, type UploadTelemetry } from '../services/uploadTelemetry';
import { uploadAccountName, type UploadTargetDisplaySnapshot } from '../services/uploadTargetSnapshot';

export interface QueueItem {
    id: string;
    name: string;
    status: UploadStatus;
    progress: number;
    telemetry: UploadTelemetry;
    targetLabel: string;
    error?: string;
    sessionId?: string;
    recovered: boolean;
    archive?: { storage: string; folder: string | null };
}

type Input = UploadQueueInput<{ id: string; file: File; recovered: boolean }, ChunkUploadSession>;

export function useUploadQueue(onUploaded: () => Promise<unknown>) {
    const [items, setItems] = useState<QueueItem[]>([]);
    const [sessions, setSessions] = useState<ChunkUploadSession[]>([]);
    const [requests] = useState(() => new LatestRequest());
    const active = useRef(false);
    const [open, setOpen] = useState(false);
    const [paused, setPaused] = useState(false);
    const [retryAt, setRetryAt] = useState(0);
    const [capabilities, setCapabilities] = useState<UploadCapabilities | null>(null);

    // React 的状态更新只捕获 ID 和显示数据，不保留任务输入或 File。
    const updateItem = useCallback((id: string, patch: Partial<QueueItem>) => {
        setItems(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row));
    }, []);

    const [manager] = useState(() => new BoundedUploadQueue<Input, void>(3, async (input, signal) => {
        const { item, folder, target, resumeSession } = input;
        let telemetry = createUploadTelemetry(item.file.size);
        let resuming = !!resumeSession;
        const onSession = (session: ChunkUploadSession) => {
            attachUploadSession(input, session);
            resuming = false;
            updateItem(item.id, { sessionId: session.uploadId });
        };
        const onProgress = (progress: UploadProgress) => {
            // 续传时已存在的分片不计入本次传输速率。
            telemetry = resuming
                ? { ...createUploadTelemetry(progress.total), loadedBytes: progress.loaded }
                : updateUploadTelemetry(telemetry, progress.loaded);
            resuming = false;
            updateItem(item.id, { status: progress.percent === 100 ? 'processing' : 'uploading', progress: progress.percent, telemetry });
        };

        updateItem(item.id, { status: 'uploading' });
        const { file } = resumeSession
            ? await fileApi.resumeChunkedUpload(item.file, resumeSession, onProgress, signal, item.recovered ? undefined : onSession)
            : await fileApi.uploadFile(item.file, folder, onProgress, signal, target, onSession);
        const archive = { storage: target.accountId || 'local', folder: file.folder ?? null };
        updateItem(item.id, {
            status: 'completed', progress: 100, archive,
            telemetry: { ...telemetry, loadedBytes: item.file.size, etaSeconds: 0 },
            targetLabel: `${uploadAccountName(target.provider, target.accountName)} / ${archive.folder || tr('files.root')}`,
        });
    }, {
        onChange: setRetryAt,
        retryAt: ({ item }, error) => {
            // 仅直传入口明确拒收且给出等待时间时自动继续。上游限流或结果不明仍需人工重试。
            if (!(error instanceof ApiActionError) || error.kind !== 'rate_limited' || error.code !== 'SIMPLE_UPLOAD_RATE_LIMITED') return;
            const seconds = error.retryAfterSeconds;
            if (!seconds || seconds > 15 * 60) return;
            updateItem(item.id, { status: 'pending', progress: 0, telemetry: createUploadTelemetry(item.file.size) });
            return Date.now() + seconds * 1000;
        },
    }));

    const loadSessions = useCallback(async (openWhenFound = false) => {
        const request = requests.begin();
        try {
            const result = await fileApi.getIncompleteChunkUploads(request.signal);
            if (!request.isCurrent()) return;
            setSessions(result);
            if (openWhenFound && result.length > 0) setOpen(true);
        } catch (error) {
            if (request.isCurrent()) console.error('加载未完成上传失败:', error);
        }
    }, [requests]);

    const reset = useCallback(() => {
        active.current = false;
        requests.cancel();
        manager.reset();
    }, [manager, requests]);

    useEffect(() => {
        active.current = true;
        void loadSessions(true);
        void fileApi.getUploadCapabilities().then(setCapabilities).catch(error => console.error('加载上传能力失败:', error));
        return reset;
    }, [loadSessions, reset]);

    const summary = useMemo(() => {
        const result = summarizeUploads(items);
        if (result.active && retryAt) result.retryAt = retryAt;
        return result;
    }, [items, retryAt]);
    useEffect(() => {
        if (paused && !summary.active) {
            manager.resume();
            setPaused(false);
        }
    }, [manager, paused, summary.active]);

    const recoveredSessions = useMemo(() => {
        // 本机上传的会话只显示一次。恢复失败时允许重新选择原文件。
        const claimed = new Set(items.filter(row => !row.recovered || (row.status !== 'error' && row.status !== 'cancelled'))
            .map(row => row.sessionId));
        return sessions.filter(session => !claimed.has(session.uploadId));
    }, [items, sessions]);

    const settle = useCallback(async (id: string, operation: Promise<void>) => {
        try {
            await operation;
            return true;
        } catch (error) {
            const cancelled = isErrorNamed(error, 'AbortError');
            const message = cancelled ? tr('files.uploadCancelled') : errorMessage(error, tr('files.uploadFailed'));
            updateItem(id, { status: cancelled ? 'cancelled' : 'error', error: message });
            return false;
        }
    }, [updateItem]);

    const upload = (files: File[], target: UploadTargetDisplaySnapshot, session?: ChunkUploadSession) => {
        const inputs = files.map(file => {
            const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            const input = createUploadQueueInput<Input['item'], ChunkUploadSession>({ id, file, recovered: !!session }, target.folder, target);
            if (session) attachUploadSession(input, session);
            return input;
        });
        const rows: QueueItem[] = inputs.map(({ item }) => ({
            id: item.id, name: item.file.name, status: 'pending', progress: session?.progress ?? 0,
            telemetry: { ...createUploadTelemetry(item.file.size), loadedBytes: session?.receivedBytes ?? 0 },
            sessionId: session?.uploadId, recovered: item.recovered, targetLabel: target.label,
        }));
        setItems(previous => {
            const remaining = session ? previous.filter(row => row.sessionId !== session.uploadId) : previous;
            return [...remaining, ...rows];
        });
        setOpen(true);
        // 每个任务只交回结果，等待慢任务时不再持有整批 File。
        const pending = inputs.map(async input => {
            const { id, recovered } = input.item;
            const uploaded = await settle(id, manager.enqueue(id, input));
            if (recovered) manager.forget(id);
            return { uploaded, chunked: !!input.resumeSession };
        });
        return Promise.all(pending).then(async results => {
            if (!active.current) return;
            await Promise.all([
                results.some(result => result.uploaded) && onUploaded(),
                results.some(result => result.chunked) && loadSessions(),
            ]);
        });
    };

    const retry = useCallback(async (id: string) => {
        setItems(rows => rows.map(row => row.id === id
            ? { ...row, status: 'pending', progress: 0, error: undefined, telemetry: createUploadTelemetry(row.telemetry.totalBytes) }
            : row));
        const uploaded = await settle(id, manager.retry(id));
        if (!active.current) return;
        await Promise.all([uploaded && onUploaded(), loadSessions()]);
    }, [loadSessions, manager, onUploaded, settle]);

    const cancel = useCallback((id: string) => manager.cancel(id), [manager]);
    const close = useCallback(() => {
        setOpen(false);
        manager.forgetSettled();
        setItems(rows => rows.filter(row => !['completed', 'error', 'cancelled'].includes(row.status)));
    }, [manager]);

    const togglePause = () => {
        if (paused) manager.resume();
        else manager.pause();
        setPaused(!paused);
    };

    return {
        items, summary, capabilities, recoveredSessions, loadSessions, open, setOpen, paused, togglePause,
        upload, retry, close, cancel,
    };
}
