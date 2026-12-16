/**
 * 评论相关接口的时限口径（工单 t-05c0187ecc3c，配合 iOS 问题1）。
 *
 * 改前：书源运行时单次调用 45s（SOURCE_TIMEOUT_MS，window 调用 +5s），
 * 单段面板串行链（正文补 marker → qget → 失败重试正文+qget → 直连
 * 20s/跳 → 面板 HTML）最坏数分钟；批量接口按 8 段一批串行叠加，
 * 慢/挂的上游能把接口长时间挂住。
 * 改后：每个评论接口有明确总时限，链内每一步只用剩余预算，
 * 到时明确返回失败（code=COMMENT_TIMEOUT），不伪装真空、不无限重试
 * （qget 至多重试一次且同样受总时限约束）。
 */
export const COMMENT_TIMEOUTS = {
  /** getParagraphComments 拉正文解析 marker */
  markersMs: 10_000,
  /** 单段面板 fetchCommentPanel 全链（段评/热评单段/本章说单段/作者说单段） */
  panelMs: 12_000,
  /** getChapterHotComments 整批总时限 */
  hotBatchMs: 20_000,
  /** getChapterComments 整页总时限（逐段合并分页） */
  chapterMs: 30_000,
  /** getAuthorNoteComments 总时限（正文 + 至多两个段号面板） */
  authorMs: 20_000,
  /** getCommentReplies 楼中楼总时限 */
  repliesMs: 12_000,
  /** dpPage / dp/* 段评网页代理单次出站总时限（含重定向跳） */
  dpProxyMs: 10_000,
}

export class DeadlineError extends Error {
  constructor(label, ms) {
    super(`${label}超时（${ms}ms）`)
    this.name = 'DeadlineError'
    this.code = 'COMMENT_TIMEOUT'
    this.timeoutMs = ms
  }
}

export const isDeadlineError = (error) =>
  error?.code === 'COMMENT_TIMEOUT' || error instanceof DeadlineError

/** 截止时刻（Date.now() 口径）还剩多少毫秒，下限 0。 */
export const remainingMs = (deadlineAt) =>
  Math.max(0, Math.floor(Number(deadlineAt) - Date.now()))

/**
 * 给 promise/异步函数套硬时限：到时以 DeadlineError 拒绝。
 * 底层任务不被强制取消（书源 worker 由其自身超时/dispose 收尾，
 * 出站 fetch 由 AbortSignal 收尾），但调用方不再被挂住。
 * ms<=0 时立即超时，不启动任务。
 */
export function withDeadline(task, ms, label = '请求') {
  const budget = Math.floor(Number(ms))
  if (!Number.isFinite(budget) || budget <= 0) {
    return Promise.reject(new DeadlineError(label, Math.max(0, budget || 0)))
  }
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(label, budget)), budget)
  })
  const work = typeof task === 'function' ? Promise.resolve().then(task) : Promise.resolve(task)
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}
