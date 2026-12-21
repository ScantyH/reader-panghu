/**
 * Secondary /reader3 endpoints: bookmarks, replace rules, source import,
 * single-user management, local TXT books, and honest stubs for the features
 * that are not implemented yet (RSS, WebDAV, explore, EPUB/PDF/MOBI).
 *
 * Stubs return an empty value with `isSuccess: true` when an empty collection is
 * a truthful answer (a user simply has no bookmarks), and `isSuccess: false`
 * when the feature genuinely does not exist yet, so the UI shows a reason
 * instead of pretending.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createRuntime } from '@reader-panghu/source-runtime'
import { createRuleRuntime } from './rule-runtime.js'
import { createCayRuntime } from './cay-runtime.js'
import { isCaySource, isSearchableSource, normalizeImportedSource } from './cay-source-format.js'
import { makeRuntime, parseExploreKinds } from './source-tools.js'
import { originOf, safeFetch } from './safe-fetch.js'
import { readSourceVars, writeSourceVars } from './source-vars.js'
import { parseDocx } from './docx.js'
import { parseEpub } from './epub.js'
import { parseFeed } from './rss.js'
import { parseMobi } from './mobi.js'
import { extractPdfText } from './pdf.js'
import { writeDefaultCover } from './default-cover.js'
import { splitPlainTextChapters } from './chapter-title.js'
import { bookQuotaError, permissionsFor } from './user-perms.js'
import { currentUserId, runWithUser } from './db.js'

const ok = (data) => ({ isSuccess: true, errorMsg: '', data })
const fail = (errorMsg, data = null) => ({ isSuccess: false, errorMsg, data })

function decodeText(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // Chinese TXT files in the wild are frequently GBK.
    return new TextDecoder('gbk').decode(buffer)
  }
}

/** Split a plain-text book into chapters; no headings → auto-split around 10k chars. */
export function splitTxtChapters(text) {
  return splitPlainTextChapters(text).map((chapter, index) => ({
    title: chapter.title,
    index,
    content: chapter.text,
  }))
}

export function registerReader3Extras(app, { store, dataDir, options = {} }) {
  const booksDir = join(dataDir, 'books')
  const coversDir = join(dataDir, 'covers')
  mkdirSync(booksDir, { recursive: true })
  mkdirSync(coversDir, { recursive: true })

  const coverExtFor = (type) =>
    type === 'image/png' ? '.png' : type === 'image/webp' ? '.webp' : type === 'image/gif' ? '.gif' : type === 'image/svg+xml' ? '.svg' : '.jpg'

  /** 把解析器带回的内嵌封面写进 covers 目录，返回自定义封面地址 */
  const saveParsedCover = (parsed, uuid) => {
    if (!parsed?.cover) return ''
    writeFileSync(join(coversDir, uuid + coverExtFor(parsed.coverType)), Buffer.from(parsed.cover))
    return `/reader3/bookCover/${uuid}`
  }

  const coverForParsed = (parsed, uuid, fallbackTitle, fallbackAuthor = '') =>
    saveParsedCover(parsed, uuid) || writeDefaultCover(coversDir, fallbackTitle, fallbackAuthor)

  const timeoutMs = Number(options.timeoutMs || 45000)

  const editSourcesBlocked = (req) =>
    permissionsFor(store, req).allowEditSources ? '' : '当前账号没有编辑书源的权限，请联系管理员'
  const editRssBlocked = (req) =>
    permissionsFor(store, req).allowEditRss ? '' : '当前账号没有编辑 RSS 的权限，请联系管理员'
  const webdavBlocked = (req) =>
    permissionsFor(store, req).allowWebdav ? '' : '当前账号没有使用 WebDAV 的权限，请联系管理员'
  const bookQuota = (req) => bookQuotaError(store, req, 1)

  /** 返回前端的书源不带密钥明文（与 reader3 sanitizeSource 同口径） */
  const sanitizeSource = (source) => {
    if (!source || typeof source !== 'object') return source
    const runtime = { ...(source._runtime || {}) }
    const key = String(runtime.key || '')
    delete runtime.key
    return { ...source, _runtime: runtime, hasKey: Boolean(key), keyHint: key ? key.slice(-4) : '' }
  }

  const importable = (payload) => {
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.sources) ? payload.sources : [payload]
    // 旧两类按 bookSourceUrl 过滤；Cay 文档（cay:1）归一化后补出 cay:// 稳定 key
    return list.map((entry) => normalizeImportedSource(entry)).filter(Boolean)
  }

  /* --------------------------------------------------------------- bookmarks */

  app.get('/reader3/getBookmarks', async (req) => ok(store.listBookmarks(req.query?.bookUrl ? String(req.query.bookUrl) : undefined)))

  app.post('/reader3/saveBookmark', async (req) => {
    store.saveBookmark(req.body || {})
    return ok('保存成功')
  })

  app.post('/reader3/saveBookmarks', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    for (const bookmark of list) store.saveBookmark(bookmark)
    return ok('保存成功')
  })

  app.post('/reader3/deleteBookmark', async (req) => ok(store.deleteBookmark(req.body || {}) ? '删除成功' : '书签不存在'))

  app.post('/reader3/deleteBookmarks', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    let deleted = 0
    for (const bookmark of list) if (store.deleteBookmark(bookmark)) deleted += 1
    return ok(deleted ? '删除成功' : '书签不存在')
  })

  /* ----------------------------------------------------------- replace rules */

  app.get('/reader3/getReplaceRules', async () => ok(store.listReplaceRules()))

  app.post('/reader3/saveReplaceRule', async (req) => {
    store.saveReplaceRule(req.body || {})
    return ok('保存成功')
  })

  app.post('/reader3/saveReplaceRules', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    for (const rule of list) store.saveReplaceRule(rule)
    return ok('保存成功')
  })

  app.post('/reader3/deleteReplaceRule', async (req) => {
    store.deleteReplaceRules([req.body?.name])
    return ok('删除成功')
  })

  app.post('/reader3/deleteReplaceRules', async (req) => {
    const list = Array.isArray(req.body) ? req.body : []
    store.deleteReplaceRules(list.map((rule) => rule?.name))
    return ok('删除成功')
  })

  /* ------------------------------------------------------------ source import */

  app.post('/reader3/readSourceFile', async (req) => {
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const text = decodeText(await part.toBuffer())
    try {
      return ok(importable(JSON.parse(text)))
    } catch {
      return fail('文件不是有效的书源 JSON')
    }
  })

  app.post('/reader3/readRemoteSourceFile', async (req) => {
    // 远程导入等于让服务端按任意地址出站：需编辑书源权限且只许公网地址
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const url = String(req.body?.url ?? '')
    if (!url) return fail('缺少书源地址')
    let response
    try {
      response = await safeFetch(url, {
        headers: { 'user-agent': 'reader-panghu' },
        maxBytes: 20 * 1024 * 1024,
      })
    } catch (error) {
      return fail(`下载书源失败：${error.message}`)
    }
    if (!response.ok) return fail(`下载书源失败：HTTP ${response.status}`)
    const text = response.buffer.toString('utf8')
    try {
      return ok(importable(JSON.parse(text)).map((entry) => JSON.stringify(entry)))
    } catch {
      return fail('远程内容不是有效的书源 JSON')
    }
  })

  /** 失效书源：检测时标记为 invalid 的源 */
  /** 设置书源变量（如起点系书源的「密钥」），与运行时共用同一份存储 */
  app.post('/reader3/setSourceVariable', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const bookSourceUrl = String(req.body?.bookSourceUrl || '')
    const name = String(req.body?.name || '').trim()
    const value = String(req.body?.value || '')
    if (!bookSourceUrl || !name) return fail('缺少书源地址或变量名')
    if (!store.getSource(bookSourceUrl)) return fail('书源不存在')
    // 变量按用户隔离存储，写自己的那份，不再跨用户共享
    const vars = readSourceVars(currentUserId(), bookSourceUrl, dataDir)
    vars[name] = value
    writeSourceVars(currentUserId(), bookSourceUrl, vars, dataDir)
    return ok({ saved: true, name, length: value.length })
  })

  app.get('/reader3/getSourceVariables', async (req) => {
    const bookSourceUrl = String(req.query?.bookSourceUrl || '')
    if (!bookSourceUrl) return fail('缺少书源地址')
    // 只看自己书源的变量，且只回「是否已设置+长度」，变量值常含密钥不回明文
    if (!store.getSource(bookSourceUrl)) return ok({})
    const vars = readSourceVars(currentUserId(), bookSourceUrl, dataDir)
    const masked = {}
    for (const [name, value] of Object.entries(vars)) {
      masked[name] = { set: Boolean(value), length: String(value ?? '').length }
    }
    return ok(masked)
  })

  /** 一键禁用没有搜索能力的书源（既没有 html 也没有 searchUrl） */
  app.post('/reader3/disableUnsearchableSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const all = store.listSources()
  const useless = all.filter((source) => !isSearchableSource(source))
    for (const source of useless) store.saveSource({ ...source, enabled: false })
    return ok({ total: all.length, disabled: useless.length })
  })

  app.post('/reader3/getInvalidBookSources', async () => ok(store.listSources().filter((source) => source.invalid === true).map(sanitizeSource)))

  app.post('/reader3/deleteInvalidBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const invalid = store.listSources().filter((source) => source.invalid === true)
    let deleted = 0
    for (const source of invalid) if (store.deleteSource(source.bookSourceUrl)) deleted += 1
    return ok({ deleted })
  })
  app.post('/reader3/exploreBookGlobal', async () => ok({ books: [], lastIndex: -1, hasMore: false }))
  app.post('/reader3/setAsDefaultBookSources', async () => fail('单用户部署无需共享书源'))

  /** Real test: run the keyword search against each named source. */
  app.post('/reader3/testBookSources', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const { bookSourceUrls, keyword } = req.body || {}
    const word = String(keyword || '大奉').trim()
    const urls = Array.isArray(bookSourceUrls) && bookSourceUrls.length
      ? bookSourceUrls.map(String)
    : store.listSources().filter((source) => isSearchableSource(source)).map((source) => source.bookSourceUrl)
    const results = []
    for (const url of urls) {
      const source = store.getSource(url)
      if (!source) {
        results.push({ bookSourceName: url, bookSourceUrl: url, valid: false, searchOk: false, exploreOk: false, keyword: word, searchError: '书源不存在', markedInvalid: false })
        continue
      }
    const runtime = isCaySource(source)
      ? createCayRuntime(source, { timeoutMs })
      : source.html
      ? createRuntime(source, {
            name: source.bookSourceName,
            key: (source._runtime || {}).key || process.env.SOURCE_KEY || '',
            rewrites: (source._runtime || {}).rewrites || [],
            timeoutMs,
            baseUrl: source.bookSourceUrl,
            userId: currentUserId(),
          })
        : createRuleRuntime(source, { timeoutMs })
      try {
        await runtime.init()
        const books = await runtime.search(word, 1)
        const count = Array.isArray(books) ? books.length : 0
        results.push({
          bookSourceName: source.bookSourceName,
          bookSourceUrl: url,
          valid: count > 0,
          searchOk: count > 0,
          exploreOk: false,
          keyword: word,
          markedInvalid: false,
          group: source.bookSourceGroup || '',
        })
      } catch (error) {
        results.push({
          bookSourceName: source.bookSourceName,
          bookSourceUrl: url,
          valid: false,
          searchOk: false,
          exploreOk: false,
          keyword: word,
          searchError: error.message,
          markedInvalid: false,
          group: source.bookSourceGroup || '',
        })
      } finally {
        runtime.dispose()
      }
    }
    // 勾选「标记失效」时把不可用的源打上 invalid 标记，便于批量清理
    if (req.body?.markInvalid) {
      for (const item of results) {
        if (item.valid) continue
        const source = store.getSource(item.bookSourceUrl)
        if (!source) continue
        store.saveSource({ ...source, invalid: true })
        item.markedInvalid = true
      }
    }

    const valid = results.filter((item) => item.valid).length
    return ok({ total: results.length, valid, invalid: results.length - valid, markedInvalid: 0, results })
  })

  app.post('/reader3/loginBookSource', async () => fail('WebView 书源在服务端执行，登录态需在导入时提供密钥'))

  /* ------------------------------------------------------------ local books */

  app.post('/reader3/uploadTxtBook', async (req) => {
    const quota = bookQuota(req)
    if (quota) return fail(quota)
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const filename = basename(part.filename || 'local.txt')
    const text = decodeText(await part.toBuffer())
    const parsed = splitTxtChapters(text)
    if (!parsed.length) return fail('解析不出任何章节')

    const uuid = randomUUID()
    writeFileSync(join(booksDir, `${uuid}.txt`), text, 'utf8')
    const bookUrl = `local://txt/${uuid}`
    const chapters = parsed.map((chapter) => ({
      title: chapter.title,
      url: `${bookUrl}#${chapter.index}`,
      index: chapter.index,
      content: chapter.content,
    }))

    const bookName = filename.replace(/\.txt$/i, '')
    const book = store.saveBook({
      name: bookName,
      author: '',
      bookUrl,
      origin: 'local://txt',
      originName: '本地书籍',
      coverUrl: '',
      customCoverUrl: writeDefaultCover(coversDir, bookName),
      tocUrl: '',
      intro: '',
      kind: '',
      latestChapterTitle: chapters.at(-1)?.title || '',
      wordCount: String(text.replace(/\s/g, '').length),
      type: 0,
      canUpdate: false,
      group: 0,
      totalChapterNum: chapters.length,
    })
    store.saveChapters(bookUrl, 'local://txt', chapters.map(({ content, ...rest }) => rest))
    store.saveChapters(`${bookUrl}#content`, 'local://txt', chapters)
    return ok(book)
  })

  app.post('/reader3/uploadEpubBook', async (req) => {
    const quota = bookQuota(req)
    if (quota) return fail(quota)
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const filename = basename(part.filename || 'local.epub')
    let parsed
    try {
      parsed = parseEpub(new Uint8Array(await part.toBuffer()))
    } catch (error) {
      return fail(`EPUB 解析失败：${error.message}`)
    }
    if (!parsed.chapters.length) return fail('EPUB 里没有可读章节')

    const uuid = randomUUID()
    const bookUrl = `local://epub/${uuid}`
    const chapters = parsed.chapters.map((chapter, index) => ({
      title: chapter.title,
      url: `${bookUrl}#${index}`,
      index,
      content: chapter.text,
    }))

    const customCoverUrl = coverForParsed(parsed, uuid, parsed.title || filename.replace(/\.epub$/i, ''), parsed.author)

    const book = store.saveBook({
      name: parsed.title || filename.replace(/\.epub$/i, ''),
      author: parsed.author || '',
      bookUrl,
      origin: 'local://epub',
      originName: '本地书籍',
      coverUrl: '',
      customCoverUrl,
      tocUrl: '',
      intro: parsed.intro || '',
      kind: '',
      latestChapterTitle: chapters.at(-1)?.title || '',
      wordCount: String(chapters.reduce((sum, chapter) => sum + chapter.content.length, 0)),
      type: 0,
      canUpdate: false,
      group: 0,
      totalChapterNum: chapters.length,
    })
    store.saveChapters(bookUrl, 'local://epub', chapters.map(({ content, ...rest }) => rest))
    store.saveChapters(`${bookUrl}#content`, 'local://epub', chapters)
    return ok(book)
  })

  app.post('/reader3/uploadDocxBook', async (req) => {
    const quota = bookQuota(req)
    if (quota) return fail(quota)
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const filename = basename(part.filename || 'local.docx')
    let parsed
    try {
      parsed = parseDocx(new Uint8Array(await part.toBuffer()))
    } catch (error) {
      return fail(`DOCX 解析失败：${error.message}`)
    }
    if (!parsed.chapters.length) return fail('DOCX 里没有可读章节')

    const uuid = randomUUID()
    const bookUrl = `local://docx/${uuid}`
    const chapters = parsed.chapters.map((chapter, index) => ({
      title: chapter.title,
      url: `${bookUrl}#${index}`,
      index,
      content: chapter.text,
    }))
    const book = store.saveBook({
      name: parsed.title || filename.replace(/\.docx?$/i, ''),
      author: '',
      bookUrl,
      origin: 'local://docx',
      originName: '本地书籍',
      coverUrl: '',
      customCoverUrl: coverForParsed(parsed, uuid, parsed.title || filename.replace(/\.docx?$/i, ''), ''),
      tocUrl: '',
      intro: '',
      kind: '',
      latestChapterTitle: chapters.at(-1)?.title || '',
      wordCount: String(chapters.reduce((sum, chapter) => sum + chapter.content.length, 0)),
      type: 0,
      canUpdate: false,
      group: 0,
      totalChapterNum: chapters.length,
    })
    store.saveChapters(bookUrl, 'local://docx', chapters.map(({ content, ...rest }) => rest))
    store.saveChapters(`${bookUrl}#content`, 'local://docx', chapters)
    return ok(book)
  })

  app.post('/reader3/uploadMobiBook', async (req) => {
    const quota = bookQuota(req)
    if (quota) return fail(quota)
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const filename = basename(part.filename || 'local.mobi')
    let parsed
    try {
      parsed = parseMobi(new Uint8Array(await part.toBuffer()))
    } catch (error) {
      return fail(`MOBI 解析失败：${error.message}`)
    }
    if (!parsed.chapters.length) return fail('MOBI 里没有可读章节')

    const uuid = randomUUID()
    const bookUrl = `local://mobi/${uuid}`
    const chapters = parsed.chapters.map((chapter, index) => ({
      title: chapter.title,
      url: `${bookUrl}#${index}`,
      index,
      content: chapter.text,
    }))
    const book = store.saveBook({
      name: parsed.title || filename.replace(/\.(mobi|azw3?)$/i, ''),
      author: parsed.author || '',
      bookUrl,
      origin: 'local://mobi',
      originName: '本地书籍',
      coverUrl: '',
      customCoverUrl: coverForParsed(parsed, uuid, parsed.title || filename.replace(/\.(mobi|azw3?)$/i, ''), parsed.author || ''),
      tocUrl: '',
      intro: parsed.intro || '',
      kind: '',
      latestChapterTitle: chapters.at(-1)?.title || '',
      wordCount: String(chapters.reduce((sum, chapter) => sum + chapter.content.length, 0)),
      type: 0,
      canUpdate: false,
      group: 0,
      totalChapterNum: chapters.length,
    })
    store.saveChapters(bookUrl, 'local://mobi', chapters.map(({ content, ...rest }) => rest))
    store.saveChapters(`${bookUrl}#content`, 'local://mobi', chapters)
    return ok(book)
  })

  app.post('/reader3/uploadPdfBook', async (req) => {
    const quota = bookQuota(req)
    if (quota) return fail(quota)
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    const filename = basename(part.filename || 'local.pdf')
    let text
    try {
      text = extractPdfText(new Uint8Array(await part.toBuffer()))
    } catch (error) {
      return fail(`PDF 解析失败：${error.message}`)
    }

    const uuid = randomUUID()
    const bookUrl = `local://pdf/${uuid}`
    const parsed = splitTxtChapters(text)
    if (!parsed.length) return fail('PDF 里没有可读章节')
    const chapters = parsed.map((chapter, index) => ({
      title: chapter.title,
      url: `${bookUrl}#${index}`,
      index,
      content: chapter.content,
    }))
    const book = store.saveBook({
      name: filename.replace(/\.pdf$/i, ''),
      author: '',
      bookUrl,
      origin: 'local://pdf',
      originName: '本地书籍',
      coverUrl: '',
      customCoverUrl: writeDefaultCover(coversDir, filename.replace(/\.pdf$/i, '')),
      tocUrl: '',
      intro: '',
      kind: '',
      latestChapterTitle: chapters.at(-1)?.title || '',
      wordCount: String(text.replace(/\s/g, '').length),
      type: 0,
      canUpdate: false,
      group: 0,
      totalChapterNum: chapters.length,
    })
    store.saveChapters(bookUrl, 'local://pdf', chapters.map(({ content, ...rest }) => rest))
    store.saveChapters(`${bookUrl}#content`, 'local://pdf', chapters)
    return ok(book)
  })

  app.get('/reader3/getTxtTocRules', async () => ok([]))

  /* ------------------------------------------------------ unimplemented stubs */

  app.get('/reader3/getRssSources', async () => ok(store.listRssSources()))

  app.post('/reader3/saveRssSource', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    store.saveRssSource(req.body || {})
    return ok('保存成功')
  })

  app.post('/reader3/saveRssSources', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    const list = Array.isArray(req.body) ? req.body : []
    for (const source of list) store.saveRssSource(source)
    return ok('保存成功')
  })

  app.post('/reader3/deleteRssSource', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    store.deleteRssSources([req.body?.sourceUrl])
    return ok('删除成功')
  })

  app.post('/reader3/deleteRssSources', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    const list = Array.isArray(req.body) ? req.body : []
    return ok({ deleted: store.deleteRssSources(list.map((item) => item?.sourceUrl)) })
  })

  const RSS_TTL_MS = Number(process.env.RSS_TTL_MINUTES || 15) * 60 * 1000

  /** 拉取并解析一个订阅源，结果写入缓存。 */
  async function fetchRssArticles(sourceUrl, userId = currentUserId()) {
    const known = store.listRssSources(userId).find((item) => item.sourceUrl === sourceUrl)
    // 已保存的订阅源是用户显式配置，允许局域网；未保存的任意地址只许公网
    const trustedOrigins = new Set(known ? [originOf(sourceUrl)].filter(Boolean) : [])
    const response = await safeFetch(sourceUrl, {
      headers: { 'user-agent': 'reader-panghu' },
      trustedOrigins,
      maxBytes: 10 * 1024 * 1024,
    })
    if (!response.ok) throw new Error(`订阅源返回 HTTP ${response.status}`)
    const feed = parseFeed(response.buffer.toString('utf8'))
    const articles = feed.items.map((item) => ({
      ...item,
      origin: sourceUrl,
      sourceName: known?.sourceName || feed.title,
    }))
    store.saveCachedRss(sourceUrl, articles, userId)
    return { first: articles, second: null, title: feed.title }
  }

  /**
   * 刷新订阅源并写各自用户的文章缓存。
   * 传 userId 只刷该用户（接口调用）；不传刷全部用户（后台定时，
   * 此前无用户上下文只刷默认用户，其他用户订阅永不自动刷新）。
   */
  app.readerPanghuRefreshRss = async (userId = null) => {
    const userIds = userId ? [userId] : store.listUsers().map((user) => user.id)
    let refreshed = 0
    const failed = []
    for (const uid of userIds) {
      for (const source of store.listRssSources(uid)) {
        try {
          await runWithUser(uid, () => fetchRssArticles(source.sourceUrl, uid))
          refreshed += 1
        } catch (error) {
          failed.push({ sourceUrl: source.sourceUrl, error: error.message })
        }
      }
    }
    return { refreshed, failed }
  }

  app.post('/reader3/getRssArticles', async (req) => {
    const sourceUrl = String(req.body?.sourceUrl ?? '')
    if (!sourceUrl) return fail('缺少 sourceUrl')
    // 任意地址拉取需编辑 RSS 权限；普通账号只能读自己已保存的订阅源
    const known = store.listRssSources().some((item) => item.sourceUrl === sourceUrl)
    if (!known) {
      const blocked = editRssBlocked(req)
      if (blocked) return fail(blocked)
    }
    const cached = store.getCachedRss(sourceUrl)
    const fresh = cached && Date.now() - cached.fetchedAt < RSS_TTL_MS
    if (cached && fresh && !req.body?.refresh) {
      return ok({ first: cached.articles, second: null, cached: true, fetchedAt: cached.fetchedAt })
    }
    try {
      const result = await fetchRssArticles(sourceUrl)
      return ok({ ...result, cached: false })
    } catch (error) {
      // 拉取失败时退回旧缓存，总比空白好
      if (cached) return ok({ first: cached.articles, second: null, cached: true, stale: true, fetchedAt: cached.fetchedAt })
      return fail(`拉取订阅源失败：${error.message}`)
    }
  })

  app.post('/reader3/refreshRss', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    return ok(await app.readerPanghuRefreshRss(req.userId ?? currentUserId()))
  })
  /** 抓取文章正文并转成纯文本。 */
  app.post('/reader3/getRssContent', async (req) => {
    const link = String(req.body?.link || req.body?.url || '')
    if (!link) return fail('缺少文章地址')
    // 正文地址必须来自自己订阅源的文章列表或订阅源同源；任意地址需编辑权限
    const rssSources = store.listRssSources()
    const knownLink = rssSources.some((source) =>
      (store.getCachedRss(source.sourceUrl)?.articles || []).some((item) => item.link === link || item.url === link),
    )
    const sameOrigin = rssSources.some((source) => originOf(source.sourceUrl) && originOf(source.sourceUrl) === originOf(link))
    if (!knownLink && !sameOrigin) {
      const blocked = editRssBlocked(req)
      if (blocked) return fail(blocked)
    }
    try {
      const trustedOrigins = new Set(rssSources.map((source) => originOf(source.sourceUrl)).filter(Boolean))
      const response = await safeFetch(link, {
        headers: { 'user-agent': 'reader-panghu' },
        trustedOrigins,
        maxBytes: 10 * 1024 * 1024,
      })
      if (!response.ok) return fail(`文章返回 HTTP ${response.status}`)
      const html = response.buffer.toString('utf8')
      const body = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<(br|\/p|\/div|\/h[1-6]|\/li)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
      return ok(body)
    } catch (error) {
      return fail(`抓取正文失败：${error.message}`)
    }
  })

  app.post('/reader3/readRemoteRssSourceFile', async (req) => {
    const blocked = editRssBlocked(req)
    if (blocked) return fail(blocked)
    const url = String(req.body?.url ?? '')
    if (!url) return fail('缺少地址')
    try {
      const response = await safeFetch(url, {
        headers: { 'user-agent': 'reader-panghu' },
        maxBytes: 10 * 1024 * 1024,
      })
      if (!response.ok) return fail(`下载失败：HTTP ${response.status}`)
      const parsed = JSON.parse(response.buffer.toString('utf8'))
      const list = Array.isArray(parsed) ? parsed : [parsed]
      return ok(list.filter((item) => item?.sourceUrl).map((item) => JSON.stringify(item)))
    } catch (error) {
      return fail(`解析订阅源失败：${error.message}`)
    }
  })

  app.post('/reader3/readRssSourceFile', async (req) => {
    const part = await req.file?.()
    if (!part) return fail('缺少文件')
    try {
      const parsed = JSON.parse(decodeText(await part.toBuffer()))
      const list = Array.isArray(parsed) ? parsed : [parsed]
      return ok(list.filter((item) => item?.sourceUrl))
    } catch (error) {
      return fail(`解析订阅源失败：${error.message}`)
    }
  })
  /** 探索：列出该书的分类入口 */
  app.post('/reader3/getExploreKinds', async (req) => {
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    if (!source) return fail('书源不存在')
    const kinds = parseExploreKinds(source.exploreUrl || source.ruleExplore?.findUrl || '')
    if (isCaySource(source)) {
      const entries = (Array.isArray(source.explore) ? source.explore : [])
        .filter((entry) => entry && typeof entry.title === 'string' && entry.title)
        .map((entry) => ({ title: entry.title, url: entry.title, group: String(entry.group || ''), style: String(entry.style || '') }))
      return ok(entries)
    }
    return ok(kinds)
  })

  /** 探索：打开某个分类页，返回书籍列表 */
  app.post('/reader3/exploreBook', async (req) => {
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    if (!source) return fail('书源不存在')
    const categoryUrl = String(req.body?.url ?? '')
    if (!categoryUrl) return fail('缺少分类地址')
    const page = Number(req.body?.page) || 1
    const runtime = makeRuntime(source)
    try {
      await runtime.init()
      const books = await runtime.explore(categoryUrl, page)
      return ok(Array.isArray(books) ? books : [])
    } catch (error) {
      return fail(`探索失败：${error.message}`)
    } finally {
      runtime.dispose()
    }
  })

  /** 调试：逐阶段返回请求地址、原始响应与解析结果 */
  app.post('/reader3/debugSource', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    if (!source) return fail('书源不存在')
    const stage = String(req.body?.stage || 'search')
    const runtime = makeRuntime(source)
    try {
      await runtime.init()
      if (typeof runtime.debug === 'function') {
        return ok(await runtime.debug(stage, { keyword: req.body?.keyword, url: req.body?.url, page: req.body?.page }))
      }
      // WebView 书源没有原始 HTML 可看，直接返回解析结果
      const parsed =
        stage === 'search'
          ? { books: (await runtime.search(String(req.body?.keyword || ''), 1)).slice(0, 5) }
          : stage === 'info'
            ? { info: await runtime.info(String(req.body?.url || '')) }
            : stage === 'toc'
              ? { chapters: (await runtime.chapter(String(req.body?.url || ''))).slice(0, 10) }
              : { content: String(await runtime.content(String(req.body?.url || ''))).slice(0, 500) }
      return ok({ stage, ok: true, request: String(req.body?.url || ''), raw: '', parsed, elapsedMs: 0, error: '', logs: Array.isArray(runtime.logs) ? runtime.logs.slice(-25) : [] })
    } catch (error) {
      return ok({ stage, ok: false, request: String(req.body?.url || ''), raw: '', parsed: null, elapsedMs: 0, error: error.message, logs: Array.isArray(runtime.logs) ? runtime.logs.slice(-25) : [] })
    } finally {
      runtime.dispose()
    }
  })

  /** 启用 / 禁用书源 */
  app.post('/reader3/setSourceEnabled', async (req) => {
    const blocked = editSourcesBlocked(req)
    if (blocked) return fail(blocked)
    const source = store.getSource(String(req.body?.bookSourceUrl ?? ''))
    if (!source) return fail('书源不存在')
    store.saveSource({ ...source, enabled: Boolean(req.body?.enabled) })
    return ok({ saved: true, enabled: Boolean(req.body?.enabled) })
  })

  /** 备份包：书架 + 书源 + 分组 + 用户配置。 */
  const buildBackup = () => ({
    format: 'reader-panghu-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    books: store.listBooks(),
    sources: store.listSources(),
    groups: store.listGroups(),
    config: store.getUserConfig(),
  })

  const authHeader = (username, password) =>
    username ? { authorization: `Basic ${Buffer.from(`${username}:${password || ''}`).toString('base64')}` } : {}

  /** 备份到 WebDAV：PUT 一个 JSON 文件。 */
  app.post('/reader3/webdavBackup', async (req) => {
    const blocked = webdavBlocked(req)
    if (blocked) return fail(blocked)
    const { url, username, password } = req.body || {}
    if (!url) return fail('缺少 WebDAV 地址')
    const payload = JSON.stringify(buildBackup())
    try {
      const response = await fetch(String(url), {
        method: 'PUT',
        headers: { 'content-type': 'application/json; charset=utf-8', ...authHeader(username, password) },
        body: payload,
      })
      if (!response.ok) return fail(`WebDAV 返回 HTTP ${response.status}`)
      return ok({ uploaded: true, bytes: Buffer.byteLength(payload) })
    } catch (error) {
      return fail(`备份失败：${error.message}`)
    }
  })

  /** 从 WebDAV 恢复：GET 备份文件并写回本地库。 */
  app.post('/reader3/webdavRestore', async (req) => {
    const blocked = webdavBlocked(req)
    if (blocked) return fail(blocked)
    const { url, username, password } = req.body || {}
    if (!url) return fail('缺少 WebDAV 地址')
    let backup
    try {
      const response = await fetch(String(url), { headers: authHeader(username, password) })
      if (!response.ok) return fail(`WebDAV 返回 HTTP ${response.status}`)
      backup = JSON.parse(await response.text())
    } catch (error) {
      return fail(`读取备份失败：${error.message}`)
    }
    if (backup?.format !== 'reader-panghu-backup') return fail('不是 reader-panghu 的备份文件')

    const perms = permissionsFor(store, req)
    if (perms.bookLimit) {
      const existing = new Set(store.listBooks().map((book) => book.bookUrl))
      const incoming = (backup.books || []).filter((book) => book.bookUrl && !existing.has(book.bookUrl)).length
      if (store.countBooks() + incoming > perms.bookLimit) {
        return fail(`书架最多 ${perms.bookLimit} 本，恢复包会超出上限`)
      }
    }
    let restoredSources = 0
    if (perms.allowEditSources) {
      for (const source of backup.sources || []) {
        store.saveSource(source)
        restoredSources += 1
      }
    }
    for (const book of backup.books || []) store.saveBook(book)
    for (const group of backup.groups || []) store.saveGroup(group)
    if (backup.config) store.saveUserConfig(backup.config)
    return ok({
      restored: {
        books: (backup.books || []).length,
        sources: restoredSources,
        groups: (backup.groups || []).length,
      },
    })
  })

  app.get('/reader3/getWebdavFileList', async () => ok([]))
  app.get('/reader3/getWebdavFile', async () => ok(''))
  app.post('/reader3/uploadFileToWebdav', async () => fail('WebDAV 文件浏览尚未接入；备份请用 /reader3/webdavBackup'))
  app.post('/reader3/deleteWebdavFile', async () => fail('WebDAV 文件浏览尚未接入'))
  app.post('/reader3/deleteWebdavFileList', async () => fail('WebDAV 文件浏览尚未接入'))
  app.post('/reader3/addUser', async () => fail('多用户请用 /reader3/register'))
  app.post('/reader3/updateUser', async () => fail('单用户部署不支持多用户'))
  app.post('/reader3/deleteUsers', async () => fail('单用户部署不支持多用户'))

  app.get('/reader3/getAvailableBookSourceSSE', async (req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    reply.raw.write(`data: ${JSON.stringify(ok({ books: [], lastIndex: -1, hasMore: false }))}\n\n`)
    reply.raw.write('event: end\ndata: {}\n\n')
    reply.raw.end()
  })

  app.get('/reader3/cacheBookSSE', async (_req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    reply.raw.write('event: end\ndata: {}\n\n')
    reply.raw.end()
  })

  app.get('/reader3/searchBookSourceSSE', async (req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    reply.raw.write('event: end\ndata: {}\n\n')
    reply.raw.end()
  })

  /**
   * 未实现路由回真 404（信封不变）：iOS 靠 HTTP 404 判断老后端缺端点并
   * 回退旧接口，此前回 200+isSuccess:false 会吞掉回退、契约断裂。
   */
  app.all('/reader3/*', async (req, reply) => reply.code(404).send(fail(`接口尚未实现：${req.url}`)))
}
