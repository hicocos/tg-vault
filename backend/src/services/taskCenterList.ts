import { query } from '../db/index.js';
import type { DownloadTaskGroupSnapshot } from './downloadTaskQueue.js';
import { qbEnabled } from './qbittorrentConfig.js';
import { DISMISSIBLE_STATES, type TaskCenterIdentity } from './taskCenterDismissals.js';
import { TERMINAL_CHANNEL_STATES } from './telegramChannelRuntimeView.js';
import { listTaskCenterLiveGroups } from './telegramUpload.js';
import { CHANNEL_TASK_STATUS, transferTaskStatus, type UnifiedTaskSourceType } from './unifiedTaskMapper.js';

type TaskCenterKey = Pick<TaskCenterIdentity, 'sourceType' | 'id'>;

export interface TaskCenterCandidate extends TaskCenterIdentity {
    sourceType: UnifiedTaskSourceType;
    title: string;
    live?: DownloadTaskGroupSnapshot;
}

interface TaskCenterScope {
    source?: string;
    accountId?: string;
}

const QUICK_STATUSES = {
    active: ['scheduled', 'pending', 'running', 'pausing', 'paused', 'waiting', 'awaiting_selection', 'completing'],
    attention: ['failed', 'interrupted', 'retry_required'],
    completed: ['completed'],
};

export type TaskCenterQuickFilter = 'all' | keyof typeof QUICK_STATUSES;

interface TaskCenterPageOptions extends TaskCenterScope {
    status: string;
    quickFilter: TaskCenterQuickFilter;
    limit: number;
    offset: number;
}

interface TaskCenterSummary {
    all: number;
    active: number;
    attention: number;
    completed: number;
}

const TASK_ORDER = 'updated_at DESC, source_type COLLATE "C", id COLLATE "C"';
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseTaskQuickFilter(value: unknown): TaskCenterQuickFilter | null {
    if (value === undefined || value === 'all') return 'all';
    return typeof value === 'string' && Object.hasOwn(QUICK_STATUSES, value) ? value as keyof typeof QUICK_STATUSES : null;
}

export function taskCenterKey(task: TaskCenterKey): string {
    return `${task.sourceType}:${task.id}`;
}

async function prepareTaskCenterQuery({ source, accountId }: TaskCenterScope, keys?: TaskCenterKey[]) {
    const includes = (type: UnifiedTaskSourceType) => (!source || source === type) && (!keys || keys.some(key => key.sourceType === type));
    const transferSources: UnifiedTaskSourceType[] = [];
    if (includes('telegram_bot')) transferSources.push('telegram_bot');
    if (includes('qbittorrent') && await qbEnabled()) transferSources.push('qbittorrent');

    const live = new Map<string, DownloadTaskGroupSnapshot>();
    const liveTransfers: Array<{ id: string; status: string; updated_at: string }> = [];
    const liveChannels: Array<{ id: string; active: number }> = [];
    if (includes('telegram_bot') || includes('telegram_channel')) {
        for (const group of listTaskCenterLiveGroups()) {
            if (group.hidden) {
                if (!includes('telegram_channel') || !group.channelJobId || group.state === 'completed' || group.state === 'cancelled') continue;
                liveChannels.push({ id: group.channelJobId, active: group.active });
                live.set(taskCenterKey({ sourceType: 'telegram_channel', id: group.channelJobId }), group);
            } else if (includes('telegram_bot')) {
                liveTransfers.push({ id: group.id, status: transferTaskStatus('pending', group), updated_at: new Date(group.updatedAt).toISOString() });
                live.set(taskCenterKey({ sourceType: 'telegram_bot', id: group.id }), group);
            }
        }
    }

    const params: unknown[] = [];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const account = accountId ? bind(accountId) : null;
    const accountFilter = (column: string) => account ? `AND ${column} = ${account}::text::uuid` : '';
    const idFilter = (column: string, sourceType: UnifiedTaskSourceType, type: 'uuid' | 'text') => {
        if (!keys) return '';
        const ids = keys.filter(key => key.sourceType === sourceType && (type === 'text' || CANONICAL_UUID.test(key.id))).map(key => key.id);
        return `AND ${column} = ANY(${bind(ids)}::${type}[])`;
    };

    const candidates: string[] = [];
    if (transferSources.length) {
        const requested = keys?.filter(key => transferSources.includes(key.sourceType as UnifiedTaskSourceType));
        candidates.push(`
            SELECT t.source_type, t.id, t.title, COALESCE(l.status, t.status) AS status,
                   COALESCE(l.updated_at, t.updated_at) AS updated_at
            FROM transfer_tasks t
            LEFT JOIN jsonb_to_recordset(${bind(JSON.stringify(liveTransfers))}::jsonb)
                AS l(id text, status text, updated_at timestamptz)
                ON t.source_type = 'telegram_bot' AND l.id = t.id
            WHERE t.source_type = ANY(${bind(transferSources)}::text[])
              ${accountFilter('t.target_account_id')}
              ${requested ? `AND (t.source_type, t.id) IN (
                  SELECT r."sourceType", r.id FROM jsonb_to_recordset(${bind(JSON.stringify(requested))}::jsonb) AS r("sourceType" text, id text)
              )` : ''}`);
    }

    if (includes('telegram_channel')) {
        // Only the presence of queued or executing items affects the list status.
        // Match channelRuntimeView and telegramChannelJobTaskState when computing it.
        const active = 'COALESCE(l.active > 0 AND progress.has_downloading, false)';
        candidates.push(`
            SELECT 'telegram_channel' AS source_type, j.id::text AS id, COALESCE(NULLIF(j.source, ''), 'Telegram 频道任务') AS title,
                   CASE
                       WHEN j.status <> ALL(${bind(TERMINAL_CHANNEL_STATES)}::text[])
                            AND (j.paused_at IS NOT NULL OR j.status = 'paused')
                           THEN CASE WHEN ${active} THEN 'pausing' ELSE 'paused' END
                       WHEN j.status = 'running' AND j.scan_status = 'done'
                            AND NOT ${active} AND (progress.has_pending OR progress.has_downloading)
                           THEN 'pending'
                       ELSE COALESCE(${bind(JSON.stringify(Object.fromEntries(CHANNEL_TASK_STATUS)))}::jsonb ->> j.status, NULLIF(j.status, ''), 'pending')
                   END AS status,
                   GREATEST(j.updated_at, progress.updated_at) AS updated_at
            FROM telegram_background_jobs j
            LEFT JOIN jsonb_to_recordset(${bind(JSON.stringify(liveChannels))}::jsonb) AS l(id uuid, active integer) ON l.id = j.id
            LEFT JOIN LATERAL (
                SELECT MAX(i.updated_at) AS updated_at,
                       BOOL_OR(i.status = 'pending') AS has_pending,
                       BOOL_OR(i.status = 'downloading') AS has_downloading
                FROM telegram_download_items i WHERE i.job_id = j.id AND i.status <> 'excluded'
            ) progress ON TRUE
            WHERE TRUE ${account ? `AND j.params->>'storageAccountId' = ${account}::text` : ''}
              ${idFilter('j.id', 'telegram_channel', 'uuid')}`);
    }

    if (includes('web_upload')) {
        candidates.push(`
            SELECT 'web_upload' AS source_type, upload_id::text AS id, filename AS title,
                   CASE WHEN status = 'open' THEN 'waiting' ELSE status END AS status, updated_at
            FROM chunk_upload_sessions
            WHERE status IN ('open', 'completing', 'failed') AND expires_at > NOW()
              ${accountFilter('target_account_id')} ${idFilter('upload_id', 'web_upload', 'uuid')}`);
    }

    if (includes('subscription')) {
        candidates.push(`
            SELECT 'subscription' AS source_type, id::text AS id, COALESCE(NULLIF(title, ''), source) AS title,
                   CASE WHEN enabled THEN 'scheduled' ELSE 'disabled' END AS status, updated_at
            FROM telegram_channel_subscriptions
            WHERE TRUE ${account ? `AND target_mode = 'fixed' ${accountFilter('target_account_id')}` : ''}
              ${idFilter('id', 'subscription', 'uuid')}`);
    }

    if (includes('telegram_target')) {
        const id = "(chat_id::text || ':' || mode)";
        candidates.push(`
            SELECT 'telegram_target' AS source_type, ${id} AS id, 'Telegram 会话 ' || chat_id AS title,
                   'scheduled' AS status, updated_at
            FROM telegram_target_states
            WHERE account_id IS NOT NULL AND expires_at > NOW()
              ${accountFilter('account_id')} ${idFilter(id, 'telegram_target', 'text')}`);
    }

    if (!candidates.length) return null;
    // Task versions were stored from JavaScript Date values, at millisecond precision.
    const cte = `WITH candidates AS (${candidates.join('\nUNION ALL\n')}), visible AS (
        SELECT c.source_type, c.id, c.title, c.status, date_trunc('milliseconds', c.updated_at) AS updated_at
        FROM candidates c
        WHERE NOT EXISTS (
            SELECT 1 FROM task_center_dismissals d
            WHERE d.source_type = c.source_type AND d.task_id = c.id
              AND date_trunc('milliseconds', d.task_updated_at) = date_trunc('milliseconds', c.updated_at)
        )
    )`;
    return { cte, params, bind, live };
}

export async function listTaskCenterPage(options: TaskCenterPageOptions): Promise<{
    page: TaskCenterCandidate[];
    total: number;
    summary: TaskCenterSummary;
}> {
    const selection = await prepareTaskCenterQuery(options);
    if (!selection) return { page: [], total: 0, summary: { all: 0, active: 0, attention: 0, completed: 0 } };

    const { cte, params, bind, live } = selection;
    const status = options.status ? bind(options.status) : null;
    const quickFilter = options.quickFilter === 'all' ? null : bind(QUICK_STATUSES[options.quickFilter]);
    const filter = [
        status && `status = ${status}::text`,
        quickFilter && `status = ANY(${quickFilter}::text[])`,
    ].filter(Boolean).join(' AND ') || 'TRUE';

    const { rows } = await query(`${cte}
        SELECT jsonb_build_object(
                   'all', COUNT(*),
                   'active', COUNT(*) FILTER (WHERE status = ANY(${bind(QUICK_STATUSES.active)}::text[])),
                   'attention', COUNT(*) FILTER (WHERE status = ANY(${bind(QUICK_STATUSES.attention)}::text[])),
                   'completed', COUNT(*) FILTER (WHERE status = ANY(${bind(QUICK_STATUSES.completed)}::text[]))
               ) AS summary,
               COUNT(*) FILTER (WHERE ${filter}) AS total,
               ARRAY(
                   SELECT jsonb_build_object('sourceType', source_type, 'id', id, 'title', title, 'status', status, 'updatedAt', updated_at)
                   FROM visible WHERE ${filter}
                   ORDER BY ${TASK_ORDER} LIMIT ${bind(options.limit)} OFFSET ${bind(options.offset)}
               ) AS page
        FROM visible`, params);
    const { page, total, summary } = rows[0] as { page: TaskCenterCandidate[]; total: string; summary: TaskCenterSummary };
    return { page: page.map(task => ({ ...task, live: live.get(taskCenterKey(task)) })), total: Number(total), summary };
}

export async function listDismissibleTaskCenterCandidates(
    scope: TaskCenterScope,
    status: string,
    keys?: TaskCenterKey[],
): Promise<TaskCenterCandidate[]> {
    const selection = await prepareTaskCenterQuery(scope, keys);
    if (!selection) return [];

    const { cte, params, bind } = selection;
    const { rows } = await query(`${cte}
        SELECT source_type AS "sourceType", id, title, status, updated_at AS "updatedAt"
        FROM visible WHERE status = ANY(${bind(DISMISSIBLE_STATES)}::text[])
          ${status ? `AND status = ${bind(status)}::text` : ''}
        ORDER BY ${TASK_ORDER} LIMIT 500`, params);
    return rows.map(({ updatedAt, ...task }) => ({
        ...task,
        updatedAt: updatedAt.toISOString(),
    })) as TaskCenterCandidate[];
}
