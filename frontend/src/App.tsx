import { MotionConfig } from 'framer-motion';
import { tr } from './i18n/runtime';
import { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef, lazy, Suspense } from "react";
import { AppLayout } from "./components/layout/AppLayout";
import { BotOfflineNotice } from "./components/layout/BotOfflineNotice";
import { Button } from "./components/ui/Button";
import type { FolderData } from "./components/ui/FolderCard";
import { Upload } from "./components/ui/icons";
import { useTranslation } from "react-i18next";
import type { FileTypeCategory } from "./components/ui/FileTypeFilter";
import type { NotificationType } from "./components/ui/Notification";
import { fileApi, type BatchDeletePreview, type BatchDeleteResult, type ChunkUploadSession, type FileData, type FileQueryOptions, type StorageConfig, type StorageStats as StorageStatsType } from "./services/api";
import { authService } from "./services/auth";
import { isUnauthorizedError } from "./services/apiActionError";
import { useUploadQueue } from "./hooks/useUploadQueue";
import { useFileBrowser, useFolderPaths } from "./hooks/useFileBrowser";
import { folderLeafName } from "./services/folderNavigation";
import { describeFileViewState } from "./services/fileViewState";
import { createUploadTargetSnapshot, uploadAccountName } from "./services/uploadTargetSnapshot";
import { StorageStatisticsSynchronization } from "./services/storageStatisticsSynchronization";
import { appRouteHref, isFileCategory, parseAppRoute, routeForCategory, routeForSettings, type AppRoute } from "./services/appRoute";
import type { SettingsSectionId } from "./components/pages/settingsSections";
import { IndeterminateSpinner } from "./components/ui/IndeterminateSpinner";
import { UploadCenter } from "./components/pages/UploadCenter";
import { errorMessage } from "./services/unknownError";
import { QB_CONFIG_CHANGED, qbittorrentClient } from './services/clients/qbittorrentClient';
import type { QbConfig } from './services/clients/qbittorrentClient';

const FILE_RENDER_WINDOW_SIZE = 200;

const AboutPage = lazy(() => import("./components/pages/AboutPage").then(module => ({ default: module.AboutPage })));
const FilesPage = lazy(() => import("./components/pages/FilesPage").then(module => ({ default: module.FilesPage })));
const DeleteAlert = lazy(() => import("./components/ui/DeleteAlert").then(module => ({ default: module.DeleteAlert })));
const RenameModal = lazy(() => import("./components/ui/RenameModal").then(module => ({ default: module.RenameModal })));
const MoveModal = lazy(() => import("./components/ui/MoveModal").then(module => ({ default: module.MoveModal })));
const ConfirmDialog = lazy(() => import("./components/ui/ConfirmDialog").then(module => ({ default: module.ConfirmDialog })));
const Notification = lazy(() => import("./components/ui/Notification").then(module => ({ default: module.Notification })));
const SettingsPage = lazy(() => import("./components/pages/SettingsPage").then(module => ({ default: module.SettingsPage })));
const McpSettings = lazy(() => import("./components/pages/McpSettings").then(module => ({ default: module.McpSettings })));
const TasksPage = lazy(() => import("./components/pages/TasksPage").then(module => ({ default: module.TasksPage })));
const SubscriptionCenter = lazy(() => import("./components/pages/SubscriptionCenter").then(module => ({ default: module.SubscriptionCenter })));
const QbittorrentPage = lazy(() => import('./components/pages/QbittorrentPage').then(module => ({ default: module.QbittorrentPage })));
const PreviewModal = lazy(() => import("./components/ui/PreviewModal").then(module => ({ default: module.PreviewModal })));
const UploadQueueModal = lazy(() => import("./components/ui/UploadQueueModal").then(module => ({ default: module.UploadQueueModal })));
const CreateFolderModal = lazy(() => import("./components/ui/CreateFolderModal").then(module => ({ default: module.CreateFolderModal })));

const LazyFallback = () => (
  <div className="flex min-h-32 items-center justify-center text-muted-foreground">
    <IndeterminateSpinner label={tr('files.loadingPage')} size="md" />
  </div>
);

interface AppProps {
  signOut: () => Promise<void>;
  markUnauthenticated: () => void;
}

function App({ signOut, markUnauthenticated }: AppProps) {
  const initialRoute = useMemo(() => parseAppRoute(window.location), []);

  const [cancellingRecoveredUpload, setCancellingRecoveredUpload] = useState<ChunkUploadSession | null>(null);
  const [storageStats, setStorageStats] = useState<StorageStatsType | null>(null);
  const [storageConfig, setStorageConfig] = useState<StorageConfig | null>(null);
  const [storageConfigFailed, setStorageConfigFailed] = useState(false);
  const storageStatisticsSynchronizationRef = useRef(new StorageStatisticsSynchronization());

  // 通知状态
  const [notification, setNotification] = useState<{
    show: boolean;
    message: string;
    type: NotificationType;
  }>({
    show: false,
    message: "",
    type: "info"
  });

  const closeNotification = useCallback(() => setNotification(prev => ({ ...prev, show: false })), []);
  const { t } = useTranslation();
  const [currentCategory, setCurrentCategory] = useState(() => initialRoute.kind === 'files' ? initialRoute.category : initialRoute.kind);
  const [taskAccountId, setTaskAccountId] = useState<string | null>(() => initialRoute.kind === 'tasks' ? initialRoute.accountId : null);
  const [qbConfig, setQbConfig] = useState<QbConfig | null>(null);
  const [qbConfigError, setQbConfigError] = useState<string | null>(null);
  const [qbConfigEpoch, setQbConfigEpoch] = useState(0);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [fileRenderWindow, setFileRenderWindow] = useState(0);
  const [selectedFile, setSelectedFile] = useState<FileData | null>(null);
  const [deletingFile, setDeletingFile] = useState<FileData | null>(null);
  const [pendingBatchDelete, setPendingBatchDelete] = useState<{ fileIds: string[]; folderNames: string[] } | null>(null);
  const [batchDeletePreview, setBatchDeletePreview] = useState<BatchDeletePreview | null>(null);
  const [batchDeleteResult, setBatchDeleteResult] = useState<BatchDeleteResult | null>(null);
  const [searchQuery, setSearchQuery] = useState(() => initialRoute.kind === 'files' ? initialRoute.query : '');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState(searchQuery);
  const [currentFolder, setCurrentFolder] = useState<string | null>(() => initialRoute.kind === 'files' ? initialRoute.folder : null); // selected folder
  const [browseStorage, setBrowseStorage] = useState(() => initialRoute.kind === 'files' ? initialRoute.storage : null);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>(() => initialRoute.kind === 'settings' ? initialRoute.section : 'general');

  // 重命名状态
  const [renamingFile, setRenamingFile] = useState<FileData | null>(null);
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);

  // 移动状态
  const [movingFile, setMovingFile] = useState<FileData | null>(null);
  const [movingFolder, setMovingFolder] = useState<string | null>(null);

  const [isCreateFolderModalOpen, setIsCreateFolderModalOpen] = useState(false);

  // 排序状态
  const [sortConfig, setSortConfig] = useState<{ key: 'name' | 'date'; direction: 'asc' | 'desc' }>({
    key: 'date',
    direction: 'desc'
  });

  // 多选状态
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>([]);
  const [selectedFolderNames, setSelectedFolderNames] = useState<string[]>([]);

  const clearFileInteractionState = useCallback(() => {
    setIsSelectionMode(false);
    setSelectedFileIds([]);
    setSelectedFolderNames([]);
    setSelectedFile(null);
    setDeletingFile(null);
    setPendingBatchDelete(null);
    setBatchDeletePreview(null);
    setBatchDeleteResult(null);
    setRenamingFile(null);
    setRenamingFolder(null);
    setMovingFile(null);
    setMovingFolder(null);
  }, []);

  const applyRoute = useCallback((route: AppRoute) => {
    clearFileInteractionState();
    setBrowseStorage(route.kind === 'files' ? route.storage : null);
    if (route.kind === 'files') {
      setCurrentCategory(route.category);
      setCurrentFolder(route.folder);
      setSearchQuery(route.query);
      setDebouncedSearchQuery(route.query);
      setTaskAccountId(null);
      return;
    }
    setCurrentCategory(route.kind);
    setCurrentFolder(null);
    setSearchQuery('');
    setDebouncedSearchQuery('');
    setTaskAccountId(route.kind === 'tasks' ? route.accountId : null);
    if (route.kind === 'settings') setSettingsSection(route.section);
  }, [clearFileInteractionState]);

  const navigateRoute = useCallback((route: AppRoute, replace = false) => {
    const href = appRouteHref(route);
    if (replace) window.history.replaceState({}, '', href);
    else window.history.pushState({}, '', href);
    applyRoute(route);
  }, [applyRoute]);

  useEffect(() => {
    if (initialRoute.needsReplace) navigateRoute(initialRoute, true);
    const handlePopState = () => applyRoute(parseAppRoute(window.location));
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [applyRoute, initialRoute, navigateRoute]);

  useEffect(() => {
    let active = true;
    let changed = false;
    const handleConfig = (event: Event) => {
      changed = true;
      setQbConfig((event as CustomEvent<QbConfig>).detail);
      setQbConfigError(null);
    };
    window.addEventListener(QB_CONFIG_CHANGED, handleConfig);
    void qbittorrentClient.getConfig().then(config => {
      if (active && !changed) { setQbConfig(config); setQbConfigError(null); }
    }).catch(cause => { if (active && !changed) setQbConfigError(errorMessage(cause)); });
    return () => { active = false; window.removeEventListener(QB_CONFIG_CHANGED, handleConfig); };
  }, [qbConfigEpoch]);

  useEffect(() => {
    if (currentCategory === 'downloads' && qbConfig?.enabled === false) navigateRoute(routeForSettings('general'), true);
  }, [currentCategory, navigateRoute, qbConfig]);

  const handleCategoryChange = useCallback((category: string) => {
    navigateRoute(routeForCategory(category));
  }, [navigateRoute]);

  const handleFileTypeChange = useCallback((category: FileTypeCategory) => {
    navigateRoute(routeForCategory(category, { folder: currentFolder, query: searchQuery, storage: browseStorage }));
  }, [browseStorage, currentFolder, navigateRoute, searchQuery]);

  const navigateFolder = useCallback((folder: string | null) => {
    navigateRoute(routeForCategory(currentCategory, { folder, query: searchQuery, storage: browseStorage }));
  }, [browseStorage, currentCategory, navigateRoute, searchQuery]);

  const syncCurrentFolderRoute = useCallback((folder: string | null) => {
    setCurrentFolder(folder);
    window.history.replaceState({}, '', appRouteHref(routeForCategory(currentCategory, { folder, query: searchQuery })));
  }, [currentCategory, searchQuery]);

  const updateSearchQuery = useCallback((query: string) => {
    clearFileInteractionState();
    setSearchQuery(query);
    if (!['upload', 'tasks', 'downloads', 'subscriptions', 'settings', 'mcp'].includes(currentCategory)) {
      window.history.replaceState({}, '', appRouteHref(routeForCategory(currentCategory, { folder: currentFolder, query, storage: browseStorage })));
    }
  }, [browseStorage, clearFileInteractionState, currentCategory, currentFolder]);

  const handleSettingsSectionChange = useCallback((section: SettingsSectionId) => {
    navigateRoute(routeForSettings(section));
  }, [navigateRoute]);

  const fileQuery = useMemo<FileQueryOptions | null>(() => {
    if (!isFileCategory(currentCategory)) return null;
    return {
      q: debouncedSearchQuery.trim(),
      storage: browseStorage,
      type: currentCategory === 'all' || currentCategory === 'favorites' ? undefined : currentCategory,
      folder: currentFolder,
      favorite: currentCategory === 'favorites' ? true : undefined,
      sort: sortConfig.key,
      direction: sortConfig.direction,
    };
  }, [browseStorage, currentCategory, currentFolder, debouncedSearchQuery, sortConfig]);

  const {
    files, folders: folderAggregations, hasMore: hasMoreFiles, loadingMore: loadingMoreFiles,
    loading, queryError, isStale, refresh: loadFiles, loadMore: loadMoreFiles, updateFiles,
    invalidate: invalidateFileQueryCache, refreshAfterMutation,
  } = useFileBrowser(fileQuery);
  const destinations = useFolderPaths(currentCategory === 'upload' || !!movingFile || !!movingFolder);
  const refreshFilesAfterMutation = useCallback(async () => {
    destinations.reload();
    await refreshAfterMutation();
  }, [destinations.reload, refreshAfterMutation]);

  // 加载存储统计
  const loadStorageStats = useCallback(async (expectedAccountId?: string | null) => {
    const request = storageStatisticsSynchronizationRef.current.begin(expectedAccountId);
    try {
      const stats = await fileApi.getStorageStats();
      const accepted = request.accept(stats);
      if (accepted) setStorageStats(stats);
      else if (expectedAccountId !== undefined) throw new Error(t('appCopy.storageAccountMismatch'));
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('加载存储统计失败:', error);
        if (expectedAccountId !== undefined) throw error;
      }
    }
  }, [t]);

  const handleStorageConfigChanged = useCallback((config: StorageConfig) => {
    const targetChanged = storageConfig !== null
      && (storageConfig.provider !== config.provider || storageConfig.activeAccountId !== config.activeAccountId);
    setStorageConfig(config);
    setStorageConfigFailed(false);
    if (targetChanged) {
      invalidateFileQueryCache();
      setStorageStats(null);
    }
  }, [storageConfig, invalidateFileQueryCache]);

  // 加载存储配置 (获取当前提供商)
  const loadStorageConfig = useCallback(async () => {
    setStorageConfigFailed(false);
    try {
      const config = await fileApi.getStorageConfig();
      setStorageConfig(config);
    } catch (error) {
      setStorageConfigFailed(true);
      console.error('加载存储配置失败:', error);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearchQuery(searchQuery), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    void loadStorageStats();
    void loadStorageConfig();
  }, [loadStorageStats, loadStorageConfig]);

  const providerLabels = useMemo<Record<string, string>>(() => ({
    local: t('appCopy.localStorage'),
    onedrive: 'OneDrive',
    google_drive: 'Google Drive',
    aliyun_oss: 'Alibaba Cloud OSS',
    s3: 'S3',
    webdav: 'WebDAV',
    openlist: 'OpenList',
  }), [t]);

  const activeStorageDisplay = useMemo(() => {
    if (!storageConfig) return null;
    const account = storageConfig.accounts.find(item => item.id === storageConfig.activeAccountId);
    return {
      provider: providerLabels[storageConfig.provider] || storageConfig.provider,
      account: account?.name || (storageConfig.provider === 'local' ? t('appCopy.localDirectory') : t('appCopy.unnamedAccount')),
    };
  }, [storageConfig, t, providerLabels]);

  const onUploaded = useCallback(() => Promise.all([refreshFilesAfterMutation(), loadStorageStats()]),
    [refreshFilesAfterMutation, loadStorageStats]);
  const uploads = useUploadQueue(onUploaded);
  const openUploadArchive = useCallback((archive: { storage: string; folder: string | null }) => {
    uploads.close();
    navigateRoute(routeForCategory('all', archive));
  }, [uploads.close, navigateRoute]);
  const handleLogout = async () => {
    try {
      await signOut();
    } catch {
      setNotification({ show: true, message: t('errors.services.auth.logoutFailed'), type: 'error' });
    }
  };

  const handleToggleFolderFavorite = useCallback(async (folderName: string, favorite: boolean) => {
    try {
      const result = await fileApi.setFolderFavorite(folderName, favorite);
      if (result.success) {
        await refreshAfterMutation();
        setNotification({
          show: true,
          message: t(result.isFavorite ? 'files.favoriteAdded' : 'files.favoriteRemoved'),
          type: 'success'
        });
      }
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('切换文件夹收藏状态失败:', error);
        setNotification({
          show: true,
          message: t('errors.fallback'),
          type: 'error'
        });
      }
    }
  }, [refreshAfterMutation, t]);

  const handleUploadCenterFiles = (files: File[], folder?: string) => {
    if (!storageConfig) {
      setNotification({ show: true, message: t('appCopy.uploadTargetUnavailable'), type: 'error' });
      return;
    }
    const target = createUploadTargetSnapshot(storageConfig, activeStorageDisplay?.provider || null, folder);
    void uploads.upload(files, target);
  };

  const handleResumeUpload = (session: ChunkUploadSession, file: File) => {
    if (file.name !== session.filename || file.size !== session.totalSize) {
      setNotification({ show: true, message: t('appCopy.resumeMismatch'), type: 'error' });
      return;
    }
    void uploads.upload([file], {
      provider: session.targetProvider,
      accountId: session.targetAccountId,
      accountName: session.targetAccountName,
      folder: session.folder,
      label: `${uploadAccountName(session.targetProvider, session.targetAccountName)} / ${session.folder || t('appCopy.autoArchiveFolder')}`,
    }, session);
  };

  const confirmCancelRecoveredUpload = async () => {
    const session = cancellingRecoveredUpload;
    if (!session) return;
    setCancellingRecoveredUpload(null);
    try {
      const cancellation = await fileApi.cancelChunkUpload(session.uploadId);
      if (cancellation === 'busy') {
        setNotification({ show: true, message: t('appCopy.uploadCompleting'), type: 'info' });
        return;
      }
      setNotification({
        show: true,
        message: cancellation === 'cancelled' ? t('appCopy.uploadSessionCancelled') : t('appCopy.uploadSessionEnded'),
        type: 'success',
      });
    } catch (error: unknown) {
      setNotification({ show: true, message: errorMessage(error, t('appCopy.cancelUploadFailed')), type: 'error' });
    } finally {
      await uploads.loadSessions();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingFile) return;
    try {
      await fileApi.deleteFile(deletingFile.id);
      updateFiles(list => list.filter(file => file.id !== deletingFile.id));
      setDeletingFile(null);
      setNotification({ show: true, message: t('files.deleted'), type: 'success' });
      await loadStorageStats();
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('删除失败:', error);
        setNotification({ show: true, message: errorMessage(error) || t('files.deleteFailed'), type: 'error' });
        throw error;
      }
    }
  };

  const performBatchDelete = async () => {
    if (!batchDeletePreview) return;
    try {
      const result = await fileApi.batchDelete(batchDeletePreview.confirmationToken);
      setBatchDeleteResult(result);

      // A 207 means the server already deleted some items. Always refresh server truth.
      await Promise.all([refreshFilesAfterMutation(), loadStorageStats()]);
      if (result.status === 'partial') {
        const failedIds = new Set(result.failedFiles.map(file => file.id));
        setSelectedFileIds(prev => prev.filter(id => failedIds.has(id)));
        const failedFolderNames = new Set(
          files.filter(file => failedIds.has(file.id) && file.folder).map(file => file.folder!),
        );
        setSelectedFolderNames(prev => prev.filter(name => failedFolderNames.has(name)));
        setNotification({ show: true, message: result.message, type: 'error' });
        return;
      }

      setSelectedFileIds([]);
      setSelectedFolderNames([]);
      setIsSelectionMode(false);
      setPendingBatchDelete(null);
      setBatchDeletePreview(null);
      setNotification({ show: true, message: result.message || t('appCopy.deleteComplete'), type: 'success' });
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('批量删除失败:', error);
        setNotification({ show: true, message: errorMessage(error) || t('appCopy.bulkDeleteFailed'), type: 'error' });
        throw error;
      }
    }
  };

  const handleBatchDelete = useCallback(async (fileIds: string[], folderNames: string[]) => {
    if (fileIds.length === 0 && folderNames.length === 0) return;
    try {
      const preview = await fileApi.previewBatchDelete(fileIds, folderNames);
      setBatchDeletePreview(preview);
      setBatchDeleteResult(null);
      setPendingBatchDelete({ fileIds, folderNames });
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        setNotification({ show: true, message: errorMessage(error) || t('appCopy.deletePreviewFailed'), type: 'error' });
      }
    }
  }, [t]);

  const deleteFolder = useCallback((name: string) => {
    void handleBatchDelete([], [name]);
  }, [handleBatchDelete]);

  // 切换收藏状态
  const handleToggleFavorite = useCallback(async (fileId: string) => {
    try {
      const result = await fileApi.toggleFavorite(fileId);
      if (result.success) {
        const markFavorite = (file: FileData) => file.id === fileId ? { ...file, is_favorite: result.isFavorite } : file;
        updateFiles(list => list.map(markFavorite));
        setSelectedFile(file => file && markFavorite(file));

        // 显示通知
        setNotification({
          show: true,
          message: t(result.isFavorite ? 'files.favoriteAdded' : 'files.favoriteRemoved'),
          type: 'success'
        });
      }
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('切换收藏状态失败:', error);
        setNotification({
          show: true,
          message: t('errors.fallback'),
          type: 'error'
        });
      }
    }
  }, [updateFiles, t]);

  const handleShare = async (password: string, expiration: string) => {
    if (selectedFileIds.length !== 1 || selectedFolderNames.length > 0) {
      throw new Error(t('files.shareSingleOnly'));
    }

    const fileId = selectedFileIds[0];
    try {
      const result = await fileApi.createShareLink(fileId, password, expiration);
      return result.link;
    } catch (error: unknown) {
      console.error("Share failed:", error);
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      }
      throw error;
    }
  };

  const toggleFileSelection = useCallback((id: string) => {
    setSelectedFileIds(prev =>
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  }, []);

  const toggleFolderSelection = useCallback((name: string) => {
    setSelectedFolderNames(prev =>
      prev.includes(name) ? prev.filter(n => n !== name) : [...prev, name]
    );
  }, []);

  // 重命名文件
  const handleFileRename = async (newName: string) => {
    if (!renamingFile) return;
    try {
      await fileApi.renameFile(renamingFile.id, newName);
      setRenamingFile(null);
      await refreshFilesAfterMutation();
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('重命名失败:', error);
        setNotification({
          show: true,
          message: errorMessage(error) || t('files.renameFailed'),
          type: 'error'
        });
      }
      throw error;
    }
  };

  // 重命名文件夹
  const handleFolderRename = async (newName: string) => {
    if (!renamingFolder) return;
    try {
      const result = await fileApi.renameFolder(renamingFolder, newName);
      const renamedPath = result.name;
      if (currentFolder && (currentFolder === renamingFolder || currentFolder.startsWith(`${renamingFolder}/`))) {
        syncCurrentFolderRoute(`${renamedPath}${currentFolder.slice(renamingFolder.length)}`);
      }
      setRenamingFolder(null);
      await refreshFilesAfterMutation();
    } catch (error: unknown) {
      if (isUnauthorizedError(error)) {
        authService.invalidateSession(error.status);
      } else {
        console.error('重命名文件夹失败:', error);
        setNotification({
          show: true,
          message: errorMessage(error) || t('appCopy.renameFolderFailed'),
          type: 'error'
        });
      }
      throw error;
    }
  };

  // 创建空文件夹
  const handleCreateFolder = async (folderName: string) => {
    try {
      const finalPath = currentFolder ? `${currentFolder}/${folderName}` : folderName;
      await fileApi.createFolder(finalPath);
      setNotification({
        show: true,
        message: t('files.folderCreated'),
        type: 'success'
      });
      // 刷新列表
      await refreshFilesAfterMutation();
    } catch (error: unknown) {
      console.error('创建文件夹失败:', error);
      setNotification({
        show: true,
        message: errorMessage(error, t('files.createFolderFailed')),
        type: 'error'
      });
      throw error;
    }
  };

  const folders = useMemo<FolderData[]>(() => {
    const children = folderAggregations.map(folder => ({ ...folder, displayName: folderLeafName(folder.name) }));
    if (sortConfig.key === 'name') {
      const collator = new Intl.Collator('zh-CN');
      const direction = sortConfig.direction === 'asc' ? 1 : -1;
      children.sort((a, b) => direction * collator.compare(a.displayName, b.displayName));
    }
    return children;
  }, [folderAggregations, sortConfig]);

  // 搜索、类型和目录由服务端统一筛选，分页顺序与游标一致。
  const displayedFileSource = useMemo(() => files.filter(file =>
    file.name !== '.folder' && (currentCategory !== 'favorites' || file.is_favorite)
  ), [files, currentCategory]);
  const fileRenderWindowCount = Math.max(1, Math.ceil(displayedFileSource.length / FILE_RENDER_WINDOW_SIZE));
  useLayoutEffect(() => setFileRenderWindow(0), [fileQuery]);
  useLayoutEffect(() => {
    setFileRenderWindow(value => Math.min(value, fileRenderWindowCount - 1));
  }, [fileRenderWindowCount, fileRenderWindow]);
  const loadNextBatch = async () => {
    const atEnd = fileRenderWindow === fileRenderWindowCount - 1;
    if (await loadMoreFiles() && atEnd) {
      setFileRenderWindow(current => current === fileRenderWindow ? current + 1 : current);
    }
  };
  const renderedFiles = useMemo(() => {
    const start = fileRenderWindow * FILE_RENDER_WINDOW_SIZE;
    return displayedFileSource.slice(start, start + FILE_RENDER_WINDOW_SIZE);
  }, [displayedFileSource, fileRenderWindow]);

  const mediaPreviewFiles = useMemo(() => displayedFileSource.filter(file =>
    file.type === 'image' || file.type === 'video'
  ), [displayedFileSource]);

  const fileViewState = useMemo(() => describeFileViewState({
    folder: currentFolder,
    query: searchQuery,
    category: currentCategory,
    error: queryError,
    stale: isStale,
  }), [currentFolder, searchQuery, currentCategory, queryError, isStale]);

  const handleMoveFile = async (destinationFolder: string | null) => {
    if (!movingFile) return;
    try {
      const result = await fileApi.moveFile(movingFile.id, destinationFolder);
      if (result.success) {
        await refreshFilesAfterMutation();
        setNotification({
          show: true,
          message: t("app.moveSuccess"),
          type: "success"
        });
      }
    } catch (error: unknown) {
      console.error("Move file failed:", error);
      setNotification({
        show: true,
        message: errorMessage(error) || t("app.moveFailed"),
        type: "error"
      });
      throw error;
    }
  };

  const handleMoveFolder = async (destinationFolder: string | null) => {
    if (!movingFolder) return;
    try {
      const result = await fileApi.moveFolder(movingFolder, destinationFolder);
      if (result.success) {
        const finalPath = result.folder;
        if (currentFolder && finalPath && (currentFolder === movingFolder || currentFolder.startsWith(`${movingFolder}/`))) {
          syncCurrentFolderRoute(`${finalPath}${currentFolder.slice(movingFolder.length)}`);
        }
        setNotification({
          show: true,
          message: t("app.moveSuccess"),
          type: "success"
        });
        await refreshFilesAfterMutation();
      }
    } catch (error: unknown) {
      console.error("Move folder failed:", error);
      setNotification({
        show: true,
        message: errorMessage(error) || t("app.moveFailed"),
        type: "error"
      });
      throw error;
    }
  };

  const previewFolderMove = useCallback((destinationFolder: string | null, signal: AbortSignal) => {
    if (!movingFolder) return Promise.reject(new Error(t('appCopy.folderMoveMissing')));
    return fileApi.previewMoveFolder(movingFolder, destinationFolder, signal);
  }, [movingFolder, t]);

  return (
    <MotionConfig reducedMotion="user">
      <AppLayout activeCategory={currentCategory} onCategoryChange={handleCategoryChange} storageStats={storageStats} onLogout={handleLogout} qbittorrentEnabled={qbConfig?.enabled === true}>
        <div className="flex min-w-0 flex-col min-h-full">
          <BotOfflineNotice settingsPolling={currentCategory === 'settings' && settingsSection === 'telegram'}
            onOpenSettings={() => navigateRoute(routeForSettings('telegram'))} />

          {/* Main Content Area */}
          {currentCategory === "about" ? (
            <Suspense fallback={<LazyFallback />}><AboutPage /></Suspense>
          ) : currentCategory === "mcp" ? (
            <Suspense fallback={<LazyFallback />}>
              <section className="settings-surface settings-page" aria-labelledby="ai-access-title">
                <header className="tv-page-header"><h1 id="ai-access-title">{t('mcp.nav')}</h1></header>
                <McpSettings />
              </section>
            </Suspense>
          ) : currentCategory === "settings" ? (
            <Suspense fallback={<LazyFallback />}>
              <SettingsPage
                storageStats={storageStats}
                onSignedOut={markUnauthenticated}
                onOpenTasksForAccount={(accountId) => navigateRoute({ kind: 'tasks', accountId, needsReplace: false })}
                onStorageConfigChanged={handleStorageConfigChanged}
                onStorageStatsRefresh={loadStorageStats}
                activeSection={settingsSection}
                onSectionChange={handleSettingsSectionChange}
              />
            </Suspense>
          ) : currentCategory === 'downloads' ? (
            qbConfig?.enabled ? <Suspense fallback={<LazyFallback />}><QbittorrentPage config={qbConfig} /></Suspense>
              : qbConfigError ? <div className="op-notice op-notice--danger" role="alert">{qbConfigError}<Button variant="outline" onClick={() => setQbConfigEpoch(epoch => epoch + 1)}>{t('qbittorrent.reload')}</Button></div> : <LazyFallback />
          ) : currentCategory === "subscriptions" ? (
            <Suspense fallback={<LazyFallback />}>
              <SubscriptionCenter onUnauthorized={markUnauthenticated} />
            </Suspense>
          ) : currentCategory === "tasks" ? (
            <Suspense fallback={<LazyFallback />}>
              <TasksPage onUnauthorized={markUnauthenticated} onOpenUploads={() => uploads.setOpen(true)} onShowAllTasks={() => navigateRoute(routeForCategory('tasks'))} initialAccountId={taskAccountId} qbittorrentEnabled={qbConfig?.enabled === true}
                onOpenArchive={(storage, folder) => navigateRoute(routeForCategory('all', { storage, folder }))}
              />
            </Suspense>
          ) : currentCategory === "upload" ? (
            <UploadCenter
              onUpload={handleUploadCenterFiles}
              summary={uploads.summary}
              capabilities={uploads.capabilities}
              storageTarget={activeStorageDisplay}
              ready={!!storageConfig}
              storageConfigFailed={storageConfigFailed}
              onRetryStorageConfig={() => void loadStorageConfig()}
              destinations={destinations}
              queue={uploads.items}
              recoveredUploadCount={uploads.recoveredSessions.length}
              onOpenQueue={() => uploads.setOpen(true)}
            />
          ) : (
            <Suspense fallback={<LazyFallback />}>
              <FilesPage
                currentCategory={currentCategory}
                currentFolder={currentFolder}
                browseStorageLabel={browseStorage === 'local' ? t('appCopy.localDirectory')
                  : browseStorage ? storageConfig?.accounts.find(account => account.id === browseStorage)?.name || browseStorage : null}
                onExitStorageBrowse={() => navigateRoute(routeForCategory('all'))}
                searchQuery={searchQuery}
                onSearchChange={updateSearchQuery}
                onFileTypeChange={handleFileTypeChange}
                onClearFilter={() => navigateRoute(routeForCategory('all', { folder: currentFolder, storage: browseStorage }))}
                sortConfig={sortConfig}
                onSort={key => setSortConfig(current => ({ key, direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc' }))}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                onUpload={() => handleCategoryChange('upload')}
                onRefresh={() => { void loadFiles(); void loadStorageStats(); }}
                onCreateFolder={() => setIsCreateFolderModalOpen(true)}
                onNavigateFolder={navigateFolder}
                folders={folders}
                renderedFiles={renderedFiles}
                displayedFileCount={displayedFileSource.length}
                loading={loading}
                initialEmpty={displayedFileSource.length === 0 && folders.length === 0}
                queryError={queryError}
                isStale={isStale}
                emptyKind={fileViewState.kind}
                onOpenFolder={navigateFolder}
                onRenameFolder={setRenamingFolder}
                onFavoriteFolder={handleToggleFolderFavorite}
                onMoveFolder={setMovingFolder}
                onDeleteFolder={storageConfig?.capabilities.userDelete !== false ? deleteFolder : undefined}
                onPreviewFile={setSelectedFile}
                onRenameFile={setRenamingFile}
                onFavoriteFile={handleToggleFavorite}
                onMoveFile={setMovingFile}
                onDeleteFile={storageConfig?.capabilities.userDelete !== false ? setDeletingFile : undefined}
                selection={{
                  active: isSelectionMode,
                  fileIds: selectedFileIds,
                  folderNames: selectedFolderNames,
                  onToggle: () => {
                    setIsSelectionMode(active => !active);
                    setSelectedFileIds([]);
                    setSelectedFolderNames([]);
                  },
                  onFile: toggleFileSelection,
                  onFolder: toggleFolderSelection,
                  onSelectVisible: (selected, visibleFolderNames) => {
                    // 全选仅作用于当前显示的文件和文件夹。
                    const visibleFileIds = renderedFiles.map(file => file.id);
                    setSelectedFileIds(current => selected
                      ? Array.from(new Set([...current, ...visibleFileIds]))
                      : current.filter(id => !visibleFileIds.includes(id)));
                    setSelectedFolderNames(current => selected
                      ? Array.from(new Set([...current, ...visibleFolderNames]))
                      : current.filter(name => !visibleFolderNames.includes(name)));
                  },
                }}
                pagination={{
                  renderWindow: fileRenderWindow,
                  windowCount: fileRenderWindowCount,
                  showWindowControls: displayedFileSource.length > FILE_RENDER_WINDOW_SIZE,
                  hasMore: hasMoreFiles,
                  loadingMore: loadingMoreFiles,
                  onPrevious: () => setFileRenderWindow(value => Math.max(0, value - 1)),
                  onNext: () => setFileRenderWindow(value => Math.min(fileRenderWindowCount - 1, value + 1)),
                  onLoadMore: loadNextBatch,
                }}
                bulkActions={{
                  isVisible: true,
                  selectedFilesCount: selectedFileIds.length,
                  selectedFoldersCount: selectedFolderNames.length,
                  selectedFileId: selectedFileIds.length === 1 ? selectedFileIds[0] : undefined,
                  onCancel: () => {
                    setIsSelectionMode(false);
                    setSelectedFileIds([]);
                    setSelectedFolderNames([]);
                  },
                  onMove: () => {
                    if (selectedFileIds.length === 1 && selectedFolderNames.length === 0) {
                      const file = files.find(item => item.id === selectedFileIds[0]);
                      if (file) setMovingFile(file);
                    } else if (selectedFileIds.length === 0 && selectedFolderNames.length === 1) {
                      setMovingFolder(selectedFolderNames[0]);
                    }
                  },
                  onDelete: () => void handleBatchDelete(selectedFileIds, selectedFolderNames),
                  onShare: handleShare,
                  shareCapabilities: storageConfig?.capabilities,
                  canDelete: storageConfig?.capabilities.userDelete !== false,
                }}
                uploadQueueAction={(uploads.items.length > 0 || uploads.recoveredSessions.length > 0) && !uploads.open ? (
                  <Button onClick={() => uploads.setOpen(true)}>
                    <Upload className="h-4 w-4" />
                    {t('files.uploadQueue', { count: uploads.summary.active + uploads.recoveredSessions.length })}
                  </Button>
                ) : null}
              />
            </Suspense>
          )}
        </div>

        <Suspense fallback={null}>
          {selectedFile && (
            <PreviewModal
              file={selectedFile}
              onClose={() => setSelectedFile(null)}
              onToggleFavorite={browseStorage ? undefined : handleToggleFavorite}
              files={mediaPreviewFiles}
              onNavigate={setSelectedFile}
            />
          )}
        </Suspense>

        <Suspense fallback={null}>
          {uploads.open && (
            <UploadQueueModal
              onClose={uploads.close}
              onCancel={uploads.cancel}
              onRetry={uploads.retry}
              isPaused={uploads.paused}
              onTogglePause={uploads.togglePause}
              items={uploads.items}
              summary={uploads.summary}
              recoveredSessions={uploads.recoveredSessions}
              onResumeSession={handleResumeUpload}
              onCancelSession={setCancellingRecoveredUpload}
              onOpenArchive={openUploadArchive}
            />
          )}
        </Suspense>

        <Suspense fallback={null}>
          {deletingFile && (
            <DeleteAlert
              isOpen
              onClose={() => setDeletingFile(null)}
              onConfirm={handleConfirmDelete}
              fileName={deletingFile.name}
            />
          )}
          {pendingBatchDelete && (
            <DeleteAlert
              isOpen
              onClose={() => { setPendingBatchDelete(null); setBatchDeletePreview(null); setBatchDeleteResult(null); }}
              onConfirm={performBatchDelete}
              itemCount={batchDeletePreview?.fileCount || 0}
              dataFileCount={batchDeletePreview?.dataFileCount || 0}
              placeholderCount={batchDeletePreview?.placeholderCount || 0}
              folderCount={batchDeletePreview?.folderCount || 0}
              totalSizeBytes={batchDeletePreview?.totalSizeBytes || 0}
              result={batchDeleteResult}
            />
          )}
          {cancellingRecoveredUpload && (
            <ConfirmDialog
              isOpen
              title={t('appCopy.cancelResumeTitle')}
              description={t('appCopy.cancelResumeDescription', { name: cancellingRecoveredUpload.filename })}
              confirmLabel={t('appCopy.cancelUpload')}
              onClose={() => setCancellingRecoveredUpload(null)}
              onConfirm={confirmCancelRecoveredUpload}
            />
          )}
          {renamingFile && (
            <RenameModal
              isOpen
              onClose={() => setRenamingFile(null)}
              onConfirm={handleFileRename}
              currentName={renamingFile.name}
              type="file"
            />
          )}
          {renamingFolder && (
            <RenameModal
              isOpen
              onClose={() => setRenamingFolder(null)}
              onConfirm={handleFolderRename}
              currentName={renamingFolder.split('/').pop() || ''}
              type="folder"
            />
          )}
          {isCreateFolderModalOpen && (
            <CreateFolderModal
              isOpen
              onClose={() => setIsCreateFolderModalOpen(false)}
              onConfirm={handleCreateFolder}
              currentFolder={currentFolder}
            />
          )}
          {(movingFile || movingFolder) && (
            <MoveModal
              isOpen
              onClose={() => {
                setMovingFile(null);
                setMovingFolder(null);
              }}
              onConfirm={async (dest) => {
                if (movingFile) await handleMoveFile(dest);
                else if (movingFolder) await handleMoveFolder(dest);
              }}
              currentFolder={movingFolder
                ? (movingFolder.includes('/') ? movingFolder.split('/').slice(0, -1).join('/') : null)
                : (movingFile?.folder || null)}
              destinations={destinations}
              title={movingFile ? t("file.move") : t("folder.move")}
              sourceFolder={movingFolder || undefined}
              isFolder={!!movingFolder}
              onPreview={movingFolder ? previewFolderMove : undefined}
            />
          )}
        </Suspense>
      </AppLayout>

      <Suspense fallback={null}>
        {notification.message && <Notification {...notification} onClose={closeNotification} />}
      </Suspense>
    </MotionConfig>
  );
}

export default App;
