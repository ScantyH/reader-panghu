/**
 * 认证地基。
 *
 * 设计取舍：
 * - 密码用 Node 内置 `scrypt`，不引依赖；
 * - 会话落在 SQLite 的 sessions 表，但带 boot_id：进程重启后旧会话全部失效，必须重新登录；cookie 与 `Authorization: Bearer`
 *   都接受，后者给 Legado 这类客户端用；
 * - **未配置任何密码用户时是"单用户"模式，但只对本机请求开放**：
 *   回环地址请求落到 user 1 免登录；远程请求一律要求先完成初始化
 *   （本机注册首个管理员，或用 SETUP_TOKEN 远程注册，或用
 *   ADMIN_USERNAME/ADMIN_PASSWORD 环境变量种管理员），否则任何人
 *   都能在设密码前读写全部 API 或抢走管理员。确需旧行为时显式设置
 *   ALLOW_INSECURE_SINGLE_USER=1（不推荐，等于把实例对网络敞开）。
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { runWithUser } from './db.js'
import { permissionOf } from './user-perms.js'

export const DEFAULT_USER_ID = 1
const SESSION_COOKIE = 'rp_session'

/** 本进程的唯一标识：写进会话，重启后旧 token 一律视为失效。 */
const BOOT_ID = randomBytes(12).toString('hex')

/** 会话 TTL 仍是 30 天；但实际寿命不超过本次进程运行时间。 */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const isSessionExpired = (session, now = Date.now()) => !session || now - Number(session.createdAt) > SESSION_TTL_MS

const isLoopbackAddress = (address) => {
  const value = String(address || '').toLowerCase().replace(/^::ffff:/, '')
  return value === '::1' || value === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(value)
}

/**
 * 请求是否来自本机。前面挂了反向代理时 socket 地址是代理的（常为回环），
 * 不能据此放行：带 X-Forwarded-For 且未声明 TRUST_PROXY=1 时一律按远程处理；
 * 声明信任代理后以 XFF 首个地址为准。
 */
export const isLocalRequest = (req) => {
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
  if (forwarded) {
    return process.env.TRUST_PROXY === '1' && isLoopbackAddress(forwarded)
  }
  return isLoopbackAddress(req.raw?.socket?.remoteAddress || req.ip)
}

const insecureSingleUser = () => process.env.ALLOW_INSECURE_SINGLE_USER === '1'

/** CORS 白名单：无 Origin（同源/非浏览器）、回环、PUBLIC_BASE_URL、CORS_ORIGINS 显式列表。 */
export const corsOriginAllowed = (origin) => {
  if (!origin) return true
  let url
  try {
    url = new URL(String(origin))
  } catch {
    return false
  }
  if (isLoopbackAddress(url.hostname)) return true
  const allowed = new Set(
    [process.env.PUBLIC_BASE_URL, ...(process.env.CORS_ORIGINS || '').split(',')]
      .map((value) => {
        try {
          return new URL(String(value || '').trim()).origin
        } catch {
          return ''
        }
      })
      .filter(Boolean),
  )
  return allowed.has(url.origin)
}

const setupTokenOk = (req) => {
  const expected = String(process.env.SETUP_TOKEN || '')
  if (!expected) return false
  const given = String(req.headers?.['x-setup-token'] || req.body?.setupToken || '')
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

const sessionCookie = (req, token, maxAge) => {
  const proto = String(req.headers?.['x-forwarded-proto'] || req.protocol || '').split(',')[0].trim()
  const secure = proto === 'https' ? '; Secure' : ''
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${maxAge}`
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(String(password), salt, 64).toString('hex')
  return `${salt}:${hash}`
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':')
  if (!salt || !hash) return false
  try {
    const candidate = scryptSync(String(password), salt, 64)
    const expected = Buffer.from(hash, 'hex')
    return candidate.length === expected.length && timingSafeEqual(candidate, expected)
  } catch {
    return false
  }
}

const parseCookies = (header = '') => {
  const out = {}
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=')
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

export function registerAuth(app, { store }) {
  const ok = (data) => ({ isSuccess: true, errorMsg: '', data })
  const fail = (errorMsg) => ({ isSuccess: false, errorMsg, data: null })

  // 启动时清掉上一进程留下的会话，避免重启后还能拿旧 token 试
  try {
    store.deleteSessionsExceptBoot?.(BOOT_ID)
  } catch {
    /* 老库没有这个方法时忽略 */
  }

  const userCount = () => {
    try {
      return store.listUsers().length
    } catch {
      return 1
    }
  }

  /** 是否开启了多用户（存在带密码的账号） */
  const authEnabled = () => store.listUsers().some((user) => Boolean(user.password))

  /** 从 cookie / Bearer 解析当前用户；未开启多用户时返回默认用户 */
  const tokenOf = (req) => {
    const fromCookie = parseCookies(req.headers?.cookie || '')[SESSION_COOKIE]
    if (fromCookie) return fromCookie
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization || '')?.[1]
    if (bearer) return bearer
    const fromHeader = String(req.headers?.['x-auth-token'] || '').trim()
    if (fromHeader) return fromHeader
    // 反向代理可能剥掉所有自定义头，最后兜底读查询参数
    try {
      return new URL(String(req.raw?.url || ''), 'http://local').searchParams.get('token') || ''
    } catch {
      return ''
    }
  }

  const resolveUserId = (req) => {
    // 单用户模式只认本机请求；远程未初始化时不给默认用户身份
    if (!authEnabled()) return isLocalRequest(req) || insecureSingleUser() ? DEFAULT_USER_ID : null
    const token = tokenOf(req)
    const session = token ? store.getSession(token) : null
    if (!session) return null
    if (isSessionExpired(session)) {
      store.deleteSession(token)
      return null
    }
    // 后端重启后 boot_id 变了：旧会话不再放行，客户端会收到 NEED_LOGIN
    if (String(session.bootId || '') !== BOOT_ID) {
      store.deleteSession(token)
      return null
    }
    return session.userId
  }

  // 把当前用户挂到请求上，供后续路由读取
  app.decorateRequest('userId', DEFAULT_USER_ID)
  // 段评代理（dpPage / dp/*）不在公开路径里：开启多用户后必须登录，
  // 否则未登录者可借服务端请求内网地址（SSRF）。同源 iframe 会带会话 cookie，
  // 客户端也可带 Bearer / ?token=。debugAuth 同理不再免登录。
  const PUBLIC_PATHS = new Set([
    '/reader3/login',
    '/reader3/register',
    '/reader3/logout',
    '/reader3/getAuthMode',
    '/reader3/getUserInfo',
    '/api/health',
  ])

  app.addHook('onRequest', (req, reply, done) => {
    const userId = resolveUserId(req)
    const required = authEnabled() || !(isLocalRequest(req) || insecureSingleUser())
    req.userId = userId
    req.authRequired = required

    // 只有接口需要登录；静态资源与 SPA 外壳必须放行，否则连登录页都打不开
    const path = String(req.raw?.url || '').split('?')[0]
    const isApi = path.startsWith('/reader3/') || path.startsWith('/api/')
    if (required && !userId && isApi && !PUBLIC_PATHS.has(path)) {
      reply.code(401).send({ isSuccess: false, errorMsg: 'NEED_LOGIN', data: null })
      return
    }

    // 让这一请求的全部数据访问自动落到该用户
    runWithUser(userId ?? DEFAULT_USER_ID, done)
  })

  /**
   * 注册策略：默认关闭自助注册。
   * - 尚无带密码账号（首次初始化）时允许注册，且该账号成为管理员；
   * - 之后建号走管理员 /reader3/createUser；
   * - 显式设置 ALLOW_OPEN_REGISTRATION=1 时开放自助注册，但新账号最小权限。
   */
  const openRegistration = () => process.env.ALLOW_OPEN_REGISTRATION === '1'
  // 首次注册（抢管理员的那一步）只允许本机或带 SETUP_TOKEN 的请求
  const firstRegistrationAllowed = (req) =>
    !authEnabled() && (isLocalRequest(req) || insecureSingleUser() || setupTokenOk(req))
  const registrationOpen = (req) => firstRegistrationAllowed(req) || openRegistration()

  app.get('/reader3/getAuthMode', async (req) =>
    ok({
      enabled: authEnabled(),
      userCount: userCount(),
      registrationOpen: registrationOpen(req),
      setupRequired: !authEnabled() && !isLocalRequest(req) && !insecureSingleUser(),
      setupTokenRequired: !authEnabled() && Boolean(process.env.SETUP_TOKEN) && !isLocalRequest(req),
    }),
  )

  /** 诊断用：确认会话是否真的写进数据库 */
  app.get('/reader3/debugAuth', async (req) =>
    ok({
      enabled: authEnabled(),
      sessions: store.countSessions(),
      hasCookie: Boolean(req.headers?.cookie),
      hasBearer: Boolean(req.headers?.authorization),
      resolvedUserId: req.userId ?? null,
      bootId: BOOT_ID,
      pid: process.pid,
    }),
  )

  // 注册频率限制：同一 IP 每小时最多 10 次尝试，防批量开号
  const registerAttempts = new Map()
  const registerRateLimited = (req) => {
    const ip = String(req.ip || req.raw?.socket?.remoteAddress || 'unknown')
    const now = Date.now()
    const recent = (registerAttempts.get(ip) || []).filter((at) => now - at < 60 * 60 * 1000)
    recent.push(now)
    registerAttempts.set(ip, recent)
    if (registerAttempts.size > 10000) registerAttempts.clear()
    return recent.length > 10
  }

  app.post('/reader3/register', async (req, reply) => {
    const username = String(req.body?.username || '').trim()
    const password = String(req.body?.password || '')
    if (!username || password.length < 6) return fail('用户名必填，密码至少 6 位')
    if (registerRateLimited(req)) return fail('注册尝试太频繁，请稍后再试')
    const firstAccount = !authEnabled()
    if (firstAccount && !firstRegistrationAllowed(req)) {
      return fail('首次初始化只能在本机注册，或提供 SETUP_TOKEN；也可用 ADMIN_USERNAME/ADMIN_PASSWORD 环境变量种管理员')
    }
    if (!firstAccount && !openRegistration()) return fail('注册已关闭，请联系管理员创建账号')
    const existing = store.findUserByName(username)
    if (existing && !(firstAccount && existing.id === DEFAULT_USER_ID)) return fail('用户名已存在')
    // 首次注册接管单用户模式的默认账号，继承已有的书架/书源数据并成为管理员
    const defaultUser = firstAccount ? store.listUsers().find((item) => item.id === DEFAULT_USER_ID) : null
    const user =
      defaultUser && !defaultUser.password
        ? store.claimDefaultUser(username, hashPassword(password))
        : store.createUser(username, hashPassword(password), firstAccount ? 'admin' : 'user')
    if (!firstAccount) {
      // 开放注册的新账号最小权限：有限配额，功能开关全关，管理员按需放开
      store.updateUserSettings(user.id, {
        bookLimit: 200,
        sourceLimit: 50,
        allowWebdav: false,
        allowWarehouse: false,
        allowEditSources: false,
        allowEditRss: false,
      })
    }
    const token = randomBytes(24).toString('hex')
    store.createSession(token, { userId: user.id, username: user.username, bootId: BOOT_ID })
    reply.header('set-cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)))
    return ok({ username: user.username, token })
  })

  app.post('/reader3/login', async (req, reply) => {
    const username = String(req.body?.username || '').trim()
    const password = String(req.body?.password || '')
    const user = store.findUserByName(username)
    if (!user || !verifyPassword(password, user.password)) return fail('用户名或密码不正确')
    const token = randomBytes(24).toString('hex')
    store.createSession(token, { userId: user.id, username: user.username, bootId: BOOT_ID })
    app.log.info(`[auth] login pid=${process.pid} sessions=${store.countSessions()}`)
    reply.header('set-cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)))
    return ok({ username: user.username, token })
  })

  app.post('/reader3/logout', async (req, reply) => {
    const token = tokenOf(req)
    if (token) store.deleteSession(token)
    reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`)
    return ok(null)
  })

  app.get('/reader3/getUserInfo', async (req) => {
    if (!authEnabled() && !req.userId) return fail('NEED_LOGIN')
    if (!authEnabled()) {
      const user = store.getUser()
      const perms = permissionOf(user, { singleUser: true })
      return ok({
        username: user?.username ?? 'reader',
        role: 'admin',
        avatar: user?.avatar ?? '',
        secure: false,
        authEnabled: false,
        ...perms,
      })
    }
    if (!req.userId) return fail('NEED_LOGIN')
    const user = store.getUserById(req.userId)
    const perms = permissionOf(user)
    return ok({
      username: user?.username ?? '',
      role: user?.role ?? 'user',
      avatar: user?.avatar ?? '',
      secure: true,
      authEnabled: true,
      ...perms,
    })
  })

  // 用环境变量种一个管理员账号（已存在则只补角色）
  const seedAdmin = process.env.ADMIN_USERNAME
  const seedPassword = process.env.ADMIN_PASSWORD
  if (seedAdmin && seedPassword) {
    const existing = store.findUserByName(seedAdmin)
    if (!existing) {
      store.createUser(seedAdmin, hashPassword(seedPassword), 'admin')
      app.log.info(`[auth] 已创建管理员 ${seedAdmin}`)
    } else {
      const current = store.getUserById(existing.id)
      if (current?.role !== 'admin') {
        store.setUserRole(existing.id, 'admin')
        app.log.info(`[auth] 已把 ${seedAdmin} 提升为管理员`)
      }
    }
  }

  const pruned = store.deleteExpiredSessions(Date.now() - SESSION_TTL_MS)
  if (pruned > 0) app.log.info(`[auth] 清理过期会话 ${pruned} 个`)
  if (authEnabled()) {
    app.log.info('[auth] 多用户已启用')
  } else if (insecureSingleUser()) {
    app.log.warn('[auth] 单用户模式且 ALLOW_INSECURE_SINGLE_USER=1：未登录请求可读写全部 API，请勿暴露到不可信网络')
  } else {
    app.log.warn('[auth] 未初始化：单用户模式仅本机免登录，远程访问需先本机注册首个管理员、设置 SETUP_TOKEN 远程注册，或用 ADMIN_USERNAME/ADMIN_PASSWORD 种管理员')
  }
}

export const __test__ = { hashPassword, verifyPassword, isSessionExpired }
