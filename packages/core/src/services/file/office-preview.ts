import type {
    OfficePreviewHandle,
    OfficePreviewKind,
    OfficePreviewOptions,
} from "@kn/common";

/**
 * Client-side Office preview capability.
 *
 * Everything here runs in the browser. The heavy renderers (`docx-preview`,
 * `xlsx`, `pptx-preview`) are loaded through dynamic imports by the individual
 * renderers, so importing the host's file service never pulls them into the
 * initial chunk.
 *
 * Only OOXML/ODF formats that a browser renderer can actually parse are
 * accepted. Legacy binary formats (`.doc`, `.ppt`) are rejected on purpose:
 * pretending to preview them would only produce a confusing error.
 */

// Keep these extension lists in sync with the file-manager UI's
// `packages/plugin-file-manager/src/utils/fileUtils.ts`, which needs the same
// mapping to decide whether to show a Preview action.
const WORD_EXTENSIONS = new Set(["docx", "docm", "dotx"]);
const EXCEL_EXTENSIONS = new Set(["xlsx", "xlsm", "xlsb", "xls", "ods"]);
const PPT_EXTENSIONS = new Set(["pptx", "pptm", "ppsx", "potx"]);

const WORD_MIME_TYPES = new Set([
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-word.document.macroenabled.12",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
]);
const EXCEL_MIME_TYPES = new Set([
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "application/vnd.oasis.opendocument.spreadsheet",
]);
const PPT_MIME_TYPES = new Set([
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12",
    "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
]);

const officeKindForExtension = (extension: string): OfficePreviewKind | null => {
    if (WORD_EXTENSIONS.has(extension)) return "word";
    if (EXCEL_EXTENSIONS.has(extension)) return "excel";
    if (PPT_EXTENSIONS.has(extension)) return "ppt";
    return null;
};

const officeKindForMimeType = (mimeType: string): OfficePreviewKind | null => {
    const normalized = mimeType.split(";", 1)[0].trim().toLowerCase();
    if (WORD_MIME_TYPES.has(normalized)) return "word";
    if (EXCEL_MIME_TYPES.has(normalized)) return "excel";
    if (PPT_MIME_TYPES.has(normalized)) return "ppt";
    return null;
};

/** Lower-case extension of the last path segment (query/hash stripped). */
export const officePreviewExtension = (fileName: string | null | undefined): string => {
    if (typeof fileName !== "string") return "";
    const path = fileName.split(/[?#]/, 1)[0];
    const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
    const dot = base.lastIndexOf(".");
    return dot >= 0 ? base.slice(dot + 1).trim().toLowerCase() : "";
};

/**
 * Resolve which client-side renderer can handle `fileName`.
 *
 * Extension wins over the supplied MIME type (MIME labels from the backend are
 * often coarse). MIME is only consulted when the extension is unknown, which
 * covers records saved without a suffix.
 *
 * `null` means "no browser renderer" — the caller should fall back to download.
 */
export const resolveOfficePreviewKind = (
    fileName: string | null | undefined,
    mediaType?: string | null,
): OfficePreviewKind | null => {
    const extension = officePreviewExtension(fileName);
    const byExtension = officeKindForExtension(extension);
    if (byExtension) return byExtension;
    // A concrete non-Office suffix wins over the MIME label: CSV exports, for
    // example, are commonly labelled `application/vnd.ms-excel`.
    if (extension) return null;
    if (typeof mediaType === "string" && mediaType.trim()) {
        return officeKindForMimeType(mediaType);
    }
    return null;
};

/**
 * Clamp a requested preview width to a sane CSS-pixel range.
 *
 * A dialog that is still animating open can report 0; the fallback keeps the
 * renderers from producing a zero-width layout.
 */
export const clampOfficePreviewWidth = (width?: number, fallback = 800): number => {
    const requested = typeof width === "number" && Number.isFinite(width) && width > 0
        ? Math.floor(width)
        : fallback;
    return Math.min(Math.max(requested, 280), 1600);
};

/** True for a supported Office preview kind. */
export const isOfficePreviewKind = (kind: string): kind is OfficePreviewKind =>
    kind === "word" || kind === "excel" || kind === "ppt";

const STYLE_ELEMENT_ID = "kn-office-preview-styles";

const OFFICE_PREVIEW_CSS = `
.kn-office-preview { box-sizing: border-box; }
.kn-office-preview *,
.kn-office-preview *::before,
.kn-office-preview *::after { box-sizing: border-box; }

/* Word ------------------------------------------------------------------ */
.kn-office-preview.kn-office-word { background: #f4f4f5; }
.kn-office-preview.kn-office-word .kn-docx-wrapper {
    background: #f4f4f5 !important;
    padding: 16px !important;
    align-items: center;
    /* safe keeps the left edge reachable when the page is wider than the dialog. */
    align-items: safe center;
    min-height: 100%;
}
.kn-office-preview.kn-office-word .kn-docx-wrapper > section.kn-docx {
    background: #fff;
    box-shadow: 0 1px 8px rgba(0, 0, 0, 0.14);
    margin-bottom: 16px !important;
}
@media (max-width: 767px) {
    .kn-office-preview.kn-office-word .kn-docx-wrapper { padding: 8px !important; }
}

/* Excel ----------------------------------------------------------------- */
.kn-office-preview.kn-office-excel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 200px;
    background: #fff;
    color: #18181b;
}
.kn-office-excel-tabs {
    display: flex;
    flex: 0 0 auto;
    gap: 2px;
    padding: 6px 8px;
    overflow-x: auto;
    border-bottom: 1px solid #e4e4e7;
    background: #fafafa;
}
.kn-office-excel-tab {
    flex: 0 0 auto;
    padding: 4px 10px;
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    color: #52525b;
    font: inherit;
    font-size: 12px;
    line-height: 1.4;
    cursor: pointer;
}
.kn-office-excel-tab:hover { background: #f4f4f5; color: #18181b; }
.kn-office-excel-tab[aria-selected="true"] {
    border-color: #d4d4d8;
    background: #fff;
    color: #18181b;
    font-weight: 600;
}
.kn-office-excel-tab:focus-visible {
    outline: 2px solid #2563eb;
    outline-offset: 1px;
}
.kn-office-excel-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
}
.kn-office-excel-sheet { padding: 8px; }
.kn-office-excel-sheet table {
    border-collapse: collapse;
    border-spacing: 0;
    font-size: 12px;
    line-height: 1.35;
}
.kn-office-excel-sheet td {
    min-width: 40px;
    max-width: 360px;
    padding: 3px 6px;
    border: 1px solid #d4d4d8;
    vertical-align: top;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
.kn-office-excel-sheet td[data-t="n"] { text-align: right; }
.kn-office-excel-sheet td[data-t="b"] { text-align: center; }
.kn-office-excel-sheet td[data-t="d"] { white-space: nowrap; }
.kn-office-excel-sheet a { color: #2563eb; text-decoration: underline; }
.kn-office-excel-empty,
.kn-office-excel-note {
    padding: 12px;
    color: #71717a;
    font-size: 12px;
}

/* PowerPoint ------------------------------------------------------------ */
.kn-office-preview.kn-office-ppt { background: #f4f4f5; padding: 12px; }
.kn-office-preview.kn-office-ppt .pptx-preview-wrapper {
    max-width: 100%;
    background: transparent !important;
}
.kn-office-preview.kn-office-ppt .pptx-preview-slide-wrapper {
    box-shadow: 0 1px 8px rgba(0, 0, 0, 0.18);
}
@media (max-width: 767px) {
    .kn-office-preview.kn-office-ppt { padding: 6px; }
}
`;

/**
 * Inject the shared Office preview stylesheet once.
 *
 * Kept as a runtime style tag (instead of importing a CSS file) so the host
 * build does not need a CSS side effect just to expose the service.
 */
export const ensureOfficePreviewStyles = (): void => {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ELEMENT_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = OFFICE_PREVIEW_CSS;
    document.head.appendChild(style);
};

/**
 * Remove active content from rendered Office DOM.
 *
 * The renderers create HTML from an untrusted document. Text is handled by the
 * libraries, but hyperlinks/embedded parts can still carry `javascript:` URLs
 * or event attributes, so every renderer's output passes through this guard.
 */
export const sanitizeOfficeDom = (container: HTMLElement): void => {
    if (typeof document === "undefined") return;

    container
        .querySelectorAll("script,iframe,object,embed,link,meta,base,form")
        .forEach((node) => node.remove());

    for (const element of Array.from(container.querySelectorAll("*"))) {
        for (const attribute of Array.from(element.attributes)) {
            if (/^on/i.test(attribute.name)) {
                element.removeAttribute(attribute.name);
                continue;
            }
            if (attribute.name === "href" || attribute.name === "src" || attribute.name === "xlink:href") {
                const value = attribute.value.trim();
                const safe = !value
                    || /^(https?:|mailto:|#|\/|\.\.?\/|data:image\/|blob:)/i.test(value);
                if (!safe) element.removeAttribute(attribute.name);
            }
        }
    }
};

/**
 * Dispatch to the renderer for `kind` and normalise cleanup/error handling.
 *
 * `options.kind` wins; otherwise the file name (and optionally MIME type) is
 * used to pick a renderer.
 */
export const renderOfficePreviewBlob = async (
    blob: Blob,
    container: HTMLElement,
    options: OfficePreviewOptions & { mediaType?: string | null },
): Promise<OfficePreviewHandle> => {
    const kind = options.kind ?? resolveOfficePreviewKind(options.fileName, options.mediaType);
    if (!kind) {
        throw new Error(`No Office preview renderer for "${options.fileName}"`);
    }

    ensureOfficePreviewStyles();
    container.innerHTML = "";
    container.classList.add("kn-office-preview");

    try {
        let handle: OfficePreviewHandle;
        switch (kind) {
            case "word": {
                const { renderWordPreview } = await import("./office-preview-word");
                handle = await renderWordPreview(blob, container, options);
                break;
            }
            case "excel": {
                const { renderExcelPreview } = await import("./office-preview-excel");
                handle = await renderExcelPreview(blob, container, options);
                break;
            }
            case "ppt": {
                const { renderPptPreview } = await import("./office-preview-ppt");
                handle = await renderPptPreview(blob, container, options);
                break;
            }
        }
        sanitizeOfficeDom(container);
        return handle;
    } catch (error) {
        container.innerHTML = "";
        throw error;
    }
};