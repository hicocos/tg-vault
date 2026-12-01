import type {

    TaskDismissalInput,
    TaskDismissalPreview,
    TaskDismissalResult,
    TaskFailurePage,
    TaskFilters,
    UnifiedTaskList,
    UnifiedTaskSource,
} from '../apiTypes';
import { apiRequest } from '../httpClient';
import { tr } from '../../i18n/runtime';
import { getApiHeaders } from './clientHeaders';

export class TasksClient {


    async getTasks(filters: TaskFilters = {}): Promise<UnifiedTaskList> {
        const params = new URLSearchParams({ limit: String(filters.limit ?? 200) });
        if (filters.source) params.set('source', filters.source);
        if (filters.status) params.set('status', filters.status);
        if (filters.accountId) params.set('accountId', filters.accountId);
        if (filters.offset) params.set('offset', String(filters.offset));
        if (filters.quickFilter && filters.quickFilter !== 'all') params.set('quickFilter', filters.quickFilter);
        const response = await apiRequest(`/api/tasks?${params.toString()}`, {
            credentials: 'include',
            headers: getApiHeaders(),
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.error || tr('errors.services.tasks.getListFailed'));
        }
        return response.json();
    }

    async getTaskFailures(sourceType: UnifiedTaskSource, id: string, offset = 0, signal?: AbortSignal): Promise<TaskFailurePage> {
        const params = new URLSearchParams({ offset: String(offset), limit: '10' });
        const response = await apiRequest(`/api/tasks/${encodeURIComponent(sourceType)}/${encodeURIComponent(id)}/failures?${params}`, {
            credentials: 'include',
            headers: getApiHeaders(),
            signal,
            fallback: tr('tasks.failures.loadFailed'),
        });
        return response.json();
    }

    async controlTask(sourceType: UnifiedTaskSource, id: string, action: 'cancel' | 'retry' | 'pause' | 'resume'): Promise<void> {
        const sourcePath = encodeURIComponent(sourceType);
        const taskPath = encodeURIComponent(id);
        let confirmationToken: string | undefined;
        if (action === 'cancel') {
            const confirmation = await apiRequest(`/api/tasks/${sourcePath}/${taskPath}/cancel-confirmation`, {
                credentials: 'include',
                method: 'POST',
                headers: getApiHeaders(),
            });
            const payload = await confirmation.json().catch(() => ({}));
            if (!confirmation.ok || !payload.confirmationToken) {
                throw new Error(payload.error || tr('errors.services.tasks.cancelConfirmationFailed'));
            }
            confirmationToken = String(payload.confirmationToken);
        }
        const response = await apiRequest(`/api/tasks/${sourcePath}/${taskPath}/${action}`, {
            credentials: 'include',
            method: 'POST',
            headers: getApiHeaders({
                'Content-Type': 'application/json',
                ...(confirmationToken ? { 'X-Confirmation-Token': confirmationToken } : {}),
            }),
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.message || payload.error || tr('errors.services.tasks.operationFailed'));
        }
    }

    async prepareTaskDismissal(input: TaskDismissalInput): Promise<TaskDismissalPreview> {
        const response = await apiRequest('/api/tasks/dismissals/prepare', {
            credentials: 'include',
            method: 'POST',
            headers: getApiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(input),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || tr('errors.services.tasks.dismissalPreviewFailed'));
        return payload;
    }

    async confirmTaskDismissal(preview: TaskDismissalPreview): Promise<TaskDismissalResult> {
        const response = await apiRequest('/api/tasks/dismissals/confirm', {
            credentials: 'include',
            method: 'POST',
            headers: getApiHeaders({
                'Content-Type': 'application/json',
                'X-Confirmation-Token': preview.confirmationToken,
            }),
            body: JSON.stringify({ snapshotId: preview.snapshotId, context: preview.context }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok && response.status !== 207) throw new Error(payload.error || tr('errors.services.tasks.deleteRecordFailed'));
        return payload;
    }
}

export const tasksClient = new TasksClient();
