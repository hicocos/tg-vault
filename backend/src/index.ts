import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

import filesRouter, { legacyMediaHandler } from './routes/files.js';
import scopedFolderOperationsRouter from './routes/folderOperations.js';
import uploadRouter, { apiRouter as apiUploadRouter } from './routes/upload.js';
import storageRouter from './routes/storage.js';
import chunkedUploadRouter from './routes/chunkedUpload.js';
import tasksRouter from './routes/tasks.js';
import subscriptionsRouter from './routes/subscriptions.js';
import qbittorrentRouter from './routes/qbittorrent.js';
import { startQbTasks, stopQbTasks } from './services/qbittorrentTasks.js';
import authRouter, { requireAuth } from './routes/auth.js';
import { createSystemRouter } from './routes/system.js';
import { requireAuthOrSignedUrl } from './middleware/signedUrl.js';
import { initTelegramBot, stopTelegramBot, sendUpdateNotificationToUser } from './services/telegramBot.js';
import { applyEffectiveTelegramBotConfig } from './services/telegramBotConfig.js';
import { classifyTelegramBotStartupError, getTelegramBotStatus, markTelegramBotError, resetTelegramBotStatus, telegramBotBlocksReadiness } from './services/telegramBotStatus.js';
import { createInitialTelegramRecovery } from './services/telegramInitialRecovery.js';
import { isTelegramUserClientReady, restoreEnabledTelegramUserAccountsAfterRestart } from './services/telegramUserClient.js';
import { installTelegramMultiAccountRuntimeAdapters } from './services/telegramMultiAccountRuntime.js';
import { shutdownTelegramUserClientPool, getTelegramUserClientPoolState } from './services/telegramUserClientPool.js';
import { isInitialSetupRequired } from './utils/authSettings.js';
import { get2FAReadiness } from './utils/security.js';
import { assertDatabaseCurrent, pool } from './db/index.js';
import helmet from 'helmet';
import crypto from 'node:crypto';
import { normalizeRequestId } from './services/operationalEvents.js';
import { markTransferTasksAfterRestart } from './services/transferTasks.js';

import { recoverMediaDerivativeJobs } from './services/mediaDerivatives.js';
import { applyPersistedOrphanCleanupSetting, startPeriodicCleanup } from './services/orphanCleanup.js';
import { loadFileDownloadConcurrencySetting } from './services/telegramFileConcurrency.js';
import { logRuntimeConfigSummary, validateRuntimeConfig } from './utils/runtimeConfig.js';
import { APP_VERSION } from './services/appVersion.js';
import { createUpdateChecker } from './services/updateChecker.js';
import { mcpRouter, mcpAdminRouter } from './routes/mcp.js';
import { recoverMcpUploads, stopMcpUploads } from './mcp/uploads.js';
import { cleanupMcpRecords } from './mcp/operations.js';
import { closeMcpLockPools } from './mcp/lockPool.js';
import { recoverMcpFileBatches, stopMcpFileBatches } from './mcp/fileBatches.js';

dotenv.config();
const runtimeConfigSummary = validateRuntimeConfig();
logRuntimeConfigSummary(runtimeConfigSummary);

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
const PORT = process.env.PORT || 51947;
const updateCheckEnabled = !/^(0|false|no|off)$/i.test(process.env.UPDATE_CHECK_ENABLED || 'true');
const updateChecker = createUpdateChecker({
    currentVersion: APP_VERSION,
    repository: process.env.UPDATE_CHECK_REPOSITORY || 'hicocos/tg-vault',
    enabled: updateCheckEnabled,
    sendBotMessage: sendUpdateNotificationToUser,
});
let updateCheckTimer: ReturnType<typeof setInterval> | null = null;
let readinessProbeTimer: ReturnType<typeof setInterval> | null = null;

interface DependencyReadinessSnapshot {
    ready: boolean;
    checkedAt: string | null;
    error: string | null;
}

let dependencyReadiness: DependencyReadinessSnapshot = { ready: false, checkedAt: null, error: '依赖尚未检查' };

async function refreshDependencyReadiness(): Promise<DependencyReadinessSnapshot> {
    try {
        await assertDatabaseCurrent();
        await pool.query('SELECT 1');
        const { storageManager } = await import('./services/storage.js');
        await storageManager.assertReady();
        const twoFactor = await get2FAReadiness();
        if (!twoFactor.ready) throw new Error('2FA 密钥不可读取');
        dependencyReadiness = { ready: true, checkedAt: new Date().toISOString(), error: null };
    } catch (error) {
        dependencyReadiness = {
            ready: false,
            checkedAt: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
        };
    }
    return dependencyReadiness;
}

// 确保上传目录存在
const UPLOAD_DIR = process.env.UPLOAD_DIR || './data/uploads';
const THUMBNAIL_DIR = process.env.THUMBNAIL_DIR || './data/thumbnails';
const PREVIEW_DIR = process.env.PREVIEW_DIR || './data/previews';
const CHUNK_DIR = process.env.CHUNK_DIR || './data/chunks';

if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    console.log(`📁 创建上传目录: ${UPLOAD_DIR}`);
}

if (!fs.existsSync(THUMBNAIL_DIR)) {
    fs.mkdirSync(THUMBNAIL_DIR, { recursive: true });
    console.log(`📁 创建缩略图目录: ${THUMBNAIL_DIR}`);
}

if (!fs.existsSync(PREVIEW_DIR)) {
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    console.log(`🎞️ 创建预览目录: ${PREVIEW_DIR}`);
}

if (!fs.existsSync(CHUNK_DIR)) {
    fs.mkdirSync(CHUNK_DIR, { recursive: true });
    console.log(`📁 创建分块目录: ${CHUNK_DIR}`);
}

const configuredCorsOrigin = process.env.CORS_ORIGIN || '';
const allowedOrigins = configuredCorsOrigin
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const allowAnyOrigin = allowedOrigins.includes('*');

app.use(cors({
    origin: allowAnyOrigin
        ? true
        : (origin, callback) => {
            if (!origin || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(null, false);
        },
    credentials: !allowAnyOrigin,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: ['Content-Type', 'X-API-Key', 'X-Upload-Id', 'X-Chunk-Index', 'X-Chunk-Size', 'X-Chunk-Sha256', 'X-Content-SHA256', 'Content-Range', 'X-Confirmation-Token', 'X-MCP-Upload-Ticket', 'Authorization', 'MCP-Protocol-Version', 'MCP-Session-Id', 'Last-Event-ID'],
    exposedHeaders: ['MCP-Session-Id', 'WWW-Authenticate', 'Retry-After', 'X-Request-Id'],
}));

app.use((req, res, next) => {
    const provided = normalizeRequestId(req.headers['x-request-id']);
    const requestId = provided || crypto.randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    // 文件列表、下载地址和账户设置都可能包含私密数据。媒体响应按需单独指定缓存策略。
    res.setHeader('Cache-Control', 'private, no-store');
    next();
});

// Browser-side CSRF/origin guard for state-changing requests. Non-browser API clients
// often omit Origin; those requests still require normal authentication/API keys.
app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    if (!allowAnyOrigin && !allowedOrigins.includes(origin)) {
        return res.status(403).json({ error: 'Origin not allowed' });
    }
    next();
});

// 安全头部
app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: true,
        directives: {
            "default-src": ["'self'"],
            "img-src": ["'self'", "data:", "blob:", "https:"],
            "media-src": ["'self'", "blob:", "https:"],
            "connect-src": ["'self'", "https:"],
            "style-src": ["'self'", "'unsafe-inline'"],
            "script-src": ["'self'"],
        },
    },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 31536000, includeSubDomains: true },
}));

const parseJson = express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' });
// One MiB of text can expand to six MiB when JSON escapes control characters.
const parseMcpJson = express.json({ limit: '7mb' });
app.use((req, res, next) => {
    const parse = req.path === '/mcp' || req.path === '/mcp/' ? parseMcpJson : parseJson;
    parse(req, res, (error?: { status?: number }) => {
        // 解析异常可能携带完整请求体（含密码或密钥），不能把它写入日志。
        if (!error) return next();
        if (error.status === 413) return res.status(413).json({ error: 'JSON 请求体过大', code: 'PAYLOAD_TOO_LARGE' });
        if (error.status === 415) return res.status(415).json({ error: '不支持的请求编码', code: 'UNSUPPORTED_ENCODING' });
        if (error.status === 400) return res.status(400).json({ error: 'JSON 请求体无效', code: 'INVALID_JSON' });
        next(error);
    });
});

// 认证路由（不需要认证）
app.use('/api/auth', authRouter);
app.use('/mcp', mcpRouter);
app.use('/api/mcp/admin', mcpAdminRouter);

// 旧的静态链接也必须隔离上传内容，并在复用缓存前检查登录状态。
app.use('/uploads', requireAuth, legacyMediaHandler(UPLOAD_DIR));
app.use('/thumbnails', requireAuth, legacyMediaHandler(THUMBNAIL_DIR));

// API 路由（需要认证）
// 文件夹操作路由仅提供更具体的 batch-delete/rename-folder/move-folder 端点，需先挂载。
// 不能在挂载点套 requireAuth，否则会抢先拦截 /api/files/:id/thumbnail 这类签名 URL。
app.use('/api/files', scopedFolderOperationsRouter);
app.use('/api/files', requireAuthOrSignedUrl, filesRouter);
app.use('/api/upload', requireAuth, uploadRouter);
app.use('/api/v1/upload', apiUploadRouter);
app.use('/api/chunked', requireAuth, chunkedUploadRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/subscriptions', subscriptionsRouter);
app.use('/api/storage', storageRouter);
app.use('/api/qbittorrent', qbittorrentRouter);
app.use('/api/system', createSystemRouter(updateChecker));

// 健康检查（不需要认证）
let applicationReady = false;
let readinessError: string | null = null;
app.get('/livez', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.get('/readyz', (_req, res) => {
    try {
        if (!applicationReady) throw new Error(readinessError || '应用仍在初始化');
        if (!dependencyReadiness.ready) throw new Error(dependencyReadiness.error || '依赖未就绪');
        const bot = getTelegramBotStatus();
        if (telegramBotBlocksReadiness(bot)) {
            throw new Error(`Telegram Bot 未就绪：${bot.status}${bot.action ? `；${bot.action}` : ''}`);
        }
        res.json({
            status: bot.degraded ? 'degraded' : 'ready',
            timestamp: new Date().toISOString(),
            components: { dependencies: dependencyReadiness, telegramBot: bot, telegramUsers: getTelegramUserClientPoolState() },
        });
    } catch (error) {
        res.status(503).json({ status: 'not_ready', error: error instanceof Error ? error.message : String(error) });
    }
});
app.get('/deepz', async (_req, res) => {
    const dependencies = await refreshDependencyReadiness();
    const bot = getTelegramBotStatus();
    const ready = dependencies.ready && applicationReady && !telegramBotBlocksReadiness(bot);
    res.status(ready ? 200 : 503).json({
        status: ready ? (bot.degraded ? 'degraded' : 'ready') : 'not_ready',
        timestamp: new Date().toISOString(),
        components: { dependencies, telegramBot: bot, telegramUsers: getTelegramUserClientPoolState() },
    });
});
// Backward-compatible liveness alias. Deployments should route traffic based on /readyz.
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 错误处理
app.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    console.error('❌ 请求处理失败', res.locals.requestId, err.stack || err.name);
    res.status(500).json({ error: '服务器内部错误' });
});

let server: ReturnType<typeof app.listen> | null = null;

const recoverInitialUsers = createInitialTelegramRecovery(restoreEnabledTelegramUserAccountsAfterRestart);

async function startTelegramRuntime(telegramConfig: Awaited<ReturnType<typeof applyEffectiveTelegramBotConfig>>): Promise<void> {
    // Schedule once, even on required/optional Bot failure; never shorten the
    // safety window because a Bot authorization failed quickly.
    const configuredDelay = Number(process.env.TELEGRAM_BOT_USER_ISOLATION_MS);
    const isolationMs = Number.isFinite(configuredDelay) && configuredDelay >= 60_000 ? Math.min(configuredDelay, 600_000) : 120_000;
    if (!telegramConfig.configured || !telegramConfig.enabled) {
        resetTelegramBotStatus(false);
        void recoverInitialUsers(0).catch(error => console.error('Initial Telegram user recovery failed:', error));
        return;
    }
    try {
        await initTelegramBot();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The serialized supervisor owns runtime status; never overwrite a
        // newer manual/config attempt from this out-of-lock boot catch.
        if (telegramConfig.required) {
            console.error('Telegram Bot 是必需组件，readiness 保持未就绪:', message);
            return;
        }
        console.warn('Telegram Bot 可选组件启动失败，应用以 degraded 状态继续:', message);
        return;
    } finally {
        // Count the isolation window after initial authorization has settled,
        // including failure. Manual/retry readiness never invokes this callback.
        void recoverInitialUsers(isolationMs).catch(error => console.error('Initial Telegram user recovery failed:', error));
    }
}

async function initializeApplication(): Promise<void> {
    await assertDatabaseCurrent();
    // Recovery belongs to application startup, never to read-only schema checks.
    // No previous-process download attempt can remain live before workers start.
    await pool.query(`UPDATE telegram_download_attempts
        SET status = 'cancelled', error = '服务重启，旧下载执行已结束', finished_at = NOW()
        WHERE status = 'running'`);
    await loadFileDownloadConcurrencySetting();
    const telegramConfig = await applyEffectiveTelegramBotConfig();
    const telegramEnabled = telegramConfig.configured && telegramConfig.enabled;
    await installTelegramMultiAccountRuntimeAdapters();
    await markTransferTasksAfterRestart();
    const { storageManager } = await import('./services/storage.js');
    await storageManager.init();
    await cleanupMcpRecords();
    await recoverMcpUploads();
    await recoverMcpFileBatches();
    startQbTasks();
    await applyPersistedOrphanCleanupSetting();
    startPeriodicCleanup();
    const twoFactor = await get2FAReadiness();
    if (!twoFactor.ready) throw new Error('2FA 已启用但密钥不可读取');

    // The HTTP listener is independent from Telegram. Start optional/required
    // Telegram work after the API is accepting traffic; /readyz expresses the
    // configured required dependency separately.
    applicationReady = true;
    readinessError = null;
    void startTelegramRuntime(telegramConfig).catch(error => {
        console.error('Telegram 运行时启动任务失败:', error);
    });

    await recoverMediaDerivativeJobs();
    const dependencies = await refreshDependencyReadiness();
    if (!dependencies.ready) throw new Error(dependencies.error || '依赖就绪检查失败');
    readinessProbeTimer = setInterval(() => { void refreshDependencyReadiness(); }, 60_000);
    readinessProbeTimer.unref?.();
    if (updateCheckEnabled) {
        const configuredInitialDelayMs = Number(process.env.UPDATE_CHECK_INITIAL_DELAY_MS || 30_000);
        const configuredIntervalMs = Number(process.env.UPDATE_CHECK_INTERVAL_MS || 6 * 60 * 60 * 1000);
        const initialDelayMs = Number.isFinite(configuredInitialDelayMs) ? Math.max(5_000, configuredInitialDelayMs) : 30_000;
        const intervalMs = Number.isFinite(configuredIntervalMs) ? Math.max(60 * 60 * 1000, configuredIntervalMs) : 6 * 60 * 60 * 1000;
        const initialTimer = setTimeout(() => {
            void updateChecker.checkNow();
        }, initialDelayMs);
        initialTimer.unref?.();
        updateCheckTimer = setInterval(() => {
            void updateChecker.checkNow();
        }, intervalMs);
        updateCheckTimer.unref?.();
    }
}

async function startApplication(): Promise<void> {
    await initializeApplication();
    server = app.listen(PORT, async () => {
        const telegramConfig = await applyEffectiveTelegramBotConfig();
        const telegramEnabled = telegramConfig.configured && telegramConfig.enabled;
        const initialSetupRequired = await isInitialSetupRequired();
        console.log(`
🚀 TG Vault 后端服务已启动
🏷️  版本: v${APP_VERSION}
📍 端口: ${PORT}
📁 上传目录: ${path.resolve(UPLOAD_DIR)}
🖼️  缩略图目录: ${path.resolve(THUMBNAIL_DIR)}
🎞️  预览目录: ${path.resolve(PREVIEW_DIR)}
🔐 密码保护: ${initialSetupRequired ? '待首次初始化' : '已启用'}
🤖 Telegram Bot: ${telegramEnabled ? '已启用 (最大 2GB，账号级下载器不受此限制)' : '未启用'}
👤 Telegram User Download: ${isTelegramUserClientReady() ? '已启用' : '未启用'}
        `);
    });
}

void startApplication().catch(error => {
    applicationReady = false;
    readinessError = error instanceof Error ? error.message : String(error);
    console.error('应用初始化失败，拒绝监听业务端口:', error);
    process.exitCode = 1;
});

let shuttingDown = false;
async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    applicationReady = false;
    readinessError = `正在因 ${signal} 停机`;
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    updateCheckTimer = null;
    if (readinessProbeTimer) clearInterval(readinessProbeTimer);
    readinessProbeTimer = null;
    const forceTimer = setTimeout(() => process.exit(1), 30_000);
    forceTimer.unref();
    stopMcpUploads();
    stopMcpFileBatches();
    await Promise.allSettled([stopTelegramBot(), shutdownTelegramUserClientPool(), stopQbTasks()]);
    if (server) {
        server.close(async () => {
            try {
                await closeMcpLockPools();
                await pool.end();
                process.exit(0);
            } catch (error) {
                console.error('优雅停机失败:', error);
                process.exit(1);
            }
        });
    } else {
        await closeMcpLockPools();
        await pool.end().catch(() => undefined);
        process.exit(0);
    }
}
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });

export default app;
