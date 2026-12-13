export type UploadStatus = 'pending' | 'uploading' | 'processing' | 'completed' | 'error' | 'cancelled';

interface PendingTask<TInput, TResult> {
    id: string;
    input: TInput;
    resolve: (value: TResult) => void;
    reject: (reason: unknown) => void;
}

interface StoredTask<TInput, TResult> extends PendingTask<TInput, TResult> {
    state: 'pending' | 'active' | 'settled';
    controller?: AbortController;
}

interface UploadBackoff<TInput> {
    retryAt: (input: TInput, error: unknown) => number | undefined;
    onChange: (retryAt: number) => void;
}

export class BoundedUploadQueue<TInput, TResult> {
    private readonly tasks = new Map<string, StoredTask<TInput, TResult>>();
    private readonly pending: StoredTask<TInput, TResult>[] = [];
    private active = 0;
    private paused = false;
    private retryAt = 0;
    private retryTimer?: ReturnType<typeof setTimeout>;

    private readonly concurrency: number;
    private readonly worker: (input: TInput, signal: AbortSignal) => Promise<TResult>;
    private readonly backoff?: UploadBackoff<TInput>;

    constructor(
        concurrency: number,
        worker: (input: TInput, signal: AbortSignal) => Promise<TResult>,
        backoff?: UploadBackoff<TInput>,
    ) {
        this.concurrency = concurrency;
        this.worker = worker;
        this.backoff = backoff;
        if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('concurrency must be positive');
    }

    enqueue(id: string, input: TInput): Promise<TResult> {
        if (this.tasks.has(id)) throw new Error(`duplicate upload id: ${id}`);
        return this.add(id, input);
    }

    retry(id: string): Promise<TResult> {
        const prior = this.tasks.get(id);
        if (!prior || prior.state !== 'settled') throw new Error('upload is not retryable');
        return this.add(id, prior.input);
    }

    forget(id: string): void {
        if (this.tasks.get(id)?.state === 'settled') this.tasks.delete(id);
    }

    forgetSettled(): void {
        for (const [id, task] of this.tasks) {
            if (task.state === 'settled') this.tasks.delete(id);
        }
    }

    cancel(id: string): boolean {
        const task = this.tasks.get(id);
        if (!task || task.state === 'settled') return false;
        if (task.state === 'active') {
            task.controller?.abort();
        } else {
            const index = this.pending.indexOf(task);
            if (index >= 0) this.pending.splice(index, 1);
            task.state = 'settled';
            task.reject(new DOMException('Upload cancelled', 'AbortError'));
        }
        return true;
    }

    cancelAll(): void {
        for (const task of this.pending.splice(0)) {
            task.state = 'settled';
            task.reject(new DOMException('Upload cancelled', 'AbortError'));
        }
        for (const task of this.tasks.values()) task.controller?.abort();
    }

    reset(): void {
        this.cancelAll();
        clearTimeout(this.retryTimer);
        this.retryAt = 0;
        this.paused = false;
        this.tasks.clear();
    }

    pause(): void {
        this.paused = true;
    }

    resume(): void {
        if (!this.paused) return;
        this.paused = false;
        this.pump();
    }

    private add(id: string, input: TInput): Promise<TResult> {
        return new Promise<TResult>((resolve, reject) => {
            const task: StoredTask<TInput, TResult> = { id, input, resolve, reject, state: 'pending' };
            this.tasks.set(id, task);
            this.pending.push(task);
            this.pump();
        });
    }

    // 手动暂停和服务端限流各自生效。渲染、任务完成或用户点继续都不能提前解除限流。
    private deferUntil(until: number): void {
        if (until <= this.retryAt) return;
        clearTimeout(this.retryTimer);
        this.retryAt = until;
        this.backoff?.onChange(until);
        this.retryTimer = setTimeout(() => {
            this.retryAt = 0;
            this.backoff?.onChange(0);
            this.pump();
        }, Math.max(0, until - Date.now()));
    }

    private pump(): void {
        if (this.paused || this.retryAt) return;
        while (this.active < this.concurrency && this.pending.length > 0) {
            const task = this.pending.shift()!;
            const controller = new AbortController();
            task.controller = controller;
            task.state = 'active';
            this.active += 1;
            void this.run(task, controller.signal);
        }
    }

    private async run(task: StoredTask<TInput, TResult>, signal: AbortSignal): Promise<void> {
        try {
            const result = await this.worker(task.input, signal);
            // 成功后立即释放原始文件。失败和取消的任务保留到重试或关闭队列。
            if (this.tasks.get(task.id) === task) this.tasks.delete(task.id);
            task.state = 'settled';
            task.resolve(result);
        } catch (error) {
            const retryAt = !signal.aborted && this.backoff?.retryAt(task.input, error);
            if (retryAt) {
                // 限流发生在写入之前。保持原 Promise，让整批任务等待恢复或取消。
                this.deferUntil(retryAt);
                task.state = 'pending';
                this.pending.unshift(task);
                return;
            }
            task.state = 'settled';
            task.reject(error);
        } finally {
            task.controller = undefined;
            this.active -= 1;
            this.pump();
        }
    }
}

export interface UploadSummary {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    active: number;
    settled: boolean;
    progress: number;
    retryAt?: number;
}

export function summarizeUploads(items: Array<{ status: UploadStatus; telemetry: { totalBytes: number; loadedBytes: number } }>): UploadSummary {
    let completed = 0, failed = 0, cancelled = 0;
    let totalBytes = 0, loadedBytes = 0;
    for (const item of items) {
        if (item.status === 'error') { failed++; continue; }
        if (item.status === 'cancelled') { cancelled++; continue; }
        if (item.status === 'completed') completed++;
        totalBytes += item.telemetry.totalBytes;
        loadedBytes += item.telemetry.loadedBytes;
    }
    const active = items.length - completed - failed - cancelled;
    return {
        total: items.length,
        completed,
        failed,
        cancelled,
        active,
        settled: items.length > 0 && active === 0,
        progress: totalBytes > 0 ? Math.floor(100 * loadedBytes / totalBytes) : completed > 0 && !active ? 100 : 0,
    };
}
