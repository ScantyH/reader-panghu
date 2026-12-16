/**
 * /reader3/* — the contract the reader-next Vue UI speaks.
 *
 * Every response is the envelope `{isSuccess, errorMsg, data}`: the UI's axios
 * interceptor unwraps `data` and reacts to `errorMsg === 'NEED_LOGIN'`.
 * Search additionally streams over SSE (`message` events then an `end` event).
 *
 * Book sources here are Reader-next `BookSource` objects. A WebView source keeps
 * its executable bundle in `html`; rule-based sources are parsed by the client,
 * not by this server (yet), so they only contribute to the source list.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { SourceError, createRuntime } from '@reader-panghu/source-runtime'
import { createRuleRuntime } from './rule-runtime.js'
import { convertText } from './text-convert.js'
import { extractContentImages, sourceTextToPlain } from './source-text.js'
import { extractCards, extractDpMarkers } from './comment-markers.js'
import { applySourceLine } from './source-tools.js'
import { assertSafeTarget, originOf, safeFetch } from './safe-fetch.js'
import { COMMENT_TIMEOUTS, isDeadlineError, remainingMs, withDeadline } from './deadline.js'
import { resolveCoverUrl } from './cover-url.js'
import { cleanIntro, cleanText } from './text.js'
import { bookQuotaError, permissionsFor, sourceQuotaError } from './user-perms.js'
import { scheduleShelfRepair, reparseBookToc } from './shelf-repair.js'
import { currentUserId, runWithUser } from './db.js'
import {
  AUTHOR_PARAGRAPH,
  AUTHOR_PARAGRAPH_ID,
  AUTHOR_PARAGRAPH_IDS,
  authorNoteCard,
  extractAuthorNoteDetailed,
  mergeChapterComments,
  parseCommentPage,
  runAuthorNoteSelfCheck,
  withParagraphId,
} from './chapter-comments.js'

const ok = (data) => ({ isSuccess: true, errorMsg: '', data })
const fail = (errorMsg, data = null) => ({ isSuccess: false, errorMsg, data })

/** 书源批次默认上限 100，可用 SOURCE_BUNDLE_LIMIT 调整 */
const SOURCE_BUNDLE_LIMIT = (() => {
  const value = Math.floor(Number(process.env.SOURCE_BUNDLE_LIMIT || 100))
  return Number.isFinite(value) && value > 0 ? value : 100
})()

const now = () => Date.now()

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])

const exportFileBase = (book) =>
  String(book?.name || 'book')
    .replace(/[\\/:*?"<>|\r\n]/g, '_')
    .trim()
    .slice(0, 80) || 'book'

function buildTxtFile(book, chapters) {
  const lines = [book.name || '未命名', `作者：${book.author || '未知作者'}`]
  const intro = String(book.intro || '').trim()
  if (intro) lines.push('', '简介：', intro)
  for (const chapter of chapters) {
    lines.push('', '', chapter.title || '', '', chapter.text || '')
  }
  return lines.join('\n')
}

function buildEpubFile(book, chapters) {
  const title = book.name || '未命名'
  const author = book.author || '未知作者'
  const bookId = `urn:uuid:${randomUUID()}`
  const files = {}
  files['mimetype'] = [strToU8('application/epub+zip'), { level: 0 }]
  files['META-INF/container.xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
      '  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n' +
      '</container>',
  )
  files['OEBPS/style.css'] = strToU8(
    'body { font-family: serif; line-height: 1.7; margin: 1.2em; }\n' +
      'h1 { font-size: 1.4em; margin: 0 0 1em; }\n' +
      'p { margin: 0 0 0.7em; text-indent: 2em; }\n',
  )

  const navItems = []
  const spineItems = []
  const ncxPoints = []
  chapters.forEach((chapter, index) => {
    const id = `chapter-${index + 1}`
    const href = `${id}.xhtml`
    const chapterTitle = chapter.title || `第${index + 1}章`
    const paragraphs = String(chapter.text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `<p>${escapeXml(line)}</p>`)
      .join('\n')
    files[`OEBPS/${href}`] = strToU8(
      '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<!DOCTYPE html>\n' +
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">\n' +
        `<head><meta charset="utf-8"/><title>${escapeXml(chapterTitle)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n` +
        `<body><h1>${escapeXml(chapterTitle)}</h1>\n${paragraphs}\n</body></html>`,
    )
    navItems.push(`<li><a href="${href}">${escapeXml(chapterTitle)}</a></li>`)
    spineItems.push(`<itemref idref="${id}"/>`)
    ncxPoints.push(
      `<navPoint id="nav-${index + 1}" playOrder="${index + 1}"><navLabel><text>${escapeXml(chapterTitle)}</text></navLabel><content src="${href}"/></navPoint>`,
    )
  })

  files['OEBPS/nav.xhtml'] = strToU8(
    '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<!DOCTYPE html>\n' +
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">\n' +
      `<head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head><body>\n` +
      `<nav epub:type="toc" id="toc"><h1>${escapeXml(title)}</h1><ol>${navItems.join('')}</ol></nav>\n` +
      '</body></html>',
  )
  files['OEBPS/toc.ncx'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n' +
      `<head><meta name="dtb:uid" content="${escapeXml(bookId)}"/></head>\n` +
      `<docTitle><text>${escapeXml(title)}</text></docTitle>\n` +
      `<navMap>${ncxPoints.join('')}</navMap>\n</ncx>`,
  )
  files['OEBPS/content.opf'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">\n' +
      `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n` +
      `<dc:identifier id="bookid">${escapeXml(bookId)}</dc:identifier>\n` +
      `<dc:title>${escapeXml(title)}</dc:title>\n` +
      `<dc:creator>${escapeXml(author)}</dc:creator>\n` +
      '<dc:language>zh-CN</dc:language>\n' +
      `<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>\n` +
      '</metadata>\n<manifest>\n' +
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n' +
      '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n' +
      '<item id="css" href="style.css" media-type="text/css"/>\n' +
      chapters
        .map((_, index) => `<item id="chapter-${index + 1}" href="chapter-${index + 1}.xhtml" media-type="application/xhtml+xml"/>`)
        .join('\n') +
      '\n</manifest>\n' +
      `<spine toc="ncx">${spineItems.join('')}</spine>\n</package>`,
  )
  return zipSync(files)
}


/** 解析书源内置线路表（如胖虎的 QD_FIXED），供段评代理白名单与线路测速共用 */
const sourceLinesOf = (source) => {
  const html = String(source?.html || '')
  const lines = []
  const fixed = /QD_FIXED\s*=\s*\[([\s\S]*?)\]\s*\.filter/.exec(html)?.[1] || ''
  for (const match of fixed.matchAll(/\{\s*name:\s*["']([^"']+)["']\s*,\s*url:\s*["']([^"']+)["']\s*\}/g)) {
    const name = match[1].trim()
    const url = match[2].trim().replace(/\/$/, '')
    if (/^https?:\/\//i.test(url) && !lines.some((line) => line.url === url)) lines.push({ name, url })
  }
  if (!lines.length) {
    const main = /var\s+API\s*=\s*["']([^"']+)["']/.exec(html)?.[1]
    if (main) lines.push({ name: '主线路', url: main.replace(/\/$/, '') })
  }
  return lines
}

/**
 * 段评代理可达的 origin 白名单（当前用户自己的书源，结构化精确比对）。
 * trusted = 用户显式配置的地址（bookSourceUrl / 已选线路），允许指向局域网；
 * 仅出现在书源脚本线路表里的 origin 是书源作者提供的，只允许公网地址，
 * 防止恶意书源把线路指向 localhost/内网借代理打内网。
 */
const dpOriginsOf = (sources) => {
  const known = new Set()
  const trusted = new Set()
  for (const source of sources || []) {
    for (const value of [source?.bookSourceUrl, source?._line?.url]) {
      const origin = originOf(value)
      if (origin) {
        known.add(origin)
        trusted.add(origin)
      }
    }
    const searchOrigin = originOf(String(source?.searchUrl || '').split(',{')[0])
    if (searchOrigin) known.add(searchOrigin)
    for (const line of sourceLinesOf(source)) {
      const origin = originOf(line.url)
      if (origin) known.add(origin)
    }
  }
  return { known, trusted }
}

/**
 * 段评出站校验：origin 必须在当前用户书源白名单内，私网只放行用户显式
 * 配置的 origin，链路本地永远拒绝（见 safe-fetch.js）。
 */
const assertDpTarget = (url, { known, trusted }) =>
  assertSafeTarget(url, { knownOrigins: known, trustedOrigins: trusted })

const fetchDp = (startUrl, { headers, origins, maxBytes }) =>
  safeFetch(startUrl, {
    headers, knownOrigins: origins.known, trustedOrigins: origins.trusted, maxBytes,
    timeoutMs: COMMENT_TIMEOUTS.dpProxyMs,
  })

/**
 * 段评代理响应头：上游 HTML 原样同源返回等于把书源脚本放进本站源，
 * 必须用 CSP sandbox 把它关进不透明源（脚本可跑，但摸不到本站
 * cookie/localStorage/接口），再加 nosniff 防内容嗅探。
 */
const DP_RESPONSE_HEADERS = {
  'content-security-policy': "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'private, no-store',
}
const applyDpHeaders = (reply) => {
  for (const [name, value] of Object.entries(DP_RESPONSE_HEADERS)) reply.header(name, value)
  return reply
}

/** dp 子资源只放行面板真正需要的路径前缀，不做任意路径 GET 代理 */
const DP_ALLOWED_PATH = /^\/(?:qddp|book|static|img|media|api)(?:\/|$|\?)/

/** 段评代理 token：HMAC 签名绑定 origin + 用户 + 过期时间，防篡改与转借 */
const DP_TOKEN_SECRET = randomBytes(32)
const DP_TOKEN_TTL_MS = 2 * 60 * 60 * 1000
const signDpToken = (origin, userId) => {
  const payload = Buffer.from(JSON.stringify({ o: origin, u: userId, exp: Date.now() + DP_TOKEN_TTL_MS })).toString('base64url')
  const signature = createHmac('sha256', DP_TOKEN_SECRET).update(payload).digest('base64url')
  return `${payload}.${signature}`
}
const verifyDpToken = (token, userId) => {
  const [payload, signature] = String(token || '').split('.')
  if (!payload || !signature) return ''
  const expected = createHmac('sha256', DP_TOKEN_SECRET).update(payload).digest()
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return ''
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (!data.o || data.u !== userId || Number(data.exp) < Date.now()) return ''
    return String(data.o)
  } catch {
    return ''
  }
}

export function registerReader3(app, { store, dataDir, options = {} }) {
  // 作者说提取诊断（脱敏：只留路/字段路径/形状摘要/host，不留正文与签名）：
  // 最近 20 条供 /reader3/selfCheckAuthorNote 查看，发布后真书源命中哪一路一眼可查。
  const authorNoteDiags = []
  const logAuthorNoteDiag = (diag) => {
    const { note: _noteBody, ...safeDiag } = diag || {}
    const entry = { at: new Date().toISOString(), event: 'author-note-extract', userId: currentUserId(), ...safeDiag }
    authorNoteDiags.push(entry)
    if (authorNoteDiags.length > 20) authorNoteDiags.shift()
    const line = `[author-note] ${JSON.stringify(entry)}`
    if (entry.ok || entry.level === 'info') app.log.info(line)
    else app.log.warn(line)
    return entry
  }
  const coversDir = join(dataDir, 'covers')
  mkdirSync(coversDir, { recursive: true })
  const timeoutMs = Number(options.timeoutMs || process.env.SOURCE_TIMEOUT_MS || 45000)
  const globalRewrites = parseRewrites(process.env.SOURCE_REWRITES)
  const globalKey = process.env.SOURCE_KEY || ''
  // 段评地址在服务端短期缓存（供 fetchParagraphPanel 等回退链路用）；前端拿到的
  // 是不含 key 的原始 marker 地址，带 key 的 panelUrl 只在服务端拼，不下发
  const dpMarkerCache = new Map()
  // 键含 userId+origin：他人同书同章、或换源试读的 marker 不串话
  const dpCacheKey = (bookUrl, chapterUrl, paragraph, origin = '') =>
    `${currentUserId()}|${origin}|${bookUrl}|${chapterUrl}|${paragraph}`
  const cacheDpMarkers = (bookUrl, chapterUrl, markers, origin = '') => {
    const now = Date.now()
    for (const marker of markers) {
      if (!marker.url) continue
      dpMarkerCache.set(dpCacheKey(bookUrl, chapterUrl, marker.paragraph, origin), { url: marker.url, at: now })
    }
    if (dpMarkerCache.size > 800) {
      for (const [key, value] of dpMarkerCache) {
        if (now - value.at > 15 * 60 * 1000) dpMarkerCache.delete(key)
      }
    }
  }

  // 正文卡片图（神评论 / 本章说 / 插图）短期缓存，前端只拿 id，不接触原地址和 headers
  const cardImageCache = new Map()
  const cacheCardImage = (card) => {
    const src = String(card?.src || '')
    const paragraph = Number.isFinite(Number(card?.paragraph)) ? Number(card.paragraph) : 0
    if (/^data:image\//i.test(src)) {
      if (src.length > 2 * 1024 * 1024) return null
      return { paragraph, src, alt: String(card?.alt || '') }
    }
    if (!/^https?:\/\//i.test(src)) return null
    const id = randomUUID()
    cardImageCache.set(id, { url: src, headers: card?.headers || {}, at: Date.now(), userId: currentUserId() })
    if (cardImageCache.size > 400) {
      const now = Date.now()
      for (const [key, value] of cardImageCache) {
        if (now - value.at > 15 * 60 * 1000) cardImageCache.delete(key)
      }
    }
    return { paragraph, src: `/reader3/contentImage?id=${id}`, alt: String(card?.alt || '') }
  }

  /** 返回给前端的书源不能包含密钥：只告诉「是否已设置」和末四位 */
  const sanitizeSource = (source) => {
    if (!source || typeof source !== 'object') return source
    const runtime = { ...(source._runtime || {}) }
    const key = String(runtime.key || '')
    delete runtime.key
    return {
      ...source,
      _runtime: runtime,
      hasKey: Boolean(key),
      requiresKey: Boolean(
        source._keyRequired ||
        /pyqdGetKey|qdEnsureKey|source\/check|source\/hotfix/i.test(String(source.html || '')),
      ),
      keyHint: key ? key.slice(-4) : '',
      keyCheck: source._keyCheck || null,
    }
  }
  // 网页与 App 订阅同一条 SSE 流：任一设备写入进度，其它在线设备立刻收到，
  // 不必等轮询；断线时客户端自己降级为定时查询。
  const progressClients = new Set()

  const progressPayload = (book) => ({
    bookUrl: book.bookUrl,
    index: Number(book.durChapterIndex || 0),
    position: Number(book.durChapterPos || 0),
    chapterTitle: book.durChapterTitle || '',
    updatedAt: Number(book.durChapterTime || 0),
    device: book.lastDevice || '',
  })

  const broadcastProgress = (userId, payload) => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const client of progressClients) {
      if (client.userId !== userId) continue
      try {
        client.res.write(frame)
      } catch {
        progressClients.delete(client)
      }
    }
  }

  /** Build a runtime for one stored source, or throw a readable error. */
  function runtimeFor(bookSourceUrl, timeoutCeilingMs = 0) {
    const source = store.getSource(bookSourceUrl)
    if (!source) throw new SourceError(`书源不存在：${bookSourceUrl || '(空)'}`, { code: 'SOURCE_NOT_FOUND' })
    const runtimeConfig = source._runtime || {}
    // 规则型书源（有 searchUrl / ruleSearch、没有 html）走规则引擎
    if (!source.html) {
      if (!source.searchUrl && !source.ruleSearch) {
        throw new SourceError(`书源「${source.bookSourceName || bookSourceUrl}」既没有 html 也没有搜索规则`, {
          code: 'SOURCE_INVALID',
        })
      }
      return createRuleRuntime(source, {
        timeoutMs: Math.min(runtimeConfig.timeoutMs || timeoutMs,
          timeoutCeilingMs > 0 ? timeoutCeilingMs : Infinity),
        userAgent: runtimeConfig.userAgent,
      })
    }
    return createRuntime(applySourceLine(source), {
      name: source.bookSourceName,
      key: runtimeConfig.key || globalKey,
      rewrites: [...globalRewrites, ...(runtimeConfig.rewrites || [])],
      timeoutMs: Math.min(runtimeConfig.timeoutMs || timeoutMs,
        timeoutCeilingMs > 0 ? timeoutCeilingMs : Infinity),
      headers: runtimeConfig.headers || {},
      baseUrl: source.bookSourceUrl,
      userId: currentUserId(),
    })
  }

  async function withRuntime(bookSourceUrl, run, timeoutCeilingMs = 0) {
    const runtime = runtimeFor(bookSourceUrl, timeoutCeilingMs)
    await runtime.init()
    try {
      return await run(runtime)
    } finally {
      runtime.dispose()
    }
  }

  /**
   * 评论链专用运行时：单次调用超时压到剩余预算内，且 init+run 全程
   * 受硬时限约束（运行时 init 自带 timeoutMs+15s，不压会挂住接口）。
   * 到时抛 DeadlineError（code=COMMENT_TIMEOUT），调用方明确回失败。
   */
  const withCommentRuntime = (origin, run, budgetMs, label) =>
    withDeadline(withRuntime(origin, run, budgetMs), budgetMs, label)

  const enabledSources = () =>
    store.listSources().filter((source) => source.enabled !== false && (source.html || source.searchUrl || source.ruleSearch))

  const toSearchBook = (book, source) => ({
    name: String(book?.name ?? ''),
    author: String(book?.author ?? ''),
    bookUrl: String(book?.bookUrl ?? ''),
    origin: String(source.bookSourceUrl ?? ''),
    originName: String(source.bookSourceName ?? ''),
    originGroup: String(source.bookSourceGroup ?? ''),
    coverUrl: resolveCoverUrl(book?.coverUrl ?? book?.cover ?? book?.pic ?? book?.imageUrl ?? book?.image, book?.bookUrl, source?.bookSourceUrl),
    intro: sourceTextToPlain(book?.intro),
    kind: String(book?.kind ?? ''),
    lastChapter: String(book?.latestChapterTitle ?? ''),
    updateTime: String(book?.updateTime ?? ''),
    wordCount: String(book?.wordCount ?? ''),
    totalChapterNum: Number(book?.totalChapterNum || 0),
  })

  const toBook = (book, source, existing = null) => ({
    name: String(book?.name ?? existing?.name ?? ''),
    author: String(book?.author ?? existing?.author ?? ''),
    bookUrl: String(book?.bookUrl ?? existing?.bookUrl ?? ''),
    origin: String(source?.bookSourceUrl ?? existing?.origin ?? ''),
    originName: String(source?.bookSourceName ?? existing?.originName ?? ''),
    coverUrl: resolveCoverUrl(book?.coverUrl ?? book?.cover ?? book?.pic ?? book?.imageUrl ?? book?.image ?? existing?.coverUrl, book?.bookUrl, existing?.bookUrl, source?.bookSourceUrl),
    tocUrl: String(book?.tocUrl ?? existing?.tocUrl ?? ''),
    intro: sourceTextToPlain(cleanIntro(book?.intro ?? existing?.intro ?? '')),
    kind: String(book?.kind ?? existing?.kind ?? ''),
    latestChapterTitle: String(book?.latestChapterTitle ?? existing?.latestChapterTitle ?? ''),
    wordCount: String(book?.wordCount ?? existing?.wordCount ?? ''),
    type: Number(book?.type ?? existing?.type ?? 0),
    charset: existing?.charset ?? '',
    canUpdate: true,
    group: existing?.group ?? 0,
    durChapterIndex: existing?.durChapterIndex ?? 0,
    durChapterPos: existing?.durChapterPos ?? 0,
    durChapterTime: existing?.durChapterTime ?? 0,
    durChapterTitle: existing?.durChapterTitle ?? '',
    totalChapterNum: existing?.totalChapterNum ?? 0,
    customCoverUrl: existing?.customCoverUrl ?? '',
    lastCheckTime: existing?.lastCheckTime ?? 0,
    hasUpdate: Boolean(existing?.hasUpdate),
    newChapterCount: Number(existing?.newChapterCount || 0),
  })

  /* ------------------------------------------------------------------ shelf */

  /** 老书没存过已读章节名时，从缓存的目录里补一次，保证书架能显示章节名称 */
  const withReadTitle = (book) => {
    if (String(book.durChapterTitle || '').trim()) return book
    // 没读过的书不查目录；读过的书只取当前章标题，不再反序列化整本目录。
    if (!(Number(book.durChapterTime) > 0 || Number(book.durChapterIndex) > 0)) return book
    const title = store.getChapterTitle(book.bookUrl, book.origin, Number(book.durChapterIndex) || 0)
    return title ? { ...book, durChapterTitle: title } : book
  }

  app.get('/reader3/getBookshelf', async () => ok(store.listBooks().map(withReadTitle)))

  /** 侧栏最近阅读只取几本，避免每次进入页面都传回整架书。 */
  app.get('/reader3/getRecentBooks', async (req) => {
    const limit = Math.min(20, Math.max(1, Number(req.query?.limit) || 3))
    const books = store.listBooks()
    const recent = books.filter((book) => Number(book.durChapterTime) > 0)
    return ok((recent.length ? recent : books).slice(0, limit).map(withReadTitle))
  })

  app.get('/reader3/getShelfBookWithCacheInfo', async () => {
    const books = store.listBooks().map(withReadTitle).map((book) => ({
      ...book,
      // 缓存管理要显示「正文已缓存」的真实章数；countChapters 是目录条数，
      // 会把整本目录都算成已缓存。
      cachedChapterCount: store.countChapterTexts(cacheKey(book)),
      browserCachedChapterCount: 0,
    }))
    return ok(books)
  })

  app.post('/reader3/getShelfBook', async (req) => {
    const book = store.getBook(String(req.body?.url ?? ''))
    return book ? ok(book) : fail('书籍不在书架中')
  })

  /** 按 bookUrl 查单本（iOS 契约）：只回这一本，不拉全量书架。 */
  app.post('/reader3/getBookByUrl', async (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? req.body?.url ?? ''))
    return book ? ok(withReadTitle(book)) : fail('书籍不在书架中')
  })

  /** 手动重新识别本地上传书的目录；App 确认后调用。 */
  app.post('/reader3/reparseBookToc', async (req) => {
    try {
      const result = await reparseBookToc({
        store,
        dataDir,
        bookUrl: String(req.body?.bookUrl ?? req.body?.url ?? ''),
        userId: req.userId,
      })
      return ok(result)
    } catch (error) {
      return fail(error.message || '重新识别目录失败')
    }
  })

/** 已加入书架但还没抓过目录的书：后台补目录 + 首章 + 末章 */
const priming = new Set()

async function primeBook(book, userId = currentUserId()) {
  // 去重键含 userId：A 预热同书时 B 的预热不被跳过；全程显式带用户上下文
  const primeKey = `${userId}|${book?.bookUrl || ''}`
  if (!book?.bookUrl || priming.has(primeKey)) return
  const origin = String(book.origin || '')
  if (!origin || /^local:\/\//i.test(origin)) return
  if ((store.getChapters(book.bookUrl, origin, userId) || []).length) return

  priming.add(primeKey)
  try {
    await runWithUser(userId, async () => {
      const fetched = await withRuntime(origin, (runtime) => runtime.chapter(book.tocUrl || book.bookUrl))
      const chapters = (Array.isArray(fetched) ? fetched : []).map((chapter, index) => ({
        title: String(chapter?.name ?? `第${index + 1}章`),
        url: String(chapter?.chapterId ?? ''),
        index: Number(chapter?.index ?? index),
      }))
      if (!chapters.length) return

      store.saveChapters(book.bookUrl, origin, chapters, userId)
      store.saveBook(
        {
          ...book,
          totalChapterNum: chapters.length,
          latestChapterTitle: chapters[chapters.length - 1].title,
        },
        userId,
      )

      // 预热首章与末章正文，打开书时不用等
      for (const index of [0, chapters.length - 1]) {
        const chapter = chapters[index]
        if (!chapter?.url) continue
        try {
          const raw = await withRuntime(origin, (runtime) => runtime.content(chapter.url))
          const text = applyReplaceRules(cleanText(raw, { dropImages: true }), store.listReplaceRules())
          if (text) store.saveChapterText(cacheKey(book), origin, chapter.url, text, userId)
        } catch {
          /* 单章失败不影响其它 */
        }
      }
    })
  } catch (error) {
    app.log.warn(`[prime] ${book.bookUrl}: ${error.message}`)
  } finally {
    priming.delete(primeKey)
  }
}

  /** 子账号被管理员关闭「编辑书源」时，所有写书源接口统一拒绝 */
  const editSourcesBlocked = (req) =>
    permissionsFor(store, req).allowEditSources ? '' : '当前账号没有编辑书源的权限，请联系管理员'

  app.post('/reader3/saveBook', async (req) => {
    const book = req.body || {}
    const url = String(book.bookUrl || '')
    if (url && !store.getBook(url)) {
      const quota = bookQuotaError(store, req, 1)
      if (quota) return fail(quota)
    }
    const saved = store.saveBook(book)
    notifyBook(req, saved)
    primeBook(saved).catch(() => {})
    return ok(saved)
  })

  app.post('/reader3/saveBooks', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    const newCount = list.filter((book) => book?.bookUrl && !store.getBook(String(book.bookUrl))).length
    if (newCount) {
      const quota = bookQuotaError(store, req, newCount)
      if (quota) return fail(quota)
    }
    const saved = store.saveBooks(list)
    for (const item of saved) notifyBook(req, item)
    for (const book of list) primeBook(store.getBook(String(book?.bookUrl ?? '')) || book).catch(() => {})
    return ok(saved)
  })

  app.post('/reader3/deleteBook', async (req) => {
    const url = String(req.body?.bookUrl ?? '')
    const deleted = store.deleteBook(url)
    if (deleted) notifyDeleted(req, url)
    return ok(deleted ? '删除成功' : '书籍不存在')
  })

  app.post('/reader3/deleteBooks', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    const urls = list.map((book) => String(book?.bookUrl ?? '')).filter(Boolean)
    const deleted = store.deleteBooks(urls)
    if (deleted) notifyDeleted(req, urls)
    return ok({ deleted })
  })

  /** Server-authoritative progress: the stored row always keeps the newest write. */
  app.post('/reader3/saveBookProgress', async (req) => {
    const { bookUrl, index, position, clientUpdatedAt, chapterTitle, device, clientId } = req.body || {}
    const updated = store.saveProgress({
      bookUrl: String(bookUrl ?? ''),
      index,
      position,
      clientUpdatedAt,
      chapterTitle,
      device,
    })
    if (!updated) return fail('书籍不存在')
    // 被拒的旧写入也要返回服务端权威值，客户端据此直接纠正本地位置。
    const accepted = updated.progressAccepted !== false
    const payload = progressPayload(updated)
    // clientId 只用于让写入方忽略自己的回声，不落库。
    if (accepted) broadcastProgress(req.userId ?? 1, { ...payload, clientId: String(clientId || '') })
    return ok({ accepted, ...payload })
  })

  /** 轻量读取单本进度：App 前台回来、切书时只拉这一条。 */
  app.get('/reader3/getBookProgress', async (req) => {
    const bookUrl = String(req.query?.bookUrl || '')
    if (!bookUrl) return fail('缺少 bookUrl')
    const book = store.getBook(bookUrl)
    if (!book) return fail('书籍不存在')
    return ok(progressPayload(book))
  })

  /** 进度推送流（SSE）：客户端断线会自动重连，心跳保持连接不被代理掐断。 */
  app.get('/reader3/progressSSE', (req, reply) => {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': connected\n\n')
    const client = { res, userId: req.userId ?? 1 }
    progressClients.add(client)
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        clearInterval(heartbeat)
        progressClients.delete(client)
      }
    }, 25000)
    heartbeat.unref?.()
    req.raw.on('close', () => {
      clearInterval(heartbeat)
      progressClients.delete(client)
    })
  })

  /* ------------------------------------------------------- shelf change feed */

  // 书架变更推送：网页 / App 在任意设备改了书名、作者、分类、分组、封面或删除书籍，
  // 其它在线页面立即收到并合并，不需要手动刷新页面。
  const shelfClients = new Set()

  const broadcastShelf = (userId, payload) => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const client of shelfClients) {
      if (client.userId !== userId) continue
      try {
        client.res.write(frame)
      } catch {
        shelfClients.delete(client)
      }
    }
  }

  /** 用最新落库数据广播一本；不传 book 时按 bookUrl 重新读取，删除场景单独发 delete。 */
  const notifyBook = (req, bookOrUrl) => {
    try {
      const url = typeof bookOrUrl === 'string' ? bookOrUrl : String(bookOrUrl?.bookUrl || '')
      const book = typeof bookOrUrl === 'string' ? store.getBook(url) : store.getBook(url) || bookOrUrl
      if (!book) return
      broadcastShelf(req?.userId ?? 1, { type: 'book', book })
    } catch {
      /* 推送失败不影响主流程 */
    }
  }

  const notifyDeleted = (req, bookUrls) => {
    const list = (Array.isArray(bookUrls) ? bookUrls : [bookUrls]).map(String).filter(Boolean)
    if (!list.length) return
    broadcastShelf(req?.userId ?? 1, { type: 'delete', bookUrls: list })
  }

  app.get('/reader3/shelfSSE', (req, reply) => {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': connected\n\n')
    const client = { res, userId: req.userId ?? 1 }
    shelfClients.add(client)
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        clearInterval(heartbeat)
        shelfClients.delete(client)
      }
    }, 25000)
    heartbeat.unref?.()
    req.raw.on('close', () => {
      clearInterval(heartbeat)
      shelfClients.delete(client)
    })
  })

  /* -------------------------------------------------------------- book data */

  app.post('/reader3/getBookInfo', async (req) => {
    const url = String(req.body?.url ?? '')
    const bookSourceUrl = String(req.body?.bookSourceUrl ?? '')
    const existing = store.getBook(url) || null
    const info = await withRuntime(bookSourceUrl, (runtime) => runtime.info(url))
    const source = store.getSource(bookSourceUrl)
    return ok(toBook(info, source, existing))
  })

  app.post('/reader3/getChapterList', async (req) => {
    const { bookUrl, tocUrl, bookSourceUrl, refresh } = req.body || {}
    const book = bookUrl ? store.getBook(String(bookUrl)) : null
    const target = String(tocUrl || book?.tocUrl || bookUrl || '')
    const origin = String(bookSourceUrl || book?.origin || '')
    if (!target) return fail('缺少目录地址')
    // 请求指定了与书架不同的源（换源试读）：不读、不写原源缓存，
    // 免得别源目录污染原源缓存且无 TTL 不自愈
    const sameOrigin = !book || origin === String(book.origin || '')
    if (!refresh && book && sameOrigin) {
      const cached = store.getChapters(book.bookUrl, book.origin)
      if (cached?.length) {
        const latest = cached.at(-1)?.title || ''
        if (Number(book.totalChapterNum || 0) !== cached.length || (latest && book.latestChapterTitle !== latest)) {
          const saved = store.saveBook({ ...book, totalChapterNum: cached.length, latestChapterTitle: latest })
          notifyBook(req, saved)
        }
        return ok(cached)
      }
    }
    const chapters = await withRuntime(origin, (runtime) => runtime.chapter(target))
    // 卷名/分组信息一并返回，前端据此做缩进
    const list = (Array.isArray(chapters) ? chapters : []).map((chapter, index) => ({
      title: String(chapter?.name ?? `第${index + 1}章`),
      url: String(chapter?.chapterId ?? ''),
      index: Number(chapter?.index ?? index),
      isVolume: Boolean(chapter?.isVolume),
      tag: String(chapter?.tag ?? ''),
    }))
    if (book && list.length && sameOrigin) {
      store.saveChapters(book.bookUrl, book.origin, list)
      const saved = store.saveBook({ ...book, totalChapterNum: list.length, latestChapterTitle: list.at(-1)?.title || book.latestChapterTitle || '' })
      notifyBook(req, saved)
    }
    return ok(list)
  })

  /** 段评 / 本章说：返回段落序号、条数和原始 marker 地址（不含 key；key 只在服务端拼 panelUrl 时后加，见 fetchParagraphPanel） */
  app.post('/reader3/getParagraphComments', async (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    const origin = String(req.body?.bookSourceUrl || book.origin || '')
    const chapters = store.getChapters(book.bookUrl, book.origin)
    const target = String(req.body?.chapterUrl || chapters[Number(req.body?.index) || 0]?.url || '')
    if (!target) return fail('缺少章节地址')
    try {
      const raw = await withCommentRuntime(
        origin, (runtime) => runtime.content(target),
        COMMENT_TIMEOUTS.markersMs, '段评标记获取')
      const parsed = extractDpMarkers(raw, {
        transform: (text) => applyReplaceRules(text, store.listReplaceRules()),
      })
      cacheDpMarkers(book.bookUrl, target, parsed, origin)
      const markers = parsed.map(({ paragraph, count, url }) => ({ paragraph, count, url }))
      const cards = extractCards(raw).map(cacheCardImage).filter(Boolean)
      return ok({ markers, cards })
    } catch (error) {
      return fail(error.message, isDeadlineError(error) ? { code: error.code } : null)
    }
  })

  /** 段评评论地址 / 图片 / 映射：单段面板与批量热评共用（原单段路由内联逻辑上移，行为不变） */
  const commentUrl = (...values) => {
    for (const value of values) {
      const candidate = typeof value === 'string' ? value : value?.Url || value?.url || value?.Src || value?.src
      if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) return candidate
    }
    return ''
  }
  const commentImages = (item) => {
    const out = []
    const add = (value) => {
      if (!value) return
      if (Array.isArray(value)) return value.forEach(add)
      if (typeof value === 'object') {
        const url = commentUrl(value)
        if (url) out.push(url)
        return
      }
      const text = String(value)
      const src = /<img[^>]+src=["']([^"']+)["']/gi
      let match
      while ((match = src.exec(text))) out.push(match[1])
      if (/^https?:\/\//i.test(text)) out.push(text)
    }
    add(item.Images)
    add(item.ImageList)
    add(item.PicList)
    add(item.PicUrls)
    add(item.ImageUrls)
    add(item.Pictures)
    add(item.Attachments)
    add(item.PicUrl)
    add(item.ImageUrl)
    add(item.PictureUrl)
    add(item.Content)
    return [...new Set(out)].slice(0, 6)
  }
  const mapReply = (item) => ({
    id: String(item.Id || item.id || ''),
    user: String(item.UserName || item.userName || '书友'),
    avatar: commentUrl(item.UserHeadIcon, item.HeadIcon, item.Avatar, item.UserAvatar),
    content: String(item.Content || item.content || '').replace(/<img[^>]*>/gi, '').trim(),
    quote: String(item.RefferContent || item.quote || ''),
    agree: Number(item.AgreeAmount || item.agree || 0),
    time: Number(item.CreateTime || item.time || 0),
    floor: Number(item.Floor || item.floor || 0),
    titles: Array.isArray(item.TitleInfoList)
      ? item.TitleInfoList.map((title) => String(title.TitleName || '')).filter(Boolean).slice(0, 3)
      : [],
    // 2.0.19 只增字段（iOS DpReply 同形）：上游没给就 false/''，不猜
    isAuthor: Boolean(item.IsAuthor ?? item.isAuthor ?? item.AuthorFlag ?? item.authorFlag ?? false),
    replyTo: String(item.ReplyToUserName || item.ReplyTo || item.replyTo || item.replyToUser || ''),
    timeText: String(item.CreateTimeText || item.TimeText || item.timeText || ''),
    location: String(item.Location || item.location || item.IpLocation || ''),
    ip: String(item.IpLocation || item.ip || ''),
    images: commentImages(item),
    audio: commentUrl(item.AudioUrl, item.VoiceUrl, item.SoundUrl, item.MediaUrl, item.Audio, item.Voice),
    audioTime: Number(item.AudioTime || item.AudioDuration || item.VoiceTime || item.SoundTime || 0),
  })
  const mapComment = (item) => {
    const content = String(item.Content || item.content || '')
    const nested = item.ReviewList || item.Replies || item.replies || item.Children || item.children
    return {
      id: String(item.Id || item.id || ''),
      user: String(item.UserName || item.userName || '书友'),
      avatar: commentUrl(item.UserHeadIcon, item.HeadIcon, item.Avatar, item.UserAvatar),
      content: content.replace(/<img[^>]*>/gi, '').trim(),
      quote: String(item.RefferContent || item.quote || ''),
      agree: Number(item.AgreeAmount || item.agree || 0),
      disagree: Number(item.OpposeAmount || item.disagree || 0),
      ip: String(item.IpLocation || ''),
      time: Number(item.CreateTime || 0),
      images: commentImages(item),
      audio: commentUrl(item.AudioUrl, item.VoiceUrl, item.SoundUrl, item.MediaUrl, item.Audio, item.Voice),
      audioTime: Number(item.AudioTime || item.AudioDuration || item.VoiceTime || item.SoundTime || 0),
      floor: Number(item.Floor || 0),
      replyCount: Number(item.ReviewCount || item.replyCount || 0),
      titles: Array.isArray(item.TitleInfoList)
        ? item.TitleInfoList.map((title) => String(title.TitleName || '')).filter(Boolean).slice(0, 3)
        : [],
      // 2.0.19 只增字段（iOS DpComment 同形）：作者标记/回复对象/时间文字/
      // 地区/内嵌楼中楼，上游面板给了才有，没给 false/''/[] 不造假
      isAuthor: Boolean(item.IsAuthor ?? item.isAuthor ?? item.AuthorFlag ?? item.authorFlag ?? false),
      replyTo: String(item.ReplyToUserName || item.ReplyTo || item.replyTo || item.replyToUser || ''),
      timeText: String(item.CreateTimeText || item.TimeText || item.timeText || ''),
      location: String(item.Location || item.location || item.IpLocation || ''),
      replies: Array.isArray(nested) ? nested.slice(0, 20).map(mapReply) : [],
    }
  }
  /** 单段段评面板的内部实现：取 markerUrl → 优先书源 qget() 带签名取 /qddp/api →
   * 直接 fetch → qdPanelHtml() 解析 __QD_BOOT__ 兜底。成功返回
   * { comments, total, offset, limit, hasMore, panelUrl, counts }（HTML 兜底时还带 html），
   * 失败返回 { error }，不抛错；调用方按原样 ok()/fail() 返回。
   * 2.0.19：explicitMarkerUrl 供作者说（paragraphId=-10）复用同一通道；
   * includeMeta 时多回 panelSource（api/boot/html），includeAuthorNote 时
   * 多回 authorNote（上游 payload/boot 明确字段提取，无则 null）。
   * 两者默认关，现有面板/热评响应形状不变。
   * 时限：全链总预算 panelMs（调用方批量接口可传更早的 deadlineAt），
   * 每步只用剩余预算；到时返回 { error, code:'COMMENT_TIMEOUT' }，
   * 不伪装真空。qget 至多重试一次（正文会话初始化），不无限重试。 */
  const fetchCommentPanel = async ({ book, origin, target, paragraph, offset, limit, tab, sort, explicitMarkerUrl = '', includeMeta = false, includeAuthorNote = false, deadlineAt = 0 }) => {
    let markerHost = ''
    const panelDeadlineAt = Math.min(
      deadlineAt > 0 ? deadlineAt : Infinity,
      Date.now() + COMMENT_TIMEOUTS.panelMs)
    const budget = () => remainingMs(panelDeadlineAt)
    try {
      let markerUrl = explicitMarkerUrl || dpMarkerCache.get(dpCacheKey(book.bookUrl, target, paragraph, origin))?.url || ''
      if (!markerUrl) {
        const raw = await withCommentRuntime(
          origin, (runtime) => runtime.content(target), budget(), '段评标记获取')
        const parsed = extractDpMarkers(raw, {
          transform: (text) => applyReplaceRules(text, store.listReplaceRules()),
        })
        cacheDpMarkers(book.bookUrl, target, parsed, origin)
        markerUrl = parsed.find((item) => Number(item.paragraph) === paragraph)?.url || ''
      }
      if (!markerUrl) return { error: '这一段没有段评' }
      try {
        markerHost = new URL(markerUrl).host
      } catch {
        /* ignore */
      }
      const source = store.getSource(origin)
      const lineUrl = String(source?._line?.url || '').trim()
      let panelUrl = ''
      try {
        const pageUrl = new URL(markerUrl)
        if (lineUrl) {
          const line = new URL(lineUrl)
          pageUrl.protocol = line.protocol
          pageUrl.host = line.host
        }
        // panelUrl 会下发前端并拼进 dpPage 地址进日志，绝不能带密钥：
        // 删掉 marker 自带的 k，密钥由 dpPage 在服务端按书源补上。
        pageUrl.searchParams.delete('k')
        panelUrl = pageUrl.toString()
      } catch {
        panelUrl = ''
      }
      const apiUrl = new URL(markerUrl)
      apiUrl.pathname = apiUrl.pathname.replace(/\/qddp\/?$/, '/qddp/api')
      apiUrl.searchParams.set('tab', tab)
      apiUrl.searchParams.set('pg', String(Math.floor(offset / limit) + 1))
      apiUrl.searchParams.set('pz', String(limit))
      apiUrl.searchParams.set('offset', String(offset))
      if (sort === 'new') apiUrl.searchParams.set('sort', '0')
      else if (sort === 'hot') apiUrl.searchParams.set('sort', '1')
      // 起点类书源的 /qddp/api 需要 k/did/ts/sign 签名；直接 fetch 会 401。
      // 优先调用书源自己的 qget()，由书源运行时带上密钥、设备指纹、Cookie 和签名。
      let payload = null
      let qgetError = ''
      let directError = ''
      try {
        const signed = await withCommentRuntime(origin, async (runtime) => {
          if (typeof runtime.window?.qget !== 'function') return null
          const request = () => runtime.window.qget(apiUrl.toString())
          const finish = (result) => {
            if (result?.statusCode && Number(result.statusCode) >= 400) {
              throw new Error(`HTTP ${result.statusCode}`)
            }
            return result?.data ?? null
          }
          try {
            return finish(await request())
          } catch {
            // 仅首次失败时再初始化一次正文会话，避免每次段评都多等一次正文请求
            try {
              await runtime.content(target)
            } catch {
              /* 正文失败不阻塞评论重试 */
            }
            return finish(await request())
          }
        }, budget(), '段评接口请求')
        if (signed) payload = JSON.parse(String(signed))
      } catch (error) {
        qgetError = error.message
      }
      if (!payload) {
        try {
          const origins = dpOriginsOf(store.listSources())
          const response = await safeFetch(apiUrl, {
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
              referer: `${origin}/`,
              accept: 'application/json, text/plain, */*',
            },
            knownOrigins: origins.known,
            trustedOrigins: origins.trusted,
            maxBytes: 5 * 1024 * 1024,
            timeoutMs: budget(),
          })
          if (response.ok) payload = JSON.parse(response.buffer.toString('utf8'))
          else directError = `直连 HTTP ${response.status}`
        } catch (error) {
          directError = `直连失败：${error.message}`
          /* 下面统一走 HTML 面板兜底 */
        }
      }
      if (!payload) {
        // 有些段落的 /qddp/api 仍会 401，但书源自己的面板 HTML 能正常出数据。
        // 用书源的 qdPanelHtml() 取整页面板，前端用 iframe 显示，保证评论可见。
        let panelError = ''
        try {
          const panelHtml = await withCommentRuntime(origin, async (runtime) => {
            if (typeof runtime.window?.qdPanelHtml !== 'function') return ''
            return String((await runtime.window.qdPanelHtml(markerUrl)) || '')
          }, budget(), '段评面板获取')
          if (panelHtml && panelHtml.includes('__QD_BOOT__')) {
            try {
              const bootStart = panelHtml.indexOf('window.__QD_BOOT__=')
              const bootEnd = bootStart >= 0 ? panelHtml.indexOf(';window.', bootStart) : -1
              const bootText = bootStart >= 0 && bootEnd > bootStart ? panelHtml.slice(bootStart + 'window.__QD_BOOT__='.length, bootEnd) : ''
              const boot = bootText ? JSON.parse(bootText) : null
              const raw = boot?.page?.Data?.DataList || boot?.page?.data || []
              const total = Number(boot?.counts?.all || boot?.page?.total || raw.length || 0)
              const comments = raw.slice(0, limit).map(mapComment)
              const detailed = includeAuthorNote
                ? extractAuthorNoteDetailed({ boot, data: boot?.page?.Data, fallbackUser: book.author || '' })
                : null
              const authorNote = detailed?.note || null
              if (comments.length || authorNote) {
                return {
                  comments, total, offset: 0, limit, hasMore: false, panelUrl,
                  counts: { all: total, img: 0, audio: 0 },
                  ...(includeMeta ? { panelSource: 'boot' } : {}),
                  ...(includeAuthorNote ? { authorNote, authorNoteDiag: detailed } : {}),
                }
              }
            } catch {
              /* 解析失败再退回 HTML */
            }
            return {
              html: panelHtml.slice(0, 1024 * 1024), comments: [], total: 0, offset: 0, limit, hasMore: false, panelUrl,
              ...(includeMeta ? { panelSource: 'html' } : {}),
              ...(includeAuthorNote
                ? { authorNote: null, authorNoteDiag: { note: null, source: null, path: null, attempts: [{ route: 'panel-boot', ok: false, reason: 'html-only-no-parsed-boot' }], shape: { htmlLength: panelHtml.length } } }
                : {}),
            }
          }
        } catch (error) {
          panelError = error.message
        }
        // 失败语义如实报：哪一路失败写哪一路，不再一律冒充 401。
        const reasons = [
          qgetError ? `qget：${qgetError}` : '',
          directError,
          panelError ? `面板：${panelError}` : '',
        ].filter(Boolean).join('；')
        const timedOut = budget() <= 0
        return {
          error: `段评接口请求失败${markerHost ? `（${markerHost}）` : ''}${reasons ? `：${reasons}` : ''}`,
          ...(timedOut ? { code: 'COMMENT_TIMEOUT' } : {}),
          ...(includeAuthorNote
            ? { authorNoteDiag: { note: null, source: null, path: null, attempts: [{ route: 'panel-api', ok: false, reason: qgetError ? 'qget-failed' : 'api-and-boot-unavailable' }], shape: null } }
            : {}),
        }
      }
      const data = payload?.Data || payload?.data || {}
      const detailed = includeAuthorNote
        ? extractAuthorNoteDetailed({ data, payload, fallbackUser: book.author || '' })
        : null
      const list = data.DataList || data.data || data.list || []
      const total = Number(data.TotalCount || data.total || list.length)
      const comments = list.slice(0, limit).map(mapComment)
      return {
        comments,
        total,
        offset,
        limit,
        hasMore: offset + comments.length < total,
        panelUrl,
        counts: data.Counts || data.counts || payload.Counts || payload.counts || { all: total, img: 0, audio: 0 },
        ...(includeMeta ? { panelSource: 'api' } : {}),
        ...(includeAuthorNote ? { authorNote: detailed.note, authorNoteDiag: detailed } : {}),
      }
    } catch (error) {
      return {
        error: `段评接口请求失败：${error.message}${error.cause?.code ? `（${error.cause.code}）` : ''}${markerHost ? ` ${markerHost}` : ''}`,
        ...(isDeadlineError(error) ? { code: error.code } : {}),
      }
    }
  }

  const fetchParagraphPanel = (args) => fetchCommentPanel(args)

  /** 取某一段的段评面板；由服务端代理评论地址，不把带 key 的地址发给前端 */
  app.post('/reader3/getParagraphCommentPanel', async (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    const origin = String(req.body?.bookSourceUrl || book.origin || '')
    const chapters = store.getChapters(book.bookUrl, book.origin)
    const target = String(req.body?.chapterUrl || chapters[Number(req.body?.index) || 0]?.url || '')
    if (!target) return fail('缺少章节地址')
    const paragraph = Number(req.body?.paragraph)
    const offset = Math.max(0, Number(req.body?.offset) || 0)
    const limit = Math.max(1, Math.min(20, Number(req.body?.limit) || 10))
    const tab = ['all', 'img', 'audio'].includes(String(req.body?.tab)) ? String(req.body.tab) : 'all'
    const result = await fetchParagraphPanel({ book, origin, target, paragraph, offset, limit, tab, sort: req.body?.sort })
    if (result.error) return fail(result.error, result.code ? { code: result.code } : null)
    return ok(result)
  })

  /** 整章热评批量：一次返回各段热评首条，供阅读器原子组装当前章，不再每段发一个请求。
   * 请求体 { bookUrl, index, chapterUrl?, paragraphs: [段号], limit?（默认 1，最大 3）, sort?（默认 hot） }。
   * marker 先查服务端段评地址缓存，缺失的段只拉一次正文补齐全部 marker，不逐段拉正文；
   * 各段并行拉取（并发上限 8），单段失败只进 failedParagraphs，不拖垮整批。
   * discussions 每一项为 { marker: { paragraph, count }, comments }（与 iOS ParagraphDiscussion 同形），
   * count 取该段面板 total，拿不到填 comments 长度（至少 1）。 */
  app.post('/reader3/getChapterHotComments', async (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    const origin = String(req.body?.bookSourceUrl || book.origin || '')
    const chapters = store.getChapters(book.bookUrl, book.origin)
    const target = String(req.body?.chapterUrl || chapters[Number(req.body?.index) || 0]?.url || '')
    if (!target) return fail('缺少章节地址')
    const paragraphs = [...new Set(
      (Array.isArray(req.body?.paragraphs) ? req.body.paragraphs : [])
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value >= 0),
    )].sort((a, b) => a - b)
    if (!paragraphs.length) return fail('缺少段落列表')
    const limit = Math.max(1, Math.min(3, Number(req.body?.limit) || 1))
    const sort = req.body?.sort === 'new' ? 'new' : 'hot'
    // 整批总时限：慢上游到时未拉到的段进 failedParagraphs 明说，
    // 不整批挂住、不把没拉到伪装成真空（discussions 缺段+partial）。
    const deadlineAt = Date.now() + COMMENT_TIMEOUTS.hotBatchMs
    let markerByParagraph = new Map(paragraphs.map((paragraph) => [
      paragraph,
      dpMarkerCache.get(dpCacheKey(book.bookUrl, target, paragraph, origin))?.url || '',
    ]))
    if (paragraphs.some((paragraph) => !markerByParagraph.get(paragraph))) {
      try {
        const raw = await withCommentRuntime(
          origin, (runtime) => runtime.content(target),
          Math.min(COMMENT_TIMEOUTS.markersMs, remainingMs(deadlineAt)), '段评标记获取')
        const parsed = extractDpMarkers(raw, {
          transform: (text) => applyReplaceRules(text, store.listReplaceRules()),
        })
        cacheDpMarkers(book.bookUrl, target, parsed, origin)
        markerByParagraph = new Map(paragraphs.map((paragraph) => [
          paragraph,
          dpMarkerCache.get(dpCacheKey(book.bookUrl, target, paragraph, origin))?.url || '',
        ]))
      } catch {
        /* 正文拉取失败：有缓存地址的段照常拉热评，其余段进 failedParagraphs */
      }
    }
    const discussions = []
    const failedParagraphs = []
    const CONCURRENCY = 8
    for (let start = 0; start < paragraphs.length; start += CONCURRENCY) {
      const batch = paragraphs.slice(start, start + CONCURRENCY)
      const results = await Promise.all(batch.map(async (paragraph) => {
        if (!markerByParagraph.get(paragraph)) return { paragraph, error: '这一段没有段评' }
        return { paragraph, ...(await fetchParagraphPanel({ book, origin, target, paragraph, offset: 0, limit, tab: 'all', sort, deadlineAt })) }
      }))
      for (const result of results) {
        if (result.error) { failedParagraphs.push(result.paragraph); continue }
        if (result.html && !result.comments?.length) { failedParagraphs.push(result.paragraph); continue }
        if (!result.comments?.length) continue
        const count = Math.max(1, Number(result.total) || result.comments.length)
        discussions.push({ marker: { paragraph: result.paragraph, count }, comments: result.comments })
      }
    }
    discussions.sort((a, b) => a.marker.paragraph - b.marker.paragraph)
    failedParagraphs.sort((a, b) => a - b)
    return ok({
      discussions, failedParagraphs, totalParagraphs: paragraphs.length,
      partial: failedParagraphs.length > 0,
    })
  })

  /** 2.0.19 本章说/作者说共用：拉一次正文解析全部 marker 与卡片（同 getParagraphComments 口径）。 */
  const resolveChapterCommentBase = async ({ book, origin, target, deadlineAt = 0 }) => {
    const raw = await withCommentRuntime(
      origin, (runtime) => runtime.content(target),
      Math.min(COMMENT_TIMEOUTS.markersMs,
        deadlineAt > 0 ? remainingMs(deadlineAt) : COMMENT_TIMEOUTS.markersMs),
      '段评标记获取')
    const markers = extractDpMarkers(raw, {
      transform: (text) => applyReplaceRules(text, store.listReplaceRules()),
    })
    cacheDpMarkers(book.bookUrl, target, markers, origin)
    return { markers, cards: extractCards(raw) }
  }
  /** 图片卡路：alt/title 明说作者说的卡 → 作者说（图经代理）；无图不回空壳。 */
  const authorNoteFromCard = (book, cards) => {
    const card = authorNoteCard(cards)
    if (!card) return null
    const proxied = cacheCardImage(card)
    if (!proxied?.src) return null
    return { text: '', time: 0, timeText: '', images: [proxied.src], user: book.author || '', avatar: '' }
  }
  const commentChapterOf = (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? ''))
    if (!book) return { error: '书籍不存在' }
    const origin = String(req.body?.bookSourceUrl || book.origin || '')
    const chapters = store.getChapters(book.bookUrl, book.origin)
    const target = String(req.body?.chapterUrl || (chapters || [])[Number(req.body?.index) || 0]?.url || '')
    if (!target) return { error: '缺少章节地址' }
    return { book, origin, target }
  }

  /** 2.0.19 本章说独立分页：上游无整章接口（见 chapter-comments.js 证据），
   * 服务端逐段走面板通道（qget 签名 → 直连 → __QD_BOOT__）合并真分页，
   * 一次请求替代客户端逐段拆分。请求 { bookUrl, index, chapterUrl?,
   * bookSourceUrl?, page=1, pageSize=20（≤20，兼容 limit/offset）, sort=hot|new|default, tab }。
   * 返回与 iOS ChapterCommentsPage 同形 { comments, total, page, hasMore,
   * isEnd, cursor }，另加 pageSize/offset/limit/counts/failedParagraphs/
   * totalParagraphs/sort/tab；每条 comment 带 paragraph（楼中楼入参）。
   * total 为各段 marker 条数与面板 total 取大汇总（tab 非 all 时只汇总面板
   * total）；单段失败进 failedParagraphs 不拖垮整页，hasMore 仍按 total，
   * 客户端不得把有失败段的页当定稿。鉴权同其它 /reader3 接口（NEED_LOGIN）。 */
  app.post('/reader3/getChapterComments', async (req) => {
    const { book, origin, target, error } = commentChapterOf(req)
    if (error) return fail(error)
    const { page, pageSize, sort, tab } = parseCommentPage(req.body || {})
    // 整页总时限：到时未拉到的段进 failedParagraphs + partial，
    // 不整页挂住、不把失败伪装成真空（total 仍按 marker 条数）。
    const deadlineAt = Date.now() + COMMENT_TIMEOUTS.chapterMs
    let markers
    let cards
    try {
      ;({ markers, cards } = await resolveChapterCommentBase({ book, origin, target, deadlineAt }))
    } catch (err) {
      return fail(err.message, isDeadlineError(err) ? { code: err.code } : null)
    }
    const usable = markers.filter((marker) => marker.url)
    if (!usable.length) {
      const cardNote = authorNoteFromCard(book, cards)
      return ok({
        comments: [], total: 0, page, pageSize, offset: (page - 1) * pageSize, limit: pageSize,
        hasMore: false, isEnd: true, cursor: null,
        counts: { all: 0, img: 0, audio: 0 }, failedParagraphs: [], totalParagraphs: 0, sort, tab,
        authorNote: cardNote, authorNoteSource: cardNote ? 'image-card' : null,
      })
    }
    // 全局第 page 页最坏情况全来自同一段：每段需取前 page*pageSize 条
    // （面板单次 ≤20，逐段分片续拉；boot/html 兜底只有首屏，取一次即停）。
    const needed = page * pageSize
    const groups = []
    const failedParagraphs = []
    let panelAuthorNote = null
    let panelAuthorNoteDiag = null
    let total = 0
    const counts = { all: 0, img: 0, audio: 0 }
    const CONCURRENCY = 8
    for (let start = 0; start < usable.length; start += CONCURRENCY) {
      const batch = usable.slice(start, start + CONCURRENCY)
      const results = await Promise.all(batch.map(async (marker) => {
        const paragraph = Number(marker.paragraph)
        const want = Math.min(needed, Number(marker.count) > 0 ? Number(marker.count) : needed)
        const comments = []
        let panelTotal = 0
        let panelCounts = null
        let failed = false
        let offset = 0
        while (offset < want) {
          const limit = Math.min(20, want - offset)
          const result = await fetchCommentPanel({
            book, origin, target, paragraph, offset, limit, tab,
            sort: sort === 'default' ? undefined : sort,
            explicitMarkerUrl: marker.url, includeMeta: true, includeAuthorNote: true,
            deadlineAt,
          })
          if (result.error || (result.html && !result.comments?.length)) { failed = true; break }
          if (!panelAuthorNote && result.authorNote) {
            panelAuthorNote = result.authorNote
            panelAuthorNoteDiag = result.authorNoteDiag || null
          } else if (!panelAuthorNoteDiag && result.authorNoteDiag) {
            panelAuthorNoteDiag = result.authorNoteDiag
          }
          panelTotal = Math.max(panelTotal, Number(result.total) || 0)
          if (!panelCounts && result.counts) panelCounts = result.counts
          comments.push(...(result.comments || []).map((comment) => ({ ...comment, paragraph })))
          offset += (result.comments || []).length
          if (!result.comments?.length || !result.hasMore) break
          if (result.panelSource !== 'api') break
        }
        return { paragraph, markerCount: Number(marker.count) || 0, comments, panelTotal, panelCounts, failed }
      }))
      for (const result of results) {
        if (result.failed) failedParagraphs.push(result.paragraph)
        groups.push({ paragraph: result.paragraph, comments: result.comments })
        total += tab === 'all'
          ? Math.max(result.markerCount, result.panelTotal)
          : result.panelTotal
        if (result.panelCounts) {
          counts.all += Number(result.panelCounts.all ?? result.panelCounts.All ?? 0) || 0
          counts.img += Number(result.panelCounts.img ?? result.panelCounts.Img ?? 0) || 0
          counts.audio += Number(result.panelCounts.audio ?? result.panelCounts.Audio ?? 0) || 0
        }
      }
    }
    failedParagraphs.sort((a, b) => a - b)
    const merged = mergeChapterComments(groups, { page, pageSize, sort, total })
    const cardNote = panelAuthorNote ? null : authorNoteFromCard(book, cards)
    const authorNote = panelAuthorNote || cardNote
    const authorNoteSource = panelAuthorNote
      ? panelAuthorNoteDiag?.source || 'panel-field'
      : cardNote
        ? 'image-card'
        : null
    logAuthorNoteDiag({
      endpoint: 'getChapterComments',
      level: 'info', // 本章说无作者说是常态：info 留痕定位，不刷 warn
      ok: Boolean(authorNote),
      source: authorNoteSource,
      path: panelAuthorNoteDiag?.path || null,
      attempts: [
        ...(panelAuthorNoteDiag?.attempts || []),
        { route: 'image-card', ok: Boolean(cardNote) },
      ],
      shape: authorNote ? undefined : panelAuthorNoteDiag?.shape || null,
      comments: merged.comments.length,
      total: merged.total,
      failedParagraphs,
    })
    return ok({
      ...merged,
      counts: { ...counts, all: Math.max(counts.all, merged.total) },
      failedParagraphs,
      partial: failedParagraphs.length > 0,
      totalParagraphs: usable.length,
      sort,
      tab,
      authorNote,
      authorNoteSource,
    })
  })

  /** 2.0.19 作者说 + 作者说评论独立分页；真书源兜底（未验证字段时）：
   * 评论走起点系特殊段 paragraphId=-10（后端段号 -11），-10 无评论/
   * 无正文/面板失败时再试 -11（段号 -12），命中才用、都不命中回 -10
   * 的结果或错误；作者说正文多路提取（面板明确字段深搜/标记对象 →
   * 正文 alt 明说作者说的图片卡），都没有则 authorNote=null 如实返回，
   * 不拿普通评论冒充。每次结果写结构化 [author-note] 日志（脱敏形状
   * 摘要，见 chapter-comments.js），自检端点可看最近诊断。
   * 请求 { bookUrl, index, chapterUrl?, bookSourceUrl?, page=1,
   * pageSize=20（≤20，兼容 limit/offset）, sort=hot|new|default, tab }。
   * 返回 ChapterCommentsPage 同形 + { authorNote, authorNoteSource,
   * paragraph, paragraphId, sort, tab }（只增字段）；每条 comment 带
   * paragraph，楼中楼走 getCommentReplies(paragraph, rootReviewId)。
   * 上游面板失败（401 等）按面板口径 fail，不回恒空成功。 */
  app.post('/reader3/getAuthorNoteComments', async (req) => {
    const { book, origin, target, error } = commentChapterOf(req)
    if (error) return fail(error)
    const { page, pageSize, offset, sort, tab } = parseCommentPage(req.body || {})
    const deadlineAt = Date.now() + COMMENT_TIMEOUTS.authorMs
    let markers
    let cards
    try {
      ;({ markers, cards } = await resolveChapterCommentBase({ book, origin, target, deadlineAt }))
    } catch (err) {
      return fail(err.message, isDeadlineError(err) ? { code: err.code } : null)
    }
    let cardNoteCache
    const cardNoteOf = () => {
      if (cardNoteCache === undefined) cardNoteCache = authorNoteFromCard(book, cards)
      return cardNoteCache
    }
    const base = markers.find((marker) => marker.url)
    if (!base) {
      logAuthorNoteDiag({
        endpoint: 'getAuthorNoteComments', ok: Boolean(cardNoteOf()),
        source: cardNoteOf() ? 'image-card' : null, paragraphIdsTried: [],
        attempts: [{ route: 'image-card', ok: Boolean(cardNoteOf()) }],
        reason: 'no-marker-in-chapter',
      })
      if (!cardNoteOf()) return fail('这一章没有段评，无法定位作者说')
      return ok({
        comments: [], total: 0, page, pageSize, offset, limit: pageSize,
        hasMore: false, isEnd: true, cursor: null,
        authorNote: cardNoteOf(), authorNoteSource: 'image-card',
        paragraph: AUTHOR_PARAGRAPH, paragraphId: AUTHOR_PARAGRAPH_ID, sort, tab,
      })
    }
    let markerHost = ''
    try {
      markerHost = new URL(base.url).host
    } catch {
      return fail('段评地址无效，无法定位作者说')
    }
    const attempts = []
    const paragraphIdsTried = []
    let chosen = null
    let firstFailure = null
    for (const paragraphId of AUTHOR_PARAGRAPH_IDS) {
      paragraphIdsTried.push(paragraphId)
      const result = await fetchCommentPanel({
        book, origin, target, paragraph: paragraphId - 1, offset, limit: pageSize, tab,
        sort: sort === 'default' ? undefined : sort,
        explicitMarkerUrl: withParagraphId(base.url, paragraphId),
        includeMeta: true, includeAuthorNote: true, deadlineAt,
      })
      const htmlOnly = Boolean(result.html && !result.comments?.length && !result.authorNote)
      const empty = !result.error && !htmlOnly && !result.comments?.length &&
        !result.authorNote && !(Number(result.total) > 0)
      attempts.push({
        route: `paragraph:${paragraphId}`,
        ok: !result.error && !htmlOnly && !empty,
        panelSource: result.panelSource || null,
        comments: result.comments?.length || 0,
        total: Number(result.total) || 0,
        ...(result.error ? { reason: 'panel-error' } : htmlOnly ? { reason: 'html-only' } : empty ? { reason: 'empty' } : {}),
        panelAttempts: result.authorNoteDiag?.attempts || [],
      })
      if (result.error || htmlOnly) {
        if (!firstFailure) {
          firstFailure = {
            error: result.error || '作者说评论面板只有网页，未解析出评论',
            code: result.code || null,
            diag: result.authorNoteDiag || null,
          }
        }
        continue
      }
      if (empty) {
        // 全空时保留 -10 口径；只有 -11 真有内容才切过去
        if (!chosen) chosen = { result, paragraphId }
        if (paragraphId !== AUTHOR_PARAGRAPH_IDS[AUTHOR_PARAGRAPH_IDS.length - 1]) continue
        break
      }
      chosen = { result, paragraphId }
      break
    }
    if (!chosen) {
      logAuthorNoteDiag({
        endpoint: 'getAuthorNoteComments', ok: Boolean(cardNoteOf()),
        source: cardNoteOf() ? 'image-card' : null, host: markerHost,
        paragraphIdsTried, attempts,
        shape: firstFailure?.diag?.shape || null,
        reason: 'all-paragraph-panels-failed',
      })
      if (cardNoteOf()) {
        return ok({
          comments: [], total: 0, page, pageSize, offset, limit: pageSize,
          hasMore: false, isEnd: true, cursor: null,
          authorNote: cardNoteOf(), authorNoteSource: 'image-card',
          paragraph: AUTHOR_PARAGRAPH, paragraphId: AUTHOR_PARAGRAPH_ID, sort, tab,
        })
      }
      return fail(firstFailure?.error || '作者说评论加载失败',
        firstFailure?.code ? { code: firstFailure.code } : null)
    }
    const { result, paragraphId } = chosen
    const paragraph = paragraphId - 1
    const comments = (result.comments || []).map((comment) => ({ ...comment, paragraph }))
    const total = Math.max(Number(result.total) || 0, offset + comments.length)
    // boot 兜底只有首屏：hasMore 如实 false，total 仍为上游总数
    const hasMore = result.panelSource === 'api' ? offset + comments.length < total : false
    const authorNote = result.authorNote || cardNoteOf()
    const authorNoteSource = result.authorNote
      ? result.authorNoteDiag?.source || 'panel-field'
      : cardNoteOf()
        ? 'image-card'
        : null
    logAuthorNoteDiag({
      endpoint: 'getAuthorNoteComments',
      ok: Boolean(authorNote),
      source: authorNoteSource,
      path: result.authorNoteDiag?.path || null,
      host: markerHost,
      panelSource: result.panelSource || null,
      paragraphIdsTried,
      paragraphId,
      attempts: [...attempts, { route: 'image-card', ok: Boolean(cardNoteOf()) }],
      shape: authorNote ? undefined : result.authorNoteDiag?.shape || null,
      comments: comments.length,
      total,
    })
    return ok({
      comments,
      total,
      page,
      pageSize,
      offset,
      limit: pageSize,
      hasMore,
      isEnd: !hasMore,
      cursor: null,
      counts: result.counts || { all: total, img: 0, audio: 0 },
      authorNote,
      authorNoteSource,
      paragraph,
      paragraphId,
      sort,
      tab,
    })
  })

  /** 作者说提取自检（发布后真书源验证入口）：合成样本跑全部提取路 +
   * 最近真实请求的脱敏诊断。鉴权同其它 /reader3（NEED_LOGIN），
   * 不返回正文/密钥/签名。GET/POST 均可。 */
  const selfCheckAuthorNote = async () => ok({
    ...runAuthorNoteSelfCheck(),
    // 只回本人最近诊断，不串看其他用户的请求元数据
    recent: authorNoteDiags
      .filter((entry) => entry.userId === currentUserId())
      .map(({ userId: _userId, ...entry }) => entry)
      .reverse(),
  })
  app.get('/reader3/selfCheckAuthorNote', selfCheckAuthorNote)
  app.post('/reader3/selfCheckAuthorNote', selfCheckAuthorNote)

  app.post('/reader3/getCommentReplies', async (req) => {
    const book = store.getBook(String(req.body?.bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    const origin = String(req.body?.bookSourceUrl || book.origin || '')
    const target = String(req.body?.chapterUrl || store.getChapters(book.bookUrl, book.origin)[Number(req.body?.index) || 0]?.url || '')
    const paragraph = Number(req.body?.paragraph)
    const rootReviewId = String(req.body?.rootReviewId || '')
    if (!target || !rootReviewId) return fail('缺少回复参数')
    const deadlineAt = Date.now() + COMMENT_TIMEOUTS.repliesMs
    try {
      let markerUrl = dpMarkerCache.get(dpCacheKey(book.bookUrl, target, paragraph, origin))?.url || ''
      if (!markerUrl) {
        const raw = await withCommentRuntime(
          origin, (runtime) => runtime.content(target),
          Math.min(COMMENT_TIMEOUTS.markersMs, remainingMs(deadlineAt)), '段评标记获取')
        const parsed = extractDpMarkers(raw, { transform: (text) => applyReplaceRules(text, store.listReplaceRules()) })
        cacheDpMarkers(book.bookUrl, target, parsed, origin)
        markerUrl = parsed.find((item) => Number(item.paragraph) === paragraph)?.url || ''
        // 2.0.19：作者说段号 -11（paragraphId=-10）正文里没有对应 marker，
        // 任取一段 marker 只借 bookId/chapterId/origin 拼 review 地址
        if (!markerUrl && paragraph < -1) markerUrl = parsed.find((item) => item.url)?.url || ''
      }
      if (!markerUrl) return fail('这一段没有段评')
      const page = new URL(markerUrl)
      const bookId = page.searchParams.get('bookId')
      const chapterId = page.searchParams.get('chapterId')
      if (!bookId || !chapterId) return fail('缺少章节标识')
      const url = new URL(`/book/${bookId}/chapter/${chapterId}/comments/review`, page.origin)
      url.searchParams.set('paragraphId', String(paragraph + 1))
      url.searchParams.set('rootReviewId', rootReviewId)
      url.searchParams.set('pg', String(Math.max(1, Number(req.body?.page) || 1)))
      url.searchParams.set('pz', String(Math.max(1, Math.min(20, Number(req.body?.limit) || 6))))
      const source = store.getSource(origin)
      const key = String(source?._runtime?.key || '')
      if (key) url.searchParams.set('k', key)
      const signed = await withCommentRuntime(origin, (runtime) => {
        if (typeof runtime.window?.qget !== 'function') {
          throw new Error('书源不支持段评回复（无 qget）')
        }
        return runtime.window.qget(url.toString())
      }, remainingMs(deadlineAt), '回复加载')
      if (signed?.statusCode >= 400) throw new Error(`HTTP ${signed.statusCode}`)
      const payload = JSON.parse(String(signed?.data || '{}'))
      const data = payload?.Data || payload?.data || {}
      const list = data.DataList || data.data || []
      const total = Number(data.TotalCount || data.total || list.length)
      const replies = list.map(mapReply)
      return ok({ replies, total, hasMore: Number(req.body?.page || 1) * Number(req.body?.limit || 6) < total })
    } catch (error) {
      return fail(`回复加载失败：${error.message}`,
        isDeadlineError(error) ? { code: error.code } : null)
    }
  })

  /** 段评网页代理：上游页面经本站转发，但响应带 CSP sandbox 关进不透明源，
   *  脚本摸不到本站登录态（见 DP_RESPONSE_HEADERS）；必须登录，origin 先校验。 */
  app.get('/reader3/dpPage', async (req, reply) => {
    const sourceUrl = String(req.query?.url || '')
    if (!/^https?:\/\//i.test(sourceUrl)) return reply.code(400).send('缺少段评页面地址')
    try {
      const origins = dpOriginsOf(store.listSources())
      const target = new URL(sourceUrl)
      await assertDpTarget(target, origins)
      // 密钥只在服务端补：前端拿到的 panelUrl 不带 k，日志里也没有
      if (target.pathname.startsWith('/qddp') && !target.searchParams.has('k')) {
        const owner = store.listSources().find((source) =>
          [source.bookSourceUrl, source._line?.url, ...sourceLinesOf(source).map((line) => line.url)]
            .some((value) => originOf(value) === target.origin),
        )
        const key = String(owner?._runtime?.key || '')
        if (key) target.searchParams.set('k', key)
      }
      const response = await fetchDp(target, {
        origins,
        maxBytes: 5 * 1024 * 1024,
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
          referer: target.origin + '/',
          accept: 'text/html,application/xhtml+xml',
        },
      })
      if (!response.ok) return reply.code(response.status).send('段评页面加载失败')
      const origin = response.finalUrl.origin
      const prefix = `/reader3/dp/${signDpToken(origin, req.userId ?? 1)}`
      let html = response.buffer.toString('utf8')
      const theme = String(req.query?.theme || 'light') === 'dark' ? 'dark' : 'light'
      const bg = /^(?:#[0-9a-f]{3,8}|rgba?\([^)]*\))$/i.test(String(req.query?.bg || '')) ? String(req.query.bg) : '#e9dfc7'
      const inject = `<style>body{--bg:${bg} !important;background:${bg} !important;}</style><script>(function(){var t=${JSON.stringify(theme)};try{localStorage.setItem('qd_theme',t);}catch(e){}function apply(){document.body.classList.toggle('dark',t==='dark');var b=document.getElementById('btnTheme');if(b)b.textContent=t==='dark'?'☾':'☀';}if(document.body)apply();else document.addEventListener('DOMContentLoaded',apply);})();</script>`
      html = html.replace('</head>', `${inject}</head>`)
      for (const part of ['/qddp/', '/book/', '/img?', '/media?', '/static/']) {
        html = html.split(part).join(prefix + part)
      }
      html = html.split(origin).join(prefix)
      return applyDpHeaders(reply).type('text/html; charset=utf-8').send(html)
    } catch (error) {
      const status = error.message === '不允许的地址' ? 403 : 502
      return reply.code(status).send(status === 403 ? error.message : `段评页面加载失败：${error.message}`)
    }
  })

  app.get('/reader3/dp/*', async (req, reply) => {
    const wildcard = String(req.params['*'] || '')
    const slash = wildcard.indexOf('/')
    if (slash <= 0) return reply.code(400).send('无效代理地址')
    const origin = verifyDpToken(wildcard.slice(0, slash), req.userId ?? 1)
    if (!origin) return reply.code(403).send('代理地址无效或已过期，请重新打开段评')
    const rest = wildcard.slice(slash)
    if (!DP_ALLOWED_PATH.test(rest)) return reply.code(403).send('不允许的代理路径')
    const query = String(req.raw.url || '').includes('?') ? String(req.raw.url).slice(String(req.raw.url).indexOf('?')) : ''
    try {
      const origins = dpOriginsOf(store.listSources())
      const response = await fetchDp(new URL(rest + query, origin), {
        origins,
        maxBytes: 32 * 1024 * 1024,
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
          referer: origin + '/',
          accept: req.headers?.accept || '*/*',
        },
      })
      return applyDpHeaders(reply).code(response.status).type(response.contentType).send(response.buffer)
    } catch (error) {
      const status = error.message === '不允许的地址' ? 403 : 502
      return reply.code(status).send(status === 403 ? error.message : `代理失败：${error.message}`)
    }
  })

  app.post('/reader3/getBookContent', async (req) => {
    const { bookUrl, chapterUrl, bookSourceUrl, index } = req.body || {}
    const book = bookUrl ? store.getBook(String(bookUrl)) : null
    // Local books (TXT / EPUB) carry their text in the chapter table. Detect them
    // by the presence of that table rather than by URL scheme: a WebView source
    // may legitimately use a local:// book URL of its own.
    if (book) {
      const stored = store.getChapters(`${book.bookUrl}#content`, book.origin)
      if (Array.isArray(stored) && stored.length) {
        const chapter = stored.find((item) => item.index === Number(index))
        return chapter ? ok(applyReplaceRules(cleanText(chapter.content, { dropImages: true }), store.listReplaceRules())) : fail('本地章节不存在')
      }
    }
    const origin = String(bookSourceUrl || book?.origin || '')
    // 换源试读（origin 与书架源不同）：章节地址与正文缓存都按原源存，
    // 不能拿来给别源用、也不能把别源正文写进原源缓存
    const sameOrigin = !book || origin === String(book.origin || '')
    let target = String(chapterUrl || '')
    if (!target && book && sameOrigin) {
      const cached = store.getChapters(book.bookUrl, book.origin)
      const chapter = cached?.find((item) => item.index === Number(index))
      target = chapter?.url || ''
    }
    if (!target) return fail('缺少章节地址')
    // Cached text is served as-is: caching exists so a book stays readable offline.
    if (!req.body?.refresh && book && sameOrigin) {
      const cached = store.getChapterText(cacheKey(book), target)
      if (cached) return ok(applyReplaceRules(cleanText(cached, { dropImages: true }), store.listReplaceRules()))
    }
    const content = await withRuntime(origin, (runtime) => runtime.content(target))
    const text = applyReplaceRules(cleanText(content, { dropImages: true }), store.listReplaceRules())
    if (book && text && sameOrigin) store.saveChapterText(cacheKey(book), book.origin, target, text)
    return ok(text)
  })

  /** Pre-cache the first N chapters so the book can be read offline. */
  app.post('/reader3/cacheBook', async (req) => {
    const { bookUrl, count = 20, refresh, start = 0 } = req.body || {}
    const book = store.getBook(String(bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    let chapters = store.getChapters(book.bookUrl, book.origin) || []
    if (!chapters.length) {
      // 缓存被清空过：重新抓一次目录，再继续缓存
      const fetched = await withRuntime(book.origin, (runtime) => runtime.chapter(book.tocUrl || book.bookUrl))
      chapters = (Array.isArray(fetched) ? fetched : []).map((chapter, index) => ({
        title: String(chapter?.name ?? `第${index + 1}章`),
        url: String(chapter?.chapterId ?? ''),
        index: Number(chapter?.index ?? index),
      }))
      if (!chapters.length) return fail('取不到目录')
      store.saveChapters(book.bookUrl, book.origin, chapters)
    }
    const from = Math.max(0, Math.min(Number(start) || 0, Math.max(0, chapters.length - 1)))
    const limit = Math.max(1, Number(count) || 20)
    const to = Math.min(from + limit, chapters.length)
    let cached = 0
    for (let index = from; index < to; index += 1) {
      const chapter = chapters[index]
      if (!chapter?.url) continue
      if (!refresh && store.getChapterText(cacheKey(book), chapter.url)) continue
      try {
        const text = cleanText(await withRuntime(book.origin, (runtime) => runtime.content(chapter.url)), { dropImages: true })
        if (text) {
          store.saveChapterText(cacheKey(book), book.origin, chapter.url, text)
          cached += 1
        }
      } catch {
        /* skip a failing chapter, keep caching the rest */
      }
    }
    return ok({ cached, requested: limit, totalCached: store.countChapterTexts(cacheKey(book)) })
  })

  /** 把网络书完整抓取并导出为 TXT / EPUB。 */
  app.get('/reader3/exportBook', async (req, reply) => {
    const bookUrl = String(req.query?.bookUrl ?? '')
    const format = String(req.query?.format ?? 'txt').toLowerCase() === 'epub' ? 'epub' : 'txt'
    const book = store.getBook(bookUrl)
    if (!book) return reply.code(404).send(fail('书籍不存在'))

    try {
      let exported = []
      if (/^local:\/\//i.test(String(book.origin || ''))) {
        const stored = store.getChapters(`${book.bookUrl}#content`, book.origin) || []
        exported = stored
          .map((chapter, index) => ({
            title: chapter.title || `第${index + 1}章`,
            text: applyReplaceRules(cleanText(chapter.content || '', { dropImages: true }), store.listReplaceRules()),
          }))
          .filter((chapter) => chapter.text.trim())
      } else {
        let chapters = store.getChapters(book.bookUrl, book.origin) || []
        if (!chapters.length) {
          const fetched = await withRuntime(book.origin, (runtime) => runtime.chapter(book.tocUrl || book.bookUrl))
          chapters = (Array.isArray(fetched) ? fetched : []).map((chapter, index) => ({
            title: String(chapter?.name ?? `第${index + 1}章`),
            url: String(chapter?.chapterId ?? ''),
            index: Number(chapter?.index ?? index),
            isVolume: Boolean(chapter?.isVolume),
          }))
          if (chapters.length) store.saveChapters(book.bookUrl, book.origin, chapters)
        }
        const maxChapters = Math.max(1, Number(process.env.EXPORT_MAX_CHAPTERS || 3000))
        const targets = chapters.filter((chapter) => chapter.url && !chapter.isVolume).slice(0, maxChapters)
        if (!targets.length) return reply.code(422).send(fail('没有可导出的章节'))

        const key = `${book.origin || ''}|${book.bookUrl}`
        const results = new Array(targets.length)
        let cursor = 0
        const worker = async () => {
          while (cursor < targets.length) {
            const index = cursor++
            const chapter = targets[index]
            let text = store.getChapterText(key, chapter.url)
            if (!text) {
              try {
                const raw = await Promise.race([
                  withRuntime(book.origin, (runtime) => runtime.content(chapter.url)),
                  new Promise((_, reject) => setTimeout(() => reject(new Error('章节获取超时')), 15000)),
                ])
                text = applyReplaceRules(cleanText(raw, { dropImages: true }), store.listReplaceRules())
                if (text) store.saveChapterText(key, book.origin, chapter.url, text)
              } catch {
                text = '（本章内容获取失败）'
              }
            }
            results[index] = { title: chapter.title || `第${index + 1}章`, text }
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker))
        exported = results.filter(Boolean)
      }

      if (!exported.length) return reply.code(422).send(fail('没有可导出的正文'))
      const base = exportFileBase(book)
      const filename = `${base}.${format}`
      reply.header('content-disposition', `attachment; filename="book.${format}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
      if (format === 'epub') {
        return reply.type('application/epub+zip').send(Buffer.from(buildEpubFile(book, exported)))
      }
      return reply.type('text/plain; charset=utf-8').send(Buffer.from(`\ufeff${buildTxtFile(book, exported)}`, 'utf8'))
    } catch (error) {
      return reply.code(502).send(fail(`导出失败：${error.message}`))
    }
  })

  app.post('/reader3/deleteBookCache', async (req) => {
    const bookUrl = String(req.body?.bookUrl ?? '')
    // 正文缓存按 `origin|bookUrl` 存，直接拿 bookUrl 删不掉；旧实现因此清不干净。
    const book = store.getBook(bookUrl)
    store.clearChapterTexts(book ? cacheKey(book) : bookUrl)
    store.deleteChapters(bookUrl)
    return ok('已清除缓存')
  })

  const isLocalOrigin = (origin) => /^local:\/\//i.test(String(origin || ''))

  const looksLikeSourceError = (text) =>
    /(加载失败|获取失败|请求失败|密钥|设备数已满|书源不存在|章节不存在|找不到章节|HTTP\s*(4\d\d|5\d\d)|超时|timeout)/i.test(String(text || ''))

  const mapChapters = (chapters) =>
    (Array.isArray(chapters) ? chapters : []).map((chapter, index) => ({
      title: String(chapter?.name ?? `第${index + 1}章`),
      url: String(chapter?.chapterId ?? ''),
      index: Number(chapter?.index ?? index),
      isVolume: Boolean(chapter?.isVolume),
      tag: String(chapter?.tag ?? ''),
    }))

  /** Switch the source a shelf book reads from, keeping its progress. */
  app.post('/reader3/setBookSource', async (req) => {
    const { bookUrl, newUrl, bookSourceUrl } = req.body || {}
    const existing = store.getBook(String(bookUrl ?? ''))
    if (existing && isLocalOrigin(existing.origin)) return fail('本地书籍不需要换源')
    const sourceUrl = String(bookSourceUrl ?? '')
    const oldChapters = existing ? store.getChapters(existing.bookUrl, existing.origin) || [] : []
    const oldIndex = Number(existing?.durChapterIndex || 0)
    const oldTitle = oldChapters[oldIndex]?.title || String(existing?.durChapterTitle || '')
    const { info, chapters } = await withRuntime(sourceUrl, async (runtime) => {
      const nextInfo = await runtime.info(String(newUrl ?? bookUrl))
      let nextChapters = []
      try {
        nextChapters = mapChapters(await runtime.chapter(nextInfo.tocUrl || nextInfo.bookUrl || newUrl))
      } catch {
        /* 目录失败不阻塞换源，继续用原进度 */
      }
      return { info: nextInfo, chapters: nextChapters }
    })
    const source = store.getSource(sourceUrl)
    const stableBookUrl = existing?.bookUrl || String(newUrl ?? bookUrl)
    const next = toBook({ ...info, bookUrl: stableBookUrl }, source, existing)
    if (chapters.length) {
      const matched = oldTitle ? chapters.findIndex((chapter) => chapter.title === oldTitle) : -1
      const target = matched >= 0 ? matched : Math.min(Math.max(0, oldIndex), chapters.length - 1)
      next.durChapterIndex = target
      next.durChapterTitle = chapters[target]?.title || next.durChapterTitle
      next.totalChapterNum = chapters.length
      next.latestChapterTitle = chapters.at(-1)?.title || next.latestChapterTitle
      // 只删旧源目录（且在存新目录前）：此前无差别删该书全部目录，
      // 把刚存的新源目录一并删掉，换源后目录缓存必空
      if (existing && existing.origin !== next.origin) {
        store.deleteChapters(existing.bookUrl, currentUserId(), existing.origin)
      }
      store.saveChapters(next.bookUrl, next.origin, chapters)
    }
    return ok(store.saveBook(next))
  })

  /* ---------------------------------------------------------------- sources */

  app.get('/reader3/getBookSources', async () => ok(store.listSources().map(sanitizeSource)))

  /** 书源线路列表与测速 */
  app.get('/reader3/getSourceLines', async (req) => {
    const source = store.getSource(String(req.query?.bookSourceUrl || ''))
    if (!source) return fail('书源不存在')
    const lines = sourceLinesOf(source)
    if (!lines.length) return ok({ sourceName: source.bookSourceName, current: source.bookSourceUrl, lines: [] })
    const measured = await Promise.all(
      lines.map(async (line) => {
        const started = Date.now()
        try {
          // 线路表来自书源脚本：私网线路只放行用户显式配置的 origin，防测速探活内网
          const origins = dpOriginsOf([source])
          const response = await safeFetch(`${line.url}/ping`, {
            knownOrigins: new Set([...origins.known, originOf(line.url)]),
            trustedOrigins: origins.trusted,
            maxBytes: 64 * 1024,
            timeoutMs: 1800,
          })
          return { ...line, latency: response.ok ? Date.now() - started : -1, ok: response.ok }
        } catch {
          return { ...line, latency: -1, ok: false }
        }
      }),
    )
    const current = source._line?.url || measured[0]?.url || ''
    return ok({ sourceName: source.bookSourceName, current, lines: measured })
  })

  app.post('/reader3/setSourceLine', async (req) => {
    // 选线路等于把该 origin 升为 trusted（允许私网），必须有编辑书源权限
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const source = store.getSource(String(req.body?.bookSourceUrl || ''))
    if (!source) return fail('书源不存在')
    const lines = sourceLinesOf(source)
    const wanted = String(req.body?.url || '')
    const line = lines.find((item) => item.url === wanted) || lines.find((item) => item.name === String(req.body?.name || ''))
    if (!line) return fail('线路不存在')
    store.saveSource({ ...source, _line: { name: line.name, url: line.url } })
    return ok({ current: line.url, name: line.name })
  })

  /** 轻量书源元数据：不带 html / 规则正文、不带密钥明文，列表与 lite 共用。 */
  const liteSource = (source) => ({
    bookSourceUrl: String(source.bookSourceUrl || ''),
    bookSourceName: String(source.bookSourceName || '未命名书源'),
    bookSourceGroup: String(source.bookSourceGroup || ''),
    bundle: String(source._bundle || ''),
    enabled: source.enabled !== false,
    type: source.html ? 'webview' : 'rule',
    invalid: Boolean(source.invalid),
    hasKey: Boolean(source._runtime?.key),
    keyHint: String(source._runtime?.key || '').slice(-4),
    keyCheck: source._keyCheck || null,
    hasExplore: Boolean(source.exploreUrl || source.ruleExplore?.findUrl),
    requiresKey: Boolean(
      source._keyRequired ||
      /pyqdGetKey|qdEnsureKey|source\/check|source\/hotfix/i.test(String(source.html || '')),
    ),
  })

  app.get('/reader3/getBookSourceList', async () => ok(store.listSources().map(liteSource)))

  /** 轻量书源详情（iOS 契约）：同列表元数据，不含 html；编辑仍走 getBookSource。 */
  app.post('/reader3/getBookSourceLite', async (req) => {
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    return source ? ok(liteSource(source)) : fail('书源不存在')
  })

  app.post('/reader3/getBookSource', async (req) => {
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    return source ? ok(sanitizeSource(source)) : fail('书源不存在')
  })

  /** 保存编辑时保留服务端已有的书源密钥（前端不会拿到明文） */
  const preserveSourceKey = (source, existing) => {
    const incoming = source?._runtime || {}
    const runtime = { ...(existing?._runtime || {}), ...incoming }
    if (!Object.prototype.hasOwnProperty.call(incoming, 'key') && existing?._runtime?.key !== undefined) {
      runtime.key = existing._runtime.key
    }
    return { ...source, _runtime: runtime }
  }

  app.post('/reader3/saveBookSource', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const source = req.body || {}
    const url = String(source.bookSourceUrl || '')
    const existing = url ? store.getSource(url) : null
    if (url && !existing) {
      const quota = sourceQuotaError(store, req, 1)
      if (quota) return fail(quota)
    }
    store.saveSource(preserveSourceKey(source, existing))
    return ok({ saved: true })
  })

  /** 单独设置 WebView 书源的密钥；只存服务端，不回传明文 */
  app.post('/reader3/setSourceKey', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const url = String(req.body?.bookSourceUrl ?? '')
    const source = store.getSource(url)
    if (!source) return fail('书源不存在')
    const key = String(req.body?.key ?? '').trim()
    const runtime = { ...(source._runtime || {}) }
    if (key) runtime.key = key
    else delete runtime.key
    store.saveSource({ ...source, _runtime: runtime })
    return ok({ hasKey: Boolean(key), keyHint: key ? key.slice(-4) : '' })
  })

  /** 2.0.18：按 bookSourceUrl 取一份完整书源的密钥，下发给 App 存本地
   * （主人 12-10 拍板：后端模式从后端拉书源+密钥存 APP 本地，再按本地模式
   * 直拉面板/热评；覆盖此前“密钥不下发”旧约束）。只回当前用户自己这份
   * 书源的 key，不含书源全文；无密钥时 hasKey=false、key=''。
   * 全局 SOURCE_KEY 是服务端配置，不下发给任何账号（此前回退会把全局
   * 密钥发给每个登录用户）。 */
  app.post('/reader3/getBookSourceKey', async (req) => {
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    if (!source) return fail('书源不存在')
    const key = String(source._runtime?.key || '')
    return ok({ bookSourceUrl: source.bookSourceUrl, hasKey: Boolean(key), key })
  })

  /** 书源批次的汇总统计：搜索页只需要这些数字，不用把上千个书源发给前端 */
  app.get('/reader3/getSourceBundles', async () => {
    const rows = new Map()
    for (const source of store.listSources()) {
      const name = String(source._bundle || '未归类')
      if (!rows.has(name)) rows.set(name, { name, count: 0, enabledCount: 0, searchableCount: 0 })
      const row = rows.get(name)
      row.count += 1
      if (source.enabled !== false) {
        row.enabledCount += 1
        if (source.html || source.searchUrl) row.searchableCount += 1
      }
    }
    return ok(
      [...rows.values()],
    )
  })

  app.get('/reader3/getSourceBundleLimit', async () => ok({ limit: SOURCE_BUNDLE_LIMIT }))

  /**
   * 密钥检测（iOS 契约）：可选 bookSourceUrls（只测交集，空数组测 0 个）、
   * shardIndex/shardCount（按书源列表稳定顺序分片）、concurrency（默认 5、
   * 钳制 1–10）、runId（客户端生成，轮询进度/取消用）。
   * POST 同步跑完才返回 {runId, checked, cancelled, results}；
   * 无 runId 的旧调用（安卓/网页）保持旧形态 {checked, results}——
   * iOS 靠响应里有没有 runId 区分新旧后端，不能给旧调用硬加。
   * 1 小时内测过的回缓存结果（checked 只数本轮实际重测的）。
   */
  const keyCheckRuns = new Map()
  const pruneKeyCheckRuns = () => {
    const nowMs = Date.now()
    for (const [runId, run] of keyCheckRuns) {
      if (run.finished && run.expiresAt < nowMs) keyCheckRuns.delete(runId)
    }
  }

  app.post('/reader3/checkSourceKeys', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const body = req.body || {}
    const runId = typeof body.runId === 'string' && body.runId ? body.runId : null
    const concurrency = Math.min(10, Math.max(1, Math.floor(Number(body.concurrency) || 5)))
    let targets = store.listSources().filter((source) => source._runtime?.key)
    if (Array.isArray(body.bookSourceUrls)) {
      const wanted = new Set(body.bookSourceUrls.map((url) => String(url)))
      targets = targets.filter((source) => wanted.has(source.bookSourceUrl))
    }
    const shardCount = Math.floor(Number(body.shardCount) || 0)
    const shardIndex = Math.floor(Number(body.shardIndex) || 0)
    if (shardCount > 1 && shardIndex >= 0 && shardIndex < shardCount) {
      targets = targets.filter((_, index) => index % shardCount === shardIndex)
    }

    pruneKeyCheckRuns()
    const run = runId
      ? { userId: currentUserId(), done: 0, total: targets.length, cancelled: false, finished: false, expiresAt: 0 }
      : null
    if (run) keyCheckRuns.set(runId, run)

    const interval = 60 * 60 * 1000
    const nowMs = Date.now()
    const results = new Array(targets.length)
    let checked = 0
    let cursor = 0
    const checkOne = async (source) => {
      const checkedAt = Number(source._keyCheck?.checkedAt || 0)
      if (nowMs - checkedAt < interval) {
        return { bookSourceUrl: source.bookSourceUrl, ...source._keyCheck }
      }
      let valid = false
      let message = ''
      try {
        const books = await Promise.race([
          withRuntime(source.bookSourceUrl, (runtime) => runtime.search('斗罗大陆', 1)),
          new Promise((_, reject) => setTimeout(() => reject(new Error('检测超时')), 12000)),
        ])
        const count = Array.isArray(books) ? books.length : 0
        valid = count > 0
        message = valid ? `可用（${count} 个结果）` : '无搜索结果，密钥可能已失效'
      } catch (error) {
        valid = false
        message = error.message || '检测失败'
      }
      source._keyCheck = { valid, message, checkedAt: Date.now() }
      store.saveSource(source)
      checked += 1
      return { bookSourceUrl: source.bookSourceUrl, ...source._keyCheck }
    }
    const worker = async () => {
      while (!run?.cancelled) {
        const index = cursor
        cursor += 1
        if (index >= targets.length) return
        results[index] = await checkOne(targets[index])
        if (run) run.done += 1
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker))
    } finally {
      if (run) {
        run.finished = true
        run.expiresAt = Date.now() + 10 * 60 * 1000
      }
    }
    const doneResults = results.filter(Boolean)
    if (!run) return ok({ checked, results: doneResults })
    return ok({ runId, checked, cancelled: run.cancelled, results: doneResults })
  })

  /** 密钥检测进度（iOS 契约）：未知/他人 runId 回 finished 全零，不误判。 */
  app.get('/reader3/checkSourceKeysProgress', async (req) => {
    const runId = String(req.query?.runId || '')
    pruneKeyCheckRuns()
    const run = keyCheckRuns.get(runId)
    if (!run || run.userId !== currentUserId()) {
      return ok({ runId, done: 0, total: 0, cancelled: false, finished: true })
    }
    return ok({ runId, done: run.done, total: run.total, cancelled: run.cancelled, finished: run.finished })
  })

  /** 取消密钥检测（iOS 契约）：在飞的单源不强杀（最长 12 秒），后续不再取新源。 */
  app.post('/reader3/cancelCheckSourceKeys', async (req) => {
    const runId = String(req.body?.runId || '')
    const run = keyCheckRuns.get(runId)
    if (!run || run.userId !== currentUserId()) return ok({ runId, cancelled: false })
    run.cancelled = true
    return ok({ runId, cancelled: true })
  })

  /** 导入书源：每次都必须新建一个批次，同名自动加序号，不覆盖已有批次 */
  app.post('/reader3/importBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const list = Array.isArray(req.body?.sources) ? req.body.sources : []
    const prepared = list
      .filter((source) => source && source.bookSourceUrl)
      .map((source) => ({ ...source }))
    if (!prepared.length) return fail('没有解析出书源')
    const newCount = prepared.filter((source) => !store.getSource(String(source.bookSourceUrl))).length
    if (newCount) {
      const quota = sourceQuotaError(store, req, newCount)
      if (quota) return fail(quota)
    }
    const names = new Set(store.listSources().map((source) => String(source._bundle || '未归类')))
    if (names.size >= SOURCE_BUNDLE_LIMIT) {
      return fail(`书源批次已达上限 ${SOURCE_BUNDLE_LIMIT} 个，请先汇总或删除旧批次`)
    }
    const requested =
      String(req.body?.name || '').trim() ||
      `导入 ${new Date().toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`
    let bundle = requested
    for (let index = 2; names.has(bundle); index += 1) bundle = `${requested} (${index})`
    store.saveSources(prepared.map((source) => ({ ...source, _bundle: bundle })))
    return ok({ bundle, count: prepared.length, bundles: names.size + 1 })
  })

  app.post('/reader3/renameBundle', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const from = String(req.body?.from || '')
    const to = String(req.body?.to || '').trim()
    if (!from || !to) return fail('缺少原名称或新名称')
    if (from === to) return ok({ renamed: 0 })
    const targets = store.listSources().filter((source) => String(source._bundle || '未归类') === from)
    for (const source of targets) store.saveSource({ ...source, _bundle: to })
    return ok({ renamed: targets.length, from, to })
  })

  /** 把若干批次合并到一个目标批次 */
  app.post('/reader3/mergeBundles', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const into = String(req.body?.into || '').trim()
    const names = Array.isArray(req.body?.names) ? req.body.names.map((name) => String(name)) : []
    if (!into) return fail('缺少目标批次')
    const from = names.filter((name) => name && name !== into)
    if (!from.length) return fail('请至少选择两个批次')
    let merged = 0
    for (const source of store.listSources()) {
      if (from.includes(String(source._bundle || '未归类'))) {
        store.saveSource({ ...source, _bundle: into })
        merged += 1
      }
    }
    return ok({ merged, into, from })
  })

  /** 按导入批次（bundle）批量启用/停用 */
  app.post('/reader3/setBundleEnabled', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const bundle = String(req.body?.bundle || '')
    const enabled = Boolean(req.body?.enabled)
    if (!bundle) return fail('缺少分组名')
    const targets = store.listSources().filter((source) => String(source._bundle || '未归类') === bundle)
    for (const source of targets) store.saveSource({ ...source, enabled })
    return ok({ bundle, enabled, count: targets.length })
  })

  app.post('/reader3/saveBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const body = req.body || {}
    const list = Array.isArray(body) ? body : Array.isArray(body.sources) ? body.sources : []
    const bundle = Array.isArray(body) ? '' : String(body.bundle || '').trim()
    const withKeys = list.map((source) => preserveSourceKey(source, store.getSource(String(source?.bookSourceUrl ?? ''))))
    const prepared = bundle ? withKeys.map((source) => ({ ...source, _bundle: bundle })) : withKeys
    const newCount = prepared.filter((source) => source?.bookSourceUrl && !store.getSource(String(source.bookSourceUrl))).length
    if (newCount) {
      const quota = sourceQuotaError(store, req, newCount)
      if (quota) return fail(quota)
    }
    return ok({ saved: true, count: store.saveSources(prepared), bundle: bundle || null })
  })

  app.post('/reader3/reorderBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const urls = Array.isArray(req.body?.urls) ? req.body.urls.map((url) => String(url)) : []
    if (!urls.length) return fail('缺少排序列表')
    const known = new Set(store.listSources().map((source) => source.bookSourceUrl))
    store.saveSourceOrder(urls.filter((url) => known.has(url)))
    return ok({ reordered: urls.length })
  })

  app.post('/reader3/deleteBookSource', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    return ok({ deleted: store.deleteSource(String(req.body?.bookSourceUrl ?? '')) })
  })

  app.post('/reader3/deleteBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const list = Array.isArray(req.body) ? req.body : []
    const deleted = store.deleteSources(list.map((item) => String(item?.bookSourceUrl ?? '')))
    return ok({ deleted: deleted > 0 })
  })

  app.post('/reader3/deleteAllBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    return ok({ deleted: store.deleteAllSources() > 0 })
  })

  app.get('/reader3/getDefaultBookSourceOwner', async () => ok({ username: null }))

  /* ----------------------------------------------------------------- groups */

  app.get('/reader3/getBookGroups', async () => ok(store.listGroups()))

  app.post('/reader3/saveBookGroup', async (req) => {
    const group = store.saveGroup(req.body || {})
    return ok(String(group.groupId))
  })

  app.post('/reader3/deleteBookGroup', async (req) => {
    store.deleteGroup(req.body?.groupId)
    return ok('删除成功')
  })

  /** 书架分组手动排序（设置 → 书架 → 分组管理里拖拽后提交） */
  app.post('/reader3/reorderBookGroups', async (req) => {
    const groupIds = Array.isArray(req.body?.groupIds) ? req.body.groupIds : []
    return ok({ reordered: store.reorderGroups(groupIds) })
  })

  app.post('/reader3/saveBookGroupId', async (req) => {
    const { bookUrl, groupId } = req.body || {}
    const book = store.getBook(String(bookUrl ?? ''))
    if (!book) return fail('书籍不存在')
    const saved = store.saveBook({ ...book, group: Number(groupId) || 0 })
    notifyBook(req, saved)
    return ok('保存成功')
  })

  /** 批量移组（iOS 契约）：单事务写完，返回 {moved, notFound, groupId}。 */
  app.post('/reader3/saveBookGroupIds', async (req) => {
    const { bookUrls, groupId } = req.body || {}
    const result = store.saveBookGroupIds(Array.isArray(bookUrls) ? bookUrls : [], groupId)
    for (const book of result.books) notifyBook(req, book)
    return ok({ moved: result.moved, notFound: result.notFound, groupId: result.groupId })
  })

  /* ----------------------------------------------------------------- search */

  const searchAll = async (keyword, { group, sourceUrl, bundle, limit = 0 } = {}) => {
    const sources = enabledSources().filter((source) => {
      if (
        (source._keyRequired || /pyqdGetKey|qdEnsureKey|source\/check|source\/hotfix/i.test(String(source.html || ''))) &&
        !source._runtime?.key
      ) return false
      if (sourceUrl) return source.bookSourceUrl === sourceUrl
      if (bundle) return String(source._bundle || '未归类') === bundle
      if (group) return source.bookSourceGroup === group
      return true
    })
    if (!sources.length) return []

    // 默认只搜前 N 个源：1694 个源全量跑会让接口超时，也没有实际价值
    const maxSources = Math.max(1, Number(process.env.SEARCH_MAX_SOURCES || 200))

    // 串行跑 2000+ 个源要一小时，这里改成有限并发；NAS 是弱机器，默认 6 路
    const SEARCH_CONCURRENCY = Math.max(1, Number(process.env.SEARCH_CONCURRENCY || 6))
    const SEARCH_TIMEOUT_MS = Math.max(2000, Number(process.env.SEARCH_TIMEOUT_MS || 8000))
    // 搜索顺序与书源列表一致：手动排序 > WebView 优先 > 导入顺序
    const targets = sources.slice(0, maxSources)
    const results = []
    let cursor = 0
    let aborted = false

    const runOne = async (source) => {
      if (aborted) return
      try {
        const books = await Promise.race([
          withRuntime(source.bookSourceUrl, (runtime) => runtime.search(keyword, 1)),
          new Promise((_, reject) => setTimeout(() => reject(new Error('搜索超时')), SEARCH_TIMEOUT_MS)),
        ])
        const mapped = (Array.isArray(books) ? books : []).map((book) => toSearchBook(book, source))
        if (mapped.length) results.push(...mapped)
      } catch (error) {
        app.log.warn(`[search] ${source.bookSourceName}: ${error.message}`)
      }
    }

    const worker = async () => {
      while (!aborted) {
        const index = cursor++
        if (index >= targets.length) return
        await runOne(targets[index])
        if (limit && results.length >= limit) aborted = true
      }
    }

    await Promise.all(Array.from({ length: Math.min(SEARCH_CONCURRENCY, targets.length) }, worker))

    // 落库搜索统计，供下次排序使用
    try {
      for (const source of targets) {
        const stats = source._stats || {}
        const hit = results.some((book) => book.origin === source.bookSourceUrl)
        const next = {
          ok: Number(stats.ok || 0) + (hit ? 1 : 0),
          fail: Number(stats.fail || 0) + (hit ? 0 : 1),
          lastOk: hit ? Date.now() : stats.lastOk || 0,
        }
        if (next.ok !== Number(stats.ok || 0) || next.fail !== Number(stats.fail || 0)) {
          store.saveSource({ ...source, _stats: next })
        }
      }
    } catch (error) {
      app.log.warn(`[search] 统计写入失败: ${error.message}`)
    }

    return results
  }

  app.post('/reader3/searchBookMulti', async (req) => {
    const { key, bookSourceGroup, bookSourceUrl, bookSourceBundle } = req.body || {}
    const keyword = String(key ?? '').trim()
    if (!keyword) return fail('请输入搜索关键词')
    const books = await searchAll(keyword, { group: bookSourceGroup, sourceUrl: bookSourceUrl, bundle: bookSourceBundle })
    return ok(books)
  })

  app.get('/reader3/searchBookMultiSSE', async (req, reply) => {
    const keyword = String(req.query?.key ?? '').trim()
    const group = req.query?.bookSourceGroup ? String(req.query.bookSourceGroup) : ''
    const sourceUrl = req.query?.bookSourceUrl ? String(req.query.bookSourceUrl) : ''
    const bundle = req.query?.bookSourceBundle ? String(req.query.bookSourceBundle) : ''
    const bundleList = String(req.query?.bookSourceBundles || '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
    const bundleSet = new Set(bundleList)
    const sourceUrlSet = new Set(
      String(req.query?.bookSourceUrls || '')
        .split(',')
        .map((url) => url.trim())
        .filter(Boolean),
    )
    const requestedConcurrency = Number(req.query?.concurrency)
    const concurrency = Math.min(30, Math.max(1, Number.isFinite(requestedConcurrency) && requestedConcurrency > 0 ? requestedConcurrency : 8))
    const searchTimeoutMs = Math.max(2000, Number(process.env.SEARCH_TIMEOUT_MS || 8000))
    let closed = false

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const send = (payload, event) => {
      if (closed) return
      if (event) reply.raw.write(`event: ${event}\n`)
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    reply.raw.on('close', () => {
      closed = true
    })

    try {
      if (!keyword) {
        send(fail('请输入搜索关键词'))
      } else {
        let sources = enabledSources().filter((source) => {
          if (source.invalid) return false
          if (
            (source._keyRequired || /pyqdGetKey|qdEnsureKey|source\/check|source\/hotfix/i.test(String(source.html || ''))) &&
            !source._runtime?.key
          ) return false
          if (sourceUrlSet.size) return sourceUrlSet.has(source.bookSourceUrl)
          if (sourceUrl) return source.bookSourceUrl === sourceUrl
          if (bundleSet.size) return bundleSet.has(String(source._bundle || '未归类'))
          if (bundle) return String(source._bundle || '未归类') === bundle
          if (group) return source.bookSourceGroup === group
          return true
        })
        // 按最近成功/失败排序：好源优先，连续失败源后置。
        const scoreOf = (source) => {
          const stats = source._stats || {}
          const ok = Number(stats.ok || 0)
          const fail = Number(stats.fail || 0)
          const lastOk = Number(stats.lastOk || 0)
          const recent = lastOk ? Math.max(0, 7 * 86400000 - (Date.now() - lastOk)) / 86400000 : 0
          return ok * 2 - fail * 3 + recent
        }
        sources = sources
          .map((source, index) => ({ source, index }))
          .sort((a, b) => scoreOf(b.source) - scoreOf(a.source) || a.index - b.index)
          .map((item) => item.source)
        // 全量搜索限制候选数量，避免两千多个源把 SSE 拖死；指定批次/书源时搜索全部。
        if (!sourceUrlSet.size && !sourceUrl && !bundleSet.size && !bundle && !group) {
          const cap = Math.max(50, Number(process.env.SEARCH_SSE_MAX_SOURCES || 300))
          sources = sources.slice(0, cap)
        }
        const singleSource = sourceUrlSet.size === 1 || Boolean(sourceUrl)
        let cursor = 0
        const worker = async () => {
          while (!closed) {
            const source = sources[cursor++]
            if (!source) return
            try {
              const books = await Promise.race([
                withRuntime(source.bookSourceUrl, (runtime) => runtime.search(keyword, 1)),
                new Promise((_, reject) => setTimeout(() => reject(new Error('搜索超时')), singleSource ? 30000 : searchTimeoutMs)),
              ])
              if (closed) return
              const mapped = (Array.isArray(books) ? books : []).map((book) => toSearchBook(book, source))
              if (mapped.length) send(ok(mapped))
              const stats = source._stats || {}
              store.saveSource({
                ...source,
                _stats: {
                  ok: Number(stats.ok || 0) + (mapped.length ? 1 : 0),
                  fail: Number(stats.fail || 0) + (mapped.length ? 0 : 1),
                  lastOk: mapped.length ? Date.now() : stats.lastOk || 0,
                },
              })
            } catch (error) {
              if (!closed) send(fail(`${source.bookSourceName}: ${error.message}`))
              const stats = source._stats || {}
              store.saveSource({ ...source, _stats: { ...stats, fail: Number(stats.fail || 0) + 1 } })
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, sources.length) }, worker))
      }
    } finally {
      if (!closed) {
        send({}, 'end')
        reply.raw.end()
      }
    }
  })

  /* ------------------------------------------------------------ user config */

  app.post('/reader3/resetPassword', async () => fail('请用 /reader3/changePassword'))

  app.get('/reader3/getUserConfig', async () => ok(store.getUserConfig()))
  app.post('/reader3/saveUserConfig', async (req) => ok(store.saveUserConfig(req.body || {})))

  /** 当前用户头像：data URL，限制大小，避免把大图塞进数据库 */
  app.post('/reader3/setAvatar', async (req) => {
    const avatar = String(req.body?.avatar || '')
    if (avatar && !/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(avatar)) return fail('头像格式不支持')
    if (avatar.length > 600 * 1024) return fail('头像太大，请换一张小图')
    if (!req.userId) return fail('NEED_LOGIN')
    store.setUserAvatar(req.userId, avatar)
    return ok({ avatar })
  })

  /* ------------------------------------------------------------------ cover */

  app.get('/reader3/cover', async (req, reply) => {
    const path = String(req.query?.path ?? '')
    if (!path) return reply.code(400).send('path is required')
    const referer = String(req.query?.referer ?? '')
    let target = path.trim()
    if (target.startsWith('//')) target = `https:${target}`
    if (!/^https?:\/\//i.test(target)) {
      if (!referer) return reply.code(400).send('封面地址不是绝对地址')
      try {
        target = new URL(target, referer).href
      } catch {
        return reply.code(400).send('封面地址无效')
      }
    }
    try {
      const headers = { 'user-agent': 'reader-panghu' }
      if (/^https?:\/\//i.test(referer)) headers.referer = referer
      // 封面地址来自书源/用户输入：默认只许公网，私网只放行用户自己
      // 书源显式配置的 origin（局域网书源的封面），防借封面代理打内网
      const origins = dpOriginsOf(store.listSources())
      const upstream = await safeFetch(target, {
        headers,
        trustedOrigins: origins.trusted,
        maxBytes: 10 * 1024 * 1024,
      })
      if (!upstream.ok) return reply.code(502).send('封面获取失败')
      const type = upstream.contentType || 'image/jpeg'
      if (!/^image\//i.test(type)) return reply.code(502).send('返回的不是图片')
      reply.header('cache-control', 'private, max-age=86400')
      reply.header('content-type', type)
      reply.header('x-content-type-options', 'nosniff')
      // SVG 可带脚本：沙箱头让它在本站源下也跑不起来
      reply.header('content-security-policy', "sandbox; default-src 'none'")
      return reply.send(upstream.buffer)
    } catch (error) {
      return reply.code(502).send(`封面获取失败: ${error.message}`)
    }
  })

  /** 正文卡片图代理：神评论/本章说卡片可能带防盗链 headers，由服务端代取 */
  app.get('/reader3/contentImage', async (req, reply) => {
    const id = String(req.query?.id ?? '')
    const entry = cardImageCache.get(id)
    // id 泄露给其他用户也不能取图：只认生成它的用户
    if (!entry || entry.userId !== currentUserId()) return reply.code(404).send('图片不存在或已过期')
    try {
      // 只透传防盗链需要的头，书源给的任意头（Authorization 等）不代发
      const headers = { 'user-agent': 'reader-panghu' }
      for (const name of ['referer', 'user-agent', 'accept', 'cookie']) {
        const value = entry.headers?.[name] ?? entry.headers?.[name.replace(/-\w/g, (c) => c[1].toUpperCase())]
        if (typeof value === 'string' || typeof value === 'number') headers[name] = String(value)
      }
      const origins = dpOriginsOf(store.listSources())
      const upstream = await safeFetch(entry.url, {
        headers,
        trustedOrigins: origins.trusted,
        maxBytes: 10 * 1024 * 1024,
      })
      if (!upstream.ok) return reply.code(502).send('图片获取失败')
      const type = upstream.contentType || 'image/png'
      if (!/^image\//i.test(type)) return reply.code(502).send('返回的不是图片')
      reply.header('cache-control', 'private, max-age=3600')
      reply.header('content-type', type)
      reply.header('x-content-type-options', 'nosniff')
      reply.header('content-security-policy', "sandbox; default-src 'none'")
      return reply.send(upstream.buffer)
    } catch (error) {
      return reply.code(502).send(`图片获取失败: ${error.message}`)
    }
  })

  app.get('/reader3/bookCover/:id', async (req, reply) => {
    const id = String(req.params.id || '')
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send('bad id')
    for (const ext of ['.jpg', '.png', '.webp', '.gif', '.svg']) {
      try {
        const { createReadStream, existsSync } = await import('node:fs')
        const file = join(coversDir, id + ext)
        if (existsSync(file)) {
          const type = ext === '.jpg' ? 'image/jpeg' : ext === '.svg' ? 'image/svg+xml' : `image/${ext.slice(1)}`
          reply.header('content-type', type)
          reply.header('x-content-type-options', 'nosniff')
          reply.header('content-security-policy', "sandbox; default-src 'none'")
          return reply.send(createReadStream(file))
        }
      } catch {
        /* try next extension */
      }
    }
    return reply.code(404).send('not found')
  })

  app.post('/reader3/uploadBookCover', async (req, reply) => {
    const bookUrl = String(req.query?.bookUrl ?? '')
    const book = store.getBook(bookUrl)
    if (!book) return fail('书籍不存在')
    const part = await req.file?.()
    if (!part) return fail('缺少图片文件')
    const id = randomUUID()
    const rawExt = extname(part.filename || '').toLowerCase()
    const ext = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(rawExt) ? rawExt : '.jpg'
    writeFileSync(join(coversDir, id + ext), await part.toBuffer())
    const saved = store.saveBook({ ...book, customCoverUrl: `/reader3/bookCover/${id}` })
    notifyBook(req, saved)
    return ok(saved)
  })

  app.post('/reader3/resetBookCover', async (req) => {
    const bookUrl = String(req.body?.bookUrl ?? '')
    const book = store.getBook(bookUrl)
    if (!book) return fail('书籍不存在')
    const saved = store.saveBook({ ...book, customCoverUrl: '' })
    notifyBook(req, saved)
    return ok(saved)
  })

  /* -------------------------------------------------- chapter update checks */

/** 应用用户的替换规则：默认按正则，isRegex 显式 false 时按纯文本。 */
const applyReplaceRules = (text, rules = []) => {
  let result = String(text ?? '')
  for (const rule of rules) {
    const pattern = rule.pattern ?? rule.find ?? rule.regex ?? ''
    if (!pattern) continue
    const replacement = rule.replacement ?? rule.replace ?? ''
    try {
      result =
        rule.isRegex === false
          ? result.split(pattern).join(replacement)
          : result.replace(new RegExp(pattern, 'g'), replacement)
    } catch {
      // 规则写坏了就跳过，不影响阅读
    }
  }
  return result
}

/** 正文缓存的键：书源 + 书籍地址，避免同一 URL 被不同书源复用时串内容。 */
const cacheKey = (book) => `${book.origin || ''}|${book.bookUrl}`

/** 本地文件书的 origin 只可能是这几个；其他 local:// 是书源自己的 URL 方案。 */
  const isLocalBook = (book) => /^local:\/\/(txt|epub|docx|mobi|pdf)$/.test(String(book?.origin || ''))

  /** 每用户一份新章节检查进度（进程内，重启清空）：不互相阻塞、不串看书名。 */
  const updateJobs = new Map()
  const emptyUpdateJob = () => ({
    running: false,
    total: 0,
    checked: 0,
    lastCheckTime: 0,
    updatedBooks: [],
    failedBooks: [],
  })
  const updateJobFor = (userId) => updateJobs.get(userId) || emptyUpdateJob()

  const toChapterList = (fetched) =>
    (Array.isArray(fetched) ? fetched : []).map((chapter, index) => ({
      title: String(chapter?.name ?? ('第' + (index + 1) + '章')),
      url: String(chapter?.chapterId ?? ''),
      index: Number(chapter?.index ?? index),
    }))

  /** 检查单本书；返回新章节信息或 null。 */
  async function checkOneBook(book, userId) {
    const fetched = await withRuntime(book.origin, (runtime) => runtime.chapter(book.tocUrl || book.bookUrl))
    const chapters = toChapterList(fetched)
    if (!chapters.length) throw new Error('目录为空')

    const before = Number(book.totalChapterNum || 0)
    if (chapters.length > before) {
      store.saveChapters(book.bookUrl, book.origin, chapters, userId)
      store.saveBook({
        ...book,
        totalChapterNum: chapters.length,
        latestChapterTitle: chapters[chapters.length - 1].title,
        hasUpdate: true,
        newChapterCount: chapters.length - before,
        lastCheckTime: Date.now(),
      }, userId)
      return { bookUrl: book.bookUrl, name: book.name, before, after: chapters.length }
    }
    store.saveBook({ ...book, lastCheckTime: Date.now() }, userId)
    return null
  }

  /**
   * 后台跑完整个书架：请求立即返回，界面轮询 getChapterUpdateStatus 看进度。
   * 串行执行，避免同时打爆书源。
   */
  async function runUpdateCheck(books, userId) {
    const job = {
      running: true,
      total: books.length,
      checked: 0,
      lastCheckTime: updateJobFor(userId).lastCheckTime,
      updatedBooks: [],
      failedBooks: [],
    }
    updateJobs.set(userId, job)
    // 后台任务显式带用户上下文：书源/缓存/书架都按该用户隔离
    await runWithUser(userId, async () => {
      for (const book of books) {
        try {
          const updated = await checkOneBook(book, userId)
          if (updated) job.updatedBooks.push(updated)
        } catch (error) {
          job.failedBooks.push({ bookUrl: book.bookUrl, name: book.name, error: error.message })
        }
        job.checked += 1
      }
    })
    job.running = false
    job.lastCheckTime = Date.now()
  }

  app.get('/reader3/getChapterUpdateStatus', async () => {
    const localBooks = store.listBooks().filter(isLocalBook).length
    const updateJob = updateJobFor(currentUserId())
    return ok({
      running: updateJob.running,
      total: updateJob.total,
      checked: updateJob.checked,
      lastCheckTime: updateJob.lastCheckTime,
      checkedBooks: updateJob.total,
      updatedBooks: updateJob.updatedBooks,
      pendingBooks: [],
      failedBooks: updateJob.failedBooks,
      report: null,
      localBooks,
    })
  })

  /**
   * 检查书架上的连载书有没有新章节：重新抓目录，与已知章节数比较。
   * 只处理非本地书；单次最多 30 本。
   */
  app.post('/reader3/checkChapterUpdates', async (req) => {
    const userId = currentUserId()
    const updateJob = updateJobFor(userId)
    if (updateJob.running) return ok({ started: false, reason: 'already-running', total: updateJob.total })
    const limit = Math.min(Number(req.body?.limit) || 30, 30)
    const books = store
      .listBooks()
      .filter((book) => !isLocalBook(book))
      .slice(0, limit)
    if (!books.length) return ok({ started: false, reason: 'no-books', total: 0 })

    void runUpdateCheck(books, userId)
    return ok({ started: true, total: books.length })
  })

  /** 进入阅读后清掉“有更新”角标 */
  app.post('/reader3/clearBookUpdate', async (req) => {
    const bookUrl = String(req.body?.bookUrl || '')
    const book = store.getBook(bookUrl)
    if (!book) return fail('书籍不存在')
    const saved = store.saveBook({ ...book, hasUpdate: false, newChapterCount: 0 })
    notifyBook(req, saved)
    return ok(saved)
  })

  scheduleShelfRepair({ app, store, dataDir, withRuntime })
  app.log.info(`[reader3] registered · sources=${store.listSources().length} books=${store.listBooks().length}`)
  const authorNoteCheck = runAuthorNoteSelfCheck()
  app.log[authorNoteCheck.ok ? 'info' : 'warn'](
    `[author-note] selfcheck ok=${authorNoteCheck.ok} routes=${authorNoteCheck.routes.map((item) => `${item.route}:${item.ok ? 'ok' : 'FAIL'}`).join(',')} paragraphIds=${authorNoteCheck.paragraphIds.join(',')} endpoint=/reader3/selfCheckAuthorNote`,
  )
}

function parseRewrites(raw) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item) => item && item.from && item.to) : []
  } catch {
    return []
  }
}


