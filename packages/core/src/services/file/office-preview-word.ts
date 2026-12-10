import type { OfficePreviewHandle, OfficePreviewOptions } from "@kn/common";

/**
 * DOCX → HTML renderer.
 *
 * `docx-preview` keeps document semantics (paragraphs, tables, headers,
 * footers, numbering) and paginates where the source has page breaks. We use
 * base64 URLs for embedded images/fonts so the preview leaves no object URLs
 * behind after the dialog closes.
 */
export const renderWordPreview = async (
    blob: Blob,
    container: HTMLElement,
    _options: OfficePreviewOptions,
): Promise<OfficePreviewHandle> => {
    const { renderAsync } = await import("docx-preview");

    container.classList.add("kn-office-word");

    await renderAsync(blob, container, undefined, {
        className: "kn-docx",
        inWrapper: true,
        breakPages: true,
        // Word writes these markers on save; honouring them gives a much more
        // accurate page count than only breaking on explicit page breaks.
        ignoreLastRenderedPageBreak: false,
        useBase64URL: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        renderComments: false,
        renderChanges: false,
        // HTML altChunks are a separate embedded document; rendering them
        // would widen the attack surface for untrusted uploads.
        renderAltChunks: false,
        experimental: true,
        trimXmlDeclaration: true,
    });

    return {
        kind: "word",
        destroy: () => {
            container.innerHTML = "";
            container.classList.remove("kn-office-word");
        },
    };
};