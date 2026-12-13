import { API_BASE } from './config';
import { tr } from '../i18n/runtime';
import { apiActionErrorFromPayload } from './apiActionError';
import { invalidateSettingsRequests } from './settingsRequestCache';

export interface AuthStatus {
    authenticated?: boolean;
    setupRequired: boolean;
    passwordRequired: boolean;
    telegramPinRequired: boolean;
}

export const AUTH_SESSION_INVALIDATED_EVENT = 'tgvault:auth-session-invalidated';

export interface AuthSessionInvalidatedDetail {
    status: number;
}

export type TwoFactorInfo = { enabled: true } | { enabled: false; qrDataUrl?: string | null; expiresAt?: number };

function accountActionError(response: Response, data: { code?: string; error?: string }, fallback: string): string {
    if (response.status === 429) return apiActionErrorFromPayload(response, data, fallback).message;
    if (data.code === 'INVALID_CURRENT_PASSWORD') return tr('errors.services.auth.invalidCurrentPassword');
    if (data.code === 'INVALID_TOTP') return tr('errors.services.auth.invalidTotp');
    return data.error || fallback;
}

class AuthService {
    private readonly sessionEvents = typeof window !== 'undefined' && window.BroadcastChannel
        ? new BroadcastChannel(`tg-vault:session:${API_BASE}`) : null;

    private invalidateForAuthStatus(response: Response): boolean {
        if (response.status !== 401 && response.status !== 428) return false;
        this.invalidateSession(response.status);
        return true;
    }

    constructor() {
        // Cookie-only auth: clear legacy localStorage tokens if present.
        this.clearToken();
        if (this.sessionEvents) this.sessionEvents.onmessage = event => {
            if (event.data === 'signed-out') this.invalidateSession(401);
        };
    }

    private signedOut() {
        this.clearToken();
        this.sessionEvents?.postMessage('signed-out');
    }

    getToken(): string | null {
        return null;
    }

    setToken() {
        // Authentication is stored only in the HttpOnly tg_vault_token cookie.
    }

    clearToken() {
        invalidateSettingsRequests();
        try {
            localStorage.removeItem('tg_vault_token');
            localStorage.removeItem('tg_vault_token_expiry');
        } catch { /* Cookie authentication also works without localStorage. */ }
    }

    invalidateSession(status: number) {
        this.clearToken();
        window.dispatchEvent(new CustomEvent<AuthSessionInvalidatedDetail>(AUTH_SESSION_INVALIDATED_EVENT, { detail: { status } }));
    }

    onSessionInvalidated(listener: (detail: AuthSessionInvalidatedDetail) => void): () => void {
        const handle = (event: Event) => listener((event as CustomEvent<AuthSessionInvalidatedDetail>).detail);
        window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, handle);
        return () => window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, handle);
    }

    isAuthenticated(): boolean {
        // The backend /verify endpoint is the source of truth for the HttpOnly cookie.
        return true;
    }
    // 获取认证头
    getAuthHeaders(): HeadersInit {
        return {};
    }

    // 获取认证初始化状态
    async getAuthStatus(signal?: AbortSignal): Promise<AuthStatus> {
        const response = await fetch(`${API_BASE}/api/auth/status`, { credentials: 'include', signal });
        if (!response.ok) throw new Error(tr('errors.services.auth.statusFailed'));
        const data = await response.json();
        return {
            authenticated: typeof data.authenticated === 'boolean' ? data.authenticated : undefined,
            setupRequired: data.setupRequired === true,
            passwordRequired: data.passwordRequired !== false,
            telegramPinRequired: data.telegramPinRequired === true,
        };
    }

    // 兼容旧调用：检查是否需要密码
    async checkPasswordRequired(): Promise<boolean> {
        const status = await this.getAuthStatus();
        return status.passwordRequired;
    }

    // 首次启动创建唯一管理员凭证
    async setup(webPassword: string, telegramPin?: string): Promise<{ success: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/setup`, {
                credentials: 'include',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ webPassword, telegramPin }),
            });

            const data = await response.json();
            if (!response.ok) {
                return { success: false, error: accountActionError(response, data, tr('errors.services.auth.setupFailed')) };
            }

            this.setToken();
            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    // 登录
    async login(password: string): Promise<{ success: boolean; error?: string; requiresTOTP?: boolean }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/login`, {
                credentials: 'include',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password }),
            });

            const data = await response.json();

            if (!response.ok) {
                return { success: false, error: accountActionError(response, data, tr('errors.services.auth.loginFailed')) };
            }

            if (data.requiresTOTP) {
                return { success: true, requiresTOTP: true };
            }

            this.setToken();
            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    // 验证 TOTP
    async verifyTOTP(password: string, totpToken: string): Promise<{ success: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/verify-totp`, {
                credentials: 'include',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password, totpToken }),
            });

            const data = await response.json();

            if (!response.ok) {
                return { success: false, error: accountActionError(response, data, tr('errors.services.auth.verificationFailed')) };
            }

            this.setToken();
            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    // 验证 Token
    async verify(signal?: AbortSignal): Promise<boolean> {
        const response = await fetch(`${API_BASE}/api/auth/verify`, { credentials: 'include', signal });
        if (response.status === 401 || response.status === 428) {
            this.clearToken();
            return false;
        }
        if (!response.ok) throw new Error(tr('errors.services.auth.statusFailed'));
        return true;
    }

    // 登出
    async logout(): Promise<void> {
        const response = await fetch(`${API_BASE}/api/auth/logout`, { credentials: 'include', method: 'POST' });
        if (!response.ok || !(await response.json()).success) throw new Error(tr('errors.services.auth.logoutFailed'));
        this.signedOut();
    }

    async changePassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/change-password`, {
                credentials: 'include',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
                body: JSON.stringify({ currentPassword, newPassword }),
            });
            const data = await response.json().catch(() => ({}));
            if (this.invalidateForAuthStatus(response)) return { success: false, error: tr('errors.services.generic.sessionExpired') };
            if (!response.ok) return { success: false, error: accountActionError(response, data, tr('errors.services.auth.changePasswordFailed')) };
            this.signedOut();
            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    async revokeAllSessions(): Promise<{ success: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/revoke-all`, {
                credentials: 'include',
                method: 'POST',
                headers: this.getAuthHeaders(),
            });
            const data = await response.json().catch(() => ({}));
            if (this.invalidateForAuthStatus(response)) return { success: false, error: tr('errors.services.generic.sessionExpired') };
            if (!response.ok) return { success: false, error: data.error || tr('errors.services.auth.revokeSessionsFailed') };
            this.signedOut();
            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    // GET 只读状态，确认密码后才申请新的绑定。兼容旧后端时也不保留已启用的二维码。
    async get2FASetupInfo(password?: string, signal?: AbortSignal): Promise<TwoFactorInfo> {
        const response = await fetch(`${API_BASE}/api/auth/2fa-setup`, {
            credentials: 'include', signal,
            ...(password === undefined ? {} : {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password }),
            }),
        });
        if (this.invalidateForAuthStatus(response)) throw new Error(tr('errors.services.generic.sessionExpired'));
        const data = await response.json();
        if (!response.ok) {
            throw new Error(accountActionError(response, data, tr('errors.services.auth.getTwoFactorInfoFailed')));
        }
        if (data.enabled) return { enabled: true };
        if (password === undefined) return { enabled: false };
        return { enabled: false, qrDataUrl: data.qrDataUrl, expiresAt: Date.now() + data.expiresIn * 1000 };
    }

    // 激活 2FA
    async activate2FA(totpToken: string): Promise<{ success: boolean; expired?: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/2fa-activate`, {
                credentials: 'include',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...this.getAuthHeaders()
                },
                body: JSON.stringify({ totpToken }),
            });

            const data = await response.json();
            if (this.invalidateForAuthStatus(response)) return { success: false, error: tr('errors.services.generic.sessionExpired') };
            if (data.code === 'SETUP_EXPIRED') return { success: false, expired: true };
            if (!response.ok) {
                return { success: false, error: accountActionError(response, data, tr('errors.services.auth.activateTwoFactorFailed')) };
            }

            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }

    // 禁用 2FA
    async disable2FA(password: string): Promise<{ success: boolean; error?: string }> {
        try {
            const response = await fetch(`${API_BASE}/api/auth/2fa-disable`, {
                credentials: 'include',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...this.getAuthHeaders()
                },
                body: JSON.stringify({ password }),
            });

            const data = await response.json();
            if (this.invalidateForAuthStatus(response)) return { success: false, error: tr('errors.services.generic.sessionExpired') };
            if (!response.ok) {
                return { success: false, error: accountActionError(response, data, tr('errors.services.auth.disableTwoFactorFailed')) };
            }

            return { success: true };
        } catch {
            return { success: false, error: tr('errors.services.generic.network') };
        }
    }
}

export const authService = new AuthService();
export default authService;
