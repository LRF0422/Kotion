import type { FileCover, FileCoverKind, FileCoverOptions } from "@kn/common";
import { resolveOfficePreviewKind } from "./office-preview";

/**
 * File-card cover generation.
 *
 * Card covers must stay cheap: rendering a document in the grid blocks the
 * main thread. We therefore only read the thumbnail Office itself embeds in
 * `docProps/thumbnail.*`; when it is absent/blank we draw a small text cover
 * from the document's first lines. Videos get a poster frame; PDFs keep using
 * the server-side thumbnail service. Full first-page rendering stays in the
 * preview dialog, not in the card list.
 */

const VIDEO_EXTENSIONS = new Set([
    "mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "ogv", "mpg", "mpeg", "3gp",
]);

const extensionOf = (fileName: string): string => {
    const path = fileName.split(/[?#]/, 1)[0];
    const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
    const dot = base.lastIndexOf(".");
    return dot >= 0 ? base.slice(dot + 1).trim().toLowerCase() : "";
};

/** Cover kind for a file name, or null when there is no cover generator. */
export const resolveFileCoverKind = (
    fileName: string,
    mediaType?: string | null,
): FileCoverKind | null => {
    const office = resolveOfficePreviewKind(fileName, mediaType);
    if (office) return office;

    const extension = extensionOf(fileName);
    if (extension === "pdf") return "pdf";
    if (VIDEO_EXTENSIONS.has(extension)) return "video";

    const hint = (mediaType || "").split(";", 1)[0].trim().toLowerCase();
    if (hint.startsWith("video/")) return "video";
    return null;
};

/**
 * Detect an effectively blank raster (all-white / all-black / flat colour).
 *
 * Office/WPS often embed a white page with a thin border or shadow. A plain
 * luminance-range check would keep that as a "valid" cover. We instead:
 *   1. ignore a small outer margin (where borders/shadows live),
 *   2. find the dominant background colour,
 *   3. require a minimum fraction of pixels that differ from it.
 *
 * A real title or table easily clears 0.4%; a blank page with a border does
 * not. This is deliberately tolerant of JPEG noise and thin decorative lines.
 */
export const isBlankPixelData = (data: Uint8ClampedArray): boolean => {
    if (data.length < 4) return true;
    const pixels = Math.floor(data.length / 4);
    const side = Math.max(1, Math.round(Math.sqrt(pixels)));

    // Ignore the outer ~6%: cover images commonly have a border, rounded
    // corners or a drop shadow there, but no actual document content.
    const margin = Math.max(1, Math.round(side * 0.06));
    const from = margin;
    const to = Math.max(from + 1, side - margin);

    const buckets = new Map<number, number>();
    let innerPixels = 0;
    for (let y = from; y < to && y < side; y += 1) {
        for (let x = from; x < to && x < side; x += 1) {
            const index = (y * side + x) * 4;
            if (index + 2 >= data.length) continue;
            const bucket = ((data[index] >> 4) << 8)
                | ((data[index + 1] >> 4) << 4)
                | (data[index + 2] >> 4);
            buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
            innerPixels += 1;
        }
    }
    if (innerPixels === 0) return true;

    let dominantBucket = 0;
    let dominantCount = 0;
    for (const [bucket, count] of buckets) {
        if (count > dominantCount) {
            dominantCount = count;
            dominantBucket = bucket;
        }
    }

    // Reconstruct the centre of the dominant 4-bit colour bucket.
    const bgR = ((dominantBucket >> 8) & 0xf) * 16 + 8;
    const bgG = ((dominantBucket >> 4) & 0xf) * 16 + 8;
    const bgB = (dominantBucket & 0xf) * 16 + 8;

    let contentPixels = 0;
    for (let y = from; y < to && y < side; y += 1) {
        for (let x = from; x < to && x < side; x += 1) {
            const index = (y * side + x) * 4;
            if (index + 2 >= data.length) continue;
            // Manhattan distance in RGB; 30 ignores JPEG noise and faint
            // page-edge gradients, but catches text and coloured shapes.
            const distance = Math.abs(data[index] - bgR)
                + Math.abs(data[index + 1] - bgG)
                + Math.abs(data[index + 2] - bgB);
            if (distance > 30) contentPixels += 1;
        }
    }

    return contentPixels / innerPixels < 0.004;
};

/**
 * Decode a cover and decide whether it carries any actual content.
 * Returns false when the environment cannot decode images (Node/SSR), so the
 * caller keeps the existing behaviour instead of dropping every cover.
 */
export const isBlankCoverBlob = async (blob: Blob): Promise<boolean> => {
    if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
        return false;
    }

    let bitmap: ImageBitmap | null = null;
    try {
        bitmap = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = 64;
        canvas.height = 64;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return false;
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        return isBlankPixelData(data);
    } catch {
        return false;
    } finally {
        bitmap?.close?.();
    }
};

const OFFICE_THUMBNAIL_RE = /^docProps\/thumbnail\.(jpe?g|png)$/i;

const MIME_BY_EXTENSION: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
};

const looksLikeImage = (bytes: Uint8Array): boolean => {
    if (bytes.length < 4) return false;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    return isJpeg || isPng;
};

const MAX_TEXT_XML_CHARS = 1_500_000;

const decodeXmlEntities = (value: string): string => value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");

const cleanLines = (values: string[]): string[] => {
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const value of values) {
        const line = decodeXmlEntities(value).replace(/\s+/g, " ").trim();
        if (!line || seen.has(line)) continue;
        seen.add(line);
        lines.push(line.length > 160 ? `${line.slice(0, 157)}…` : line);
        if (lines.length >= 5) break;
    }
    return lines;
};

const lineNumbers = (name: string): number => Number(name.match(/(\d+)\.xml$/)?.[1] ?? 0);

const textLinesForPpt = async (zip: Awaited<ReturnType<typeof loadJsZip>>): Promise<string[]> => {
    const slideName = Object.keys(zip.files)
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => lineNumbers(a) - lineNumbers(b))[0];
    if (!slideName) return [];
    const xml: string = String((await zip.file(slideName)?.async("string")) || "").slice(0, MAX_TEXT_XML_CHARS);
    const values = Array.from(xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g), (match) => match[1]);
    return cleanLines(values);
};

const textLinesForWord = async (zip: Awaited<ReturnType<typeof loadJsZip>>): Promise<string[]> => {
    const xml: string = String((await zip.file("word/document.xml")?.async("string")) || "").slice(0, MAX_TEXT_XML_CHARS);
    const paragraphs: string[] = (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? []).slice(0, 12);
    const values = paragraphs.map((paragraph: string) => (
        Array.from(paragraph.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g), (match: RegExpMatchArray) => match[1]).join("")
    ));
    return cleanLines(values);
};

const textLinesForExcel = async (zip: Awaited<ReturnType<typeof loadJsZip>>): Promise<string[]> => {
    const workbook: string = String((await zip.file("xl/workbook.xml")?.async("string")) || "").slice(0, MAX_TEXT_XML_CHARS);
    const sheetName = workbook.match(/<sheet[^>]*name="([^"]+)"/)?.[1] ?? "";
    const shared: string = String((await zip.file("xl/sharedStrings.xml")?.async("string")) || "").slice(0, MAX_TEXT_XML_CHARS);
    const values = Array.from(shared.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g), (match: RegExpMatchArray) => match[1]);
    return cleanLines([sheetName, ...values]);
};

type JSZipArchive = {
    files: Record<string, unknown>;
    file: (name: string) => { async: (type: "uint8array" | "string") => Promise<any> } | null | undefined;
};

const loadJsZip = async (blob: Blob): Promise<JSZipArchive> => {
    const JSZipModule = await import("jszip");
    const JSZip = (JSZipModule as unknown as { default?: typeof JSZipModule }).default ?? JSZipModule;
    return await JSZip.loadAsync(blob) as unknown as JSZipArchive;
};

export interface OfficeCoverAssets {
    /** Office/WPS' embedded first-page snapshot, if present and image-like. */
    thumbnail: Blob | null;
    /** First text lines, used for a lightweight generated cover. */
    text: string[];
}

const readTextLines = async (archive: JSZipArchive): Promise<string[]> => {
    if (Object.keys(archive.files).some((entry) => /^ppt\/slides\/slide\d+\.xml$/i.test(entry))) {
        return await textLinesForPpt(archive);
    }
    if (archive.file("word/document.xml")) return await textLinesForWord(archive);
    if (archive.file("xl/workbook.xml")) return await textLinesForExcel(archive);
    return [];
};

/** Parse just the first text lines (used when a thumbnail was blank). */
export const extractOfficeTextLines = async (blob: Blob): Promise<string[]> => {
    try {
        return await readTextLines(await loadJsZip(blob));
    } catch {
        return [];
    }
};

/**
 * Read both the embedded thumbnail and a few text lines in one ZIP pass.
 * Text is intentionally shallow (first slide/paragraphs/cells): enough for a
 * card cover, cheap enough not to hitch while scrolling.
 */
export const extractOfficeCoverAssets = async (blob: Blob): Promise<OfficeCoverAssets> => {
    try {
        const archive = await loadJsZip(blob);
        let thumbnail: Blob | null = null;

        const name = Object.keys(archive.files).find((entry) => OFFICE_THUMBNAIL_RE.test(entry));
        if (name) {
            const file = archive.file(name);
            if (file) {
                const bytes = await file.async("uint8array") as Uint8Array;
                if (looksLikeImage(bytes)) {
                    const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
                    const copy = new Uint8Array(bytes.byteLength);
                    copy.set(bytes);
                    thumbnail = new Blob([copy.buffer], { type: MIME_BY_EXTENSION[extension] ?? "image/jpeg" });
                }
            }
        }

        // A usable thumbnail is the common case; don't spend time parsing
        // text until the caller determines the snapshot is blank.
        if (thumbnail) return { thumbnail, text: [] };

        return { thumbnail, text: await readTextLines(archive) };
    } catch {
        return { thumbnail: null, text: [] };
    }
};

/** Backwards-compatible helper used by the checks. */
export const extractEmbeddedOfficeThumbnail = async (blob: Blob): Promise<Blob | null> =>
    (await extractOfficeCoverAssets(blob)).thumbnail;

const textCoverPalette: Record<Exclude<FileCoverKind, "pdf" | "video">, [string, string, string]> = {
    word: ["#0b1f4b", "#1d4ed8", "#93c5fd"],
    excel: ["#052e23", "#047857", "#6ee7b7"],
    ppt: ["#111827", "#312e81", "#a5b4fc"],
};

const stripExtension = (fileName: string): string => {
    const base = fileName.slice(fileName.lastIndexOf("/") + 1);
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(0, dot) : base;
};

const wrapText = (
    context: CanvasRenderingContext2D,
    text: string,
    maxWidth: number,
    maxLines: number,
): string[] => {
    const lines: string[] = [];
    let current = "";
    for (const character of text) {
        const candidate = current + character;
        if (context.measureText(candidate).width > maxWidth && current) {
            lines.push(current);
            current = character;
            if (lines.length >= maxLines) break;
        } else {
            current = candidate;
        }
    }
    if (current && lines.length < maxLines) lines.push(current);
    return lines;
};

/**
 * Draw a deterministic title card from the document's first text lines.
 * Pure canvas + text: no document renderer, no html2canvas, no long task.
 */
export const buildTextCover = async (
    lines: string[],
    kind: Exclude<FileCoverKind, "pdf" | "video">,
    fileName: string,
    width = 480,
): Promise<Blob | null> => {
    if (typeof document === "undefined") return null;

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width);
    canvas.height = Math.round(width * 9 / 16);
    const context = canvas.getContext("2d");
    if (!context) return null;

    const [dark, mid, light] = textCoverPalette[kind];
    const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height);
    gradient.addColorStop(0, dark);
    gradient.addColorStop(1, mid);
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);

    // A couple of translucent circles keep the placeholder from looking broken.
    context.globalAlpha = 0.12;
    context.fillStyle = light;
    context.beginPath();
    context.arc(canvas.width * 0.88, canvas.height * 0.18, canvas.width * 0.22, 0, Math.PI * 2);
    context.fill();
    context.beginPath();
    context.arc(canvas.width * 0.08, canvas.height * 0.92, canvas.width * 0.18, 0, Math.PI * 2);
    context.fill();
    context.globalAlpha = 1;

    const padding = Math.round(canvas.width * 0.065);
    const typeLabel = kind === "word" ? "WORD" : kind === "excel" ? "EXCEL" : "POWERPOINT";
    context.fillStyle = light;
    context.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
    context.fillText(typeLabel, padding, padding + 12);

    const title = lines[0] || stripExtension(fileName) || "Untitled";
    context.fillStyle = "#ffffff";
    context.font = "700 26px -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
    const titleLines = wrapText(context, title, canvas.width - padding * 2, 2);
    let y = padding + 58;
    for (const line of titleLines) {
        context.fillText(line, padding, y);
        y += 34;
    }

    context.fillStyle = "rgba(255,255,255,0.78)";
    context.font = "400 14px -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
    for (const line of lines.slice(1, 4)) {
        const wrapped = wrapText(context, line, canvas.width - padding * 2, 1)[0];
        if (!wrapped) continue;
        context.fillText(wrapped, padding, y + 6);
        y += 22;
        if (y > canvas.height - padding - 10) break;
    }

    return await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.84);
    });
};

const cropToCover = async (
    source: HTMLCanvasElement,
    width: number,
    aspect = 16 / 9,
): Promise<Blob | null> => {
    const output = document.createElement("canvas");
    output.width = Math.max(1, Math.round(width));
    output.height = Math.max(1, Math.round(width / aspect));
    const context = output.getContext("2d");
    if (!context) return null;

    context.fillStyle = "#000000";
    context.fillRect(0, 0, output.width, output.height);
    const scale = Math.min(output.width / source.width, output.height / source.height);
    const drawWidth = Math.max(1, source.width * scale);
    const drawHeight = Math.max(1, source.height * scale);
    context.drawImage(
        source,
        (output.width - drawWidth) / 2,
        (output.height - drawHeight) / 2,
        drawWidth,
        drawHeight,
    );

    return await new Promise<Blob | null>((resolve) => {
        output.toBlob((blob) => resolve(blob), "image/jpeg", 0.82);
    });
};

interface VideoCaptureOptions {
    width: number;
    timeoutMs?: number;
}

const waitForEvent = (target: HTMLVideoElement, event: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
            cleanup();
            reject(new Error(`Timed out waiting for ${event}`));
        }, timeoutMs);
        const onEvent = () => {
            cleanup();
            resolve();
        };
        const onError = () => {
            cleanup();
            reject(new Error("Video load failed"));
        };
        const cleanup = () => {
            window.clearTimeout(timer);
            target.removeEventListener(event, onEvent);
            target.removeEventListener("error", onError);
        };
        target.addEventListener(event, onEvent, { once: true });
        target.addEventListener("error", onError, { once: true });
    });

const captureVideoFrame = async (
    url: string,
    options: VideoCaptureOptions,
    crossOrigin: boolean,
): Promise<Blob | null> => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    if (crossOrigin) video.crossOrigin = "anonymous";
    video.src = url;

    try {
        await waitForEvent(video, "loadeddata", options.timeoutMs ?? 15_000);
        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        const targetTime = duration > 0 ? Math.min(1, duration * 0.1) : 0;
        if (targetTime > 0) {
            const seeked = waitForEvent(video, "seeked", options.timeoutMs ?? 15_000);
            video.currentTime = targetTime;
            await seeked;
        }

        const sourceWidth = video.videoWidth;
        const sourceHeight = video.videoHeight;
        if (!sourceWidth || !sourceHeight) return null;

        const canvas = document.createElement("canvas");
        canvas.width = sourceWidth;
        canvas.height = sourceHeight;
        const context = canvas.getContext("2d");
        if (!context) return null;
        context.drawImage(video, 0, 0, sourceWidth, sourceHeight);
        return await cropToCover(canvas, options.width, 16 / 9);
    } finally {
        video.pause();
        video.removeAttribute("src");
        video.load();
    }
};

/** Capture a poster frame from a playable video URL. */
export const captureVideoCover = async (
    url: string,
    width: number,
    timeoutMs = 15_000,
): Promise<Blob | null> => {
    if (typeof document === "undefined") return null;
    const options = { width, timeoutMs };

    try {
        // Signed object URLs usually allow CORS; retry without it for servers
        // that reject the anonymous request, then let toBlob surface a tainted
        // canvas as a normal "no cover" result.
        const withCors = await captureVideoFrame(url, options, true);
        if (withCors) return withCors;
    } catch {
        // fall through
    }

    try {
        return await captureVideoFrame(url, options, false);
    } catch {
        return null;
    }
};

/** Default cap for reading an Office package just to extract a cover. */
export const DEFAULT_COVER_MAX_SOURCE_BYTES = 16 * 1024 * 1024;

/** Clamp the requested card cover width. */
export const clampCoverWidth = (width?: number): number => {
    const value = typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : 480;
    return Math.min(Math.max(value, 160), 960);
};