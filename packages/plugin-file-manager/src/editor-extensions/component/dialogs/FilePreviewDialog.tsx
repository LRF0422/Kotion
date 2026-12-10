import React, { useEffect, useMemo, useState } from "react";
import { Button, cn } from "@kn/ui";
import { useFileService, type FileAccessUrls } from "@kn/common";
import { Check, Copy, Download, ExternalLink, FileQuestion, Loader2, RefreshCw } from "@kn/icon";
import { FileItem } from "../FileContext";
import { FileManagerDialogShell } from "../FileManagerDialogShell";
import { MediaPlayer } from "../media/MediaPlayer";
import { useResolvedMediaKind } from "../media/useResolvedMediaKind";
import { OfficePreviewPane } from "../office/OfficePreviewPane";
import {
    getPreviewKind,
    formatFileSize,
    isOfficePreviewKind,
    type PreviewKind,
} from "../../../utils/fileUtils";
import { decodeTextBytes, looksBinary, readPreviewBytes } from "../../../utils/text-preview";
import { useI18n } from "../../../i18n/use-i18n";

export interface FilePreviewDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    file: FileItem | null;
    /** Download the file (falls back to opening the URL when not provided) */
    onDownload?: (file: FileItem) => void;
    /** Optional pre-resolved URL (e.g. absolute http links); overrides fileService resolution */
    url?: string;
}

/** Inline preview for files in the file manager and editor attachments. */
export const FilePreviewDialog: React.FC<FilePreviewDialogProps> = ({
    open,
    onOpenChange,
    file,
    onDownload,
    url: urlOverride,
}) => {
    const fileService = useFileService();
    const [loading, setLoading] = useState(true);
    const [errored, setErrored] = useState(false);
    const [urlVersion, setUrlVersion] = useState(0);
    const [pdfObjectUrl, setPdfObjectUrl] = useState("");
    const [fileAccess, setFileAccess] = useState<FileAccessUrls | null>(null);
    const [accessLoading, setAccessLoading] = useState(false);
    const [accessErrored, setAccessErrored] = useState(false);
    const [textContent, setTextContent] = useState("");
    const [textTruncated, setTextTruncated] = useState(false);
    const [textBinary, setTextBinary] = useState(false);
    const [textLoading, setTextLoading] = useState(false);
    const [textErrored, setTextErrored] = useState(false);
    const [copied, setCopied] = useState(false);
    const { t } = useI18n();

    const kind: PreviewKind = file && !file.isFolder
        ? getPreviewKind(file.name, file.mediaType)
        : "none";
    const officeKind = isOfficePreviewKind(kind) ? kind : null;
    const shouldLoadPdfBlob = kind === "pdf"
        && !urlOverride
        && !!file?.id
        && !!fileService.getFileBlob;
    // Fetch text records as a blob instead of pointing an iframe at the raw
    // download URL: the storage endpoint sends no Content-Type/Disposition, so
    // browsers treat it as a download rather than an inline document.
    const shouldLoadTextBlob = kind === "text"
        && !urlOverride
        && !!file?.id
        && !!fileService.getFileBlob;
    const shouldLoadFileAccess = (kind === "video" || kind === "audio" || kind === "media")
        && !urlOverride
        && !!file?.id
        && !!fileService.getFileAccessUrls;

    const remoteUrl = useMemo(() => {
        if (urlOverride) return urlOverride;
        if (shouldLoadFileAccess) return fileAccess?.previewUrl ?? "";
        if (!file || !file.path) return "";
        return fileService.getDownloadUrl(file.path);
    }, [file, fileAccess?.previewUrl, fileService, shouldLoadFileAccess, urlOverride, urlVersion]);
    const url = shouldLoadPdfBlob ? pdfObjectUrl : remoteUrl;

    useEffect(() => {
        if (!open || !shouldLoadPdfBlob || !file?.id || !fileService.getFileBlob) {
            setPdfObjectUrl("");
            return;
        }

        let disposed = false;
        let objectUrl = "";
        setPdfObjectUrl("");
        setLoading(true);
        setErrored(false);

        const loadPdf = async () => {
            try {
                const downloaded = await fileService.getFileBlob!(String(file.id));
                const pdfBlob = !downloaded.type || downloaded.type === "application/octet-stream"
                    ? new Blob([downloaded], { type: "application/pdf" })
                    : downloaded;
                objectUrl = URL.createObjectURL(pdfBlob);
                if (disposed) {
                    URL.revokeObjectURL(objectUrl);
                    return;
                }
                setPdfObjectUrl(objectUrl);
            } catch {
                if (!disposed) {
                    setLoading(false);
                    setErrored(true);
                }
            }
        };

        void loadPdf();
        return () => {
            disposed = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [file?.id, fileService, open, shouldLoadPdfBlob, urlVersion]);

    useEffect(() => {
        if (!open || !shouldLoadFileAccess || !file?.id || !fileService.getFileAccessUrls) {
            setFileAccess(null);
            setAccessLoading(false);
            setAccessErrored(false);
            return;
        }

        let disposed = false;
        setFileAccess(null);
        setAccessLoading(true);
        setAccessErrored(false);

        const loadFileAccess = async () => {
            try {
                const access = await fileService.getFileAccessUrls!(String(file.id));
                if (!disposed) setFileAccess(access);
            } catch {
                if (!disposed) setAccessErrored(true);
            } finally {
                if (!disposed) setAccessLoading(false);
            }
        };

        void loadFileAccess();
        return () => {
            disposed = true;
        };
    }, [file?.id, fileService, open, shouldLoadFileAccess, urlVersion]);

    useEffect(() => {
        if (!open || !shouldLoadTextBlob || !file?.id || !fileService.getFileBlob) {
            setTextContent("");
            setTextTruncated(false);
            setTextBinary(false);
            setTextLoading(false);
            setTextErrored(false);
            return;
        }

        let disposed = false;
        setTextContent("");
        setTextTruncated(false);
        setTextBinary(false);
        setTextLoading(true);
        setTextErrored(false);

        const loadText = async () => {
            try {
                const blob = await fileService.getFileBlob!(String(file.id));
                const { bytes, truncated } = await readPreviewBytes(blob);
                if (disposed) return;
                if (looksBinary(bytes)) {
                    setTextBinary(true);
                    return;
                }
                setTextContent(decodeTextBytes(bytes));
                setTextTruncated(truncated);
            } catch {
                if (!disposed) setTextErrored(true);
            } finally {
                if (!disposed) setTextLoading(false);
            }
        };

        void loadText();
        return () => {
            disposed = true;
        };
    }, [file?.id, fileService, open, shouldLoadTextBlob, urlVersion]);

    const mediaResolution = useResolvedMediaKind(kind, url, open && !!file);

    useEffect(() => {
        if (open) {
            setCopied(false);
            setLoading(kind === "image" || kind === "pdf" || (kind === "text" && !shouldLoadTextBlob));
            setErrored(false);
        }
    }, [open, url, kind, shouldLoadTextBlob]);

    if (!file) return null;

    const openInNewTab = () => {
        if (url) window.open(url, "_blank", "noopener,noreferrer");
    };

    const handleDownload = () => {
        if (fileAccess?.downloadUrl) {
            window.open(fileAccess.downloadUrl, "_blank", "noopener,noreferrer");
            return;
        }
        if (shouldLoadPdfBlob && pdfObjectUrl) {
            const anchor = document.createElement("a");
            anchor.href = pdfObjectUrl;
            anchor.download = file.name;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            return;
        }
        if (onDownload) onDownload(file);
        else if (url) openInNewTab();
        else if (remoteUrl) window.open(remoteUrl, "_blank", "noopener,noreferrer");
    };

    const retryMedia = () => setUrlVersion((version) => version + 1);
    const retryClassification = () => {
        retryMedia();
        mediaResolution.retry();
    };

    const copyText = async () => {
        if (!textContent) return;
        try {
            await navigator.clipboard.writeText(textContent);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard access can be denied (permissions / insecure context).
        }
    };

    const renderTextBody = () => {
        // Records without a file-center id fall back to the inline frame.
        if (!shouldLoadTextBlob) {
            return (
                <div className="relative h-full min-h-[200px] w-full p-2 md:p-4">
                    {loading && <LoadingSpinner message={t('preview.loadingMedia')} overlay />}
                    <iframe
                        src={url}
                        title={file.name}
                        className="h-full w-full rounded-md border bg-white"
                        onLoad={() => setLoading(false)}
                        onError={() => {
                            setLoading(false);
                            setErrored(true);
                        }}
                    />
                </div>
            );
        }

        if (textErrored) {
            return (
                <FallbackBody
                    message={t('preview.textLoadFailed')}
                    onDownload={handleDownload}
                    onRetry={retryMedia}
                />
            );
        }
        if (textBinary) {
            return <FallbackBody message={t('preview.binaryFile')} onDownload={handleDownload} />;
        }
        if (textLoading) {
            return <LoadingSpinner message={t('preview.loadingText')} />;
        }

        return (
            <div className="flex h-full min-h-[200px] w-full flex-col overflow-hidden p-2 md:p-4">
                <div className="relative flex-1 overflow-hidden rounded-md border bg-muted/30">
                    <pre
                        className="h-full w-full overflow-auto whitespace-pre p-3 text-left font-mono text-xs leading-relaxed text-foreground md:text-sm"
                        data-testid="text-preview"
                    >
                        {textContent}
                    </pre>
                </div>
                {textTruncated && (
                    <p className="shrink-0 pt-2 text-center text-xs text-muted-foreground">
                        {t('preview.textTruncated')}
                    </p>
                )}
            </div>
        );
    };

    const renderBody = () => {
        // Office documents are converted in the browser by the host file
        // service. They do not need a remote URL when a file-center id exists,
        // so handle them before the generic "no url" fallback.
        if (officeKind) {
            if (!file?.id && !url) {
                return <FallbackBody message={t('preview.officePreviewNoSource')} onDownload={handleDownload} />;
            }
            return (
                <OfficePreviewPane
                    fileId={file?.id ? String(file.id) : undefined}
                    fileName={file.name}
                    url={file?.id ? undefined : url || undefined}
                    kind={officeKind}
                    onDownload={handleDownload}
                />
            );
        }

        if (kind === "pdf" && shouldLoadPdfBlob) {
            if (errored) {
                return (
                    <FallbackBody
                        message={t('preview.mediaLoadFailed')}
                        onDownload={handleDownload}
                        onRetry={retryMedia}
                    />
                );
            }
            if (!url) {
                return <LoadingSpinner message={t('preview.loadingMedia')} />;
            }
        }

        // Text records are fetched as a blob, so they do not need a remote URL.
        if (kind === "text" && shouldLoadTextBlob) {
            return renderTextBody();
        }

        if (shouldLoadFileAccess) {
            if (accessErrored) {
                return (
                    <FallbackBody
                        message={t('preview.mediaLoadFailed')}
                        onDownload={handleDownload}
                        onRetry={retryMedia}
                    />
                );
            }
            if (accessLoading || !fileAccess) {
                return <LoadingSpinner message={t('preview.loadingMedia')} />;
            }
        }

        if (!url) {
            return <FallbackBody message={t('preview.noPreview')} onDownload={handleDownload} />;
        }

        if (kind === 'media') {
            if (mediaResolution.status === 'probing') {
                return <LoadingSpinner message={t('preview.identifyingMedia')} />;
            }
            if (mediaResolution.status === 'error' || !mediaResolution.kind) {
                return (
                    <FallbackBody
                        message={t('preview.mediaIdentificationFailed')}
                        onDownload={handleDownload}
                        onRetry={retryClassification}
                    />
                );
            }
        }

        const resolvedMediaKind = mediaResolution.kind;
        if (resolvedMediaKind) {
            return (
                <MediaPlayer
                    key={`${url}:${urlVersion}`}
                    kind={resolvedMediaKind}
                    src={url}
                    label={file.name}
                    sizeLabel={file.size !== undefined ? formatFileSize(file.size) : undefined}
                    onDownload={handleDownload}
                    onRetry={retryMedia}
                />
            );
        }

        switch (kind) {
            case "image":
                return (
                    <div className="relative flex h-full min-h-[200px] w-full items-center justify-center overflow-hidden p-4">
                        {loading && <LoadingSpinner message={t('preview.loadingMedia')} overlay />}
                        <img
                            src={url}
                            alt={file.name}
                            className={cn(
                                "max-h-full max-w-full rounded-md object-contain",
                                loading && "opacity-0",
                                errored && "hidden",
                            )}
                            onLoad={() => setLoading(false)}
                            onError={() => {
                                setLoading(false);
                                setErrored(true);
                            }}
                        />
                        {errored && <FallbackBody message={t('preview.failedImage')} onDownload={handleDownload} />}
                    </div>
                );
            case "pdf":
                return (
                    <div className="relative h-full min-h-[200px] w-full p-2 md:p-4">
                        {loading && <LoadingSpinner message={t('preview.loadingMedia')} overlay />}
                        <iframe
                            src={url}
                            title={file.name}
                            className="h-full w-full rounded-md border bg-white"
                            onLoad={() => setLoading(false)}
                            onError={() => {
                                setLoading(false);
                                setErrored(true);
                            }}
                        />
                    </div>
                );
            case "text":
                return renderTextBody();
            default:
                return <FallbackBody message={t('preview.cannotPreview')} onDownload={handleDownload} />;
        }
    };

    const compactAudio = mediaResolution.kind === 'audio';

    return (
        <FileManagerDialogShell
            open={open}
            onOpenChange={onOpenChange}
            title={file.name}
            description={file.size !== undefined ? formatFileSize(file.size) : undefined}
            contentClassName={cn(
                "md:max-w-[1120px]",
                compactAudio && "md:h-[520px] md:max-h-[calc(100dvh-3rem)] md:max-w-[820px]",
            )}
            bodyClassName="flex flex-col"
        >
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
                {renderBody()}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t bg-background px-4 py-3">
                {kind === "text" && !!textContent && (
                    <Button variant="outline" onClick={copyText} className="h-11 lg:h-8">
                        {copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
                        {copied ? t('preview.copied') : t('preview.copy')}
                    </Button>
                )}
                <Button
                    variant="outline"
                    onClick={openInNewTab}
                    disabled={!url}
                    className="h-11 lg:h-8"
                >
                    <ExternalLink className="mr-2 h-4 w-4" />
                    {t('preview.openInNewTab')}
                </Button>
                <Button onClick={handleDownload} className="h-11 lg:h-8">
                    <Download className="mr-2 h-4 w-4" />
                    {t('preview.download')}
                </Button>
            </div>
        </FileManagerDialogShell>
    );
};

const LoadingSpinner: React.FC<{ message?: string; overlay?: boolean }> = ({ message, overlay = false }) => (
    <div
        className={cn("flex h-full w-full flex-col items-center justify-center gap-2", overlay && "absolute inset-0")}
        aria-live="polite"
    >
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        {message && <span className="text-xs text-muted-foreground">{message}</span>}
    </div>
);

const FallbackBody: React.FC<{
    message: string;
    onDownload: () => void;
    onRetry?: () => void;
}> = ({ message, onDownload, onRetry }) => {
    const { t } = useI18n();
    return (
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center" role="alert">
            <FileQuestion className="h-14 w-14 text-muted-foreground" />
            <p className="max-w-[360px] text-sm text-muted-foreground">{message}</p>
            <div className="flex flex-wrap justify-center gap-2">
                {onRetry && (
                    <Button variant="outline" onClick={onRetry} className="h-11 lg:h-8">
                        <RefreshCw className="mr-2 h-4 w-4" />
                        {t('preview.retry')}
                    </Button>
                )}
                <Button onClick={onDownload} className="h-11 lg:h-8">
                    <Download className="mr-2 h-4 w-4" />
                    {t('preview.download')}
                </Button>
            </div>
        </div>
    );
};
