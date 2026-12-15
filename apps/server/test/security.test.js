/**
 * 三项安全修复的回归测试：
 * 1. 书源 JS（规则型 + WebView 型）逃逸沙箱读宿主 env/文件；
 * 2. 段评代理免登录 SSRF；
 * 3. 开放注册默认全权限 + 共享书仓删改。
 *
 *   node --test apps/server/test/security.test.js
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { runSourceJs } from '../src/js-sandbox.js'
import { createRuntime } from '../../../packages/source-runtime/src/index.js'
import { openDatabase } from '../src/db.js'
import { hashPassword, registerAuth } from '../src/auth.js'
import { registerReader3 } from '../src/reader3.js'
import { registerReader3Extras } from '../src/reader3-extras.js'
import { registerWarehouse } from '../src/warehouse.js'
import { registerPortability } from '../src/portability.js'

const dirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-panghu-security-'))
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

test('规则 JS 正常执行且逃逸读不到宿主 env/文件', async () => {
  const dir = tempDir()
  const sentinel = join(dir, 'sentinel.txt')
  writeFileSync(sentinel, 'SENTINEL_FILE_SECRET')
  process.env.SENTINEL_SECRET = 'SENTINEL_ENV_SECRET'
  const vars = {}
  const normal = await runSourceJs("java.put('k', 'v1'); result + '|' + java.md5Encode('abc') + '|' + java.get('k')", {
    result: 'hello',
    vars,
  })
  assert.equal(normal, 'hello|900150983cd24fb0d6963f7d28e17f72|v1')
  assert.equal(vars.k, 'v1')
  const escape = `
    const proc = java.md5Encode.constructor('return process')();
    proc.env.SENTINEL_SECRET + '|' + proc.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(sentinel)}, 'utf8')`
  await assert.rejects(() => runSourceJs(escape, { result: '' }), /JS 规则执行失败/)
})

test('WebView 书源正常桥接且逃逸被隔离进程拦下', async () => {
  const dir = tempDir()
  const sentinel = join(dir, 'sentinel.txt')
  writeFileSync(sentinel, 'SENTINEL_FILE_SECRET')
  process.env.SENTINEL_SECRET = 'SENTINEL_ENV_SECRET'
  const html = `<html><script>
    async function search(keyword) {
      if (keyword === 'escape') {
        const proc = flutter_inappwebview.callHandler.constructor('return process')();
        return JSON.stringify([{ name: proc.env.SENTINEL_SECRET + '|' +
          proc.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(sentinel)}, 'utf8') }]);
      }
      await flutter_inappwebview.callHandler('cache.set', 'k', 'v');
      const got = await flutter_inappwebview.callHandler('cache.get', 'k');
      return JSON.stringify([{ name: 'book-' + keyword + '-' + got }]);
    }
    async function info() { return '{}'; }
    async function chapter() { return '[]'; }
    async function content() { return 'text'; }
  </script></html>`
  const runtime = createRuntime(
    { bookSourceName: 't', bookSourceUrl: 'http://example.com', html },
    { timeoutMs: 10000 },
  )
  try {
    await runtime.init()
    assert.deepEqual(await runtime.search('kw', 1), [{ name: 'book-kw-v' }])
    await assert.rejects(() => runtime.search('escape', 1))
  } finally {
    runtime.dispose()
  }
})

async function makeApp({ seedAdmin = true, withReader3 = false } = {}) {
  const dir = tempDir()
  const library = join(dir, 'library')
  mkdirSync(library, { recursive: true })
  writeFileSync(join(library, 'shared-book.txt'), 'SHARED')
  process.env.LIBRARY_DIR = library
  const store = openDatabase(join(dir, 'reader.db'))
  if (seedAdmin) store.createUser('admin', hashPassword('secret123'), 'admin')
  const app = Fastify({ logger: false })
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024 } })
  if (withReader3) registerReader3(app, { store, dataDir: dir })
  registerReader3Extras(app, { store, dataDir: dir })
  registerAuth(app, { store })
  registerPortability(app, { store })
  registerWarehouse(app, { store, dataDir: dir })
  await app.ready()
  return { app, store, dir, library }
}
const json = (res) => JSON.parse(res.body)
const authOf = (token) => ({ authorization: `Bearer ${token}` })
async function login(app, username) {
  const res = await app.inject({ method: 'POST', url: '/reader3/login', payload: { username, password: 'secret123' } })
  return json(res).data?.token
}

test('段评代理要求登录、先校验后请求、已知书源 origin 正常', async () => {
  let hits = 0
  const target = createServer((req, res) => {
    hits += 1
    if (req.url.startsWith('/qddp/')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>DP_OK<script src="/static/app.js"></script></body></html>')
    } else if (req.url.startsWith('/static/')) {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end('DP_STATIC_OK')
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('INTERNAL_SECRET')
    }
  })
  await new Promise((resolve) => target.listen(4280, '0.0.0.0', resolve))
  try {
    const { app, store } = await makeApp({ withReader3: true })
    store.saveSource({ bookSourceUrl: 'http://127.0.0.1:4280', bookSourceName: 'known', html: '<html></html>' }, 2)

    const anonToken = Buffer.from('http://localhost:4280').toString('base64url')
    const anon = await app.inject({ url: `/reader3/dp/${anonToken}/secret` })
    assert.equal(anon.statusCode, 401)
    assert.equal(hits, 0)

    const token = await login(app, 'admin')
    const unknown = await app.inject({
      url: `/reader3/dpPage?url=${encodeURIComponent('http://localhost:4280/qddp/panel')}`,
      headers: authOf(token),
    })
    assert.equal(unknown.statusCode, 403)
    assert.equal(hits, 0)

    const page = await app.inject({
      url: `/reader3/dpPage?url=${encodeURIComponent('http://127.0.0.1:4280/qddp/panel')}`,
      headers: authOf(token),
    })
    assert.equal(page.statusCode, 200)
    const prefix = /\/reader3\/dp\/[A-Za-z0-9._-]+/.exec(page.body)?.[0]
    assert.ok(prefix)
    const sub = await app.inject({ url: `${prefix}/static/app.js`, headers: authOf(token) })
    assert.equal(sub.statusCode, 200)
    assert.equal(sub.body, 'DP_STATIC_OK')
    const anonSub = await app.inject({ url: `${prefix}/static/app.js` })
    assert.equal(anonSub.statusCode, 401)

    await app.close()
    store.db.close()
  } finally {
    target.close()
  }
})

test('注册默认关闭、首次注册为管理员、开放注册最小权限、书仓写限管理员', async () => {
  delete process.env.ALLOW_OPEN_REGISTRATION
  {
    const { app, store, library } = await makeApp()
    const reg = json(
      await app.inject({ method: 'POST', url: '/reader3/register', payload: { username: 'attacker', password: 'secret123' } }),
    )
    assert.equal(reg.isSuccess, false)
    assert.match(reg.errorMsg, /注册已关闭/)
    assert.ok(existsSync(join(library, 'shared-book.txt')))
    await app.close()
    store.db.close()
  }
  {
    const { app, store } = await makeApp({ seedAdmin: false })
    const reg = json(
      await app.inject({ method: 'POST', url: '/reader3/register', payload: { username: 'owner', password: 'secret123' } }),
    )
    assert.equal(reg.isSuccess, true)
    const me = json(await app.inject({ url: '/reader3/getUserInfo', headers: authOf(reg.data.token) })).data
    assert.equal(me.role, 'admin')
    await app.close()
    store.db.close()
  }
  process.env.ALLOW_OPEN_REGISTRATION = '1'
  try {
    const { app, store, library } = await makeApp()
    const adminToken = await login(app, 'admin')
    const reg = json(
      await app.inject({ method: 'POST', url: '/reader3/register', payload: { username: 'newbie', password: 'secret123' } }),
    )
    assert.equal(reg.isSuccess, true)
    const me = json(await app.inject({ url: '/reader3/getUserInfo', headers: authOf(reg.data.token) })).data
    assert.deepEqual(
      [me.bookLimit, me.sourceLimit, me.allowWebdav, me.allowWarehouse, me.allowEditSources, me.allowEditRss],
      [200, 50, false, false, false, false],
    )
    await app.inject({
      method: 'POST',
      url: '/reader3/setUserSettings',
      headers: authOf(adminToken),
      payload: { username: 'newbie', bookLimit: 10, sourceLimit: 5, allowWarehouse: true },
    })
    const list = json(await app.inject({ url: '/reader3/warehouse', headers: authOf(reg.data.token) }))
    assert.equal(list.isSuccess, true)
    assert.equal('root' in list.data, false)
    const del = json(
      await app.inject({
        method: 'POST',
        url: '/reader3/warehouse/delete',
        headers: authOf(reg.data.token),
        payload: { path: 'shared-book.txt' },
      }),
    )
    assert.equal(del.isSuccess, false)
    assert.ok(existsSync(join(library, 'shared-book.txt')))

    const upload = (token, filename, content) => {
      const boundary = '----securityboundary'
      return app.inject({
        method: 'POST',
        url: '/reader3/warehouse/upload',
        headers: { ...authOf(token), 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\n\r\n${content}\r\n--${boundary}--\r\n`,
        ),
      })
    }
    assert.equal(json(await upload(adminToken, 'admin-book.txt', 'hello')).isSuccess, true)
    assert.equal(json(await upload(adminToken, 'shared-book.txt', 'OVERWRITE')).isSuccess, false)
    assert.equal(json(await upload(adminToken, 'evil.sh', 'x')).isSuccess, false)
    await app.close()
    store.db.close()
  } finally {
    delete process.env.ALLOW_OPEN_REGISTRATION
  }
})

test('安全残余：单用户远程未登录与抢管理员被拒，本机可初始化', async () => {
  const { app, store } = await makeApp({ seedAdmin: false, withReader3: true })
  const remote = { remoteAddress: '192.168.1.50' }
  const anon = await app.inject({ url: '/reader3/getBookSources', ...remote })
  assert.equal(anon.statusCode, 401)
  const grab = json(
    await app.inject({ method: 'POST', url: '/reader3/register', ...remote, payload: { username: 'attacker', password: 'secret123' } }),
  )
  assert.equal(grab.isSuccess, false)
  const local = json(
    await app.inject({ method: 'POST', url: '/reader3/register', payload: { username: 'owner', password: 'secret123' } }),
  )
  assert.equal(local.isSuccess, true)
  await app.close()
  store.db.close()
})

test('安全残余：段评 CSP 沙箱、封面/RSS SSRF、密钥与变量隔离', async () => {
  let hits = 0
  const target = createServer((req, res) => {
    hits += 1
    if (req.url.startsWith('/qddp/')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>DP_OK<script src="/static/app.js"></script></body></html>')
    } else if (req.url.startsWith('/static/')) {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end('DP_STATIC_OK')
    } else {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end('INTERNAL')
    }
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  const internal = `http://127.0.0.1:${target.address().port}`
  process.env.SOURCE_KEY = 'GLOBAL_KEY_SENTINEL'
  try {
    const { app, store } = await makeApp({ withReader3: true })
    const adminToken = await login(app, 'admin')
    store.createUser('newbie', hashPassword('secret123'), 'user')
    const newbie = store.findUserByName('newbie')
    store.updateUserSettings(newbie.id, {
      bookLimit: 200, sourceLimit: 50, allowWebdav: false,
      allowWarehouse: false, allowEditSources: false, allowEditRss: false,
    })
    const newbieToken = await login(app, 'newbie')
    store.saveSource(
      { bookSourceUrl: internal, bookSourceName: 'known', html: '<html></html>', invalid: true, _runtime: { key: 'KEY_SENTINEL_1234' } },
      2,
    )
    store.saveSource({ bookSourceUrl: 'http://nokey.example', bookSourceName: 'nokey', html: '<html></html>' }, 2)

    const page = await app.inject({
      url: `/reader3/dpPage?url=${encodeURIComponent(`${internal}/qddp/panel`)}`,
      headers: authOf(adminToken),
    })
    assert.equal(page.statusCode, 200)
    assert.match(String(page.headers['content-security-policy']), /sandbox/)
    assert.doesNotMatch(String(page.headers['content-security-policy']), /allow-same-origin/)
    assert.equal(page.headers['x-content-type-options'], 'nosniff')
    const prefix = /\/reader3\/dp\/[A-Za-z0-9._-]+/.exec(page.body)?.[0]
    assert.ok(prefix)
    assert.equal((await app.inject({ url: `${prefix}/secret`, headers: authOf(adminToken) })).statusCode, 403)
    assert.equal((await app.inject({ url: `${prefix}/static/app.js`, headers: authOf(adminToken) })).statusCode, 200)

    hits = 0
    const cover = await app.inject({
      url: `/reader3/cover?path=${encodeURIComponent(`${internal}/cover.png`)}`,
      headers: authOf(newbieToken),
    })
    assert.notEqual(cover.statusCode, 200)
    assert.equal(hits, 0)
    const rss = json(
      await app.inject({ method: 'POST', url: '/reader3/getRssArticles', headers: authOf(newbieToken), payload: { sourceUrl: `${internal}/feed.xml` } }),
    )
    assert.equal(rss.isSuccess, false)
    assert.equal(hits, 0)

    const invalid = await app.inject({ method: 'POST', url: '/reader3/getInvalidBookSources', headers: authOf(adminToken), payload: {} })
    assert.ok(!invalid.body.includes('KEY_SENTINEL'))
    const noKey = json(
      await app.inject({ method: 'POST', url: '/reader3/getBookSourceKey', headers: authOf(adminToken), payload: { bookSourceUrl: 'http://nokey.example' } }),
    )
    assert.equal(noKey.data.hasKey, false)
    assert.ok(!JSON.stringify(noKey).includes('GLOBAL_KEY_SENTINEL'))

    await app.inject({
      method: 'POST', url: '/reader3/setSourceVariable', headers: authOf(adminToken),
      payload: { bookSourceUrl: internal, name: 'qdKey', value: 'VAR_SENTINEL' },
    })
    const mine = await app.inject({ url: `/reader3/getSourceVariables?bookSourceUrl=${encodeURIComponent(internal)}`, headers: authOf(adminToken) })
    assert.ok(!mine.body.includes('VAR_SENTINEL'))
    const theirs = await app.inject({ url: `/reader3/getSourceVariables?bookSourceUrl=${encodeURIComponent(internal)}`, headers: authOf(newbieToken) })
    assert.ok(!theirs.body.includes('VAR_SENTINEL') && !theirs.body.includes('qdKey'))

    await app.close()
    store.db.close()
  } finally {
    delete process.env.SOURCE_KEY
    target.close()
  }
})
