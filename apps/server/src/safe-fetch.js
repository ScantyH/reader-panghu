/**
 * 服务端出站请求的安全闸门（封面 / RSS / 远程文件 / 段评代理共用）。
 *
 * 规则：
 * - 只允许 http/https，URL 内嵌账号密码一律拒绝；
 * - 默认只允许公网地址：域名解析出的任一地址是私网/回环/链路本地就拒绝，
 *   防 DNS rebinding 把公网域名指回内网；
 * - 用户显式配置的 origin（自己书源的 bookSourceUrl / 已选线路 / 已保存的
 *   RSS 地址）可通过 trustedOrigins 放行私网，因为那是用户自己的部署；
 * - 链路本地（169.254 / fe80::/10，含云元数据地址）永远拒绝，trusted 也不放行；
 * - 重定向逐跳重新校验，响应体有大小上限，超时有界。
 *
 * 已知残余：校验时解析一次、fetch 时再解析一次，存在 DNS TOCTOU 窗口；
 * 真正钉死 IP 需要自定义 dispatcher，当前以「任一解析结果私网即拒」收窄。
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { remainingMs, withDeadline } from './deadline.js'

export const isPrivateIp = (ip) => {
  const value = String(ip || '').toLowerCase()
  if (value.startsWith('::ffff:')) return isPrivateIp(value.slice(7))
  if (value.includes(':')) {
    return (
      value === '::1' || value === '::' ||
      value.startsWith('fe8') || value.startsWith('fe9') ||
      value.startsWith('fea') || value.startsWith('feb') ||
      value.startsWith('fc') || value.startsWith('fd')
    )
  }
  const parts = value.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

export const isLinkLocalIp = (ip) => {
  const value = String(ip || '').toLowerCase().replace(/^::ffff:/, '')
  return (
    value.startsWith('169.254.') ||
    value.startsWith('fe8') || value.startsWith('fe9') ||
    value.startsWith('fea') || value.startsWith('feb')
  )
}

export const originOf = (value) => {
  try {
    const url = new URL(String(value || ''))
    return /^https?:$/.test(url.protocol) ? url.origin : ''
  } catch {
    return ''
  }
}

/**
 * 校验一个出站目标。knownOrigins 非空时 origin 必须在白名单内（段评代理用）；
 * trustedOrigins 内的 origin 允许私网地址（用户显式配置）。
 */
export async function assertSafeTarget(url, { knownOrigins = null, trustedOrigins = new Set() } = {}) {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error('不允许的地址')
  }
  if (knownOrigins && !knownOrigins.has(url.origin)) throw new Error('不允许的地址')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  // DNS 解析同样有界（5s），慢解析不把出站请求无限挂住。
  const addresses = isIP(host) ? [host]
    : (await withDeadline(lookup(host, { all: true }), 5000, '地址解析')).map((entry) => entry.address)
  if (!addresses.length) throw new Error('地址无法解析')
  if (addresses.some(isLinkLocalIp)) throw new Error('不允许的地址')
  if (!trustedOrigins.has(url.origin) && addresses.some(isPrivateIp)) throw new Error('不允许的地址')
}

/** 带校验的出站 GET：逐跳校验重定向，限制响应大小。 */
export async function safeFetch(startUrl, { headers = {}, knownOrigins = null, trustedOrigins = new Set(), maxBytes = 10 * 1024 * 1024, timeoutMs = 20000 } = {}) {
  // timeoutMs 是全程总时限（含校验与全部重定向跳），不是每跳一份。
  const deadlineAt = Date.now() + timeoutMs
  let url = new URL(String(startUrl))
  for (let hop = 0; hop <= 5; hop += 1) {
    await withDeadline(
      assertSafeTarget(url, { knownOrigins, trustedOrigins }),
      remainingMs(deadlineAt), '出站校验')
    const response = await fetch(url, {
      headers, redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, remainingMs(deadlineAt))),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location || hop === 5) throw new Error('重定向异常')
      url = new URL(location, url)
      continue
    }
    const reader = response.body?.getReader()
    const chunks = []
    let size = 0
    if (reader) {
      for (;;) {
        const { done, value } = await withDeadline(
          reader.read(), remainingMs(deadlineAt), '响应读取')
        if (done) break
        size += value.length
        if (size > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('响应过大')
        }
        chunks.push(Buffer.from(value))
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      buffer: Buffer.concat(chunks),
      finalUrl: url,
    }
  }
  throw new Error('重定向异常')
}
