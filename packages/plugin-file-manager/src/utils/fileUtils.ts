/**
 * Utility functions for file management
 */

/**
 * Format file size to human-readable format
 * @param bytes File size in bytes
 * @returns Formatted string (e.g., "1.5 MB")
 */
export const formatFileSize = (bytes: number): string => {
    if (bytes === 0) return '0 Bytes';

    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
};

/** Keep malformed API records visible and safe to operate on. */
export const normalizeFileName = (name: unknown, id: unknown): string => {
    if (typeof name === 'string' && name.trim()) return name;

    const normalizedId = id === null || id === undefined ? '' : String(id).trim();
    return normalizedId ? `#${normalizedId}` : 'Unnamed';
};

/**
 * Get file extension from filename
 * @param filename File name
 * @returns File extension without dot
 */
export const getFileExtension = (filename: string | null | undefined): string => {
    if (typeof filename !== 'string') return '';

    const parts = filename.split('.');
    return parts.length > 1 ? parts[parts.length - 1].toLowerCase() : '';
};

/**
 * Check if file is an image by extension
 * @param filename File name
 * @returns True if file is an image
 */
export const isImageFile = (filename: string): boolean => {
    const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp'];
    return imageExtensions.includes(getFileExtension(filename));
};

/**
 * Check if file is a video by extension
 * @param filename File name
 * @returns True if file is a video
 */
export const isVideoFile = (filename: string): boolean => {
    const videoExtensions = ['mp4', 'avi', 'mov', 'wmv', 'flv', 'mkv', 'm4v', 'ogv', 'mpg', 'mpeg', '3gp'];
    return videoExtensions.includes(getFileExtension(filename));
};

/**
 * Check if file is a document by extension
 * @param filename File name
 * @returns True if file is a document
 */
export const isDocumentFile = (filename: string): boolean => {
    const documentExtensions = ['pdf', 'doc', 'docx', 'txt', 'xls', 'xlsx', 'ppt', 'pptx'];
    return documentExtensions.includes(getFileExtension(filename));
};

/**
 * Check if file is an audio file by extension
 * @param filename File name
 * @returns True if file is audio
 */
export const isAudioFile = (filename: string): boolean => {
    const audioExtensions = ['mp3', 'wav', 'ogg', 'aac', 'flac', 'm4a', 'weba', 'opus', 'oga', 'aiff', 'aif', 'amr', 'wma'];
    return audioExtensions.includes(getFileExtension(filename));
};

/**
 * Check if file is a PDF by extension
 * @param filename File name
 * @returns True if file is a PDF
 */
export const isPdfFile = (filename: string): boolean => {
    return getFileExtension(filename) === 'pdf';
};

/** Extensions whose contents are safe to show as plain text. */
const TEXT_EXTENSIONS = new Set([
    // plain text & prose
    'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'asciidoc', 'log', 'srt', 'vtt',
    // data & config
    'json', 'jsonc', 'json5', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
    'properties', 'env', 'csv', 'tsv', 'lock', 'graphql', 'gql', 'proto',
    // markup & styles
    'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'astro',
    // code
    'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'java', 'py', 'rb', 'php',
    'go', 'rs', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'cs', 'kt', 'kts', 'swift',
    'scala', 'dart', 'lua', 'pl', 'pm', 'r', 'jl', 'groovy', 'gradle', 'ex', 'exs',
    'erl', 'hrl', 'clj', 'cljs', 'hs', 'lhs', 'fs', 'fsx', 'vb', 'sql', 'tf', 'hcl',
    // shells & scripts
    'sh', 'bash', 'zsh', 'fish', 'bat', 'cmd', 'ps1', 'psm1',
    // templating & misc
    'diff', 'patch', 'tex', 'latex', 'bib', 'njk', 'ejs', 'hbs', 'handlebars',
    'pug', 'jade', 'mustache', 'gitignore', 'gitattributes', 'editorconfig',
]);

/** Extension-less text files commonly found in repositories. */
const TEXT_FILENAMES = new Set([
    'dockerfile', 'makefile', 'license', 'licence', 'readme', 'changelog',
    'notice', 'authors', 'contributors', 'procfile', 'jenkinsfile', 'vagrantfile',
    'gemfile', 'rakefile', 'brewfile', 'caddyfile',
]);

/**
 * Check if file is a plain-text / code file by extension or well-known name
 * @param filename File name
 * @returns True if file can be shown as text
 */
export const isTextFile = (filename: string): boolean => {
    if (typeof filename !== 'string' || !filename) return false;
    const lower = filename.toLowerCase();
    const basename = lower.slice(lower.lastIndexOf('/') + 1);
    if (TEXT_FILENAMES.has(basename)) return true;
    return TEXT_EXTENSIONS.has(getFileExtension(basename));
};

/**
 * Kind of inline preview a file supports.
 * 'media' is an ambiguous audio/video container that needs metadata probing.
 * 'word' | 'excel' | 'ppt' are rendered by the host FileService's Office
 * preview capability (client-side, no server conversion).
 * 'none' means the file cannot be previewed in the browser.
 */
export type PreviewKind =
    | 'image'
    | 'video'
    | 'audio'
    | 'media'
    | 'pdf'
    | 'text'
    | 'word'
    | 'excel'
    | 'ppt'
    | 'none';
export type MediaTypeHint = string | { value?: string } | null | undefined;

/**
 * Extensions the host Office preview renderers can parse in the browser.
 * Keep in sync with `packages/core/src/services/file/office-preview.ts`.
 */
const WORD_EXTENSIONS = new Set(['docx', 'docm', 'dotx']);
const EXCEL_EXTENSIONS = new Set(['xlsx', 'xlsm', 'xlsb', 'xls', 'ods']);
const PPT_EXTENSIONS = new Set(['pptx', 'pptm', 'ppsx', 'potx']);

/** Office kind for a file extension, or null when no browser renderer exists. */
export const getOfficePreviewKind = (filename: string): 'word' | 'excel' | 'ppt' | null => {
    const extension = getFileExtension(filename);
    if (WORD_EXTENSIONS.has(extension)) return 'word';
    if (EXCEL_EXTENSIONS.has(extension)) return 'excel';
    if (PPT_EXTENSIONS.has(extension)) return 'ppt';
    return null;
};

/** True for the Office preview kinds handled by `renderOfficePreview`. */
export const isOfficePreviewKind = (kind: PreviewKind): kind is 'word' | 'excel' | 'ppt' =>
    kind === 'word' || kind === 'excel' || kind === 'ppt';

const OFFICE_MIME_TYPES: Array<[RegExp, 'word' | 'excel' | 'ppt']> = [
    [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.(document|template)$/i, 'word'],
    [/^application\/vnd\.ms-word\./i, 'word'],
    [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\./i, 'excel'],
    [/^application\/vnd\.ms-excel/i, 'excel'],
    [/^application\/vnd\.oasis\.opendocument\.spreadsheet$/i, 'excel'],
    [/^application\/vnd\.openxmlformats-officedocument\.presentationml\./i, 'ppt'],
    [/^application\/vnd\.ms-powerpoint\.presentation\./i, 'ppt'],
];

const normalizeMediaTypeHint = (hint: MediaTypeHint): string => {
    const value = typeof hint === 'string' ? hint : hint?.value;
    return value?.split(';', 1)[0].trim().toLowerCase() || '';
};

/** Determine how a file should be previewed from metadata, then its extension. */
export const getPreviewKind = (filename: string, mediaType?: MediaTypeHint): PreviewKind => {
    const hint = normalizeMediaTypeHint(mediaType);
    const extension = getFileExtension(filename);

    // Office documents are identified by extension first. Backend MIME labels
    // are frequently generic ("OTHER") or wrong, while the suffix is what the
    // uploaded bytes actually came from.
    const officeKind = getOfficePreviewKind(filename);
    if (officeKind) return officeKind;

    if (extension === 'webm') {
        return hint.startsWith('audio/') || hint === 'audio' ? 'audio' : 'media';
    }
    if (hint.startsWith('audio/') || hint === 'audio') return 'audio';
    if (hint.startsWith('video/') || hint === 'video') return 'video';
    if (hint.startsWith('image/') || hint === 'image') return 'image';
    if (hint === 'application/pdf' || hint === 'pdf') return 'pdf';
    // text/* plus semantic hints such as 'TEXT' from coarse backend categories
    if (hint.startsWith('text/') || hint === 'text' || hint === 'txt' || hint === 'plain') return 'text';

    if (getFileExtension(filename) === 'webm') return 'media';
    if (isImageFile(filename)) return 'image';
    if (isVideoFile(filename)) return 'video';
    if (isAudioFile(filename)) return 'audio';
    if (isPdfFile(filename)) return 'pdf';
    if (isTextFile(filename)) return 'text';

    // Only consult an Office MIME type when there is no suffix. A concrete
    // non-Office suffix wins over the label: CSV exports often carry
    // `application/vnd.ms-excel` and legacy `.doc` files can be mislabelled
    // with the OOXML MIME type.
    if (extension) return 'none';
    if (hint === 'word' || hint === 'excel' || hint === 'ppt') return hint;
    for (const [pattern, kind] of OFFICE_MIME_TYPES) {
        if (pattern.test(hint)) return kind;
    }
    return 'none';
};

/** Whether a file can be previewed inline in the browser. */
export const isPreviewable = (filename: string, mediaType?: MediaTypeHint): boolean =>
    getPreviewKind(filename, mediaType) !== 'none';

/**
 * Truncate filename if too long
 * @param filename File name
 * @param maxLength Maximum length
 * @returns Truncated filename
 */
export const truncateFilename = (filename: string, maxLength: number = 30): string => {
    if (filename.length <= maxLength) return filename;

    const extension = getFileExtension(filename);
    const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.'));
    const truncatedName = nameWithoutExt.substring(0, maxLength - extension.length - 4);

    return `${truncatedName}...${extension}`;
};

/**
 * Sort files by name, type, or date
 * @param files Array of files
 * @param sortBy Sort criteria
 * @param order Sort order
 * @returns Sorted array
 */
export const sortFiles = <T extends { name: string; isFolder: boolean; createdAt?: string }>(
    files: T[],
    sortBy: 'name' | 'type' | 'date' = 'name',
    order: 'asc' | 'desc' = 'asc'
): T[] => {
    const sorted = [...files];

    sorted.sort((a, b) => {
        // Always put folders first
        if (a.isFolder && !b.isFolder) return -1;
        if (!a.isFolder && b.isFolder) return 1;

        let comparison = 0;

        switch (sortBy) {
            case 'name':
                comparison = normalizeFileName(a.name, '').localeCompare(normalizeFileName(b.name, ''));
                break;
            case 'type':
                const extA = getFileExtension(a.name);
                const extB = getFileExtension(b.name);
                comparison = extA.localeCompare(extB);
                break;
            case 'date':
                if (a.createdAt && b.createdAt) {
                    comparison = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
                }
                break;
        }

        return order === 'asc' ? comparison : -comparison;
    });

    return sorted;
};

/**
 * Filter files by search query
 * @param files Array of files
 * @param query Search query
 * @returns Filtered array
 */
export const filterFiles = <T extends { name: string }>(files: T[], query: string): T[] => {
    if (!query.trim()) return files;

    const lowerQuery = query.toLowerCase();
    return files.filter(file => normalizeFileName(file.name, '').toLowerCase().includes(lowerQuery));
};

/**
 * Generate unique filename if file already exists
 * @param filename Original filename
 * @param existingNames Array of existing filenames
 * @returns Unique filename
 */
export const generateUniqueFilename = (filename: string, existingNames: string[]): string => {
    if (!existingNames.includes(filename)) return filename;

    const extension = getFileExtension(filename);
    const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.'));

    let counter = 1;
    let newFilename = `${nameWithoutExt} (${counter})${extension ? '.' + extension : ''}`;

    while (existingNames.includes(newFilename)) {
        counter++;
        newFilename = `${nameWithoutExt} (${counter})${extension ? '.' + extension : ''}`;
    }

    return newFilename;
};

/**
 * Validate filename
 * @param filename File name to validate
 * @returns Error message if invalid, null if valid
 */
export const validateFilename = (filename: string): string | null => {
    if (!filename.trim()) {
        return 'Filename cannot be empty';
    }

    if (filename.length > 255) {
        return 'Filename is too long (max 255 characters)';
    }

    const invalidChars = /[<>:"/\\|?*\x00-\x1F]/g;
    if (invalidChars.test(filename)) {
        return 'Filename contains invalid characters';
    }

    const reservedNames = ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'];
    const nameWithoutExt = filename.split('.')[0].toUpperCase();
    if (reservedNames.includes(nameWithoutExt)) {
        return 'Filename is reserved by the system';
    }

    return null;
};
