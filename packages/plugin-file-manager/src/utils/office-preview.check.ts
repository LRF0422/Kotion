import {
    getOfficePreviewKind,
    getPreviewKind,
    isOfficePreviewKind,
    isPreviewable,
} from './fileUtils';

let passed = 0;
let failed = 0;

const check = (name: string, condition: boolean, extra?: unknown) => {
    if (condition) {
        passed += 1;
        console.log(`  ok   ${name}`);
    } else {
        failed += 1;
        console.log(`  FAIL ${name}${extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`);
    }
};

console.log('\nOffice preview classification');
check('docx previews as Word', getPreviewKind('report.docx') === 'word');
check('docm previews as Word', getPreviewKind('report.docm') === 'word');
check('uppercase DOCX previews as Word', getPreviewKind('REPORT.DOCX') === 'word');
check('xlsx previews as Excel', getPreviewKind('budget.xlsx') === 'excel');
check('xls previews as Excel', getPreviewKind('budget.xls') === 'excel');
check('pptx previews as PowerPoint', getPreviewKind('deck.pptx') === 'ppt');
check('legacy doc is not previewable', getPreviewKind('report.doc') === 'none');
check('legacy ppt is not previewable', getPreviewKind('deck.ppt') === 'none');
check('Office files are previewable', isPreviewable('report.docx') && isPreviewable('budget.xlsx') && isPreviewable('deck.pptx'));
check('office helper agrees with preview kind', getOfficePreviewKind('deck.pptx') === 'ppt');
check('office helper rejects text', getOfficePreviewKind('notes.txt') === null);
check('office kind guard rejects images', !isOfficePreviewKind('image'));

console.log('\nOffice MIME fallback');
check(
    'Word MIME without a suffix previews as Word',
    getPreviewKind('blob', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') === 'word',
);
check(
    'Excel MIME without a suffix previews as Excel',
    getPreviewKind('blob', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') === 'excel',
);
check(
    'PowerPoint MIME without a suffix previews as PowerPoint',
    getPreviewKind('blob', 'application/vnd.openxmlformats-officedocument.presentationml.presentation') === 'ppt',
);
check('generic MIME stays unsupported', getPreviewKind('blob', 'application/octet-stream') === 'none');
check(
    'CSV with an Excel MIME still previews as text',
    getPreviewKind('data.csv', 'application/vnd.ms-excel') === 'text',
);
check(
    'legacy .doc is not rescued by a Word MIME',
    getPreviewKind('legacy.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') === 'none',
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);