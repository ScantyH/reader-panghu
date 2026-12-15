/**
 * Legado 规则里的 JS 沙箱。
 *
 * 支持 `@js:` 与 `<js>…</js>` 两种写法，暴露 Legado 常用的 `java.*` API 子集。
 *
 * 书源代码是不可信输入，node:vm 不是安全边界（拿到任一宿主函数的
 * `.constructor` 即可逃逸）。因此每段书源 JS 都在一个独立子进程里执行：
 * Node permission 模型只允许它读 worker 文件本身，环境变量清空，
 * 网络模块在 worker 内封死，主进程与 worker 只交换 JSON 纯数据。
 * 即使书源逃出 vm，也只能碰到这个无权限的子进程。
 *
 * 明确不支持（会抛错而不是静默）：需要同步网络的 `java.ajax`、`java.webView`、
 * 依赖登录态/CookieJar 的调用。这类规则往往同时需要书源登录，服务端无法可靠模拟。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_TIMEOUT_MS = 3000
const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'js-sandbox-worker.js')
// worker 源码由父进程读入后经 -e 启动：permission 模型不放行任何文件读，
// 降权到 nobody 后也不依赖仓库路径对该用户可达。
let workerSource = null
const loadWorkerSource = () => (workerSource ??= readFileSync(WORKER_FILE, 'utf8'))
// Node 23+ 用 --permission，22 用 --experimental-permission
const PERMISSION_FLAG = Number(process.versions.node.split('.')[0]) >= 23 ? '--permission' : '--experimental-permission'

const jsonSafe = (value, fallback) => {
  try {
    return JSON.parse(JSON.stringify(value ?? fallback))
  } catch {
    return fallback
  }
}

/**
 * 执行一段书源 JS（同步接口不变，内部 spawn 隔离子进程）。
 * @param {string} code       脚本源码
 * @param {object} options
 * @param {unknown} options.result  上一步的取值（Legado 的 result）
 * @param {string} [options.baseUrl]
 * @param {Record<string, string>} [options.vars]
 * @returns {string}
 */
export function runSourceJs(code, { result, baseUrl = '', vars = {}, book = null } = {}) {
  const input = JSON.stringify({
    code: String(code),
    result: jsonSafe(result, String(result ?? '')),
    baseUrl: String(baseUrl || ''),
    vars: jsonSafe(vars, {}),
    book: jsonSafe(book, null),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  })
  const child = spawnSync(
    process.execPath,
    [PERMISSION_FLAG, '--max-old-space-size=128', '--input-type=module', '-e', loadWorkerSource()],
    {
      input,
      encoding: 'utf8',
      env: {},
      cwd: tmpdir(),
      timeout: DEFAULT_TIMEOUT_MS + 5000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      // 以 root 运行时降权到 nobody，逃逸代码也无法向主进程发信号或读数据目录
      ...(typeof process.getuid === 'function' && process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {}),
    },
  )
  let payload = null
  try {
    payload = JSON.parse(String(child.stdout || ''))
  } catch {
    /* 下面统一报错 */
  }
  if (!payload) {
    const detail = child.error?.message || String(child.stderr || '').trim().slice(0, 200) || `exit ${child.status}`
    throw new Error(`JS 规则执行失败：沙箱进程异常（${detail}）`)
  }
  if (payload.vars && vars && typeof vars === 'object') Object.assign(vars, payload.vars)
  if (!payload.ok) throw new Error(`JS 规则执行失败：${payload.error}`)
  return String(payload.output ?? '')
}

/** 判断规则是否含 JS 段 */
export const hasJs = (rule) => /@js:|<js>/.test(String(rule ?? ''))
