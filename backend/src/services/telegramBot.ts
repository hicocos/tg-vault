import { normalizeHashtag } from './telegramHashtag.js';
import { ownBotTransport } from './telegramBotTransport.js';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage, NewMessageEvent } from 'telegram/events/index.js';
import { Raw } from 'telegram/events/index.js';
import { CustomFile } from 'telegram/client/uploads.js';
import crypto from 'crypto';
import { storageManager, type StorageTargetSnapshot } from '../services/storage.js';
import { passwordInputState, isAuthenticatedAsync, loadAuthenticatedUsers, persistAuthenticatedUser, revokeAuthenticatedUser, reconcileTelegramAllowedUsers, userStates, TelegramUserState } from './telegramState.js';
import { buildSecurityLoginNotification, type TelegramLoginDetails } from './telegramLoginNotification.js';
import { registerProgressCard } from './telegramProgressControls.js';
import { is2FAEnabled, begin2FASetup, verifyTOTP, activate2FA } from '../utils/security.js';
import { handleStart, handleHelp, handleNotifications, handleNotificationsCallback, handleStatus, handleStorage, handleStorageSwitch, handleStorageSwitchCallback, handleTarget, handleTargetCallback, handleDelete, handleDeleteConfirmCallback, handleTelegramFileBrowserCallback, applyPendingTelegramFileMutation, handleTasks, handleTaskCenterCallback, handleBulkTaskCancelCallback, handleStopTasks, handlePauseTasks, handleResumeTasks, handleCancelTask, handleChannelTaskQueueCallback, handleRetryFailedTasks, handleDownloadWorkers, handleDownloadWorkersCallback, handleFileConcurrency, handleFileConcurrencyCallback, handleStorageCleanupCallback, handlePathRules, handlePathOnce, handlePathSession, handlePathClear, handlePathRulesCallback, handleDuplicateMode, handleDuplicateModeCallback, handleCleanupSettings, handleCleanupSettingsCallback } from './telegramCommands.js';
import { handleFileUpload, recoverOrdinaryTelegramTasks, handleCleanupCallback, pauseDownloadTasks, resumeDownloadTasks, resolveTaskChatIdForControl, refreshSilentProgress, cancelSilentTask, canControlTask, getTaskControlJobIds, listFailedDownloadTaskDetails, retryFailedDownloadTasks } from './telegramUpload.js';
import { loadFileDownloadConcurrencySetting } from './telegramFileConcurrency.js';

import { enqueueTelegramNotification, flushTelegramNotificationDigest, listTelegramNotificationDigestScopes, resolveNotificationOwnerUserId } from './telegramNotificationDelivery.js';
import { getTaskReceipt, taskReceiptFailures } from './telegramTaskReceipts.js';
import { DEFAULT_LOCALE, TELEGRAM_LOCALES, formatBytes, t, type TelegramLocale } from '../i18n/telegram.js';
import { getTelegramUserLocale, getTelegramUserLocaleOrDefault, setTelegramUserLocale } from './telegramLocalePreferences.js';
import {
    enqueueTelegramDateDownload,
    enqueueTelegramTagDownload,
    validateTelegramSourceInput,
    findTelegramSubscription,
    listTelegramSubscriptions,
    type TelegramJobProgressSummary,
    startTelegramJobRecoveryWorker,
    startTelegramSubscriptionWorker,
    stopTelegramBackgroundWorkers,
    subscribeTelegramChannel,
    unsubscribeTelegramChannel,
    updateTelegramSubscriptionFolder,
    setTelegramSubscriptionEnabled,
    updateTelegramSubscriptionTarget,
    setTelegramSubscriptionFromNow,
    requestTelegramSubscriptionSync,
    retryTelegramBackgroundJob,
    updateTelegramJobFileSelection,
    TELEGRAM_COMMENTS_MAX_PER_POST,
} from './telegramChannelJobs.js';
import { buildStartPrompt, buildAuthSuccess, build2FASetupCaption, buildHelp, getProviderDisplayName } from '../utils/telegramMessages.js';
import { query } from '../db/index.js';
import { getConfiguredTelegramAllowedUsers, countAuthenticatedTelegramUsers, shouldAutoAllowFirstTelegramUser, verifyTelegramPin } from '../utils/authSettings.js';
import { assertPublicHttpUrl } from '../utils/networkSecurity.js';
import { peekTelegramTargetState, consumeConfirmedTelegramTargetState, type TelegramTargetSelection } from '../utils/telegramTargetStateStore.js';
import { cancelTelegramWizard, submitTelegramWizard, type TelegramWizardSubmissionState } from './telegramWizardSubmission.js';
import { BOT_COMMANDS, buildBotCommandMenu, findBotCommand, normalizeBotCommandText } from '../utils/telegramCommandRegistry.js';
import { TELEGRAM_BATCH_FILE_TYPES, type TelegramBatchFileType } from '../utils/telegramBatchMediaFilter.js';
import { syncTelegramChannelCards } from './telegramChannelProgress.js';
import { sanitizeCustomStoragePath, rememberRecentTelegramPathPersistent, buildPathPreviewLine, applyPendingTelegramPathInputPersistent, getPendingTelegramPathInput, clearPendingTelegramPathInput } from '../utils/telegramPathSettings.js';
import { isTelegramSubscriptionVisibleInManagement } from './telegramSubscriptionVisibility.js';
import { buildTelegramSubscriptionPage, buildSubscriptionOperations, parseTelegramSubscriptionCallback } from './telegramSubscriptionManagement.js';
import { parseDateOnlyStrict, parseTelegramDateRange } from './telegramDateRange.js';
import { TelegramInteractionStore } from './telegramInteractionState.js';
import { messageChatKey, callbackChatKey, telegramSubscriptionPeerKey } from '../bot/context.js';
import { buildSubscriptionResultSummary, buildSubscriptionDisplayLines, buildSubscriptionManagePanel as buildSubscriptionManagePanelText } from '../bot/presentation/subscription.js';
import {
    classifyTelegramBotStartupError,
    getTelegramBotStatus,
    markTelegramBotError,
    markTelegramBotCleanupError,
    markTelegramBotStopped,
    markTelegramBotReady,
    markTelegramBotStarting,
    resetTelegramBotStatus,
} from './telegramBotStatus.js';
import { getEffectiveTelegramBotConfig, setTelegramBotIdentity, type TelegramBotCredentials } from './telegramBotConfig.js';
import { getSetting, setSetting } from '../utils/settings.js';
import { TelegramBotSupervisor, botRetryDelay } from './telegramBotLifecycle.js';
import { setTelegramBotRuntimeProbe } from './telegramBotStatus.js';
import { withTelegramOperationDeadline } from './telegramOperationDeadline.js';
import { telegramIngressLimit as ingressLimit } from './telegramIngressLimit.js';
import { TelegramQueueCapacityError } from './telegramOrdinaryRecovery.js';
import { botDownloadRuntime } from './telegramBotDownloadRuntime.js';

const TELEGRAM_BOT_COMMAND_MENU_FINGERPRINT_SETTING = 'telegram_bot_command_menu_fingerprint';
const TELEGRAM_BOT_USER_ISOLATION_MIN_MS = 60_000;
const TELEGRAM_BOT_USER_ISOLATION_MAX_MS = 120_000;

let postStartupTimer: NodeJS.Timeout | null = null;
let postStartupGeneration = 0;

function cancelTelegramBotPostStartup(): void {
    postStartupGeneration += 1;
    if (postStartupTimer) clearTimeout(postStartupTimer);
    postStartupTimer = null;
}

function telegramBotPostStartupDelayMs(): number {
    const configured = Number.parseInt(process.env.TELEGRAM_BOT_USER_ISOLATION_MS || '', 10);
    if (Number.isFinite(configured) && configured >= TELEGRAM_BOT_USER_ISOLATION_MIN_MS) {
        return Math.min(10 * 60_000, configured);
    }
    return crypto.randomInt(TELEGRAM_BOT_USER_ISOLATION_MIN_MS, TELEGRAM_BOT_USER_ISOLATION_MAX_MS + 1);
}

export function scheduleTelegramBotPostStartup(): void {
    cancelTelegramBotPostStartup();
    const generation = postStartupGeneration;
    const activeClient = client;
    const delayMs = telegramBotPostStartupDelayMs();
    console.log(`🤖 Telegram Bot 后台任务将在 ${Math.ceil(delayMs / 1000)} 秒隔离窗口后恢复`);
    postStartupTimer = setTimeout(() => {
        postStartupTimer = null;
        void (async () => {
            if (generation !== postStartupGeneration) return;
            if (generation !== postStartupGeneration || !activeClient || client !== activeClient || !activeClient.connected || getTelegramBotStatus().status !== 'ready') return;
            startTelegramSubscriptionWorker(activeClient);
            startTelegramJobRecoveryWorker(activeClient);
            await recoverOrdinaryTelegramTasks(activeClient);
            console.log('🤖 Telegram Bot 订阅后台任务已在隔离窗口后恢复；用户连接未变更');
        })().catch(error => console.error('🤖 Telegram 启动后运行时恢复失败:', error));
    }, delayMs);
    postStartupTimer.unref?.();
}

async function handleBotHomeCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    const userId = update.userId.toJSNumber();
    if (!(await isAuthenticatedAsync(userId))) return;
    const locale = await getTelegramUserLocaleOrDefault(userId);
    const currentMessage = async () => client!.getMessages(update.peer, { ids: Number(update.msgId) }).then(messages => messages[0] as Api.Message);
    if (data === 'home_tasks' || data === 'home_open_tasks') return handleTasks(await currentMessage(), locale);
    if (data === 'home_storage' || data === 'home_open_storage') return handleStorage(await currentMessage(), locale);
    if (data === 'home_upload') {
        await client!.editMessage(update.peer, { message: Number(update.msgId), text: t(locale, 'bot.home.uploadHint'), buttons: undefined });
        return;
    }
    const pageMatch = data.match(/^home_page_(\d+)$/);
    if (data === 'home_more' || pageMatch) {
        await client!.editMessage(update.peer, { message: Number(update.msgId), text: buildHelp(locale), buttons: undefined });
        return;
    }
    const openMatch = data.match(/^home_open_([a-z0-9_]+)$/);
    if (!openMatch) return;
    const command = openMatch[1];
    const message = await currentMessage();
    if (command === 'storage_switch') return handleStorageSwitch(message);
    if (command === 'target') return handleTarget(message, []);
    if (command === 'path_rules') return handlePathRules(message, locale);
    if (command === 'tg_download') return startTelegramWizard(message, userId, 'tg_download');
    if (command === 'tg_sub') return startTelegramWizard(message, userId, 'tg_sub_manage');
    if (command === 'tg_subs') {
        const rows = await listManageableTelegramSubscriptions(userId);
        const locale = await getTelegramUserLocaleOrDefault(userId);
        await message.reply({ message: buildSubscriptionManagePanel(rows, 0, locale), buttons: buildSubscriptionActionKeyboard(rows, 0, locale) });
        return;
    }
    if (command === 'status') return handleStatus(message, locale);
    if (command === 'notifications') return handleNotifications(message, [], locale);
    if (command === 'tasks') return handleTasks(message, locale);
    if (command === 'task_pause') return handlePauseTasks(message, []);
    if (command === 'task_resume') return handleResumeTasks(message, []);
    if (command === 'stop_tasks') return handleStopTasks(message);
    if (command === 'tg_retry') return handleRetryFailedTasks(message, []);
    if (command === 'download_workers') return handleDownloadWorkers(message, locale);
    if (command === 'file_concurrency') return handleFileConcurrency(message, locale);
    if (command === 'pc') return handlePathClear(message);
    if (command === 'duplicate_mode') return handleDuplicateMode(message, locale);
    if (command === 'cleanup_settings') return handleCleanupSettings(message, locale);
    if (command === 'help') return handleHelp(message, locale);
    if (command === 'logout') {
        await client!.sendMessage(update.peer, { message: t(locale, 'bot.home.logoutHint') });
        return;
    }

    if (command === 'setup_2fa') {
        await client!.sendMessage(update.peer, { message: t(locale, 'bot.home.twoFactorHint') });
        return;
    }
    if (['p', 'ps', 'delete', 'task_cancel', 'tg_unsub'].includes(command)) {
        const prompts: Record<string, string> = {
            p: 'bot.home.prompt.oncePath', ps: 'bot.home.prompt.sessionPath', delete: 'bot.home.prompt.delete',
            task_cancel: 'bot.home.prompt.cancelTask', tg_unsub: 'bot.home.prompt.unsubscribe',
        };
        await client!.sendMessage(update.peer, { message: t(locale, prompts[command]) });
        return;
    }
    const definition = BOT_COMMANDS.find(item => item.command === command);
    await client!.sendMessage(update.peer, {
        message: definition ? t(locale, 'bot.home.followPrompt', { description: t(locale, `menu.${definition.command}`) }) : t(locale, 'bot.home.unavailable'),
    });
}

// GramJS Client
let client: TelegramClient | null = null;
function isCurrentBotClient(candidate: TelegramClient): boolean { return client === candidate; }
let digestTimer: NodeJS.Timeout | null = null;
const botSupervisor = new TelegramBotSupervisor();
let retryTimer: NodeJS.Timeout | null = null;
let connectionTimer: NodeJS.Timeout | null = null;
let nextRetryAt: number | null = null;
let retryAttempt = 0;
let manualRetryAfter = 0;
let retryGeneration = 0;
let diagnosticAttempt = 0;
function botDiagnostic(stage: string, startedAt: number, outcome: string): void {
    // Do not log SDK error objects: they can include token-bearing requests.
    console.log(JSON.stringify({ event: 'telegram_bot_lifecycle', attemptId: diagnosticAttempt,
        stage, outcome, durationMs: Date.now() - startedAt, cleanupBlocked: botSupervisor.cleanupBlocked }));
}
setTelegramBotRuntimeProbe(() => ({
    connected: Boolean(client?.connected), busy: botSupervisor.busy,
    cleanupBlocked: botSupervisor.cleanupBlocked, attempt: retryAttempt,
    nextRetryAt: nextRetryAt ? new Date(nextRetryAt).toISOString() : null,
    retryAllowedAt: Date.now() < manualRetryAfter ? new Date(manualRetryAfter).toISOString() : null,
}));
function cancelBotRetry(): void {
    retryGeneration++;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    nextRetryAt = null;
}
function scheduleBotRetry(error: unknown): void {
    if (botSupervisor.cleanupBlocked) {
        botDownloadRuntime.unavailable(false, new Error('BOT_CLEANUP_UNCONFIRMED'));
        return;
    }
    const delay = botRetryDelay(error, retryAttempt);
    if (delay === null) {
        botDownloadRuntime.unavailable(false, error instanceof Error ? error : new Error(String(error)));
        return;
    }
    if (nextRetryAt) return;
    botDownloadRuntime.unavailable(true);
    const generation = retryGeneration;
    nextRetryAt = Date.now() + delay;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        void botSupervisor.run(async () => {
            if (generation !== retryGeneration) return;
            nextRetryAt = null;
            try { await restartBotInternal(); } catch (error) { scheduleBotRetry(error); }
        }).catch(() => undefined);
    }, delay);
    retryTimer.unref?.();
}

type TelegramWizardKind = 'tg_sub_manage' | 'tg_download' | 'tg_date' | 'tg_tag';
type TelegramWizardStep = 'mode' | 'source' | 'path' | 'start_date' | 'end_date' | 'tag' | 'confirm';

interface TelegramWizardState extends TelegramWizardSubmissionState {
    kind: TelegramWizardKind;
    step: TelegramWizardStep;
    source?: string;
    startDate?: string;
    tag?: string;
    endDate?: string;
    dayCount?: number;
    requiresLargeRangeConfirmation?: boolean;
    target?: StorageTargetSnapshot;
    targetSelection?: TelegramTargetSelection | null;
    editing?: boolean;
    processing?: boolean;
    targetProvider?: string;
    targetAccountId?: string | null;
    targetAccountName?: string;
    customFolder?: string;
    includeComments?: boolean;
    commentsMaxPerPost?: number;
    subscriptionId?: string;
    subscriptionTitle?: string;
    subscriptionSource?: string;
}

function buildTelegramDownloadModeKeyboard(locale: TelegramLocale = DEFAULT_LOCALE): Api.ReplyInlineMarkup {
    return new Api.ReplyInlineMarkup({
        rows: [
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.dateMode'), data: Buffer.from('tgd_mode_date') }),
                    new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.tagMode'), data: Buffer.from('tgd_mode_tag') }),
                ],
            }),
            new Api.KeyboardButtonRow({
                buttons: [new Api.KeyboardButtonCallback({ text: t(locale, 'common.cancel'), data: Buffer.from('tgd_cancel') })],
            }),
        ],
    });
}

function buildTelegramDownloadConfirmKeyboard(state: TelegramWizardState, locale: TelegramLocale = DEFAULT_LOCALE): Api.ReplyInlineMarkup {
    return new Api.ReplyInlineMarkup({
        rows: [
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: `${!state.includeComments ? '● ' : ''}${t(locale, 'bot.button.channelOnly')}`, data: Buffer.from('tgd_comments_off') }),
                    new Api.KeyboardButtonCallback({ text: `${state.includeComments ? '● ' : ''}${t(locale, 'bot.button.channelComments')}`, data: Buffer.from('tgd_comments_on') }),
                ],
            }),
            new Api.KeyboardButtonRow({ buttons: [
                new Api.KeyboardButtonCallback({ text: t(locale, 'bot.wizard.editSource'), data: Buffer.from('tgd_edit_source') }),
                new Api.KeyboardButtonCallback({ text: t(locale, state.kind === 'tg_tag' ? 'bot.wizard.editTag' : 'bot.wizard.editDates'), data: Buffer.from('tgd_edit_filter') }),
                new Api.KeyboardButtonCallback({ text: t(locale, 'bot.wizard.editFolder'), data: Buffer.from('tgd_edit_path') }),
            ] }),
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: t(locale, 'common.confirm'), data: Buffer.from('tgd_confirm') }),
                    new Api.KeyboardButtonCallback({ text: t(locale, 'common.cancel'), data: Buffer.from('tgd_cancel') }),
                ],
            }),
        ],
    });
}


function buildTelegramWizardKeyboard(state: TelegramWizardState, locale: TelegramLocale): Api.ReplyInlineMarkup {
    if (state.step === 'mode') return buildTelegramDownloadModeKeyboard(locale);
    if (state.step === 'confirm') return buildTelegramDownloadConfirmKeyboard(state, locale);
    const buttons = state.step === 'path' ? [new Api.KeyboardButtonCallback({
        text: t(locale, 'bot.wizard.defaultFolderButton'), data: Buffer.from('tgd_default_path'),
    })] : [];
    buttons.push(new Api.KeyboardButtonCallback({ text: t(locale, 'common.cancel'), data: Buffer.from('tgd_cancel') }));
    return new Api.ReplyInlineMarkup({ rows: [new Api.KeyboardButtonRow({ buttons })] });
}

async function sendTelegramWizardPrompt(message: Api.Message, userId: number, chatKey: string, state: TelegramWizardState, locale: TelegramLocale): Promise<void> {
    if (telegramWizardStates.get(userId, chatKey)?.value !== state) return;
    const reply = await message.reply({ message: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale), linkPreview: false });
    if (telegramWizardStates.get(userId, chatKey)?.value === state) refreshTelegramWizardState(userId, chatKey, state, (reply as Api.Message).id);
}

const TELEGRAM_INTERACTION_TTL_MS = Math.max(60_000, parseInt(process.env.TELEGRAM_INTERACTION_TTL_MS || '900000', 10) || 900_000);
const TELEGRAM_INTERACTION_MAX_ENTRIES = Math.max(10, parseInt(process.env.TELEGRAM_INTERACTION_MAX_ENTRIES || '1000', 10) || 1_000);
const telegramWizardStates = new TelegramInteractionStore<TelegramWizardState>({
    ttlMs: TELEGRAM_INTERACTION_TTL_MS,
    maxEntries: TELEGRAM_INTERACTION_MAX_ENTRIES,
});


function putTelegramWizardState(
    userId: number,
    chatKey: string,
    state: TelegramWizardState,
    originMessageId?: number,
): void {
    telegramWizardStates.set({
        userId,
        chatKey,
        kind: state.kind,
        step: state.step,
        originMessageId,
        value: state,
    });
}
function refreshTelegramWizardState(
    userId: number,
    chatKey: string,
    state: TelegramWizardState,
    originMessageId?: number,
): void {
    telegramWizardStates.update(userId, chatKey, {
        kind: state.kind,
        step: state.step,
        value: state,
        originMessageId,
    });
}

const pendingSubscriptionCancels = new Map<string, {
    userId: number;
    peerKey: string;
    messageId: number;
    subscriptionId: string;
    page: number;
    expiresAt: number;
}>();
const TELEGRAM_SUBSCRIPTION_CONFIRM_TTL_MS = 2 * 60 * 1000;

const TELEGRAM_HEAVY_COMMANDS = new Set(['/tg_download', '/tg_date', '/tg_tag', '/cleanup_settings']);
const transferControlCommands: Record<string, true> = { '/status': true, '/tasks': true, '/task_pause': true, '/task_resume': true,
    '/task_cancel': true, '/stop_tasks': true, '/stop': true, '/cancel_tasks': true, '/tg_retry': true };
const ingressRejections = new Map<string, { count: number; timer: NodeJS.Timeout }>();

function reportIngressRejection(message: Api.Message, retryAfterSeconds: number): void {
    const key = `${message.chatId}:${message.senderId}`;
    const existing = ingressRejections.get(key);
    if (existing) { existing.count++; return; }
    const entry = { count: 1, timer: setTimeout(() => {
        ingressRejections.delete(key);
        void message.reply({ message: `⏳ 本批有 ${entry.count} 条消息未接收，未进入下载队列。请 ${retryAfterSeconds} 秒后重发；已接收任务继续处理，可使用 /tasks、/task_pause 或 /task_cancel。` })
            .catch(error => console.error('Telegram 批量限流通知失败:', error));
    }, 1500) };
    entry.timer.unref?.();
    ingressRejections.set(key, entry);
}

interface PinFailureState {
    windowStartedAt: number;
    failed: number;
    lockedUntil?: number;
}

const pinFailureState = new Map<number, PinFailureState>();
const TELEGRAM_PIN_FAIL_WINDOW_MS = Math.max(60_000, parseInt(process.env.TELEGRAM_PIN_FAIL_WINDOW_MS || '900000', 10) || 900_000);
const TELEGRAM_PIN_FAIL_MAX = Math.max(3, parseInt(process.env.TELEGRAM_PIN_FAIL_MAX || '5', 10) || 5);
const TELEGRAM_PIN_LOCK_MS = Math.max(60_000, parseInt(process.env.TELEGRAM_PIN_LOCK_MS || '900000', 10) || 900_000);
const TELEGRAM_PIN_REQUIRED_LENGTH = 4;

function getPinLockSeconds(userId: number): number {
    const state = pinFailureState.get(userId);
    if (!state?.lockedUntil) return 0;
    const remaining = state.lockedUntil - Date.now();
    if (remaining <= 0) {
        pinFailureState.delete(userId);
        return 0;
    }
    return Math.ceil(remaining / 1000);
}

function recordPinFailure(userId: number): { locked: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const current = pinFailureState.get(userId);
    const state: PinFailureState = !current || now - current.windowStartedAt >= TELEGRAM_PIN_FAIL_WINDOW_MS
        ? { windowStartedAt: now, failed: 0 }
        : current;
    state.failed += 1;
    if (state.failed >= TELEGRAM_PIN_FAIL_MAX) {
        state.lockedUntil = now + TELEGRAM_PIN_LOCK_MS;
    }
    pinFailureState.set(userId, state);
    return { locked: Boolean(state.lockedUntil && state.lockedUntil > now), retryAfterSeconds: state.lockedUntil ? Math.ceil((state.lockedUntil - now) / 1000) : 0 };
}

function clearPinFailures(userId: number): void {
    pinFailureState.delete(userId);
}


function consumeTelegramRateLimit(userId: number, text: string, hasMedia: boolean): { limited: boolean; retryAfterSeconds: number } {
    const command = text.trim().split(/\s+/, 1)[0].replace(/@\w+$/, '').toLowerCase();
    return ingressLimit.consume(userId, hasMedia ? 'file' : transferControlCommands[command] ? 'control' : 'message',
        !hasMedia && TELEGRAM_HEAVY_COMMANDS.has(command) ? command : undefined);
}

function isCancelInput(text: string): boolean {
    return /^(取消|cancel|\/cancel|отмена|退出|stop)$/i.test(text.trim());
}

function buildTelegramWizardPrompt(state: TelegramWizardState, locale: TelegramLocale = DEFAULT_LOCALE): string {
    const title = state.kind === 'tg_sub_manage'
        ? t(locale, 'bot.wizard.title.subscription')
        : state.kind === 'tg_tag'
            ? t(locale, 'bot.wizard.title.tag')
            : state.kind === 'tg_date'
                ? t(locale, 'bot.wizard.title.date')
                : t(locale, 'bot.wizard.title.download');

    if (state.step === 'mode') {
        return t(locale, 'bot.wizard.mode', { title });
    }

    if (state.step === 'source') {
        return t(locale, 'bot.wizard.source', { title });
    }

    if (state.step === 'path') {
        const scope = state.kind === 'tg_sub_manage'
            ? t(locale, state.subscriptionId ? 'bot.wizard.scope.subscription' : 'bot.wizard.scope.newSubscription')
            : t(locale, 'bot.wizard.scope.download');
        return t(locale, 'bot.wizard.path', { title, source: state.subscriptionSource || state.source, scope });
    }



    if (state.step === 'confirm') {
        const range = state.kind === 'tg_tag'
            ? t(locale, 'bot.wizard.confirmTagRange', { tag: state.tag })
            : t(locale, 'bot.wizard.confirmDateRange', { startDate: state.startDate, endDate: state.endDate });
        const dateRangeLines = state.kind === 'tg_date'
            ? [
                t(locale, 'bot.wizard.confirmDays', { days: state.dayCount || 0 }),
                state.requiresLargeRangeConfirmation ? t(locale, 'bot.wizard.confirmLargeRange') : null,
            ]
            : [];
        return [title, '', t(locale, 'bot.wizard.confirmTitle'), t(locale, 'bot.wizard.confirmSource', { source: state.source }), `🔎 ${range}`,
            ...dateRangeLines,
            t(locale, 'bot.wizard.confirmComments', { value: state.includeComments ? t(locale, 'bot.wizard.confirmCommentsOn', { count: state.commentsMaxPerPost }) : t(locale, 'bot.wizard.confirmCommentsOff') }),
            t(locale, 'bot.wizard.confirmFolder', { folder: state.customFolder || t(locale, 'bot.wizard.folder.defaultValue') }),
            t(locale, 'bot.wizard.confirmStorage', { provider: state.targetProvider === 'local' ? t(locale, 'commands.localStorage') : state.targetProvider ? getProviderDisplayName(state.targetProvider) : t(locale, 'bot.wizard.storage.current'), account: state.targetAccountName || t(locale, 'bot.wizard.storage.currentAccount') }),
            '', t(locale, 'bot.wizard.confirmNote'),
            t(locale, 'bot.wizard.typeCategoryNote'),
            t(locale, 'bot.wizard.imageTypeNote'),
            t(locale, 'bot.wizard.confirmInput')].join('\n');
    }

    if (state.step === 'tag') {
        return t(locale, 'bot.wizard.tag', { title, source: state.subscriptionSource || state.source });
    }

    if (state.step === 'start_date') {
        return t(locale, 'bot.wizard.startDate', { title, source: state.subscriptionSource || state.source });
    }

    return t(locale, 'bot.wizard.endDate', { title, source: state.source, startDate: state.startDate });
}

function isDateOnly(text: string): boolean {
    try {
        parseDateOnlyStrict(text.trim());
        return true;
    } catch {
        return false;
    }
}




async function startTelegramWizard(message: Api.Message, senderId: number, kind: TelegramWizardKind): Promise<void> {
    const locale = await getTelegramUserLocaleOrDefault(senderId);
    const state: TelegramWizardState = { kind, step: kind === 'tg_download' ? 'mode' : 'source' };
    const chatKey = messageChatKey(message, senderId);
    let originMessageId: number | undefined;
    if (kind === 'tg_sub_manage') {
        const rows = await listManageableTelegramSubscriptions(senderId);
        const locale = await getTelegramUserLocaleOrDefault(senderId);
        const reply = await message.reply({ message: buildSubscriptionManagePanel(rows, 0, locale), buttons: buildSubscriptionActionKeyboard(rows, 0, locale) });
        originMessageId = (reply as Api.Message).id;
        putTelegramWizardState(senderId, chatKey, state, originMessageId);
        return;
    }
    const reply = await message.reply({
        message: buildTelegramWizardPrompt(state, locale),
        buttons: buildTelegramWizardKeyboard(state, locale),
    });
    originMessageId = (reply as Api.Message).id;
    putTelegramWizardState(senderId, chatKey, state, originMessageId);
}

async function handleTelegramWizardMessage(message: Api.Message, senderId: number, text: string, callbackMessageId?: number, callbackStep?: TelegramWizardStep): Promise<boolean> {
    const locale = await getTelegramUserLocaleOrDefault(senderId);
    const chatKey = messageChatKey(message, senderId);
    const lookup = telegramWizardStates.lookup(senderId, chatKey);
    if (lookup.status === 'expired') {
        await message.reply({ message: t(locale, 'bot.wizard.expired') });
        return true;
    }
    if (lookup.status === 'missing') return false;
    const state = lookup.record.value;
    if (callbackMessageId !== undefined && (lookup.record.originMessageId !== callbackMessageId || state.step !== callbackStep)) return true;
    const replyToId = message.replyTo instanceof Api.MessageReplyHeader ? message.replyTo.replyToMsgId : undefined;
    if (callbackMessageId === undefined && replyToId && replyToId !== lookup.record.originMessageId) {
        await message.reply({ message: t(locale, 'bot.wizard.callbackExpired') });
        return true;
    }
    if (state.processing || state.submitting || state.createdJobId || state.cancelling || state.cancelled) return true;
    state.processing = true;
    try {

    const input = text.trim();
    if (!input) return true;
    refreshTelegramWizardState(senderId, chatKey, state, lookup.record.originMessageId);
    if (isCancelInput(input)) {
        telegramWizardStates.delete(senderId, chatKey);
        await message.reply({ message: t(locale, 'bot.wizard.cancelled') });
        return true;
    }

    if (state.step === 'mode') {
        const normalizedMode = input.toLowerCase();
        if (['date', '日期', '按日期'].includes(normalizedMode)) {
            state.kind = 'tg_date';
            state.step = 'source';
        } else if (['tag', '标签', '按标签'].includes(normalizedMode)) {
            state.kind = 'tg_tag';
            state.step = 'source';
        } else {
            await message.reply({ message: t(locale, 'bot.wizard.invalidMode') });
            return true;
        }
        await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
        return true;
    }

    if (state.step === 'source') {
        const sourceParts = input.split(/\s+/).filter(Boolean);
        const commentFlag = sourceParts[sourceParts.length - 1]?.toLowerCase();
        if (['comments', '--comments', 'include-comments', '评论', '评论区'].includes(commentFlag)) {
            state.includeComments = true;
            state.commentsMaxPerPost = TELEGRAM_COMMENTS_MAX_PER_POST;
            sourceParts.pop();
        } else if (['no-comments', '--no-comments', 'channel-only', '仅频道'].includes(commentFlag)) {
            state.includeComments = false;
            state.commentsMaxPerPost = TELEGRAM_COMMENTS_MAX_PER_POST;
            sourceParts.pop();
        }
        state.source = sourceParts.join(' ') || input;
        if (state.kind === 'tg_sub_manage') {
            if (/^\d+$/.test(input)) {
                const rows = await listManageableTelegramSubscriptions(senderId);
                const index = parseInt(input, 10) - 1;
                const target = rows[index];
                if (!target) {
                    await message.reply({ message: t(locale, 'bot.wizard.subscriptionIndexInvalid') });
                    return true;
                }
                telegramWizardStates.delete(senderId, chatKey);
                await sendSubscriptionCancelConfirmation(message, senderId, target, 0);
                return true;
            }

            if (!input.startsWith('@') && !/^https?:\/\/t\.me\//i.test(input) && !/^-?\d+$/.test(input)) {
                await message.reply({ message: t(locale, 'bot.wizard.subscriptionInputInvalid') });
                return true;
            }

            try {
                await validateTelegramSourceInput(state.source!, locale);
            } catch {
                await message.reply({ message: t(locale, 'bot.wizard.sourceUnavailable', { source: state.source }) });
                return true;
            }
            state.step = 'path';
            await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
            return true;
        }
        try {
            await validateTelegramSourceInput(state.source!, locale);
        } catch {
            await message.reply({ message: t(locale, 'bot.wizard.sourceUnavailable', { source: state.source }) });
            return true;
        }
        state.step = state.editing ? 'confirm' : state.kind === 'tg_tag' ? 'tag' : 'start_date';
        state.editing = false;
        await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
        return true;
    }

    if (state.step === 'path') {
        const skipPath = /^(跳过|skip|默认|default|无|不用|不指定)$/i.test(input);
        if (skipPath) {
            delete state.customFolder;
        } else {
            try {
                state.customFolder = sanitizeCustomStoragePath(input, locale);
            } catch (error) {
                await message.reply({ message: t(locale, 'bot.wizard.pathInvalid', { error: (error as Error).message }) });
                return true;
            }
        }

        if (state.kind === 'tg_sub_manage') {
            try {
                if (state.subscriptionId) {
                    const sub = await updateTelegramSubscriptionFolder(senderId, state.subscriptionId, state.customFolder || null);
                    if (telegramWizardStates.get(senderId, chatKey)?.value === state) telegramWizardStates.delete(senderId, chatKey);
                    const rowsAfterUpdate = await listManageableTelegramSubscriptions(senderId);
                    await message.reply({
                        message: [
                            sub ? t(locale, 'bot.wizard.subscriptionUpdated', { source: sub.title || sub.source }) : t(locale, 'bot.wizard.subscriptionNotFound'),
                            sub && state.customFolder ? t(locale, 'bot.wizard.subscriptionFolder', { folder: state.customFolder, preview: buildPathPreviewLine(state.customFolder, locale) }) : t(locale, 'bot.wizard.defaultFolder'),
                            '',
                            buildSubscriptionManagePanel(rowsAfterUpdate, 0, locale),
                        ].filter(Boolean).join('\n'),
                        buttons: buildSubscriptionActionKeyboard(rowsAfterUpdate, 0, locale),
                    });
                } else {
                    const sub = await subscribeTelegramChannel(senderId, message.chatId?.toString(), state.source!, state.customFolder);
                    if (telegramWizardStates.get(senderId, chatKey)?.value === state) telegramWizardStates.delete(senderId, chatKey);
                    await message.reply({
                        message: [
                            t(locale, 'bot.wizard.subscribed', { source: sub.title || sub.source }),
                            `📍 ${sub.source}`,
                            state.customFolder ? t(locale, 'bot.wizard.subscriptionFolderLabel', { folder: state.customFolder, preview: buildPathPreviewLine(state.customFolder, locale) }) : t(locale, 'bot.wizard.subscriptionDefaultLabel'),
                            t(locale, 'bot.wizard.subscriptionStart', { messageId: sub.last_message_id || 0 }),
                        ].join('\n'),
                        buttons: new Api.ReplyInlineMarkup({ rows: [new Api.KeyboardButtonRow({ buttons: [
                            new Api.KeyboardButtonCallback({ text: t(locale, 'bot.subscription.backButton'), data: Buffer.from('tsub_page_0') }),
                        ] })] }),
                    });
                }
            } catch (error) {
                await message.reply({ message: t(locale, 'bot.wizard.subscriptionFailed', { error: error instanceof Error ? error.message : String(error) }) });
            }
            return true;
        }

        if (state.kind === 'tg_tag' || state.kind === 'tg_date') {
            if (!state.target) {
                const selectedTarget = await peekTelegramTargetState(chatKey);
                const target = selectedTarget
                    ? storageManager.getTarget(selectedTarget.provider, selectedTarget.accountId)
                    : storageManager.getActiveTarget();
                const accounts = await storageManager.getAccounts();
                state.targetSelection = selectedTarget;
                state.target = target;
                state.targetProvider = target.provider.name;
                state.targetAccountId = target.accountId;
                state.targetAccountName = accounts.find(account => String(account.id) === String(target.accountId || ''))?.name;
            }
            state.includeComments ??= false;
            state.commentsMaxPerPost = TELEGRAM_COMMENTS_MAX_PER_POST;
            state.step = 'confirm';
            state.editing = false;
            await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
            return true;
        }
        return true;

    }



    if (state.step === 'confirm') {
        if (!/^(确认|confirm|yes|y|подтвердить)$/i.test(input) || (callbackMessageId === undefined && replyToId !== lookup.record.originMessageId)) {
            await message.reply({ message: t(locale, 'bot.wizard.confirmInput') });
            return true;
        }
        const confirmationMessageId = lookup.record.originMessageId!;
        let queuedMsg: Api.Message | undefined;
        const editConfirmation = (text: string, buttons: Api.TypeReplyMarkup | undefined = undefined) => client!.editMessage(message.peerId, {
            message: confirmationMessageId, text, buttons, linkPreview: false,
        });
        void submitTelegramWizard(state, {
            submit: async onCreated => {
                await editConfirmation(t(locale, 'bot.wizard.submitting'));
                queuedMsg = await message.reply({ message: t(locale, 'bot.wizard.preparing'), linkPreview: false }) as Api.Message;
                const options = {
                    includeComments: Boolean(state.includeComments), commentsMaxPerPost: state.commentsMaxPerPost || TELEGRAM_COMMENTS_MAX_PER_POST,
                    target: state.target, progressMessageId: queuedMsg.id, locale, onCreated,
                };
                return state.kind === 'tg_tag'
                    ? enqueueTelegramTagDownload(client!, message, senderId, state.source!, state.tag!, state.customFolder, options)
                    : enqueueTelegramDateDownload(client!, message, senderId, state.source!, state.startDate!, state.endDate!, state.customFolder, options);
            },
            onCreated: async jobId => {
                if (telegramWizardStates.get(senderId, chatKey)?.value === state) telegramWizardStates.delete(senderId, chatKey);
                const effects = await Promise.allSettled([
                    consumeConfirmedTelegramTargetState(chatKey, state.targetSelection),
                    editConfirmation([
                        t(locale, 'bot.wizard.submitted', { jobId }),
                        t(locale, 'bot.wizard.confirmStorage', {
                            provider: state.targetProvider === 'local' ? t(locale, 'commands.localStorage') : getProviderDisplayName(state.targetProvider || ''),
                            account: state.targetAccountName || state.targetAccountId?.slice(0, 8) || t(locale, 'commands.localStorage'),
                        }),
                        t(locale, 'bot.wizard.confirmFolder', { folder: state.customFolder || t(locale, 'bot.wizard.folder.defaultValue') }),
                    ].join('\n')),
                    ...(state.customFolder ? [rememberRecentTelegramPathPersistent(chatKey, state.customFolder, locale)] : []),
                ]);
                if (effects.some(result => result.status === 'rejected')) console.warn('Telegram wizard post-creation update failed', { jobId });
            },
            onRejected: async () => {
                if (queuedMsg) await client!.deleteMessages(message.peerId, [queuedMsg.id], { revoke: true }).catch(() => undefined);
                if (telegramWizardStates.get(senderId, chatKey)?.value !== state) return;
                refreshTelegramWizardState(senderId, chatKey, state, confirmationMessageId);
                await editConfirmation(`${t(locale, 'bot.wizard.submitRetry')}\n\n${buildTelegramWizardPrompt(state, locale)}`, buildTelegramDownloadConfirmKeyboard(state, locale));
            },
        }).catch(() => console.warn('Telegram wizard could not restore confirmation'));
        return true;
    }

    if (state.step === 'tag') {
        try {
            state.tag = normalizeHashtag(input, locale);
        } catch {
            await message.reply({ message: t(locale, 'channels.errors.hashtagInvalid') });
            return true;
        }
        state.step = state.editing ? 'confirm' : 'path';
        state.editing = false;
        await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
        return true;
    }

    if (state.step === 'start_date') {
        if (!isDateOnly(input)) {
            await message.reply({ message: t(locale, 'bot.wizard.invalidDate', { example: '2026-06-01' }) });
            return true;
        }
        state.startDate = input;
        state.step = 'end_date';
        await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
        return true;
    }

    if (!isDateOnly(input)) {
        await message.reply({ message: t(locale, 'bot.wizard.invalidDate', { example: '2026-06-27' }) });
        return true;
    }

    let dateRange;
    try {
        dateRange = parseTelegramDateRange(state.startDate!, input);
    } catch (error) {
        await message.reply({ message: `❌ ${error instanceof Error ? error.message : t(locale, 'bot.wizard.invalidRange')}` });
        return true;
    }

    state.endDate = input;
    state.dayCount = dateRange.dayCount;
    state.requiresLargeRangeConfirmation = dateRange.requiresLargeRangeConfirmation;
    state.step = state.editing ? 'confirm' : 'path';
    state.editing = false;
    await sendTelegramWizardPrompt(message, senderId, chatKey, state, locale);
    return true;
    } finally {
        state.processing = false;
    }
}

async function listManageableTelegramSubscriptions(userId: number): Promise<any[]> {
    const rows = await listTelegramSubscriptions(userId, true);
    return rows.filter(isTelegramSubscriptionVisibleInManagement);
}

function buildSubscriptionActionKeyboard(rows: any[], requestedPage = 0, locale: TelegramLocale = DEFAULT_LOCALE, selectedId?: string): Api.ReplyInlineMarkup {
    const page = buildTelegramSubscriptionPage(rows, requestedPage);
    const selected = rows.find(row => String(row.id) === selectedId);
    const actionRows = (selected ? [selected] : page.visibleRows).flatMap((row, localIndex) => [
        ...(!selected ? [new Api.KeyboardButtonRow({
            buttons: [new Api.KeyboardButtonCallback({ text: `${row.enabled ? '✅' : '⏸️'} ${row.title || row.source}`, data: Buffer.from(`tsub_view_${row.id}_${page.page}`) })],
        })] : []),
        ...(selected ? [...[0, 2, 5].map((start, index, starts) => new Api.KeyboardButtonRow({
            buttons: buildSubscriptionOperations(row, locale).slice(start, starts[index + 1]).map(operation => new Api.KeyboardButtonCallback({
                text: operation.label,
                data: Buffer.from(`tsub_${operation.action}_${row.id}_${page.page}`),
            })),
        })),
        new Api.KeyboardButtonRow({
            buttons: [
                new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.editFolder'), data: Buffer.from(`tsub_folder_${row.id}_${page.page}`) }),
                new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.clearFolder'), data: Buffer.from(`tsub_clear_${row.id}_${page.page}`) }),
                new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.unsubscribe'), data: Buffer.from(`tsub_cancel_${row.id}_${page.page}`) }),
            ],
        })] : []),
    ]);
    if (selected) return new Api.ReplyInlineMarkup({ rows: [...actionRows, new Api.KeyboardButtonRow({ buttons: [new Api.KeyboardButtonCallback({ text: t(locale, 'bot.subscription.backToList'), data: Buffer.from(`tsub_page_${page.page}`) })] })] });
    const navigation: Api.TypeKeyboardButton[] = [];
    if (page.page > 0) navigation.push(new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.previous'), data: Buffer.from(`tsub_page_${page.page - 1}`) }));
    navigation.push(new Api.KeyboardButtonCallback({ text: `🔄 ${t(locale, 'common.refresh')}`, data: Buffer.from(`tsub_page_${page.page}`) }));
    if (page.page + 1 < page.totalPages) navigation.push(new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.next'), data: Buffer.from(`tsub_page_${page.page + 1}`) }));
    return new Api.ReplyInlineMarkup({
        rows: [
            ...actionRows,
            new Api.KeyboardButtonRow({
                buttons: [new Api.KeyboardButtonCallback({ text: t(locale, 'bot.button.addSubscription'), data: Buffer.from('tsub_add') })],
            }),
            new Api.KeyboardButtonRow({ buttons: navigation }),
        ],
    });
}

function buildSubscriptionManagePanel(rows: any[], requestedPage = 0, locale: TelegramLocale = DEFAULT_LOCALE, selectedId?: string): string {
    const selected = rows.find(row => String(row.id) === selectedId);
    if (selected) return [t(locale, 'bot.subscription.panelTitle'), '', buildSubscriptionDisplayLines(selected, rows.indexOf(selected), locale)].join('\n');
    return buildSubscriptionManagePanelText(rows, buildTelegramSubscriptionPage(rows, requestedPage), locale);
}

function buildSubscriptionCancelConfirm(target: any, token: string, locale: TelegramLocale = DEFAULT_LOCALE): { text: string; buttons: Api.ReplyInlineMarkup } {
    return {
        text: [
            t(locale, 'bot.subscription.confirmTitle'),
            '',
            `📌 ${target.title || target.source_original || target.source}`,
            t(locale, 'bot.subscription.source', { source: target.source_original || target.source }),
            target.folder_override ? t(locale, 'bot.subscription.folder', { folder: target.folder_override }) : t(locale, 'bot.subscription.defaultFolder'),
            t(locale, 'bot.subscription.position', { messageId: target.last_message_id || 0 }),
            '',
            t(locale, 'bot.subscription.confirmBody'),
        ].join('\n'),
        buttons: new Api.ReplyInlineMarkup({
            rows: [new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: t(locale, 'bot.subscription.confirmButton'), data: Buffer.from(`tsub_confirm_${token}`) }),
                    new Api.KeyboardButtonCallback({ text: t(locale, 'bot.subscription.backButton'), data: Buffer.from(`tsub_back_${token}`) }),
                ],
            })],
        }),
    };
}

async function sendSubscriptionCancelConfirmation(message: Api.Message, userId: number, target: any, page: number): Promise<void> {
    const token = crypto.randomBytes(12).toString('base64url');
    const locale = await getTelegramUserLocaleOrDefault(userId);
    const confirm = buildSubscriptionCancelConfirm(target, token, locale);
    const sent = await message.reply({ message: confirm.text, buttons: confirm.buttons }) as Api.Message;
    const messageId = Number(sent.id);
    pendingSubscriptionCancels.set(token, {
        userId,
        peerKey: telegramSubscriptionPeerKey(sent.peerId || message.peerId),
        messageId,
        subscriptionId: String(target.id),
        page,
        expiresAt: Date.now() + TELEGRAM_SUBSCRIPTION_CONFIRM_TTL_MS,
    });
}

async function editSubscriptionCancelConfirmation(update: Api.UpdateBotCallbackQuery, userId: number, target: any, page: number): Promise<void> {
    const token = crypto.randomBytes(12).toString('base64url');
    pendingSubscriptionCancels.set(token, {
        userId,
        peerKey: telegramSubscriptionPeerKey(update.peer),
        messageId: Number(update.msgId),
        subscriptionId: String(target.id),
        page,
        expiresAt: Date.now() + TELEGRAM_SUBSCRIPTION_CONFIRM_TTL_MS,
    });
    const locale = await getTelegramUserLocaleOrDefault(userId);
    const confirm = buildSubscriptionCancelConfirm(target, token, locale);
    await client!.editMessage(update.peer, { message: Number(update.msgId), text: confirm.text, buttons: confirm.buttons });
}

function getPendingSubscriptionCancel(update: Api.UpdateBotCallbackQuery, token: string, userId: number) {
    const pending = pendingSubscriptionCancels.get(token);
    if (!pending) return null;
    if (pending.expiresAt < Date.now()) {
        pendingSubscriptionCancels.delete(token);
        return null;
    }
    if (pending.userId !== userId || pending.peerKey !== telegramSubscriptionPeerKey(update.peer) || pending.messageId !== Number(update.msgId)) return null;
    return pending;
}

// Generate Password Keyboard
function generatePasswordKeyboard(currentLength: number, locale: TelegramLocale = DEFAULT_LOCALE): Api.ReplyInlineMarkup {
    const display = '●'.repeat(currentLength) + '-'.repeat(Math.max(0, 4 - currentLength));
    const displayWithSpaces = display.split('').join(' ');

    return new Api.ReplyInlineMarkup({
        rows: [
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: `🔒  ${displayWithSpaces}`, data: Buffer.from('pwd_display') })
                ]
            }),
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: '1', data: Buffer.from('pwd_1') }),
                    new Api.KeyboardButtonCallback({ text: '2', data: Buffer.from('pwd_2') }),
                    new Api.KeyboardButtonCallback({ text: '3', data: Buffer.from('pwd_3') }),
                ]
            }),
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: '4', data: Buffer.from('pwd_4') }),
                    new Api.KeyboardButtonCallback({ text: '5', data: Buffer.from('pwd_5') }),
                    new Api.KeyboardButtonCallback({ text: '6', data: Buffer.from('pwd_6') }),
                ]
            }),
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: '7', data: Buffer.from('pwd_7') }),
                    new Api.KeyboardButtonCallback({ text: '8', data: Buffer.from('pwd_8') }),
                    new Api.KeyboardButtonCallback({ text: '9', data: Buffer.from('pwd_9') }),
                ]
            }),
            new Api.KeyboardButtonRow({
                buttons: [
                    new Api.KeyboardButtonCallback({ text: t(locale, 'keyboard.cancel'), data: Buffer.from('pwd_clear') }),
                    new Api.KeyboardButtonCallback({ text: '0', data: Buffer.from('pwd_0') }),
                    new Api.KeyboardButtonCallback({ text: '⌫', data: Buffer.from('pwd_backspace') }),
                ]
            }),
        ],
    });
}



export function canTelegramUserAuthenticate(userId: number, allowedUsers: number[]): boolean {
    return allowedUsers.length > 0 && allowedUsers.includes(userId);
}

export function languageKeyboard(locale: TelegramLocale = DEFAULT_LOCALE): Api.ReplyInlineMarkup {
    return new Api.ReplyInlineMarkup({ rows: [new Api.KeyboardButtonRow({ buttons: [
        new Api.KeyboardButtonCallback({ text: t(locale, 'language.chinese'), data: Buffer.from('lang_zh-CN') }),
        new Api.KeyboardButtonCallback({ text: t(locale, 'language.english'), data: Buffer.from('lang_en') }),
        new Api.KeyboardButtonCallback({ text: t(locale, 'language.russian'), data: Buffer.from('lang_ru') }),
    ] })] });
}

function languagePanel(locale: TelegramLocale): string {
    return [t(locale, 'language.title'), '', t(locale, 'language.current', { language: TELEGRAM_LOCALES[locale].nativeName }), t(locale, 'language.hint')].join('\n');
}

async function renderStartAfterLocale(update: Api.UpdateBotCallbackQuery, userId: number, locale: TelegramLocale): Promise<void> {
    const authenticated = await isAuthenticatedAsync(userId);
    const privateChat = callbackChatKey(update, userId) === String(userId);
    await client!.editMessage(update.peer, {
        message: Number(update.msgId),
        text: authenticated ? t(locale, 'auth.welcomeBack') : t(locale, privateChat ? 'auth.startPrompt' : 'auth.privateChat'),
        buttons: authenticated || !privateChat ? undefined : generatePasswordKeyboard(0, locale),
    });
}

async function handleLanguageSelection(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    const userId = update.userId.toJSNumber();
    const locale: TelegramLocale = data === 'lang_en' ? 'en' : data === 'lang_ru' ? 'ru' : 'zh-CN';
    await getTelegramUserLocale(userId);
    await setTelegramUserLocale(userId, locale);
    await renderStartAfterLocale(update, userId, locale);
    await client!.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'language.changed') }));
}

async function handlePasswordCallback(update: Api.UpdateBotCallbackQuery): Promise<void> {
    if (!client) return;

    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    const data = Buffer.from(update.data || []).toString('utf-8');

    if (!data.startsWith('pwd_')) return;
    if (callbackChatKey(update, userId) !== String(userId)) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.privateChat'), alert: true }));
        return;
    }

    const lockSeconds = getPinLockSeconds(userId);
    if (lockSeconds > 0) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: t(locale, 'bot.auth.pinLocked', { seconds: lockSeconds }),
            alert: true,
        }));
        return;
    }

    let state = passwordInputState.get(userId);
    if (!state) {
        state = { password: '' };
        passwordInputState.set(userId, state);
    }

    try {
        if (data === 'pwd_display') {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
            return;
        }

        if (data === 'pwd_backspace') {
            state.password = state.password.slice(0, -1);
        } else if (data === 'pwd_clear') {
            state.password = '';
            passwordInputState.delete(userId);
            await client.editMessage(update.peer, {
                message: update.msgId,
                text: t(locale, 'auth.cancelled'),
            });
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
            return;
        } else {
            const digit = data.replace('pwd_', '');
            if (/^[0-9]$/.test(digit)) {
                state.password = (state.password + digit).slice(0, TELEGRAM_PIN_REQUIRED_LENGTH);

                if (state.password.length >= TELEGRAM_PIN_REQUIRED_LENGTH) {
                    const pinOk = await verifyTelegramPin(state.password);
                    if (!pinOk) {
                        state.password = '';
                        const failure = recordPinFailure(userId);
                        const text = failure.locked
                            ? t(locale, 'bot.auth.pinLockedBody', { seconds: failure.retryAfterSeconds })
                            : t(locale, 'auth.wrong');
                        await client.editMessage(update.peer, {
                            message: update.msgId,
                            text,
                            buttons: generatePasswordKeyboard(0, locale),
                        });
                        await client.invoke(new Api.messages.SetBotCallbackAnswer({
                            queryId: update.queryId,
                            message: t(locale, failure.locked ? 'bot.auth.pinLockedShort' : 'bot.auth.pinWrongShort'),
                            alert: failure.locked,
                        }));
                        return;
                    }

                    const allowedUsers = await getConfiguredTelegramAllowedUsers();
                    const firstLogin = !allowedUsers.length && shouldAutoAllowFirstTelegramUser(allowedUsers, await countAuthenticatedTelegramUsers());
                    if (!firstLogin && !canTelegramUserAuthenticate(userId, allowedUsers)) {
                        state.password = '';
                        const locale = await getTelegramUserLocaleOrDefault(userId);
                        await client.editMessage(update.peer, {
                            message: update.msgId,
                            text: t(locale, 'bot.auth.notAllowed'),
                            buttons: generatePasswordKeyboard(0, locale),
                        });
                        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.auth.notAllowedShort'), alert: true }));
                        return;
                    }
                    passwordInputState.delete(userId);

                    if (await is2FAEnabled()) {
                        userStates.set(userId, {
                            state: TelegramUserState.WAITING_2FA_LOGIN,
                            promptMessageId: update.msgId
                        });
                        await client.editMessage(update.peer, {
                            message: update.msgId,
                            text: t(locale, 'auth.twoFactorPrompt'),
                        });
                        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.twoFactorToast') }));
                        return;
                    }

                    if (!(await persistAuthenticatedUser(userId))) {
                        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.auth.notAllowedShort'), alert: true }));
                        return;
                    }
                    clearPinFailures(userId);
                    await client.editMessage(update.peer, {
                        message: update.msgId,
                        text: buildAuthSuccess(locale),
                        buttons: undefined,
                    });
                    await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.success') }));
                    return;
                }
            }
        }

        await client.editMessage(update.peer, {
            message: update.msgId,
            text: t(locale, 'auth.inputPrompt'),
            buttons: generatePasswordKeyboard(state.password.length, locale),
        });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
    } catch (error) {
        console.error('🤖 处理密码回调失败:', error);
        try {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
        } catch (e) { /* ignore */ }
    }
}

// Handle Cleanup Button Callback
async function handleCleanupButtonCallback(update: Api.UpdateBotCallbackQuery, cleanupId: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.required'), alert: true }));
        return;
    }

    try {
        const result = await handleCleanupCallback(cleanupId);

        // 更新原消息显示清理结果
        try {
            await client.editMessage(update.peer, {
                message: update.msgId,
                text: result.message,
            });
        } catch (e) {
            console.error('🤖 更新清理结果消息失败:', e);
        }

        // 发送回调应答
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: result.success ? t(locale, 'bot.callback.cleanupSuccess') : t(locale, 'bot.callback.cleanupFailed')
        }));
    } catch (error) {
        console.error('🤖 处理清理回调失败:', error);
        try {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({
                queryId: update.queryId,
                message: t(locale, 'bot.callback.cleanupFailed')
            }));
        } catch (e) { /* ignore */ }
    }
}

async function handleUploadReceiptCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.required'), alert: true }));
        return;
    }
    const match = data.match(/^receipt_(retry|failures)_([A-Za-z0-9_-]+)$/);
    if (!match) return;
    const [, action, taskId] = match;
    const receipt = await getTaskReceipt(taskId, userId);
    const chatId = receipt?.chatId || resolveTaskChatIdForControl(taskId);
    const callbackChatId = callbackChatKey(update, userId);
    if (!chatId || callbackChatId !== messageChatKey(({ chatId } as unknown) as Api.Message, userId) || (!receipt && !canControlTask(taskId, chatId, userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.taskCardInvalid'), alert: true }));
        return;
    }
    if (action === 'retry') {
        const result = await retryFailedDownloadTasks(50, taskId, chatId, userId);
        await refreshSilentProgress(client, update.peer, userId);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: result.retried > 0 ? t(locale, 'bot.callback.retryCount', { count: result.retried }) : t(locale, 'bot.callback.noRetry') }));
        return;
    }
    const details = receipt ? await taskReceiptFailures(receipt) : listFailedDownloadTaskDetails(taskId, chatId, userId, locale);
    await client.sendMessage(update.peer, { message: [t(locale, 'bot.callback.failureDetailsTitle'), '', ...(details.length ? details.slice(0, 30).map(item => `• ${item}`) : [t(locale, 'bot.callback.failureDetailsEmpty')])].join('\n') });
    await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.failureDetailsSent') }));
}

async function handleTaskQueueCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: t(locale, 'auth.required'),
            alert: true,
        }));
        return;
    }

    const match = data.match(/^tq_(pause|resume|cancel)_(.+)$/);
    if (!match) return;
    const [, action, taskId] = match;
    const controlChatId = resolveTaskChatIdForControl(taskId);
    const callbackChatId = (() => {
        const peer: any = update.peer as any;
        const value = peer?.userId || peer?.chatId || peer?.channelId;
        if (value && typeof value.toString === 'function') return value.toString().replace(/^-100/, '').replace(/^-/, '');
        return String(value || '');
    })();
    const canonicalControlChatId = String(controlChatId || '').replace(/^-100/, '').replace(/^-/, '');
    if (!controlChatId || callbackChatId !== canonicalControlChatId || !canControlTask(taskId, controlChatId, userId)) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: t(locale, 'bot.callback.taskUnavailable'),
            alert: true,
        }));
        return;
    }
    try {
        const jobIds = getTaskControlJobIds(taskId, controlChatId, userId);
        if (jobIds.length > 0) {
            // Old session cards may cover channel jobs without any ordinary queue
            // groups. Route them through persisted-job controls and confirmation.
            registerProgressCard(controlChatId, Number(update.msgId), userId);
            const actionCode = action === 'pause' ? 'p' : action === 'resume' ? 'r' : 'x';
            const callback = jobIds.length === 1
                ? `tc_a_${actionCode}_c_${jobIds[0].slice(0, 12)}_0`
                : 'tc_l_0';
            await handleTaskCenterCallback(client, update, callback);
            return;
        }
        if (action === 'pause') {
            const result = pauseDownloadTasks(taskId);
            await refreshSilentProgress(client, update.peer, userId);
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: result.total > 0 ? t(locale, 'bot.callback.queuePaused') : t(locale, 'bot.callback.noPausableTasks') }));
            return;
        }
        if (action === 'resume') {
            const result = resumeDownloadTasks(taskId);
            await refreshSilentProgress(client, update.peer, userId);
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: result.total > 0 ? t(locale, 'bot.callback.queueResumed') : t(locale, 'bot.callback.noWaitingTasks') }));
            return;
        }
        await cancelSilentTask(client, update.peer, taskId, update.msgId, userId);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.backgroundCancelled'), alert: true }));
    } catch (error) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: t(locale, 'bot.callback.operationFailed', { error: (error as Error).message }),
            alert: true,
        }));
    }
}

async function handleTelegramFileSelectionCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.required'), alert: true }));
        return;
    }
    const match = data.match(/^tgfs_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([a-z-]+)$/i);
    const action = match?.[2];
    const fileType = TELEGRAM_BATCH_FILE_TYPES.find(value => value === action);
    if (!match || (action !== 'all' && action !== 'confirm' && !fileType)) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'channelCard.selectionExpired'), alert: true }));
        return;
    }
    try {
        const updated = await updateTelegramJobFileSelection(userId, match[1], callbackChatKey(update, userId), Number(update.msgId), (fileType || action) as TelegramBatchFileType | 'all' | 'confirm');
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: updated ? t(locale, action === 'confirm' ? 'channelCard.selectionStarted' : 'channelCard.selectionUpdated')
                : t(locale, 'channelCard.selectionExpired'),
            alert: !updated,
        }));
        if (updated) await syncTelegramChannelCards(client);
    } catch (error) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId,
            message: t(locale, 'bot.callback.operationFailed', { error: error instanceof Error ? error.message : String(error) }), alert: true }));
    }
}

async function handleTelegramDownloadModeCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.required'), alert: true }));
        return;
    }
    const chatKey = callbackChatKey(update, userId);
    const action = data.replace(/^tgd_/, '');
    const validation = telegramWizardStates.validateCallback({
        userId,
        chatKey,
        messageId: Number(update.msgId),
        action,
        allowedActions: ['cancel', 'mode_date', 'mode_tag', 'comments_on', 'comments_off', 'confirm', 'edit_source', 'edit_filter', 'edit_path', 'default_path'],
    });
    if (!validation.ok) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.callbackExpired'), alert: true }));
        return;
    }
    const record = telegramWizardStates.get(userId, chatKey)!;
    const state = record.value;
    if (state.cancelling || state.cancelled) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.cancelled') }));
        return;
    }
    if (state.processing || state.submitting || state.createdJobId) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.submitting') }));
        return;
    }
    const expectedStep = action.startsWith('mode_') ? 'mode' : action === 'default_path' ? 'path' : 'confirm';
    if (action !== 'cancel' && state.step !== expectedStep) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.callbackExpired'), alert: true }));
        return;
    }
    if (action === 'confirm' || action === 'default_path') {
        const [prompt] = await client.getMessages(update.peer, { ids: [update.msgId] });
        if (!prompt) {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.callbackExpired'), alert: true }));
            return;
        }
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
        const input = action === 'confirm' ? 'confirm' : 'skip';
        await handleTelegramWizardMessage(prompt, userId, input, Number(update.msgId), expectedStep);
        return;
    }
    if (action.startsWith('edit_')) {
        state.editing = true;
        state.step = action === 'edit_source' ? 'source' : action === 'edit_path' ? 'path' : state.kind === 'tg_tag' ? 'tag' : 'start_date';
        refreshTelegramWizardState(userId, chatKey, state, record.originMessageId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale), linkPreview: false });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
        return;
    }
    if (data === 'tgd_cancel') {
        try {
            await cancelTelegramWizard(state, {
                updateCard: () => client!.editMessage(update.peer, { message: Number(update.msgId), text: t(locale, 'bot.wizard.downloadCancelled'), buttons: undefined }),
                clearDraft: () => {
                    if (telegramWizardStates.get(userId, chatKey)?.value === state) telegramWizardStates.delete(userId, chatKey);
                },
            });
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.cancelled') }));
        } catch (error) {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.operationFailed', { error: error instanceof Error ? error.message : String(error) }), alert: true }));
        }
        return;
    }
    if (data === 'tgd_mode_date') {
        state.kind = 'tg_date';
        state.step = 'source';
        putTelegramWizardState(userId, chatKey, state, record.originMessageId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.modeDate') }));
        return;
    }
    if (data === 'tgd_mode_tag') {
        state.kind = 'tg_tag';
        state.step = 'source';
        putTelegramWizardState(userId, chatKey, state, record.originMessageId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.wizard.modeTag') }));
        return;
    }
    if (data === 'tgd_comments_on' || data === 'tgd_comments_off') {
        state.includeComments = data === 'tgd_comments_on';
        state.commentsMaxPerPost = TELEGRAM_COMMENTS_MAX_PER_POST;
        state.step = 'confirm';
        putTelegramWizardState(userId, chatKey, state, record.originMessageId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramDownloadConfirmKeyboard(state, locale), linkPreview: false });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({
            queryId: update.queryId,
            message: t(locale, state.includeComments ? 'bot.wizard.commentsOn' : 'bot.wizard.commentsOff'),
        }));
    }
}

async function handleTelegramSubscriptionCallback(update: Api.UpdateBotCallbackQuery, data: string): Promise<void> {
    if (!client) return;
    const userId = update.userId.toJSNumber();
    const locale = await getTelegramUserLocaleOrDefault(userId);
    if (!(await isAuthenticatedAsync(userId))) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'auth.required'), alert: true }));
        return;
    }
    const parsed = parseTelegramSubscriptionCallback(data);
    if (data === 'tsub_add') {
        const state: TelegramWizardState = { kind: 'tg_sub_manage', step: 'source' };
        putTelegramWizardState(userId, callbackChatKey(update, userId), state, Number(update.msgId));
        await client.editMessage(update.peer, {
            message: update.msgId,
            text: buildTelegramWizardPrompt(state, locale),
            buttons: buildTelegramWizardKeyboard(state, locale),
        });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.sendChannel') }));
        return;
    }
    if (!parsed) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionInvalid'), alert: true }));
        return;
    }
    const rows = await listManageableTelegramSubscriptions(userId);

    if (parsed.kind === 'page') {
        const page = buildTelegramSubscriptionPage(rows, parsed.page);
        await client.editMessage(update.peer, {
            message: update.msgId,
            text: buildSubscriptionManagePanel(rows, page.page, await getTelegramUserLocaleOrDefault(userId)),
            buttons: buildSubscriptionActionKeyboard(rows, page.page, await getTelegramUserLocaleOrDefault(userId)),
        });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionRefreshed') }));
        return;
    }

    if (parsed.kind === 'confirm' || parsed.kind === 'back') {
        const pending = getPendingSubscriptionCancel(update, parsed.token, userId);
        if (!pending) {
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionConfirmInvalid'), alert: true }));
            return;
        }
        pendingSubscriptionCancels.delete(parsed.token);
        if (parsed.kind === 'confirm') {
            const target = rows.find(row => String(row.id) === pending.subscriptionId);
            const sub = target ? await unsubscribeTelegramChannel(userId, pending.subscriptionId) : null;
            const rowsAfterCancel = await listManageableTelegramSubscriptions(userId);
            const page = buildTelegramSubscriptionPage(rowsAfterCancel, pending.page);
            await client.editMessage(update.peer, {
                message: update.msgId,
                text: [
                    sub ? `${t(locale, 'bot.callback.subscriptionCancelled')} ${sub.title || sub.source}` : t(locale, 'bot.callback.subscriptionMissing'),
                    '',
                    buildSubscriptionManagePanel(rowsAfterCancel, page.page, locale),
                ].join('\n'),
                buttons: buildSubscriptionActionKeyboard(rowsAfterCancel, page.page, locale),
            });
            await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: sub ? t(locale, 'bot.callback.subscriptionCancelled') : t(locale, 'bot.callback.subscriptionMissing'), alert: true }));
            return;
        }
        const page = buildTelegramSubscriptionPage(rows, pending.page);
        await client.editMessage(update.peer, {
            message: update.msgId,
            text: buildSubscriptionManagePanel(rows, page.page, await getTelegramUserLocaleOrDefault(userId)),
            buttons: buildSubscriptionActionKeyboard(rows, page.page, await getTelegramUserLocaleOrDefault(userId)),
        });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionBack') }));
        return;
    }

    if (parsed.kind !== 'action') {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionInvalid'), alert: true }));
        return;
    }

    const target = rows.find(row => String(row.id) === parsed.id);
    if (!target) {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.subscriptionMissing'), alert: true }));
        return;
    }

    if (parsed.action === 'sync') {
        await requestTelegramSubscriptionSync(userId, parsed.id);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.syncRequested') }));
        return;
    }
    if (parsed.action === 'pause' || parsed.action === 'resume') {
        await setTelegramSubscriptionEnabled(userId, parsed.id, parsed.action === 'resume');
        const refreshed = await listManageableTelegramSubscriptions(userId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildSubscriptionManagePanel(refreshed, parsed.page, locale, parsed.id), buttons: buildSubscriptionActionKeyboard(refreshed, parsed.page, locale, parsed.id) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: parsed.action === 'resume' ? t(locale, 'bot.callback.subscriptionResumed') : t(locale, 'bot.callback.subscriptionPaused') }));
        return;
    }
    if (parsed.action === 'from_now') {
        await setTelegramSubscriptionFromNow(userId, parsed.id);
        const refreshed = await listManageableTelegramSubscriptions(userId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildSubscriptionManagePanel(refreshed, parsed.page, locale, parsed.id), buttons: buildSubscriptionActionKeyboard(refreshed, parsed.page, locale, parsed.id) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.cursorUpdated') }));
        return;
    }
    if (parsed.action === 'target') {
        const current = target.target_mode === 'fixed';
        await updateTelegramSubscriptionTarget(userId, parsed.id, current
            ? { mode: 'follow_global' }
            : { mode: 'fixed', provider: storageManager.getActiveTarget().provider.name, accountId: storageManager.getActiveTarget().accountId });
        const refreshed = await listManageableTelegramSubscriptions(userId);
        await client.editMessage(update.peer, { message: update.msgId, text: buildSubscriptionManagePanel(refreshed, parsed.page, locale, parsed.id), buttons: buildSubscriptionActionKeyboard(refreshed, parsed.page, locale, parsed.id) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: current ? t(locale, 'bot.callback.followGlobal') : t(locale, 'bot.callback.fixedTarget') }));
        return;
    }
    if (parsed.action === 'result') {
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: buildSubscriptionResultSummary(target.last_result, locale), alert: true }));
        return;
    }
    if (parsed.action === 'retry') {
        const failed = await query(`SELECT id FROM telegram_background_jobs WHERE kind = 'subscription_sync' AND params->>'subscriptionId' = $1 AND status IN ('failed','completed_with_errors') ORDER BY updated_at DESC LIMIT 1`, [String(target.id)]);
        const retried = failed.rows[0] ? await retryTelegramBackgroundJob(userId, String(failed.rows[0].id), target.chat_id?.toString()) : null;
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: retried ? t(locale, 'bot.callback.retryLatest') : t(locale, 'bot.callback.noRetry') }));
        return;
    }
    if (parsed.action === 'backfill') {
        const state: TelegramWizardState = { kind: 'tg_date', step: 'start_date', source: target.source };
        const sent = await client.sendMessage(update.peer, { message: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale) });
        putTelegramWizardState(userId, callbackChatKey(update, userId), state, sent.id);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.enterBackfillDate') }));
        return;
    }

    if (parsed.action === 'view') {
        await client.editMessage(update.peer, { message: update.msgId, text: buildSubscriptionManagePanel(rows, parsed.page, locale, parsed.id), buttons: buildSubscriptionActionKeyboard(rows, parsed.page, locale, parsed.id) });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId }));
        return;
    }

    if (parsed.action === 'folder') {
        const state: TelegramWizardState = {
            kind: 'tg_sub_manage',
            step: 'path',
            source: target.source,
            subscriptionId: target.id,
            subscriptionTitle: target.title,
            subscriptionSource: target.source,
        };
        const sent = await client.sendMessage(update.peer, { message: buildTelegramWizardPrompt(state, locale), buttons: buildTelegramWizardKeyboard(state, locale) });
        putTelegramWizardState(userId, callbackChatKey(update, userId), state, sent.id);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.sendFolder') }));
        return;
    }

    if (parsed.action === 'clear') {
        await updateTelegramSubscriptionFolder(userId, parsed.id, null);
        const rowsAfterClear = await listManageableTelegramSubscriptions(userId);
        const page = buildTelegramSubscriptionPage(rowsAfterClear, parsed.page);
        await client.editMessage(update.peer, {
            message: update.msgId,
            text: buildSubscriptionManagePanel(rowsAfterClear, page.page, locale, parsed.id),
            buttons: buildSubscriptionActionKeyboard(rowsAfterClear, page.page, locale, parsed.id),
        });
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.folderCleared') }));
        return;
    }

    if (parsed.action === 'cancel') {
        await editSubscriptionCancelConfirmation(update, userId, target, parsed.page);
        await client.invoke(new Api.messages.SetBotCallbackAnswer({ queryId: update.queryId, message: t(locale, 'bot.callback.confirmUnsubscribe') }));
    }
}

async function initTelegramBotInternal(credentialsOverride?: TelegramBotCredentials): Promise<void> {
    const effective = credentialsOverride ? null : await getEffectiveTelegramBotConfig();
    const credentials = credentialsOverride || effective?.credentials || null;
    const apiId = credentials?.apiId || 0;
    const apiHash = credentials?.apiHash || '';
    const botToken = credentials?.botToken || '';

    if (!credentials || (!credentialsOverride && effective && !effective.enabled)) {
        botDownloadRuntime.unavailable(false, new Error('BOT_NOT_CONFIGURED'));
        resetTelegramBotStatus(false);
        console.log('⚠️ Telegram Bot 未配置或已停用');
        return;
    }
    markTelegramBotStarting();
    const startedAt = Date.now();
    let stage = 'construct';
    botDiagnostic('startup', startedAt, 'begin');

    // Bot session is intentionally not read here. TELEGRAM_SESSION_FILE is a
    // legacy/operational setting; fresh token startup prevents stale DC sessions.
    const configuredStartupTimeoutMs = Number.parseInt(process.env.TELEGRAM_BOT_STARTUP_TIMEOUT_MS || '', 10);
    const startupTimeoutMs = Number.isFinite(configuredStartupTimeoutMs) && configuredStartupTimeoutMs >= 5_000
        ? Math.min(configuredStartupTimeoutMs, 120_000)
        : 30_000;
    console.log(`🤖 Telegram Bot 应用级启动超时: ${startupTimeoutMs}ms`);

    try {
        console.log('🤖 Telegram Bot 正在同步存储配置...');
        await storageManager.init();
        const provider = storageManager.getProvider();
        console.log(`🤖 Telegram Bot 当前存储提供商: ${provider.name}`);
    } catch (e) {
        console.error('🤖 Telegram Bot 同步存储配置失败:', e);
    }

    try {
        const attemptClient = ownBotTransport(new TelegramClient(new StringSession(''), apiId, apiHash, {
            connectionRetries: 1,
            reconnectRetries: 0,
            retryDelay: 1000,
            autoReconnect: false,
            useWSS: false,
            deviceModel: 'TG Vault Bot',
            systemVersion: '1.0.0',
            appVersion: '1.0.0',
            floodSleepThreshold: 0,
        }), { onMainConnectionLost: error => {
            if (client !== attemptClient || botSupervisor.busy) return;
            markTelegramBotError('reconnecting', error.message, '等待 Bot-only 重试');
            scheduleBotRetry(error);
        } });

        botSupervisor.own(attemptClient);
        client = attemptClient;
        botDownloadRuntime.register(attemptClient, crypto.createHash('sha256').update(`${apiId}:${apiHash}:${botToken}`).digest('hex'));
        console.log('🤖 Telegram Bot 正在启动...');
        stage = 'authorize';
        await botSupervisor.operation(() => attemptClient.start({ botAuthToken: botToken }), startupTimeoutMs);
        botDiagnostic(stage, startedAt, 'ok');
        stage = 'initialize';
        await botSupervisor.operation(() => attemptClient.getMe(), 10_000);

        console.log('🤖 Telegram Bot 已连接!');

        try {
            await loadAuthenticatedUsers();
        } catch (e) {
            console.error('🤖 加载 Telegram 认证用户失败:', e);
        }

        // Keep command registration out of the critical readiness path and do
        // it only when this Bot identity or the menu content changes.
        try {
            const menuLocales: Array<{ locale: TelegramLocale; langCode: string }> = [
                { locale: DEFAULT_LOCALE, langCode: '' },
                { locale: 'zh-CN', langCode: 'zh' },
                { locale: 'en', langCode: 'en' },
                { locale: 'ru', langCode: 'ru' },
            ];
            // Include a registration schema version so upgrades re-register
            // menus even when descriptions are unchanged; otherwise a stale
            // menu (e.g. English default from an older release) persists
            // because the fingerprint still matches.
            const commandMenuFingerprint = crypto.createHash('sha256').update(JSON.stringify({
                registrationVersion: 2,
                tokenOwner: botToken.split(':', 1)[0],
                menus: menuLocales.map(({ locale, langCode }) => ({ langCode, commands: buildBotCommandMenu(locale) })),
            })).digest('hex');
            const savedFingerprint = await getSetting<string>(TELEGRAM_BOT_COMMAND_MENU_FINGERPRINT_SETTING, '');
            if (savedFingerprint !== commandMenuFingerprint) {
                for (const { locale, langCode } of menuLocales) {
                    const commands = buildBotCommandMenu(locale).map(command => new Api.BotCommand(command));
                    await botSupervisor.operation(() => attemptClient.invoke(new Api.bots.SetBotCommands({
                        scope: new Api.BotCommandScopeDefault(), langCode, commands,
                    })), 10_000);
                }
                await setSetting(TELEGRAM_BOT_COMMAND_MENU_FINGERPRINT_SETTING, commandMenuFingerprint);
                console.log('🤖 Bot 命令菜单已更新');
            } else {
                console.log('🤖 Bot 命令菜单未变化，跳过重复注册');
            }
        } catch (error) {
            // A deadline is not cancellation. Do not publish ready with an
            // unsettled menu RPC or ignore server flood/auth instructions.
            throw error;
        }

        try {
            const { current: fileConcurrency } = await loadFileDownloadConcurrencySetting();
            console.log(`🤖 Telegram 文件级并发: ${fileConcurrency}`);
        } catch (e) {
            console.warn('🤖 读取文件级并发设置失败，使用环境变量默认值:', e);
        }

        // 后台任务由应用级编排显式启动；Bot 凭证绑定只安装交互处理器，
        // 避免仅保存凭证就触发订阅扫描、任务恢复或主动消息。

        // Handle Messages
        attemptClient.addEventHandler(async (event: NewMessageEvent) => {
            if (!isCurrentBotClient(attemptClient) || getTelegramBotStatus().status !== 'ready') return;
            const client: TelegramClient = attemptClient;

            try {
                const message = event.message;
                if (message.out) return; // 忽略 Bot 自己发送的消息，防止递归响应

                if (!message.text && !message.media) return;

                const senderId = message.senderId?.toJSNumber();
                if (!senderId) return;
                const messageLocale = await getTelegramUserLocaleOrDefault(senderId);

                // 忽略过旧的消息，防止 Bot 重启时重复处理 pending updates
                const messageAge = Date.now() / 1000 - message.date;
                if (messageAge > 300) { // 超过 5 分钟的消息直接跳过
                    console.log(`🤖 跳过过旧消息 (${Math.round(messageAge)}s ago, id=${message.id})`);
                    return;
                }

                let text = message.text || '';
                text = normalizeBotCommandText(text);
                const chatId = message.chatId;

                if (!chatId) return;

                const rateLimit = consumeTelegramRateLimit(senderId, text, Boolean(message.media));
                if (rateLimit.limited) {
                    reportIngressRejection(message, rateLimit.retryAfterSeconds);
                    return;
                }

                // 只记录已注册的命令名，普通消息、登录验证码和文件说明不能进入日志。
                const commandName = text.startsWith('/') ? findBotCommand(text)?.command ?? 'unknown' : 'text';
                console.log(`🤖 Received Telegram message from ${senderId}: command=${commandName} messageId=${message.id}`);

                const privateChat = chatId.toString() === String(senderId);
                if (!privateChat && (text === '/setup_2fa' || text === '/setup-2fa' ||
                    (text === '/start' && !(await isAuthenticatedAsync(senderId))))) {
                    await message.reply({ message: t(messageLocale, 'auth.privateChat') });
                    return;
                }

                // 验证码只在私聊中处理，并优先于其他等待文本输入的向导。
                const userState = privateChat ? userStates.get(senderId) : undefined;
                if (userState && (userState.state === TelegramUserState.WAITING_2FA_SETUP || userState.state === TelegramUserState.WAITING_2FA_LOGIN)) {
                    const code = text.replace(/[\s-]/g, '');
                    if (/^\d{6}$/.test(code)) {
                        const setup = userState.state === TelegramUserState.WAITING_2FA_SETUP;
                        const messages = [message.id];
                        try {
                            const seconds = getPinLockSeconds(senderId);
                            if (seconds > 0) {
                                await message.reply({ message: t(messageLocale, 'bot.auth.rateLimited', { seconds }) });
                                return;
                            }
                            if (setup && !(await isAuthenticatedAsync(senderId))) {
                                userStates.delete(senderId);
                                await message.reply({ message: t(messageLocale, 'auth.required') });
                                return;
                            }
                            const result = setup
                                ? await activate2FA(`telegram:${senderId}`, code)
                                : await verifyTOTP(code) ? 'verified' : 'invalid';
                            if (result === 'invalid') {
                                const failure = recordPinFailure(senderId);
                                await message.reply({ message: failure.locked
                                    ? t(messageLocale, 'bot.auth.rateLimited', { seconds: failure.retryAfterSeconds })
                                    : t(messageLocale, 'auth.twoFactorWrong') });
                                return;
                            }
                            userStates.delete(senderId);
                            if (userState.qrMessageId) messages.push(userState.qrMessageId);
                            if (userState.promptMessageId) messages.push(userState.promptMessageId);
                            if (result === 'expired') {
                                await message.reply({ message: t(messageLocale, 'auth.twoFactorExpired') });
                                return;
                            }
                            if (!setup && !(await persistAuthenticatedUser(senderId))) {
                                await message.reply({ message: t(messageLocale, 'bot.auth.notAllowed') });
                                return;
                            }
                            clearPinFailures(senderId);
                            await message.reply({ message: t(messageLocale, setup ? 'auth.twoFactorActivated' : 'auth.twoFactorLoginOk') });
                        } finally {
                            await client.deleteMessages(chatId, messages, { revoke: true })
                                .catch(() => console.warn('🤖 删除 2FA 相关消息失败'));
                        }
                        return;
                    }
                }

                // Commands
                if (text === '/start') {
                    const savedLocale = await getTelegramUserLocale(senderId);
                    if (!savedLocale) {
                        await message.reply({ message: t(DEFAULT_LOCALE, 'language.choose'), buttons: languageKeyboard(DEFAULT_LOCALE) });
                        return;
                    }
                    await handleStart(message, senderId, savedLocale);
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({
                            message: buildStartPrompt(savedLocale),
                            buttons: generatePasswordKeyboard(0, savedLocale),
                        });
                    }
                    return;
                }
                if (text === '/language' || text === '/lang') {
                    const locale = await getTelegramUserLocaleOrDefault(senderId);
                    await message.reply({ message: languagePanel(locale), buttons: languageKeyboard() });
                    return;
                }
                // 处理 /setup-2fa 命令
                if (text === '/setup_2fa' || text === '/setup-2fa') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    try {
                        const setup = await begin2FASetup(`telegram:${senderId}`);
                        if (setup.enabled) {
                            await message.reply({ message: t(messageLocale, 'bot.auth.twoFactorEnabled') });
                            return;
                        }
                        if (!setup.qrDataUrl) {
                            const prompt = await client.sendMessage(chatId, { message: t(messageLocale, 'auth.twoFactorConfigured') });
                            userStates.set(senderId, { state: TelegramUserState.WAITING_2FA_SETUP, promptMessageId: prompt.id });
                            return;
                        }
                        const base64Data = setup.qrDataUrl.replace(/^data:image\/png;base64,/, "");
                        const buffer = Buffer.from(base64Data, 'base64');
                        // 二维码含待绑定密钥，直接从内存发送，避免在磁盘上留下副本。
                        const qrMessage = await client.sendFile(chatId, {
                            file: new CustomFile('2fa.png', buffer.length, '', buffer),
                            caption: build2FASetupCaption(messageLocale)
                        });

                        userStates.set(senderId, {
                            state: TelegramUserState.WAITING_2FA_SETUP,
                            qrMessageId: qrMessage.id
                        });
                    } catch {
                        console.error('创建或发送 2FA 绑定信息失败');
                        await client.sendMessage(chatId, { message: t(messageLocale, 'auth.twoFactorQrFail') });
                    }
                    return;
                }

                if (text === '/help') {
                    await handleHelp(message, await getTelegramUserLocaleOrDefault(senderId));
                    return;
                }

                if (text === '/logout') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    try {
                        await revokeAuthenticatedUser(senderId);
                        passwordInputState.delete(senderId);
                        userStates.delete(senderId);
                        telegramWizardStates.delete(senderId, messageChatKey(message, senderId));
                        await message.reply({ message: '✅ 当前 Telegram 用户的 Bot 认证已撤销。发送 /start 可重新认证。' });
                    } catch (error) {
                        const operationId = crypto.randomUUID().slice(0, 8);
                        console.error(`🤖 撤销 Telegram 认证失败 operationId=${operationId}:`, error);
                        await message.reply({ message: `❌ 退出失败，请稍后重试。\n操作 ID：${operationId}` });
                    }
                    return;
                }


                if (text === '/tg_sub' || text === '/tg_subscribe') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await startTelegramWizard(message, senderId, 'tg_sub_manage');
                    return;
                }

                if (text === '/tg_download' || text === '/tg_dl') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await startTelegramWizard(message, senderId, 'tg_download');
                    return;
                }

                // 兼容旧命令，但不再展示在 Telegram 菜单中
                if (text === '/tg_date') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await startTelegramWizard(message, senderId, 'tg_date');
                    return;
                }

                if (text === '/tg_tag') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await startTelegramWizard(message, senderId, 'tg_tag');
                    return;
                }

                if (!text.startsWith('/')) {

                    try {
                        if (await applyPendingTelegramFileMutation(message, senderId, text)) return;
                    } catch (error) {
                        await message.reply({ message: `❌ 文件操作失败：${(error as Error).message}\n请重新输入或发送“取消”。` });
                        return;
                    }
                    if (isCancelInput(text)) {
                        const pendingMode = getPendingTelegramPathInput(chatId.toString(), senderId);
                        if (pendingMode) {
                            clearPendingTelegramPathInput(chatId.toString(), senderId);
                            const locale = await getTelegramUserLocaleOrDefault(senderId);
                            await message.reply({ message: t(locale, 'path.toast.cancelled') });
                            return;
                        }
                    } else {
                        try {
                            const appliedPath = await applyPendingTelegramPathInputPersistent(chatId.toString(), senderId, text);
                            if (appliedPath) {
                                await message.reply({
                                    message: appliedPath.mode === 'once'
                                        ? `📌 已设置下一次下载目录：\`${appliedPath.folder}\`\n${buildPathPreviewLine(appliedPath.folder)}\n\n此设置会在下一次成功进入下载流程时自动失效。`
                                        : `📍 已设置本会话下载目录：\`${appliedPath.folder}\`\n${buildPathPreviewLine(appliedPath.folder)}\n\n后续此聊天中的下载会优先保存到该目录，发送 /pc 可清除。`,
                                });
                                return;
                            }
                        } catch (error) {
                            await message.reply({ message: `❌ 路径无效：${(error as Error).message}\n\n请重新发送目录，或发送“取消”退出本次设置。` });
                            return;
                        }
                    }

                    const handledTelegramWizard = await handleTelegramWizardMessage(message, senderId, text);
                    if (handledTelegramWizard) return;
                }

                if (text === '/tg_subs' || text === '/tg_subscriptions') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const rows = await listManageableTelegramSubscriptions(senderId);
                    await message.reply({
                        message: buildSubscriptionManagePanel(rows, 0, await getTelegramUserLocaleOrDefault(senderId)),
                        buttons: buildSubscriptionActionKeyboard(rows, 0, await getTelegramUserLocaleOrDefault(senderId)),
                    });
                    return;
                }

                if (text.startsWith('/tg_sub ') || text.startsWith('/tg_subscribe ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const source = text.split(/\s+/).slice(1).join(' ').trim();
                    if (!source) {
                        await startTelegramWizard(message, senderId, 'tg_sub_manage');
                        return;
                    }
                    try {
                        const sub = await subscribeTelegramChannel(senderId, chatId.toString(), source, null);
                        await message.reply({ message: `✅ 已订阅 ${sub.title || sub.source}\n📍 ${sub.source}\n从当前最新消息 ID ${sub.last_message_id || 0} 之后开始自动同步。` });
                    } catch (error) {
                        await message.reply({ message: `❌ 订阅失败: ${error instanceof Error ? error.message : String(error)}` });
                    }
                    return;
                }

                if (text.startsWith('/tg_unsub ') || text.startsWith('/tg_unsubscribe ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const selector = text.split(/\s+/).slice(1).join(' ').trim();
                    if (!selector) {
                        await message.reply({ message: '请从频道订阅面板选择要取消的订阅。' });
                        return;
                    }
                    const target = await findTelegramSubscription(senderId, selector);
                    if (!target || !isTelegramSubscriptionVisibleInManagement(target)) {
                        await message.reply({ message: '❌ 未找到该订阅' });
                        return;
                    }
                    await sendSubscriptionCancelConfirmation(message, senderId, target, 0);
                    return;
                }

                if (text.startsWith('/tg_download ') || text.startsWith('/tg_dl ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const parts = text.split(/\s+/).slice(1);
                    const mode = (parts.shift() || '').toLowerCase();
                    const locale = await getTelegramUserLocaleOrDefault(senderId);
                    if (mode === 'date' || mode === '日期') {
                        if (parts.length !== 3) {
                            await startTelegramWizard(message, senderId, 'tg_download');
                            return;
                        }
                        try {
                            const queuedMsg = await message.reply({ message: t(locale, 'bot.wizard.preparing') }) as Api.Message;
                            let created = false;
                            void enqueueTelegramDateDownload(client, message, senderId, parts[0], parts[1], parts[2], undefined, {
                                progressMessageId: queuedMsg.id, locale, onCreated: () => { created = true; },
                            }).catch(() => {
                                if (!created) void queuedMsg.edit({ text: t(locale, 'bot.wizard.commandSubmitFailed') }).catch(() => undefined);
                            });
                        } catch (error) {
                            await message.reply({ message: t(locale, 'bot.legacy.failed', { mode: t(locale, 'bot.wizard.modeDate'), error: error instanceof Error ? error.message : String(error) }) });
                        }
                        return;
                    }
                    if (mode === 'tag' || mode === '标签') {
                        if (parts.length !== 2) {
                            await startTelegramWizard(message, senderId, 'tg_download');
                            return;
                        }
                        try {
                            const queuedMsg = await message.reply({ message: t(locale, 'bot.wizard.preparing') }) as Api.Message;
                            let created = false;
                            void enqueueTelegramTagDownload(client, message, senderId, parts[0], parts[1], undefined, {
                                progressMessageId: queuedMsg.id, locale, onCreated: () => { created = true; },
                            }).catch(() => {
                                if (!created) void queuedMsg.edit({ text: t(locale, 'bot.wizard.commandSubmitFailed') }).catch(() => undefined);
                            });
                        } catch (error) {
                            await message.reply({ message: t(locale, 'bot.legacy.failed', { mode: t(locale, 'bot.wizard.modeTag'), error: error instanceof Error ? error.message : String(error) }) });
                        }
                        return;
                    }
                    await startTelegramWizard(message, senderId, 'tg_download');
                    return;
                }

                if (text.startsWith('/tg_date ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const parts = text.split(/\s+/).slice(1);
                    const locale = await getTelegramUserLocaleOrDefault(senderId);
                    if (parts.length !== 3) {
                        await message.reply({ message: t(locale, 'bot.legacy.usageDate') });
                        return;
                    }
                    try {
                        const queuedMsg = await message.reply({ message: t(locale, 'bot.wizard.preparing') }) as Api.Message;
                        let created = false;
                        void enqueueTelegramDateDownload(client, message, senderId, parts[0], parts[1], parts[2], undefined, {
                            progressMessageId: queuedMsg.id, locale, onCreated: () => { created = true; },
                        }).catch(() => {
                            if (!created) void queuedMsg.edit({ text: t(locale, 'bot.wizard.commandSubmitFailed') }).catch(() => undefined);
                        });
                    } catch (error) {
                        await message.reply({ message: t(locale, 'bot.legacy.failed', { mode: t(locale, 'bot.wizard.modeDate'), error: error instanceof Error ? error.message : String(error) }) });
                    }
                    return;
                }

                if (text.startsWith('/tg_tag ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const parts = text.split(/\s+/).slice(1);
                    const locale = await getTelegramUserLocaleOrDefault(senderId);
                    if (parts.length !== 2) {
                        await message.reply({ message: t(locale, 'bot.legacy.usageTag') });
                        return;
                    }
                    try {
                        const queuedMsg = await message.reply({ message: t(locale, 'bot.wizard.preparing') }) as Api.Message;
                        let created = false;
                        void enqueueTelegramTagDownload(client, message, senderId, parts[0], parts[1], undefined, {
                            progressMessageId: queuedMsg.id, locale, onCreated: () => { created = true; },
                        }).catch(() => {
                            if (!created) void queuedMsg.edit({ text: t(locale, 'bot.wizard.commandSubmitFailed') }).catch(() => undefined);
                        });
                    } catch (error) {
                        await message.reply({ message: t(locale, 'bot.legacy.failed', { mode: t(locale, 'bot.wizard.modeTag'), error: error instanceof Error ? error.message : String(error) }) });
                    }
                    return;
                }

                if (text === '/storage') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleStorage(message, await getTelegramUserLocaleOrDefault(senderId));
                    return;
                }

                if (text === '/storage_switch' || text === '/switch_storage' || text === '/storage_source') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleStorageSwitch(message);
                    return;
                }

                if (text === '/target' || text.startsWith('/target ')) {
                    await handleTarget(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text.startsWith('/delete ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    const args = text.split(' ').slice(1);
                    await handleDelete(message, args);
                    return;
                }

                if (text === '/notifications' || text.startsWith('/notifications ')) {
                    try {
                        await handleNotifications(message, text.split(/\s+/).slice(1), await getTelegramUserLocaleOrDefault(senderId));
                    } catch (error) {
                        await message.reply({ message: `❌ 通知设置失败：${(error as Error).message}` });
                    }
                    return;
                }

                if (text === '/status') {
                    await handleStatus(message, await getTelegramUserLocaleOrDefault(senderId));
                    return;
                }

                if (text === '/tasks' || text === '/task') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleTasks(message, await getTelegramUserLocaleOrDefault(senderId));
                    return;
                }

                if (text === '/task_pause' || text.startsWith('/task_pause ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handlePauseTasks(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text === '/task_resume' || text.startsWith('/task_resume ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleResumeTasks(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text === '/task_cancel' || text.startsWith('/task_cancel ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleCancelTask(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text === '/tg_retry' || text.startsWith('/tg_retry ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleRetryFailedTasks(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text === '/stop_tasks' || text === '/stop' || text === '/cancel_tasks') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleStopTasks(message);
                    return;
                }

                if (text === '/download_workers' || text === '/workers') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleDownloadWorkers(message);
                    return;
                }

                if (text === '/file_concurrency' || text === '/file_workers' || text === '/download_files') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleFileConcurrency(message);
                    return;
                }

                if (text === '/path_rules' || text === '/path' || text === '/save_rules') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handlePathRules(message, await getTelegramUserLocaleOrDefault(senderId));
                    return;
                }

                if (text === '/pc') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handlePathClear(message);
                    return;
                }

                if (text.startsWith('/p ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handlePathOnce(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text.startsWith('/ps ')) {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handlePathSession(message, text.split(/\s+/).slice(1));
                    return;
                }

                if (text === '/duplicate_mode' || text === '/duplicate' || text === '/dup') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleDuplicateMode(message);
                    return;
                }

                if (text === '/cleanup_settings' || text === '/cleanup') {
                    if (!(await isAuthenticatedAsync(senderId))) {
                        await message.reply({ message: t(messageLocale, 'auth.required') });
                        return;
                    }
                    await handleCleanupSettings(message);
                    return;
                }

                // File Handling
                if (message.media) {
                    // 处理文件上传
                    await handleFileUpload(client, event);
                }
                // Unauthenticated User Text
                if (!(await isAuthenticatedAsync(senderId)) && text && !text.startsWith('/')) {
                    await message.reply({ message: t(messageLocale, 'common.unknownText') });
                }
            } catch (error) {
                if (error instanceof TelegramQueueCapacityError) {
                    reportIngressRejection(event.message, 60);
                    return;
                }
                console.error('🤖 处理消息时发生意外错误:', error);
            }
        }, new NewMessage({ incoming: true }));

        // Handle Callbacks
        attemptClient.addEventHandler(async (update: Api.TypeUpdate) => {
            if (!isCurrentBotClient(attemptClient) || getTelegramBotStatus().status !== 'ready') return;
            const client: TelegramClient = attemptClient;
            if (update.className === 'UpdateBotCallbackQuery') {
                if (!client) return;
                const activeClient = client;
                const callbackUpdate = update as Api.UpdateBotCallbackQuery;
                const data = Buffer.from(callbackUpdate.data || []).toString('utf-8');

                if (data.startsWith('lang_')) {
                    await handleLanguageSelection(callbackUpdate, data);
                    return;
                }

                if (data.startsWith('home_')) {
                    await handleBotHomeCallback(callbackUpdate, data);
                    return;
                }

                // 处理密码回调
                if (data.startsWith('pwd_')) {
                    await handlePasswordCallback(callbackUpdate);
                    return;
                }


                // 处理垃圾缓存清理回调
                if (data.startsWith('cleanup_')) {
                    await handleCleanupButtonCallback(callbackUpdate, data);
                    return;
                }

                // 处理并发下载 worker 设置回调
                if (data.startsWith('dw_')) {
                    await handleDownloadWorkersCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理文件级并发设置回调
                if (data.startsWith('fc_')) {
                    await handleFileConcurrencyCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理存储统计/本地文件清理/存储源切换回调
                if (data.startsWith('storage_switch_')) {
                    await handleStorageSwitchCallback(activeClient, callbackUpdate, data);
                    return;
                }

                if (data.startsWith('storage_')) {
                    await handleStorageCleanupCallback(activeClient, callbackUpdate, data);
                    return;
                }
                // 处理文件详情和操作卡回调
                if (data.startsWith('fb_')) {
                    await handleTelegramFileBrowserCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理文件删除二次确认回调
                if (data.startsWith('del_')) {
                    await handleDeleteConfirmCallback(activeClient, callbackUpdate, data);
                    return;
                }


                // 处理当前聊天存储目标快捷按钮
                if (data.startsWith('target_')) {
                    await handleTargetCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理通知偏好快捷按钮
                if (data.startsWith('nt_')) {
                    await handleNotificationsCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理保存路径规则回调
                if (data.startsWith('pr_')) {
                    await handlePathRulesCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理重复文件策略回调
                if (data.startsWith('dm_')) {
                    await handleDuplicateModeCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理频道下载模式选择回调
                if (data.startsWith('tgd_')) {
                    await handleTelegramDownloadModeCallback(callbackUpdate, data);
                    return;
                }

                if (data.startsWith('tgfs_')) {
                    await handleTelegramFileSelectionCallback(callbackUpdate, data);
                    return;
                }

                // 处理频道订阅管理回调
                if (data.startsWith('tsub_')) {
                    await handleTelegramSubscriptionCallback(callbackUpdate, data);
                    return;
                }

                // 处理新版 /tasks 任务中心导航与控制
                if (data.startsWith('tc_')) {
                    await handleTaskCenterCallback(activeClient, callbackUpdate, data);
                    return;
                }

                if (data.startsWith('bulk_task_')) {
                    await handleBulkTaskCancelCallback(activeClient, callbackUpdate, data);
                    return;
                }

                // 处理旧版 /tasks 频道任务队列按钮（兼容历史消息）
                if (data.startsWith('ctq_')) {
                    await handleChannelTaskQueueCallback(activeClient, callbackUpdate, data);
                    return;
                }

                if (data.startsWith('receipt_')) {
                    await handleUploadReceiptCallback(callbackUpdate, data);
                    return;
                }

                // 处理任务队列控制回调
                if (data.startsWith('tq_')) {
                    await handleTaskQueueCallback(callbackUpdate, data);
                    return;
                }

                // 处理自动清理设置回调
                if (data.startsWith('cs_')) {
                    await handleCleanupSettingsCallback(activeClient, callbackUpdate, data);
                    return;
                }
            }
        }, new Raw({}));

        const me: any = await botSupervisor.operation(() => attemptClient.getMe(), 10_000);
        setTelegramBotIdentity({
            username: me?.username ? String(me.username) : null,
            displayName: [me?.firstName, me?.lastName].filter(Boolean).join(' ') || null,
        });
        botSupervisor.assertActive();
        botSupervisor.assertActive();
        markTelegramBotReady();
        retryAttempt = 0;
        botDownloadRuntime.ready(attemptClient);
        botDiagnostic('ready', startedAt, 'ok');
        connectionTimer = setInterval(() => {
            if (client !== attemptClient || attemptClient.connected || botSupervisor.busy || nextRetryAt) return;
            if (connectionTimer) clearInterval(connectionTimer);
            connectionTimer = null;
            markTelegramBotError('reconnecting', 'Telegram Bot connection lost', '等待 Bot-only 重试');
            scheduleBotRetry(new Error('CONNECTION_LOST'));
        }, 5_000);
        connectionTimer.unref?.();

        digestTimer = setInterval(() => {
            if (!client) return;
            void listTelegramNotificationDigestScopes().then(scopes => Promise.all(scopes.map(scope =>
                flushTelegramNotificationDigest(scope.userId, scope.chatId, {
                    send: async (chatId, message) => { await client!.sendMessage(chatId, { message }); },
                }).catch(() => 0),
            ))).catch(() => undefined);
        }, 60_000);
        digestTimer.unref?.();
        console.log('🤖 Telegram Bot 启动成功! (最大 2GB，账号级下载器不受此限制)');

    } catch (error) {
        if (digestTimer) clearInterval(digestTimer);
        digestTimer = null;

        client = null;
        const status = classifyTelegramBotStartupError(error);
        const message = error instanceof Error ? error.message : String(error);
        markTelegramBotError(
            status,
            message,
            status === 'auth_failed' ? 'Telegram Bot Token 已失效，请在网页端更换凭证' : '检查网络与后端日志后重试',
        );
        botDiagnostic(stage, startedAt, 'failed');
        let cleanupFailure: unknown;
        try { await botSupervisor.cleanup(); } catch (cleanupError) { cleanupFailure = cleanupError; }
        if (cleanupFailure) markTelegramBotCleanupError(cleanupFailure);
        if (cleanupFailure) botDiagnostic('cleanup', startedAt, 'unconfirmed');
        throw error;
    }
}

async function withTelegramClientDeadline<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return withTelegramOperationDeadline(operation, timeoutMs, message);
}

async function stopTelegramBotInternal(recovering = false): Promise<void> {
    const stoppedAt = Date.now();
    cancelTelegramBotPostStartup();
    if (connectionTimer) clearInterval(connectionTimer);
    connectionTimer = null;
    if (digestTimer) clearInterval(digestTimer);
    digestTimer = null;

    botDownloadRuntime.unavailable(recovering);
    client = null;
    try {
        // Closing the transport settles RPCs that workers may still be awaiting.
        // Both branches must finish before another Bot client can be authorized.
        const results = await Promise.allSettled([
            withTelegramOperationDeadline(stopTelegramBackgroundWorkers(), 10_000, 'BOT_WORKER_STOP_TIMEOUT'),
            botSupervisor.cleanup(),
        ]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
    } catch (error) {
        botSupervisor.quarantine();
        botDownloadRuntime.unavailable(false, new Error('BOT_CLEANUP_UNCONFIRMED'));
        markTelegramBotCleanupError(error);
        botDiagnostic('cleanup', stoppedAt, 'unconfirmed');
        throw error;
    }
    markTelegramBotStopped();
    botDiagnostic('cleanup', stoppedAt, 'ok');
}

export interface TelegramBotLifecycleControls {
    stop(): Promise<void>;
    restart(credentialsOverride?: TelegramBotCredentials): Promise<void>;
}

async function restartBotInternal(credentialsOverride?: TelegramBotCredentials): Promise<void> {
    await stopTelegramBotInternal(true);
    botSupervisor.assertActive();
    retryAttempt++;
    diagnosticAttempt++;
    await initTelegramBotInternal(credentialsOverride);
    scheduleTelegramBotPostStartup();
}

export function withTelegramBotLifecycle<T>(operation: (controls: TelegramBotLifecycleControls) => Promise<T>): Promise<T> {
    cancelBotRetry();
    botSupervisor.cancel();
    return botSupervisor.run(async () => {
        retryAttempt = 0;
        return operation({ stop: stopTelegramBotInternal, restart: restartBotInternal });
    });
}

export async function initTelegramBot(credentialsOverride?: TelegramBotCredentials): Promise<void> {
    return botSupervisor.run(async () => {
        if (client?.connected) return;
        try { await restartBotInternal(credentialsOverride); }
        catch (error) { scheduleBotRetry(error); throw error; }
    });
}

export async function retryTelegramBot(): Promise<{ accepted: boolean; code: string }> {
    // Validate without accepting credentials or writing any configuration.
    const effective = await getEffectiveTelegramBotConfig();
    if (!effective.credentials) return { accepted: false, code: 'BOT_NOT_CONFIGURED' };
    if (!effective.enabled) return { accepted: false, code: 'BOT_DISABLED' };
    if (botSupervisor.cleanupBlocked) return { accepted: false, code: 'BOT_CLEANUP_UNCONFIRMED' };
    if (botSupervisor.busy) return { accepted: false, code: 'BOT_RETRY_IN_PROGRESS' };
    if (nextRetryAt || Date.now() < manualRetryAfter) return { accepted: false, code: 'BOT_RETRY_COOLDOWN' };
    manualRetryAfter = Date.now() + 30_000;
    cancelBotRetry();
    retryAttempt = 0;
    void botSupervisor.run(async () => {
        // A queued config mutation wins; never use stale captured credentials.
        try { await restartBotInternal(); } catch (error) { scheduleBotRetry(error); }
    }).catch(() => undefined);
    return { accepted: true, code: 'BOT_RETRY_ACCEPTED' };
}

export async function stopTelegramBot(): Promise<void> {
    return withTelegramBotLifecycle(controls => controls.stop());
}

export async function restartTelegramBot(credentialsOverride?: TelegramBotCredentials): Promise<void> {
    return withTelegramBotLifecycle(controls => controls.restart(credentialsOverride));
}

export async function sendUpdateNotificationToUser(userId: number, message: string): Promise<void> {
    if (!client || !client.connected || getTelegramBotStatus().status !== 'ready') {
        throw new Error('Telegram Bot 当前离线');
    }
    const locale = await getTelegramUserLocaleOrDefault(userId);
    await client.sendMessage(userId, { message: t(locale, 'bot.notification.passthrough', { message }) });
}

// 发送安全通知给所有已认证用户
export async function sendSecurityNotification(message: TelegramLoginDetails | string | (() => Promise<TelegramLoginDetails>)): Promise<void> {
    if (!client?.connected) return;
    const allowedUsers = await getConfiguredTelegramAllowedUsers();
    if (allowedUsers.length === 0) return;
    const { recipients } = await reconcileTelegramAllowedUsers(allowedUsers);
    if (!recipients.length) return;
    // 仅在有接收人时查询登录地区，同一次登录只查一次。
    const details = typeof message === 'function' ? await message() : message;
    for (const userId of recipients) {
        try {
            const locale = await getTelegramUserLocaleOrDefault(userId);
            await client.sendMessage(userId, { message: buildSecurityLoginNotification(details, locale) });
        } catch (e) {
            console.error(`🤖 向用户 ${userId} 发送通知失败:`, e);
        }
    }
}

export default { initTelegramBot, restartTelegramBot, stopTelegramBot, sendSecurityNotification, sendUpdateNotificationToUser };
