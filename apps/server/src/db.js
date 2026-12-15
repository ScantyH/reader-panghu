/**
 * Persistence layer.
 *
 * Uses the SQLite implementation built into Node (`node:sqlite`), so the image
 * needs no native build step. Books and book sources are stored as JSON
 * documents keyed by (user, url), which mirrors the Legado data model: readers
 * and the UI exchange whole objects, not column sets.
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'

export const DEFAULT_USER_ID = 1

/**
 * 当前请求的用户。由 auth 在 onRequest 钩子里注入，
 * 单用户模式下始终回落到 DEFAULT_USER_ID，行为与改造前一致。
 */
const userContext = new AsyncLocalStorage()

export function runWithUser(userId, fn) {
  return userContext.run({ userId: Number(userId) || DEFAULT_USER_ID }, fn)
}

export function currentUserId() {
  return userContext.getStore()?.userId ?? DEFAULT_USER_ID
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  book_limit INTEGER NOT NULL DEFAULT 0,
  source_limit INTEGER NOT NULL DEFAULT 0,
  allow_webdav INTEGER NOT NULL DEFAULT 0,
  allow_warehouse INTEGER NOT NULL DEFAULT 0,
  allow_edit_sources INTEGER NOT NULL DEFAULT 0,
  allow_edit_rss INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  avatar TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS book_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  book_source_url TEXT NOT NULL,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, book_source_url)
);

CREATE TABLE IF NOT EXISTS source_order (
  user_id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS warehouse_order (
  user_id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  book_url TEXT NOT NULL,
  origin TEXT NOT NULL,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, book_url)
);

CREATE TABLE IF NOT EXISTS chapters (
  user_id INTEGER NOT NULL,
  book_url TEXT NOT NULL,
  origin TEXT NOT NULL,
  json TEXT NOT NULL,
  cached_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_url, origin)
);

CREATE TABLE IF NOT EXISTS chapter_text (
  user_id INTEGER NOT NULL,
  book_url TEXT NOT NULL,
  origin TEXT NOT NULL,
  chapter_url TEXT NOT NULL,
  content TEXT NOT NULL,
  cached_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_url, chapter_url)
);

CREATE TABLE IF NOT EXISTS rss_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  json TEXT NOT NULL,
  UNIQUE (user_id, source_url)
);

CREATE TABLE IF NOT EXISTS rss_articles (
  user_id INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source_url)
);

CREATE TABLE IF NOT EXISTS book_groups (
  user_id INTEGER NOT NULL,
  group_id INTEGER NOT NULL,
  group_name TEXT NOT NULL,
  order_no INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, group_id)
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  book_url TEXT NOT NULL,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS replace_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  json TEXT NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS user_config (
  user_id INTEGER PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  boot_id TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_books_user ON books (user_id);
CREATE INDEX IF NOT EXISTS idx_sources_user ON book_sources (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_at);
`

/**
 * 缓存表按用户隔离迁移（目录/正文/RSS 文章此前无 user_id，多用户共用
 * 同一 bookUrl 时删书/清缓存/删账号会串删他人缓存）。
 * 存量行按归属复制：chapters/chapter_text 复制给每个拥有该书的用户
 * （chapter_text 的 book_url 是 `origin|bookUrl` 复合键，剥掉 origin 前缀
 * 再匹配；本地书 `#content` 目录剥掉后缀匹配），rss_articles 复制给每个
 * 订阅该源的用户；无人认领的行归默认用户（单用户时期数据不丢）。
 * 幂等：已有 user_id 列直接跳过。整个迁移一个事务。
 */
function migrateCacheTablesToPerUser(db) {
  const hasColumn = (table, column) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)
  const pending = ['chapters', 'chapter_text', 'rss_articles'].filter((table) => !hasColumn(table, 'user_id'))
  if (!pending.length) return
  db.exec('BEGIN')
  try {
    if (pending.includes('chapters')) {
      db.exec(`
        CREATE TABLE chapters_new (
          user_id INTEGER NOT NULL, book_url TEXT NOT NULL, origin TEXT NOT NULL,
          json TEXT NOT NULL, cached_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, book_url, origin)
        );
        INSERT OR IGNORE INTO chapters_new (user_id, book_url, origin, json, cached_at)
          SELECT b.user_id, c.book_url, c.origin, c.json, c.cached_at
            FROM chapters c JOIN books b
              ON b.book_url = CASE WHEN c.book_url LIKE '%#content'
                                    THEN substr(c.book_url, 1, length(c.book_url) - 8)
                                    ELSE c.book_url END;
        INSERT OR IGNORE INTO chapters_new (user_id, book_url, origin, json, cached_at)
          SELECT ${DEFAULT_USER_ID}, c.book_url, c.origin, c.json, c.cached_at FROM chapters c
           WHERE NOT EXISTS (SELECT 1 FROM books b WHERE b.book_url =
             CASE WHEN c.book_url LIKE '%#content' THEN substr(c.book_url, 1, length(c.book_url) - 8)
                  ELSE c.book_url END);
        DROP TABLE chapters;
        ALTER TABLE chapters_new RENAME TO chapters;
      `)
    }
    if (pending.includes('chapter_text')) {
      db.exec(`
        CREATE TABLE chapter_text_new (
          user_id INTEGER NOT NULL, book_url TEXT NOT NULL, origin TEXT NOT NULL,
          chapter_url TEXT NOT NULL, content TEXT NOT NULL, cached_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, book_url, chapter_url)
        );
        INSERT OR IGNORE INTO chapter_text_new (user_id, book_url, origin, chapter_url, content, cached_at)
          SELECT b.user_id, t.book_url, t.origin, t.chapter_url, t.content, t.cached_at
            FROM chapter_text t JOIN books b
              ON t.book_url = b.origin || '|' || b.book_url OR t.book_url = b.book_url;
        INSERT OR IGNORE INTO chapter_text_new (user_id, book_url, origin, chapter_url, content, cached_at)
          SELECT ${DEFAULT_USER_ID}, t.book_url, t.origin, t.chapter_url, t.content, t.cached_at FROM chapter_text t
           WHERE NOT EXISTS (SELECT 1 FROM books b
                              WHERE t.book_url = b.origin || '|' || b.book_url OR t.book_url = b.book_url);
        DROP TABLE chapter_text;
        ALTER TABLE chapter_text_new RENAME TO chapter_text;
      `)
    }
    if (pending.includes('rss_articles')) {
      db.exec(`
        CREATE TABLE rss_articles_new (
          user_id INTEGER NOT NULL, source_url TEXT NOT NULL,
          json TEXT NOT NULL, fetched_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, source_url)
        );
        INSERT OR IGNORE INTO rss_articles_new (user_id, source_url, json, fetched_at)
          SELECT r.user_id, a.source_url, a.json, a.fetched_at
            FROM rss_articles a JOIN rss_sources r ON r.source_url = a.source_url;
        INSERT OR IGNORE INTO rss_articles_new (user_id, source_url, json, fetched_at)
          SELECT ${DEFAULT_USER_ID}, a.source_url, a.json, a.fetched_at FROM rss_articles a
           WHERE NOT EXISTS (SELECT 1 FROM rss_sources r WHERE r.source_url = a.source_url);
        DROP TABLE rss_articles;
        ALTER TABLE rss_articles_new RENAME TO rss_articles;
      `)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA)
  migrateCacheTablesToPerUser(db)
  // 老库补 role 列（多用户之前建的库没有这一列）
  try {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")
  } catch {
    /* 已存在 */
  }
  // 老库补 boot_id：重启后旧会话不再有效
  try {
    db.exec("ALTER TABLE sessions ADD COLUMN boot_id TEXT NOT NULL DEFAULT ''")
  } catch {
    /* 已存在 */
  }
  // 老库补齐子账号配额与权限列；配额 0 表示不限，开关默认关（最小权限，管理员按需放开）
  for (const [column, ddl] of [
    ['book_limit', 'INTEGER NOT NULL DEFAULT 0'],
    ['source_limit', 'INTEGER NOT NULL DEFAULT 0'],
    ['allow_webdav', 'INTEGER NOT NULL DEFAULT 0'],
    ['allow_warehouse', 'INTEGER NOT NULL DEFAULT 0'],
    ['allow_edit_sources', 'INTEGER NOT NULL DEFAULT 0'],
    ['allow_edit_rss', 'INTEGER NOT NULL DEFAULT 0'],
    ['note', "TEXT NOT NULL DEFAULT ''"],
    ['sort_order', 'INTEGER NOT NULL DEFAULT 0'],
    ['avatar', "TEXT NOT NULL DEFAULT ''"],
  ]) {
    try {
      db.exec(`ALTER TABLE users ADD COLUMN ${column} ${ddl}`)
    } catch {
      /* 已存在 */
    }
  }
  const hasUsers = Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n) > 0
  if (!hasUsers) {
    db.prepare('INSERT OR IGNORE INTO users (id, username, password, created_at) VALUES (?, ?, ?, ?)').run(
      DEFAULT_USER_ID,
      'reader',
      null,
      Date.now(),
    )
    db.prepare('INSERT OR IGNORE INTO book_groups (user_id, group_id, group_name, order_no) VALUES (?, ?, ?, ?)').run(
      DEFAULT_USER_ID,
      0,
      '全部',
      0,
    )
  }
  return new Store(db)
}

class Store {
  constructor(db) {
    this.db = db
  }

  /* ------------------------------------------------------------- book sources */

  listSources(userId = currentUserId()) {
    const rows = this.db
      .prepare('SELECT json FROM book_sources WHERE user_id = ? ORDER BY id')
      .all(userId)
    const sources = rows.map((row) => JSON.parse(row.json))
    const order = this.getSourceOrder(userId)
    const rank = new Map(order.map((url, index) => [url, index]))
    return sources.sort((a, b) => {
      const ai = rank.get(a.bookSourceUrl)
      const bi = rank.get(b.bookSourceUrl)
      // 手动排序优先；没排过的 WebView 书源排前面，再按导入顺序
      if (ai !== undefined || bi !== undefined) return (ai ?? Number.MAX_SAFE_INTEGER) - (bi ?? Number.MAX_SAFE_INTEGER)
      return Number(Boolean(b.html)) - Number(Boolean(a.html))
    })
  }

  getSourceOrder(userId = currentUserId()) {
    const row = this.db.prepare('SELECT json FROM source_order WHERE user_id = ?').get(userId)
    if (!row) return []
    try {
      const value = JSON.parse(row.json)
      return Array.isArray(value) ? value.map((item) => String(item)) : []
    } catch {
      return []
    }
  }

  saveSourceOrder(urls, userId = currentUserId()) {
    const list = Array.isArray(urls) ? [...new Set(urls.map((url) => String(url)))] : []
    this.db
      .prepare(
        `INSERT INTO source_order (user_id, json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(list), Date.now())
    return list
  }

  getWarehouseOrder(userId = currentUserId()) {
    const row = this.db.prepare('SELECT json FROM warehouse_order WHERE user_id = ?').get(userId)
    if (!row) return {}
    try {
      const value = JSON.parse(row.json)
      return value && typeof value === 'object' ? value : {}
    } catch {
      return {}
    }
  }

  saveWarehouseOrder(order, userId = currentUserId()) {
    this.db
      .prepare(
        `INSERT INTO warehouse_order (user_id, json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(order || {}), Date.now())
    return order
  }

  getSource(bookSourceUrl, userId = currentUserId()) {
    const row = this.db
      .prepare('SELECT json FROM book_sources WHERE user_id = ? AND book_source_url = ?')
      .get(userId, bookSourceUrl)
    return row ? JSON.parse(row.json) : null
  }

  saveSource(source, userId = currentUserId()) {
    const url = String(source.bookSourceUrl || '')
    if (!url) throw new Error('bookSourceUrl is required')
    this.db
      .prepare(
        `INSERT INTO book_sources (user_id, book_source_url, json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, book_source_url) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(userId, url, JSON.stringify(source), Date.now())
    return source
  }

  saveSources(sources, userId = currentUserId()) {
    for (const source of sources) this.saveSource(source, userId)
    return sources.length
  }

  deleteSource(bookSourceUrl, userId = currentUserId()) {
    const result = this.db
      .prepare('DELETE FROM book_sources WHERE user_id = ? AND book_source_url = ?')
      .run(userId, bookSourceUrl)
    return result.changes > 0
  }

  deleteSources(urls, userId = currentUserId()) {
    let deleted = 0
    for (const url of urls) if (this.deleteSource(url, userId)) deleted += 1
    return deleted
  }

  deleteAllSources(userId = currentUserId()) {
    const result = this.db.prepare('DELETE FROM book_sources WHERE user_id = ?').run(userId)
    return result.changes
  }

  /* -------------------------------------------------------------------- books */

  listBooks(userId = currentUserId()) {
    const rows = this.db
      .prepare(`SELECT json FROM books WHERE user_id = ? ORDER BY json_extract(json, '$.durChapterTime') DESC`)
      .all(userId)
    return rows.map((row) => JSON.parse(row.json))
  }

  getBook(bookUrl, userId = currentUserId()) {
    const row = this.db.prepare('SELECT json FROM books WHERE user_id = ? AND book_url = ?').get(userId, bookUrl)
    return row ? JSON.parse(row.json) : null
  }

  saveBook(book, userId = currentUserId()) {
    const url = String(book.bookUrl || '')
    if (!url) throw new Error('bookUrl is required')
    const origin = String(book.origin || '')
    const existing = this.getBook(url, userId)
    const addedAt = existing ? Number(existing.addedAt || book.addedAt || 0) : Number(book.addedAt || Date.now())
    const merged = {
      ...existing,
      ...book,
      bookUrl: url,
      origin: origin || existing?.origin || '',
      addedAt,
    }
    this.db
      .prepare(
        `INSERT INTO books (user_id, book_url, origin, json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, book_url) DO UPDATE SET origin = excluded.origin, json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(userId, url, merged.origin, JSON.stringify(merged), Date.now())
    return merged
  }

  saveBooks(books, userId = currentUserId()) {
    return books.map((book) => this.saveBook(book, userId))
  }

  /**
   * Progress is the multi-device sync primitive, and the server is authoritative:
   * a write that carries a clientUpdatedAt older than what we already stored is
   * rejected so a stale web/APP client cannot roll back newer progress. The
   * returned book always holds the value the client should adopt.
   *
   * `position` is the character offset inside the chapter text (Legado's
   * durChapterPos), so it survives layout differences between web and app.
   * `device` only labels the writer for cross-device UI hints.
   */
  saveProgress({ bookUrl, index, position, clientUpdatedAt, chapterTitle, device }, userId = currentUserId()) {
    const book = this.getBook(bookUrl, userId)
    if (!book) return null
    const storedAt = Number(book.durChapterTime || 0)
    if (clientUpdatedAt !== undefined && Number(clientUpdatedAt) <= storedAt) {
      return { ...book, progressAccepted: false }
    }
    const updated = {
      ...book,
      durChapterIndex: Number(index) || 0,
      durChapterPos: Number(position) || 0,
      durChapterTime: Date.now(),
      durChapterTitle: String(chapterTitle || '').trim() || book.durChapterTitle || '',
      lastDevice: String(device || book.lastDevice || '').slice(0, 40),
    }
    this.saveBook(updated, userId)
    return { ...updated, progressAccepted: true }
  }

  deleteBook(bookUrl, userId = currentUserId()) {
    const result = this.db.prepare('DELETE FROM books WHERE user_id = ? AND book_url = ?').run(userId, bookUrl)
    // 只删本人的目录/本地正文缓存，他人同 bookUrl 的缓存不受影响
    this.db.prepare('DELETE FROM chapters WHERE user_id = ? AND book_url IN (?, ?)').run(userId, bookUrl, `${bookUrl}#content`)
    return result.changes > 0
  }

  /** 批量移组（单事务）：返回 {moved, notFound, groupId}，找不到的不报错。 */
  saveBookGroupIds(bookUrls, groupId, userId = currentUserId()) {
    const gid = Number(groupId) || 0
    const urls = [...new Set((Array.isArray(bookUrls) ? bookUrls : []).map((url) => String(url ?? '')).filter(Boolean))]
    const movedBooks = []
    const notFound = []
    this.db.exec('BEGIN')
    try {
      for (const url of urls) {
        const book = this.getBook(url, userId)
        if (!book) {
          notFound.push(url)
          continue
        }
        movedBooks.push(this.saveBook({ ...book, group: gid }, userId))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return { moved: movedBooks.length, notFound, groupId: gid, books: movedBooks }
  }

  deleteBooks(urls, userId = currentUserId()) {
    let deleted = 0
    for (const url of urls) if (this.deleteBook(url, userId)) deleted += 1
    return deleted
  }

  /* ----------------------------------------------------------------- chapters */

  getChapters(bookUrl, origin, userId = currentUserId()) {
    const row = this.db
      .prepare('SELECT json FROM chapters WHERE user_id = ? AND book_url = ? AND origin = ?')
      .get(userId, bookUrl, origin)
    return row ? JSON.parse(row.json) : null
  }

  /** 只取某一章的标题，避免为了书架显示而反序列化整本目录。 */
  getChapterTitle(bookUrl, origin, index = 0, userId = currentUserId()) {
    const row = this.db
      .prepare(
        `SELECT json_extract(json, '$[' || ? || '].title') AS title FROM chapters
          WHERE user_id = ? AND book_url = ? AND origin = ?`,
      )
      .get(String(Math.max(0, Math.floor(Number(index) || 0))), userId, bookUrl, origin)
    return row?.title ? String(row.title) : ''
  }

  saveChapters(bookUrl, origin, chapters, userId = currentUserId()) {
    this.db
      .prepare(
        `INSERT INTO chapters (user_id, book_url, origin, json, cached_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, book_url, origin) DO UPDATE SET json = excluded.json, cached_at = excluded.cached_at`,
      )
      .run(userId, bookUrl, origin, JSON.stringify(chapters), Date.now())
    return chapters
  }

  /** 只删本人的目录缓存；给了 origin 只删该源的（换源时别误删刚存的新目录）。 */
  deleteChapters(bookUrl, userId = currentUserId(), origin = null) {
    if (origin === null || origin === undefined) {
      return this.db.prepare('DELETE FROM chapters WHERE user_id = ? AND book_url = ?').run(userId, bookUrl).changes
    }
    return this.db
      .prepare('DELETE FROM chapters WHERE user_id = ? AND book_url = ? AND origin = ?')
      .run(userId, bookUrl, String(origin)).changes
  }

  countChapters(bookUrl, origin, userId = currentUserId()) {
    const chapters = this.getChapters(bookUrl, origin, userId)
    return Array.isArray(chapters) ? chapters.length : 0
  }

  /* -------------------------------------------------------------- rss sources */

  listRssSources(userId = currentUserId()) {
    return this.db.prepare('SELECT json FROM rss_sources WHERE user_id = ? ORDER BY id').all(userId).map((row) => JSON.parse(row.json))
  }

  saveRssSource(source, userId = currentUserId()) {
    const url = String(source?.sourceUrl || '')
    if (!url) throw new Error('sourceUrl is required')
    this.db
      .prepare(
        `INSERT INTO rss_sources (user_id, source_url, json) VALUES (?, ?, ?)
         ON CONFLICT (user_id, source_url) DO UPDATE SET json = excluded.json`,
      )
      .run(userId, url, JSON.stringify({ ...source, sourceUrl: url }))
    return source
  }

  deleteRssSources(urls, userId = currentUserId()) {
    let deleted = 0
    for (const url of urls) {
      deleted += this.db.prepare('DELETE FROM rss_sources WHERE user_id = ? AND source_url = ?').run(userId, String(url)).changes
      // 删订阅连带删本人的文章缓存，他人同源缓存保留
      this.db.prepare('DELETE FROM rss_articles WHERE user_id = ? AND source_url = ?').run(userId, String(url))
    }
    return deleted
  }

  getCachedRss(sourceUrl, userId = currentUserId()) {
    const row = this.db
      .prepare('SELECT json, fetched_at FROM rss_articles WHERE user_id = ? AND source_url = ?')
      .get(userId, String(sourceUrl))
    return row ? { articles: JSON.parse(row.json), fetchedAt: row.fetched_at } : null
  }

  saveCachedRss(sourceUrl, articles, userId = currentUserId()) {
    this.db
      .prepare(
        `INSERT INTO rss_articles (user_id, source_url, json, fetched_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, source_url) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`,
      )
      .run(userId, String(sourceUrl), JSON.stringify(articles), Date.now())
    return articles
  }

  /* -------------------------------------------------------- chapter caching */

  getChapterText(bookUrl, chapterUrl, userId = currentUserId()) {
    const row = this.db
      .prepare('SELECT content FROM chapter_text WHERE user_id = ? AND book_url = ? AND chapter_url = ?')
      .get(userId, bookUrl, chapterUrl)
    return row ? row.content : null
  }

  saveChapterText(bookUrl, origin, chapterUrl, content, userId = currentUserId()) {
    this.db
      .prepare(
        `INSERT INTO chapter_text (user_id, book_url, origin, chapter_url, content, cached_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, book_url, chapter_url)
         DO UPDATE SET origin = excluded.origin, content = excluded.content, cached_at = excluded.cached_at`,
      )
      .run(userId, bookUrl, origin, chapterUrl, content, Date.now())
    return content
  }

  countChapterTexts(bookUrl, userId = currentUserId()) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM chapter_text WHERE user_id = ? AND book_url = ?').get(userId, bookUrl).n
  }

  clearChapterTexts(bookUrl, userId = currentUserId()) {
    return this.db.prepare('DELETE FROM chapter_text WHERE user_id = ? AND book_url = ?').run(userId, bookUrl).changes
  }

  /* ------------------------------------------------------------------- groups */

  listGroups(userId = currentUserId()) {
    return this.db
      .prepare('SELECT group_id AS groupId, group_name AS groupName, order_no AS orderNo FROM book_groups WHERE user_id = ? ORDER BY order_no, group_id')
      .all(userId)
  }

  saveGroup({ groupId, groupName, orderNo }, userId = currentUserId()) {
    const nextOrder =
      orderNo === undefined || orderNo === null
        ? this.db.prepare('SELECT COALESCE(MAX(order_no), 0) + 1 AS n FROM book_groups WHERE user_id = ?').get(userId).n
        : Number(orderNo) || 0
    this.db
      .prepare(
        `INSERT INTO book_groups (user_id, group_id, group_name, order_no) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, group_id) DO UPDATE SET group_name = excluded.group_name, order_no = excluded.order_no`,
      )
      .run(userId, Number(groupId) || 0, String(groupName || '未命名'), nextOrder)
    return { groupId: Number(groupId) || 0, groupName: String(groupName || '未命名'), orderNo: nextOrder }
  }

  deleteGroup(groupId, userId = currentUserId()) {
    const gid = Number(groupId)
    this.db.exec('BEGIN')
    try {
      const deleted = this.db.prepare('DELETE FROM book_groups WHERE user_id = ? AND group_id = ?').run(userId, gid).changes > 0
      // 组内书移回未分组（group=0），不留孤儿 group 字段
      if (deleted && gid !== 0) {
        for (const book of this.listBooks(userId)) {
          if (Number(book.group) === gid) this.saveBook({ ...book, group: 0 }, userId)
        }
      }
      this.db.exec('COMMIT')
      return deleted
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 书架分组手动排序：按给定 groupId 顺序写 order_no。 */
  reorderGroups(groupIds = [], userId = currentUserId()) {
    let order = 1
    for (const groupId of groupIds) {
      const id = Number(groupId)
      if (!id) continue
      this.db.prepare('UPDATE book_groups SET order_no = ? WHERE user_id = ? AND group_id = ?').run(order, userId, id)
      order += 1
    }
    return order - 1
  }

  /* --------------------------------------------------------------- bookmarks */

  listBookmarks(bookUrl, userId = currentUserId()) {
    const rows = bookUrl
      ? this.db.prepare('SELECT id, json FROM bookmarks WHERE user_id = ? AND book_url = ? ORDER BY id').all(userId, bookUrl)
      : this.db.prepare('SELECT id, json FROM bookmarks WHERE user_id = ? ORDER BY id').all(userId)
    return rows.map((row) => ({ ...JSON.parse(row.json), id: row.id }))
  }

  /** 按 (user_id, book_url, chapterIndex) upsert：同章重复保存只留一条。 */
  saveBookmark(bookmark, userId = currentUserId()) {
    const bookUrl = String(bookmark?.bookUrl ?? '')
    const chapterIndex = Number(bookmark?.chapterIndex)
    if (bookUrl && Number.isFinite(chapterIndex)) {
      const existing = this.db
        .prepare(
          `SELECT id FROM bookmarks
            WHERE user_id = ? AND book_url = ? AND json_extract(json, '$.chapterIndex') = ?
            ORDER BY id LIMIT 1`,
        )
        .get(userId, bookUrl, chapterIndex)
      if (existing) {
        this.db.prepare('UPDATE bookmarks SET json = ? WHERE id = ?').run(JSON.stringify(bookmark || {}), existing.id)
        return Number(existing.id)
      }
    }
    const result = this.db
      .prepare('INSERT INTO bookmarks (user_id, book_url, json) VALUES (?, ?, ?)')
      .run(userId, bookUrl, JSON.stringify(bookmark || {}))
    return Number(result.lastInsertRowid)
  }

  deleteBookmark(bookmark, userId = currentUserId()) {
    if (bookmark?.id) {
      return this.db.prepare('DELETE FROM bookmarks WHERE user_id = ? AND id = ?').run(userId, Number(bookmark.id)).changes > 0
    }
    return (
      this.db
        .prepare(`DELETE FROM bookmarks WHERE user_id = ? AND book_url = ? AND json_extract(json, '$.chapterIndex') = ?`)
        .run(userId, String(bookmark?.bookUrl ?? ''), Number(bookmark?.chapterIndex ?? -1)).changes > 0
    )
  }

  /* ---------------------------------------------------------- replace rules */

  listReplaceRules(userId = currentUserId()) {
    return this.db.prepare('SELECT json FROM replace_rules WHERE user_id = ? ORDER BY id').all(userId).map((row) => JSON.parse(row.json))
  }

  saveReplaceRule(rule, userId = currentUserId()) {
    const name = String(rule?.name ?? '')
    if (!name) throw new Error('name is required')
    this.db
      .prepare(
        `INSERT INTO replace_rules (user_id, name, json) VALUES (?, ?, ?)
         ON CONFLICT (user_id, name) DO UPDATE SET json = excluded.json`,
      )
      .run(userId, name, JSON.stringify(rule))
    return rule
  }

  deleteReplaceRules(names, userId = currentUserId()) {
    let deleted = 0
    for (const name of names) {
      deleted += this.db.prepare('DELETE FROM replace_rules WHERE user_id = ? AND name = ?').run(userId, String(name)).changes
    }
    return deleted
  }

  /* -------------------------------------------------------------- user config */

  getUserConfig(userId = currentUserId()) {
    const row = this.db.prepare('SELECT json FROM user_config WHERE user_id = ?').get(userId)
    return row ? JSON.parse(row.json) : {}
  }

  saveUserConfig(config, userId = currentUserId()) {
    this.db
      .prepare(
        `INSERT INTO user_config (user_id, json) VALUES (?, ?)
         ON CONFLICT (user_id) DO UPDATE SET json = excluded.json`,
      )
      .run(userId, JSON.stringify(config || {}))
    return config
  }

  listUsers() {
    return this.db
      .prepare(
        `SELECT id, username, password, role, created_at, note, sort_order, avatar,
                book_limit AS bookLimit, source_limit AS sourceLimit,
                allow_webdav AS allowWebdav, allow_warehouse AS allowWarehouse,
                allow_edit_sources AS allowEditSources, allow_edit_rss AS allowEditRss
           FROM users
          ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, sort_order, id`,
      )
      .all()
  }

  findUserByName(username) {
    return this.db.prepare('SELECT id, username, password FROM users WHERE username = ?').get(String(username))
  }

  getUserById(userId) {
    return this.db
      .prepare(
        `SELECT id, username, role, created_at, avatar, note, sort_order,
                book_limit AS bookLimit, source_limit AS sourceLimit,
                allow_webdav AS allowWebdav, allow_warehouse AS allowWarehouse,
                allow_edit_sources AS allowEditSources, allow_edit_rss AS allowEditRss
           FROM users WHERE id = ?`,
      )
      .get(Number(userId))
  }

  createUser(username, password, role = 'user') {
    const nextOrder = this.db
      .prepare("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM users WHERE role != 'admin'")
      .get().n
    const result = this.db
      .prepare('INSERT INTO users (username, password, role, created_at, sort_order) VALUES (?, ?, ?, ?, ?)')
      .run(String(username), password, String(role), Date.now(), Number(nextOrder) || 0)
    return { id: Number(result.lastInsertRowid), username, role }
  }

  /** 首次注册时把默认账号改名、设密码并提为管理员，继承单用户时期的数据 */
  claimDefaultUser(username, password) {
    this.db
      .prepare("UPDATE users SET username = ?, password = ?, role = 'admin' WHERE id = ?")
      .run(String(username), password, DEFAULT_USER_ID)
    return { id: DEFAULT_USER_ID, username, role: 'admin' }
  }

  setUserRole(userId, role) {
    return this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(String(role), Number(userId)).changes > 0
  }

  setUserAvatar(userId, avatar) {
    return this.db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(String(avatar || ''), Number(userId)).changes > 0
  }

  /** 管理员给子账号分配配额与功能开关；0 表示不限，布尔转 0/1。 */
  updateUserSettings(userId, settings = {}) {
    const count = (value) => Math.max(0, Math.floor(Number(value) || 0))
    const flag = (value) => (value ? 1 : 0)
    const note = String(settings.note ?? this.getUserById(userId)?.note ?? '').slice(0, 60)
    this.db
      .prepare(
        `UPDATE users
            SET book_limit = ?, source_limit = ?,
                allow_webdav = ?, allow_warehouse = ?,
                allow_edit_sources = ?, allow_edit_rss = ?,
                note = ?
          WHERE id = ?`,
      )
      .run(
        count(settings.bookLimit),
        count(settings.sourceLimit),
        flag(settings.allowWebdav),
        flag(settings.allowWarehouse),
        flag(settings.allowEditSources),
        flag(settings.allowEditRss),
        note,
        Number(userId),
      )
    return this.getUserById(userId)
  }

  /** 子账号手动排序：按给定顺序写入 sort_order（管理员不参与）。 */
  reorderUsers(usernames = []) {
    let order = 0
    for (const username of usernames) {
      const user = this.findUserByName(String(username))
      if (!user) continue
      const current = this.getUserById(user.id)
      if (current?.role === 'admin') continue
      this.db.prepare('UPDATE users SET sort_order = ? WHERE id = ?').run(order, user.id)
      order += 1
    }
    return order
  }

  /**
   * 删除账号及其全部数据（书、书源、RSS、分组、书签、替换规则、配置、会话）。
   * 默认账号在开启多用户后也可以删除；删除后不会在下次启动时被重新种回。
   * 返回是否真的删掉了。
   */
  deleteUser(userId) {
    const id = Number(userId)
    if (!id) return false
    if (!this.getUserById(id)) return false
    this.db.exec('BEGIN')
    try {
      // 只删本人的缓存，他人同 bookUrl/同订阅源的缓存保留
      for (const table of ['chapters', 'chapter_text', 'rss_articles']) {
        this.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id)
      }
      for (const table of [
        'books',
        'book_sources',
        'source_order',
        'warehouse_order',
        'rss_sources',
        'book_groups',
        'bookmarks',
        'replace_rules',
        'user_config',
        'sessions',
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id)
      }
      const result = this.db.prepare('DELETE FROM users WHERE id = ?').run(id)
      this.db.exec('COMMIT')
      return result.changes > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getUser(userId = currentUserId()) {
    return this.db
      .prepare(
        `SELECT id, username, role, created_at, avatar,
                book_limit AS bookLimit, source_limit AS sourceLimit,
                allow_webdav AS allowWebdav, allow_warehouse AS allowWarehouse,
                allow_edit_sources AS allowEditSources, allow_edit_rss AS allowEditRss
           FROM users WHERE id = ?`,
      )
      .get(userId)
  }

  countBooks(userId = currentUserId()) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM books WHERE user_id = ?').get(userId).n
  }

  countSources(userId = currentUserId()) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM book_sources WHERE user_id = ?').get(userId).n
  }

  /* ---------------------------------------------------------------- sessions */

  /** 会话是全局的（token 唯一），不按用户隔离；放在库里才能在重启后继续有效。 */
  createSession(token, { userId, username, createdAt, bootId = '' }) {
    const value = String(token || '')
    if (!value) throw new Error('token is required')
    const owner = Number(userId) || DEFAULT_USER_ID
    const at = createdAt === undefined ? Date.now() : Number(createdAt)
    this.db
      .prepare('INSERT INTO sessions (token, user_id, username, created_at, boot_id) VALUES (?, ?, ?, ?, ?)')
      .run(value, owner, String(username || ''), at, String(bootId || ''))
  }

  getSession(token) {
    const row = this.db
      .prepare('SELECT token, user_id, username, created_at, boot_id FROM sessions WHERE token = ?')
      .get(String(token || ''))
    if (!row) return null
    return {
      token: row.token,
      userId: row.user_id,
      username: row.username,
      createdAt: row.created_at,
      bootId: row.boot_id || '',
    }
  }

  deleteSession(token) {
    return this.db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token || '')).changes > 0
  }

  deleteExpiredSessions(beforeTs) {
    return this.db.prepare('DELETE FROM sessions WHERE created_at < ?').run(Number(beforeTs)).changes
  }

  /** 重启后清掉上一进程签发的会话 */
  deleteSessionsExceptBoot(bootId) {
    return this.db.prepare('DELETE FROM sessions WHERE boot_id != ?').run(String(bootId || '')).changes
  }

  countSessions() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n
  }
}

export const defaultDatabaseFile = (dataDir) => join(dataDir, 'reader.db')

