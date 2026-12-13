import { useCallback, useEffect, useState } from 'react';
import { authService } from '../services/auth';

export interface AuthSessionState {
    phase: 'checking' | 'unavailable' | 'guest' | 'authenticated';
    setupRequired: boolean;
    telegramPinRequired: boolean;
}

export function useAuthSession(onInvalidated: () => void) {
    const [state, setState] = useState<AuthSessionState>({
        phase: 'checking',
        setupRequired: false,
        telegramPinRequired: false,
    });

    const markUnauthenticated = useCallback(() => {
        setState(previous => ({ ...previous, phase: 'guest' }));
        onInvalidated();
    }, [onInvalidated]);

    useEffect(() => authService.onSessionInvalidated(markUnauthenticated), [markUnauthenticated]);

    useEffect(() => {
        if (state.phase !== 'checking') return;
        const controller = new AbortController();
        const { signal } = controller;
        const check = async () => {
            try {
                const status = await authService.getAuthStatus(signal);
                const authenticated = !status.setupRequired
                    && (!status.passwordRequired || (status.authenticated ?? await authService.verify(signal)));
                if (signal.aborted) return;
                if (!authenticated) onInvalidated();
                setState({
                    phase: authenticated ? 'authenticated' : 'guest',
                    setupRequired: status.setupRequired,
                    telegramPinRequired: status.telegramPinRequired,
                });
            } catch {
                if (!signal.aborted) setState(previous => ({ ...previous, phase: 'unavailable' }));
            }
        };
        void check();
        return () => controller.abort();
    }, [onInvalidated, state.phase]);

    const retry = () => setState(previous => ({ ...previous, phase: 'checking' }));

    const login = useCallback(async (password: string, totpToken?: string) => {
        const result = totpToken
            ? await authService.verifyTOTP(password, totpToken)
            : await authService.login(password);
        if (result.success && !('requiresTOTP' in result && result.requiresTOTP)) {
            setState(previous => ({ ...previous, phase: 'authenticated' }));
        }
        return result;
    }, []);

    const setup = useCallback(async (webPassword: string, telegramPin?: string) => {
        const result = await authService.setup(webPassword, telegramPin);
        if (result.success) {
            setState({ setupRequired: false, telegramPinRequired: false, phase: 'authenticated' });
        }
        return result;
    }, []);

    const signOut = useCallback(async () => {
        await authService.logout();
        markUnauthenticated();
    }, [markUnauthenticated]);

    return { ...state, retry, login, setup, signOut, markUnauthenticated };
}
