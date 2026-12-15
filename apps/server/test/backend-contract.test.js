/**
 * 后端接口与缓存全修回归测试：
 * 1. iOS 调的 5 个端点（getBookByUrl/saveBookGroupIds/getBookSourceLite/
 *    checkSourceKeysProgress/cancelCheckSourceKeys）+ 密钥检测分片/子集/取消；
 * 2. 目录/正文/RSS 缓存按用户隔离（含老库迁移复制归属）；
 * 3. 契约断裂：未实现路由真 404、书签 upsert、删组清孤儿；
 * 4. 规则 JS 异步执行不阻塞事件循环。
 *
 *   node --test apps/server/test/backend-contract.test.js
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { openDatabase, runWithUser } from '../src/db.js'
import { hashPassword, registerAuth } from '../src/auth.js'
import { registerReader3 } from '../src/reader3.js'
import { registerReader3Extras } from '../src/reader3-extras.js'
import { runSourceJs } from '../src/js-sandbox.js'
import { evaluateRule } from '../src/legado-rule.js'

const dirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-panghu-contract-'))
  dirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 忽略 */
    }
  }
})

const json = (res) => JSON.parse(res.body)
const authOf = (token) => ({ authorization: `Bearer ${token}` })

async function makeApp() {
  const dir = tempDir()
  const store = openDatabase(join(dir, 'reader.db'))
  const app = Fastify({ logger: false })
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024 } })
  registerReader3(app, { store, dataDir: dir })
  registerReader3Extras(app, { store, dataDir: dir })
  registerAuth(app, { store })
  await app.ready()
  return { app, store, dir }
}

test('5 个 iOS 端点：查单本/批量移组/轻量书源/密钥进度取消/真 404', async () => {
  const { app, store } = await makeApp()
  try {
    store.saveBook({ bookUrl: 'https://x/book/1', origin: 'https://src', name: '书一', group: 0 }, 1)
    store.saveBook({ bookUrl: 'https://x/book/2', origin: 'https://src', name: '书二', group: 0 }, 1)
    store.saveSource(
      {
        bookSourceUrl: 'https://src',
        bookSourceName: '源',
        html: '<html>secret-html</html>',
        _runtime: { key: 'key-abcd' },
      },
      1,
    )

    const byUrl = json(
      await app.inject({ method: 'POST', url: '/reader3/getBookByUrl', payload: { bookUrl: 'https://x/book/1' } }),
    )
    assert.equal(byUrl.isSuccess, true)
    assert.equal(byUrl.data.name, '书一')

    const moved = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/saveBookGroupIds',
        payload: { bookUrls: ['https://x/book/1', 'https://x/book/2', 'https://x/missing', 'https://x/book/1'], groupId: 7 },
      }),
    )
    assert.deepEqual(moved.data, { moved: 2, notFound: ['https://x/missing'], groupId: 7 })
    assert.equal(store.getBook('https://x/book/1', 1).group, 7)

    const lite = json(
      await app.inject({ method: 'POST', url: '/reader3/getBookSourceLite', payload: { bookSourceUrl: 'https://src' } }),
    )
    assert.equal(lite.isSuccess, true)
    assert.equal(lite.data.type, 'webview')
    assert.equal(lite.data.hasKey, true)
    assert.equal(lite.data.keyHint, 'abcd')
    assert.equal('html' in lite.data, false)
    assert.equal(JSON.stringify(lite.data).includes('key-abcd'), false)

    const progress = json(await app.inject({ url: '/reader3/checkSourceKeysProgress?runId=unknown-run' }))
    assert.deepEqual(progress.data, { runId: 'unknown-run', done: 0, total: 0, cancelled: false, finished: true })

    const cancel = json(
      await app.inject({ method: 'POST', url: '/reader3/cancelCheckSourceKeys', payload: { runId: 'unknown-run' } }),
    )
    assert.deepEqual(cancel.data, { runId: 'unknown-run', cancelled: false })

    const missing = await app.inject({ method: 'POST', url: '/reader3/noSuchEndpoint', payload: {} })
    assert.equal(missing.statusCode, 404)
    assert.equal(json(missing).isSuccess, false)
  } finally {
    await app.close()
    store.db.close()
  }
})

test('密钥检测：子集/分片/旧形态/进度与取消', async () => {
  const slow = createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<div class="book"><a href="/b1">斗罗大陆</a></div>')
    }, 1200)
  })
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve))
  const port = slow.address().port
  const { app, store } = await makeApp()
  try {
    const fresh = { valid: true, message: '可用', checkedAt: Date.now() }
    for (let i = 0; i < 4; i += 1) {
      store.saveSource(
        {
          bookSourceUrl: `https://src${i}`,
          bookSourceName: `源${i}`,
          html: '<html></html>',
          _runtime: { key: `k${i}` },
          _keyCheck: fresh,
        },
        1,
      )
    }
    // 子集：只测选中的 2 个
    const subset = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/checkSourceKeys',
        payload: { bookSourceUrls: ['https://src1', 'https://src3'], runId: 'run-subset', concurrency: 5 },
      }),
    )
    assert.equal(subset.data.runId, 'run-subset')
    assert.equal(subset.data.cancelled, false)
    assert.deepEqual(
      subset.data.results.map((r) => r.bookSourceUrl),
      ['https://src1', 'https://src3'],
    )
    const subsetProgress = json(await app.inject({ url: '/reader3/checkSourceKeysProgress?runId=run-subset' }))
    assert.deepEqual(
      [subsetProgress.data.done, subsetProgress.data.total, subsetProgress.data.finished],
      [2, 2, true],
    )
    // 分片：4 个源分 2 片，第 0 片只测下标 0/2
    const shard = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/checkSourceKeys',
        payload: { shardIndex: 0, shardCount: 2, runId: 'run-shard' },
      }),
    )
    assert.deepEqual(
      shard.data.results.map((r) => r.bookSourceUrl),
      ['https://src0', 'https://src2'],
    )
    // 空子集测 0 个，不退化全量
    const empty = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/checkSourceKeys',
        payload: { bookSourceUrls: [], runId: 'run-empty' },
      }),
    )
    assert.deepEqual(empty.data.results, [])
    // 旧无参调用保持旧形态（无 runId/cancelled）
    const legacy = json(await app.inject({ method: 'POST', url: '/reader3/checkSourceKeys', payload: {} }))
    assert.equal('runId' in legacy.data, false)
    assert.equal(legacy.data.results.length, 4)

    // 取消：3 个慢源串行测，取消后不再取新源
    for (let i = 0; i < 3; i += 1) {
      store.saveSource(
        {
          bookSourceUrl: `http://127.0.0.1:${port}/src${i}`,
          bookSourceName: `慢源${i}`,
          searchUrl: `http://127.0.0.1:${port}/slow?key={{key}}`,
          ruleSearch: { bookList: 'class.book', name: 'tag.a@text', bookUrl: 'tag.a@href' },
          _runtime: { key: `slow${i}` },
        },
        1,
      )
    }
    const pending = app.inject({
      method: 'POST',
      url: '/reader3/checkSourceKeys',
      payload: {
        bookSourceUrls: [0, 1, 2].map((i) => `http://127.0.0.1:${port}/src${i}`),
        runId: 'run-cancel',
        concurrency: 1,
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const running = json(await app.inject({ url: '/reader3/checkSourceKeysProgress?runId=run-cancel' }))
    assert.deepEqual([running.data.total, running.data.finished], [3, false])
    const cancelled = json(
      await app.inject({ method: 'POST', url: '/reader3/cancelCheckSourceKeys', payload: { runId: 'run-cancel' } }),
    )
    assert.equal(cancelled.data.cancelled, true)
    const result = json(await pending)
    assert.equal(result.data.cancelled, true)
    assert.ok(result.data.results.length < 3, `取消后不应测完全部，实际 ${result.data.results.length}`)
  } finally {
    await app.close()
    store.db.close()
    slow.close()
  }
})

test('缓存按用户隔离：删书/清缓存/删账号不串删', async () => {
  const dir = tempDir()
  const store = openDatabase(join(dir, 'reader.db'))
  try {
    store.createUser('admin', hashPassword('secret123'), 'admin') // id 2
    store.createUser('bob', hashPassword('secret123'), 'user') // id 3
    for (const uid of [2, 3]) {
      store.saveBook({ bookUrl: 'https://x/book/1', origin: 'https://src', name: '同书' }, uid)
      store.saveChapters('https://x/book/1', 'https://src', [{ title: `用户${uid}目录`, url: 'c1', index: 0 }], uid)
      store.saveChapterText('https://src|https://x/book/1', 'https://src', 'c1', `用户${uid}正文`, uid)
      store.saveRssSource({ sourceUrl: 'https://rss', sourceName: '订阅' }, uid)
      store.saveCachedRss('https://rss', [{ title: `用户${uid}文章` }], uid)
    }
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 2)[0].title, '用户2目录')
    assert.equal(store.getChapterText('https://src|https://x/book/1', 'c1', 3), '用户3正文')
    assert.equal(store.getCachedRss('https://rss', 3).articles[0].title, '用户3文章')

    // 用户 2 删书+清正文缓存+删订阅，用户 3 的缓存完好
    store.deleteBook('https://x/book/1', 2)
    store.clearChapterTexts('https://src|https://x/book/1', 2)
    store.deleteRssSources(['https://rss'], 2)
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 2), null)
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 3)[0].title, '用户3目录')
    assert.equal(store.getChapterText('https://src|https://x/book/1', 'c1', 3), '用户3正文')
    assert.equal(store.getCachedRss('https://rss', 3).articles[0].title, '用户3文章')

    // 删账号只删本人缓存
    store.saveChapters('https://x/book/1', 'https://src', [{ title: '用户2目录', url: 'c1', index: 0 }], 2)
    store.deleteUser(2)
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 3)[0].title, '用户3目录')
    assert.equal(store.getBook('https://x/book/1', 3).name, '同书')
  } finally {
    store.db.close()
  }
})

test('老库缓存迁移：存量行按归属复制给各用户，孤儿归默认用户', async () => {
  const dir = tempDir()
  const file = join(dir, 'reader.db')
  const old = new DatabaseSync(file)
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT,
      created_at INTEGER NOT NULL);
    CREATE TABLE books (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      book_url TEXT NOT NULL, origin TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (user_id, book_url));
    CREATE TABLE rss_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      source_url TEXT NOT NULL, json TEXT NOT NULL, UNIQUE (user_id, source_url));
    CREATE TABLE chapters (book_url TEXT NOT NULL, origin TEXT NOT NULL, json TEXT NOT NULL,
      cached_at INTEGER NOT NULL, PRIMARY KEY (book_url, origin));
    CREATE TABLE chapter_text (book_url TEXT NOT NULL, origin TEXT NOT NULL, chapter_url TEXT NOT NULL,
      content TEXT NOT NULL, cached_at INTEGER NOT NULL, PRIMARY KEY (book_url, chapter_url));
    CREATE TABLE rss_articles (source_url TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
    INSERT INTO users VALUES (1, 'reader', NULL, 0), (2, 'bob', 'x', 0);
    INSERT INTO books (user_id, book_url, origin, json, updated_at) VALUES
      (1, 'https://x/book/1', 'https://src', '{"bookUrl":"https://x/book/1","origin":"https://src"}', 0),
      (2, 'https://x/book/1', 'https://src', '{"bookUrl":"https://x/book/1","origin":"https://src"}', 0);
    INSERT INTO rss_sources (user_id, source_url, json) VALUES (2, 'https://rss', '{"sourceUrl":"https://rss"}');
    INSERT INTO chapters VALUES ('https://x/book/1', 'https://src', '[{"title":"目录","url":"c1","index":0}]', 0);
    INSERT INTO chapters VALUES ('https://orphan/book', 'https://src', '[{"title":"孤儿","url":"c1","index":0}]', 0);
    INSERT INTO chapter_text VALUES ('https://src|https://x/book/1', 'https://src', 'c1', '正文', 0);
    INSERT INTO rss_articles VALUES ('https://rss', '[{"title":"文章"}]', 0);
  `)
  old.close()

  const store = openDatabase(file)
  try {
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 1)[0].title, '目录')
    assert.equal(store.getChapters('https://x/book/1', 'https://src', 2)[0].title, '目录')
    assert.equal(store.getChapterText('https://src|https://x/book/1', 'c1', 2), '正文')
    assert.equal(store.getCachedRss('https://rss', 2).articles[0].title, '文章')
    assert.equal(store.getCachedRss('https://rss', 1), null)
    assert.equal(store.getChapters('https://orphan/book', 'https://src', 1)[0].title, '孤儿')
    assert.equal(store.getChapters('https://orphan/book', 'https://src', 2), null)
  } finally {
    store.db.close()
  }
  // 二次打开幂等
  const again = openDatabase(file)
  try {
    assert.equal(again.getChapters('https://x/book/1', 'https://src', 2)[0].title, '目录')
  } finally {
    again.db.close()
  }
})

test('书签 upsert 与删组清孤儿', async () => {
  const dir = tempDir()
  const store = openDatabase(join(dir, 'reader.db'))
  try {
    store.saveBookmark({ bookUrl: 'https://x/book/1', chapterIndex: 3, chapterTitle: '三' }, 1)
    store.saveBookmark({ bookUrl: 'https://x/book/1', chapterIndex: 3, chapterTitle: '三（改）' }, 1)
    store.saveBookmark({ bookUrl: 'https://x/book/1', chapterIndex: 4, chapterTitle: '四' }, 1)
    const bookmarks = store.listBookmarks('https://x/book/1', 1)
    assert.equal(bookmarks.length, 2)
    assert.equal(bookmarks[0].chapterTitle, '三（改）')

    store.saveGroup({ groupId: 5, groupName: '组' }, 1)
    store.saveBook({ bookUrl: 'https://x/book/1', origin: 'https://src', name: '书', group: 5 }, 1)
    assert.equal(store.deleteGroup(5, 1), true)
    assert.equal(store.getBook('https://x/book/1', 1).group, 0)
  } finally {
    store.db.close()
  }
})

test('规则 JS 异步执行不阻塞事件循环', async () => {
  let timerFired = false
  const timer = setTimeout(() => {
    timerFired = true
  }, 100)
  const output = await runSourceJs(
    'const end = Date.now() + 700; while (Date.now() < end) {} result + "-done"',
    { result: 'slow' },
  )
  clearTimeout(timer)
  assert.equal(output, 'slow-done')
  assert.equal(timerFired, true, 'JS 沙箱执行期间主进程定时器应照常触发')

  const value = await evaluateRule({ rule: '@js:result + java.md5Encode("abc").slice(0, 4)', context: { vars: {}, lastValue: 'x' } })
  assert.equal(value, 'x9001')
})

test('多用户端点隔离：他人书查不到、进度查不到', async () => {
  const { app, store } = await makeApp()
  try {
    store.createUser('admin', hashPassword('secret123'), 'admin')
    store.createUser('bob', hashPassword('secret123'), 'user')
    const login = async (username) =>
      json(await app.inject({ method: 'POST', url: '/reader3/login', payload: { username, password: 'secret123' } })).data
        .token
    const adminToken = await login('admin')
    const bobToken = await login('bob')
    await runWithUser(2, async () => {
      store.saveBook({ bookUrl: 'https://x/book/1', origin: 'https://src', name: '管理员的书' }, 2)
    })
    const bobView = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/getBookByUrl',
        headers: authOf(bobToken),
        payload: { bookUrl: 'https://x/book/1' },
      }),
    )
    assert.equal(bobView.isSuccess, false)
    const adminView = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/getBookByUrl',
        headers: authOf(adminToken),
        payload: { bookUrl: 'https://x/book/1' },
      }),
    )
    assert.equal(adminView.data.name, '管理员的书')
  } finally {
    await app.close()
    store.db.close()
  }
})
