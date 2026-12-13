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
/** -10 无评论且无正文时的备选上游段号（个别源口径差一位）；命中才用，不命中仍回 -10 结果。 */
export const AUTHOR_PARAGRAPH_ID_FALLBACK = -11
export const AUTHOR_PARAGRAPH_IDS = [AUTHOR_PARAGRAPH_ID, AUTHOR_PARAGRAPH_ID_FALLBACK]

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

const stripTags = (text) =>
  String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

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
    if (typeof item === 'object') {
      const nested = item.List ?? item.list ?? item.Items ?? item.items
      if (nested) return add(nested)
    }
    const url = typeof item === 'string' ? item : item.Url || item.url || item.Src || item.src || item.ImageUrl || item.PicUrl
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) out.push(url)
  }
  add(value)
  return [...new Set(out)].slice(0, 6)
}

const noteTime = (value) => {
  for (const raw of [value.CreateTime, value.createTime, value.time, value.Time, value.PublishTime, value.PostTime, value.CreatedAt, value.createdAt]) {
    if (raw == null || raw === '') continue
    const number = Number(raw)
    if (Number.isFinite(number) && number > 0) return Math.floor(number > 1e12 ? number / 1000 : number)
    const parsed = Date.parse(String(raw))
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed / 1000)
  }
  return 0
}

/**
 * 把上游作者说值规范成 iOS AuthorNote 同形；无正文且无图返回 null。
 * 多路形状：纯文本 / JSON 字符串 / 数组（多段合并）/ 对象 /
 * 嵌套包装 {Data|Info|Detail|Note:{Content…}}。只在调用方已确认
 * 这是明确作者说字段（或带作者说标记的对象）时才用，不猜普通评论。
 */
export function normalizeAuthorNote(value, { fallbackUser = '' } = {}, depth = 0) {
  if (!value || depth > 4) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[{[]/.test(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed)
        const note = normalizeAuthorNote(parsed, { fallbackUser }, depth + 1)
        if (note) return note
      } catch {
        /* 不是 JSON，按纯文本走 */
      }
    }
    const text = stripTags(value)
    return text ? { text, time: 0, timeText: '', images: [], user: fallbackUser, avatar: '' } : null
  }
  if (Array.isArray(value)) {
    const notes = value.map((item) => normalizeAuthorNote(item, { fallbackUser }, depth + 1)).filter(Boolean)
    if (!notes.length) return null
    return {
      text: notes.map((note) => note.text).filter(Boolean).join('\n'),
      time: notes.find((note) => note.time)?.time || 0,
      timeText: notes.find((note) => note.timeText)?.timeText || '',
      images: [...new Set(notes.flatMap((note) => note.images))].slice(0, 6),
      user: notes.find((note) => note.user)?.user || fallbackUser,
      avatar: notes.find((note) => note.avatar)?.avatar || '',
    }
  }
  if (typeof value !== 'object') return null
  const text = firstText(
    value.Text, value.text, value.Content, value.content,
    value.AuthorNote, value.authorNote, value.Note, value.note,
    value.Html, value.html, value.Body, value.body,
    value.Desc, value.Description, value.Remark, value.remark,
    value.Say, value.Words, value.Message, value.message,
  )
  const images = imageList(
    value.Images ?? value.images ?? value.PicList ?? value.ImageList ?? value.Pics ??
      value.PictureList ?? value.ImgList ?? value.PicUrl ?? value.ImageUrl ?? value.Image ?? value.Pic ?? value.Img,
  )
  if (!text && !images.length) {
    // 嵌套包装：{Data:{Content}} / {Info:{Html}} / {Detail:{…}} 等
    for (const key of ['Data', 'data', 'Info', 'info', 'Detail', 'detail', 'NoteInfo', 'AuthorNoteInfo']) {
      const note = normalizeAuthorNote(value[key], { fallbackUser }, depth + 1)
      if (note) return note
    }
    return null
  }
  const avatarRaw =
    value.UserHeadIcon || value.HeadIcon || value.headIcon || value.HeadImg ||
    value.Avatar || value.avatar || value.UserAvatar || ''
  return {
    text,
    time: noteTime(value),
    timeText: firstText(value.CreateTimeText, value.TimeText, value.timeText, value.PublishTimeText),
    images,
    user:
      firstText(value.UserName, value.userName, value.AuthorName, value.WriterName, value.NickName, value.nickname, value.Author, value.author, value.user) ||
      fallbackUser,
    avatar: typeof avatarRaw === 'string' && /^https?:\/\//i.test(avatarRaw) ? avatarRaw : '',
  }
}

/** 面板里明确命名的作者说字段（任一层级，见深搜）。 */
export const AUTHOR_NOTE_KEYS = [
  'AuthorNote', 'authorNote', 'AuthorSay', 'authorSay',
  'WriterNote', 'writerNote', 'WriterSay', 'writerSay',
  'AuthorWords', 'authorWords', 'AuthorNoteContent', 'authorNoteContent',
  'ChapterAuthorNote', 'chapterAuthorNote', 'AuthorRemark', 'authorRemark',
  'AuthorMessage', 'authorMessage', 'AuthorNoteInfo', 'authorNoteInfo',
]

// 深搜时不进评论列表：普通评论里就算挂了同名字段也不是本章作者说正文。
const SKIP_SEARCH_KEYS = new Set([
  'DataList', 'dataList', 'list', 'List', 'comments', 'Comments',
  'Replies', 'replies', 'ReviewList', 'Children', 'children', 'TitleInfoList',
])
// 形状摘要/深搜都避开的敏感键：只记键名出现过，永不记值。
const SENSITIVE_KEY_RE = /^(k|key|sign|signature|token|cookie|did|password|secret|auth|session)$/i
const SAFE_NUMBER_KEYS = new Set([
  'TotalCount', 'total', 'count', 'all', 'img', 'audio', 'paragraphId', 'paragraph', 'offset', 'limit', 'page', 'pageSize',
])

/**
 * 上游返回形状的脱敏摘要（给日志/自检定位用）：
 * 只留键名、类型、字符串长度、数组长度与白名单计数数字；
 * 字符串内容、URL、签名/密钥类值一律不进摘要。
 */
export function summarizeShape(value, depth = 0) {
  if (value == null) return { type: value === null ? 'null' : 'undefined' }
  if (Array.isArray(value)) {
    const first = value.find((item) => item && typeof item === 'object')
    return {
      type: 'array',
      length: value.length,
      ...(first ? { itemKeys: Object.keys(first).slice(0, 30) } : {}),
    }
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).slice(0, 40)
    const out = { type: 'object', keys }
    if (depth < 2) {
      out.fields = {}
      for (const key of keys) {
        if (SENSITIVE_KEY_RE.test(key)) {
          out.fields[key] = { type: 'redacted' }
          continue
        }
        const field = summarizeShape(value[key], depth + 1)
        if (typeof value[key] === 'number' && SAFE_NUMBER_KEYS.has(key)) field.value = value[key]
        out.fields[key] = field
      }
    }
    return out
  }
  if (typeof value === 'string') return { type: 'string', length: value.length }
  return { type: typeof value }
}

const isAuthorNoteFlagged = (obj) =>
  obj.IsAuthorNote === true || obj.isAuthorNote === true || obj.AuthorNoteFlag === true ||
  ['authornote', 'author_note', '作者说'].includes(String(obj.Type ?? obj.type ?? '').toLowerCase())

/**
 * 多路提取作者说正文并给出可定位的诊断（真书源未验证时的兜底核心）：
 * 路1 panel-field：data/payload/boot 任一层级（深度≤5，跳过评论列表）
 *   的明确字段，含嵌套包装/数组/JSON 字符串；
 * 路2 panel-flag：带 IsAuthorNote/Type=authorNote 标记的对象本身。
 * 图片卡与段号 -10/-11 两路在 reader3 层（需正文卡片/面板请求），
 * 诊断 attempts 由调用方合并。找不到 note=null，不造假。
 * 返回 { note, source, path, attempts, shape }，shape 为脱敏形状摘要。
 */
export function extractAuthorNoteDetailed({ data = null, payload = null, boot = null, fallbackUser = '' } = {}) {
  const attempts = [
    { route: 'panel-field', ok: false, emptyFields: [] },
    { route: 'panel-flag', ok: false },
  ]
  const shape = {
    data: data == null ? null : summarizeShape(data),
    payload: payload == null ? null : summarizeShape(payload),
    boot: boot == null ? null : summarizeShape(boot),
  }
  const roots = [['data', data], ['payload', payload], ['boot', boot]]
  const seen = new Set()
  const walk = (node, path, depth) => {
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) return null
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, 20); i += 1) {
        const hit = walk(node[i], `${path}[${i}]`, depth + 1)
        if (hit) return hit
      }
      return null
    }
    for (const key of AUTHOR_NOTE_KEYS) {
      if (!(key in node) || node[key] == null || node[key] === '') continue
      const note = normalizeAuthorNote(node[key], { fallbackUser })
      if (note) return { note, source: 'panel-field', path: `${path}.${key}` }
      attempts[0].emptyFields.push(`${path}.${key}`)
    }
    if (isAuthorNoteFlagged(node)) {
      const note = normalizeAuthorNote(node, { fallbackUser })
      if (note) return { note, source: 'panel-flag', path }
      attempts[1].emptyAt = path
    }
    for (const [key, child] of Object.entries(node)) {
      if (SKIP_SEARCH_KEYS.has(key) || SENSITIVE_KEY_RE.test(key)) continue
      if (!child || typeof child !== 'object') continue
      const hit = walk(child, `${path}.${key}`, depth + 1)
      if (hit) return hit
    }
    return null
  }
  for (const [label, root] of roots) {
    if (!root || typeof root !== 'object') continue
    const hit = walk(root, label, 0)
    if (hit) {
      const attempt = attempts.find((item) => item.route === hit.source)
      if (attempt) {
        attempt.ok = true
        attempt.path = hit.path
      }
      return { note: hit.note, source: hit.source, path: hit.path, attempts, shape }
    }
  }
  if (!attempts[0].emptyFields.length) delete attempts[0].emptyFields
  return { note: null, source: null, path: null, attempts, shape }
}

/** 兼容旧签名：只要正文不要诊断。 */
export function extractAuthorNote(args = {}) {
  return extractAuthorNoteDetailed(args).note
}

const AUTHOR_CARD_RE = /作者说|作者的话|作家的话|作者感言|作家感言|作者寄语|作者留言|章末感言|写在章末/

/** 正文卡片里 alt/title 明说「作者说」类字样的图卡（源内生成图片卡，见文件头证据）。 */
export function authorNoteCard(cards = []) {
  return (
    (cards || []).find((card) => AUTHOR_CARD_RE.test(`${card?.alt || ''} ${card?.title || ''}`)) || null
  )
}

/**
 * 发布后自检（纯本地合成样本，不碰上游、不冒充真数据）：
 * 每条提取路各喂一种形状，确认代码路径活着；真书源命中哪一路
 * 看运行时 [author-note] 日志与自检端点的 recent 诊断。
 */
export function runAuthorNoteSelfCheck() {
  const cases = [
    ['panel-field', () => extractAuthorNoteDetailed({ data: { AuthorNote: { Content: 'selfcheck' } } })],
    ['panel-field-nested', () => extractAuthorNoteDetailed({ payload: { Data: { Chapter: { WriterSay: { Info: { Html: '<p>selfcheck</p>' } } } } } })],
    ['panel-field-array', () => extractAuthorNoteDetailed({ boot: { page: { Data: { AuthorNote: ['selfcheck-a', 'selfcheck-b'] } } } })],
    ['panel-field-json-string', () => extractAuthorNoteDetailed({ data: { AuthorNote: JSON.stringify({ Content: 'selfcheck' }) } })],
    ['panel-flag', () => extractAuthorNoteDetailed({ data: { Note: { IsAuthorNote: true, Content: 'selfcheck' } } })],
    ['image-card', () => ({ note: authorNoteCard([{ alt: '作者说', src: 'https://img.example/x.png' }]) ? { text: '' } : null })],
    ['no-false-positive', () => {
      const hit = extractAuthorNoteDetailed({ data: { DataList: [{ Content: '普通评论', AuthorNote: '不该被捞' }] } })
      return { note: hit.note ? null : { text: 'selfcheck' } }
    }],
    ['shape-redaction', () => {
      const text = JSON.stringify(summarizeShape({ sign: 'SELFCHECK-SECRET', DataList: [{ Content: 'SELFCHECK-TEXT' }] }))
      return { note: !text.includes('SELFCHECK') ? { text: 'selfcheck' } : null }
    }],
  ]
  const routes = cases.map(([route, run]) => {
    try {
      return { route, ok: Boolean(run()?.note) }
    } catch (error) {
      return { route, ok: false, error: String(error?.message || error) }
    }
  })
  return {
    ok: routes.every((item) => item.ok),
    routes,
    paragraphIds: [...AUTHOR_PARAGRAPH_IDS],
    note: 'synthetic fixtures only; real-source hit route is in [author-note] logs / recent diagnostics',
  }
}
