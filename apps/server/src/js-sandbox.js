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

import { spawn } from 'node:child_process'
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
 * 沙箱子进程并发上限：搜索多源并行时每段 JS 一个子进程，
 * 无上限会 fork 上百个进程打满弱 NAS；超限排队等待。
 */
const MAX_CONCURRENT = Math.max(1, Math.floor(Number(process.env.JS_SANDBOX_CONCURRENCY || 8)) || 8)
let runningSandboxes = 0
const sandboxWaiters = []
const acquireSandbox = () =>
  new Promise((resolve) => {
    if (runningSandboxes < MAX_CONCURRENT) {
      runningSandboxes += 1
      resolve()
    } else {
      sandboxWaiters.push(resolve)
    }
  })
const releaseSandbox = () => {
  const next = sandboxWaiters.shift()
  if (next) next()
  else runningSandboxes -= 1
}

/**
 * 执行一段书源 JS（异步：子进程等待期间事件循环照常服务其他请求，
 * 此前 spawnSync 会让全站接口/SSE/进度同步冻结数秒）。
 * @param {string} code       脚本源码
 * @param {object} options
 * @param {unknown} options.result  上一步的取值（Legado 的 result）
 * @param {string} [options.baseUrl]
 * @param {Record<string, string>} [options.vars]
 * @returns {Promise<string>}
 */
export async function runSourceJs(code, { result, baseUrl = '', vars = {}, book = null } = {}) {
  const input = JSON.stringify({
    code: String(code),
    result: jsonSafe(result, String(result ?? '')),
    baseUrl: String(baseUrl || ''),
    vars: jsonSafe(vars, {}),
    book: jsonSafe(book, null),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  })
  await acquireSandbox()
  try {
    const { stdout, stderr, status, error } = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [PERMISSION_FLAG, '--max-old-space-size=128', '--input-type=module', '-e', loadWorkerSource()],
        {
          env: {},
          cwd: tmpdir(),
          windowsHide: true,
          // 以 root 运行时降权到 nobody，逃逸代码也无法向主进程发信号或读数据目录
          ...(typeof process.getuid === 'function' && process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {}),
        },
      )
      let out = ''
      let err = ''
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      // vm 内已有 3 秒超时；进程级再兜一层，超时强杀不留僵尸进程
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({ stdout: out, stderr: err, status: null, error: new Error('沙箱进程超时') })
      }, DEFAULT_TIMEOUT_MS + 5000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        out += chunk
        if (out.length > 16 * 1024 * 1024) child.kill('SIGKILL')
      })
      child.stderr.on('data', (chunk) => {
        if (err.length < 64 * 1024) err += chunk
      })
      child.on('error', (spawnError) => finish({ stdout: out, stderr: err, status: null, error: spawnError }))
      child.on('close', (code) => finish({ stdout: out, stderr: err, status: code, error: null }))
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
    let payload = null
    try {
      payload = JSON.parse(String(stdout || ''))
    } catch {
      /* 下面统一报错 */
    }
    if (!payload) {
      const detail = error?.message || String(stderr || '').trim().slice(0, 200) || `exit ${status}`
      throw new Error(`JS 规则执行失败：沙箱进程异常（${detail}）`)
    }
    if (payload.vars && vars && typeof vars === 'object') Object.assign(vars, payload.vars)
    if (!payload.ok) throw new Error(`JS 规则执行失败：${payload.error}`)
    return String(payload.output ?? '')
  } finally {
    releaseSandbox()
  }
}

/** 判断规则是否含 JS 段 */
export const hasJs = (rule) => /@js:|<js>/.test(String(rule ?? ''))
