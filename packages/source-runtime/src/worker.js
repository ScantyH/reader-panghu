/**
 * WebView 书源的隔离执行进程（由 index.js 以 Node permission 模型 fork）。
 *
 * 书源脚本是不可信代码：jsdom 不是安全边界，脚本可经桥接函数的
 * `.constructor` 触及宿主 realm。因此 jsdom 与书源脚本只在这个子进程里跑：
 * - permission 模型只放行读运行时代码与依赖目录，数据目录、环境变量、
 *   子进程、原生插件全部拒绝；
 * - 网络模块在加载 jsdom 后封死，桥接 http 由父进程代发；
 * - 与父进程只通过 IPC 交换 JSON 纯数据（桥接请求/结果、函数调用/返回）。
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { JSDOM, VirtualConsole } from 'jsdom'

const require = createRequire(import.meta.url)
const JQUERY_SOURCE = readFileSync(require.resolve('jquery'), 'utf8')
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

/** Bridge call names this runtime can serve without a human in front of it. */
const INTERACTIVE_CALLS = new Set([
  'startBrowser',
  'startBrowserWithShouldOverrideUrlLoading',
  'startBrowserDp',
  'startBrowserDpwithHtml',
  'webview',
  'getVerificationCode',
  'back',
])

export class SourceError extends Error {
  constructor(message, { code = 'SOURCE_ERROR', cause } = {}) {
    super(message, { cause })
    this.name = 'SourceError'
    this.code = code
  }
}

function parseJsonish(value) {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (!text) return value
  const first = text[0]
  if (first !== '[' && first !== '{' && first !== '"') return value
  try {
    return JSON.parse(text)
  } catch {
    return value
  }
}

function withTimeout(promise, ms, label) {  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SourceError(`${label} timed out after ${ms}ms`, { code: 'SOURCE_TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

class InnerRuntime {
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
   */
  constructor(options) {
    if (!options?.html) throw new SourceError('html is required', { code: 'SOURCE_INVALID' })
    this.name = options.name || 'unnamed source'
    this.html = options.html
    this.baseUrl = options.baseUrl || 'http://localhost'
    this.timeoutMs = options.timeoutMs ?? 30000
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT
    this.deviceId = options.deviceId || 'server-0001'
    this.rewrites = options.rewrites || []
    this.bridgeRequest = options.bridgeRequest
    this.debugBridge = Boolean(options.debugBridge)
    /** @type {string[]} */
    this.logs = []
    /** @type {string[]} */
    this.unsupported = []
    this.dom = null
    this.window = null
  }

  async init() {
    let html = this.html
    for (const { from, to } of this.rewrites) {
      if (from) html = html.split(from).join(to)
    }

    const virtualConsole = new VirtualConsole()
    virtualConsole.on('jsdomError', (error) => {
      this.#log(`jsdom: ${error.message}`)
    })

    this.dom = new JSDOM(html, {
      url: this.baseUrl,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole,
    })
    this.window = this.dom.window

    this.window.flutter_inappwebview = { callHandler: (name, ...args) => this.#handleBridgeCall(name, args) }
    this.window.flutterBridge = undefined

    // jQuery first: sources assume `$` from their <script src> tag, which the
    // server never fetches.
    this.window.eval(JQUERY_SOURCE)

    // All inline scripts must run as ONE unit: sources declare helper classes
    // (`class FlutterJSBridge`) in one <script> and instantiate them in the next,
    // and class bindings do not survive from one eval scope to the next.
    const scripts = [...this.window.document.querySelectorAll('script')].filter((el) => !el.getAttribute('src'))
    const bundle = scripts.map((el) => el.textContent || '').join('\n;\n')
    const exportShim = `;window.__sourceRuntime = (function () {
      var names = ['search', 'info', 'chapter', 'content', 'getfinds', 'find', 'pay', 'getloginurl', 'login', 'imagedecrypt', 'shouldOverrideUrlLoading'];
      var out = {};
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        try { out[n] = (typeof eval(n) === 'function') ? eval(n) : null; } catch (e) { out[n] = null; }
      }
      return out;
    })();`

    try {
      this.window.eval(bundle + exportShim)
    } catch (error) {
      throw new SourceError(`[${this.name}] source bundle failed to evaluate: ${error.message}`, {
        code: 'SOURCE_SCRIPT_ERROR',
        cause: error,
      })
    }

    /** @type {Record<string, Function|null>} */
    this.exports = this.window.__sourceRuntime || {}
    this.exposed = Object.entries(this.exports)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name)

    const missing = ['search', 'info', 'chapter', 'content'].filter((fn) => !this.exposed.includes(fn))
    if (missing.length === 4) {
      throw new SourceError(`[${this.name}] source defines no book-source functions`, { code: 'SOURCE_INVALID' })
    }
    this.missingFunctions = missing
    return this
  }

  #log(line) {
    if (this.logs.length < 200) this.logs.push(String(line))
  }

  async #handleBridgeCall(name, args) {
    if (this.debugBridge) {
      const head = args.map((value) => (typeof value === 'string' ? value.slice(0, 120) : value)).slice(0, 2)
      console.error(`[bridge] ${name} ${JSON.stringify(head)}`)
    }
    switch (name) {
      case 'getVariable':
      case 'setVariable':
        return this.bridgeRequest(name, args)
      case 'log':
        this.#log(args[0])
        return true
      case 'text':
        this.#log(`[text:${args[0]}] ${args[1]}`)
        return true
      case 'showToast':
        this.#log(`[toast] ${args[0]}`)
        return true
      case 'http':
      case 'cookie.get':
      case 'cookie.set':
      case 'cookie.setcookie':
      case 'cookie.getCookie':
      case 'cookie.remove':
      case 'cache.get':
      case 'cache.set':
      case 'cache.remove':
        return this.bridgeRequest(name, args)
      case 'CookieJar':
        return true
      case 'getWebViewUA':
        return this.userAgent
      case 'id':
        return this.deviceId
      case 'device':
        return 'server'
      case 'version':
        return '0.1.0'
      case 'buildNumber':
        return '0'
      case 'toTraditional':
      case 'toSimplified':
        return String(args[0] ?? '')
      case 'base64encode':
        return Buffer.from(String(args[0] ?? ''), 'utf8').toString('base64')
      case 'base64decode':
        return Buffer.from(String(args[0] ?? ''), 'base64').toString('utf8')
      case 'addbook':
        this.#log(`[addbook] ${args[0]}`)
        return ''
      /* ── 轻悦 / 时光 规则说明里要求的桥接接口 ── */
      case 'htmlToText': {
        const html = String(args[0] ?? '')
        return html
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/p>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .trim()
      }
      case 'getWidth':
        return 412
      case 'getHeight':
        return 892
      case 'getsourceurl':
        return this.baseUrl
      case 'getReadBook':
        return typeof args[0] === 'string' ? args[0] : ''
      case 'getdurChapterIndex':
        return Number(args[0] ?? 0) || 0
      case 'getsearch':
        return String(args[0] ?? '')
      case 'getDirectoryList':
        return ''
      case 'getLoginUser':
        return this.bridgeRequest(name, args)
      case 'setHtml':
        return ''
      case 'openurl':
      case 'startBrowser':
      case 'startBrowserDp':
      case 'startBrowserDpwithHtml':
      case 'startBrowserDpWithShouldOverrideUrlLoading':
      case 'startBrowserWithShouldOverrideUrlLoading':
        return ''
      case 'back':
        return ''
      case 'refreshContent':
      case 'refreshExplore':
        return ''
      case 'getVerificationCode':
        return ''
      case 'showsvg':
      case 'getsvg':
      case 'addsvg':
        return ''
      case 'voice':
      case 'putLyric':
      case 'showvideoplay':
        return ''
      case 'webview':
      case 'webviewajax':
        return ''
      case 'searchbook':
        return ''
      case 'showLongToast':
        return this.#log(`[toast] ${String(args[0] ?? '')}`)
      case 'utf8ToGbkUrlEncoded':
        return encodeURIComponent(String(args[0] ?? ''))
      default:
        if (INTERACTIVE_CALLS.has(name)) {
          this.unsupported.push(name)
          this.#log(`[unsupported] ${name} needs an interactive client`)
          return ''
        }
        this.unsupported.push(name)
        this.#log(`[unsupported] ${name}`)
        throw new SourceError(`bridge call "${name}" is not implemented on the server`, { code: 'SOURCE_BRIDGE_UNSUPPORTED' })
    }
  }

  /**
   * Invoke a source function and normalize the result to a plain JS value.
   * Sources answer with JSON text (`JSON.stringify([...])`) for the structured
   * functions and with plain text for content, so JSON is parsed when it parses.
   */
  async call(fn, ...args) {
    if (!this.window) throw new SourceError('runtime not initialised; call init() first', { code: 'SOURCE_STATE' })
    const target = this.exports?.[fn]
    if (typeof target !== 'function') {
      throw new SourceError(`[${this.name}] source has no function "${fn}"`, { code: 'SOURCE_NO_FUNCTION' })
    }
    const value = await withTimeout(
      Promise.resolve(target.apply(this.window, args)),
      this.timeoutMs,
      `${this.name}.${fn}`,
    )
    return value === undefined ? null : parseJsonish(value)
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
    if (!this.window) throw new SourceError('runtime not initialised; call init() first', { code: 'SOURCE_STATE' })
    const target = this.exports?.[fn]
    if (typeof target !== 'function') {
      throw new SourceError(`[${this.name}] source has no function "${fn}"`, { code: 'SOURCE_NO_FUNCTION' })
    }
    const value = await withTimeout(
      Promise.resolve(target.apply(this.window, args)),
      this.timeoutMs,
      `${this.name}.${fn}`,
    )
    return value === undefined ? null : value
  }

  dispose() {
    try {
      this.window?.close()
    } catch {
      /* ignore */
    }
    this.dom = null
    this.window = null
  }
}

// 封死网络出口（jsdom 已加载完毕）：书源脚本即使逃出 jsdom 也发不出请求，
// 合法桥接 http 由父进程代发。XHR 等 jsdom 内部网络路径同样走这些模块。
{
  const deny = (name) => () => {
    throw new Error(`${name} 在书源沙箱中不可用`)
  }
  for (const [mod, methods] of Object.entries({
    'node:net': ['connect', 'createConnection', 'createServer'],
    'node:http': ['request', 'get', 'createServer'],
    'node:https': ['request', 'get', 'createServer'],
    'node:http2': ['connect', 'createServer', 'createSecureServer'],
    'node:tls': ['connect', 'createServer'],
    'node:dgram': ['createSocket'],
    'node:dns': ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny'],
  })) {
    try {
      const loaded = require(mod)
      for (const method of methods) {
        try {
          loaded[method] = deny(`${mod}.${method}`)
        } catch {
          /* 只读导出忽略 */
        }
      }
    } catch {
      /* 模块不可用即无出口 */
    }
  }
  delete globalThis.fetch
  delete globalThis.WebSocket
  delete globalThis.XMLHttpRequest
}

/* ------------------------------------------------------------ IPC 主循环 */

let runtime = null
let bridgeSequence = 0
const bridgePending = new Map()

const bridgeRequest = (name, args) =>
  new Promise((resolve, reject) => {
    bridgeSequence += 1
    const id = bridgeSequence
    bridgePending.set(id, { resolve, reject })
    process.send({ type: 'bridge', id, name, args })
  })

const stateOf = () => ({
  exposed: runtime?.exposed || [],
  missingFunctions: runtime?.missingFunctions || [],
  windowFunctions: ['qget', 'qdPanelHtml'].filter((name) => typeof runtime?.window?.[name] === 'function'),
  logs: runtime?.logs || [],
  unsupported: runtime?.unsupported || [],
})

process.on('message', async (message) => {
  if (message?.type === 'bridge-result') {
    const pending = bridgePending.get(message.id)
    if (!pending) return
    bridgePending.delete(message.id)
    if (message.ok) pending.resolve(message.value)
    else pending.reject(new SourceError(message.error || 'bridge failed', { code: message.code || 'SOURCE_BRIDGE' }))
    return
  }
  const { id, type } = message || {}
  try {
    let value = null
    if (type === 'init') {
      runtime = new InnerRuntime({ ...message.options, bridgeRequest })
      await runtime.init()
    } else if (type === 'call') {
      value = await runtime.call(message.fn, ...(message.args || []))
    } else if (type === 'callRaw') {
      value = await runtime.callRaw(message.fn, ...(message.args || []))
    } else if (type === 'callWindow') {
      const target = runtime?.window?.[message.fn]
      if (typeof target !== 'function') throw new SourceError(`window.${message.fn} is not a function`, { code: 'SOURCE_NO_FUNCTION' })
      value = await withTimeout(
        Promise.resolve(target.apply(runtime.window, message.args || [])),
        runtime.timeoutMs,
        `${runtime.name}.window.${message.fn}`,
      )
      if (value === undefined) value = null
    } else if (type === 'dispose') {
      runtime?.dispose()
      process.send({ type: 'result', id, ok: true, value: null, state: stateOf() })
      process.exit(0)
    } else {
      throw new SourceError(`unknown worker message ${type}`, { code: 'SOURCE_STATE' })
    }
    process.send({ type: 'result', id, ok: true, value: value === undefined ? null : value, state: stateOf() })
  } catch (error) {
    process.send({
      type: 'result',
      id,
      ok: false,
      error: String(error?.message || error),
      code: error?.code || 'SOURCE_ERROR',
      state: stateOf(),
    })
  }
})
