import * as XLSX from "xlsx";
import {
    clampOfficePreviewWidth,
    officePreviewExtension,
    resolveOfficePreviewKind,
} from "./office-preview";
import { buildExcelPreview } from "./office-preview-excel";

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

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
};

void main();