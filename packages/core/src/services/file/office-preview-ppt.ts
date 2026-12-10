import type { OfficePreviewHandle, OfficePreviewOptions } from "@kn/common";
import { clampOfficePreviewWidth } from "./office-preview";

/**
 * PPTX → HTML renderer.
 *
 * `pptx-preview` renders shapes/text/images into absolutely-positioned DOM and
 * uses ECharts for native charts. `list` mode stacks every slide vertically so
 * the dialog's scroll container behaves like a document reader; `slide` mode
 * gives the classic one-slide viewport with next/previous controls.
 */
export const renderPptPreview = async (
    blob: Blob,
    container: HTMLElement,
    options: OfficePreviewOptions,
): Promise<OfficePreviewHandle> => {
    const { init } = await import("pptx-preview");

    const mode = options.mode ?? "list";
    const width = clampOfficePreviewWidth(options.width);
    const height = mode === "slide"
        ? Math.max(160, Math.round(options.height ?? width * 9 / 16))
        : undefined;

    container.classList.add("kn-office-ppt");

    const previewer = init(container, {
        width,
        height,
        mode,
    });

    await previewer.preview(await blob.arrayBuffer());

    return {
        kind: "ppt",
        destroy: () => {
            try {
                previewer.destroy();
            } catch {
                // The renderer can already be torn down after a failed load.
            }
            container.innerHTML = "";
            container.classList.remove("kn-office-ppt");
        },
    };
};