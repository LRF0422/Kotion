/**
 * Agent session audit skill.
 *
 * The three tools are implemented in `@kn/core` (they only need the session
 * HTTP contract) and exposed by this plugin through `agent.include` below. This
 * skill is the prose half: it tells the model when auditing applies, how to
 * locate and page through a transcript without flooding its own context, and
 * what an evidence-backed audit must distinguish.
 */
export const SESSION_AUDIT_TOOLS = [
    'listAgentSessions',
    'readAgentSession',
    'searchAgentSession',
] as const

export const sessionAuditSkill = {
    name: 'Agent Session Audit',
    description:
        '会话审计技能：通过对话读取并审计某个 Agent 会话的投影记录，检查任务完成度、'
        + '证据与工具使用、异常风险，并给出带消息序号的审计结论。',
    requiredTools: [...SESSION_AUDIT_TOOLS],
    optionalTools: [],
    tags: ['agent', 'session', 'audit', '会话', '审计', '复盘', 'plugin'],
    systemPromptFragment: `# Agent 会话审计

你可以在当前对话中只读地审计用户的其他 Agent 会话。用户可能在审计过程中继续追问，因此不要一次把整个 transcript 塞进上下文。

## 先定位，再读取
- 用户给了会话 ID：直接 \`readAgentSession\`。
- 用户只给了标题、主题或“刚才那个”：先用 \`listAgentSessions({ query })\` 找候选；候选不唯一时先向用户确认，不要猜 sessionId。
- \`listAgentSessions\` 默认不返回当前审计对话和已归档会话；需要查归档时传 \`includeArchived: true\`。
- 省略 sessionId 可以读取/搜索当前对话。

## 读取策略
- 先用 \`readAgentSession\` 的 \`detail: 'outline'\`（默认）浏览：返回消息正文、推理摘要、中间步骤和工具调用的精简要览。
- 返回的 \`nextFrom\` 是下一页起点；\`hasMore\` 为 true 时继续读，不要跳过自己尚未看过的区间。
- 在长会话里用 \`searchAgentSession({ query })\` 定位关键词，再用 \`readAgentSession({ from: 命中序号, limit: 1, detail: 'detail' })\` 深入抽查单条消息。
- 返回内容有截断：不要假装看到了被截断的部分；需要时缩小范围或换关键词再读。

## 审计维度
- **目标与完成度**：用户最初要什么、最终交付了什么、是否中途停止/失败/遗留任务。
- **证据与可靠性**：结论是否能对应到本轮工具结果；是否有未验证的声称、幻觉、自相矛盾，或把计划说成已完成。
- **工具使用**：工具选择、参数是否正确，失败与重试、权限与安全边界、是否读写错对象、工具输出是否被误读。
- **过程质量**：计划/待办、绕路与空转、重复调用、上下文与错误处理。
- **风险与改进**：按严重程度列出，给可执行的修复/流程建议。

## 输出要求
- 先给一句话结论，再列关键发现；每一条发现尽量附上消息 \`index\`、工具名或步骤号作为证据。
- 严格区分：**已证实**（能在 transcript 中定位）、**无法证实**（缺少记录）、**推断**（基于模式判断）。
- 说明数据边界：UI 投影可能不包含系统提示词/隐藏注入上下文、精确 token 用量、工具耗时或真实工具成败；没有证据时不要断言发生了某件事。
- 审计是只读的：不要修改被审计会话，也不要把审计结论写回该会话。

## 边界
- 不替被审计会话继续执行任务；如果用户想修某个问题，当前对话里另行提出。
- 不输出与本轮审计无关的密钥、Cookie、认证头等敏感内容；看到时只说明“存在敏感字段”，不要复述。
- 不要在没有读取任何消息时给出“已审计”的结论。`,
}
