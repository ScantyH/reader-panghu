/**
 * 阅读增强：换源、阅读统计、定时检查、WebDAV 目录浏览。
 */

import { evaluateRule } from './legado-rule.js'
import { makeRuntime } from './source-tools.js'
import { isSearchableSource } from './cay-source-format.js'
import { permissionsFor } from './user-perms.js'

const ok = (data) => ({ isSuccess: true, errorMsg: '', data })
const fail = (errorMsg) => ({ isSuccess: false, errorMsg, data: null })

const DAY = 24 * 60 * 60 * 1000

export function registerReadingExtras(app, { store, dataDir, options = {} }) {
  /* ------------------------------------------------------------- 阅读统计 */

  // 统计落在 user_config 里，重启不丢
  const todayKey = () => new Date().toISOString().slice(0, 10)
  const loadStats = () => {
    const config = store.getUserConfig() || {}
    return config.readingDays && typeof config.readingDays === 'object' ? { ...config.readingDays } : {}
  }
  const saveStats = (days) => {
    const config = store.getUserConfig() || {}
    store.saveUserConfig({ ...config, readingDays: days })
  }

  const bumpStats = (bookUrl, seconds, chapters) => {
    const date = todayKey()
    const days = loadStats()
    const entry = days[date] || { seconds: 0, chapters: 0, date }
    entry.seconds += Math.max(0, Math.min(Number(seconds) || 0, 3600))
    entry.chapters += Math.max(0, Math.min(Number(chapters) || 0, 100))
    days[date] = entry
    saveStats(days)
    const book = store.getBook(String(bookUrl || ''))
    if (book) {
      store.saveBook({ ...book, readingSeconds: (Number(book.readingSeconds) || 0) + (Number(seconds) || 0) })
    }
    return entry
  }

  app.post('/reader3/saveReadingTime', async (req) => {
    const entry = bumpStats(req.body?.bookUrl, req.body?.seconds, req.body?.chapters)
    return ok(entry)
  })

  app.get('/reader3/getReadingStats', async () => {
    const days = Object.values(loadStats()).sort((a, b) => a.date.localeCompare(b.date)).slice(-30)
    const totalSeconds = days.reduce((sum, item) => sum + item.seconds, 0)
    const totalChapters = days.reduce((sum, item) => sum + item.chapters, 0)
    const shelf = store.listBooks()
    return ok({
      days,
      totalSeconds,
      totalChapters,
      books: shelf.length,
      finished: shelf.filter((book) => {
        const total = Number(book.totalChapterNum || 0)
        return total > 0 && Number(book.durChapterIndex || 0) >= total - 1
      }).length,
    })
  })

  /* ----------------------------------------------------------------- 换源 */

  /**
   * 为当前书籍找其它可用来源：按书名（可选作者）在其它书源里搜索。
   * 只搜索、不落库，避免污染书架。
   */
  app.post('/reader3/getAvailableBookSource', async (req) => {
    const { name, author, origin, resultLimit = 8, bundles } = req.body || {}
    const title = String(name || '').trim()
    if (!title) return fail('缺少书名')
    if (/^local:\/\//i.test(String(origin || ''))) return fail('本地书籍不需要换源')

    const bundleSet = new Set(Array.isArray(bundles) ? bundles.map((name) => String(name)) : [])
    let candidates = store
      .listSources()
      .filter((source) => source.enabled !== false && source.bookSourceUrl !== origin)
    .filter((source) => isSearchableSource(source))
    if (bundleSet.size) candidates = candidates.filter((source) => bundleSet.has(String(source._bundle || '未归类')))

    const limit = Math.max(1, Math.min(30, Number(resultLimit) || 8))
    const books = []
    let cursor = 0
    const worker = async () => {
      while (books.length < limit) {
        const index = cursor++
        if (index >= candidates.length) return
        const source = candidates[index]
        try {
          const runtime = makeRuntime(source)
          await runtime.init()
          try {
            const found = await Promise.race([
              runtime.search(title, 1),
              new Promise((_, reject) => setTimeout(() => reject(new Error('搜索超时')), 10000)),
            ])
            for (const book of Array.isArray(found) ? found : []) {
              if (String(book.name || '').trim() !== title) continue
              if (author && book.author && !book.author.includes(String(author)) && !String(author).includes(book.author)) continue
              books.push({
                name: book.name,
                author: book.author,
                bookUrl: book.bookUrl,
                tocUrl: book.tocUrl || '',
                origin: source.bookSourceUrl,
                originName: source.bookSourceName,
                coverUrl: book.coverUrl,
              })
              if (books.length >= limit) break
            }
          } finally {
            runtime.dispose()
          }
        } catch {
          // 单个源失败不影响其它源
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker))
    return ok({ books })
  })

  /* ------------------------------------------------------- 定时检查章节更新 */

  // 每 24 小时随机跑 18 次，避开固定整点，减少书源集中请求
  const runsPerDay = Math.max(0, Math.floor(Number(process.env.CHAPTER_CHECK_RUNS_PER_DAY ?? 18)))
  let autoCheckRunning = false

  const autoCheck = async () => {
    const books = store
      .listBooks()
      .filter((book) => !/^local:\/\/(txt|epub|docx|mobi|pdf)$/.test(String(book.origin || '')))
      .slice(0, 20)
    for (const book of books) {
      const runtime = makeRuntime(store.getSource(book.origin) || {})
      try {
        await runtime.init()
        const chapters = await runtime.chapter(book.tocUrl || book.bookUrl)
        const list = Array.isArray(chapters) ? chapters : []
        if (!list.length) continue
        const before = Number(book.totalChapterNum || 0)
        if (list.length > before) {
          store.saveBook({
            ...book,
            totalChapterNum: list.length,
            latestChapterTitle: list.at(-1)?.name || list.at(-1)?.title || book.latestChapterTitle || '',
            hasUpdate: true,
            newChapterCount: list.length - before,
            lastCheckTime: Date.now(),
          })
          app.log.info(`[chapter-check] ${book.name} 新增 ${list.length - before} 章`)
        } else {
          store.saveBook({ ...book, lastCheckTime: Date.now() })
        }
      } catch {
        /* 单本失败跳过 */
      } finally {
        try {
          runtime.dispose()
        } catch {
          /* ignore */
        }
      }
    }
  }

  const scheduleRandomChecks = () => {
    if (!runsPerDay) return
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const points = Array.from({ length: runsPerDay }, () => now + Math.floor(Math.random() * day)).sort((a, b) => a - b)
    points.forEach((at, index) => {
      const timer = setTimeout(async () => {
        if (!autoCheckRunning) {
          autoCheckRunning = true
          try {
            await autoCheck()
          } catch (error) {
            app.log.warn(`[chapter-check] ${error.message}`)
          } finally {
            autoCheckRunning = false
          }
        }
        if (index === points.length - 1) scheduleRandomChecks()
      }, Math.max(1000, at - now))
      timer.unref?.()
    })
    app.log.info(`[chapter-check] 未来 24 小时随机检查 ${runsPerDay} 次`)
  }
  scheduleRandomChecks()

  /* --------------------------------------------------------- WebDAV 浏览 */

  const davAuth = (username, password) =>
    username ? { authorization: `Basic ${Buffer.from(`${username}:${password || ''}`).toString('base64')}` } : {}

  app.post('/reader3/webdavList', async (req) => {
    if (!permissionsFor(store, req).allowWebdav) return fail('当前账号没有使用 WebDAV 的权限，请联系管理员')
    const { url, username, password } = req.body || {}
    if (!url) return fail('缺少 WebDAV 地址')
    try {
      const response = await fetch(String(url), {
        method: 'PROPFIND',
        headers: { depth: '1', 'content-type': 'application/xml', ...davAuth(username, password) },
        signal: AbortSignal.timeout(30000),
      })
      if (!response.ok) return fail(`WebDAV 返回 HTTP ${response.status}`)
      const xml = await response.text()
      const entries = [...xml.matchAll(/<[^>]*:response[\s\S]*?<\/[^>]*:response>/gi)].map((match) => {
        const block = match[0]
        const href = /<[^>]*:href[^>]*>([\s\S]*?)<\/[^>]*:href>/i.exec(block)?.[1] || ''
        const isDir = /<[^>]*:collection\s*\/?>/i.test(block)
        const size = Number(/<[^>]*:getcontentlength[^>]*>(\d+)</i.exec(block)?.[1] || 0)
        const modified = /<[^>]*:getlastmodified[^>]*>([\s\S]*?)</i.exec(block)?.[1] || ''
        return { href: decodeURIComponent(href), isDir, size, modified }
      })
      return ok({ entries: entries.filter((entry) => entry.href) })
    } catch (error) {
      return fail(`WebDAV 浏览失败：${error.message}`)
    }
  })
}
