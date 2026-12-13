import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { TOKEN_EXPIRY } from '../utils/config.js';
import { query } from '../db/index.js';
import { createWebSessionStore, hashWebSessionToken } from '../services/webSessionStore.js';
import { generateSignature, MAX_SIGNED_URL_EXPIRES_IN_SECONDS, normalizeSignedUrlType } from '../middleware/signedUrl.js';
import { isUuid } from '../utils/typeGuards.js';
import { rateLimit } from 'express-rate-limit';
import { is2FAEnabled, verifyTOTP, begin2FASetup, activate2FA, disable2FA, getClientIP, get2FAReadiness } from '../utils/security.js';
import { UAParser } from 'ua-parser-js';
import axios from 'axios';
import { sendSecurityNotification } from '../services/telegramBot.js';
import { changeWebPasswordAndRevokeSessions, createInitialAdminCredentials, findAdminSession, isInitialSetupRequired, validateTelegramPin, validateWebPassword, verifyWebPassword } from '../utils/authSettings.js';
import { shouldUseSecureCookie } from '../utils/cookieSecurity.js';
import { getEffectiveTelegramBotConfig } from '../services/telegramBotConfig.js';
import { isPrivateAddress } from '../utils/networkSecurity.js';

async function getIPLocation(ip: string) {
    const address = ip.replace(/^::ffff:(?=\d+\.)/i, '');
    if (address === '::1' || address === '127.0.0.1') return '本地回环';
    if (isPrivateAddress(address)) return '内网或保留地址';
    try {
        const response = await axios.get(`http://ip-api.com/json/${encodeURIComponent(address)}?lang=zh-CN`, {
            signal: AbortSignal.timeout(2500),
            maxRedirects: 0,
            maxContentLength: 8192,
        });
        if (response.data.status === 'success') {
            return `${response.data.country} ${response.data.regionName} ${response.data.city} (${response.data.isp})`;
        }
    } catch {
        console.warn('无法获取登录地区，将继续发送登录提醒');
    }
    return '未知位置';
}

async function buildLoginDetails(req: Request) {
    const ip = getClientIP(req);
    const ua = new UAParser(req.headers['user-agent']).getResult();
    const beijingTime = new Date().toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false
    }).replace(/\//g, '-') + ' (中国/上海)';

    return {
        time: beijingTime,
        location: await getIPLocation(ip),
        device: `${ua.browser.name || '未知'} ${ua.browser.version || ''} on ${ua.os.name || '未知'} ${ua.os.version || ''}`,
        ip,
    };
}

const router = Router();

// Express 4 不会自动将被拒绝的 Promise 交给错误中间件。
function authEndpoint(action: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
    return (req: Request, res: Response, next: NextFunction) => {
        void action(req, res, next).catch(next);
    };
}

export function getAuthToken(req: Request): string | undefined {
    const headerToken = req.headers['authorization']?.replace('Bearer ', '');
    if (headerToken) return headerToken;
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.split(';').map(v => v.trim()).find(v => v.startsWith('tg_vault_token='));
    if (!match) return undefined;
    try {
        return decodeURIComponent(match.slice('tg_vault_token='.length));
    } catch {
        return undefined;
    }
}

function setAuthCookie(res: Response, token: string, expiresAt: Date) {
    res.cookie('tg_vault_token', token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureCookie(),
        expires: expiresAt,
        path: '/',
    });
}

function clearAuthCookie(res: Response) {
    res.clearCookie('tg_vault_token', { path: '/', secure: shouldUseSecureCookie(), sameSite: 'lax' });
}


const sessionStore = createWebSessionStore({
    insert: async (tokenHash, expiresAt) => {
        await query(
            `INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, $2)
             ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
            [tokenHash, expiresAt],
        );
    },
    find: findAdminSession,
    remove: async tokenHash => { await query('DELETE FROM web_sessions WHERE token_hash = $1', [tokenHash]); },
});

// 清理过期会话
const sessionCleanupTimer = setInterval(() => {
    void query('DELETE FROM web_sessions WHERE expires_at <= NOW()').catch(error => console.warn('清理过期 Web 会话失败:', error));
}, 60 * 60 * 1000);
sessionCleanupTimer.unref?.();

// 生成密码哈希（兼容旧部署文档）
export function hashPassword(password: string): string {
    return crypto.createHash('sha256').update(password).digest('hex');
}

async function issueSession(req: Request, res: Response) {
    const expiresAt = new Date(Date.now() + TOKEN_EXPIRY);
    // Hash the session token before persistence/logging so a database leak does not expose live cookies.
    const { token } = await sessionStore.issue(expiresAt);
    sendSecurityNotification(() => buildLoginDetails(req)).catch(error => console.warn('发送登录通知失败:', error));
    setAuthCookie(res, token, expiresAt);
    res.json({
        success: true,
        expiresAt: expiresAt.toISOString(),
    });
}

// 仅统计输入无效和认证失败，排除正常的两步登录、绑定过期、并发冲突及服务端故障。
function authenticationLimiter(error: string) {
    return rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 5,
        skipSuccessfulRequests: true,
        requestWasSuccessful: (_req, res) => ![400, 401, 403].includes(res.statusCode),
        message: { error },
        standardHeaders: true,
        legacyHeaders: false,
    });
}

// 已登录的密码确认与验证码共用失败次数，避免影响正常登录。
const loginLimiter = authenticationLimiter('尝试次数过多，请 15 分钟后再试');
const credentialLimiter = authenticationLimiter('验证次数过多，请 15 分钟后再试');

router.post('/setup', loginLimiter, async (req: Request, res: Response) => {
    try {
        const { webPassword, telegramPin } = req.body;
        const webError = validateWebPassword(webPassword);
        if (webError) return res.status(400).json({ error: webError });
        const telegramPinRequired = (await getEffectiveTelegramBotConfig()).configured;
        if (telegramPinRequired) {
            const pinError = validateTelegramPin(telegramPin);
            if (pinError) return res.status(400).json({ error: pinError });
        }

        await createInitialAdminCredentials(webPassword, telegramPinRequired ? telegramPin : undefined);
        await issueSession(req, res);
    } catch (error) {
        console.error('初始化管理员失败:', error);
        if (error instanceof Error && error.message.includes('管理员密码已创建')) {
            return res.status(409).json({ error: '管理员密码已创建' });
        }
        res.status(500).json({ error: '初始化管理员失败' });
    }
});

// 登录接口
router.post('/login', loginLimiter, authEndpoint(async (req, res) => {
    const { password } = req.body;

    if (await isInitialSetupRequired()) {
        return res.status(428).json({ error: '请先创建管理员密码', setupRequired: true });
    }

    if (typeof password !== 'string' || !password) {
        return res.status(400).json({ error: '请输入密码' });
    }

    if (!(await verifyWebPassword(password))) {
        return res.status(401).json({ error: '认证失败' });
    }

    // 检查是否启用了 2FA，并在已启用但密钥不可读时拒绝降级登录。
    const twoFactor = await get2FAReadiness();
    if (!twoFactor.ready) {
        return res.status(503).json({ error: '2FA 密钥不可读取，登录已被安全阻止，请恢复 SESSION_SECRET 或 /data/secrets' });
    }
    if (twoFactor.enabled) {
        return res.json({
            success: true,
            requiresTOTP: true,
            message: '请输入二次验证码'
        });
    }

    await issueSession(req, res);
}));

// TOTP 验证接口
router.post('/verify-totp', loginLimiter, authEndpoint(async (req, res) => {
    const { password, totpToken } = req.body;

    if (typeof password !== 'string' || !password || typeof totpToken !== 'string' || !totpToken) {
        return res.status(400).json({ error: '参数不完整' });
    }

    // 再次验证密码（确保安全性）
    if (!(await verifyWebPassword(password))) {
        return res.status(401).json({ error: '认证失败' });
    }

    // 验证 TOTP
    if (!(await verifyTOTP(totpToken))) {
        return res.status(401).json({ error: '认证失败' });
    }

    await issueSession(req, res);
}));

// 打开安全设置只查询状态。显示绑定二维码前需要重新确认管理员密码。
router.get('/2fa-setup', requireAuth, authEndpoint(async (_req, res) => {
    res.json({ enabled: await is2FAEnabled() });
}));

function setupOwner(req: Request): string {
    return `web:${hashWebSessionToken(getAuthToken(req)!)}`;
}

const confirmPassword = authEndpoint(async (req, res, next) => {
    const { password } = req.body;
    if (typeof password !== 'string' || !password) return res.status(400).json({ error: '请输入密码验证' });
    if (!(await verifyWebPassword(password))) {
        return res.status(403).json({ code: 'INVALID_CURRENT_PASSWORD', error: '当前密码不正确' });
    }
    next();
});

router.post('/2fa-setup', requireAuth, credentialLimiter, confirmPassword, authEndpoint(async (req, res) => {
    res.json(await begin2FASetup(setupOwner(req)));
}));

router.post('/2fa-activate', requireAuth, credentialLimiter, authEndpoint(async (req, res) => {
    const { totpToken } = req.body;
    if (typeof totpToken !== 'string' || !totpToken) return res.status(400).json({ error: '请输入验证码' });
    const result = await activate2FA(setupOwner(req), totpToken);
    if (result === 'expired') return res.status(409).json({ code: 'SETUP_EXPIRED', error: '绑定已失效，请重新设置' });
    if (result === 'invalid') return res.status(403).json({ code: 'INVALID_TOTP', error: '验证码错误' });
    res.json({ success: true, message: '2FA 已成功激活' });
}));

router.post('/2fa-disable', requireAuth, credentialLimiter, confirmPassword, authEndpoint(async (_req, res) => {
    await disable2FA();
    res.json({ success: true, message: '2FA 已禁用' });
}));

// 验证 Token
router.get('/verify', authEndpoint(async (req, res) => {
    const status = await sessionStore.status(getAuthToken(req));
    if (status === 'setup') {
        return res.status(428).json({ valid: false, setupRequired: true, error: '请先创建管理员密码' });
    }
    if (status === 'missing') {
        return res.status(401).json({ valid: false, error: '未提供 Token' });
    }

    if (status !== 'authenticated') {
        return res.status(401).json({ valid: false, error: 'Token 已过期' });
    }

    res.json({ valid: true });
}));

// 登出接口
router.post('/logout', authEndpoint(async (req, res) => {
    const token = getAuthToken(req);
    if (token) {
        await sessionStore.revoke(token);
    }
    clearAuthCookie(res);
    res.json({ success: true });
}));

router.post('/change-password', requireAuth, credentialLimiter, async (req: Request, res: Response) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
        return res.status(400).json({ error: '请输入当前密码' });
    }
    const validationError = validateWebPassword(newPassword);
    if (validationError) return res.status(400).json({ error: validationError });
    try {
        await changeWebPasswordAndRevokeSessions(currentPassword, newPassword);
        clearAuthCookie(res);
        res.json({ success: true, sessionsRevoked: true, message: '密码已修改，所有设备需要重新登录' });
    } catch (error) {
        const message = error instanceof Error ? error.message : '修改密码失败';
        if (message === '当前密码不正确') return res.status(403).json({ code: 'INVALID_CURRENT_PASSWORD', error: message });
        if (/不能与|至少需要|过长/.test(message)) return res.status(400).json({ error: message });
        console.error('修改管理员密码失败:', error);
        res.status(500).json({ error: '修改密码失败' });
    }
});

router.post('/revoke-all', requireAuth, async (_req: Request, res: Response) => {
    try {
        const result = await query('DELETE FROM web_sessions');
        clearAuthCookie(res);
        res.json({
            success: true,
            revokedCount: result.rowCount || 0,
            message: '已退出所有设备',
        });
    } catch (error) {
        console.error('撤销全部 Web 会话失败:', error);
        res.status(500).json({ error: '退出所有设备失败' });
    }
});

// 检查认证初始化状态
router.get('/status', authEndpoint(async (req, res) => {
    const status = await sessionStore.status(getAuthToken(req));
    const setupRequired = status === 'setup';
    const telegramPinRequired = setupRequired && (await getEffectiveTelegramBotConfig()).configured;
    const authenticated = status === 'authenticated';
    res.json({ setupRequired, passwordRequired: true, telegramPinRequired, authenticated });
}));

// 生成签名 URL (需要认证)
router.post('/sign-url', requireAuth, (req: Request, res: Response) => {
    const { fileId, expiresIn = 300, type = 'preview' } = req.body; // 默认 5 分钟有效期

    if (!isUuid(fileId)) {
        return res.status(400).json({ error: '文件 ID 无效' });
    }

    const signedType = normalizeSignedUrlType(type);
    if (!signedType) {
        return res.status(400).json({ error: '签名类型无效' });
    }

    const expiresInSeconds = typeof expiresIn === 'string' ? Number(expiresIn) : expiresIn;
    if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
        return res.status(400).json({ error: '过期时间无效' });
    }

    const maxExpiresIn = MAX_SIGNED_URL_EXPIRES_IN_SECONDS[signedType];
    if (expiresInSeconds > maxExpiresIn) {
        return res.status(400).json({
            error: signedType === 'thumbnail'
                ? '缩略图签名有效期不能超过 24 小时'
                : '预览/下载签名有效期不能超过 1 小时',
            maxExpiresIn,
        });
    }

    const expires = Date.now() + (expiresInSeconds * 1000);
    const sign = generateSignature(fileId, signedType, expires);

    res.json({
        sign,
        expires,
        expiresIn: expiresInSeconds,
        type: signedType,
    });
});

// 认证中间件
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
    try {
        const status = await sessionStore.status(getAuthToken(req));
        if (status === 'setup') {
            return res.status(428).json({ error: '请先创建管理员密码', setupRequired: true });
        }
        if (status === 'missing') {
            return res.status(401).json({ error: '未授权访问' });
        }
        if (status !== 'authenticated') {
            return res.status(401).json({ error: 'Token 已过期，请重新登录' });
        }
    } catch (error) {
        return next(error);
    }

    next();
}

export default router;
