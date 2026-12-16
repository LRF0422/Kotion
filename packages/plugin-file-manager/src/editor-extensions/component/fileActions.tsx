import React from "react";
import {
    EyeIcon, Pencil, FolderInput, Copy, Files, Download, Info,
    Trash2, StarIcon, ArrowLeft, FolderOpenIcon, FolderPlusIcon,
    UploadIcon, FolderUpIcon, CheckSquare, Square,
} from "@kn/icon";
import type { FileItem, FileManagerState } from "./FileContext";
import { isPreviewable } from "../../utils/fileUtils";

export interface FileAction {
    key: string;
    label: string;
    icon: React.ReactNode;
    run: () => void;
    destructive?: boolean;
    /** 在该项前插入分隔线(用于下拉/右键菜单分组) */
    separatorBefore?: boolean;
    /** 是否为常用操作 —— 选择栏优先以图标按钮平铺展示 */
    primary?: boolean;
}

/** 构建作用于 `files` 的操作列表 —— 卡片 / 列表 / 右键菜单 / 选择栏 共用此唯一来源 */
export const getFileActions = (files: FileItem[], ctx: FileManagerState): FileAction[] => {
    if (files.length === 0 || ctx.selectable) return [];

    const single = files.length === 1 ? files[0] : null;
    const isTrash = ctx.view === 'trash';
    const ids = files.map((f) => f.id);

    if (isTrash) {
        return [
            {
                key: 'restore',
                label: ctx.t('actions.restore'),
                icon: <ArrowLeft className="h-4 w-4" />,
                primary: true,
                run: () => ctx.restoreFiles(ids),
            },
            {
                key: 'purge',
                label: ctx.t('actions.deleteForever'),
                icon: <Trash2 className="h-4 w-4" />,
                destructive: true,
                separatorBefore: true,
                run: () => ctx.requestPurge(files),
            },
        ];
    }

    const actions: FileAction[] = [];
    const canPreview = !!single && !single.isFolder && isPreviewable(single.name, single.mediaType);
    const hasFile = files.some((f) => !f.isFolder);
    const allFavorited = files.every((f) => f.favorite === 1);

    if (canPreview && single) {
        actions.push({
            key: 'preview',
            label: ctx.t('actions.preview'),
            icon: <EyeIcon className="h-4 w-4" />,
            primary: true,
            run: () => ctx.requestPreview(single),
        });
    }

    if (single) {
        actions.push({
            key: 'rename',
            label: ctx.t('actions.rename'),
            icon: <Pencil className="h-4 w-4" />,
            separatorBefore: canPreview,
            run: () => ctx.requestRename(single),
        });
    }

    actions.push(
        {
            key: 'move',
            label: ctx.t('actions.moveTo'),
            icon: <FolderInput className="h-4 w-4" />,
            primary: true,
            separatorBefore: !single,
            run: () => ctx.requestMove(files),
        },
        {
            key: 'copy',
            label: ctx.t('actions.copy'),
            icon: <Copy className="h-4 w-4" />,
            run: () => ctx.handleCopy(files),
        },
        {
            key: 'duplicate',
            label: ctx.t('actions.duplicate'),
            icon: <Files className="h-4 w-4" />,
            run: () => ctx.handleDuplicate(files),
        },
    );

    actions.push({
        key: 'favorite',
        label: allFavorited ? ctx.t('actions.removeFromFavorites') : ctx.t('actions.addToFavorites'),
        icon: <StarIcon className={allFavorited ? "h-4 w-4 fill-yellow-400 text-yellow-400" : "h-4 w-4"} />,
        separatorBefore: true,
        run: () => {
            const targets = allFavorited ? files : files.filter((file) => file.favorite !== 1);
            targets.forEach((file) => ctx.toggleFavorite(file));
        },
    });

    if (hasFile) {
        actions.push({
            key: 'download',
            label: ctx.t('actions.download'),
            icon: <Download className="h-4 w-4" />,
            primary: true,
            run: () => files.filter((f) => !f.isFolder).forEach((f) => ctx.downloadFile(f)),
        });
    }

    if (single) {
        actions.push({
            key: 'details',
            label: ctx.t('actions.properties'),
            icon: <Info className="h-4 w-4" />,
            run: () => ctx.requestDetails(single),
        });
    }

    actions.push({
        key: 'delete',
        label: ctx.t('actions.delete'),
        icon: <Trash2 className="h-4 w-4" />,
        destructive: true,
        primary: true,
        separatorBefore: true,
        run: () => ctx.requestDelete(files),
    });

    return actions;
};

/**
 * 侧栏文件夹树的操作列表。
 *
 * 与 `getFileActions` 分开：侧栏需要「进入 / 在此新建 / 在此上传」这类
 * 以文件夹为目标的动作；选择器模式下则只暴露选择/取消选择。
 */
export const getFolderActions = (file: FileItem, ctx: FileManagerState): FileAction[] => {
    if (!file.isFolder) return [];

    if (ctx.selectable) {
        if (!ctx.isItemSelectable(file)) return [];
        const selected = ctx.isSelected(file.id);
        return [{
            key: 'select',
            label: selected ? ctx.t('actions.deselect') : ctx.t('actions.select'),
            icon: selected
                ? <CheckSquare className="h-4 w-4" />
                : <Square className="h-4 w-4" />,
            run: () => ctx.selectItem(file, { metaKey: true }, [file]),
        }];
    }

    const favorited = file.favorite === 1;
    const canCreate = ctx.view === 'home';
    return [
        {
            key: 'open',
            label: ctx.t('actions.open'),
            icon: <FolderOpenIcon className="h-4 w-4" />,
            run: () => ctx.navigateToFolder(file.id, file.name),
        },
        {
            key: 'rename',
            label: ctx.t('actions.rename'),
            icon: <Pencil className="h-4 w-4" />,
            run: () => ctx.requestRename(file),
        },
        ...(canCreate ? [
            {
                key: 'new-folder',
                label: ctx.t('actions.newSubfolder'),
                icon: <FolderPlusIcon className="h-4 w-4" />,
                separatorBefore: true,
                run: () => ctx.createFolderIn(file.id),
            },
            {
                key: 'upload-file',
                label: ctx.t('actions.uploadHere'),
                icon: <UploadIcon className="h-4 w-4" />,
                run: () => ctx.uploadFileTo(file.id),
            },
            {
                key: 'upload-folder',
                label: ctx.t('actions.uploadFolderHere'),
                icon: <FolderUpIcon className="h-4 w-4" />,
                run: () => ctx.uploadFolderTo(file.id),
            },
        ] as FileAction[] : []),
        {
            key: 'move',
            label: ctx.t('actions.moveTo'),
            icon: <FolderInput className="h-4 w-4" />,
            separatorBefore: true,
            run: () => ctx.requestMove([file]),
        },
        {
            key: 'favorite',
            label: favorited ? ctx.t('actions.removeFromFavorites') : ctx.t('actions.addToFavorites'),
            icon: <StarIcon className={favorited ? "h-4 w-4 fill-yellow-400 text-yellow-400" : "h-4 w-4"} />,
            run: () => ctx.toggleFavorite(file),
        },
        {
            key: 'details',
            label: ctx.t('actions.properties'),
            icon: <Info className="h-4 w-4" />,
            separatorBefore: true,
            run: () => ctx.requestDetails(file),
        },
        {
            key: 'delete',
            label: ctx.t('actions.delete'),
            icon: <Trash2 className="h-4 w-4" />,
            destructive: true,
            separatorBefore: true,
            run: () => ctx.requestDelete([file]),
        },
    ];
};
