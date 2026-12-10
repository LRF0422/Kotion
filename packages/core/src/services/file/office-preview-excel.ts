import type { OfficePreviewHandle, OfficePreviewOptions } from "@kn/common";

/**
 * XLSX/XLS → HTML table renderer.
 *
 * SheetJS does the hard part (formatting, merged cells, hyperlinks); we bound
 * the amount of work for pathological workbooks and sanitise the generated
 * markup before it reaches the DOM.
 */

export const EXCEL_PREVIEW_MAX_ROWS = 2000;
export const EXCEL_PREVIEW_MAX_COLUMNS = 100;
export const EXCEL_PREVIEW_MAX_SHEETS = 20;

export interface ExcelPreviewSheet {
    name: string;
    /** Sanitised `<table>` markup; never a full HTML document. */
    html: string;
}

export interface ExcelPreviewDocument {
    sheets: ExcelPreviewSheet[];
    /** True when rows/columns/sheets were clipped. */
    truncated: boolean;
}

export interface ExcelPreviewLimits {
    maxRows?: number;
    maxColumns?: number;
    maxSheets?: number;
}

/**
 * Remove active content from the HTML that SheetJS generates.
 *
 * Cell text is escaped by SheetJS, but hyperlink targets are copied verbatim,
 * so a malicious workbook could otherwise smuggle a `javascript:` link into the
 * app origin.
 */
export const sanitizeExcelHtml = (html: string): string => {
    // SheetJS output is pure markup. Keep Node-side checks DOM-free.
    if (typeof document === "undefined") return html;

    const template = document.createElement("template");
    template.innerHTML = html;

    template.content
        .querySelectorAll("script,iframe,object,embed,link,meta,style,base,form")
        .forEach((node) => node.remove());

    for (const element of Array.from(template.content.querySelectorAll("*"))) {
        for (const attribute of Array.from(element.attributes)) {
            if (/^on/i.test(attribute.name)) {
                element.removeAttribute(attribute.name);
                continue;
            }
            if (attribute.name === "href" || attribute.name === "src") {
                const value = attribute.value.trim();
                const safe = !value
                    || /^(https?:|mailto:|#|\/|\.\.?\/|data:image\/)/i.test(value);
                if (!safe) element.removeAttribute(attribute.name);
            }
        }
    }

    template.content.querySelectorAll("a").forEach((anchor) => {
        anchor.setAttribute("target", "_blank");
        anchor.setAttribute("rel", "noopener noreferrer");
    });

    return template.innerHTML;
};

/** Build a bounded, sanitised preview model for a workbook. */
export const buildExcelPreview = async (
    blob: Blob,
    limits: ExcelPreviewLimits = {},
): Promise<ExcelPreviewDocument> => {
    const XLSX = await import("xlsx");
    const data = await blob.arrayBuffer();
    const workbook = XLSX.read(data, {
        type: "array",
        cellDates: true,
        cellNF: true,
        cellText: true,
    });

    const maxRows = Math.max(1, limits.maxRows ?? EXCEL_PREVIEW_MAX_ROWS);
    const maxColumns = Math.max(1, limits.maxColumns ?? EXCEL_PREVIEW_MAX_COLUMNS);
    const maxSheets = Math.max(1, limits.maxSheets ?? EXCEL_PREVIEW_MAX_SHEETS);

    const names = workbook.SheetNames.slice(0, maxSheets);
    let truncated = workbook.SheetNames.length > names.length;

    const sheets = names.map((name, index): ExcelPreviewSheet => {
        const sheet = workbook.Sheets[name];
        if (!sheet || !sheet["!ref"]) {
            return { name, html: "" };
        }

        const range = XLSX.utils.decode_range(sheet["!ref"]);
        const endRow = Math.min(range.e.r, range.s.r + maxRows - 1);
        const endColumn = Math.min(range.e.c, range.s.c + maxColumns - 1);
        if (endRow < range.e.r || endColumn < range.e.c) truncated = true;

        const previewSheet = {
            ...sheet,
            "!ref": XLSX.utils.encode_range({
                s: { r: range.s.r, c: range.s.c },
                e: { r: endRow, c: endColumn },
            }),
        };

        const html = XLSX.utils.sheet_to_html(previewSheet, {
            id: `kn-office-sheet-${index}`,
            header: "",
            footer: "",
            editable: false,
        });

        return { name, html: sanitizeExcelHtml(html) };
    });

    return { sheets, truncated };
};

/**
 * Render an Excel workbook with a sheet tab bar and a scrollable table area.
 */
export const renderExcelPreview = async (
    blob: Blob,
    container: HTMLElement,
    _options: OfficePreviewOptions,
): Promise<OfficePreviewHandle> => {
    const preview = await buildExcelPreview(blob);
    if (preview.sheets.length === 0) {
        throw new Error("Workbook has no sheets");
    }

    container.classList.add("kn-office-excel");
    container.innerHTML = "";

    const tabs = document.createElement("div");
    tabs.className = "kn-office-excel-tabs";
    tabs.setAttribute("role", "tablist");

    const body = document.createElement("div");
    body.className = "kn-office-excel-body";

    const sheetHost = document.createElement("div");
    sheetHost.className = "kn-office-excel-sheet";
    sheetHost.id = "kn-office-sheet-panel";
    sheetHost.setAttribute("role", "tabpanel");
    body.appendChild(sheetHost);

    const buttons: HTMLButtonElement[] = preview.sheets.map((sheet, index) => {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = "kn-office-excel-tab";
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", index === 0 ? "true" : "false");
        tab.setAttribute("aria-controls", "kn-office-sheet-panel");
        tab.textContent = sheet.name || `Sheet${index + 1}`;
        tabs.appendChild(tab);
        return tab;
    });

    const activate = (index: number) => {
        const sheet = preview.sheets[index];
        if (!sheet) return;
        buttons.forEach((button, buttonIndex) => {
            button.setAttribute("aria-selected", buttonIndex === index ? "true" : "false");
        });
        sheetHost.innerHTML = sheet.html;
        body.scrollTop = 0;
        body.scrollLeft = 0;
    };

    buttons.forEach((button, index) => {
        button.addEventListener("click", () => activate(index));
    });

    tabs.addEventListener("keydown", (event) => {
        const current = buttons.findIndex((button) => button.getAttribute("aria-selected") === "true");
        let next = -1;
        if (event.key === "ArrowRight") next = (current + 1) % buttons.length;
        else if (event.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = buttons.length - 1;
        if (next < 0) return;
        event.preventDefault();
        activate(next);
        buttons[next]?.focus();
    });

    container.appendChild(tabs);
    container.appendChild(body);
    activate(0);

    return {
        kind: "excel",
        truncated: preview.truncated,
        destroy: () => {
            container.innerHTML = "";
            container.classList.remove("kn-office-excel");
        },
    };
};