/**
 * Server-side runtime for "WebView book sources".
 *
 * A WebView book source is distributed as a Legado-style JSON entry whose `html`
 * field carries a whole HTML document. Inside that document the source script
 * implements `search / info / chapter / content / getfinds / find` on top of a
 * browser bridge named `flutter_inappwebview.callHandler`. Clients that embed a
 * real WebView (轻悦时光 / qysg, Flutter Legado forks) can run it; a plain HTTP
 * server cannot — there is no `window`, no DOM, no bridge.
 *
 * This module supplies all three, but the jsdom document and the untrusted
 * source script run in an isolated child process (`worker.js`, Node permission
 * model, empty environment, network modules disabled). This parent process
 * only exchanges JSON with the worker and serves the bridge calls that need
 * real capabilities (`http`, `cookie.*`, `cache.*`, variables) itself, so a
 * source script that escapes jsdom reaches only the permission-less worker.
 *
 * The book-source API surface (methods, arguments, return shapes) follows the
 * contract documented by the 轻悦时光 / qysg project.
 */

import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'worker.js')
const PERMISSION_FLAG = Number(process.versions.node.split('.')[0]) >= 23 ? '--permission' : '--experimental-permission'
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

export class SourceError extends Error {
  constructor(message, { code = 'SOURCE_ERROR', cause } = {}) {
    super(message, { cause })
    this.name = 'SourceError'
    this.code = code
  }
}

function toBase64(buffer) {
  return Buffer.from(buffer).toString('base64')
}

function decodeBody(buffer, contentType) {
  const match = /charset=([\w-]+)/i.exec(contentType || '')
  const charset = (match?.[1] || 'utf-8').toLowerCase()
  try {
    return new TextDecoder(charset).decode(buffer)
  } catch {
    return new TextDecoder('utf-8').decode(buffer)
  }
}

/** In-memory cookie jar, keyed by origin, mirroring the client bridge semantics. */
class CookieJar {
  constructor() {
    /** @type {Map<string, Map<string, string>>} */
    this.jars = new Map()
  }

  #bucket(url) {
    let origin = ''
    try {
      origin = new URL(url).origin
    } catch {
      origin = String(url)
    }
    if (!this.jars.has(origin)) this.jars.set(origin, new Map())
    return this.jars.get(origin)
  }

  get(url) {
    const bucket = this.#bucket(url)
    return [...bucket.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  set(url, value) {
    const bucket = this.#bucket(url)
    for (const part of String(value || '').split(';')) {
      const index = part.indexOf('=')
      if (index <= 0) continue
      bucket.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
    }
  }

  setCookie(url, key, value) {
    this.#bucket(url).set(String(key), String(value))
  }

  getCookie(url, key) {
    return this.#bucket(url).get(String(key)) ?? ''
  }

  remove(url) {
    this.jars.delete(this.#bucket(url))
  }
}

/**
 * 书源变量存储：按「用户 + 书源地址」分文件，放在 DATA_DIR/vars 下（只在父进程读写）。
 * 旧版只按书源地址分文件，多用户下变量跨用户共享；历史文件只对默认用户
 * （id=1）只读回退迁移，写入一律落带用户的新文件。与服务端 source-vars.js
 * 的命名口径一致（sha1("userId:bookSourceUrl") 前 16 位）。
 */
function varsFile(userId, scope) {
  const dir = (process.env.DATA_DIR || 'data') + '/vars'
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 忽略 */
  }
  const hash = createHash('sha1')
    .update(`${Number(userId) || 1}:${String(scope || 'default')}`)
    .digest('hex')
    .slice(0, 16)
  return dir + '/' + hash + '.json'
}

function legacyVarsFile(scope) {
  const dir = (process.env.DATA_DIR || 'data') + '/vars'
  const hash = createHash('sha1').update(String(scope || 'default')).digest('hex').slice(0, 16)
  return dir + '/' + hash + '.json'
}

function readVars(userId, scope) {
  try {
    return JSON.parse(readFileSync(varsFile(userId, scope), 'utf8'))
  } catch {
    /* 落到历史文件迁移 */
  }
  if (Number(userId) === 1) {
    try {
      return JSON.parse(readFileSync(legacyVarsFile(scope), 'utf8'))
    } catch {
      return {}
    }
  }
  return {}
}

function writeVars(userId, scope, data) {
  try {
    writeFileSync(varsFile(userId, scope), JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 忽略 */
  }
}

/**
 * worker 在 permission 模型下允许读的路径：运行时代码目录与各级
 * node_modules（jsdom/jquery 及其依赖）。数据目录不在其中。
 */
function workerReadPaths() {
  const paths = new Set()
  const add = (path) => {
    if (!path || !existsSync(path)) return
    paths.add(path)
    try {
      paths.add(realpathSync(path))
    } catch {
      /* 忽略 */
    }
  }
  add(dirname(WORKER_FILE))
  let dir = dirname(WORKER_FILE)
  for (;;) {
    add(join(dir, 'node_modules'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const name of ['jquery', 'jsdom']) {
    try {
      add(dirname(require.resolve(name)))
    } catch {
      /* 依赖缺失时 worker 启动会明确报错 */
    }
  }
  return [...paths]
}

/** 以 root 运行时尽量降权到 nobody；仓库路径对 nobody 不可达时保持原用户，
 *  permission 模型仍限制文件/进程面。 */
function dropUidOptions() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return {}
  let dir = dirname(WORKER_FILE)
  const parts = []
  for (;;) {
    parts.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const reachable = parts.every((part) => {
    try {
      return (statSync(part).mode & 0o005) === 0o005
    } catch {
      return false
    }
  })
  return reachable ? { uid: 65534, gid: 65534 } : {}
}

export class WebviewSourceRuntime {
  /**
   * @param {object} options
   * @param {string} options.html        the source bundle's HTML document
   * @param {string} [options.name]      display name, used in errors only
   * @param {string} [options.baseUrl]   document origin for relative URLs
   * @param {number} [options.timeoutMs] per-call budget
   * @param {string} [options.userAgent]
   * @param {string} [options.deviceId]  reported to the source as `did`
   * @param {string} [options.key]       书源密钥, seeded into the source cache
   * @param {Array<{from: string, to: string}>} [options.rewrites] plain-text rewrites applied before parsing
   * @param {Record<string, string>} [options.headers] extra headers for every bridge HTTP call
   * @param {number} [options.userId]    owner of source variables; isolates vars per user
   */
  constructor(options) {
    if (!options?.html) throw new SourceError('html is required', { code: 'SOURCE_INVALID' })
    this.name = options.name || 'unnamed source'
    this.html = options.html
    this.baseUrl = options.baseUrl || 'http://localhost'
    this.timeoutMs = options.timeoutMs ?? 30000
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT
    this.deviceId = options.deviceId || 'server-0001'
    this.key = options.key || ''
    this.rewrites = options.rewrites || []
    this.extraHeaders = options.headers || {}
    this.userId = Number(options.userId) || 1
    this.cookies = new CookieJar()
    /** @type {Map<string, string>} */
    this.cache = new Map()
    /** @type {string[]} */
    this.logs = []
    /** @type {string[]} */
    this.unsupported = []
    this.exposed = []
    this.missingFunctions = []
    this.exports = {}
    this.window = null
    this.child = null
    this.sequence = 0
    this.pending = new Map()
    this.stderrTail = ''
  }

  async init() {
    if (this.key) {
      // 新版起点类书源从 qdAuthToken + qdAuthKey 读取密钥（pyqdKey 是旧版缓存键），
      // 这里同时写入，服务端无弹窗也能直接使用书源密钥。缓存留在父进程，
      // worker 经桥接 cache.get 读取，密钥不进 worker 环境。
      this.cache.set('pyqdKey', this.key)
      this.cache.set('qdAuthKey', this.key)
      this.cache.set('qdAuthToken', createHash('md5').update(`${this.key}|${Date.now()}`).digest('hex'))
      this.cache.set('LoginInfo', JSON.stringify({ 书源密钥: this.key, key: this.key }))
      this.cache.set('pyqdDid', this.deviceId)
    }

    const execArgv = [
      PERMISSION_FLAG,
      ...workerReadPaths().map((path) => `--allow-fs-read=${path}`),
      '--max-old-space-size=512',
    ]
    this.child = fork(WORKER_FILE, [], {
      execArgv,
      env: {},
      cwd: tmpdir(),
      silent: true,
      ...dropUidOptions(),
    })
    this.child.stderr?.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000)
    })
    this.child.stdout?.on('data', () => {})
    this.child.on('message', (message) => this.#onMessage(message))
    this.child.on('exit', (code) => {
      const error = new SourceError(
        `[${this.name}] source worker exited (${code})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`,
        { code: 'SOURCE_WORKER_EXIT' },
      )
      for (const pending of this.pending.values()) pending.reject(error)
      this.pending.clear()
      this.child = null
    })

    await this.#request(
      'init',
      {
        options: {
          html: this.html,
          name: this.name,
          baseUrl: this.baseUrl,
          timeoutMs: this.timeoutMs,
          userAgent: this.userAgent,
          deviceId: this.deviceId,
          rewrites: this.rewrites,
          debugBridge: Boolean(process.env.SOURCE_DEBUG_BRIDGE),
        },
      },
      this.timeoutMs + 15000,
    )
    return this
  }

  #onMessage(message) {
    if (message?.type === 'bridge') {
      this.#handleBridgeCall(message.name, message.args || [])
        .then((value) => this.child?.send({ type: 'bridge-result', id: message.id, ok: true, value: value ?? null }))
        .catch((error) =>
          this.child?.send({
            type: 'bridge-result',
            id: message.id,
            ok: false,
            error: String(error?.message || error),
            code: error?.code || 'SOURCE_BRIDGE',
          }),
        )
      return
    }
    if (message?.type !== 'result') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    const state = message.state || {}
    this.exposed = state.exposed || this.exposed
    this.missingFunctions = state.missingFunctions || this.missingFunctions
    this.logs = state.logs || this.logs
    this.unsupported = state.unsupported || this.unsupported
    this.window = {}
    for (const name of state.windowFunctions || []) {
      this.window[name] = (...args) => this.#request('callWindow', { fn: name, args }, this.timeoutMs + 5000)
    }
    if (message.ok) pending.resolve(message.value ?? null)
    else pending.reject(new SourceError(message.error || 'source worker failed', { code: message.code || 'SOURCE_ERROR' }))
  }

  #request(type, payload, timeoutMs) {
    if (!this.child) {
      return Promise.reject(new SourceError('runtime not initialised; call init() first', { code: 'SOURCE_STATE' }))
    }
    this.sequence += 1
    const id = this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.dispose()
        reject(new SourceError(`${this.name} ${type} timed out after ${timeoutMs}ms`, { code: 'SOURCE_TIMEOUT' }))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.child.send({ type, id, ...payload })
    })
  }

  /** 桥接调用中需要真实能力的子集，在父进程执行 */
  async #handleBridgeCall(name, args) {
    switch (name) {
      case 'getVariable': {
        const vars = readVars(this.userId, this.baseUrl)
        const key = String(args[0] ?? '')
        return vars[key] === undefined ? null : vars[key]
      }
      case 'setVariable': {
        const vars = readVars(this.userId, this.baseUrl)
        vars[String(args[0] ?? '')] = String(args[1] ?? '')
        writeVars(this.userId, this.baseUrl, vars)
        return String(args[1] ?? '')
      }
      case 'getLoginUser':
        return readVars(this.userId, this.baseUrl).loginUser || ''
      case 'http':
        return this.#http(args)
      case 'cookie.get':
        return this.cookies.get(args[0])
      case 'cookie.set':
        this.cookies.set(args[0], args[1])
        return null
      case 'cookie.setcookie':
        this.cookies.setCookie(args[0], args[1], args[2])
        return null
      case 'cookie.getCookie':
        return this.cookies.getCookie(args[0], args[1])
      case 'cookie.remove':
        this.cookies.remove(args[0])
        return null
      case 'cache.get':
        return this.cache.get(String(args[0])) ?? null
      case 'cache.set':
        this.cache.set(String(args[0]), String(args[1] ?? ''))
        return null
      case 'cache.remove':
        this.cache.delete(String(args[0]))
        return null
      default:
        throw new SourceError(`bridge call "${name}" is not implemented on the server`, {
          code: 'SOURCE_BRIDGE_UNSUPPORTED',
        })
    }
  }

  /**
   * @param {any[]} args [method, url, body, headersJson, followRedirects, contentType]
   */
  async #http(args) {
    const [rawMethod, rawUrl, rawBody, rawHeaders, rawFollow, rawContentType] = args
    const method = String(rawMethod || 'get').toUpperCase()
    const url = String(rawUrl || '')
    if (!/^https?:\/\//i.test(url)) throw new SourceError(`bridge http got a non-http url: ${url}`, { code: 'SOURCE_HTTP' })

    /** @type {Record<string, string>} */
    const headers = { 'user-agent': this.userAgent, ...this.extraHeaders }
    if (rawHeaders) {
      try {
        const parsed = typeof rawHeaders === 'string' ? JSON.parse(rawHeaders || '{}') : rawHeaders
        for (const [key, value] of Object.entries(parsed || {})) headers[key.toLowerCase()] = String(value)
      } catch {
        /* a malformed header string is tolerated, as the client bridge does */
      }
    }
    const cookie = this.cookies.get(url)
    if (cookie) headers.cookie = cookie
    if (rawContentType) headers['content-type'] = String(rawContentType)
    if (rawBody && !headers['content-type']) headers['content-type'] = 'application/json'

    const followRedirects = rawFollow === undefined ? true : Boolean(rawFollow)
    const init = { method, headers, redirect: followRedirects ? 'follow' : 'manual' }
    if (rawBody !== undefined && rawBody !== null && rawBody !== '' && method !== 'GET' && method !== 'HEAD') {
      init.body = String(rawBody)
    }

    let response
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (error) {
      throw new SourceError(`bridge http failed: ${method} ${url}: ${error.message}`, { code: 'SOURCE_HTTP', cause: error })
    }

    const buffer = Buffer.from(await response.arrayBuffer())
    const setCookie = response.headers.getSetCookie?.() ?? []
    for (const line of setCookie) {
      const pair = line.split(';')[0]
      const index = pair.indexOf('=')
      if (index > 0) this.cookies.setCookie(url, pair.slice(0, index).trim(), pair.slice(index + 1).trim())
    }

    const contentType = response.headers.get('content-type') || ''
    /** @type {Record<string, string[]>} */
    const headerMap = {}
    for (const [key, value] of response.headers.entries()) headerMap[key] = [value]

    return {
      method: method.toLowerCase(),
      url: response.url || url,
      body: toBase64(buffer),
      headers: headerMap,
      statusCode: response.status,
      statusMessage: response.statusText,
      data: decodeBody(buffer, contentType),
    }
  }

  /**
   * Invoke a source function and normalize the result to a plain JS value.
   * Sources answer with JSON text (`JSON.stringify([...])`) for the structured
   * functions and with plain text for content, so JSON is parsed when it parses.
   * （归一化在 worker 内完成，父进程只收纯数据。）
   */
  async call(fn, ...args) {
    if (!this.child) throw new SourceError('runtime not initialised; call init() first', { code: 'SOURCE_STATE' })
    if (!this.exposed.includes(fn)) {
      throw new SourceError(`[${this.name}] source has no function "${fn}"`, { code: 'SOURCE_NO_FUNCTION' })
    }
    return this.#request('call', { fn, args }, this.timeoutMs + 5000)
  }

  search(keyword, page = 1) {
    return this.call('search', String(keyword), Number(page) || 1)
  }

  info(bookUrl) {
    return this.call('info', String(bookUrl))
  }

  chapter(tocUrl) {
    return this.call('chapter', String(tocUrl))
  }

  /** Content is plain text: JSON-shaped text is deliberately left untouched. */
  async content(chapterUrl) {
    const value = await this.callRaw('content', String(chapterUrl))
    return value == null ? '' : String(value)
  }

  finds() {
    return this.call('getfinds')
  }

  find(url, page = 1) {
    return this.call('find', String(url), Number(page) || 1)
  }

  /** Invoke a function verbatim, without JSON normalization. */
  async callRaw(fn, ...args) {
    if (!this.child) throw new SourceError('runtime not initialised; call init() first', { code: 'SOURCE_STATE' })
    if (!this.exposed.includes(fn)) {
      throw new SourceError(`[${this.name}] source has no function "${fn}"`, { code: 'SOURCE_NO_FUNCTION' })
    }
    return this.#request('callRaw', { fn, args }, this.timeoutMs + 5000)
  }

  dispose() {
    const child = this.child
    this.child = null
    this.window = null
    if (!child) return
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
}

/**
 * Build a runtime from a Legado-style book source entry (`{bookSourceName, bookSourceUrl, html}`).
 * A plain HTML string is also accepted.
 *
 * @param {string | {bookSourceName?: string, bookSourceUrl?: string, html: string}} source
 * @param {Partial<ConstructorParameters<typeof WebviewSourceRuntime>[0]>} [options]
 */
export function createRuntime(source, options = {}) {
  const isObject = source && typeof source === 'object'
  const html = isObject ? source.html : String(source)
  return new WebviewSourceRuntime({
    ...options,
    html,
    name: options.name || (isObject ? source.bookSourceName : undefined),
    baseUrl: options.baseUrl || (isObject ? source.bookSourceUrl : undefined) || 'http://localhost',
  })
}

export default WebviewSourceRuntime
