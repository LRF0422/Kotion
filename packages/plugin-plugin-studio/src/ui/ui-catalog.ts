/**
 * Plugin Studio — `@kn/ui` component catalogue for the authoring agent.
 *
 * `@kn/ui` is a host module: a plugin that writes `import { Button } from
 * '@kn/ui'` gets the host's copy at runtime, already styled by the host's
 * stylesheet. The transport has always worked; what plugins written by the
 * agent lacked was *discovery* — the skill said "use @kn/ui" without naming
 * one component, so the model fell back to bare `<button>` + inline styles.
 *
 * This module is the component-side counterpart of `../icons/icon-art`: a
 * curated catalogue (what each family is for, which sibling exports travel
 * together, a paste-ready snippet, where the source lives) plus pure matching
 * helpers. The *live* export list comes from the running host (`Object.keys`
 * of the `@kn/ui` module, injected by the plugin entry), so the tool can mark
 * an entry unavailable on an older host and surface components the catalogue
 * does not know yet.
 *
 * Import-free on purpose: the tool test loads it under Node.
 */

export type UiFamily =
    | 'form'
    | 'layout'
    | 'overlay'
    | 'navigation'
    | 'feedback'
    | 'data'
    | 'chart'
    | 'utility'

export interface UiFamilyMeta {
    id: UiFamily
    title: string
    summary: string
}

export interface UiCatalogEntry {
    /** The export plugins import; also the entry's identity. */
    name: string
    family: UiFamily
    /** One line: what it is for and when to pick it over a sibling. */
    summary: string
    /** Sibling exports normally used together (sub-components, variants, hooks). */
    parts?: readonly string[]
    /** Source file under `@kn/ui`, for `readHostApiFile({ package: '@kn/ui', path })`. */
    at: string
    /**
     * `false` when `at` only re-exports the name from a dependency (sonner, cva,
     * date-fns…) so `readHostApiFile` must read the whole file, not a `symbol`.
     */
    declared?: false
    /** Minimal usage the model can paste and adapt. */
    snippet: string
    /** Gotchas: required providers, host-mounted singletons, sizing. */
    notes?: string
}

export const UI_FAMILIES: readonly UiFamilyMeta[] = [
    { id: 'form', title: '表单与输入', summary: '按钮、输入框、选择、开关、日期；配合 Form + useForm + zod 做校验。' },
    { id: 'layout', title: '布局与容器', summary: '卡片、分隔线、滚动区、折叠、分栏、列表项。' },
    { id: 'overlay', title: '浮层', summary: '对话框、抽屉、气泡、提示、下拉菜单、命令面板；都是受控/非受控二选一的 Radix 组合件。' },
    { id: 'navigation', title: '导航', summary: '页签、面包屑、分页、步骤条。' },
    { id: 'feedback', title: '反馈与状态', summary: '徽标、警告条、骨架屏、进度、空状态、轻提示（toast）。' },
    { id: 'data', title: '数据展示', summary: '表格、头像、时间线、代码查看。' },
    { id: 'chart', title: '图表', summary: 'shadcn ChartContainer + 宿主转发的 recharts 组件。' },
    { id: 'utility', title: '工具函数与 hooks', summary: 'cn 合并类名、cva 变体、剪贴板/响应式 hooks、date-fns。' },
]

/** Rules the skill repeats verbatim; kept here so the tool and the prompt agree. */
export const UI_RULES: readonly string[] = [
    '有 @kn/ui 对应件时不要手写 <button> / <input> / <select> / <textarea>，也不要写 style={{...}} 做视觉——用组件 + Tailwind 类。',
    '所有东西都从 \'@kn/ui\' 包根 import（子路径会回退到包根）；不要 import \'@kn/ui/components/...\'。',
    '组合件（Dialog / Select / DropdownMenu / Tabs …）要成套用：Root + Trigger + Content + Item；只写 Root 什么都不会出现。',
    '轻提示直接 toast(\'已保存\')：宿主已挂 <Toaster/>，插件不要再挂一个。',
    'Tooltip 必须包在 <TooltipProvider> 里（宿主没有全局 provider）。',
    '颜色用语义色类（bg-background / text-foreground / text-muted-foreground / bg-accent / border / bg-primary / text-destructive），不要写死十六进制，否则深色主题会错。',
    '组件 props 以源码为准：readHostApiFile({ package: \'@kn/ui\', path: <at>, symbol? })。',
]

const BTN = 'src/components/ui/button.tsx'

export const UI_CATALOG: readonly UiCatalogEntry[] = [
    /* ---- form ----------------------------------------------------- */
    {
        name: 'Button',
        family: 'form',
        summary: '按钮。variant: default | secondary | outline | ghost | destructive | link；size: default | sm | lg | icon | icon-sm | icon-xs。',
        parts: ['buttonVariants'],
        at: BTN,
        snippet: `<Button size="sm" variant="outline" onClick={run} disabled={busy}>运行</Button>`,
        notes: 'asChild 可把样式套到 <a> 等子元素上；图标按钮用 size="icon-sm" 配 @kn/icon 的 h-4 w-4。',
    },
    {
        name: 'IconButton',
        family: 'form',
        summary: '只有图标的按钮，自带无障碍 label。',
        at: 'src/components/ui/icon-button.tsx',
        snippet: `<IconButton aria-label="刷新" onClick={reload}><RefreshCw className="h-4 w-4" /></IconButton>`,
    },
    {
        name: 'Input',
        family: 'form',
        summary: '单行输入框，原生 input 的全部 props。',
        at: 'src/components/ui/input.tsx',
        snippet: `<Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="example.com" />`,
    },
    {
        name: 'Textarea',
        family: 'form',
        summary: '多行输入。',
        at: 'src/components/ui/textarea.tsx',
        snippet: `<Textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} />`,
    },
    {
        name: 'Label',
        family: 'form',
        summary: '表单标签；配 htmlFor 与输入控件的 id。',
        at: 'src/components/ui/label.tsx',
        snippet: `<div className="space-y-1.5"><Label htmlFor="host">主机</Label><Input id="host" /></div>`,
    },
    {
        name: 'Select',
        family: 'form',
        summary: '下拉单选（Radix）。受控用 value/onValueChange。',
        parts: ['SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem', 'SelectGroup', 'SelectLabel', 'SelectSeparator'],
        at: 'src/components/ui/select.tsx',
        snippet: [
            `<Select value={mode} onValueChange={setMode}>`,
            `    <SelectTrigger className="w-40"><SelectValue placeholder="选择模式" /></SelectTrigger>`,
            `    <SelectContent>`,
            `        <SelectItem value="fast">快速</SelectItem>`,
            `        <SelectItem value="full">完整</SelectItem>`,
            `    </SelectContent>`,
            `</Select>`,
        ].join('\n'),
        notes: 'SelectItem 的 value 不能是空字符串。',
    },
    {
        name: 'MultiSelect',
        family: 'form',
        summary: '多选下拉（带标签展示）。',
        at: 'src/components/ui/multi-select.tsx',
        snippet: `<MultiSelect options={options} value={selected} onChange={setSelected} />`,
        notes: 'props 形状看源码：options 为 { label, value }[]。',
    },
    {
        name: 'Checkbox',
        family: 'form',
        summary: '复选框；checked/onCheckedChange（值可能是 "indeterminate"）。',
        at: 'src/components/ui/checkbox.tsx',
        snippet: `<div className="flex items-center gap-2"><Checkbox id="auto" checked={auto} onCheckedChange={(v) => setAuto(v === true)} /><Label htmlFor="auto">自动刷新</Label></div>`,
    },
    {
        name: 'Switch',
        family: 'form',
        summary: '开关；checked/onCheckedChange。',
        at: 'src/components/ui/switch.tsx',
        snippet: `<Switch checked={enabled} onCheckedChange={setEnabled} />`,
    },
    {
        name: 'RadioGroup',
        family: 'form',
        summary: '单选组。',
        parts: ['RadioGroupItem'],
        at: 'src/components/ui/radio-group.tsx',
        snippet: `<RadioGroup value={v} onValueChange={setV}><div className="flex items-center gap-2"><RadioGroupItem value="a" id="a" /><Label htmlFor="a">A</Label></div></RadioGroup>`,
    },
    {
        name: 'Slider',
        family: 'form',
        summary: '滑块；value 是数组。',
        at: 'src/components/ui/slider.tsx',
        snippet: `<Slider value={[size]} min={8} max={32} step={1} onValueChange={([v]) => setSize(v)} />`,
    },
    {
        name: 'Toggle',
        family: 'form',
        summary: '可按下的切换按钮；多个互斥/多选用 ToggleGroup。',
        parts: ['ToggleGroup', 'ToggleGroupItem', 'toggleVariants'],
        at: 'src/components/ui/toggle.tsx',
        snippet: `<ToggleGroup type="single" value={view} onValueChange={(v) => v && setView(v)}><ToggleGroupItem value="list">列表</ToggleGroupItem><ToggleGroupItem value="grid">网格</ToggleGroupItem></ToggleGroup>`,
    },
    {
        name: 'Calendar',
        family: 'form',
        summary: '日历选日；更完整的日期时间用 DateTimePicker / SingleDayPicker / TimeInput。',
        parts: ['DateTimePicker', 'SingleDayPicker', 'TimeInput', 'TimePicker'],
        at: 'src/components/ui/calendar.tsx',
        snippet: `<Calendar mode="single" selected={date} onSelect={setDate} />`,
    },
    {
        name: 'TagInput',
        family: 'form',
        summary: '标签输入（回车添加、可删除）。',
        at: 'src/components/ui/tag-input/tag-input.tsx',
        snippet: `<TagInput tags={tags} setTags={setTags} placeholder="添加标签" />`,
        notes: 'props 名以源码为准。',
    },
    {
        name: 'FileUploader',
        family: 'form',
        summary: '拖拽/点击上传区。',
        at: 'src/components/ui/file-upload.tsx',
        snippet: `<FileUploader value={files} onValueChange={setFiles} dropzoneOptions={{ maxFiles: 1 }} />`,
        notes: '拿到 File 后，桌面端落盘走 desktop 的 fs.* 能力。',
    },
    {
        name: 'Form',
        family: 'form',
        summary: '表单：react-hook-form + zod 校验，Form* 子件负责 label/错误信息布局。',
        parts: ['FormField', 'FormItem', 'FormLabel', 'FormControl', 'FormDescription', 'FormMessage', 'useForm', 'zodResolver', 'z'],
        at: 'src/components/ui/form.tsx',
        snippet: [
            `const schema = z.object({ host: z.string().min(1, '必填') })`,
            `const form = useForm<z.infer<typeof schema>>({ resolver: zodResolver(schema), defaultValues: { host: '' } })`,
            `<Form {...form}>`,
            `    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">`,
            `        <FormField control={form.control} name="host" render={({ field }) => (`,
            `            <FormItem><FormLabel>主机</FormLabel><FormControl><Input {...field} /></FormControl><FormMessage /></FormItem>`,
            `        )} />`,
            `        <Button type="submit">保存</Button>`,
            `    </form>`,
            `</Form>`,
        ].join('\n'),
        notes: 'useForm / zodResolver / z 也都从 @kn/ui 导出，不要另装 zod。简单的两三个字段直接 useState + Input 即可。',
    },

    /* ---- layout --------------------------------------------------- */
    {
        name: 'Card',
        family: 'layout',
        summary: '卡片容器；标题/描述/内容/底部成套。',
        parts: ['CardHeader', 'CardTitle', 'CardDescription', 'CardContent', 'CardFooter'],
        at: 'src/components/ui/card.tsx',
        snippet: `<Card><CardHeader><CardTitle className="text-base">连接</CardTitle><CardDescription>最近一次 2 分钟前</CardDescription></CardHeader><CardContent>…</CardContent></Card>`,
    },
    {
        name: 'Separator',
        family: 'layout',
        summary: '分隔线；orientation="vertical" 做竖线。',
        at: 'src/components/ui/separator.tsx',
        snippet: `<Separator className="my-3" />`,
    },
    {
        name: 'ScrollArea',
        family: 'layout',
        summary: '自定义滚动条的滚动容器；父元素要有确定高度。',
        parts: ['ScrollBar'],
        at: 'src/components/ui/scroll-area.tsx',
        snippet: `<ScrollArea className="h-64 rounded-md border"><div className="p-3">…</div></ScrollArea>`,
    },
    {
        name: 'Collapsible',
        family: 'layout',
        summary: '单个可展开区域；多个手风琴用 Accordion。',
        parts: ['CollapsibleTrigger', 'CollapsibleContent'],
        at: 'src/components/ui/collapsible.tsx',
        snippet: `<Collapsible open={open} onOpenChange={setOpen}><CollapsibleTrigger asChild><Button variant="ghost" size="sm">高级</Button></CollapsibleTrigger><CollapsibleContent>…</CollapsibleContent></Collapsible>`,
    },
    {
        name: 'Accordion',
        family: 'layout',
        summary: '手风琴（type="single" | "multiple"）。',
        parts: ['AccordionItem', 'AccordionTrigger', 'AccordionContent'],
        at: 'src/components/ui/accordion.tsx',
        snippet: `<Accordion type="single" collapsible><AccordionItem value="a"><AccordionTrigger>标题</AccordionTrigger><AccordionContent>内容</AccordionContent></AccordionItem></Accordion>`,
    },
    {
        name: 'ResizablePanelGroup',
        family: 'layout',
        summary: '可拖拽分栏。',
        parts: ['ResizablePanel', 'ResizableHandle'],
        at: 'src/components/ui/resizable.tsx',
        snippet: `<ResizablePanelGroup direction="horizontal"><ResizablePanel defaultSize={30}>…</ResizablePanel><ResizableHandle /><ResizablePanel>…</ResizablePanel></ResizablePanelGroup>`,
    },
    {
        name: 'Item',
        family: 'layout',
        summary: '列表项（媒体 + 标题/描述 + 操作区），做设置项、列表行。',
        parts: ['ItemMedia', 'ItemContent', 'ItemTitle', 'ItemDescription', 'ItemActions', 'ItemGroup', 'ItemSeparator'],
        at: 'src/components/ui/item.tsx',
        snippet: `<Item><ItemContent><ItemTitle>自动同步</ItemTitle><ItemDescription>每 5 分钟</ItemDescription></ItemContent><ItemActions><Switch /></ItemActions></Item>`,
    },
    {
        name: 'Field',
        family: 'layout',
        summary: '不走 react-hook-form 时的字段布局（label/描述/错误）。',
        parts: ['FieldLabel', 'FieldDescription', 'FieldError', 'FieldGroup', 'FieldSet'],
        at: 'src/components/ui/field.tsx',
        snippet: `<Field><FieldLabel htmlFor="n">名称</FieldLabel><Input id="n" /><FieldDescription>展示用</FieldDescription></Field>`,
    },

    /* ---- overlay -------------------------------------------------- */
    {
        name: 'Dialog',
        family: 'overlay',
        summary: '模态对话框。',
        parts: ['DialogTrigger', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter', 'DialogClose'],
        at: 'src/components/ui/dialog.tsx',
        snippet: [
            `<Dialog open={open} onOpenChange={setOpen}>`,
            `    <DialogContent className="sm:max-w-md">`,
            `        <DialogHeader><DialogTitle>新建连接</DialogTitle><DialogDescription>填入主机信息</DialogDescription></DialogHeader>`,
            `        …`,
            `        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>取消</Button><Button onClick={save}>保存</Button></DialogFooter>`,
            `    </DialogContent>`,
            `</Dialog>`,
        ].join('\n'),
        notes: 'DialogContent 必须含 DialogTitle（无障碍要求，缺了会有 console 警告）。',
    },
    {
        name: 'ConfirmDialog',
        family: 'overlay',
        summary: '“确定要…吗？”二选一确认；删除类操作用 variant="destructive"。',
        at: 'src/components/ui/confirm-dialog.tsx',
        snippet: `<ConfirmDialog open={ask} onOpenChange={setAsk} title="删除连接？" description="不可恢复" confirmLabel="删除" cancelLabel="取消" variant="destructive" onConfirm={remove} />`,
        notes: '比 AlertDialog 成套件省事；需要自定义内容时再用 AlertDialog。',
    },
    {
        name: 'AlertDialog',
        family: 'overlay',
        summary: '阻断式确认框（不能点外面关掉）。',
        parts: ['AlertDialogTrigger', 'AlertDialogContent', 'AlertDialogHeader', 'AlertDialogTitle', 'AlertDialogDescription', 'AlertDialogFooter', 'AlertDialogAction', 'AlertDialogCancel'],
        at: 'src/components/ui/alert-dialog.tsx',
        snippet: `<AlertDialog open={open} onOpenChange={setOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>确认？</AlertDialogTitle></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={go}>继续</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>`,
    },
    {
        name: 'Sheet',
        family: 'overlay',
        summary: '侧边抽屉（side: right | left | top | bottom）。',
        parts: ['SheetTrigger', 'SheetContent', 'SheetHeader', 'SheetTitle', 'SheetDescription', 'SheetFooter', 'SheetClose'],
        at: 'src/components/ui/sheet.tsx',
        snippet: `<Sheet open={open} onOpenChange={setOpen}><SheetContent side="right"><SheetHeader><SheetTitle>详情</SheetTitle></SheetHeader>…</SheetContent></Sheet>`,
    },
    {
        name: 'Popover',
        family: 'overlay',
        summary: '点击弹出的小面板（非模态）。',
        parts: ['PopoverTrigger', 'PopoverContent', 'PopoverAnchor'],
        at: 'src/components/ui/popover.tsx',
        snippet: `<Popover><PopoverTrigger asChild><Button variant="outline" size="sm">筛选</Button></PopoverTrigger><PopoverContent className="w-64">…</PopoverContent></Popover>`,
    },
    {
        name: 'Tooltip',
        family: 'overlay',
        summary: '悬停提示。必须包在 TooltipProvider 里。',
        parts: ['TooltipProvider', 'TooltipTrigger', 'TooltipContent'],
        at: 'src/components/ui/tooltip.tsx',
        snippet: `<TooltipProvider delayDuration={300}><Tooltip><TooltipTrigger asChild><Button size="icon-sm" variant="ghost"><RefreshCw className="h-4 w-4" /></Button></TooltipTrigger><TooltipContent>刷新</TooltipContent></Tooltip></TooltipProvider>`,
        notes: '一个面板包一层 TooltipProvider 即可，不用每个 Tooltip 都包。',
    },
    {
        name: 'HoverCard',
        family: 'overlay',
        summary: '悬停展开的富内容卡片（比 Tooltip 大）。',
        parts: ['HoverCardTrigger', 'HoverCardContent'],
        at: 'src/components/ui/hover-card.tsx',
        snippet: `<HoverCard><HoverCardTrigger asChild><span className="underline">@user</span></HoverCardTrigger><HoverCardContent>…</HoverCardContent></HoverCard>`,
    },
    {
        name: 'DropdownMenu',
        family: 'overlay',
        summary: '下拉菜单（动作列表）；右键菜单用 ContextMenu。',
        parts: ['DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem', 'DropdownMenuSeparator', 'DropdownMenuLabel', 'DropdownMenuCheckboxItem', 'DropdownMenuSub', 'ContextMenu'],
        at: 'src/components/ui/dropdown-menu.tsx',
        snippet: `<DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm"><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onSelect={rename}>重命名</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem className="text-destructive" onSelect={remove}>删除</DropdownMenuItem></DropdownMenuContent></DropdownMenu>`,
    },
    {
        name: 'Command',
        family: 'overlay',
        summary: '可搜索的命令/选项列表（cmdk）；CommandDialog 是弹窗版。',
        parts: ['CommandDialog', 'CommandInput', 'CommandList', 'CommandEmpty', 'CommandGroup', 'CommandItem', 'CommandSeparator'],
        at: 'src/components/ui/command.tsx',
        snippet: `<Command><CommandInput placeholder="搜索…" /><CommandList><CommandEmpty>没有结果</CommandEmpty><CommandGroup heading="主机">{hosts.map((h) => <CommandItem key={h} onSelect={() => pick(h)}>{h}</CommandItem>)}</CommandGroup></CommandList></Command>`,
        notes: '做“可搜索的下拉”时用 Popover + Command 组合。',
    },

    /* ---- navigation ----------------------------------------------- */
    {
        name: 'Tabs',
        family: 'navigation',
        summary: '页签。',
        parts: ['TabsList', 'TabsTrigger', 'TabsContent'],
        at: 'src/components/ui/tabs.tsx',
        snippet: `<Tabs value={tab} onValueChange={setTab}><TabsList><TabsTrigger value="log">日志</TabsTrigger><TabsTrigger value="files">文件</TabsTrigger></TabsList><TabsContent value="log">…</TabsContent><TabsContent value="files">…</TabsContent></Tabs>`,
    },
    {
        name: 'Breadcrumb',
        family: 'navigation',
        summary: '面包屑。',
        parts: ['BreadcrumbList', 'BreadcrumbItem', 'BreadcrumbLink', 'BreadcrumbPage', 'BreadcrumbSeparator'],
        at: 'src/components/ui/breadcrumb.tsx',
        snippet: `<Breadcrumb><BreadcrumbList><BreadcrumbItem><BreadcrumbLink onClick={goRoot}>根</BreadcrumbLink></BreadcrumbItem><BreadcrumbSeparator /><BreadcrumbItem><BreadcrumbPage>src</BreadcrumbPage></BreadcrumbItem></BreadcrumbList></Breadcrumb>`,
    },
    {
        name: 'Pagination',
        family: 'navigation',
        summary: '分页控件（纯展示，自己管 page 状态）。',
        parts: ['PaginationContent', 'PaginationItem', 'PaginationLink', 'PaginationPrevious', 'PaginationNext', 'PaginationEllipsis'],
        at: 'src/components/ui/pagination.tsx',
        snippet: `<Pagination><PaginationContent><PaginationItem><PaginationPrevious onClick={prev} /></PaginationItem><PaginationItem><PaginationLink isActive>1</PaginationLink></PaginationItem><PaginationItem><PaginationNext onClick={next} /></PaginationItem></PaginationContent></Pagination>`,
    },
    {
        name: 'Stepper',
        family: 'navigation',
        summary: '步骤条。',
        parts: ['Step'],
        at: 'src/components/ui/stepper.tsx',
        snippet: `<Stepper activeStep={step}><Step label="连接" /><Step label="选择" /><Step label="完成" /></Stepper>`,
        notes: 'props 以源码为准。',
    },

    /* ---- feedback ------------------------------------------------- */
    {
        name: 'Badge',
        family: 'feedback',
        summary: '小标签/状态点。variant: default | secondary | outline | destructive。',
        parts: ['badgeVariants'],
        at: 'src/components/ui/badge.tsx',
        snippet: `<Badge variant={ok ? 'secondary' : 'destructive'}>{ok ? '在线' : '离线'}</Badge>`,
    },
    {
        name: 'Alert',
        family: 'feedback',
        summary: '内联警告/说明条；variant="destructive" 表示错误。',
        parts: ['AlertTitle', 'AlertDescription'],
        at: 'src/components/ui/alert.tsx',
        snippet: `<Alert variant="destructive"><AlertTitle>连接失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>`,
    },
    {
        name: 'toast',
        family: 'feedback',
        summary: '轻提示（sonner）：toast(msg) / toast.success / toast.error / toast.promise。宿主已挂 Toaster。',
        parts: ['Toaster'],
        at: 'src/components/ui/sonner.tsx',
        declared: false,
        snippet: `toast.success('已保存'); toast.error('连接失败：' + message)`,
        notes: '插件不要再渲染 <Toaster/>。useToast（旧 API）也在，但新代码用 toast。',
    },
    {
        name: 'Skeleton',
        family: 'feedback',
        summary: '加载占位骨架。',
        at: 'src/components/ui/skeleton.tsx',
        snippet: `{loading ? <Skeleton className="h-4 w-40" /> : <span>{title}</span>}`,
    },
    {
        name: 'Progress',
        family: 'feedback',
        summary: '进度条（value 0–100）。',
        at: 'src/components/ui/progress.tsx',
        snippet: `<Progress value={percent} className="h-2" />`,
    },
    {
        name: 'EmptyState',
        family: 'feedback',
        summary: '空状态（标题 + 描述 + 可选图标与操作）。',
        parts: ['Empty'],
        at: 'src/components/ui/empty-state.tsx',
        snippet: `<EmptyState title="还没有连接" description="点击右上角新建" action={{ label: '新建', onClick: create }} />`,
    },
    {
        name: 'MessageLoading',
        family: 'feedback',
        summary: '三点跳动的“正在处理”动画。',
        at: 'src/components/ui/message-loading.tsx',
        snippet: `{busy && <MessageLoading />}`,
    },

    /* ---- data ----------------------------------------------------- */
    {
        name: 'Table',
        family: 'data',
        summary: '表格（纯样式，自己 map 行）。',
        parts: ['TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell', 'TableCaption'],
        at: 'src/components/ui/table.tsx',
        snippet: `<Table><TableHeader><TableRow><TableHead>名称</TableHead><TableHead className="text-right">大小</TableHead></TableRow></TableHeader><TableBody>{rows.map((r) => <TableRow key={r.id}><TableCell>{r.name}</TableCell><TableCell className="text-right">{r.size}</TableCell></TableRow>)}</TableBody></Table>`,
        notes: '长列表外面套 ScrollArea 并给高度。',
    },
    {
        name: 'Avatar',
        family: 'data',
        summary: '头像（图片 + 回退字母）。',
        parts: ['AvatarImage', 'AvatarFallback'],
        at: 'src/components/ui/avatar.tsx',
        snippet: `<Avatar className="h-6 w-6"><AvatarImage src={url} /><AvatarFallback>LH</AvatarFallback></Avatar>`,
    },
    {
        name: 'Timeline',
        family: 'data',
        summary: '时间线。',
        at: 'src/components/ui/timeline.tsx',
        snippet: `<Timeline items={events} />`,
        notes: 'items 形状看源码。',
    },
    {
        name: 'CodeEditor',
        family: 'data',
        summary: '代码查看/编辑框（带高亮）。',
        at: 'src/components/ui/code-editor.tsx',
        snippet: `<CodeEditor value={code} language="json" onChange={setCode} />`,
        notes: 'props 以源码为准；只读展示小段代码也可直接 <pre className="rounded-md bg-muted p-3 text-xs">。',
    },

    /* ---- chart ---------------------------------------------------- */
    {
        name: 'ChartContainer',
        family: 'chart',
        summary: 'shadcn 图表容器：给 recharts 注入主题色与 tooltip；recharts 组件（BarChart/LineChart/Bar/Line/XAxis…）也从 @kn/ui 导出。',
        parts: ['ChartTooltip', 'ChartTooltipContent', 'ChartLegend', 'ChartLegendContent', 'BarChart', 'Bar', 'LineChart', 'Line', 'AreaChart', 'Area', 'PieChart', 'Pie', 'XAxis', 'YAxis', 'CartesianGrid'],
        at: 'src/components/ui/chart.tsx',
        snippet: [
            `const config = { count: { label: '次数', color: 'hsl(var(--chart-1))' } } satisfies ChartConfig`,
            `<ChartContainer config={config} className="h-48 w-full">`,
            `    <BarChart data={data}><CartesianGrid vertical={false} /><XAxis dataKey="day" /><ChartTooltip content={<ChartTooltipContent />} /><Bar dataKey="count" fill="var(--color-count)" radius={4} /></BarChart>`,
            `</ChartContainer>`,
        ].join('\n'),
        notes: 'ChartConfig 是类型，import type { ChartConfig } from \'@kn/ui\'。不要另装 recharts。',
    },

    /* ---- utility -------------------------------------------------- */
    {
        name: 'cn',
        family: 'utility',
        summary: '合并 Tailwind 类名（clsx + tailwind-merge），条件类名必用。',
        at: 'src/lib/utils.ts',
        snippet: `<div className={cn('rounded-md border p-3', active && 'bg-accent', className)} />`,
    },
    {
        name: 'cva',
        family: 'utility',
        summary: 'class-variance-authority：自定义组件的 variant 表。',
        parts: ['VariantProps'],
        at: 'src/components/ui/button.tsx',
        declared: false,
        snippet: `const chip = cva('rounded-full px-2 text-xs', { variants: { tone: { ok: 'bg-emerald-500/15 text-emerald-600', bad: 'bg-destructive/15 text-destructive' } } })`,
    },
    {
        name: 'useCopyToClipboard',
        family: 'utility',
        summary: '复制到剪贴板 hook（带 copied 状态）。',
        at: 'src/hooks/use-copy-to-clipboard.tsx',
        snippet: `const { copied, copy } = useCopyToClipboard(); <Button size="sm" variant="ghost" onClick={() => copy(text)}>{copied ? '已复制' : '复制'}</Button>`,
        notes: '返回值形状看源码。',
    },
    {
        name: 'useIsMobile',
        family: 'utility',
        summary: '响应式 hooks：useIsMobile / useResponsive / useMediaQuery。',
        parts: ['useResponsive', 'useMediaQuery'],
        at: 'src/hooks/use-mobile.tsx',
        snippet: `const isMobile = useIsMobile()`,
    },
    {
        name: 'format',
        family: 'utility',
        summary: 'date-fns 的 format / parseISO / formatDistanceToNow，由 @kn/ui 转发。',
        parts: ['parseISO', 'formatDistanceToNow'],
        at: 'src/index.ts',
        declared: false,
        snippet: `formatDistanceToNow(parseISO(iso), { addSuffix: true })`,
    },
    {
        name: 'formatBytes',
        family: 'utility',
        summary: '字节数转可读字符串。',
        at: 'src/lib/utils.ts',
        snippet: `<span className="text-muted-foreground">{formatBytes(size)}</span>`,
    },
]

/** Export names that look like components/hooks but are not worth listing as "uncatalogued". */
const NOISE = new Set(['default', '__esModule'])

/** Exports that exist only at the type level: never in the live namespace, imported with `type`. */
const TYPE_ONLY = new Set(['VariantProps', 'ChartConfig'])

/** Whether an export name is something a plugin would import by hand. */
export const isPluginFacingExport = (name: string): boolean =>
    !NOISE.has(name) && /^[A-Za-z][A-Za-z0-9]*$/.test(name)

/** Every export name a catalogue entry relies on (its own plus its parts). */
export const entryExports = (entry: UiCatalogEntry): string[] => [entry.name, ...(entry.parts ?? [])]

/**
 * Whether the running host exports everything the entry needs. `undefined`
 * when there is no live export list (web host, tests without one).
 */
export const entryAvailability = (
    entry: UiCatalogEntry,
    exportNames: ReadonlySet<string> | undefined,
): boolean | undefined => {
    if (!exportNames || exportNames.size === 0) return undefined
    // Types are not runtime exports, so the live namespace cannot vouch for them.
    const runtime = entryExports(entry).filter((name) => !TYPE_ONLY.has(name))
    return runtime.every((name) => exportNames.has(name))
}

const tokenize = (query: string): string[] =>
    query
        .toLowerCase()
        .split(/\s+/)
        .map((word) => word.trim())
        .filter(Boolean)

const haystack = (entry: UiCatalogEntry, family: UiFamilyMeta | undefined): string =>
    [entry.name, ...(entry.parts ?? []), entry.summary, entry.notes ?? '', family?.title ?? '', family?.id ?? '']
        .join(' ')
        .toLowerCase()

/**
 * Catalogue entries matching an intent. Every query word must hit the name,
 * a part, the summary or the family (Chinese works: summaries are Chinese).
 * An exact export-name hit (e.g. `DialogFooter`) ranks first.
 */
export const searchUiCatalog = (
    catalog: readonly UiCatalogEntry[],
    options: { query?: string; family?: string },
): UiCatalogEntry[] => {
    const words = tokenize(options.query ?? '')
    const family = options.family?.trim().toLowerCase()
    const families = new Map(UI_FAMILIES.map((meta) => [meta.id, meta]))
    const scored: Array<{ entry: UiCatalogEntry; score: number }> = []
    for (const entry of catalog) {
        if (family && entry.family !== family) continue
        const text = haystack(entry, families.get(entry.family))
        if (!words.every((word) => text.includes(word))) continue
        const names = entryExports(entry).map((name) => name.toLowerCase())
        const exact = words.some((word) => names.includes(word)) ? 2 : 0
        const nameHit = words.some((word) => entry.name.toLowerCase().includes(word)) ? 1 : 0
        scored.push({ entry, score: exact + nameHit })
    }
    return scored.sort((a, b) => b.score - a.score).map((item) => item.entry)
}

/**
 * Plugin-facing exports of the running host that no catalogue entry names —
 * what a newer host added, or what the catalogue deliberately leaves out.
 */
export const uncataloguedUiExports = (
    catalog: readonly UiCatalogEntry[],
    exportNames: Iterable<string>,
): string[] => {
    const known = new Set<string>()
    for (const entry of catalog) for (const name of entryExports(entry)) known.add(name)
    return [...exportNames].filter((name) => isPluginFacingExport(name) && !known.has(name)).sort()
}

/**
 * Uncatalogued exports whose name contains any query word — the live namespace
 * stays searchable beyond what the catalogue describes.
 */
export const matchUiExportNames = (names: readonly string[], query: string): string[] => {
    const words = tokenize(query)
    if (words.length === 0) return [...names]
    return names.filter((name) => words.some((word) => name.toLowerCase().includes(word)))
}

/** The import line for a set of `@kn/ui` names (type-only names get `type`). */
export const uiImportLine = (names: readonly string[]): string =>
    `import { ${[...new Set(names)].map((name) => (TYPE_ONLY.has(name) ? `type ${name}` : name)).join(', ')} } from '@kn/ui'`
