export type FileQuerySort = 'date' | 'name';
export type FileQueryDirection = 'asc' | 'desc';
export type FileQueryScope = { kind: 'local' } | { kind: 'account'; accountId: string };

// Keep PostgreSQL microseconds for cursors and MCP timestamps without changing
// the Date columns consumed by the web UI and file version checks.
export const FILE_TIMESTAMP_PROJECTION = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso`;

// Fallback for callers that do not have the database-projected sort key. Paged SQL
// returns its own LOWER(name) value and cursorForFile always prefers that value.
export function normalizeNameSortValue(value: string): string {
    return value.toLowerCase();
}

export interface NormalizedFileQuery {
    q: string | null;
    type: 'image' | 'video' | 'audio' | 'document' | 'other' | 'media' | null;
    folder: string | null | undefined;
    favorite: boolean | null;
    after: string | null;
    before: string | null;
    sort: FileQuerySort;
    direction: FileQueryDirection;
    limit: number;
    cursor: string | null;
}

export interface FileQueryCursor {
    sort: FileQuerySort;
    direction: FileQueryDirection;
    value: string;
    id: string;
}

export interface BuiltQuery {
    text: string;
    params: unknown[];
}

const FILE_TYPES = new Set(['image', 'video', 'audio', 'document', 'other', 'media']);
const SORTS = new Set(['date', 'name']);
const DIRECTIONS = new Set(['asc', 'desc']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function single(value: unknown): string | undefined {
    if (Array.isArray(value)) throw new Error('query parameter must be singular');
    return typeof value === 'string' ? value : undefined;
}

function normalizeDateBound(value: unknown, field: 'after' | 'before'): string | null {
    const raw = single(value)?.trim();
    if (!raw) return null;
    const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
        const [, year, month, day] = dateOnly;
        const timestamp = Date.UTC(Number(year), Number(month) - 1, Number(day), field === 'before' ? 23 : 0, field === 'before' ? 59 : 0, field === 'before' ? 59 : 0, field === 'before' ? 999 : 0);
        const parsed = new Date(timestamp);
        if (parsed.getUTCFullYear() !== Number(year) || parsed.getUTCMonth() !== Number(month) - 1 || parsed.getUTCDate() !== Number(day)) throw new Error(`invalid ${field}`);
        return field === 'before' ? parsed.toISOString().replace('.999Z', '.999999Z') : parsed.toISOString();
    }
    const timestamp = Date.parse(raw);
    if (!Number.isFinite(timestamp)) throw new Error(`invalid ${field}`);
    const iso = raw.match(/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$/i);
    if (iso) {
        if (new Date(`${iso[1]}T00:00:00Z`).toISOString().slice(0, 10) !== iso[1]) throw new Error(`invalid ${field}`);
        return new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, `.${(iso[2] || '').padEnd(6, '0')}Z`);
    }
    return new Date(timestamp).toISOString();
}

export function normalizeFileQuery(input: Record<string, unknown>): NormalizedFileQuery {
    const rawQ = single(input.q)?.trim() || null;
    if (rawQ && rawQ.length > 200) throw new Error('q is too long');

    const rawType = single(input.type)?.trim() || null;
    if (rawType && !FILE_TYPES.has(rawType)) throw new Error('invalid type');

    const rawFavorite = single(input.favorite);
    let favorite: boolean | null = null;
    if (rawFavorite !== undefined && rawFavorite !== '') {
        if (rawFavorite !== 'true' && rawFavorite !== 'false') throw new Error('invalid favorite');
        favorite = rawFavorite === 'true';
    }

    const rawSort = single(input.sort) || 'date';
    if (!SORTS.has(rawSort)) throw new Error('invalid sort');
    const rawDirection = single(input.direction) || 'desc';
    if (!DIRECTIONS.has(rawDirection)) throw new Error('invalid direction');

    const rawFolder = single(input.folder);
    const folder = rawFolder === undefined ? undefined : (rawFolder.trim() || null);
    if (folder && folder.length > 500) throw new Error('folder is too long');

    const parsedLimit = Number.parseInt(single(input.limit) || '200', 10);
    const limit = Math.min(500, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 200));

    return {
        q: rawQ,
        type: rawType as NormalizedFileQuery['type'],
        folder,
        favorite,
        after: normalizeDateBound(input.after, 'after'),
        before: normalizeDateBound(input.before, 'before'),
        sort: rawSort as FileQuerySort,
        direction: rawDirection as FileQueryDirection,
        limit,
        cursor: single(input.cursor) || null,
    };
}

export function encodeFileQueryCursor(cursor: FileQueryCursor): string {
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeFileQueryCursor(
    encoded: string | null,
    sort: FileQuerySort,
    direction: FileQueryDirection,
): FileQueryCursor | null {
    if (!encoded) return null;
    try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<FileQueryCursor>;
        if (parsed.sort !== sort || parsed.direction !== direction || typeof parsed.value !== 'string'
            || typeof parsed.id !== 'string' || !UUID_PATTERN.test(parsed.id)) {
            return null;
        }
        if (sort === 'date' && Number.isNaN(Date.parse(parsed.value))) return null;
        return parsed as FileQueryCursor;
    } catch {
        return null;
    }
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, match => `\\${match}`);
}

function addScope(scope: FileQueryScope, where: string[], params: unknown[], alias = ''): void {
    const prefix = alias ? `${alias}.` : '';
    if (scope.kind === 'local') {
        params.push('local');
        where.push(`${prefix}source = $${params.length}`);
    } else {
        params.push(scope.accountId);
        where.push(`${prefix}storage_account_id = $${params.length}`);
    }
}

function addFilters(options: NormalizedFileQuery, where: string[], params: unknown[], alias = '', includeFolder = true): void {
    const prefix = alias ? `${alias}.` : '';
    if (options.q) {
        params.push(`%${escapeLike(options.q)}%`);
        where.push(`(${prefix}name ILIKE $${params.length} ESCAPE '\\' OR ${prefix}folder ILIKE $${params.length} ESCAPE '\\')`);
    }
    if (options.type === 'media') {
        where.push(`${prefix}type IN ('image', 'video', 'audio')`);
    } else if (options.type === 'document') {
        where.push(`${prefix}type NOT IN ('image', 'video', 'audio')`);
    } else if (options.type) {
        params.push(options.type);
        where.push(`${prefix}type = $${params.length}`);
    }
    if (includeFolder && options.folder !== undefined) {
        if (options.folder === null) {
            where.push(`${prefix}folder IS NULL`);
        } else {
            params.push(options.folder);
            where.push(`${prefix}folder = $${params.length}`);
        }
    }
    if (options.favorite !== null) {
        params.push(options.favorite);
        where.push(`${prefix}is_favorite = $${params.length}`);
    }
    if (options.after) {
        params.push(options.after);
        where.push(`${prefix}created_at >= $${params.length}::timestamptz`);
    }
    if (options.before) {
        params.push(options.before);
        where.push(`${prefix}created_at <= $${params.length}::timestamptz`);
    }
}

export function buildFilePageQuery(scope: FileQueryScope, options: NormalizedFileQuery, additionalWhere: string[] = []): BuiltQuery {
    const where: string[] = [...additionalWhere];
    const params: unknown[] = [];
    addScope(scope, where, params);
    addFilters(options, where, params);

    const cursor = decodeFileQueryCursor(options.cursor, options.sort, options.direction);
    const comparator = options.direction === 'asc' ? '>' : '<';
    const direction = options.direction.toUpperCase();
    if (cursor) {
        if (options.sort === 'name') {
            params.push(cursor.value, cursor.id);
            where.push(`(LOWER(name), id) ${comparator} ($${params.length - 1}, $${params.length}::uuid)`);
        } else {
            params.push(cursor.value, cursor.id);
            where.push(`(created_at, id) ${comparator} ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
        }
    }

    params.push(options.limit + 1);
    const sortColumn = options.sort === 'name' ? 'LOWER(name)' : 'created_at';
    return {
        text: `SELECT
    id, name, stored_name, type, mime_type, size, thumbnail_path, preview_path,
    width, height, source, folder, storage_account_id, is_favorite, derivative_status, created_at, updated_at,
    LOWER(name) AS sort_value, ${FILE_TIMESTAMP_PROJECTION}
FROM files
WHERE ${where.join(' AND ')}
ORDER BY ${sortColumn} ${direction}, id ${direction}
LIMIT $${params.length}`,
        params,
    };
}

export function buildFolderAggregationQuery(
    scope: FileQueryScope,
    options: NormalizedFileQuery,
    view: 'full' | 'children' | 'paths' | 'summary' = 'full',
): BuiltQuery {
    const where: string[] = ['folder IS NOT NULL'];
    const params: unknown[] = [];
    addScope(scope, where, params);
    addFilters(options, where, params, '', false);
    if (view === 'paths') {
        return { text: `SELECT DISTINCT folder FROM files WHERE ${where.join(' AND ')} ORDER BY folder`, params };
    }

    let childPath = "split_part(folder, '/', 1)";
    if (view === 'children' && options.folder) {
        const prefix = `$${params.push(options.folder + '/')}::text`;
        where.push(`starts_with(folder, ${prefix})`);
        childPath = `${prefix} || split_part(substr(folder, length(${prefix}) + 1), '/', 1)`;
    }

    const direction = options.direction.toUpperCase();
    const order = options.sort === 'name'
        ? `folder ${direction}`
        : `latest_at ${direction}, folder ${direction}`;

    // Let PostgreSQL use the storage + folder + date index for each cover.
    // Materializing filtered would rescan the entire result once per folder.
    const groups = `WITH filtered AS NOT MATERIALIZED (
    SELECT * FROM files WHERE ${where.join(' AND ')}
), grouped AS (
    SELECT
        folder,
        COUNT(*) FILTER (WHERE name <> '.folder')::int AS file_count,
        COALESCE(SUM(size) FILTER (WHERE name <> '.folder'), 0)::bigint AS total_size_bytes,
        MAX(created_at) AS latest_at,
        BOOL_AND(is_favorite)::boolean AS is_favorite
    FROM filtered
    GROUP BY folder
) `;
    if (view === 'summary') return { text: `${groups}SELECT * FROM grouped ORDER BY ${order}`, params };

    const coverJoin = `
LEFT JOIN LATERAL (
    SELECT id, name, type, mime_type, thumbnail_path, preview_path, created_at
    FROM filtered candidate
    WHERE candidate.folder = grouped.folder AND candidate.name <> '.folder'
    ORDER BY candidate.created_at DESC, candidate.id DESC
    LIMIT 1
) cover ON TRUE`;
    const coverFields = `cover.name AS cover_name, cover.type AS cover_type,
       cover.mime_type AS cover_mime_type, cover.thumbnail_path AS cover_thumbnail_path,
       cover.preview_path AS cover_preview_path, cover.created_at AS cover_created_at`;
    if (view === 'children') {
        // Roll up exact paths only after choosing one real file per path. An
        // empty directory marker can affect the date, but never becomes a cover.
        return {
            text: `${groups}, children AS (
    SELECT ${childPath} AS child,
           SUM(file_count)::int AS file_count, SUM(total_size_bytes)::bigint AS total_size_bytes,
           MAX(latest_at) AS latest_at, BOOL_AND(is_favorite) AS is_favorite,
           (ARRAY_AGG(cover.id ORDER BY cover.created_at DESC, cover.id DESC)
               FILTER (WHERE cover.id IS NOT NULL))[1] AS cover_id
    FROM grouped${coverJoin}
    GROUP BY child
)
SELECT child AS folder, file_count, total_size_bytes, latest_at, children.is_favorite, cover_id, ${coverFields}
FROM children LEFT JOIN files cover ON cover.id = children.cover_id
ORDER BY ${order}`,
            params,
        };
    }
    return {
        text: `${groups}SELECT grouped.*, cover.id AS cover_id, ${coverFields}
FROM grouped${coverJoin}
ORDER BY ${order}`,
        params,
    };
}

export function cursorForFile(file: Record<string, unknown>, sort: FileQuerySort, direction: FileQueryDirection): string {
    const value = sort === 'name'
        ? String(file.sort_value ?? normalizeNameSortValue(String(file.name || '')))
        : String(file.created_at_iso ?? (file.created_at instanceof Date
            ? file.created_at.toISOString() : new Date(String(file.created_at)).toISOString()));
    return encodeFileQueryCursor({ sort, direction, value, id: String(file.id) });
}
