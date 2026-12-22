/**
 * 后端 API 定义：类型对齐 knowledge-system / knowledge-wiki / knowledge-log 的 VO/DTO。
 * 分页注意：system/log 模块用 current+size（Query），wiki 模块用 current+pageSize（PageDTO）。
 */
import { getRefreshToken, OPERATOR_AUDIENCE } from '@/lib/auth'
import { del, get, post, postForm, put, type PageResult } from '@/lib/request'

export type { PageResult }

// ---------- 认证 ----------

export interface AuthInfo {
  access_token: string
  refresh_token: string
  token_type: string
  expires_in: number
  userId: string
  tenantId: string
  avatar: string
  authority: string
  userName: string
  account: string
  permissions?: string[]
}

export const login = (account: string, password: string) =>
  postForm<AuthInfo>('/knowledge-auth/oauth2/token', {
    grantType: 'password',
    audience: OPERATOR_AUDIENCE,
    account,
    password,
  })

export const logout = () => postForm<unknown>('/knowledge-auth/oauth2/logout', {
  refreshToken: getRefreshToken(),
})

// ---------- 空间（knowledge-wiki，current + pageSize） ----------

export type SpaceType = 'TEMPLATE' | 'PERSONAL' | 'SPACE' | 'INNER' | 'JOURNAL' | 'COLLABORATION'

export interface SpaceVO {
  id: string
  userId?: string
  nickName?: string
  name: string
  status?: 'ACTIVE' | 'IN_ACTIVE'
  description?: string
  type?: SpaceType
  cover?: string
  visibility?: string
  archived?: boolean
  memberCount?: number
  createTime?: string
  updateTime?: string
}

export const getSpaceList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  type?: SpaceType
}) => get<PageResult<SpaceVO>>('/knowledge-wiki/space/list', params)

// ---------- 空间后台治理（knowledge-wiki /admin/space） ----------

export interface SpaceMemberDTO {
  id: string
  name?: string
  email?: string
  avatar?: string
  role?: string
  joinedAt?: string
}

export interface AdminSpaceDetailVO {
  space: SpaceVO
  memberCount: number
  pageCount: number
}

export const getAdminSpaceDetail = (id: string) =>
  get<AdminSpaceDetailVO>(`/knowledge-wiki/admin/space/${id}/detail`)

export const getAdminSpaceMembers = (id: string) =>
  get<SpaceMemberDTO[]>(`/knowledge-wiki/admin/space/${id}/members`)

export const archiveSpace = (id: string) => put<unknown>(`/knowledge-wiki/admin/space/${id}/archive`)

export const unarchiveSpace = (id: string) => put<unknown>(`/knowledge-wiki/admin/space/${id}/unarchive`)

export const updateSpaceStatus = (id: string, status: 'ACTIVE' | 'IN_ACTIVE') =>
  put<unknown>(`/knowledge-wiki/admin/space/${id}/status`, undefined, { status })

// ---------- 页面（knowledge-wiki，current + pageSize） ----------

export type PageStatus = 'DRAFT' | 'ACTIVE' | 'TRASH' | 'DELETED'

export interface PageVO {
  id: string
  title?: string
  description?: string
  spaceId?: string
  parentId?: string
  status?: PageStatus
  isTemplate?: boolean
  draft?: boolean
  createUser?: string
  updateUser?: string
  createTime?: string
  updateTime?: string
}

export const getPageList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  status?: PageStatus
  spaceId?: string
}) => get<PageResult<PageVO>>('/knowledge-wiki/space/page/list', params)

export const restorePage = (id: string) =>
  post<unknown>('/knowledge-wiki/admin/page/batch-restore', undefined, { ids: id })

// ---------- 页面后台治理（knowledge-wiki /admin/page） ----------

export const getAdminPageList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  status?: PageStatus
  spaceId?: string
  createUser?: string
  startTime?: string
  endTime?: string
}) => get<PageResult<PageVO>>('/knowledge-wiki/admin/page/list', params)

export const batchRestorePages = (ids: string) =>
  post<unknown>('/knowledge-wiki/admin/page/batch-restore', undefined, { ids })

export const batchDeletePages = (ids: string) =>
  del<unknown>('/knowledge-wiki/admin/page/batch', { ids })

// ---------- 评论（knowledge-wiki，current + pageSize） ----------

export interface PageCommentDTO {
  id: string
  pageId: string
  pageTitle?: string
  userId: string
  userName?: string
  userAvatar?: string
  content: string
  parentId?: string
  resolved?: boolean
  createdAt?: string
  updatedAt?: string
}

export const getCommentList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  resolved?: boolean
}) => get<PageResult<PageCommentDTO>>('/knowledge-wiki/comment/list', params)

export const deleteComment = (id: string) => del<unknown>(`/knowledge-wiki/comment/${id}`)

export const toggleCommentResolved = (id: string) => put<unknown>(`/knowledge-wiki/comment/${id}/resolve`)

// ---------- 插件（knowledge-wiki，current + pageSize） ----------

export type PluginCategory = 'FEATURE' | 'APP' | 'CONNECTOR'
export type PluginStatus = 'PENDING' | 'IN_PROGRESS' | 'REJECTED' | 'DONE'
export type PluginVersionStatus = 'DRAFT' | 'PENDING' | 'ACTIVE' | 'IN_ACTIVE'
export type PluginReviewDecision = 'START' | 'APPROVE' | 'REJECT'
export type PluginReviewReasonValue =
  | 'ARTIFACT_INVALID'
  | 'INTEGRITY_MISMATCH'
  | 'DESCRIPTION_MISMATCH'
  | 'SECURITY_RISK'
  | 'POLICY_VIOLATION'
  | 'OTHER'

export interface PluginBatchReviewFailure {
  id: string
  message?: string
}

export interface PluginBatchReviewResult {
  requested: number
  succeeded: number
  failures: PluginBatchReviewFailure[]
}

export interface PluginReviewReasonCount {
  reason?: { value?: string; desc?: string } | string
  count: number
}

export interface PluginReviewStats {
  pending: number
  inProgress: number
  approved: number
  rejected: number
  approvalRate: number
  averageReviewHours?: number | null
  reasons?: PluginReviewReasonCount[]
}

export interface PluginVersionDescription {
  label?: string
  content?: string
}

export interface PluginVersionVO {
  id?: string
  subjectId?: string
  version?: string
  status?: PluginVersionStatus
  reviewStatus?: PluginStatus
  resourcePath?: string
  integrity?: string
  versionDescription?: PluginVersionDescription[]
  reviewComment?: string
  reviewReasonCode?: PluginReviewReasonValue | { value?: string; desc?: string }
  reviewerId?: string
  reviewerName?: string
  reviewTime?: string
  claimedBy?: string
  claimedByName?: string
  claimedTime?: string
  permissions?: string[]
  scanStatus?: string
  scanReport?: string
  createTime?: string
  updateTime?: string
}

export interface PluginVO {
  id: string
  name: string
  description?: string
  developer?: string
  developerId?: string
  icon?: string
  pluginKey?: string
  gitPath?: string
  status?: PluginStatus
  suspended?: boolean
  suspendReason?: string
  suspendTime?: string
  suspendBy?: string
  suspendByName?: string
  installCtn?: number
  favoriteCtn?: number
  maintainer?: string
  category?: PluginCategory
  installedVersion?: string
  currentVersion?: PluginVersionVO
  candidateVersion?: PluginVersionVO
  tags?: string[]
  createTime?: string
  updateTime?: string
  rating?: number
  downloads?: number
}

export const getPluginList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  category?: PluginCategory
}) => get<PageResult<PluginVO>>('/knowledge-wiki/plugin', params)

export const getAdminPluginList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  category?: PluginCategory
  reviewStatus?: PluginStatus
  suspended?: boolean
}) => get<PageResult<PluginVO>>('/knowledge-wiki/admin/plugin/list', params)

export const getAdminPluginDetail = (id: string) =>
  get<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/detail`)

/** 插件全量版本历史（新→旧），用于审核时间线。 */
export const getAdminPluginVersions = (id: string) =>
  get<PluginVersionVO[]>(`/knowledge-wiki/admin/plugin/${id}/versions`)

/** 提交审核决定。REJECT 时 reason 与 reasonCode 均必填。 */
export const reviewPluginSubmission = (
  id: string,
  decision: PluginReviewDecision,
  reason?: string,
  reasonCode?: PluginReviewReasonValue,
) => post<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/review`, { decision, reason, reasonCode })

/** 批量审核，逐条独立事务，返回成功数与失败明细。 */
export const batchReviewPluginSubmissions = (payload: {
  ids: string[]
  decision: PluginReviewDecision
  reason?: string
  reasonCode?: PluginReviewReasonValue
}) => post<PluginBatchReviewResult>('/knowledge-wiki/admin/plugin/batch-review', payload)

/** 认领当前候选版本。 */
export const claimAdminPlugin = (id: string) =>
  post<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/claim`)

/** 释放当前候选版本的认领。 */
export const releaseAdminPlugin = (id: string) =>
  post<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/release`)

/** 审核运营指标。 */
export const getAdminPluginReviewStats = () =>
  get<PluginReviewStats>('/knowledge-wiki/admin/plugin/stats/review')

// ---------- 下架/召回、安全扫描、举报 ----------

export type PluginScanStatus = 'PASS' | 'WARN' | 'FAIL'

export interface PluginScanFinding {
  level: 'info' | 'warn' | 'danger'
  code: string
  message: string
}

/** 下架 / 紧急召回已上架插件。 */
export const suspendAdminPlugin = (id: string, reason: string) =>
  post<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/suspend`, { reason })

/** 恢复已下架插件。 */
export const restoreAdminPlugin = (id: string) =>
  post<PluginVO>(`/knowledge-wiki/admin/plugin/${id}/restore`)

/** 持久化启发式安全扫描结果。 */
export const savePluginScanReport = (
  id: string,
  payload: { status: PluginScanStatus; report: string },
) => post<PluginVersionVO>(`/knowledge-wiki/admin/plugin/${id}/scan-report`, payload)

export type PluginReportStatus = 'PENDING' | 'RESOLVED' | 'REJECTED'
export type PluginReportReasonValue = 'MALICIOUS' | 'PRIVACY' | 'COPYRIGHT' | 'SPAM' | 'OTHER'

export interface PluginReportVO {
  id: string
  pluginId: string
  pluginName?: string
  pluginKey?: string
  versionId?: string
  version?: string
  reasonType?: PluginReportReasonValue | { value?: string; desc?: string }
  reasonText?: string
  reporterId?: string
  reporterName?: string
  status?: PluginReportStatus | { value?: string; desc?: string }
  handlerId?: string
  handleNote?: string
  handleTime?: string
  createTime?: string
}

export const getAdminPluginReportList = (params: {
  current: number
  pageSize: number
  status?: PluginReportStatus
  pluginId?: string
}) => get<PageResult<PluginReportVO>>('/knowledge-wiki/admin/plugin/report/list', params)

/** 处理插件举报（采纳/驳回）。 */
export const handleAdminPluginReport = (id: string, payload: { approved: boolean; note?: string }) =>
  post<PluginReportVO>(`/knowledge-wiki/admin/plugin/report/${id}/handle`, payload)

// ---------- 开发者认证（knowledge-wiki /admin/developer） ----------

export type DeveloperStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
export type DeveloperIdType = 'ID_CARD' | 'PASSPORT' | 'BUSINESS_LICENSE' | 'OTHER'

export interface AdminDeveloperVO {
  id: string
  userId?: string
  userName?: string
  displayName?: string
  contactName?: string
  contactEmail?: string
  contactPhone?: string
  idType?: DeveloperIdType | { value?: DeveloperIdType; desc?: string }
  /** Masked value, safe to render in lists. */
  idNumberMasked?: string
  /** Full document number — reviewer-only, returned by the admin endpoint. */
  idNumber?: string
  intro?: string
  qualificationPath?: string
  status?: DeveloperStatus | { value?: DeveloperStatus; desc?: string }
  rejectReason?: string
  reviewComment?: string
  reviewerId?: string
  reviewerName?: string
  reviewTime?: string
  createTime?: string
  updateTime?: string
}

export const getAdminDeveloperList = (params: {
  current: number
  pageSize: number
  searchValue?: string
  status?: DeveloperStatus
}) => get<PageResult<AdminDeveloperVO>>('/knowledge-system/admin/developer/list', params)

/** 通过开发者认证。 */
export const approveAdminDeveloper = (id: string, comment?: string) =>
  post<AdminDeveloperVO>(`/knowledge-system/admin/developer/${id}/approve`, { comment })

/** 驳回开发者认证（reason 必填）。 */
export const rejectAdminDeveloper = (id: string, reason: string, comment?: string) =>
  post<AdminDeveloperVO>(`/knowledge-system/admin/developer/${id}/reject`, { reason, comment })

/** 撤销已通过的开发者认证（reason 必填）。 */
export const revokeAdminDeveloper = (id: string, reason: string, comment?: string) =>
  post<AdminDeveloperVO>(`/knowledge-system/admin/developer/${id}/revoke`, { reason, comment })

// ---------- 日志（knowledge-log，current + size） ----------

export interface LogVO {
  strId?: string
  serviceId?: string
  serverIp?: string
  remoteIp?: string
  userAgent?: string
  requestUri?: string
  method?: string
  methodName?: string
  params?: string
  time?: string
  createBy?: string
  createTime?: string
  // usual
  logLevel?: string
  logId?: string
  logData?: string
  // api
  type?: string
  title?: string
  // error
  exceptionName?: string
  message?: string
  stackTrace?: string
}

export type LogKind = 'usual' | 'api' | 'error'

export const getLogList = (kind: LogKind, params: { current: number; size: number }) =>
  get<PageResult<LogVO>>(`/knowledge-log/${kind}/list`, params)

// ---------- 登录日志（knowledge-log，current + size） ----------

export interface LoginLogVO {
  id: string
  tenantId?: string
  account?: string
  userId?: string
  /** 1-成功 0-失败 */
  success?: number
  failReason?: string
  remoteIp?: string
  userAgent?: string
  createTime?: string
}

export const getLoginLogList = (params: {
  current: number
  size: number
  account?: string
  success?: number
  userId?: string
}) => get<PageResult<LoginLogVO>>('/knowledge-log/login/list', params)

// ---------- 运营统计（knowledge-system / knowledge-wiki /admin/stats） ----------

export interface DailyCount {
  date: string
  value: number
}

export const getUserRegistrationTrend = (days = 30) =>
  get<DailyCount[]>('/knowledge-system/admin/stats/user-registrations', { days })

export const getDauTrend = (days = 30) => get<DailyCount[]>('/knowledge-system/admin/stats/dau', { days })

export const getTotalUsers = () => get<number>('/knowledge-system/admin/stats/total-users')

export const getContentTrend = (days = 30) =>
  get<DailyCount[]>('/knowledge-wiki/admin/stats/content-trend', { days })

export const getSpaceTrend = (days = 30) =>
  get<DailyCount[]>('/knowledge-wiki/admin/stats/space-trend', { days })

export interface TopSpaceVO {
  spaceId: string
  spaceName?: string
  type?: SpaceType
  pageCount: number
}

export const getTopSpaces = (limit = 10) => get<TopSpaceVO[]>('/knowledge-wiki/admin/stats/top-spaces', { limit })

export const getWikiSummary = () =>
  get<{ totalSpaces: number; totalPages: number }>('/knowledge-wiki/admin/stats/summary')

// ---------- AI 用量（knowledge-agent /admin/ai） ----------

export interface AiDailyTokens {
  date: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  sessions: number
}

export interface AiUsageByUser {
  userId: string
  userName?: string
  sessions: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiUsageByModel {
  modelName?: string
  sessions: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cost?: number
  currency?: string
}

export interface AiUsageSummary {
  totalTokens: number
  sessions: number
  totalCost: number
  models: number
}

export interface ModelPrice {
  id?: string
  modelName: string
  promptPrice?: number
  completionPrice?: number
  currency?: string
  remark?: string
  updateTime?: string
}

export const getAiUsageTrend = (days = 30) =>
  get<AiDailyTokens[]>('/knowledge-agent/admin/ai/usage/trend', { days })

export const getAiUsageByUser = (days = 30, limit = 20) =>
  get<AiUsageByUser[]>('/knowledge-agent/admin/ai/usage/by-user', { days, limit })

export const getAiUsageByModel = (days = 30) =>
  get<AiUsageByModel[]>('/knowledge-agent/admin/ai/usage/by-model', { days })

export const getAiUsageSummary = (days = 30) =>
  get<AiUsageSummary>('/knowledge-agent/admin/ai/usage/summary', { days })

export const getModelPriceList = () =>
  get<ModelPrice[]>('/knowledge-agent/admin/ai/model-price/list')

export const submitModelPrice = (price: ModelPrice) =>
  post<unknown>('/knowledge-agent/admin/ai/model-price/submit', price)

export const deleteModelPrice = (id: string) =>
  del<unknown>(`/knowledge-agent/admin/ai/model-price/${id}`)

// ---------- 系统参数（knowledge-system，current + size） ----------

export interface Param {
  id?: string
  paramName?: string
  paramKey?: string
  paramValue?: string
  remark?: string
  updateTime?: string
}

export const getParamList = (params: {
  current: number
  size: number
  paramName?: string
  paramKey?: string
}) => get<PageResult<Param>>('/knowledge-system/param/list', params)

export const getParamValue = (paramKey: string) =>
  get<string | null>('/knowledge-system/param/value', { paramKey })

export const getAiParamValue = (paramKey: string) =>
  get<string | null>('/knowledge-system/param/ai/value', { paramKey })

export const getAiParamList = () => get<Param[]>('/knowledge-system/param/ai/list')

export const submitAiParam = (param: Param) => post<unknown>('/knowledge-system/param/ai/submit', param)

export const submitParam = (param: Param) => post<unknown>('/knowledge-system/param/submit', param)

export const removeParams = (ids: string) => post<unknown>('/knowledge-system/param/remove', undefined, { ids })

/** 批量读取参数键值（不存在的键返回 null） */
export const getParamValues = async (keys: string[]) => {
  const valueGetter = keys.every((key) => key.startsWith('ai.')) ? getAiParamValue : getParamValue
  const values = await Promise.all(keys.map((key) => valueGetter(key).catch(() => null)))
  return Object.fromEntries(keys.map((key, index) => [key, values[index]])) as Record<string, string | null>
}

/** 批量保存参数（key 已存在则覆盖其 value） */
export const saveParamValues = async (entries: Record<string, string>, names: Record<string, string> = {}) => {
  const aiOnly = Object.keys(entries).every((key) => key.startsWith('ai.'))
  const existingRecords = aiOnly
    ? await getAiParamList()
    : (await getParamList({ current: 1, size: 100 })).records
  const byKey = new Map(existingRecords.map((item) => [item.paramKey, item]))
  const submit = aiOnly ? submitAiParam : submitParam
  await Promise.all(
    Object.entries(entries).map(([paramKey, paramValue]) => {
      const found = byKey.get(paramKey)
      return submit({
        id: found?.id,
        paramKey,
        paramValue,
        paramName: found?.paramName || names[paramKey] || paramKey,
      })
    }),
  )
}

// ---------- 搜索索引（knowledge-wiki） ----------

/** 重建 Redis RediSearch 全文索引，返回已索引的块数量 */
export const reindexSearch = () => post<number>('/knowledge-wiki/space/page/block/search/reindex')

// ---------- 订阅管理（knowledge-system /subscription/admin） ----------

export interface AdminUserSubscription {
  userId: string
  account?: string
  userName?: string
  avatar?: string
  planCode: string
  planName?: string
  tier?: number
  status?: string
  endTime?: string
  source?: string
}

export interface SubscriptionGrantPayload {
  userId: string
  planCode: string
  days?: number
  remark?: string
}

export interface SubscriptionGrantLog {
  id: string
  userId: string
  account?: string
  userName?: string
  fromPlan?: string
  toPlan?: string
  source?: string
  operatorId?: string
  startTime?: string
  endTime?: string
  remark?: string
  createTime?: string
}

export const getAdminUserSubscriptions = (params: {
  current: number
  size: number
  keyword?: string
  planCode?: string
}) => get<PageResult<AdminUserSubscription>>('/knowledge-system/subscription/admin/users', params)

export const grantUserSubscription = (payload: SubscriptionGrantPayload) =>
  post<unknown>('/knowledge-system/subscription/admin/grant', payload)

export const revokeUserSubscription = (userId: string, remark?: string) =>
  post<unknown>('/knowledge-system/subscription/admin/revoke', { userId, remark })

export const getSubscriptionGrantLogs = (userId?: string, limit = 50) =>
  get<SubscriptionGrantLog[]>('/knowledge-system/subscription/admin/grants', { userId, limit })

export interface EntitlementDefinition {
  code: string
  name: string
  category: 'FEATURE' | 'QUOTA'
  valueType: 'BOOLEAN' | 'NUMBER'
  unit?: string
  description?: string
  sort?: number
}

export interface SubscriptionPlanVO {
  planCode: string
  planName: string
  description?: string
  tier?: number
  monthlyPrice?: number
  yearlyPrice?: number
  highlight?: string
  sort?: number
  status?: number
  features: Record<string, boolean>
  quotas: Record<string, number>
}

export interface SubscriptionCatalog {
  entitlements: EntitlementDefinition[]
  plans: SubscriptionPlanVO[]
}

export interface RedeemCode {
  id?: string
  code: string
  planCode: string
  days?: number
  maxUses?: number
  usedCount?: number
  expiresAt?: string
  status?: number
  remark?: string
  createTime?: string
}

export const getSubscriptionCatalog = () =>
  get<SubscriptionCatalog>('/knowledge-system/subscription/admin/catalog')

export const getSubscriptionPlanDetail = (planCode: string) =>
  get<SubscriptionPlanVO>(`/knowledge-system/subscription/admin/plan/${planCode}`)

export const saveSubscriptionPlan = (body: {
  planCode: string
  planName?: string
  description?: string
  monthlyPrice?: number
  yearlyPrice?: number
  highlight?: string
  sort?: number
  status?: number
}) => post<unknown>('/knowledge-system/subscription/admin/plan/save', body)

export const savePlanEntitlements = (
  planCode: string,
  body: { features: Record<string, boolean>; quotas: Record<string, number> },
) => post<unknown>(`/knowledge-system/subscription/admin/plan/${planCode}/entitlements`, body)

export interface SubscriptionOverview {
  totalSubscriptions: number
  paidSubscriptions: number
  planCounts: Record<string, number>
  expiring7: number
  expiring30: number
  expired: number
  redeemCodes: number
  redeemUsed: number
  redeemTotalUses: number
}

export const getSubscriptionOverview = () =>
  get<SubscriptionOverview>('/knowledge-system/subscription/admin/overview')

export const getExpiringSubscriptions = (days = 7, limit = 100) =>
  get<AdminUserSubscription[]>('/knowledge-system/subscription/admin/expiring', { days, limit })

export const batchGrantSubscriptions = (body: {
  userIds: string[]
  planCode: string
  days?: number
  remark?: string
}) => post<unknown>('/knowledge-system/subscription/admin/batch-grant', body)

export const batchRevokeSubscriptions = (body: { userIds: string[]; remark?: string }) =>
  post<unknown>('/knowledge-system/subscription/admin/batch-revoke', body)

export const getSubscriptionAudit = (params?: { operatorId?: string; userId?: string; limit?: number }) =>
  get<SubscriptionGrantLog[]>('/knowledge-system/subscription/admin/audit', params)

export const getUserSpaceUsage = (userId: string) =>
  get<number>('/knowledge-wiki/admin/stats/user-space-count', { userId })

export const getUserAiRunUsage = (userId: string) =>
  get<number>('/knowledge-agent/admin/ai/usage/user-runs', { userId })

export const getUserAiCreditUsage = (userId: string) =>
  get<number>('/knowledge-agent/admin/ai/usage/user-credits', { userId })

export const getUserStorageUsage = (userId: string) =>
  get<number>('/knowledge-file-center/file/admin/usage/storage', { userId })

export const getRedeemCodes = () =>
  get<RedeemCode[]>('/knowledge-system/subscription/admin/redeem/list')

export const createRedeemCode = (body: Partial<RedeemCode>) =>
  post<RedeemCode>('/knowledge-system/subscription/admin/redeem/create', body)

export const updateRedeemCodeStatus = (id: string, status: number) =>
  post<RedeemCode>(`/knowledge-system/subscription/admin/redeem/${id}/status`, { status })
