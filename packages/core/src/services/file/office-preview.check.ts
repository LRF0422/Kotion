import * as XLSX from "xlsx";
import JSZip from "jszip";
import {
    clampOfficePreviewWidth,
    officePreviewExtension,
    resolveOfficePreviewKind,
} from "./office-preview";
import { buildExcelPreview } from "./office-preview-excel";
import {
    clampCoverWidth,
    extractEmbeddedOfficeThumbnail,
    extractOfficeCoverAssets,
    isBlankPixelData,
    resolveFileCoverKind,
} from "./file-cover";

let passed = 0;
let failed = 0;

const check = (name: string, condition: boolean, extra?: unknown) => {
    if (condition) {
        passed += 1;
        console.log(`  ok   ${name}`);
    } else {
        failed += 1;
        console.log(`  FAIL ${name}${extra === undefined ? "" : ` -> ${JSON.stringify(extra)}`}`);
    }
};

const makeWorkbook = (sheets: Array<{ name: string; rows: unknown[][] }>): XLSX.WorkBook => {
    const workbook = XLSX.utils.book_new();
    for (const sheet of sheets) {
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name);
    }
    return workbook;
};

const workbookBlob = (workbook: XLSX.WorkBook): Blob => {
    const data = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
    return new Blob([data]);
};

const zipBlob = async (zip: JSZip): Promise<Blob> => {
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Blob([copy.buffer]);
};

const main = async () => {
    console.log("\nOffice extension resolution");
    check("docx is word", resolveOfficePreviewKind("report.docx") === "word");
    check("uppercase DOCX is word", resolveOfficePreviewKind("REPORT.DOCX") === "word");
    check("docm is word", resolveOfficePreviewKind("report.docm") === "word");
    check("doc is rejected (legacy binary)", resolveOfficePreviewKind("report.doc") === null);
    check("xlsx is excel", resolveOfficePreviewKind("budget.xlsx") === "excel");
    check("xls is excel", resolveOfficePreviewKind("budget.xls") === "excel");
    check("pptx is ppt", resolveOfficePreviewKind("deck.pptx") === "ppt");
    check("ppt is rejected (legacy binary)", resolveOfficePreviewKind("deck.ppt") === null);
    check("query strings are ignored", resolveOfficePreviewKind("deck.pptx?token=abc") === "ppt");
    check("plain text stays unsupported by office preview", resolveOfficePreviewKind("notes.txt") === null);
    check(
        "OOXML MIME fallback works without a suffix",
        resolveOfficePreviewKind("blob", "application/vnd.openxmlformats-officedocument.wordprocessingml.document") === "word",
    );
    check("unknown MIME stays unsupported", resolveOfficePreviewKind("blob", "application/octet-stream") === null);
    check(
        "non-Office suffix wins over an Excel MIME",
        resolveOfficePreviewKind("data.csv", "application/vnd.ms-excel") === null,
    );
    check("extension survives Windows separators", officePreviewExtension("C:\\docs\\report.xlsx") === "xlsx");

    console.log("\nPreview width");
    check("falls back when the dialog has no width", clampOfficePreviewWidth(0) === 800);
    check("honours a real width", clampOfficePreviewWidth(960) === 960);
    check("clamps tiny widths", clampOfficePreviewWidth(120) === 280);
    check("clamps huge widths", clampOfficePreviewWidth(5000) === 1600);

    console.log("\nExcel preview model");
    const twoSheets = makeWorkbook([
        {
            name: "Summary",
            rows: [["Merged header", ""], ["Alice", 12], ["Bob", 7]],
        },
        {
            name: "Details",
            rows: [["Item", "Value"], ["Widget", 3]],
        },
    ]);
    const merged = twoSheets.Sheets.Summary;
    merged["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];

    const preview = await buildExcelPreview(workbookBlob(twoSheets));
    check("keeps every sheet", preview.sheets.length === 2);
    check("keeps sheet names", preview.sheets.map((sheet) => sheet.name).join(",") === "Summary,Details");
    check("emits a table", preview.sheets[0].html.includes("<table"));
    check("keeps merged cells", preview.sheets[0].html.includes('colspan="2"'));
    check("keeps cell text", preview.sheets[0].html.includes("Alice") && preview.sheets[0].html.includes("12"));
    check("does not mark a small workbook as truncated", preview.truncated === false);

    const bounded = await buildExcelPreview(workbookBlob(twoSheets), {
        maxRows: 2,
        maxColumns: 1,
        maxSheets: 1,
    });
    check("respects the sheet limit", bounded.sheets.length === 1);
    check("marks clipped workbooks as truncated", bounded.truncated === true);
    check("clips rows", !bounded.sheets[0].html.includes("Bob"));
    check("clips columns", !bounded.sheets[0].html.includes("12"));

    console.log("\nFile cover kind resolution");
    check("docx gets an Office cover", resolveFileCoverKind("report.docx") === "word");
    check("xlsx gets an Office cover", resolveFileCoverKind("budget.xlsx") === "excel");
    check("pptx gets an Office cover", resolveFileCoverKind("deck.pptx") === "ppt");
    check("pdf gets a server cover", resolveFileCoverKind("report.pdf") === "pdf");
    check("mp4 gets a video poster", resolveFileCoverKind("clip.mp4") === "video");
    check("video MIME gets a poster", resolveFileCoverKind("blob", "video/webm") === "video");
    check("text stays without a cover", resolveFileCoverKind("notes.md") === null);
    check("cover width is clamped", clampCoverWidth(80) === 160 && clampCoverWidth(5000) === 960);

    console.log("\nEmbedded Office thumbnail");
    const withThumbnail = new JSZip();
    withThumbnail.file("docProps/thumbnail.jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 0x01]));
    withThumbnail.file("word/document.xml", "<document/>");
    const thumbnailBlob = await zipBlob(withThumbnail);
    const extracted = await extractEmbeddedOfficeThumbnail(thumbnailBlob);
    check("extracts docProps/thumbnail.jpeg", extracted !== null && extracted.size === 5);
    check("keeps the image MIME type", extracted?.type === "image/jpeg");

    const withoutThumbnail = new JSZip();
    withoutThumbnail.file("word/document.xml", "<document/>");
    const noThumbnailBlob = await zipBlob(withoutThumbnail);
    check("returns null when the package has no thumbnail", await extractEmbeddedOfficeThumbnail(noThumbnailBlob) === null);

    console.log("\nBlank cover detection");
    const white = new Uint8ClampedArray(8 * 8 * 4).fill(255);
    check("all-white is blank", isBlankPixelData(white));
    check("JPEG white noise is blank", isBlankPixelData(new Uint8ClampedArray(8 * 8 * 4).fill(252)));
    const black = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    check("all-black is blank", isBlankPixelData(black));
    const withText = new Uint8ClampedArray(8 * 8 * 4).fill(255);
    for (let y = 2; y < 6; y += 1) {
        for (let x = 1; x < 7; x += 1) {
            const index = (y * 8 + x) * 4;
            withText[index] = 0;
            withText[index + 1] = 0;
            withText[index + 2] = 0;
        }
    }
    check("white cover with content is not blank", !isBlankPixelData(withText));
    const whiteWithBorder = new Uint8ClampedArray(8 * 8 * 4).fill(255);
    for (let i = 0; i < 8; i += 1) {
        for (const [x, y] of [[i, 0], [i, 7], [0, i], [7, i]] as const) {
            const index = (y * 8 + x) * 4;
            whiteWithBorder[index] = 200;
            whiteWithBorder[index + 1] = 200;
            whiteWithBorder[index + 2] = 200;
        }
    }
    check("white cover with only a border is blank", isBlankPixelData(whiteWithBorder));

    console.log("\nOffice text fallback");
    const textZip = new JSZip();
    textZip.file(
        "ppt/slides/slide1.xml",
        "<p:sld><p:cSld><p:spTree><p:sp><p:txBody>" +
        "<a:p><a:r><a:t>2025 Sales Review</a:t></a:r></a:p>" +
        "<a:p><a:r><a:t>Revenue up 23%</a:t></a:r></a:p>" +
        "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
    );
    const textAssets = await extractOfficeCoverAssets(await zipBlob(textZip));
    check("extracts PPT first-slide lines", textAssets.text[0] === "2025 Sales Review");
    check("keeps a second body line", textAssets.text[1] === "Revenue up 23%");
    check("has no embedded thumbnail", textAssets.thumbnail === null);

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
};

void main();