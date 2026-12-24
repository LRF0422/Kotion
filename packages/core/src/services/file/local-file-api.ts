/**
 * Local implementation of the file-center endpoints.
 *
 * Plugins (the file manager in particular) still call `useApi(FILE_CENTER_APIS.X)`.
 * On desktop with a local file store we answer those requests from `file.*`
 * capabilities instead of the network, shaping the payloads like the former
 * server so the UI does not need a second code path.
 */
import {
    registerLocalApiHandler,
    resolveDesktop,
    type LocalFileRecord,
} from "@kn/common";

const ROOT = "0";

const iso = (value: number | null | undefined): string | null =>
    value == null ? null : new Date(value).toISOString();

/** Shape a local record like the file-center API's response. */
const toApiRecord = (record: LocalFileRecord) => ({
    id: record.id,
    parentId: record.parentId,
    name: record.name,
    type: { value: record.type, label: record.type === "FOLDER" ? "Folder" : "File" },
    size: record.size,
    mimeType: record.mimeType ?? null,
    mediaType: record.mimeType ?? null,
    path: record.id,
    fileKey: record.id,
    favorite: record.favorite ? 1 : 0,
    trashed: record.trashed,
    trashedTime: iso(record.trashedAt),
    createTime: iso(record.createdAt),
    updateTime: iso(record.updatedAt),
    lastAccessedTime: iso(record.lastAccessedAt),
    metadata: record.metadata,
});

const ok = <T>(data: T) => ({ code: 200, success: true, msg: "", data });

let installed = false;

/** Register the local file-center handler once. Safe to call on every boot. */
export function installLocalFileCenterApi(): void {
    if (installed) return;
    installed = true;

    registerLocalApiHandler(async ({ api, param, body }) => {
        const desktop = resolveDesktop();
        if (!desktop || !desktop.has("file.info")) return undefined;
        const url = api.url;
        if (!url.startsWith("/knowledge-file-center")) return undefined;

        const p = (param ?? {}) as Record<string, unknown>;
        const b = (body ?? {}) as Record<string, unknown>;
        const method = api.method;
        const invoke = desktop.invoke.bind(desktop);

        // ---- folders -----------------------------------------------------
        if (method === "GET" && url === "/knowledge-file-center/folder/root") {
            const children = await invoke("file.listChildren", { parentId: ROOT });
            return ok(children.filter((item) => item.type === "FOLDER").map(toApiRecord));
        }
        if (method === "GET" && url === "/knowledge-file-center/folder/children") {
            const children = await invoke("file.listChildren", {
                parentId: typeof p.folderId === "string" ? p.folderId : ROOT,
            });
            return ok(children.map(toApiRecord));
        }
        if (method === "GET" && url === "/knowledge-file-center/folder/children/page") {
            const children = await invoke("file.listChildren", {
                parentId: typeof p.folderId === "string" ? p.folderId : ROOT,
            });
            return ok({
                records: children.map(toApiRecord),
                total: children.length,
                current: 1,
                pageSize: children.length,
            });
        }

        // ---- reads -------------------------------------------------------
        if (method === "GET" && url === "/knowledge-file-center/file/search") {
            const keyword = typeof p.keyword === "string" ? p.keyword : "";
            const records = await invoke("file.search", {
                keyword,
                ...(typeof p.folderId === "string" ? { folderId: p.folderId } : {}),
            });
            return ok(records.map(toApiRecord));
        }
        if (method === "GET" && url === "/knowledge-file-center/favorites") {
            const records = await invoke("file.listFavorites");
            return ok(records.map(toApiRecord));
        }
        if (method === "GET" && url === "/knowledge-file-center/recent") {
            const records = await invoke("file.listRecent", {
                ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
            });
            return ok(records.map(toApiRecord));
        }
        if (method === "GET" && url === "/knowledge-file-center/trash") {
            const records = await invoke("file.listTrash");
            return ok(records.map(toApiRecord));
        }
        if (method === "GET" && /^\/knowledge-file-center\/file\/[^/]+$/.test(url)) {
            const record = await invoke("file.get", { fileId: String(p.fileId ?? "") });
            return ok(record ? toApiRecord(record) : null);
        }
        if (method === "GET" && /^\/knowledge-file-center\/file\/[^/]+\/access-urls$/.test(url)) {
            const record = await invoke("file.get", { fileId: String(p.fileId ?? "") });
            if (!record) throw new Error("File not found");
            const fileUrl = `knfile://files/${encodeURIComponent(record.id)}`;
            return ok({
                previewUrl: fileUrl,
                downloadUrl: fileUrl,
                expiresAt: "2099-12-31T23:59:59.000Z",
            });
        }

        // ---- creation ----------------------------------------------------
        if (method === "POST" && url === "/knowledge-file-center/file") {
            const record = await invoke("file.createFolder", {
                name: String(b.name ?? ""),
                parentId: typeof b.parentId === "string" && b.parentId ? b.parentId : ROOT,
            });
            return ok({ id: record.id });
        }
        if (method === "POST" && /^\/knowledge-file-center\/file\/(upload|batch-upload)$/.test(url)) {
            const form = body instanceof FormData ? body : null;
            if (!form) return undefined;
            const files = form.getAll("file").filter((entry): entry is File => entry instanceof File);
            const parentId = form.get("parentId");
            const saved: ReturnType<typeof toApiRecord>[] = [];
            for (const file of files) {
                const { record } = await invoke("file.save", {
                    name: file.name,
                    ...(typeof parentId === "string" && parentId ? { parentId } : {}),
                    mimeType: file.type || "application/octet-stream",
                    data: new Uint8Array(await file.arrayBuffer()),
                });
                saved.push(toApiRecord(record));
            }
            return ok(url.endsWith("batch-upload") ? saved : saved[0] ?? null);
        }

        // ---- mutations ---------------------------------------------------
        if (method === "PUT" && /^\/knowledge-file-center\/file\/[^/]+\/rename$/.test(url)) {
            const record = await invoke("file.rename", {
                fileId: String(p.fileId ?? ""),
                name: String(b.newName ?? b.name ?? ""),
            });
            return ok(toApiRecord(record));
        }
        if (method === "PUT" && url === "/knowledge-file-center/file/move") {
            const record = await invoke("file.move", {
                fileId: String(b.sourceId ?? b.fileId ?? ""),
                parentId: String(b.targetId ?? b.targetParentId ?? ROOT),
            });
            return ok(toApiRecord(record));
        }
        if (method === "POST" && /^\/knowledge-file-center\/file\/[^/]+\/copy$/.test(url)) {
            const record = await invoke("file.copy", {
                fileId: String(p.fileId ?? ""),
                parentId: String(p.targetParentId ?? p.targetId ?? ROOT),
            });
            return ok(toApiRecord(record));
        }
        if (method === "PUT" && /^\/knowledge-file-center\/file\/[^/]+\/trash$/.test(url)) {
            const records = await invoke("file.trash", { fileId: String(p.fileId ?? "") });
            return ok(records.map(toApiRecord));
        }
        if (method === "PUT" && /^\/knowledge-file-center\/file\/[^/]+\/restore$/.test(url)) {
            const records = await invoke("file.restore", { fileId: String(p.fileId ?? "") });
            return ok(records.map(toApiRecord));
        }
        if (method === "DELETE" && /^\/knowledge-file-center\/file\/[^/]+\/purge$/.test(url)) {
            await invoke("file.purge", { fileId: String(p.fileId ?? "") });
            return ok(true);
        }
        if (method === "DELETE" && url === "/knowledge-file-center/trash") {
            const count = await invoke("file.emptyTrash");
            return ok(count);
        }
        if (method === "DELETE" && /^\/knowledge-file-center\/file\/[^/]+$/.test(url)) {
            const records = await invoke("file.trash", { fileId: String(p.fileId ?? "") });
            return ok(records.map(toApiRecord));
        }
        if (method === "POST" && /^\/knowledge-file-center\/file\/[^/]+\/favorite$/.test(url)) {
            const record = await invoke("file.toggleFavorite", {
                fileId: String(p.fileId ?? ""),
                ...(typeof p.favorite === "boolean" ? { favorite: p.favorite } : {}),
            });
            return ok(toApiRecord(record));
        }

        return undefined;
    });
}
