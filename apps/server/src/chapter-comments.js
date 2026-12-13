/**
 * 本章说 / 作者说独立分页的纯逻辑（2.0.19）。
 *
 * 上游数据源证据（仓库内可查，不臆测整章接口）：
 * - 书源脚本导出面只有 search/info/chapter/content/getfinds/find 等
 *   （packages/source-runtime 的 exportShim），没有 chapter/authorNote 操作；
 *   评论只能经正文 dp marker 的面板通道取：markerUrl 改 /qddp/api，
 *   书源 qget() 带签名（k/did/ts/sign），失败再 qdPanelHtml() 解析
 *   __QD_BOOT__（reader3.js fetchCommentPanel）。
 * - 本章说在上游没有独立整章分页接口：现有口径就是逐段面板合并
 *   （iOS AllChapterCommentsSheet 回退路径、Top-3 派生同源）。
 *   getChapterComments 把这件事搬到服务端一次做完并真分页。
 * - 作者说评论在起点系是特殊段 paragraphId=-10（iOS
 *   ReaderDataProvider 注释明说）；后端段号口径 paragraphId=段号+1
 *   （getCommentReplies），故作者说段号记 -11，楼中楼可复用
 *   getCommentReplies(paragraph=-11)。
 * - 作者说正文：docs/FEATURE-GAPS.md 明说源内 JS 把本章说/神评论/
 *   作者说生成为图片卡片写进正文，文本不在正文里；面板 payload /
 *   __QD_BOOT__ 若带作者说字段则如实提取，卡片 alt 命中「作者说」
 *   时回图片。两者都没有时 authorNote=null，不造假、不恒空冒充。
 */

/** 起点系作者说评论的 paragraphId（iOS 注释证据）。 */
export const AUTHOR_PARAGRAPH_ID = -10
/** 后端段号口径：paragraphId = 段号 + 1，故作者说段号 = -11。 */
export const AUTHOR_PARAGRAPH = AUTHOR_PARAGRAPH_ID - 1

const clampInt = (value, fallback, min, max) => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * 新接口分页参数：page/pageSize 为主（iOS ChapterCommentsPage 口径），
 * 兼容面板的 offset/limit 与上游 pg/pz。pageSize 上限 20 与现有
 * getParagraphCommentPanel 的 limit 上限一致；sort 默认 hot，
 * 'new' 最新，'default' 不给上游传 sort（面板原序）。
 */
export function parseCommentPage(body = {}) {
  const pageSize = clampInt(body.pageSize ?? body.limit ?? body.pz, 20, 1, 20)
  let page = clampInt(body.page ?? body.pg, 0, 0, 1000)
  if (!page && Number.isFinite(Number(body.offset))) {
    page = Math.floor(Math.max(0, Number(body.offset)) / pageSize) + 1
  }
  if (!page) page = 1
  const sort = ['hot', 'new', 'default'].includes(String(body.sort)) ? String(body.sort) : 'hot'
  const tab = ['all', 'img', 'audio'].includes(String(body.tab)) ? String(body.tab) : 'all'
  return { page, pageSize, offset: (page - 1) * pageSize, limit: pageSize, sort, tab }
}

/** 把任一 marker 地址改成指定 paragraphId 的面板地址（作者说 -10 用）。 */
export function withParagraphId(markerUrl, paragraphId) {
  const url = new URL(String(markerUrl))
  url.searchParams.set('paragraphId', String(paragraphId))
  return url.toString()
}

const commentKey = (comment) =>
  String(comment?.id || '').trim() ||
  `${comment?.user || ''}|${comment?.content || ''}|${comment?.time || 0}|${comment?.floor || 0}`

/** hot：agree → replyCount → time 倒序；new/default：time 倒序（default 保持上游序时调用方不排序）。 */
export function sortComments(comments, sort = 'hot') {
  const list = [...comments]
  if (sort === 'new') {
    list.sort((a, b) => Number(b.time || 0) - Number(a.time || 0) || Number(b.floor || 0) - Number(a.floor || 0))
  } else if (sort === 'hot') {
    list.sort(
      (a, b) =>
        Number(b.agree || 0) - Number(a.agree || 0) ||
        Number(b.replyCount || 0) - Number(a.replyCount || 0) ||
        Number(b.time || 0) - Number(a.time || 0),
    )
  }
  return list
}

/**
 * 逐段面板结果合并成一页本章说。
 * groups: [{ paragraph, comments }]，comments 已带 paragraph。
 * total 由调用方按 marker 条数/面板 total 汇总传入（真总数，非本页条数）；
 * hasMore 以 total 为准，单段失败时 merged 可能短于一页但仍 hasMore，
 * failedParagraphs 由调用方另行返回，客户端据此重试而不是定稿。
 */
export function mergeChapterComments(groups, { page, pageSize, sort = 'hot', total = 0 } = {}) {
  const seen = new Set()
  const merged = []
  for (const group of groups || []) {
    for (const comment of group?.comments || []) {
      const key = commentKey(comment)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(comment)
    }
  }
  const sorted = sortComments(merged, sort)
  const offset = (page - 1) * pageSize
  const comments = sorted.slice(offset, offset + pageSize)
  const safeTotal = Math.max(Number(total) || 0, sorted.length)
  const hasMore = offset + comments.length < safeTotal
  return {
    comments,
    total: safeTotal,
    page,
    pageSize,
    offset,
    limit: pageSize,
    hasMore,
    isEnd: !hasMore,
    cursor: null,
  }
}

const stripTags = (text) => String(text || '').replace(/<[^>]*>/g, '').trim()

const firstText = (...values) => {
  for (const value of values) {
    const text = stripTags(typeof value === 'string' ? value : '')
    if (text) return text
  }
  return ''
}

const imageList = (value) => {
  const out = []
  const add = (item) => {
    if (!item) return
    if (Array.isArray(item)) return item.forEach(add)
    const url = typeof item === 'string' ? item : item.Url || item.url || item.Src || item.src
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) out.push(url)
  }
  add(value)
  return [...new Set(out)].slice(0, 6)
}

/** 把上游作者说对象/纯文本规范成 iOS AuthorNote 同形；无正文且无图返回 null。 */
export function normalizeAuthorNote(value, { fallbackUser = '' } = {}) {
  if (!value) return null
  if (typeof value === 'string') {
    const text = stripTags(value)
    return text ? { text, time: 0, timeText: '', images: [], user: fallbackUser, avatar: '' } : null
  }
  if (typeof value !== 'object') return null
  const text = firstText(
    value.Text, value.text, value.Content, value.content,
    value.AuthorNote, value.authorNote, value.Note, value.note,
  )
  const images = imageList(value.Images ?? value.images ?? value.PicList ?? value.ImageList ?? value.PicUrl ?? value.ImageUrl)
  if (!text && !images.length) return null
  const avatarRaw = value.UserHeadIcon || value.HeadIcon || value.Avatar || value.avatar || value.UserAvatar || ''
  return {
    text,
    time: Math.max(0, Number(value.CreateTime || value.time || value.Time || 0) || 0),
    timeText: firstText(value.CreateTimeText, value.TimeText, value.timeText),
    images,
    user: firstText(value.UserName, value.userName, value.AuthorName, value.user) || fallbackUser,
    avatar: typeof avatarRaw === 'string' && /^https?:\/\//i.test(avatarRaw) ? avatarRaw : '',
  }
}

/**
 * 从面板 payload / __QD_BOOT__ 里找作者说正文。
 * 只认明确命名的字段（AuthorNote/AuthorSay/WriterNote 等），
 * 找不到返回 null——不拿普通评论冒充作者说。
 */
export function extractAuthorNote({ data = null, payload = null, boot = null, fallbackUser = '' } = {}) {
  const containers = [data, payload, boot, boot?.page, boot?.page?.Data, boot?.data]
  const keys = [
    'AuthorNote', 'authorNote', 'AuthorSay', 'authorSay',
    'WriterNote', 'writerNote', 'AuthorWords', 'authorWords',
    'AuthorNoteContent', 'authorNoteContent',
  ]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    for (const key of keys) {
      const note = normalizeAuthorNote(container[key], { fallbackUser })
      if (note) return note
    }
  }
  return null
}

/** 正文卡片里 alt 明说「作者说」的图卡（源内生成图片卡，见文件头证据）。 */
export function authorNoteCard(cards = []) {
  return (cards || []).find((card) => /作者说|作者的话|作家的话/.test(String(card?.alt || ''))) || null
}
