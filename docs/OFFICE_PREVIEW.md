# Office 文档预览（Word / Excel / PowerPoint）

FileManager 与附件卡片支持在浏览器内预览 Word、Excel、PowerPoint 文档。转换全部发生在客户端，
不需要后端做 Office → PDF 转换；预览能力由宿主 `fileService` 统一提供，任何插件都能复用。

## 能力入口

`@kn/common` 的 `FileService` 新增：

```ts
interface FileService {
    renderOfficePreview?: (
        source: OfficePreviewSource,
        container: HTMLElement,
        options: OfficePreviewOptions,
    ) => Promise<OfficePreviewHandle>;
}
```

- `source`: `{ fileId }`（优先，走带鉴权的文件中心下载）、`{ blob }`、或 `{ url }`。
- `options`: `fileName`（必需）、`kind`（可显式指定 `word | excel | ppt`）、`width`、`height`、
  `mode`（PowerPoint 的 `list` / `slide`）。
- 返回值：`{ kind, truncated?, destroy() }`。`destroy()` 会清空 DOM 并释放渲染器资源
  （ECharts 实例、docx 资源等）。调用方必须在关闭/切换文件时调用它。

```ts
const handle = await fileService.renderOfficePreview?.(
    { fileId: file.id },
    hostElement,
    { fileName: file.name, kind: 'word', width: hostElement.clientWidth },
);
// later, when the dialog closes or switches files
handle?.destroy();
```

`@kn/core` 的 `FileServiceImpl` 是唯一实现；插件只通过 `useFileService()` 调用，不要自己注册
同名服务。

## 支持的格式

| 类型 | 扩展名 | 渲染器 |
| --- | --- | --- |
| Word | `.docx` `.docm` `.dotx` | [`docx-preview`](https://github.com/VolodymyrBaydalka/docxjs) |
| Excel | `.xlsx` `.xlsm` `.xlsb` `.xls` `.ods` | [`xlsx` (SheetJS)](https://sheetjs.com/) |
| PowerPoint | `.pptx` `.pptm` `.ppsx` `.potx` | [`pptx-preview`](https://www.npmjs.com/package/pptx-preview) |

**不支持**旧二进制格式 `.doc` / `.ppt`：浏览器侧没有可靠的纯前端解析器。它们仍然按原逻辑
“不可预览”，用户可以通过下载在本地打开。其他 Office 变体（例如 `.odt` / `.odp`）同理。

识别规则：

- 文件扩展名优先；
- 没有扩展名时，才用精确的 OOXML MIME 类型兜底（`application/vnd.openxmlformats-...`）；
- 后端粗粒度 MIME（如 `OTHER`）不会让普通文件误判为 Office 文档。

## 渲染约定

- **懒加载**：`docx-preview`、`xlsx`、`pptx-preview` 通过动态 `import()` 加载；支持代码分割的宿主
  （Vite / electron-vite，也就是本仓库的 Web 与桌面运行时）只在第一次预览时下载对应 chunk。
  UMD 产物会内联这些依赖，因此发布包体积会变大，但首屏执行路径不变。
- **Word**：保留段落、表格、页眉/页脚、编号与分页；图片/字体用 base64 内联，关闭弹窗后没有
  残留的 object URL。
- **Excel**：每个工作表一个标签页；保留合并单元格、数字/日期格式和超链接。为防卡死：
  - 最多 20 个工作表、2000 行、100 列；
  - 超限时返回值带 `truncated: true`，UI 显示“仅显示部分内容”；
  - 生成的表格 HTML 会经过白名单清洗（去掉脚本、事件属性、非安全协议链接）。
- **PowerPoint**：`list` 模式把所有幻灯片纵向排列，交给弹窗滚动；`slide` 模式为单页视口。
  原生图表由 ECharts 渲染。
- **响应式**：宽度按容器宽度计算并限制在 280–1600px；移动端仍可横向滚动查看宽表/宽页面。

## 文件封面 / 缩略图

文件卡片通过 `FileService.getFileCover` 懒加载封面：

```ts
fileService.getFileCover?.(
    { fileId: file.id },
    { fileName: file.name, kind: 'ppt', width: 480 },
);
```

生成顺序：

1. **Office 内置缩略图**：直接从 OOXML 包的 `docProps/thumbnail.jpeg|jpg|png` 读取
   Office/WPS 保存时写入的首屏快照，最快且保真。内置缩略图如果是空白（常见于 WPS
   或“不保存预览”的文件），检测后会自动丢弃。
2. **文字封面兜底**：没有可用内置缩略图时，从 PPT 第一张幻灯片 / Word 段落 / Excel
   工作表里抽取前几行文字，用 Canvas 画一张轻量标题封面（类型色 + 标题 + 摘要）。
   不再在卡片里启动 `docx-preview` / `pptx-preview` / `html2canvas`，避免滚动卡顿。
3. **视频封面**：用文件中心的预览直链截取首帧（不下载完整视频）。
4. **PDF**：继续走服务端 `getFileThumbnail` 的第一页渲染。

文件卡片侧由 `useFileThumbnail` 负责：`IntersectionObserver` 只在卡片进入视口附近时触发，
再用 `requestIdleCallback` 等浏览器空闲时开始；同一时间只跑 1 个任务，成功后按 `fileId`
缓存 object URL，失败记录避免反复重试。超过 16 MB 的 Office 文件不生成封面，避免为了
一个卡片封面下载整个大文件。

> 卡片封面不做真实首屏渲染。需要与文档完全一致的首图时，应由服务端异步生成并缓存
> （类似 PDF thumbnail），不要把渲染器放回网格主线程。

## UI 接入位置

- `packages/plugin-file-manager/src/utils/fileUtils.ts`
  - `PreviewKind` 增加 `word | excel | ppt`；
  - `getPreviewKind()` 识别 Office 扩展名 / MIME；
  - `isPreviewable()` 因此自动让预览按钮、双击打开和附件卡片生效。
- `packages/plugin-file-manager/src/editor-extensions/component/office/OfficePreviewPane.tsx`
  - 只负责 host 元素、loading/error、重试、下载兜底和 `destroy()`；
  - 所有转换逻辑在 `fileService` 中，避免 UI 与能力实现耦合。
- `packages/plugin-file-manager/src/editor-extensions/component/dialogs/FilePreviewDialog.tsx`
  - Office 分支在“无 URL”兜底之前处理，因为只要存在 `fileId` 就能预览，不依赖下载 URL。

附件预览（`AttachmentView`）复用了同一个 `FilePreviewDialog`，因此自动获得相同能力。

## 自测

```bash
# 核心：扩展名/MIME 识别、宽度夹取、Excel 模型（合并单元格/截断/清洗前数据）
pnpm --filter @kn/core check:office-preview

# FileManager：预览类型识别与 MIME 兜底
pnpm --filter @kn/file-manager check:office
```

两个检查都在包级 `check` / `test` 链里。

## 已知边界

- PowerPoint 预览依赖 npm 包 `pptx-preview`（包本身可免费商用，源码不公开），图表由 ECharts 渲染。
- 文档保真度受渲染库限制：复杂 Word 域、SmartArt、部分 PPT 动画/3D 效果不会逐像素还原。
- 纯客户端渲染受设备性能限制；超大 PPT/Word 首屏会较慢，Excel 已做行列/工作表截断。
- 没有服务端转换，因此 `.doc` / `.ppt` 只能下载后本地打开；若以后后端提供
  LibreOffice → PDF，可把 `renderOfficePreview` 作为策略入口，在不改 UI 的前提下替换实现。