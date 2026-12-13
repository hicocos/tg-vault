import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authService, type TwoFactorInfo } from '../../services/auth';
import { errorMessage } from '../../services/unknownError';
import { Button } from '../ui/Button';
import { Shield, ShieldCheck } from '../ui/icons';
import { SettingsRow } from './SettingsPresentation';

interface TwoFactorSettingsProps {
    requestInput: (message: string, title: string, inputType: 'password') => Promise<string | null>;
}

// 离开安全设置即卸载，避免切回时重新显示之前的二维码或验证码。
export function TwoFactorSettings({ requestInput }: TwoFactorSettingsProps) {
    const { t } = useTranslation();
    const [info, setInfo] = useState<TwoFactorInfo | null>(null);
    const [code, setCode] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(true);
    const configuring = info?.enabled === false && info.qrDataUrl !== undefined;
    const expiresAt = configuring ? info.expiresAt : undefined;

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        void authService.get2FASetupInfo(undefined, signal)
            .then(status => { if (!signal.aborted) setInfo(status); })
            .catch(reason => { if (!signal.aborted) setError(errorMessage(reason)); })
            .finally(() => { if (!signal.aborted) setBusy(false); });
        return () => controller.abort();
    }, []);

    useEffect(() => {
        if (!expiresAt || busy) return;
        const timer = window.setTimeout(() => {
            setInfo({ enabled: false });
            setCode('');
            setError(t('settings.cards.security.twoFactor.expired'));
        }, expiresAt - Date.now());
        return () => window.clearTimeout(timer);
    }, [expiresAt, busy, t]);

    const changeSetup = async () => {
        setError('');
        setCode('');
        if (configuring) {
            setInfo({ enabled: false });
            return;
        }
        setBusy(true);
        try {
            if (!info) {
                setInfo(await authService.get2FASetupInfo());
                return;
            }
            const password = await requestInput(
                t(info.enabled ? 'settings.cards.security.twoFactor.disablePrompt' : 'settings.cards.security.twoFactor.setupPrompt'),
                t(info.enabled ? 'settings.cards.security.twoFactor.disableTitle' : 'settings.cards.security.twoFactor.title'),
                'password',
            );
            if (!password) return;
            if (info.enabled) {
                const result = await authService.disable2FA(password);
                if (result.success) setInfo({ enabled: false });
                else setError(result.error || t('settings.cards.security.twoFactor.disableFailed'));
            } else {
                setInfo(await authService.get2FASetupInfo(password));
            }
        } catch (reason) {
            setError(errorMessage(reason));
        } finally {
            setBusy(false);
        }
    };

    const activate = async () => {
        setBusy(true);
        setError('');
        try {
            const result = await authService.activate2FA(code);
            setCode('');
            if (result.success) {
                setInfo({ enabled: true });
            } else if (result.expired) {
                setInfo(null);
                const status = await authService.get2FASetupInfo();
                setInfo(status);
                if (!status.enabled) setError(t('settings.cards.security.twoFactor.expired'));
            } else {
                setError(result.error || t('settings.cards.security.twoFactor.verificationFailed'));
            }
        } catch (reason) {
            setError(errorMessage(reason));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <SettingsRow
                icon={Shield}
                label={t('settings.cards.security.twoFactor.title')}
                description={t('settings.cards.security.twoFactor.description')}
                action={
                    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                        {info?.enabled && (
                            <span className="flex items-center gap-1.5 px-2 py-1 rounded bg-green-500/10 settings-text-success text-[12px] font-semibold">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                {t('settings.cards.security.twoFactor.enabled')}
                            </span>
                        )}
                        <Button size="sm" disabled={busy} onClick={changeSetup}
                            variant={info?.enabled ? 'ghost' : configuring ? 'outline' : 'default'}
                            className={info?.enabled ? 'text-destructive hover:bg-destructive/10' : undefined}>
                            {!info ? t(busy ? 'settings.cards.security.twoFactor.loading' : 'common.actions.retry')
                                : info.enabled ? t('settings.cards.security.twoFactor.disable')
                                    : t(configuring ? 'settings.cards.security.twoFactor.hide' : 'settings.cards.security.twoFactor.setup')}
                        </Button>
                    </div>
                }
            />
            {configuring && (
                <div className="bg-muted/30 border-t border-border/50 p-6 text-center">
                    <div className="w-full max-w-xs mx-auto space-y-4">
                        {info.qrDataUrl ? (
                            <>
                                <div className="settings-qr">
                                    <img src={info.qrDataUrl} alt={t('settings.cards.security.twoFactor.qrAlt')} className="w-48 h-48" />
                                </div>
                                <div className="space-y-2">
                                    <p className="text-[13px] font-medium">{t('settings.cards.security.twoFactor.scanTitle')}</p>
                                    <p className="text-[12px] text-muted-foreground">{t('settings.cards.security.twoFactor.scanDescription')}</p>
                                </div>
                            </>
                        ) : <p className="text-[13px]">{t('settings.cards.security.twoFactor.configured')}</p>}
                        <div className="pt-2 space-y-3">
                            {info.qrDataUrl && <p className="text-[13px] font-medium">{t('settings.cards.security.twoFactor.verifyTitle')}</p>}
                            <p className="text-[12px] text-muted-foreground">{t('settings.cards.security.twoFactor.verifyDescription')}</p>
                            <div className="settings-actions justify-center">
                                <input type="text" maxLength={6} autoComplete="one-time-code" inputMode="numeric"
                                    aria-label={t('settings.cards.security.twoFactor.verifyDescription')}
                                    value={code} aria-invalid={Boolean(error)} aria-describedby={error ? 'two-factor-error' : undefined}
                                    disabled={busy} onChange={event => {
                                        setError('');
                                        setCode(event.target.value.replace(/\D/g, ''));
                                    }}
                                    className="w-32 px-3 py-2 text-center text-lg tracking-widest font-mono" placeholder="000000"
                                />
                                <Button onClick={activate} disabled={busy || code.length !== 6}>
                                    {t(busy ? 'settings.cards.security.twoFactor.activating' : 'settings.cards.security.twoFactor.activate')}
                                </Button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {error && <p id="two-factor-error" role="alert" className="px-6 pb-4 text-center text-[13px] text-destructive">{error}</p>}
        </>
    );
}
