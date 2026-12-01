import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, FolderOpen, Upload } from "./icons";
import { useBackground } from "../../hooks/useBackground";

interface UploadZoneProps {
    onDrop: (files: File[]) => void;
    uploading?: boolean;
    uploadProgress?: number;
    destinationLabel?: string;
    disabled?: boolean;
    batchFailed?: boolean;
}

const isFileDrag = (event: DragEvent | globalThis.DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

export const UploadZone = ({ onDrop, uploading = false, uploadProgress = 0, destinationLabel, disabled = false, batchFailed = false }: UploadZoneProps) => {
    const { t } = useTranslation();
    const { background } = useBackground();
    const input = useRef<HTMLInputElement>(null);
    const descriptionId = useId();
    const [dragging, setDragging] = useState(false);
    const [completed, setCompleted] = useState(false);
    const wasUploading = useRef(uploading);
    const progress = Math.max(0, Math.min(100, Math.round(uploadProgress)));

    useEffect(() => {
        const finished = wasUploading.current && !uploading && !batchFailed;
        wasUploading.current = uploading;
        setCompleted(finished);
        if (finished) {
            const timer = window.setTimeout(() => setCompleted(false), 1600);
            return () => window.clearTimeout(timer);
        }
    }, [uploading, batchFailed]);

    useEffect(() => {
        const preventFileNavigation = (event: globalThis.DragEvent) => {
            if (isFileDrag(event)) event.preventDefault();
        };
        const reset = () => setDragging(false);
        window.addEventListener("dragover", preventFileNavigation);
        window.addEventListener("drop", preventFileNavigation);
        window.addEventListener("drop", reset);
        window.addEventListener("dragend", reset);
        return () => {
            window.removeEventListener("dragover", preventFileNavigation);
            window.removeEventListener("drop", preventFileNavigation);
            window.removeEventListener("drop", reset);
            window.removeEventListener("dragend", reset);
        };
    }, []);

    const receive = (files: FileList | null) => {
        if (!disabled && files?.length) onDrop(Array.from(files));
    };
    const over = dragging && !disabled;
    const status = over ? t("files.ui.uploadZone.release")
        : uploading ? (progress > 0 ? t("upload.uploading", { percent: progress }) : t("files.ui.uploadZone.processing"))
        : completed ? t("files.ui.uploadQueue.outcomeSuccess") : "";

    return (
        <div className="op-upload-drop" data-material={background} data-over={over} data-disabled={disabled}
            onDragEnter={event => { if (isFileDrag(event)) { event.preventDefault(); setDragging(!disabled); } }}
            onDragOver={event => {
                if (!isFileDrag(event)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = disabled ? "none" : "copy";
            }}
            onDragLeave={event => {
                if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
            }}
            onDrop={event => {
                if (!isFileDrag(event)) return;
                event.preventDefault();
                setDragging(false);
                receive(event.dataTransfer.files);
            }}
        >
            <input type="file" ref={input} multiple hidden disabled={disabled} onChange={event => {
                receive(event.currentTarget.files);
                event.currentTarget.value = "";
            }} />
            <div className="op-upload-folio" aria-hidden="true">
                <span className="op-upload-folio__back" />
                <span className="op-upload-folio__sheet" />
                <span className="op-upload-folio__front">{completed && !uploading && !over ? <Check weight="bold" /> : <Upload weight="bold" />}</span>
            </div>
            <div className="op-upload-drop__copy">
                <h3>{status || <>
                    <span className="op-upload-drop__desktop-title">{t("app.dropTitle")}</span>
                    <span className="op-upload-drop__touch-title">{t("upload.touchTitle")}</span>
                </>}</h3>
                <p id={descriptionId}>{t(uploading ? "upload.keepUsing" : "upload.anyFile")}</p>
                {destinationLabel && <p className="op-upload-drop__target">{t("files.ui.uploadZone.destination", { destination: destinationLabel })}</p>}
            </div>
            <button className="op-upload-drop__pick" type="button" disabled={disabled} aria-describedby={descriptionId} onClick={() => input.current?.click()}>
                <FolderOpen size={18} weight="bold" aria-hidden="true" />{t("uiAudit.choose")}
            </button>
            {uploading && <progress className="op-upload-drop__progress" max={100} value={progress} aria-label={t("files.ui.uploadZone.processing")} />}
            <span className="sr-only" role="status">{status}</span>
        </div>
    );
};
