/**
 * Cay 孤岛书源 test：真实 .cay fixture（声明式规则取数 + 脚本取数）全链路。
 *   node scripts/test-cay-source.mjs [baseUrl]
 * 不带 baseUrl 时会自己在随机端口起一个临时后端实例（临时 DATA_DIR，跑完清理），可单独执行；
 * 由 run-all-tests.mjs 调用时使用它已启动的实例。
 *
 * 覆盖：.cay 文件识别/归一化 → 单源保存/批量导入 → 列表/批次统计 → 搜索 → 详情 → 目录 → 正文
 * （含分页目录、HTML 正文清洗、脚本 cay.http/cay.html/cay.crypto）→ 发现 → 启停 → 删除；
 * 以及 Cay / Legado 规则 / WebView 三种格式同批混排、同时搜索（searchBookMulti 与流式 searchBookMultiSSE），
 * 故障 Cay 源被隔离不影响其它源；其它运行入口边界：段评 getChapterHotComments 对 Cay 返回空结果而不崩。
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
let base = (process.argv[2] || '').replace(/\/+$/, '')

// 未指定 baseUrl：自启一个临时实例，避免直接 `node scripts/test-cay-source.mjs` 时 fetch failed。
// 端口用系统分配的临时端口（不能用固定区间：18787 可能被 DSH 自身占用，健康检查会被别的服务骗过）。
let ownedServer = null
let ownedDataDir = ''
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.unref()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const assigned = probe.address().port
      probe.close(() => resolve(assigned))
    })
  })
const startOwnServer = async () => {
  const port = await freePort()
  const expectedVersion = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
  ownedDataDir = mkdtempSync(join(tmpdir(), 'reader-panghu-cay-'))
  const root = join(here, '..')
  ownedServer = spawn(process.execPath, ['apps/server/src/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_DIR: ownedDataDir, LOG_LEVEL: 'warn', ALLOW_OPEN_REGISTRATION: '1', DISABLE_SHELF_REPAIR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let log = ''
  ownedServer.stdout.on('data', (chunk) => (log += chunk))
  ownedServer.stderr.on('data', (chunk) => (log += chunk))
  base = `http://127.0.0.1:${port}`
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`)
      if (response.ok) {
        const health = await response.json().catch(() => null)
        // 必须是本项目刚起的空实例（ok=true、版本一致、0 个书源），避免误连占用同端口的其它服务
        if (health?.ok === true && health?.version === expectedVersion && Number(health?.sources) === 0) return
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`自启临时后端失败：${log.slice(-800)}`)
}
if (!base) await startOwnServer()

const stopOwnServer = () => {
  try {
    ownedServer?.kill()
  } catch {
    /* ignore */
  }
  if (ownedDataDir) {
    try {
      rmSync(ownedDataDir, { recursive: true, force: true })
    } catch {
      /* Windows 偶发占用，忽略 */
    }
  }
}

let failures = 0
const check = (label, condition, detail = '') => {
  if (!condition) failures += 1
  console.log(`  ${condition ? '✓' : '✗'} ${label}${condition ? '' : ` -> ${detail}`}`)
}

const callRaw = async (path, { method = 'GET', body } = {}) => {
  const init = { method }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return (await fetch(`${base}${path}`, init)).json()
}

const call = async (path, options) => {
  const payload = await callRaw(path, options)
  if (payload.isSuccess === false) throw new Error(`${path} → ${payload.errorMsg}`)
  return payload.data
}

// GET /reader3/searchBookMultiSSE：解析 text/event-stream，返回 [{ event, payload }]
const searchSSE = async (query) => {
  const response = await fetch(`${base}/reader3/searchBookMultiSSE?${new URLSearchParams(query)}`)
  const text = await response.text()
  const events = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event = 'message'
    let data = ''
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data += line.slice(5).trim()
    }
    if (!data) continue
    events.push({ event, payload: JSON.parse(data) })
  }
  return events
}

const md5 = (text) => createHash('md5').update(text, 'utf8').digest('hex')
const html = (text) => ({ status: 200, contentType: 'text/html; charset=utf-8', body: text })
const jsonReply = (res, payload, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}
const sendHtml = (res, text) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(text)
}
const readJsonBody = async (req) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}

/* ---------------------------------------------------------------- 旧两类夹具（来自 test-rule-source / test-books 的写法） */

const SEARCH_HTML = `<html><body>
  <div class="result">
    <table><tr class="book">
      <td class="cover"><img src="/covers/1.jpg"></td>
      <td><h4><a href="/book/1">规则之书</a></h4></td>
      <td class="author">测试笔名</td>
    </tr></table>
  </div>
</body></html>`

const INFO_HTML = `<html><body>
  <div class="book_name"><h1>规则之书</h1></div>
  <div class="author">测试笔名</div>
  <div class="intro">这是规则型书源的简介。</div>
  <a class="toc-link" href="/book/1/toc">目录</a>
</body></html>`

const TOC_HTML = `<html><body>
  <ul class="chapters">
    <li><a href="/chapter/1">第一章 规则</a></li>
    <li><a href="/chapter/2">第二章 解析</a></li>
  </ul>
</body></html>`

const LEGACY_CONTENT_HTML = `<html><body>
  <div class="content"><p>第一章的正文。</p><p>第二段。</p></div>
  <div class="ads">广告内容</div>
</body></html>`

/* ---------------------------------------------------------------- 读完 fixture 后把 baseUrl 换成 mock 站点 */

const mockServer = createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://fixture.local')
  const p = u.pathname
  const q = u.searchParams.get('q') || ''
  const page = Number(u.searchParams.get('page') || 1)

  // ── Cay 规则路径 ──
  if (p === '/api/rule/search') {
    if (q === '触发错误') return jsonReply(res, { error: '搜索被限流' })
    return jsonReply(res, {
      data: {
        total: 2,
        items: [
          { bookId: 'r1', title: '规则之海', authorName: '云舟', coverUrl: '/img/r1.jpg', brief: '规则路径的简介', category: '奇幻', finishText: '连载', words: 12345, lastChapterName: '第一章 潮生' },
          { bookId: 'r2', title: '规则之海 续', authorName: '云舟', coverUrl: '/img/r2.jpg', brief: '规则路径的续作简介', category: '奇幻', finishText: '完结', words: 54321, lastChapterName: '终章 归潮' },
        ],
      },
    })
  }
  if (p.startsWith('/api/rule/book/')) {
    const id = p.slice('/api/rule/book/'.length)
    if (id === 'r1') {
      return jsonReply(res, { data: { id: 'r1', title: '规则之海', author: '云舟', desc: '规则路径的详细简介，比搜索页更长。', cover: '/img/r1-big.jpg', lastChapter: '第五章 潮声', status: '连载', kind: '奇幻', words: 23456, tags: ['海洋', '冒险'] } })
    }
    return jsonReply(res, { data: { id: 'r2', title: '规则之海 续', author: '云舟', desc: '续作的详细简介。', cover: '/img/r2-big.jpg', lastChapter: '终章 归潮', status: '完结', kind: '奇幻', words: 54321, tags: ['海洋'] } })
  }
  if (p.startsWith('/api/rule/toc/')) {
    const id = p.slice('/api/rule/toc/'.length)
    if (id === 'r1') {
      if (page <= 1) {
        return jsonReply(res, { data: { total: 3, hasMore: true, chapters: [{ chapterId: 'r1-c1', name: '第一章 潮生', isVolume: false }, { chapterId: 'r1-c2', name: '第二章 退潮', isVolume: false }] } })
      }
      return jsonReply(res, { data: { total: 3, hasMore: false, chapters: [{ chapterId: 'r1-c3', name: '第三章 回响', isVolume: false }] } })
    }
    return jsonReply(res, { data: { total: 2, hasMore: false, chapters: [{ chapterId: 'r2-c1', name: '续章一', isVolume: false }, { chapterId: 'r2-c2', name: '续章二', isVolume: false }] } })
  }
  if (p.startsWith('/api/rule/chapter/')) {
    const id = p.slice('/api/rule/chapter/'.length)
    if (id === 'r1-c1') {
      return jsonReply(res, { data: { title: '第一章 潮生', html: '<div class="content"><p>潮水从礁石后面漫上来。</p><p>广告：不要看这段</p><p>规则之路在雾里延伸。</p></div>', authorSay: '作者的话：规则也能读懂。' } })
    }
    if (id === 'r1-c2') {
      return jsonReply(res, { data: { title: '第二章 退潮', html: '<p>退潮后的礁石露出海藻。</p><p>远处的灯塔亮了一次。</p>' } })
    }
    if (id === 'r1-c3') return jsonReply(res, { data: { error: '该章需要订阅' } })
    return jsonReply(res, { data: { title: '续章', html: '<p>续作的正文段落。</p>' } })
  }
  if (p === '/api/rule/explore') {
    return jsonReply(res, { data: { items: [{ bookId: 'e1', title: '探索之书', authorName: '寻路者', coverUrl: '/img/e1.jpg', brief: '发现页简介', category: '奇幻', lastChapterName: '序章' }] } })
  }
  if (p === '/api/rule/fail') return jsonReply(res, { error: '源站限流中' })

  // ── Cay 脚本路径 ──
  if (p === '/api/script/search' && req.method === 'POST') {
    const body = await readJsonBody(req)
    return jsonReply(res, { data: { sign: 'sig-abc', query: body.q || '', items: [{ noteId: 's1', name: '脚本之舟', writer: '星槎', cover: '/img/s1.jpg', summary: '脚本路径的简介', genre: '科幻', size: 8888, latest: '第一章 启航' }] } })
  }
  if (p === '/api/script/book/s1') {
    return jsonReply(res, { data: { id: 's1', name: '脚本之舟', writer: '星槎', summary: '脚本路径的详细简介', cover: '/img/s1-big.jpg', genre: '科幻', size: 9999, latest: '第二章 星图', tags: ['星际', '航海'] } })
  }
  if (p === '/api/script/book/s1/toc') {
    return jsonReply(res, { data: { chapters: [{ cid: 's1-c1', title: '第一章 启航', href: '/chapter/s1-c1', volume: false, note: 'ship' }, { cid: 's1-c2', title: '第二章 星图', href: '/chapter/s1-c2', volume: false, note: 'star' }] } })
  }
  if (p === '/api/script/chapter/s1-c1') {
    return jsonReply(res, { data: { title: '第一章 启航', content: '<div><p>海图在星轨下展开。</p><p>广告：跳过这段</p><p>船首指向未标注的孤岛。</p></div>' } })
  }
  if (p === '/api/script/chapter/s1-c2') {
    return jsonReply(res, { data: { title: '第二章 星图', content: '<p>星图上的航线开始发光。</p><p>船长记录下第二座孤岛。</p>' } })
  }

  // ── 旧 Legado 规则源 ──
  if (p === '/search') return sendHtml(res, SEARCH_HTML)
  if (p === '/book/1/toc') return sendHtml(res, TOC_HTML)
  if (p === '/book/1') return sendHtml(res, INFO_HTML)
  if (p.startsWith('/chapter/')) return sendHtml(res, LEGACY_CONTENT_HTML)

  res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
})

await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${mockServer.address().port}`
console.log(`模拟站点: ${origin}`)

const fixtureText = (name) => readFileSync(join(here, 'fixtures', 'cay', name), 'utf8').replaceAll('http://cay-fixture.local', origin)
const fixtureDoc = (name) => JSON.parse(fixtureText(name))

const cayUrl = (id) => `cay://${encodeURIComponent(id)}`
const RULE_SOURCE_ID = 'cay.fixture.rules'
const SCRIPT_SOURCE_ID = 'cay.fixture.script'
const BROKEN_SOURCE_ID = 'cay.fixture.broken'
const RULE_URL = cayUrl(RULE_SOURCE_ID)
const SCRIPT_URL = cayUrl(SCRIPT_SOURCE_ID)
const BROKEN_URL = cayUrl(BROKEN_SOURCE_ID)
const MIXED_GROUP = 'Cay 混合测试组'
const MIXED_BUNDLE = 'Cay 混合批次'
const BROKEN_BUNDLE = 'Cay 故障批次'
const WEBVIEW_URL = 'https://webview-fixture.example'

const legacySource = {
  bookSourceName: '规则测试源',
  bookSourceGroup: MIXED_GROUP,
  bookSourceUrl: origin,
  bookSourceType: 0,
  enabled: true,
  searchUrl: `${origin}/search?q={{key}}&page={{page}}`,
  ruleSearch: {
    bookList: 'class.result@tag.tr',
    name: 'tag.h4@tag.a@text',
    author: 'class.author@text',
    bookUrl: 'tag.a.0@href',
    coverUrl: 'class.cover@tag.img@src',
  },
  ruleBookInfo: {
    name: 'class.book_name@tag.h1@text',
    author: 'class.author@text',
    intro: 'class.intro@text',
    tocUrl: 'class.toc-link@href',
  },
  ruleToc: { chapterList: 'class.chapters@tag.li', chapterName: 'tag.a@text', chapterUrl: 'tag.a@href' },
  ruleContent: { content: 'class.content@textNodes' },
}

const webviewSource = {
  bookSourceUrl: WEBVIEW_URL,
  bookSourceName: 'WebView 测试源',
  bookSourceGroup: MIXED_GROUP,
  enabled: true,
  html: `<script>
async function search(key){ return JSON.stringify([{bookUrl:'${WEBVIEW_URL}/book/1',name:'WebView 之书',author:'前端 QA',tocUrl:'${WEBVIEW_URL}/book/1/toc',type:0}]) }
async function info(url){ return JSON.stringify({bookUrl:url,name:'WebView 之书',author:'前端 QA',tocUrl:'${WEBVIEW_URL}/book/1/toc',type:0}) }
async function chapter(toc){ return JSON.stringify([{name:'第一章 WebView',chapterId:'${WEBVIEW_URL}/ch/0',index:0},{name:'第二章 WebView',chapterId:'${WEBVIEW_URL}/ch/1',index:1}]) }
async function content(url){ return 'WebView 正文内容。' }
</script>`,
}

const created = []
let ruleCayDoc = null
let scriptCayDoc = null
let ruleBook = null
let ruleTocUrl = ''
let ruleChapters = []
let scriptBook = null

const uploadCay = async (fileName) => {
  const form = new FormData()
  form.append('file', new Blob([fixtureText(fileName)], { type: 'application/json' }), fileName)
  const response = await fetch(`${base}/reader3/readSourceFile`, { method: 'POST', body: form })
  const payload = await response.json()
  if (payload.isSuccess === false) throw new Error(`readSourceFile ${fileName} → ${payload.errorMsg}`)
  return payload.data
}

try {
  /* ============================================================ 1. .cay 识别 / 归一化 */
  console.log('\n[1] .cay 文件识别与归一化')
  const uploadedRules = await uploadCay('rule-demo.cay')
  check('readSourceFile(rule-demo.cay) 返回 1 条', Array.isArray(uploadedRules) && uploadedRules.length === 1, JSON.stringify(uploadedRules))
  ruleCayDoc = uploadedRules[0]
  check('识别为 Cay：bookSourceUrl=cay://<id>', ruleCayDoc?.bookSourceUrl === RULE_URL, String(ruleCayDoc?.bookSourceUrl))
  check('派生 bookSourceName/Group', ruleCayDoc?.bookSourceName === '规则之海测试源' && ruleCayDoc?.bookSourceGroup === '测试', `${ruleCayDoc?.bookSourceName}/${ruleCayDoc?.bookSourceGroup}`)
  check('派生 type/sourceFormat=cay，enabled=true', ruleCayDoc?.type === 'cay' && ruleCayDoc?.sourceFormat === 'cay' && ruleCayDoc?.enabled === true)
  check('原始 Cay 字段保留（cay/search/detail/toc/content/explore）', ruleCayDoc?.cay === 1 && ruleCayDoc?.search?.request === '/api/rule/search?q={{key}}&page={{page}}' && Boolean(ruleCayDoc?.explore))
  check('未误标为旧规则源（无 searchUrl/html）', !ruleCayDoc?.searchUrl && !ruleCayDoc?.html && ruleCayDoc?.bookSourceUrl !== 'rule')

  const uploadedScript = await uploadCay('script-demo.cay')
  scriptCayDoc = uploadedScript[0]
  check('readSourceFile(script-demo.cay) 识别为 Cay 且保留 script', scriptCayDoc?.bookSourceUrl === SCRIPT_URL && scriptCayDoc?.cay === 1 && typeof scriptCayDoc?.script === 'string' && scriptCayDoc.script.includes('async function searchBooks'), JSON.stringify(scriptCayDoc)?.slice(0, 200))
  check('脚本 Cay 同样派生 type/sourceFormat=cay', scriptCayDoc?.type === 'cay' && scriptCayDoc?.sourceFormat === 'cay')

  const brokenDoc = fixtureDoc('broken-demo.cay')
  check('broken-demo.cay 是合法 Cay 文档（cay:1 + id + name + baseUrl + search）', brokenDoc.cay === 1 && brokenDoc.id === BROKEN_SOURCE_ID && Boolean(brokenDoc.search))

  /* ============================================================ 2. 单源保存 / 列表 / 可回存 */
  console.log('\n[2] saveBookSource（原始 .cay 文档）→ 列表 → getBookSource → 回存')
  const savedSingle = await call('/reader3/saveBookSource', { method: 'POST', body: { ...ruleCayDoc, bookSourceGroup: MIXED_GROUP } })
  created.push(RULE_URL)
  check('saveBookSource 接受未带 bookSourceUrl 的原始 Cay 文档', savedSingle?.saved === true)
  const listAfterSave = await call('/reader3/getBookSourceList')
  const listedRule = listAfterSave.find((item) => item.bookSourceUrl === RULE_URL)
  check('getBookSourceList 列出 Cay 源且不误标为 rule', Boolean(listedRule) && listedRule.type === 'cay' && listedRule.sourceFormat === 'cay' && listedRule.cay === true, JSON.stringify(listedRule))
  check('lightweight 元数据：enabled/searchable/hasExplore/hasKey', listedRule?.enabled === true && listedRule?.searchable === true && listedRule?.hasExplore === true && listedRule?.hasKey === false && listedRule?.keyHint === '' && listedRule?.invalid === false, JSON.stringify(listedRule))
  check('列表不含 html / 规则正文 / script', listedRule && !('html' in listedRule) && !('script' in listedRule) && !('search' in listedRule))

  const fullRule = await call('/reader3/getBookSource', { method: 'POST', body: { bookSourceUrl: RULE_URL } })
  check('getBookSource 返回原始 Cay 定义（search/detail/toc/content/explore 完整）', fullRule?.cay === 1 && JSON.stringify(fullRule.search) === JSON.stringify(ruleCayDoc.search) && JSON.stringify(fullRule.content) === JSON.stringify(ruleCayDoc.content) && JSON.stringify(fullRule.explore) === JSON.stringify(ruleCayDoc.explore), JSON.stringify(fullRule).slice(0, 300))
  check('getBookSource 带派生字段，可原样回存', fullRule?.bookSourceUrl === RULE_URL && fullRule?.bookSourceName === '规则之海测试源' && fullRule?.type === 'cay' && fullRule?.sourceFormat === 'cay' && fullRule?.enabled === true)
  const resaved = await call('/reader3/saveBookSource', { method: 'POST', body: fullRule })
  const fullRuleAgain = await call('/reader3/getBookSource', { method: 'POST', body: { bookSourceUrl: RULE_URL } })
  check('回存后 Cay 定义不丢不坏、列表仍只有一条', resaved?.saved === true && fullRuleAgain?.cay === 1 && JSON.stringify(fullRuleAgain.search) === JSON.stringify(ruleCayDoc.search) && (await call('/reader3/getBookSourceList')).filter((item) => item.bookSourceUrl === RULE_URL).length === 1)

  /* ============================================================ 3. 批量导入（直接数组 / {sources,name}） */
  console.log('\n[3] importBookSources：直接数组、{sources,name}、混合三种格式')
  const directImport = await call('/reader3/importBookSources', { method: 'POST', body: [scriptCayDoc] })
  check('importBookSources 接受直接数组（Cay 文档）', directImport?.count === 1 && typeof directImport?.bundle === 'string' && directImport.bundle.length > 0, JSON.stringify(directImport))
  const scriptBundle = directImport.bundle

  // Web 导入单个 .cay 文件时 api.importSources(parsed, name) 发的是 { sources: cayDoc, name }（sources 是单个对象而非数组）
  const brokenImport = await call('/reader3/importBookSources', { method: 'POST', body: { sources: brokenDoc, name: BROKEN_BUNDLE } })
  check('importBookSources 接受 {sources: 单个 Cay 对象, name}', brokenImport?.count === 1 && brokenImport?.bundle === BROKEN_BUNDLE, JSON.stringify(brokenImport))
  const bundlesBeforeMix = await call('/reader3/getSourceBundles')
  const brokenRowOnly = bundlesBeforeMix.find((row) => row.name === BROKEN_BUNDLE)
  check('getSourceBundles：故障 Cay 单独批次 count=1、enabledCount=1、searchableCount=1（含 Cay）', brokenRowOnly?.count === 1 && brokenRowOnly?.enabledCount === 1 && brokenRowOnly?.searchableCount === 1, JSON.stringify(brokenRowOnly))
  const scriptRowOnly = bundlesBeforeMix.find((row) => row.name === scriptBundle)
  check('getSourceBundles：脚本 Cay 批次 count=1、searchableCount=1', scriptRowOnly?.count === 1 && scriptRowOnly?.enabledCount === 1 && scriptRowOnly?.searchableCount === 1, JSON.stringify(scriptRowOnly))

  const mixedImport = await call('/reader3/importBookSources', {
    method: 'POST',
    body: { sources: [{ ...legacySource }, { ...webviewSource }, { ...ruleCayDoc, bookSourceGroup: MIXED_GROUP }, { ...scriptCayDoc, bookSourceGroup: MIXED_GROUP }, { ...brokenDoc, bookSourceGroup: MIXED_GROUP }], name: MIXED_BUNDLE },
  })
  check('同一批次混排导入 Legado 规则 + WebView + Cay 规则 + Cay 脚本 + 故障 Cay（count=5）', mixedImport?.count === 5 && mixedImport?.bundle === MIXED_BUNDLE, JSON.stringify(mixedImport))

  const list = await call('/reader3/getBookSourceList')
  const byUrl = new Map(list.map((item) => [item.bookSourceUrl, item]))
  const listedScript = byUrl.get(SCRIPT_URL)
  const listedLegacy = byUrl.get(origin)
  const listedWebview = byUrl.get(WEBVIEW_URL)
  const listedBroken = byUrl.get(BROKEN_URL)
  const listedRuleMixed = byUrl.get(RULE_URL)
  check('列表同时含 5 个源：2 Cay（rule/script）+ 故障 Cay + Legado + WebView', [RULE_URL, SCRIPT_URL, origin, WEBVIEW_URL, BROKEN_URL].every((url) => byUrl.has(url)), [...byUrl.keys()].join(' | '))
  check('三格式类型正确：rule / webview / cay', listedLegacy?.type === 'rule' && listedLegacy?.sourceFormat === 'rule' && listedLegacy?.cay === false && listedWebview?.type === 'webview' && listedWebview?.sourceFormat === 'webview' && listedWebview?.cay === false && listedRuleMixed?.type === 'cay' && listedRuleMixed?.sourceFormat === 'cay', JSON.stringify([listedLegacy, listedWebview]))
  check('旧规则源列表字段兼容（searchable=true、hasExplore=false）', listedLegacy?.searchable === true && listedLegacy?.hasExplore === false && listedLegacy?.enabled === true)
  check('WebView 源 searchable=true', listedWebview?.searchable === true && listedWebview?.enabled === true)
  check('Cay 脚本源 searchable=true、进入混合批次', listedScript?.type === 'cay' && listedScript?.searchable === true && listedScript?.bundle === MIXED_BUNDLE, JSON.stringify(listedScript))
  check('Cay 规则/故障源进入混合批次（显式 bookSourceGroup 覆盖文档 group）', listedRuleMixed?.bundle === MIXED_BUNDLE && listedRuleMixed?.bookSourceGroup === MIXED_GROUP && listedBroken?.type === 'cay' && listedBroken?.bundle === MIXED_BUNDLE, `${listedRuleMixed?.bundle}/${listedBroken?.bundle}`)
  check('混合批次内三格式保留原 enabled/type', listedLegacy?.bundle === MIXED_BUNDLE && listedWebview?.bundle === MIXED_BUNDLE && listedRuleMixed?.bookSourceGroup === MIXED_GROUP)

  const bundles = await call('/reader3/getSourceBundles')
  const mixedRow = bundles.find((row) => row.name === MIXED_BUNDLE)
  check('getSourceBundles：混合批次 count=5、enabledCount=5、searchableCount=5（含 3 个 Cay）', mixedRow?.count === 5 && mixedRow?.enabledCount === 5 && mixedRow?.searchableCount === 5, JSON.stringify(mixedRow))
  check('导入混合批次后，原单独批次（故障/脚本）已被并入（不再单独存在）', !bundles.some((row) => row.name === BROKEN_BUNDLE || row.name === scriptBundle), JSON.stringify(bundles.map((row) => row.name)))

  /* ============================================================ 4. Cay 规则路径：搜索→详情→目录→正文 */
  console.log('\n[4] Cay 声明式规则路径：搜索 → 详情 → 目录（分页）→ 正文')
  const ruleBooks = (await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '潮汐', bookSourceUrl: RULE_URL } })).filter((book) => book.origin === RULE_URL)
  check('搜索返回 2 本（单源过滤只出该 Cay 源）', ruleBooks.length === 2, JSON.stringify(ruleBooks.map((b) => b.name)))
  ruleBook = ruleBooks[0]
  check('搜索结果类型：origin/originName/originGroup 来自 Cay 源', ruleBook?.origin === RULE_URL && ruleBook?.originName === '规则之海测试源' && ruleBook?.originGroup === MIXED_GROUP, JSON.stringify(ruleBook))
  check('bookUrl 为后端不透明 cay 令牌（cay://<sid>/b/<base64url>）', typeof ruleBook?.bookUrl === 'string' && /^cay:\/\/[0-9a-f]{16}\/b\/[A-Za-z0-9_-]+$/.test(ruleBook.bookUrl), String(ruleBook?.bookUrl))
  check('搜索字段：name/author/intro/kind/wordCount', ruleBook?.name === '规则之海' && ruleBook?.author === '云舟' && ruleBook?.intro === '规则路径的简介' && ruleBook?.kind === '奇幻' && ruleBook?.wordCount === '12345', JSON.stringify(ruleBook))
  check('lastChapter 应用了规则 suffix', ruleBook?.lastChapter === '第一章 潮生（最新）', String(ruleBook?.lastChapter))
  check('相对封面补全为 mock 站点绝对地址', ruleBook?.coverUrl === `${origin}/img/r1.jpg`, String(ruleBook?.coverUrl))

  const ruleInfo = await call('/reader3/getBookInfo', { method: 'POST', body: { url: ruleBook.bookUrl, bookSourceUrl: RULE_URL } })
  check('详情：字段由 detail 规则补全/覆盖', ruleInfo?.name === '规则之海' && ruleInfo?.author === '云舟' && ruleInfo?.intro === '规则路径的详细简介，比搜索页更长。' && ruleInfo?.latestChapterTitle === '第五章 潮声' && ruleInfo?.wordCount === '23456' && ruleInfo?.coverUrl === `${origin}/img/r1-big.jpg`, JSON.stringify(ruleInfo))
  check('详情：bookUrl 原样往返，tocUrl 为同一 Cay 源的书籍令牌', ruleInfo?.bookUrl === ruleBook.bookUrl && /^cay:\/\/[0-9a-f]{16}\/b\/[A-Za-z0-9_-]+$/.test(ruleInfo?.tocUrl || ''), String(ruleInfo?.tocUrl).slice(0, 80))
  ruleTocUrl = ruleInfo.tocUrl
  await call('/reader3/saveBook', { method: 'POST', body: ruleInfo })

  ruleChapters = await call('/reader3/getChapterList', { method: 'POST', body: { bookUrl: ruleInfo.bookUrl, tocUrl: ruleInfo.tocUrl, bookSourceUrl: RULE_URL } })
  check('目录自动翻页合并：3 章（第 1 页 2 章 + hasMore 第 2 页 1 章）', ruleChapters.length === 3, JSON.stringify(ruleChapters.map((c) => c.title)))
  check('目录标题/序号正确', ruleChapters.map((c) => c.title).join('|') === '第一章 潮生|第二章 退潮|第三章 回响' && ruleChapters.map((c) => c.index).join(',') === '0,1,2', JSON.stringify(ruleChapters))
  check('章节 url 为 cay 章节令牌且属于该源', ruleChapters.every((c) => /^cay:\/\/[0-9a-f]{16}\/c\/[A-Za-z0-9_-]+$/.test(c.url)) && ruleChapters.every((c) => c.url.startsWith(`cay://${createHash('sha1').update(RULE_SOURCE_ID).digest('hex').slice(0, 16)}/c/`)), JSON.stringify(ruleChapters.map((c) => c.url)))
  check('章节 isVolume/tag 字段存在且默认 false/空', ruleChapters.every((c) => c.isVolume === false && c.tag === ''))

  const ruleText0 = await call('/reader3/getBookContent', { method: 'POST', body: { bookUrl: ruleBook.bookUrl, index: 0, bookSourceUrl: RULE_URL } })
  check('正文（HTML 规则 + replace 去广告 + htmlParagraphs）：包含两段有效正文', ruleText0.includes('潮水从礁石后面漫上来。') && ruleText0.includes('规则之路在雾里延伸。'), JSON.stringify(ruleText0))
  check('正文不含被 replace 的广告 <p>，也不含裸 HTML 标签', !ruleText0.includes('广告') && !ruleText0.includes('<p>') && !ruleText0.includes('<div'), JSON.stringify(ruleText0))

  // 直接传 chapterUrl（章节令牌）读第二章，不依赖 index/缓存
  const ruleText1 = await call('/reader3/getBookContent', { method: 'POST', body: { bookUrl: ruleBook.bookUrl, chapterUrl: ruleChapters[1].url, bookSourceUrl: RULE_URL } })
  check('直接以章节令牌（chapterUrl）取正文 → 第二章内容', ruleText1.includes('退潮后的礁石露出海藻。') && ruleText1.includes('远处的灯塔亮了一次。'), JSON.stringify(ruleText1))

  // 边界：段评（getChapterHotComments）要从正文 HTML 里找段评 marker；Cay 正文是清洗后的纯文本、没有 marker → 返回空结果而不崩
  const ruleHotComments = await call('/reader3/getChapterHotComments', { method: 'POST', body: { bookUrl: ruleBook.bookUrl, bookSourceUrl: RULE_URL, chapterUrl: ruleChapters[0].url, paragraphs: [0, 1], limit: 1 } })
  check(
    '段评入口对 Cay 不崩：无段评 marker → discussions=[]、段落进 failedParagraphs',
    Array.isArray(ruleHotComments?.discussions) && ruleHotComments.discussions.length === 0 && Array.isArray(ruleHotComments?.failedParagraphs) && ruleHotComments.failedParagraphs.join(',') === '0,1',
    JSON.stringify(ruleHotComments),
  )

  const ruleError = await callRaw('/reader3/getBookContent', { method: 'POST', body: { bookUrl: ruleBook.bookUrl, chapterUrl: ruleChapters[2].url, bookSourceUrl: RULE_URL, refresh: true } })
  check('源站 error 规则命中 → 正文返回失败且带源站错误信息', ruleError?.isSuccess === false && String(ruleError?.errorMsg || '').includes('该章需要订阅'), JSON.stringify(ruleError))

  const ruleSearchError = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '触发错误', bookSourceUrl: RULE_URL } })
  check('搜索 error 规则命中：searchAll 吞掉单源失败返回空数组', Array.isArray(ruleSearchError) && ruleSearchError.filter((b) => b.origin === RULE_URL).length === 0, JSON.stringify(ruleSearchError))

  const debugRuleError = await call('/reader3/debugSource', { method: 'POST', body: { bookSourceUrl: RULE_URL, stage: 'search', keyword: '触发错误' } })
  check('debugSource(stage=search) 返回 Cay 结构化失败（ok=false, error 含源站错误）', debugRuleError?.stage === 'search' && debugRuleError?.ok === false && String(debugRuleError?.error || '').includes('搜索被限流'), JSON.stringify(debugRuleError))
  const debugRuleOk = await call('/reader3/debugSource', { method: 'POST', body: { bookSourceUrl: RULE_URL, stage: 'search', keyword: '潮汐' } })
  check('debugSource(stage=search) 正常返回解析出的 books', debugRuleOk?.ok === true && debugRuleOk?.parsed?.books?.length === 2 && debugRuleOk.parsed.books[0].name === '规则之海', JSON.stringify(debugRuleOk).slice(0, 240))

  const kinds = await call('/reader3/getExploreKinds', { method: 'POST', body: { bookSourceUrl: RULE_URL } })
  check('getExploreKinds 返回 Cay explore 条目（title 即分类地址）', kinds.length === 1 && kinds[0].title === '奇幻' && kinds[0].url === '奇幻', JSON.stringify(kinds))
  const explored = await call('/reader3/exploreBook', { method: 'POST', body: { bookSourceUrl: RULE_URL, url: '奇幻', page: 1 } })
  check('exploreBook 走 Cay explore 规则取书（bookUrl 为 cay 令牌，封面绝对化）', explored.length === 1 && explored[0].name === '探索之书' && String(explored[0].bookUrl).startsWith('cay://') && explored[0].coverUrl === `${origin}/img/e1.jpg`, JSON.stringify(explored).slice(0, 300))

  /* ============================================================ 5. Cay 脚本路径：搜索→详情→目录→正文 */
  console.log('\n[5] Cay 脚本路径（async searchBooks/loadDetail/loadToc/loadContent）：搜索 → 详情 → 目录 → 正文')
  const scriptBooks = (await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '启航', bookSourceUrl: SCRIPT_URL } })).filter((book) => book.origin === SCRIPT_URL)
  check('脚本搜索返回 1 本（cay.http.post 带 JSON body）', scriptBooks.length === 1, JSON.stringify(scriptBooks.map((b) => b.name)))
  scriptBook = scriptBooks[0]
  check('脚本搜索结果字段映射正确（name/author/coverUrl/intro/kind/wordCount/lastChapter）', scriptBook?.name === '脚本之舟' && scriptBook?.author === '星槎' && scriptBook?.coverUrl === `${origin}/img/s1.jpg` && scriptBook?.intro === '脚本路径的简介' && scriptBook?.kind === '科幻' && scriptBook?.wordCount === '8888' && scriptBook?.lastChapter === '第一章 启航', JSON.stringify(scriptBook))
  check('脚本搜索结果 origin 为 cay:// 稳定 key，bookUrl 为 cay 令牌', scriptBook?.origin === SCRIPT_URL && scriptBook?.originName === '脚本孤岛测试源' && /^cay:\/\/[0-9a-f]{16}\/b\/[A-Za-z0-9_-]+$/.test(scriptBook?.bookUrl || ''), JSON.stringify(scriptBook).slice(0, 240))

  const debugScript = await call('/reader3/debugSource', { method: 'POST', body: { bookSourceUrl: SCRIPT_URL, stage: 'search', keyword: '启航' } })
  check('debugSource(stage=search) 对脚本 Cay 源同样可用', debugScript?.ok === true && debugScript?.parsed?.books?.[0]?.name === '脚本之舟', JSON.stringify(debugScript).slice(0, 240))

  const scriptInfo = await call('/reader3/getBookInfo', { method: 'POST', body: { url: scriptBook.bookUrl, bookSourceUrl: SCRIPT_URL } })
  check('脚本详情：cay.http.json 取详情并覆盖 intro/wordCount/latestChapterTitle', scriptInfo?.name === '脚本之舟' && scriptInfo?.author === '星槎' && scriptInfo?.intro === '脚本路径的详细简介' && scriptInfo?.wordCount === '9999' && scriptInfo?.latestChapterTitle === '第二章 星图' && scriptInfo?.coverUrl === `${origin}/img/s1-big.jpg`, JSON.stringify(scriptInfo))
  check('脚本详情：tocUrl 为 cay 书籍令牌且保留 vars（token/detailLoaded/tags）', /^cay:\/\/[0-9a-f]{16}\/b\/[A-Za-z0-9_-]+$/.test(scriptInfo?.tocUrl || ''), JSON.stringify(scriptInfo).slice(0, 200))
  await call('/reader3/saveBook', { method: 'POST', body: scriptInfo })

  const scriptChapters = await call('/reader3/getChapterList', { method: 'POST', body: { bookUrl: scriptInfo.bookUrl, tocUrl: scriptInfo.tocUrl, bookSourceUrl: SCRIPT_URL } })
  check('脚本目录返回 2 章，标题顺序正确', scriptChapters.length === 2 && scriptChapters.map((c) => c.title).join('|') === '第一章 启航|第二章 星图', JSON.stringify(scriptChapters.map((c) => c.title)))
  check('脚本目录章节 url 为 cay 章节令牌（含解析出的 urlField 与 vars）', scriptChapters.every((c) => /^cay:\/\/[0-9a-f]{16}\/c\/[A-Za-z0-9_-]+$/.test(c.url)), JSON.stringify(scriptChapters.map((c) => c.url)))
  check('脚本目录 index 0/1', scriptChapters.map((c) => c.index).join(',') === '0,1')

  const scriptText0 = await call('/reader3/getBookContent', { method: 'POST', body: { bookUrl: scriptBook.bookUrl, index: 0, bookSourceUrl: SCRIPT_URL } })
  const scriptSign0 = md5('s1:s1-c1').slice(0, 8)
  check('脚本正文：cay.html.select 提取 <p>、脚本过滤广告、cay.crypto.md5 追加校验行', scriptText0.includes('海图在星轨下展开。') && scriptText0.includes('船首指向未标注的孤岛。') && scriptText0.includes(`校验码 ${scriptSign0}`), JSON.stringify(scriptText0))
  check('脚本正文不含广告段与 HTML 标签', !scriptText0.includes('广告') && !scriptText0.includes('<p>') && !scriptText0.includes('<div'), JSON.stringify(scriptText0))

  const scriptText1 = await call('/reader3/getBookContent', { method: 'POST', body: { bookUrl: scriptBook.bookUrl, chapterUrl: scriptChapters[1].url, bookSourceUrl: SCRIPT_URL } })
  const scriptSign1 = md5('s1:s1-c2').slice(0, 8)
  check('脚本第二章（chapterUrl 令牌）：ctx.chapter.id 正确传给 loadContent', scriptText1.includes('星图上的航线开始发光。') && scriptText1.includes('船长记录下第二座孤岛。') && scriptText1.includes(`校验码 ${scriptSign1}`), JSON.stringify(scriptText1))

  /* ============================================================ 6. 三格式同批混搜 + 故障 Cay 隔离 */
  console.log('\n[6] 三种格式同批同时搜索（Cay 规则 + Cay 脚本 + Legado 规则 + WebView），故障 Cay 被隔离')
  const groupBooks = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '之', bookSourceGroup: MIXED_GROUP } })
  check('按组过滤（bookSourceGroup）：Cay 规则源随显式分组命中（rule Cay 2 + script Cay 1 + Legado 1 + WebView 1 = 5）', groupBooks.length === 5 && groupBooks.filter((b) => b.origin === RULE_URL).length === 2 && groupBooks.filter((b) => b.origin === SCRIPT_URL).length === 1, JSON.stringify(groupBooks.map((b) => `${b.originName}:${b.name}`)))
  const mixedBooks = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '之', bookSourceBundle: MIXED_BUNDLE } })
  const countOrigin = (url) => mixedBooks.filter((book) => book.origin === url).length
  check('混搜结果：Cay 规则源 2 本', countOrigin(RULE_URL) === 2, JSON.stringify(mixedBooks.map((b) => `${b.originName}:${b.name}`)))
  check('混搜结果：Cay 脚本源 1 本', countOrigin(SCRIPT_URL) === 1)
  check('混搜结果：Legado 规则源 1 本（旧格式未退化）', countOrigin(origin) === 1 && mixedBooks.some((b) => b.origin === origin && b.name === '规则之书' && b.author === '测试笔名'))
  check('混搜结果：WebView 源 1 本（旧格式未退化）', countOrigin(WEBVIEW_URL) === 1 && mixedBooks.some((b) => b.origin === WEBVIEW_URL && b.name === 'WebView 之书'))
  check('混搜结果：故障 Cay 源不产书也不抛错（共 5 本）', mixedBooks.length === 5 && countOrigin(BROKEN_URL) === 0, `len=${mixedBooks.length}`)
  check('混搜每个结果都带正确 origin/originName/originGroup（可区分来源）', mixedBooks.every((b) => b.origin && b.originName && b.originGroup) && mixedBooks.filter((b) => b.origin === RULE_URL).every((b) => b.originGroup === MIXED_GROUP))
  const cayBookUrls = mixedBooks.filter((b) => b.origin === RULE_URL || b.origin === SCRIPT_URL).map((b) => b.bookUrl)
  check('混搜中的 Cay bookUrl 均为令牌', cayBookUrls.every((url) => /^cay:\/\/[0-9a-f]{16}\/b\/[A-Za-z0-9_-]+$/.test(url)))

  // 流式端点：GET /reader3/searchBookMultiSSE?key=...&bookSourceGroup=...，同样逐源产出 {isSuccess,data:[...]} 并以 event: end 收尾
  const sseEvents = await searchSSE({ key: '之', bookSourceGroup: MIXED_GROUP })
  const sseBooks = sseEvents.flatMap((item) => (Array.isArray(item.payload?.data) ? item.payload.data : []))
  check(
    '流式搜索（GET searchBookMultiSSE）对 Cay 规则/脚本源同样可用：同组 5 本 + event: end',
    sseEvents.some((item) => item.event === 'end') &&
      sseBooks.length === 5 &&
      sseBooks.filter((b) => b.origin === RULE_URL).length === 2 &&
      sseBooks.filter((b) => b.origin === SCRIPT_URL).length === 1 &&
      sseBooks.filter((b) => b.origin === origin).length === 1 &&
      sseBooks.filter((b) => b.origin === WEBVIEW_URL).length === 1,
    JSON.stringify({ events: sseEvents.map((item) => item.event), books: sseBooks.map((b) => `${b.originName}:${b.name}`) }),
  )

  // 旧两类全链路仍可用（复用已导入的旧源）
  const legacyInfo = await call('/reader3/getBookInfo', { method: 'POST', body: { url: `${origin}/book/1`, bookSourceUrl: origin } })
  check('Legado 旧源详情仍可用', legacyInfo?.name === '规则之书' && String(legacyInfo?.tocUrl).endsWith('/toc'))
  const webviewInfo = await call('/reader3/getBookInfo', { method: 'POST', body: { url: `${WEBVIEW_URL}/book/1`, bookSourceUrl: WEBVIEW_URL } })
  check('WebView 旧源详情仍可用', webviewInfo?.name === 'WebView 之书' && webviewInfo?.tocUrl === `${WEBVIEW_URL}/book/1/toc`)

  // 故障源单独 debug 能给出原因
  const brokenDebug = await call('/reader3/debugSource', { method: 'POST', body: { bookSourceUrl: BROKEN_URL, stage: 'search', keyword: '任意' } })
  check('故障 Cay 源单独调试：ok=false 且 error 含源站限流信息', brokenDebug?.ok === false && String(brokenDebug?.error || '').includes('源站限流中'), JSON.stringify(brokenDebug))

  /* ============================================================ 7. 启用 / 停用 */
  console.log('\n[7] Cay 源启用/停用（setSourceEnabled）')
  const offScript = await call('/reader3/setSourceEnabled', { method: 'POST', body: { bookSourceUrl: SCRIPT_URL, enabled: false } })
  const listOff = await call('/reader3/getBookSourceList')
  const scriptOff = listOff.find((item) => item.bookSourceUrl === SCRIPT_URL)
  check('setSourceEnabled(false) 返回 saved/enabled=false（或等价成功）', offScript !== null && offScript !== undefined, JSON.stringify(offScript))
  check('停用后列表显示 enabled=false，且仍为 cay 类型', scriptOff?.enabled === false && scriptOff?.type === 'cay')
  const offSearch = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '启航', bookSourceUrl: SCRIPT_URL } })
  check('停用的 Cay 源不参与搜索（该源结果 0）', offSearch.filter((b) => b.origin === SCRIPT_URL).length === 0, JSON.stringify(offSearch))
  const bundlesOff = await call('/reader3/getSourceBundles')
  check('停用后该 Cay 所在混合批次 enabledCount/searchableCount 相应减少 1（5→4）', bundlesOff.find((row) => row.name === MIXED_BUNDLE)?.enabledCount === 4 && bundlesOff.find((row) => row.name === MIXED_BUNDLE)?.searchableCount === 4, JSON.stringify(bundlesOff.find((row) => row.name === MIXED_BUNDLE)))

  await call('/reader3/setSourceEnabled', { method: 'POST', body: { bookSourceUrl: SCRIPT_URL, enabled: true } })
  const listOn = await call('/reader3/getBookSourceList')
  check('重新启用后列表 enabled=true', listOn.find((item) => item.bookSourceUrl === SCRIPT_URL)?.enabled === true)
  const onSearch = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '启航', bookSourceUrl: SCRIPT_URL } })
  check('重新启用后可再次搜索（1 本）', onSearch.filter((b) => b.origin === SCRIPT_URL).length === 1)
  const onInfo = await call('/reader3/getBookInfo', { method: 'POST', body: { url: scriptBook.bookUrl, bookSourceUrl: SCRIPT_URL } })
  check('启停往返后既有 cay 令牌仍可解回同一源（详情正常）', onInfo?.name === '脚本之舟' && onInfo?.author === '星槎')

  // 启用状态跨读持久：getBookSource 返回的 enabled 同步为最终状态
  const scriptFull = await call('/reader3/getBookSource', { method: 'POST', body: { bookSourceUrl: SCRIPT_URL } })
  check('getBookSource 返回脚本原文且启用状态回写为 true', scriptFull?.enabled === true && scriptFull?.cay === 1 && scriptFull?.script === scriptCayDoc.script, JSON.stringify({ enabled: scriptFull?.enabled, cay: scriptFull?.cay }))

  /* ============================================================ 8. 删除 */
  console.log('\n[8] 删除 Cay 书源 / 旧源仍留存')
  const deletedBroken = await call('/reader3/deleteBookSource', { method: 'POST', body: { bookSourceUrl: BROKEN_URL } })
  const listAfterDelete = await call('/reader3/getBookSourceList')
  check('deleteBookSource 删除故障 Cay 源成功', deletedBroken?.deleted === true && !listAfterDelete.some((item) => item.bookSourceUrl === BROKEN_URL), JSON.stringify(deletedBroken))
  const bundlesAfterDelete = await call('/reader3/getSourceBundles')
  check('故障 Cay 删除后仍不存在对应批次', !bundlesAfterDelete.some((row) => row.name === BROKEN_BUNDLE))
  check('删除故障 Cay 源不影响其它源（混合批次剩 4 个：rule Cay + script Cay + Legado + WebView；Cay 共 2 个）', bundlesAfterDelete.find((row) => row.name === MIXED_BUNDLE)?.count === 4 && bundlesAfterDelete.find((row) => row.name === MIXED_BUNDLE)?.searchableCount === 4 && listAfterDelete.filter((item) => item.type === 'cay').length === 2, JSON.stringify(bundlesAfterDelete.find((row) => row.name === MIXED_BUNDLE)))
  const stillSearches = await call('/reader3/searchBookMulti', { method: 'POST', body: { key: '之', bookSourceBundle: MIXED_BUNDLE } })
  check('删除后混合搜索仍返回 5 本（rule Cay 2 + script Cay 1 + Legado 1 + WebView 1）', stillSearches.length === 5, JSON.stringify(stillSearches.map((b) => `${b.originName}:${b.name}`)))
} catch (error) {
  failures += 1
  console.log(`  ✗ 未捕获异常: ${error?.stack || error}`)
} finally {
  // 清理本套件创建的源，避免污染同实例后续套件
  for (const url of [RULE_URL, SCRIPT_URL, BROKEN_URL, origin, WEBVIEW_URL]) {
    try {
      await fetch(`${base}/reader3/deleteBookSource`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bookSourceUrl: url }) })
    } catch {
      /* ignore */
    }
  }
  try {
    await new Promise((resolve) => mockServer.close(resolve))
  } catch {
    /* ignore */
  }
  stopOwnServer()
}

if (failures) {
  console.log(`\n✗ Cay 书源 test 失败：${failures} 项未通过`)
  process.exit(1)
}
console.log('\n✓ Cay 书源 test 全链路通过（规则路径 + 脚本路径 + 混合三格式 + 启停/删除/异常隔离）')
