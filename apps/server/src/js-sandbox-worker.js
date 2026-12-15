/**
 * 书源规则 JS 的隔离执行进程（由 js-sandbox.js 以 Node permission 模型启动）。
 *
 * 安全边界不在 node:vm（官方明确它不是隔离机制），而在本进程：
 * - 启动时 --permission 只允许读本文件，文件系统其余路径、子进程、
 *   worker_threads、原生插件全部拒绝；环境变量为空；
 * - 网络模块在执行书源代码前被封死，书源规则本就不需要同步网络；
 * - 与主进程只通过 stdin/stdout 交换 JSON 纯数据，不传函数/对象引用；
 * - java/cookie/console 在 vm context 内部定义，书源拿不到宿主 realm 的函数。
 */

import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)

// 封死网络出口：即使书源逃出 vm context，也拿不到可用的 net/http/dns
const deny = (name) => () => {
  throw new Error(`${name} 在书源 JS 沙箱中不可用`)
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
        /* 只读导出忽略，permission 模型仍兜底文件/进程面 */
      }
    }
  } catch {
    /* 模块不可用即无出口 */
  }
}
delete globalThis.fetch
delete globalThis.WebSocket
delete globalThis.XMLHttpRequest

const readStdin = () =>
  new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })

const main = async () => {
  const input = JSON.parse(await readStdin())
  const vars = { ...(input.vars || {}) }

  // 宿主能力只经这个回调以字符串进出；它被 context 内的闭包捕获后即从全局删除，
  // 书源代码无法直接引用它，更拿不到它的 .constructor 所在的宿主 realm。
  const hostCall = (name, arg) => {
    switch (name) {
      case 'md5':
        return createHash('md5').update(String(arg), 'utf8').digest('hex')
      case 'base64Encode':
        return Buffer.from(String(arg), 'utf8').toString('base64')
      case 'base64Decode':
        return Buffer.from(String(arg), 'base64').toString('utf8')
      case 'randomUUID':
        return randomUUID()
      case 'put': {
        const [key, value] = JSON.parse(arg)
        vars[key] = value
        return String(value ?? '')
      }
      default:
        throw new Error(`unknown host call ${name}`)
    }
  }

  const sandbox = {
    __inputJson: JSON.stringify({
      result: input.result ?? '',
      baseUrl: input.baseUrl || '',
      vars,
      book: input.book ?? null,
    }),
    __hostCall: hostCall,
  }
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: true, wasm: false },
  })
  // 在 context 内部组装全局：result/book/vars 由 JSON 在 context 内解析，
  // java/cookie/console 是 context realm 的函数，不暴露宿主对象。
  vm.runInContext(
    `(() => {
      const host = globalThis.__hostCall;
      const input = JSON.parse(globalThis.__inputJson);
      delete globalThis.__hostCall;
      delete globalThis.__inputJson;
      const vars = input.vars || {};
      globalThis.result = input.result;
      globalThis.baseUrl = input.baseUrl;
      globalThis.book = input.book;
      globalThis.source = null;
      globalThis.cookie = { getCookie: () => '', setCookie: () => '' };
      globalThis.console = { log: () => {} };
      globalThis.java = {
        ajax: () => { throw new Error('java.ajax 需要同步网络请求，服务端暂不支持'); },
        get: (key) => vars[key] ?? '',
        put: (key, value) => { vars[key] = value; host('put', JSON.stringify([key, value])); return value; },
        log: () => '',
        base64Encode: (text) => host('base64Encode', String(text)),
        base64Decode: (text) => host('base64Decode', String(text)),
        md5Encode: (text) => host('md5', String(text)),
        md5Encode16: (text) => host('md5', String(text)).slice(8, 24),
        encodeURI: (text) => encodeURIComponent(String(text)),
        timeFormat: (time) => new Date(Number(time) || Date.now()).toISOString(),
        randomUUID: () => host('randomUUID', ''),
      };
    })()`,
    context,
  )

  try {
    const value = vm.runInContext(String(input.code), context, {
      timeout: Number(input.timeoutMs) || 3000,
      displayErrors: true,
    })
    const output = value !== undefined ? value : sandbox.result
    let text
    if (output == null) text = ''
    else if (Array.isArray(output)) text = output.join('\n')
    else if (typeof output === 'object') text = JSON.stringify(output)
    else text = String(output)
    process.stdout.write(JSON.stringify({ ok: true, output: text, vars }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message || error), vars }))
  }
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message || error), vars: {} }))
})
