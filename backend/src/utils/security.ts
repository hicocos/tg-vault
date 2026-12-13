import { TOTP, NobleCryptoPlugin, ScureBase32Plugin } from 'otplib';
import QRCode from 'qrcode';
import crypto from 'crypto';
import { getSettingStrict } from './settings.js';
import { query } from '../db/index.js';
import { ScopedInteractionMap } from '../services/scopedInteractionMap.js';
import { SESSION_SECRET } from './config.js';


function totpEncryptionKey(): Buffer {
    return crypto.createHash('sha256').update(SESSION_SECRET).digest();
}

function encryptSecret(plain: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', totpEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

function decryptSecret(value: string): string {
    if (!value.startsWith('enc:v1:')) return value;
    const [, , ivText, tagText, cipherText] = value.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', totpEncryptionKey(), Buffer.from(ivText, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(cipherText, 'base64url')), decipher.final()]).toString('utf8');
}

// 初始化 TOTP 实例
const authenticator = new TOTP({
    crypto: new NobleCryptoPlugin(),
    base32: new ScureBase32Plugin(),
});

/**
 * 获取 TOTP 密钥
 * 优先级：环境变量 > 数据库
 */
async function getTOTPSecret(): Promise<string | null> {
    // 1. 检查环境变量
    if (process.env.TOTP_SECRET) {
        return process.env.TOTP_SECRET;
    }

    // 2. 检查数据库
    const { value: stored } = await getSettingStrict('totp_secret');
    if (!stored) return null;
    try {
        const secret = decryptSecret(stored);
        if (!stored.startsWith('enc:v1:')) {
            // 迁移旧明文时不能覆盖同时发生的解绑或换绑。
            await query(`UPDATE system_settings SET value = $1, updated_at = NOW()
                         WHERE key = 'totp_secret' AND value = $2`, [encryptSecret(secret), stored]);
        }
        return secret;
    } catch (error) {
        console.error('TOTP 密钥解密失败:', error);
        return null;
    }
}

export interface TwoFactorReadiness {
    enabled: boolean;
    ready: boolean;
    error?: 'enabled-but-unreadable';
}

// 只有未配置或显式关闭才允许跳过二次验证。数据库读取失败须中止本次认证。
async function readTwoFactorEnabled(): Promise<boolean> {
    const setting = await getSettingStrict('2fa_enabled');
    if (!setting.found || setting.value === 'false') return false;
    if (setting.value === 'true') return true;
    throw new Error('2FA 开关配置无效');
}

export async function get2FAReadiness(): Promise<TwoFactorReadiness> {
    const enabled = await readTwoFactorEnabled();
    if (!enabled) return { enabled: false, ready: true };
    const secret = await getTOTPSecret();
    return secret
        ? { enabled: true, ready: true }
        : { enabled: true, ready: false, error: 'enabled-but-unreadable' };
}

/**
 * 检查是否启用了 2FA
 */
export async function is2FAEnabled(): Promise<boolean> {
    const readiness = await get2FAReadiness();
    if (!readiness.ready) throw new Error('2FA 已启用，但密钥不可读取；为防止认证降级，登录已被阻止');
    return readiness.enabled;
}

async function matchesTOTP(token: string, secret: string): Promise<boolean> {
    if (!/^\d{6}$/.test(token)) return false;
    try {
        return (await authenticator.verify(token, { secret })).valid;
    } catch {
        // 验证器异常不能将密钥或验证码带入日志。
        console.error('TOTP 验证失败');
        return false;
    }
}

// 登录只验证已启用的密钥，不能使用待绑定的二维码。
export async function verifyTOTP(token: string): Promise<boolean> {
    if (!(await readTwoFactorEnabled())) return false;
    const secret = await getTOTPSecret();
    if (!secret) throw new Error('2FA 已启用，但密钥不可读取；拒绝降级认证');
    return matchesTOTP(token, secret);
}

// 待绑定密钥按 Web 会话或 Bot 用户隔离，15 分钟后过期，验证成功前不落库。
const setupLifetimeSeconds = 15 * 60;
const pendingSetups = new ScopedInteractionMap<string, string>({ ttlMs: setupLifetimeSeconds * 1000 });

export async function begin2FASetup(owner: string) {
    if (await readTwoFactorEnabled()) return { enabled: true } as const;

    // 手工配置的密钥只能通过管理员已有的验证器确认，任何接口都不导出它。
    const configured = process.env.TOTP_SECRET;
    const secret = configured || authenticator.generateSecret();
    const qrDataUrl = configured ? null : await QRCode.toDataURL(authenticator.toURI({
        label: 'Admin', issuer: 'TG Vault', secret,
    }));
    pendingSetups.set(owner, secret);
    return { enabled: false, qrDataUrl, expiresIn: setupLifetimeSeconds } as const;
}

export async function activate2FA(owner: string, token: string): Promise<'activated' | 'expired' | 'invalid'> {
    const secret = pendingSetups.get(owner);
    if (!secret) return 'expired';
    if (!(await matchesTOTP(token, secret))) return 'invalid';
    if (pendingSetups.get(owner) !== secret) return 'expired';

    // 仅第一个确认者能启用并写入对应的密钥，两个设置在同一条 SQL 中原子提交。
    const result = await query(
        `WITH enabled AS (
            INSERT INTO system_settings (key, value) VALUES ('2fa_enabled', 'true')
            ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()
            WHERE system_settings.value = 'false' RETURNING 1
        ), saved AS (
            INSERT INTO system_settings (key, value)
            SELECT 'totp_secret', $1::text FROM enabled WHERE $1::text IS NOT NULL
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        ), cleared AS (
            DELETE FROM system_settings
            WHERE key = 'totp_secret' AND $1::text IS NULL AND EXISTS (SELECT 1 FROM enabled)
        )
        SELECT 1 FROM enabled`,
        [process.env.TOTP_SECRET ? null : encryptSecret(secret)],
    );
    pendingSetups.clear();
    return result.rowCount ? 'activated' : 'expired';
}

export async function disable2FA(): Promise<void> {
    await query(`WITH disabled AS (
        INSERT INTO system_settings (key, value) VALUES ('2fa_enabled', 'false')
        ON CONFLICT (key) DO UPDATE SET value = 'false', updated_at = NOW() RETURNING 1
    ) DELETE FROM system_settings WHERE key = 'totp_secret' AND EXISTS (SELECT 1 FROM disabled)`);
    pendingSetups.clear();
}

/** 客户端地址由 Express 根据受信代理范围解析。 */
export function getClientIP(req: any): string {
    // Only trust Express' proxy-aware req.ip. app.set('trust proxy', ...) controls which
    // proxy headers are accepted, so direct clients cannot spoof x-forwarded-for here.
    return req.ip || req.socket?.remoteAddress || '未知';
}
