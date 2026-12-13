import type { UploadSummary } from '../../services/boundedUploadQueue';

export type UploadQueueOutcome = {
    settled: boolean;
    kind: 'uploading' | 'success' | 'partial' | 'failed' | 'cancelled';
    titleKey: 'outcomeUploading' | 'outcomeSuccess' | 'outcomePartial' | 'outcomeFailed' | 'outcomeCancelled';
};

export function getUploadQueueOutcome({ settled, completed, failed, cancelled, total }: UploadSummary): UploadQueueOutcome {
    if (!settled) return { settled: false, kind: 'uploading', titleKey: 'outcomeUploading' };

    if (completed === total) return { settled: true, kind: 'success', titleKey: 'outcomeSuccess' };
    if (cancelled === total) return { settled: true, kind: 'cancelled', titleKey: 'outcomeCancelled' };
    if (failed === total) return { settled: true, kind: 'failed', titleKey: 'outcomeFailed' };
    return { settled: true, kind: 'partial', titleKey: 'outcomePartial' };
}
