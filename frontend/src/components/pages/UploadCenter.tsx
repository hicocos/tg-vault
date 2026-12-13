import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Gauge, RotateCcw, ShieldCheck, Upload, XCircle } from "../ui/icons";
import type { QueueItem } from "../../hooks/useUploadQueue";
import type { UploadSummary } from "../../services/boundedUploadQueue";
import { UploadZone } from "../ui/UploadZone";
import type { UploadCapabilities } from "../../services/api";
import type { FolderDestinations } from "../../hooks/useFileBrowser";
import { Button } from "../ui/Button";
import { cn } from "../../lib/utils";
import { formatBytes } from "../../services/formatBytes";
import "./operations.css";
import "./upload-audit.css";

interface UploadCenterProps {
    onUpload: (files: File[], folder?: string) => void;
    summary: UploadSummary;
    capabilities: UploadCapabilities | null;
    storageTarget: { provider: string; account: string } | null;
    ready: boolean;
    storageConfigFailed: boolean;
    onRetryStorageConfig: () => void;
    destinations: FolderDestinations;
    queue: QueueItem[];
    recoveredUploadCount: number;
    onOpenQueue: () => void;
}

export const UploadCenter = ({ onUpload, summary, capabilities, storageTarget, ready, storageConfigFailed, onRetryStorageConfig, destinations, queue, recoveredUploadCount, onOpenQueue }: UploadCenterProps) => {
    const { t, i18n } = useTranslation();

    const [destination, setDestination] = useState("");
    const { active: activeCount, completed: completedCount } = summary;
    const failedCount = summary.failed + summary.cancelled;
    const batchFailed = summary.settled && failedCount > 0;
    const destinationOptions = useMemo(() => destinations.paths.map(folder => <option key={folder} value={folder}>{folder}</option>), [destinations.paths]);
    const recentItems = useMemo(() => queue.slice(-4).reverse(), [queue]);
    const threshold = capabilities ? Math.round(capabilities.simpleUploadThresholdBytes / 1024 / 1024) : null;
    const statusLabel: Record<QueueItem["status"], string> = {
        pending: t('management.upload.status.pending'), uploading: t('management.upload.status.uploading'), processing: t('management.upload.status.processing'),
        completed: t('management.upload.status.completed'), error: t('management.upload.status.error'), cancelled: t('management.upload.status.cancelled'),
    };
    const storageLabel = storageTarget ? `${storageTarget.provider} / ${storageTarget.account}` : storageConfigFailed ? null : t('management.upload.storageLoading');

    return (
        <section className="tv-operations op-upload-page" aria-labelledby="upload-center-title">
            <header className="tv-page-header op-page-heading">
                <div>
                    <h1 id="upload-center-title">{t('management.upload.title')}</h1>
                </div>
                {(queue.length > 0 || recoveredUploadCount > 0) && (
                    <Button variant="outline" className="op-action" onClick={onOpenQueue}>
                        <Gauge className="h-4 w-4" />{t('management.upload.manageQueue')}
                    </Button>
                )}
            </header>

            <section className="tv-panel op-panel op-upload-workbench">
                    <section className="op-upload-target-first" aria-labelledby="upload-settings-title">
                        <h2 id="upload-settings-title">{t('uiAudit.uploadSettings')}</h2>
                        <dl className="op-upload-storage"><div><dt>{t('management.upload.currentStorage')}</dt><dd data-upload-storage>{storageLabel}</dd></div></dl>
                        <label className="op-field" htmlFor="upload-destination">{t('management.upload.destination')}
                            <select id="upload-destination" data-testid="upload-destination" value={destination} onChange={event => setDestination(event.target.value)} disabled={!ready} aria-busy={destinations.loading} className="tv-field op-input">
                                <option value="">{t('appCopy.autoArchiveFolder')}</option>
                                {destinationOptions}
                            </select>
                        </label>
                    </section>
                    {destinations.error && <div className="op-notice op-notice--danger" role="alert">
                        <span>{destinations.error}</span>
                        <Button variant="outline" size="sm" onClick={destinations.reload}><RotateCcw aria-hidden="true" />{t('common.actions.retry')}</Button>
                    </div>}
                    {storageConfigFailed && <div className="op-notice op-notice--danger" role="alert">
                        <span>{t('appCopy.uploadStorageLoadFailed')}</span>
                        <Button variant="outline" size="sm" onClick={onRetryStorageConfig}><RotateCcw aria-hidden="true" />{t('common.actions.retry')}</Button>
                    </div>}
                    <UploadZone
                        onDrop={files => onUpload(files, destination || undefined)}
                        uploading={activeCount > 0}
                        uploadProgress={summary.progress}
                        destinationLabel={destination || undefined}
                        disabled={!ready}
                        batchFailed={batchFailed}
                    />
                    <section className="op-upload-settings" aria-labelledby="upload-capabilities-title">
                        <div className="op-upload-capability">
                            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                            <div>
                                <h2 id="upload-capabilities-title" className="sr-only">{t('uiAudit.uploadCapabilities')}</h2>
                                <p>{threshold ? t('management.upload.chunkThreshold', { size: threshold }) : t('management.upload.limitsLoading')}</p>
                            </div>
                        </div>
                        <details className="op-disclosure">
                            <summary>{t('management.upload.reliable.title')}</summary>
                            <div className="op-policy-list">
                                <p className="op-help">{t('management.upload.reliable.lockedDetail')}</p>
                                <div><RotateCcw className="h-4 w-4" /><div><h3>{t('management.upload.reliable.resumable')}</h3><p>{t('management.upload.reliable.resumableDetail')}</p></div></div>
                                <div><Gauge className="h-4 w-4" /><div><h3>{t('management.upload.reliable.concurrency')}</h3><p>{t('management.upload.reliable.concurrencyDetail')}</p></div></div>
                            </div>
                        </details>
                    </section>

                    {queue.length > 0 && <section className="op-upload-batch" aria-labelledby="upload-batch-title">
                        <div className="op-section-heading">
                            <div>
                                <h2 id="upload-batch-title">{t('management.upload.currentBatch')}</h2>
                                {(completedCount > 0 || failedCount > 0) && <p>{t('management.upload.batchSummary', { completed: completedCount, failed: failedCount })}</p>}
                            </div>
                            {queue.length > 0 && <Button variant="ghost" size="sm" onClick={onOpenQueue}>{t('management.upload.viewAll')}</Button>}
                        </div>
                        {activeCount > 0 && <div data-testid="upload-queue-summary" className="op-queue-summary" role="status" aria-label={t('management.upload.queue')}>
                            <span className="op-status-dot" aria-hidden="true" />
                            <span>{summary.retryAt
                                ? t('files.ui.uploadQueue.rateLimited', { time: new Date(summary.retryAt).toLocaleTimeString(i18n.resolvedLanguage) })
                                : t('management.upload.activeCount', { count: activeCount })}</span>
                        </div>}
                        {recentItems.length > 0 && (
                            <ul className="op-upload-list">
                                {recentItems.map(item => (
                                    <li key={item.id}>
                                        <button type="button" onClick={onOpenQueue} className="op-upload-item">
                                            <span className={cn('op-file-symbol', item.status === 'completed' && 'op-tone-success', ['error', 'cancelled'].includes(item.status) && 'op-tone-danger')}>
                                                {item.status === 'completed' ? <CheckCircle2 className="h-4 w-4" /> : ['error', 'cancelled'].includes(item.status) ? <XCircle className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
                                            </span>
                                            <span className="op-upload-item-main">
                                                <span className="op-item-title" title={item.name}>{item.name}</span>
                                                <span className="op-item-meta"><span>{statusLabel[item.status]}</span><span>{formatBytes(item.telemetry.totalBytes)}</span></span>
                                                {item.targetLabel && <span className="op-item-target" title={item.targetLabel}>{t('files.ui.uploadQueue.target', { target: item.targetLabel })}</span>}
                                                <span className={cn('op-progress', ['error', 'cancelled'].includes(item.status) && 'op-progress--danger')} role="progressbar" aria-label={item.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.min(100, item.progress))}>
                                                    <span style={{ width: `${Math.max(0, Math.min(100, item.progress))}%` }} />
                                                </span>
                                                {item.error && <span className="op-inline-error">{item.error}</span>}
                                            </span>
                                            <span className="op-upload-percent">{item.progress}%</span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>}
                    {recoveredUploadCount > 0 && <div className="op-upload-recovery">
                        <Button variant="outline" className="op-action" onClick={onOpenQueue}><RotateCcw className="h-4 w-4" />{t('management.upload.recoverableCount', { count: recoveredUploadCount })}</Button>
                    </div>}
            </section>
        </section>
    );
};
