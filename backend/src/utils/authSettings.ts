import crypto from 'crypto';
import { promisify } from 'node:util';
import type { PoolClient } from 'pg';
import { pool, query } from '../db/index.js';
import { getSetting, getSettingStrict, setSetting } from './settings.js';
import { decryptSettingValue, encryptSettingValue } from './credentialCrypto.js';

const WEB_PASSWORD_KEY = 'admin_password_hash';
const TELEGRAM_PIN_KEY = 'telegram_pin_hash';
const TELEGRAM_ALLOWED_USERS_KEY = 'telegram_allowed_user_ids';
const SCRYPT_PREFIX = 'scrypt:v1';
const scrypt = promisify<string, string, number, Buffer>(crypto.scrypt);

async function hashSecret(secret: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString('base64url');
    const derived = (await scrypt(secret, salt, 64)).toString('base64url');
    return `${SCRYPT_PREFIX}:${salt}:${derived}`;
}

function safeEqualText(a: string, b: string): boolean {
    try {
        const left = Buffer.from(a);
        const right = Buffer.from(b);
        return left.length === right.length && crypto.timingSafeEqual(left, right);
    } catch {
        return false;
    }
}

async function verifySecret(secret: string, stored: string): Promise<boolean> {
    if (typeof secret !== 'string' || !stored) return false;

    if (stored.startsWith(`${SCRYPT_PREFIX}:`)) {
        const [, , salt, expected] = stored.split(':');
        if (!salt || !expected) return false;
        const actual = (await scrypt(secret, salt, 64)).toString('base64url');
        return safeEqualText(actual, expected);
    }

    // Legacy compatibility: older database records may store SHA-256 hex.
    if (/^[a-f0-9]{64}$/i.test(stored)) {
        const actual = crypto.createHash('sha256').update(secret).digest('hex');
        return safeEqualText(actual, stored.toLowerCase());
    }

    return false;
}

export async function getStoredWebPasswordHash(): Promise<string> {
    const stored = await getSettingStrict<string>(WEB_PASSWORD_KEY);
    return stored.value ?? '';
}

export async function isInitialSetupRequired(): Promise<boolean> {
    return !(await getStoredWebPasswordHash());
}

// 会话与管理员凭证必须来自同一个数据库快照。仅缓存派生密钥，不缓存认证结果。
export async function findAdminSession(tokenHash: string | null) {
    const result = await query(
        `SELECT credentials.value, session.expires_at
         FROM system_settings credentials
         LEFT JOIN web_sessions session ON session.token_hash = $2
         WHERE credentials.key = $1`,
        [WEB_PASSWORD_KEY, tokenHash],
    );
    const row = result.rows[0];
    return {
        setupRequired: !row || !decryptSettingValue(WEB_PASSWORD_KEY, row.value),
        expiresAt: row?.expires_at ?? null,
    };
}

export async function verifyWebPassword(password: string): Promise<boolean> {
    return verifySecret(password, await getStoredWebPasswordHash());
}

export async function verifyTelegramPin(pin: string): Promise<boolean> {
    const stored = await getSetting<string>(TELEGRAM_PIN_KEY, '');
    return typeof stored === 'string' && stored.length > 0 && verifySecret(pin, stored);
}

export async function isTelegramPinConfigured(): Promise<boolean> {
    const stored = await getSettingStrict<string>(TELEGRAM_PIN_KEY);
    return stored.found && typeof stored.value === 'string' && stored.value.length > 0;
}

export async function ensureTelegramPinConfigured(pin: unknown): Promise<void> {
    if (await isTelegramPinConfigured()) return;
    const error = validateTelegramPin(pin);
    if (error) throw new Error(error);
    await setSetting(TELEGRAM_PIN_KEY, await hashSecret(pin as string));
}

export type TelegramPinVerificationMethod = 'current_pin' | 'web_password';

export class TelegramPinChangeError extends Error {
    constructor(message: string, readonly statusCode: 400 | 403 | 409 = 400) {
        super(message);
        this.name = 'TelegramPinChangeError';
    }
}

type TelegramPinChangeClient = Pick<PoolClient, 'query'>;

export async function changeTelegramPinWithClient(
    client: TelegramPinChangeClient,
    verificationMethod: unknown,
    verificationSecret: unknown,
    newPin: unknown,
): Promise<void> {
    if (verificationMethod !== 'current_pin' && verificationMethod !== 'web_password') {
        throw new TelegramPinChangeError('请选择当前 PIN 或网页管理员密码进行验证');
    }
    if (typeof verificationSecret !== 'string' || verificationSecret.length === 0) {
        throw new TelegramPinChangeError('请输入验证信息');
    }
    const pinError = validateTelegramPin(newPin);
    if (pinError) throw new TelegramPinChangeError(pinError);

    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tg-vault:telegram-pin-change'))`);
    const current = await client.query(
        'SELECT key, value FROM system_settings WHERE key = ANY($1::text[]) FOR UPDATE',
        [[TELEGRAM_PIN_KEY, WEB_PASSWORD_KEY]],
    );
    const values = new Map<string, string>(current.rows.map(row => [String(row.key), String(row.value || '')]));
    const storedPin = values.get(TELEGRAM_PIN_KEY) || '';

    if (!storedPin && verificationMethod !== 'web_password') {
        throw new TelegramPinChangeError('首次设置 PIN 必须使用网页管理员密码验证', 400);
    }

    const verificationKey = verificationMethod === 'current_pin' ? TELEGRAM_PIN_KEY : WEB_PASSWORD_KEY;
    const storedVerification = values.get(verificationKey) || '';
    const decryptedVerification = decryptSettingValue(verificationKey, storedVerification);
    if (!(await verifySecret(verificationSecret, decryptedVerification))) {
        throw new TelegramPinChangeError('当前 PIN 或网页管理员密码不正确', 403);
    }

    const decryptedCurrentPin = storedPin ? decryptSettingValue(TELEGRAM_PIN_KEY, storedPin) : '';
    if (storedPin && await verifySecret(newPin as string, decryptedCurrentPin)) {
        throw new TelegramPinChangeError('新 PIN 不能与当前 PIN 相同');
    }

    await client.query(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [TELEGRAM_PIN_KEY, encryptSettingValue(TELEGRAM_PIN_KEY, await hashSecret(newPin as string))],
    );
    // Changing the shared PIN invalidates prior Bot authentication grants.
    await client.query('DELETE FROM telegram_auth');
}

export async function changeTelegramPin(
    verificationMethod: unknown,
    verificationSecret: unknown,
    newPin: unknown,
): Promise<void> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await changeTelegramPinWithClient(client, verificationMethod, verificationSecret, newPin);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
    const { authenticatedUsers, passwordInputState, userStates } = await import('../services/telegramState.js');
    authenticatedUsers.clear();
    passwordInputState.clear();
    userStates.clear();
}

export function validateWebPassword(password: unknown): string | null {
    if (typeof password !== 'string' || password.length < 8) {
        return '网页管理员密码至少需要 8 位';
    }
    if (password.length > 256) {
        return '网页管理员密码过长';
    }
    return null;
}

export function validateTelegramPin(pin: unknown): string | null {
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
        return 'Telegram Bot 密码必须是 4 位数字';
    }
    return null;
}

type SetupQueryClient = Pick<PoolClient, 'query'>;

export async function createInitialAdminCredentialsWithClient(client: SetupQueryClient, webPassword: string, telegramPin?: string): Promise<void> {
    const webError = validateWebPassword(webPassword);
    if (webError) throw new Error(webError);

    if (telegramPin !== undefined) {
        const pinError = validateTelegramPin(telegramPin);
        if (pinError) throw new Error(pinError);
    }

    if (telegramPin !== undefined && webPassword === telegramPin) {
        throw new Error('网页密码不能与 Telegram Bot 4 位密码相同');
    }

    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tg-vault:initial-admin-setup'))`);
    const existing = await client.query('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [WEB_PASSWORD_KEY]);
    if ((existing.rowCount || 0) > 0 && existing.rows[0]?.value) {
        throw new Error('管理员密码已创建，不能重复初始化');
    }
    await client.query(
        'INSERT INTO system_settings (key, value) VALUES ($1, $2)',
        [WEB_PASSWORD_KEY, encryptSettingValue(WEB_PASSWORD_KEY, await hashSecret(webPassword))],
    );
    if (telegramPin !== undefined) {
        await client.query(
            'INSERT INTO system_settings (key, value) VALUES ($1, $2)',
            [TELEGRAM_PIN_KEY, encryptSettingValue(TELEGRAM_PIN_KEY, await hashSecret(telegramPin))],
        );
    }
}

export async function createInitialAdminCredentials(webPassword: string, telegramPin?: string): Promise<void> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await createInitialAdminCredentialsWithClient(client, webPassword, telegramPin);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

type WebPasswordChangeClient = Pick<PoolClient, 'query'>;

export async function changeWebPasswordAndRevokeSessionsWithClient(
    client: WebPasswordChangeClient,
    currentPassword: string,
    newPassword: string,
): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tg-vault:web-password-change'))`);
    const current = await client.query('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [WEB_PASSWORD_KEY]);
    const storedHash = decryptSettingValue(WEB_PASSWORD_KEY, String(current.rows[0]?.value || ''));
    if (!(await verifySecret(currentPassword, storedHash))) throw new Error('当前密码不正确');
    await client.query(
        `UPDATE system_settings SET value = $2, updated_at = NOW() WHERE key = $1`,
        [WEB_PASSWORD_KEY, encryptSettingValue(WEB_PASSWORD_KEY, await hashSecret(newPassword))],
    );
    await client.query('DELETE FROM web_sessions');
}

export async function changeWebPasswordAndRevokeSessions(currentPassword: string, newPassword: string): Promise<void> {
    const validationError = validateWebPassword(newPassword);
    if (validationError) throw new Error(validationError);
    if (currentPassword === newPassword) throw new Error('新密码不能与当前密码相同');

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await changeWebPasswordAndRevokeSessionsWithClient(client, currentPassword, newPassword);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

export function parseTelegramAllowedUserIds(value: string | null | undefined): number[] {
    if (!value) return [];
    return [...new Set(String(value)
        .split(/[\s,]+/)
        .filter(item => /^\d+$/.test(item))
        .map(Number)
        .filter(item => Number.isSafeInteger(item) && item > 0))].sort((a, b) => a - b);
}

export function serializeTelegramAllowedUserIds(userIds: number[]): string {
    return parseTelegramAllowedUserIds(userIds.join(',')).join(',');
}

export function shouldAutoAllowFirstTelegramUser(allowedUsers: number[], authenticatedUserCount: number): boolean {
    return allowedUsers.length === 0 && authenticatedUserCount === 0;
}

type AllowlistClient = Pick<PoolClient, 'query'>;

export async function getConfiguredTelegramAllowedUsers(client: AllowlistClient = pool): Promise<number[]> {
    const env = process.env.TELEGRAM_ALLOWED_USER_IDS?.trim();
    if (env) {
        const users = parseTelegramAllowedUserIds(env);
        if (!users.length) throw new Error('TELEGRAM_ALLOWED_USER_IDS 允许列表配置无效');
        return users;
    }
    // 读取失败不能视为空名单，否则会重新开放首次认证。
    const result = await client.query('SELECT value FROM system_settings WHERE key = $1', [TELEGRAM_ALLOWED_USERS_KEY]);
    const stored = result.rows[0]?.value;
    const users = parseTelegramAllowedUserIds(stored);
    if (stored && !users.length) throw new Error('Telegram 允许列表配置无效');
    return users;
}

export async function countAuthenticatedTelegramUsers(client: AllowlistClient = pool): Promise<number> {
    const result = await client.query('SELECT COUNT(*)::int AS count FROM telegram_auth');
    return result.rows[0].count;
}

async function withTelegramAllowlist<T>(action: (client: PoolClient, current: number[]) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('tg-vault:telegram-allowlist'))`);
        const result = await action(client, await getConfiguredTelegramAllowedUsers(client));
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

async function writeTelegramAllowedUsers(client: PoolClient, users: number[]) {
    await client.query(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [TELEGRAM_ALLOWED_USERS_KEY, users.join(',')],
    );
}

// PIN 和已启用的二次验证全部通过后才可首次加入。提交前重新核对管理员刚保存的名单。
export async function grantTelegramLogin(userId: number): Promise<boolean> {
    if (!Number.isSafeInteger(userId) || userId <= 0) return false;
    return withTelegramAllowlist(async (client, allowed) => {
        if (!allowed.includes(userId)) {
            if (allowed.length || !shouldAutoAllowFirstTelegramUser(allowed, await countAuthenticatedTelegramUsers(client))) return false;
            await writeTelegramAllowedUsers(client, [userId]);
        }
        await client.query('INSERT INTO telegram_auth (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
        return true;
    });
}

export async function setTelegramAllowedUsersAndReconcile(userIds: number[]) {
    const users = parseTelegramAllowedUserIds(userIds.join(','));
    return withTelegramAllowlist(async (client, previous) => {
        await writeTelegramAllowedUsers(client, users);
        const { reconcileTelegramAllowedUsers } = await import('../services/telegramState.js');
        const reconciliation = await reconcileTelegramAllowedUsers(users, { query: client.query.bind(client) as any });
        const previousSet = new Set(previous);
        return {
            ...reconciliation,
            added: users.filter(id => !previousSet.has(id)),
        };
    });
}
