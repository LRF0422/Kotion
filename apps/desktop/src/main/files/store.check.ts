/**
 * Runtime checks for the local file store (records + blobs).
 *
 * Run with: pnpm --filter @kn/desktop check:files
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorageDatabase } from '../storage/sqlite-store';
import { FILE_MIGRATIONS } from './schema';
import { LocalFileStore } from './store';

let pass = 0;
let fail = 0;

function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1;
        console.log('  ok   ' + name);
    } else {
        fail += 1;
        console.log('  FAIL ' + name + (actual === undefined ? '' : '  -> ' + JSON.stringify(actual)));
    }
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function main(): void {
    let clock = 1_000_000;
    const now = (): number => (clock += 1000);
    const blobsDir = mkdtempSync(join(tmpdir(), 'kn-files-'));
    const opened = openStorageDatabase(':memory:', () => {}, {
        migrations: FILE_MIGRATIONS,
        label: 'files',
    });
    const store = new LocalFileStore(opened.db, { blobsDir, now });

    console.log('\nFolders and files');
    const docs = store.createFolder('Docs', '0');
    check('a folder is created at the root', docs.type === 'FOLDER' && docs.parentId === '0');
    const file = store.saveFile({ name: 'note.txt', parentId: docs.id, mimeType: 'text/plain', data: bytes('hello') });
    check('a file is saved with its blob', file.type === 'FILE' && file.size === 5);
    check('the blob exists on disk', existsSync(store.blobPathFor(file.id)));
    check('listChildren returns the folder contents', store.listChildren(docs.id).map((item) => item.name).join(',') === 'note.txt');
    check('reading returns the bytes', new TextDecoder().decode(store.read(file.id)) === 'hello');
    check('root folders exclude files', store.getRootFolders().map((item) => item.name).join(',') === 'Docs');

    console.log('\nRename, move, copy, search');
    store.rename(file.id, 'renamed.txt');
    check('rename updates the name', store.get(file.id)?.name === 'renamed.txt');
    store.move(file.id, '0');
    check('move changes the parent', store.get(file.id)?.parentId === '0');
    const copied = store.copy(file.id, docs.id);
    check('copy creates a new record', copied.id !== file.id && copied.name === 'renamed.txt');
    check('copy duplicates the blob', existsSync(store.blobPathFor(copied.id)));
    check(
        'search finds by name',
        store.search('renamed', '0').length === 2 &&
            store.search('renamed', '0').every((item) => item.name === 'renamed.txt'),
    );
    check('search inside a folder stays scoped', store.search('renamed', docs.id).length === 1);

    console.log('\nFavorites and recent');
    store.toggleFavorite(file.id);
    check('favorite is remembered', store.listFavorites().some((item) => item.id === file.id));
    check('recent lists files', store.listRecent(5).some((item) => item.id === file.id));

    console.log('\nTrash and restore');
    const trashed = store.trash(docs.id);
    check('trashing a folder covers its children', trashed.length === 2);
    check('trashed children disappear from listChildren', store.listChildren(docs.id).length === 0);
    check('trash lists only the top of the subtree', store.listTrash().map((item) => item.id).join(',') === docs.id);
    store.restore(docs.id);
    check('restore brings the subtree back', store.listChildren(docs.id).length === 1);
    check('trash is empty after restore', store.listTrash().length === 0);

    console.log('\nPurge and info');
    store.trash(file.id);
    store.emptyTrash();
    check('emptyTrash removes the record', store.get(file.id) === null);
    check('emptyTrash removes the blob', !existsSync(store.blobPathFor(file.id)));
    const info = store.info();
    check('info counts files and folders', info.fileCount === 1 && info.folderCount === 1, info);
    check('urlFor points at the local protocol', store.urlFor(copied.id).startsWith('knfile://files/'));

    opened.db.close();
    rmSync(blobsDir, { recursive: true, force: true });
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    if (fail > 0) process.exit(1);
}

try {
    main();
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/NODE_MODULE_VERSION|was compiled against a different Node\.js version|invalid ELF header|mach-o/i.test(message)) {
        console.log(
            '\nSKIP: better-sqlite3 is built for a different runtime than this Node ' +
                `(${process.version}).\n` +
                'Reinstalling for Node: pnpm --filter @kn/desktop rebuild:native:node',
        );
        process.exit(0);
    }
    console.error(error);
    process.exit(1);
}
