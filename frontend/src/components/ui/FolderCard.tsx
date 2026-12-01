import { Folder, Star, ChevronRight } from "./icons";
import { memo, useState, type SyntheticEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { FileMenu } from "./FileMenu";
import { type FileData } from "../../services/api";
import { ContextMenu, createFolderMenuItems } from "./ContextMenu";
import { useLongPress } from "../../hooks/useLongPress";
import { activateParentControl } from "../../services/keyboardActivation";

export interface FolderData {
    name: string;
    displayName?: string;
    files: FileData[];
    fileCount: number;
    coverFile?: FileData;
    latestDate?: string;
    isFavorite?: boolean;
}

interface FolderCardProps {
    folder: FolderData;
    onClick: (name: string) => void;
    onRename?: (name: string) => void;
    onToggleFavorite?: (name: string) => void;
    onDelete?: (name: string) => void;
    onMove?: (name: string) => void;
    isSelectionMode?: boolean;
    isSelected?: boolean;
    onSelect?: (name: string) => void;
    viewMode?: "grid" | "list";
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();
const childEvents = {
    onPointerDown: stopPropagation, onPointerUp: stopPropagation,
    onMouseDown: stopPropagation, onMouseUp: stopPropagation,
    onTouchStart: stopPropagation, onTouchEnd: stopPropagation,
    onClick: stopPropagation, onContextMenu: stopPropagation,
};

export const FolderCard = memo(function FolderCard({
    folder, onClick, onRename, onToggleFavorite, onDelete, onMove,
    isSelectionMode = false, isSelected = false, onSelect, viewMode = "grid",
}: FolderCardProps) {
    const { t } = useTranslation();
    const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>();
    const [failedThumbnail, setFailedThumbnail] = useState<string | null>(null);
    const coverFile = folder.coverFile;
    const thumbnailSrc = coverFile?.thumbnailUrl || (coverFile?.type === 'image' ? coverFile.previewUrl : undefined);
    const isFavorite = folder.isFavorite ?? (folder.files.length > 0 && folder.files.every(file => !!file.is_favorite));
    const hasActions = !!(onRename || onToggleFavorite || onDelete || onMove);
    const rename = onRename && (() => onRename(folder.name));
    const remove = onDelete && (() => onDelete(folder.name));
    const move = onMove && (() => onMove(folder.name));
    const toggleFavorite = onToggleFavorite && (() => onToggleFavorite(folder.name));
    const handleCardClick = () => isSelectionMode ? onSelect?.(folder.name) : onClick(folder.name);
    const handleContextMenu = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (isSelectionMode || !hasActions) return;
        setContextMenu({ x: event.clientX, y: event.clientY });
    };
    const longPressHandlers = useLongPress({ onLongPress: handleContextMenu, onClick: handleCardClick, threshold: 500 });

    return (
        <>
            <div
                role="button" tabIndex={0}
                aria-label={t(isSelectionMode ? 'files.ui.cards.selectFolder' : 'files.ui.cards.openFolder', { name: folder.displayName || folder.name })}
                aria-pressed={isSelectionMode ? isSelected : undefined}
                onKeyDown={event => activateParentControl(event, handleCardClick)}
                className={`tv-folder-card tv-folder-card--${viewMode}${isSelected ? ' is-selected' : ''}`}
                {...(isSelectionMode ? { onClick: handleCardClick } : longPressHandlers)}
                onContextMenu={handleContextMenu}
            >
                {isSelectionMode && (
                    <label className="tv-folder-selection" {...childEvents}>
                        <input type="checkbox" checked={isSelected} aria-label={t('files.ui.cards.selectFolder', { name: folder.name })} onChange={() => onSelect?.(folder.name)} />
                    </label>
                )}
                <div className="tv-folder-cover" aria-hidden="true">
                    {thumbnailSrc && failedThumbnail !== thumbnailSrc ? (
                        <><img src={thumbnailSrc} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailedThumbnail(thumbnailSrc)} /><Folder className="tv-folder-cover-mark" /></>
                    ) : <Folder />}
                </div>
                <div className="tv-folder-body">
                    <h3 title={folder.name}>{folder.displayName || folder.name}</h3>
                    <p>{t('uiAudit.inside')} {t('files.ui.cards.folderFiles', { count: folder.fileCount })}</p>
                </div>
                {isFavorite && <Star className="tv-folder-favorite" aria-label={t('file.favorite')} />}
                {!isSelectionMode && hasActions && (
                    <div className="tv-folder-actions" {...childEvents}>
                        <FileMenu name={folder.name} onRename={rename} onToggleFavorite={toggleFavorite} isFavorite={isFavorite} onDelete={remove} onMove={move} />
                    </div>
                )}
                {!isSelectionMode && <ChevronRight className="tv-folder-open" aria-hidden="true" />}
            </div>
            {contextMenu !== undefined && <ContextMenu
                x={contextMenu?.x ?? 0} y={contextMenu?.y ?? 0} isOpen={!!contextMenu}
                onClose={() => setContextMenu(null)}
                items={createFolderMenuItems(t, rename, toggleFavorite, isFavorite, remove, move)}
            />}
        </>
    );
});
