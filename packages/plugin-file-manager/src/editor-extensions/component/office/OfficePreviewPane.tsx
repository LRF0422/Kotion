import React, { useEffect, useRef, useState } from "react";
import { Button, cn } from "@kn/ui";
import { useFileService, logger, type OfficePreviewHandle } from "@kn/common";
import { Download, FileQuestion, Loader2, RefreshCw } from "@kn/icon";
import { useI18n } from "../../../i18n/use-i18n";

export interface OfficePreviewPaneProps {
    /** File-center record id; preferred source for the authenticated download. */
    fileId?: string;
    fileName: string;
    /** Fallback source for records that have no file-center id. */
    url?: string;
    kind: "word" | "excel" | "ppt";
    onDownload: () => void;
    className?: string;
}

type Status = "loading" | "ready" | "error";

/**
 * Host for `FileService.renderOfficePreview`.
 *
 * All conversion/rendering lives in the host service; this component only
 * owns the element lifecycle, loading/error chrome and the download escape
 * hatch. That keeps the same capability available to attachments and future
 * plugins without duplicating the renderers.
 */
export const OfficePreviewPane: React.FC<OfficePreviewPaneProps> = ({
    fileId,
    fileName,
    url,
    kind,
    onDownload,
    className,
}) => {
    const fileService = useFileService();
    const { t } = useI18n();
    const hostRef = useRef<HTMLDivElement>(null);
    const [status, setStatus] = useState<Status>("loading");
    const [truncated, setTruncated] = useState(false);
    const [errorText, setErrorText] = useState("");
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;

        // Keep `this` bound to the service: the implementation reads its
        // private source-resolver after this call.
        const renderOfficePreview = fileService.renderOfficePreview?.bind(fileService);
        if (!renderOfficePreview) {
            host.innerHTML = "";
            setStatus("error");
            setErrorText("renderOfficePreview is not registered");
            return;
        }

        if (!fileId && !url) {
            host.innerHTML = "";
            setStatus("error");
            setErrorText("No preview source");
            return;
        }

        let disposed = false;
        let handle: OfficePreviewHandle | undefined;

        setStatus("loading");
        setErrorText("");
        setTruncated(false);
        host.innerHTML = "";

        // The dialog may still be animating open (clientWidth 0); fall back to
        // the viewport so a first render is never 0px wide. PPT slides are
        // capped at their natural desktop size.
        const viewportFallback = typeof window === "undefined"
            ? 800
            : Math.min(960, Math.max(280, window.innerWidth - 32));
        const measured = Math.max(280, Math.floor(host.clientWidth || viewportFallback));
        const width = kind === "ppt" ? Math.min(measured, 960) : measured;

        void renderOfficePreview(
            { fileId, url: fileId ? undefined : url },
            host,
            { fileName, kind, width, mode: "list" },
        )
            .then((rendered) => {
                if (disposed) {
                    rendered.destroy();
                    return;
                }
                handle = rendered;
                setTruncated(rendered.truncated === true);
                setStatus("ready");
            })
            .catch((error: unknown) => {
                if (disposed) return;
                logger.warn("Office preview failed", fileName, error);
                host.innerHTML = "";
                setErrorText(error instanceof Error ? error.message : String(error));
                setStatus("error");
            });

        return () => {
            disposed = true;
            handle?.destroy();
            host.innerHTML = "";
        };
    }, [attempt, fileId, fileName, fileService, kind, url]);

    const retry = () => setAttempt((value) => value + 1);

    return (
        <div className={cn("relative h-full w-full overflow-auto bg-muted/30", className)}>
            <div
                ref={hostRef}
                className="h-full w-full"
                data-testid="office-preview"
                aria-busy={status === "loading"}
            />

            {status === "loading" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/80">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                    <span className="text-xs text-muted-foreground">{t("preview.loadingDocument")}</span>
                </div>
            )}

            {status === "error" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-4 py-10 text-center">
                    <FileQuestion className="h-14 w-14 text-muted-foreground" />
                    <p className="max-w-[380px] text-sm text-muted-foreground">
                        {t("preview.officePreviewFailed")}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                        <Button variant="outline" onClick={retry} className="h-11 lg:h-8">
                            <RefreshCw className="mr-2 h-4 w-4" />
                            {t("preview.retry")}
                        </Button>
                        <Button onClick={onDownload} className="h-11 lg:h-8">
                            <Download className="mr-2 h-4 w-4" />
                            {t("preview.download")}
                        </Button>
                    </div>
                    {errorText && (
                        <p className="max-w-[420px] break-all text-[11px] text-muted-foreground/70" title={errorText}>
                            {errorText}
                        </p>
                    )}
                </div>
            )}

            {status === "ready" && truncated && (
                <div className="pointer-events-none absolute bottom-2 right-2 z-10 rounded bg-foreground/75 px-2 py-1 text-[11px] text-background">
                    {t("preview.officePreviewTruncated")}
                </div>
            )}
        </div>
    );
};