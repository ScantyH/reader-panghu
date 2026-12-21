/**
 * Cay 孤岛书源（.cay，cay: 1）运行时。
 *
 * 行为对齐 iOS 端 `PanghuReader/CaySource`：
 * - 规则引擎：`$` / `@json:` JSONPath 子集、`@css:`、`@regex:`、`@js:`、`||` / `&&`、replace / join / prefix / suffix；
 * - 模板：`{{key}}`、`{{book.id}}`、`{{page|add:-1}}`、`@raw` 规则表达式；
 * - Operation：script `call`（`async function fn(ctx)` + `cay.http.*`）、`request` + `parse`、声明式 `list/fields/meta`；
 * - 搜索 / 详情 / 目录（含分页与 extraToc）/ 正文（text 与 html 段落）。
 *
 * 与 iOS 的差异（明确边界）：
 * - `@js:` 规则与模板只能同步执行，`cay.http` 只能在脚本函数（call/parse）里 await 调用；
 * - 未实现登录 / 评论 / 互动 / 发现（explore 仅支持简单 list/fields，未做 App 的发现页契约）；`explore()` 只返回书籍数组；
 * - AES-GCM / 3DES 之外的旧式加密只覆盖 CBC/ECB + PKCS7/NoPadding。
 */

import vm from 'node:vm'
import { createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto'
import { JSDOM, VirtualConsole } from 'jsdom'
import { isCayDocument } from './cay-source-format.js'

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/* ----------------------------------------------------------- 基础工具 */

function decodeBody(buffer, charset) {
  const label = String(charset || 'utf-8').trim().toLowerCase()
  const normalized = label === 'gbk' || label === 'gb2312' ? 'gbk' : label || 'utf-8'
  try {
    return new TextDecoder(normalized).decode(buffer)
  } catch {
    return new TextDecoder('utf-8').decode(buffer)
  }
}

function absoluteUrl(value, baseUrl) {
  const v = String(value ?? '').trim()
  if (!v) return ''
  if (/^(https?:|data:)/i.test(v)) return v
  if (v.startsWith('//')) return 'https:' + v
  try {
    return new URL(v, baseUrl || undefined).toString()
  } catch {
    return v
  }
}

function serialized(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return ''
    }
  }
  return String(v)
}

/** 跨 vm realm 的 JSON 往返：丢掉 undefined / function，得到纯数据。 */
function toJsonValue(value) {
  if (value === undefined) return null
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return null
  }
}

function collapse(values) {
  if (!values || !values.length) return null
  if (values.length === 1) return values[0]
  return values
}

/** 模板里把一个值转成文本（数组按逗号连接，数字序列化，对象给空串）。 */
function templateText(v) {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(',')
  return ''
}

function templateValueText(v) {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(',')
  return v === null || v === undefined ? '' : serialized(v)
}

/* ----------------------------------------------------------- JSONPath 子集 */

function jsonPathEvaluate(path, root) {
  let current = [root]
  const chars = [...String(path ?? '')]
  let i = 0
  if (chars[i] === '$') i += 1
  const readKey = (start) => {
    let key = ''
    let j = start
    while (j < chars.length && chars[j] !== '.' && chars[j] !== '[') {
      key += chars[j]
      j += 1
    }
    return [key, j]
  }
  const wildcard = (node) => {
    if (Array.isArray(node)) return node.slice()
    if (isObj(node)) return Object.keys(node).sort().map((k) => node[k])
    return []
  }
  const descend = (node, key, found) => {
    if (isObj(node) && Object.prototype.hasOwnProperty.call(node, key)) found.push(node[key])
    if (Array.isArray(node)) {
      for (const item of node) descend(item, key, found)
    } else if (isObj(node)) {
      for (const k of Object.keys(node)) if (k !== key) descend(node[k], key, found)
    }
  }
  const findClosing = (from) => {
    let j = from + 1
    let quote = null
    while (j < chars.length) {
      const ch = chars[j]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"') {
        quote = ch
      } else if (ch === ']') {
        return j
      }
      j += 1
    }
    return -1
  }
  while (i < chars.length) {
    const ch = chars[i]
    if (ch === '.') {
      if (chars[i + 1] === '.') {
        i += 2
        const [key, next] = readKey(i)
        i = next
        if (!key) continue
        const found = []
        for (const node of current) descend(node, key, found)
        current = found
        continue
      }
      if (chars[i + 1] === '*') {
        i += 2
        current = current.flatMap(wildcard)
        continue
      }
      i += 1
      const [key, next] = readKey(i)
      i = next
      if (!key) continue
      current = current.map((node) => (node !== null && node !== undefined ? node[key] : undefined)).filter((v) => v !== undefined)
    } else if (ch === '[') {
      const close = findClosing(i)
      if (close < 0) break
      const inner = chars.slice(i + 1, close).join('').trim()
      i = close + 1
      if (inner === '*') {
        current = current.flatMap(wildcard)
      } else if (inner.startsWith("'") || inner.startsWith('"')) {
        const keys = inner.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '').trim())
        const next = []
        for (const node of current) {
          for (const key of keys) {
            if (node !== null && node !== undefined && node[key] !== undefined) next.push(node[key])
          }
        }
        current = next
      } else if (inner.includes(':')) {
        current = current.flatMap((node) => {
          if (!Array.isArray(node)) return []
          const parts = inner.split(':').map((s) => (s.trim() === '' ? null : Number(s.trim())))
          const resolve = (value, fallback) => {
            if (value === null || value === undefined || Number.isNaN(value)) return fallback
            return value < 0 ? Math.max(0, node.length + value) : Math.min(value, node.length)
          }
          const start = resolve(parts[0], 0)
          const end = resolve(parts.length > 1 ? parts[1] : null, node.length)
          if (!(start < end) || start < 0) return []
          return node.slice(start, Math.min(end, node.length))
        })
      } else {
        const next = []
        for (const node of current) {
          if (!Array.isArray(node)) continue
          for (const piece of inner.split(',')) {
            const number = Number(piece.trim())
            if (piece.trim() === '' || Number.isNaN(number)) continue
            const resolved = number < 0 ? node.length + number : number
            if (resolved >= 0 && resolved < node.length) next.push(node[resolved])
          }
        }
        current = next
      }
    } else {
      const [key, next] = readKey(i)
      if (next === i) {
        i += 1
        continue
      }
      i = next
      current = current.map((node) => (node !== null && node !== undefined ? node[key] : undefined)).filter((v) => v !== undefined)
    }
  }
  return current
}

function jsonPathLookup(path, root) {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('$') || trimmed.includes('[') || trimmed.includes('..')) {
    const found = jsonPathEvaluate(trimmed, root)
    return found.length ? found[0] : null
  }
  let current = root
  for (const part of trimmed.split('.')) {
    if (current === null || current === undefined) return null
    if (Array.isArray(current) && /^-?\d+$/.test(part)) {
      const index = Number(part)
      const resolved = index < 0 ? current.length + index : index
      if (resolved < 0 || resolved >= current.length) return null
      current = current[resolved]
    } else if (typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part]
    } else {
      return null
    }
  }
  return current === undefined ? null : current
}

/* ----------------------------------------------------------- HTML 选择（jsdom） */

const silentConsole = new VirtualConsole()

function htmlSelectValues(html, selector, mode, baseUrl) {
  let dom
  try {
    dom = new JSDOM(String(html ?? ''), { virtualConsole: silentConsole })
  } catch {
    return []
  }
  try {
    const doc = dom.window.document
    let nodes = []
    try {
      nodes = selector ? Array.from(doc.querySelectorAll(String(selector))) : []
    } catch {
      return []
    }
    return nodes.map((node) => htmlValue(node, mode, baseUrl, dom.window))
  } finally {
    try {
      dom.window.close()
    } catch {
      /* ignore */
    }
  }
}

function htmlTextNodes(node, window) {
  const out = []
  const walker = window.document.createTreeWalker(node, 4 /* NodeFilter.SHOW_TEXT */)
  let text = walker.nextNode()
  while (text) {
    const value = String(text.nodeValue ?? '').trim()
    if (value) out.push(value)
    text = walker.nextNode()
  }
  return out
}

function htmlValue(node, mode, baseUrl, window) {
  const m = String(mode || 'text').trim()
  if (m === 'text' || m === '') return String(node.textContent ?? '').trim()
  if (m === 'ownText') {
    let out = ''
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === 3) out += String(child.nodeValue ?? '')
    }
    return out.trim()
  }
  if (m === 'html') return String(node.innerHTML ?? '')
  if (m === 'outerHtml') return String(node.outerHTML ?? '')
  if (m === 'textNodes') return htmlTextNodes(node, window).join('\n')
  const name = m.toLowerCase()
  const raw = typeof node.getAttribute === 'function' ? node.getAttribute(name) : null
  if (raw === null || raw === undefined) return ''
  if (name === 'href' || name === 'src') return absoluteUrl(raw, baseUrl)
  return raw
}

function cssRule(body, input, env) {
  const text = typeof input === 'string' ? input : ''
  let selector = body
  let mode = 'text'
  const at = body.lastIndexOf('@')
  if (at >= 0) {
    const suffix = body.slice(at + 1).trim()
    const known = ['text', 'ownText', 'html', 'outerHtml', 'textNodes']
    if (known.includes(suffix) || /^[A-Za-z_:][-A-Za-z0-9_:.]*$/.test(suffix)) {
      selector = body.slice(0, at)
      mode = suffix
    }
  }
  const values = htmlSelectValues(text, selector, mode, env.baseUrl)
  return collapse(values)
}

/* ----------------------------------------------------------- 规则引擎 */

function normalizeRule(raw) {
  if (raw === null || raw === undefined) return { rule: '', replace: [], join: null, prefix: null, suffix: null, js: null }
  if (typeof raw === 'string') return { rule: raw, replace: [], join: null, prefix: null, suffix: null, js: null }
  if (!isObj(raw)) return { rule: '', replace: [], join: null, prefix: null, suffix: null, js: null }
  const replace = []
  if (Array.isArray(raw.replace)) {
    for (const item of raw.replace) {
      if (Array.isArray(item) && item.length >= 2) replace.push([String(item[0] ?? ''), String(item[1] ?? '')])
      else if (typeof item === 'string' && item.includes('##')) {
        const index = item.indexOf('##')
        replace.push([item.slice(0, index), item.slice(index + 2)])
      }
    }
  }
  return {
    rule: typeof raw.rule === 'string' ? raw.rule : '',
    replace,
    join: typeof raw.join === 'string' ? raw.join : null,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : null,
    suffix: typeof raw.suffix === 'string' ? raw.suffix : null,
    js: typeof raw.js === 'string' ? raw.js : null,
  }
}

function applyReplace(value, rules) {
  if (!Array.isArray(rules) || !rules.length) return value
  const applyOne = (text) => {
    let out = String(text)
    for (const [pattern, replacement] of rules) {
      try {
        out = out.replace(new RegExp(pattern, 'g'), String(replacement ?? '').replace(/\$/g, '$$$$'))
      } catch {
        /* 坏正则忽略 */
      }
    }
    return out
  }
  if (typeof value === 'string') return applyOne(value)
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? applyOne(item) : item))
  return value
}

function splitOperator(text, op) {
  const parts = []
  let start = 0
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
    if (depth !== 0) continue
    if (text.startsWith(op, i)) {
      const before = i > 0 ? text[i - 1] : ''
      const after = i + op.length < text.length ? text[i + op.length] : ''
      if (/\s/.test(before) && /\s/.test(after)) {
        parts.push(text.slice(start, i))
        i += op.length - 1
        start = i + 1
      }
    }
  }
  if (!parts.length) return null
  parts.push(text.slice(start))
  return parts
}

function isEmptyValue(value) {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}

function regexRule(pattern, input) {
  let source = typeof input === 'string' ? input : ''
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed === 'string') source = parsed
      } catch {
        /* 原样使用 */
      }
    }
  }
  let re
  try {
    re = new RegExp(pattern, 'gs')
  } catch {
    try {
      re = new RegExp(pattern, 'g')
    } catch {
      return null
    }
  }
  const out = []
  let match
  while ((match = re.exec(source))) {
    if (match[0] === '') re.lastIndex += 1
    out.push(match.length > 1 ? match[1] ?? '' : match[0])
    if (out.length > 5000) break
    if (!re.global) break
  }
  return collapse(out)
}

function jsonRoot(input) {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed)
      } catch {
        /* fallthrough */
      }
    }
  }
  return input
}

function evaluateLeaf(text, input, env) {
  const expr = text.trim()
  if (expr.startsWith('$') || expr.startsWith('@json:')) {
    const path = expr.startsWith('@json:') ? expr.slice('@json:'.length).trim() : expr
    return collapse(jsonPathEvaluate(path, jsonRoot(input)))
  }
  if (expr.startsWith('@css:')) return cssRule(expr.slice(5), input, env)
  if (expr.startsWith('@regex:')) return regexRule(expr.slice(8), input)
  if (expr.startsWith('@js:')) {
    const code = expr.slice(4).trim()
    return env.jsEval ? env.jsEval(code, input, env.ctx) : null
  }
  if (expr.includes('{{')) return renderTemplate(expr, input, env)
  return expr
}

function evaluateAnd(text, input, env) {
  const parts = splitOperator(text, '&&')
  if (!parts) return evaluateLeaf(text, input, env)
  const values = []
  for (const part of parts) {
    const piece = part.trim()
    if (!piece) continue
    const value = evaluateAnd(piece, input, env)
    if (Array.isArray(value)) {
      for (const item of value) if (item !== null && item !== undefined) values.push(item)
    } else if (value !== null && value !== undefined && value !== '') {
      values.push(value)
    }
  }
  if (!values.length) return null
  return values.length === 1 ? values[0] : values
}

function evaluateExpression(text, input, env) {
  const raw = String(text ?? '').trim()
  if (!raw) return input === undefined ? null : input
  const parts = splitOperator(raw, '||')
  if (!parts) return evaluateAnd(raw, input, env)
  for (const part of parts) {
    const piece = part.trim()
    if (!piece) continue
    const value = evaluateAnd(piece, input, env)
    if (!isEmptyValue(value)) return value
  }
  return null
}

function evaluateRule(ruleRaw, input, env) {
  const rule = normalizeRule(ruleRaw)
  let value = evaluateExpression(rule.rule, input, env)
  value = applyReplace(value, rule.replace)
  if (rule.join !== null && Array.isArray(value)) {
    value = value
      .map((item) => (typeof item === 'string' ? item : null))
      .filter((item) => item !== null)
      .join(rule.join)
  }
  if (rule.js) {
    const code = /\breturn\b/.test(rule.js) ? rule.js : `return (${rule.js});`
    if (env.jsEval) value = env.jsEval(code, value, env.ctx)
  }
  if (typeof value === 'string' && value) {
    value = `${rule.prefix ?? ''}${value}${rule.suffix ?? ''}`
  }
  return value === undefined ? null : value
}

function evaluateList(ruleRaw, input, env) {
  const rule = normalizeRule(ruleRaw)
  const value = evaluateExpression(rule.rule, input, env)
  if (value === null || value === undefined) return []
  if (Array.isArray(value)) return value
  return [value]
}

/* ----------------------------------------------------------- 模板 */

function splitFilters(body) {
  const parts = []
  let current = ''
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '|') {
      if (body[i + 1] === '|') {
        current += '||'
        i += 1
        continue
      }
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function applyFilter(rawFilter, value) {
  const filter = rawFilter.trim()
  if (!filter) return value
  if (filter === 'url') {
    return encodeURIComponent(value).replace(/[^A-Za-z0-9]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  }
  if (filter === 'json') return JSON.stringify(value)
  if (filter === 'trim') return value.trim()
  if (filter === 'lower') return value.toLowerCase()
  if (filter === 'upper') return value.toUpperCase()
  if (filter === 'base64') return Buffer.from(value, 'utf8').toString('base64')
  if (filter.startsWith('default:')) return value === '' ? filter.slice('default:'.length) : value
  if (filter.startsWith('mul:') || filter.startsWith('add:')) {
    const isMul = filter.startsWith('mul:')
    const number = Number(value.trim())
    const operand = Number(filter.slice(4).trim())
    if (value.trim() === '' || Number.isNaN(number) || Number.isNaN(operand)) {
      throw new Error(`过滤器 ${filter} 需要数字，当前值：${value}`)
    }
    const result = isMul ? number * operand : number + operand
    return Number.isInteger(result) ? String(result) : String(result)
  }
  throw new Error(`未知模板过滤器：${filter}`)
}

function renderExpression(rawBody, node, env) {
  const parts = splitFilters(String(rawBody ?? '').trim())
  const expression = parts[0] ?? ''
  const expr = expression.trim()
  let value
  if (expr.startsWith('$') || expr.startsWith('@json:') || expr.startsWith('@css:') || expr.startsWith('@regex:') || expr.startsWith('@js:')) {
    const evaluated = evaluateRule({ rule: expr }, node ?? null, env)
    value = templateValueText(evaluated)
  } else {
    const looked = jsonPathLookup(expr, env.ctx)
    value = templateValueText(looked)
  }
  for (const filter of parts.slice(1)) value = applyFilter(filter, value)
  return value
}

function renderTemplate(template, node, env) {
  const text = String(template ?? '')
  if (!text.includes('{{')) return text
  let result = ''
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf('{{', cursor)
    if (open < 0) {
      result += text.slice(cursor)
      break
    }
    result += text.slice(cursor, open)
    const close = text.indexOf('}}', open + 2)
    if (close < 0) {
      result += text.slice(open)
      break
    }
    const body = text.slice(open + 2, close)
    result += renderExpression(body, node, env)
    cursor = close + 2
  }
  return result
}

/* ----------------------------------------------------------- 内容处理 */

function htmlParagraphs(html) {
  let text = String(html ?? '')
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<\/(p|div|section|article|blockquote|li|h[1-6]|tr|dd|dt)>/gi, '\n')
  text = text.replace(/<[^>]+>/g, '')
  text = text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/* ----------------------------------------------------------- 文本编解码 / 加密 */

function decodeData(text, encoding) {
  const enc = String(encoding || 'utf8').toLowerCase()
  if (enc === 'base64') return Buffer.from(String(text), 'base64')
  if (enc === 'hex') return Buffer.from(String(text).replace(/[^0-9a-fA-F]/g, ''), 'hex')
  return Buffer.from(String(text), 'utf8')
}

function encodeData(buffer, encoding) {
  const enc = String(encoding || 'utf8').toLowerCase()
  if (enc === 'base64') return buffer.toString('base64')
  if (enc === 'hex') return buffer.toString('hex')
  return buffer.toString('utf8')
}

function cryptoTransform(operation, options, kind) {
  try {
    const opts = isObj(options) ? options : {}
    const encrypting = String(operation).toLowerCase() === 'encrypt'
    const mode = String(opts.mode || 'cbc').toLowerCase()
    if (mode !== 'cbc' && mode !== 'ecb') return ''
    const key = decodeData(opts.key ?? '', opts.keyEncoding || 'utf8')
    const blockSize = kind === 'aes' ? 16 : 8
    if (!key.length || (kind === 'aes' && ![16, 24, 32].includes(key.length))) return ''
    let iv = Buffer.alloc(0)
    if (mode === 'cbc') {
      iv = decodeData(opts.iv ?? '', opts.ivEncoding || 'utf8')
      if (iv.length < blockSize) iv = Buffer.concat([iv, Buffer.alloc(blockSize - iv.length)])
      iv = iv.subarray(0, blockSize)
    }
    const algorithm = kind === 'aes' ? `aes-${key.length * 8}-${mode}` : `des-ede3-${mode}`
    const paddingName = String(opts.padding || 'PKCS7').toLowerCase()
    const padding = !paddingName.includes('no') && !paddingName.includes('zero')
    const inputText = String(opts.input ?? opts.text ?? '')
    let inputEncoding = String(opts.inputEncoding || (encrypting ? 'utf8' : 'auto')).toLowerCase()
    let input = null
    if (inputEncoding === 'auto') {
      try {
        input = Buffer.from(inputText, 'base64')
        if (input.toString('base64').replace(/=+$/, '') !== inputText.replace(/=+$/, '')) throw new Error('not base64')
      } catch {
        try {
          if (!/^[0-9a-fA-F]+$/.test(inputText) || inputText.length % 2) throw new Error('not hex')
          input = Buffer.from(inputText, 'hex')
        } catch {
          input = Buffer.from(inputText, 'utf8')
        }
      }
    } else {
      input = decodeData(inputText, inputEncoding)
    }
    const factory = encrypting ? createCipheriv : createDecipheriv
    const cipher = factory(algorithm, key, mode === 'ecb' ? null : iv)
    cipher.setAutoPadding(padding)
    const output = Buffer.concat([cipher.update(input), cipher.final()])
    const outputEncoding = String(opts.outputEncoding || (encrypting ? 'base64' : 'utf8')).toLowerCase()
    return encodeData(output, outputEncoding)
  } catch {
    return ''
  }
}

const PRELUDE = `
var cay = {
  http: {
    request: async function(opts) { if (typeof opts === 'string') opts = { url: opts }; return await __cayHost('http.request', opts); },
    get: async function(url, opts) { opts = opts || {}; opts.url = url; opts.method = 'GET'; return await __cayHost('http.request', opts); },
    post: async function(url, body, opts) { opts = opts || {}; opts.url = url; opts.method = 'POST'; opts.body = (body === undefined || body === null || typeof body === 'string') ? body : JSON.stringify(body); return await __cayHost('http.request', opts); },
    json: async function(url, opts) { opts = opts || {}; opts.url = url; var res = await __cayHost('http.request', opts); return JSON.parse(res.body); }
  },
  log: function() { try { __cayHost('log', Array.prototype.slice.call(arguments).join(' ')); } catch (e) {} },
  toast: function() {},
  store: {
    get: function(key) { return __cayHost('store.get', String(key)); },
    set: function(key, value) { __cayHost('store.set', String(key), value); },
    remove: function(key) { __cayHost('store.remove', String(key)); }
  },
  cookies: {
    get: function(url) { return __cayHost('cookie.get', String(url)); },
    set: function(url, cookie) { __cayHost('cookie.set', String(url), String(cookie)); },
    remove: function(url) { __cayHost('cookie.remove', String(url)); }
  },
  encoding: {
    base64Encode: function(text) { return __cayHost('encoding.base64Encode', String(text)); },
    base64Decode: function(text) { return __cayHost('encoding.base64Decode', String(text)); },
    hexEncode: function(text) { return __cayHost('encoding.hexEncode', String(text)); },
    hexDecode: function(text) { return __cayHost('encoding.hexDecode', String(text)); },
    urlEncode: function(text) { return encodeURIComponent(String(text)); }
  },
  crypto: {
    md5: function(text) { return __cayHost('crypto.digest', 'md5', String(text)); },
    sha1: function(text) { return __cayHost('crypto.digest', 'sha1', String(text)); },
    sha256: function(text) { return __cayHost('crypto.digest', 'sha256', String(text)); },
    hmac: function(algorithm, key, text) { return __cayHost('crypto.hmac', algorithm, String(key), String(text)); },
    aesEncrypt: function(opts) { return __cayHost('crypto.aes', 'encrypt', opts); },
    aesDecrypt: function(opts) { return __cayHost('crypto.aes', 'decrypt', opts); },
    tripleDesEncrypt: function(opts) { return __cayHost('crypto.tripleDES', 'encrypt', opts); },
    tripleDesDecrypt: function(opts) { return __cayHost('crypto.tripleDES', 'decrypt', opts); }
  },
  html: {
    select: function(html, selector, attr) { return __cayHost('html.select', String(html), selector, attr || 'text'); }
  },
  rule: function(input, rule) { return __cayHost('rule.eval', input, rule); },
  get source() { return __cayHost('source.info'); },
  get login() { return __cayHost('source.login'); },
  get options() { return __cayHost('source.options'); }
};
globalThis.cay = cay;
`

/* ----------------------------------------------------------- 运行时 */

export class CaySourceRuntime {
  constructor(source, { timeoutMs = 0, userAgent = DEFAULT_UA, store: persisted = null } = {}) {
    if (!isCayDocument(source)) throw new Error('不是 Cay 孤岛书源（缺少 cay: 1）')
    this.source = source
    this.name = String(source.name || source.bookSourceName || source.id || 'Cay 书源')
    this.baseUrl = String(source.baseUrl || '').trim()
    this.script = typeof source.script === 'string' ? source.script : ''
    this.userAgent = userAgent
    this.optionsTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0
    const docTimeout = Number(source.timeout)
    this.docTimeoutMs = Number.isFinite(docTimeout) && docTimeout > 0 ? docTimeout * 1000 : 30000
    this.store = isObj(persisted) ? { ...persisted } : {}
    this.javaVars = {}
    this.cookies = new Map()
    this._syncSandbox = null
    this.sourceKey = createHash('sha1').update(String(source.id || source.bookSourceUrl || '')).digest('hex').slice(0, 16)
  }

  async init() {
    return this
  }

  dispose() {
    this._syncSandbox = null
  }

  /* -------------------------------------------------------- URL 编解码 */

  #encodeBookUrl(book) {
    const payload = { ...book }
    delete payload.raw
    return `cay://${this.sourceKey}/b/${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
  }

  #encodeChapterUrl(book, chapter) {
    const b = { ...book }
    delete b.raw
    delete b.intro
    const c = { id: chapter.id, title: chapter.title }
    if (chapter.urlField) c.url = chapter.urlField
    if (chapter.vars && Object.keys(chapter.vars).length) c.vars = chapter.vars
    const payload = { b, c }
    return `cay://${this.sourceKey}/c/${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
  }

  #decodeUrl(url) {
    const text = String(url ?? '').trim()
    const match = /^cay:\/\/([^/]+)\/([bc])\/([A-Za-z0-9_-]+)\/??$/.exec(text)
    if (!match) throw new Error(`不是有效的 Cay 书籍/章节地址：${text.slice(0, 80)}`)
    if (match[1] !== this.sourceKey) throw new Error('Cay 地址不属于当前书源')
    let payload
    try {
      payload = JSON.parse(Buffer.from(match[3], 'base64url').toString('utf8'))
    } catch {
      throw new Error('Cay 地址内容已损坏')
    }
    if (match[2] === 'b') return { kind: 'book', book: payload, chapter: null }
    return { kind: 'chapter', book: payload?.b || {}, chapter: payload?.c || null }
  }

  /* -------------------------------------------------------- 上下文 / 元数据 */

  #sourceInfo() {
    const known = new Set([
      'cay', 'id', 'name', 'group', 'version', 'author', 'comment', 'baseUrl', 'enabled', 'headers',
      'coverHeaders', 'timeout', 'error', 'script', 'timerJs', 'timerjs', 'login', 'options', 'search',
      'detail', 'toc', 'extraToc', 'explore', 'exploreItems', 'content', 'comments', 'bookSourceUrl',
      'bookSourceName', 'bookSourceGroup', 'bookSourceType', 'invalid', 'hasKey', 'keyHint',
    ])
    const out = {
      id: String(this.source.id ?? ''),
      name: String(this.source.name ?? ''),
      baseUrl: this.baseUrl,
      group: String(this.source.group ?? ''),
      version: String(this.source.version ?? ''),
      author: String(this.source.author ?? ''),
      comment: String(this.source.comment ?? ''),
    }
    for (const [key, value] of Object.entries(this.source)) {
      if (known.has(key) || key.startsWith('_')) continue
      out[key] = value
    }
    return out
  }

  #context({ book = null, chapter = null, page = null, extra = {} } = {}) {
    const ctx = {
      baseUrl: this.baseUrl,
      source: this.#sourceInfo(),
      login: {},
      options: {},
      book: book ?? null,
      chapter: chapter ?? null,
      vars: { key: '' },
      store: { ...this.store },
    }
    if (page !== null && page !== undefined) {
      ctx.page = Number(page)
      ctx.pageIndex = Math.max(0, Number(page) - 1)
    }
    return { ...ctx, ...extra }
  }

  #bookJSON(book) {
    let out
    if (isObj(book.raw) && Object.keys(book.raw).length) {
      out = { ...book.raw }
      out.id = book.id
      out.name = book.name
      out.author = book.author || ''
      if (book.url) out.url = book.url
      if (book.cover) out.cover = book.cover
      const merged = { ...(isObj(book.raw.vars) ? book.raw.vars : {}), ...(isObj(book.vars) ? book.vars : {}) }
      if (Object.keys(merged).length) out.vars = merged
      else delete out.vars
    } else {
      out = { id: book.id, name: book.name, author: book.author || '' }
      for (const [key, value] of Object.entries({
        cover: book.cover,
        intro: book.intro,
        kind: book.kind,
        status: book.status,
        wordCount: book.wordCount,
        lastChapter: book.lastChapter,
        url: book.url,
      })) {
        if (value !== undefined && value !== null && value !== '') out[key] = value
      }
      if (isObj(book.vars) && Object.keys(book.vars).length) out.vars = { ...book.vars }
    }
    return out
  }

  #chapterJSON(chapter) {
    const out = { id: chapter.id, title: chapter.title }
    if (chapter.urlField) out.url = chapter.urlField
    if (isObj(chapter.vars) && Object.keys(chapter.vars).length) out.vars = { ...chapter.vars }
    return out
  }

  #firstText(value, keys) {
    if (!isObj(value)) return null
    for (const key of keys) {
      const item = value[key]
      if (typeof item === 'string' && item.trim()) return item
      if (typeof item === 'number' && Number.isFinite(item)) return Number.isInteger(item) ? String(item) : String(item)
    }
    return null
  }

  #bookMeta(value, fallbackName, base = null) {
    if (value === null || value === undefined) return null
    const pick = (keys) => this.#firstText(value, keys)
    const id = pick(['id', 'bookId', 'noteId', 'url', 'bookUrl']) ?? base?.id ?? ''
    const name = pick(['name', 'title', 'bookName']) ?? base?.name ?? fallbackName ?? ''
    const meta = {
      id,
      name,
      author: pick(['author', 'authorName']) ?? base?.author ?? '',
      cover: pick(['cover', 'coverUrl', 'img', 'imgUrl']) ?? base?.cover ?? '',
      intro: pick(['intro', 'desc', 'brief', 'synopsis']) ?? base?.intro ?? '',
      kind: pick(['kind', 'category']) ?? base?.kind ?? '',
      status: pick(['status', 'updateStatus']) ?? base?.status ?? '',
      wordCount: pick(['wordCount', 'words']) ?? base?.wordCount ?? '',
      lastChapter: pick(['lastChapter', 'lastChapterName']) ?? base?.lastChapter ?? '',
      url: pick(['url', 'bookUrl', 'tocUrl']) ?? base?.url ?? '',
      vars: { ...(base?.vars && isObj(base.vars) ? base.vars : {}), ...(isObj(value.vars) ? value.vars : {}) },
      raw: value,
    }
    const tocUrl = pick(['tocUrl', 'catalogUrl'])
    if (tocUrl) meta.vars.tocUrl = tocUrl
    // 搜索结果/详情里的封面常是站内相对路径，统一成绝对 URL 供客户端直接加载
    if (meta.cover) meta.cover = absoluteUrl(meta.cover, this.baseUrl)
    if (!meta.id && !meta.name) return null
    if (!meta.id) meta.id = meta.name
    return meta
  }

  #chapterMeta(value, index) {
    if (value === null || value === undefined) return null
    const pick = (keys) => this.#firstText(value, keys)
    const title = pick(['title', 'name', 'chapterName']) ?? ''
    const id = pick(['id', 'chapterId', 'uid', 'url']) ?? title
    if (!title && !id) return null
    const urlField = pick(['url', 'chapterUrl', 'link']) ?? ''
    const vars = isObj(value.vars) ? { ...value.vars } : {}
    if (isObj(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (key === 'id' || key === 'title') continue
        if (!(key in vars)) vars[key] = item
      }
    }
    return { id, title: title || id, urlField, vars, index }
  }

  #pageMeta(meta, page, hasItems) {
    const safe = isObj(meta) ? meta : {}
    const cursor = typeof safe.cursor === 'string' && safe.cursor ? safe.cursor : null
    if (typeof safe.hasMore === 'boolean') return { hasMore: safe.hasMore, cursor }
    if (typeof safe.isEnd === 'boolean') return { hasMore: !safe.isEnd, cursor }
    const total = Number(safe.total)
    if (Number.isFinite(total) && total > 0) return { hasMore: page * 20 < total, cursor }
    return { hasMore: Boolean(hasItems), cursor }
  }

  /* -------------------------------------------------------- 请求 */

  #timeoutFor(spec) {
    const seconds = Number(spec?.timeout)
    let ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : this.docTimeoutMs
    if (this.optionsTimeoutMs > 0) ms = Math.min(ms, this.optionsTimeoutMs)
    return ms
  }

  #scriptTimeout() {
    return this.docTimeoutMs + 5000
  }

  async #rawFetch({ url, method = 'GET', headers = {}, body = null, timeout = 0, charset = '' }) {
    const target = absoluteUrl(url, this.baseUrl)
    if (!target) throw new Error('URL 渲染为空')
    const mergedHeaders = { 'user-agent': this.userAgent }
    for (const [key, value] of Object.entries(headers || {})) mergedHeaders[key] = String(value ?? '')
    const verb = String(method || 'GET').toUpperCase()
    const init = { method: verb, headers: mergedHeaders, redirect: 'follow', signal: AbortSignal.timeout(timeout || this.docTimeoutMs) }
    if (body !== null && body !== undefined && verb !== 'GET' && verb !== 'HEAD') {
      if (typeof body === 'string') init.body = body
      else {
        init.body = JSON.stringify(body)
        if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) mergedHeaders['content-type'] = 'application/json'
      }
    }
    let response
    try {
      response = await fetch(target, init)
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? '请求超时' : error?.message || String(error)
      throw new Error(`请求失败：${reason}：${target}`)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    const headerMap = {}
    response.headers.forEach((value, key) => {
      headerMap[key] = value
    })
    return {
      status: response.status,
      url: response.url || target,
      headers: headerMap,
      body: decodeBody(buffer, charset || response.headers.get('content-type')?.match(/charset=([^;]+)/i)?.[1] || ''),
    }
  }

  #env(ctx) {
    return {
      ctx,
      baseUrl: this.baseUrl,
      jsEval: (code, value, context) => this.#evaluateRuleJS(code, value, context),
    }
  }

  #renderRequest(spec, ctx) {
    const env = this.#env(ctx)
    const url = absoluteUrl(renderTemplate(spec.url, null, env), this.baseUrl)
    if (!url) throw new Error('URL 渲染为空')
    const headers = {}
    for (const [key, value] of Object.entries(this.source.headers || {})) headers[key] = renderTemplate(String(value ?? ''), null, env)
    for (const [key, value] of Object.entries(spec.headers || {})) headers[key] = renderTemplate(String(value ?? ''), null, env)
    let body = null
    if (spec.body !== undefined && spec.body !== null) {
      try {
        body = renderTemplate(String(spec.body), null, env)
      } catch {
        body = null
      }
    }
    return { url, method: spec.method || 'GET', headers, body, timeout: this.#timeoutFor(spec), charset: spec.charset || '' }
  }

  #decodeRequest(raw) {
    if (!raw) return null
    if (typeof raw === 'string') return { url: raw, method: 'GET', headers: {}, body: null, timeout: null, charset: '' }
    if (!isObj(raw)) return null
    const url = typeof raw.url === 'string' ? raw.url : typeof raw.request === 'string' ? raw.request : ''
    if (!url) return null
    const headers = {}
    if (isObj(raw.headers)) for (const [key, value] of Object.entries(raw.headers)) headers[key] = String(value ?? '')
    return {
      url,
      method: String(raw.method || 'GET').toUpperCase(),
      headers,
      body: raw.body === undefined || raw.body === null ? null : typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body),
      timeout: Number(raw.timeout) > 0 ? Number(raw.timeout) : null,
      charset: typeof raw.charset === 'string' ? raw.charset : '',
    }
  }

  #errorRule(op) {
    const raw = op?.error ?? this.source.error
    if (!raw) return null
    const rule = normalizeRule(raw)
    return rule.rule ? rule : null
  }

  #document(body) {
    const trimmed = String(body ?? '').trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed)
      } catch {
        /* fallthrough */
      }
    }
    return String(body ?? '')
  }

  #normalizeItems(value) {
    const result = { items: [], meta: {} }
    if (Array.isArray(value)) {
      result.items = value
      return result
    }
    if (isObj(value)) {
      if (Array.isArray(value.items)) {
        result.items = value.items
        for (const key of ['total', 'hasMore', 'isEnd', 'cursor']) {
          if (value[key] !== undefined) result.meta[key] = value[key]
        }
        return result
      }
      result.items = [value]
      return result
    }
    if (typeof value === 'string') {
      result.items = [value]
      return result
    }
    return result
  }

  #normalizedListRule(ruleRaw) {
    const rule = normalizeRule(ruleRaw)
    if (!rule.rule.startsWith('@css:')) return rule
    const body = rule.rule.slice(5)
    const at = body.lastIndexOf('@')
    if (at >= 0) {
      const suffix = body.slice(at + 1).trim()
      if (['text', 'ownText', 'html', 'outerHtml', 'textNodes'].includes(suffix)) return rule
    }
    return { ...rule, rule: `${rule.rule}@outerHtml` }
  }

  #applyDeclarative(op, body, ctx) {
    const env = this.#env(ctx)
    const doc = this.#document(body)
    let items = []
    const listRule = op.list !== undefined && op.list !== null ? normalizeRule(op.list) : null
    if (listRule && listRule.rule) {
      try {
        items = evaluateList(this.#normalizedListRule(listRule), doc, env)
      } catch {
        items = []
      }
    } else if (Array.isArray(doc)) {
      items = doc
    } else {
      items = [doc]
    }
    const fields = isObj(op.fields) ? op.fields : {}
    if (!Object.keys(fields).length) {
      return { items, meta: {} }
    }
    const mapped = items.map((item) => {
      const map = {}
      for (const [key, rule] of Object.entries(fields)) {
        try {
          map[key] = evaluateRule(rule, item, env)
        } catch {
          map[key] = null
        }
      }
      if (isObj(item)) {
        const vars = {}
        for (const [key, value] of Object.entries(item)) if (!(key in map)) vars[key] = value
        if (Object.keys(vars).length && map.vars === undefined) map.vars = vars
      }
      return map
    })
    const meta = {}
    for (const [key, rule] of Object.entries(isObj(op.meta) ? op.meta : {})) {
      try {
        meta[key] = evaluateRule(rule, doc, env)
      } catch {
        meta[key] = null
      }
    }
    return { items: mapped, meta }
  }

  async #runOperation(op, ctx) {
    if (!isObj(op) || (!op.call && !op.request && !op.parse)) {
      throw new Error('Cay Operation 需要 call / request / parse 之一')
    }
    if (op.call) {
      const value = await this.#callFunction(String(op.call), [ctx])
      return this.#normalizeItems(value)
    }
    const spec = this.#decodeRequest(op.request)
    if (!spec) throw new Error('Cay Operation 缺少 request')
    const rendered = this.#renderRequest(spec, ctx)
    const response = await this.#rawFetch(rendered)
    const errorRule = this.#errorRule(op)
    if (errorRule) {
      const env = this.#env(ctx)
      let message = ''
      try {
        message = String(evaluateRule(errorRule, this.#document(response.body), env) ?? '').trim()
      } catch {
        message = ''
      }
      if (message) throw new Error(message)
    }
    if (op.parse) {
      const responseJSON = { status: response.status, url: response.url, headers: response.headers, body: response.body }
      const value = await this.#callFunction(String(op.parse), [responseJSON, ctx])
      return this.#normalizeItems(value)
    }
    return this.#applyDeclarative(op, response.body, ctx)
  }

  async #runContent(op, ctx) {
    if (!isObj(op)) throw new Error('Cay 书源缺少 content 操作')
    if (op.call) {
      const value = await this.#callFunction(String(op.call), [ctx])
      return this.#contentResult(value, op)
    }
    const spec = this.#decodeRequest(op.request)
    if (!spec) throw new Error('Cay content 操作缺少 request')
    const rendered = this.#renderRequest(spec, ctx)
    const response = await this.#rawFetch(rendered)
    const errorRule = this.#errorRule(op)
    if (errorRule) {
      let message = ''
      try {
        message = String(evaluateRule(errorRule, this.#document(response.body), this.#env(ctx)) ?? '').trim()
      } catch {
        message = ''
      }
      if (message) throw new Error(message)
    }
    if (op.parse) {
      const responseJSON = { status: response.status, url: response.url, headers: response.headers, body: response.body }
      const value = await this.#callFunction(String(op.parse), [responseJSON, ctx])
      return this.#contentResult(value, op)
    }
    const env = this.#env(ctx)
    const doc = this.#document(response.body)
    let title
    if (op.title !== undefined && op.title !== null) {
      try {
        title = evaluateRule(op.title, doc, env)
      } catch {
        title = undefined
      }
    }
    let authorNote
    if (op.authorNote !== undefined && op.authorNote !== null) {
      try {
        authorNote = evaluateRule(op.authorNote, doc, env)
      } catch {
        authorNote = undefined
      }
    }
    let bodyText = null
    if (op.text !== undefined && op.text !== null) {
      try {
        const value = evaluateRule(op.text, doc, env)
        if (typeof value === 'string') bodyText = value
        else if (Array.isArray(value)) bodyText = value.filter((item) => typeof item === 'string').join('\n')
      } catch {
        bodyText = null
      }
    }
    if (bodyText === null) bodyText = typeof doc === 'string' ? doc : response.body
    const clean = applyReplace(bodyText, normalizeRule(op).replace)
    let paragraphs
    if (String(op.format || 'text').toLowerCase() === 'html') {
      paragraphs = htmlParagraphs(clean)
    } else {
      const skipEmpty = op.skipEmpty !== false
      paragraphs = String(clean)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => (skipEmpty ? line.length > 0 : true))
    }
    return { title: typeof title === 'string' ? title : '', text: paragraphs.join('\n'), paragraphs, authorNote }
  }

  #contentResult(value, op) {
    const result = { title: '', text: '', paragraphs: [] }
    if (typeof value === 'string') {
      result.text = value
      result.paragraphs = value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      return result
    }
    if (!isObj(value)) return result
    if (typeof value.title === 'string') result.title = value.title
    const formatHtml = String(op?.format || 'text').toLowerCase() === 'html'
    const skipEmpty = op?.skipEmpty !== false
    const replace = normalizeRule(op).replace
    if (Array.isArray(value.paragraphs)) {
      const texts = []
      for (const item of value.paragraphs) {
        if (typeof item === 'string') {
          if (item) texts.push(item)
        } else if (isObj(item)) {
          if (typeof item.image === 'string' && item.image) continue
          if (typeof item.text === 'string' && item.text) texts.push(item.text)
        }
      }
      result.paragraphs = texts
      result.text = texts.join('\n')
    } else if (typeof value.text === 'string') {
      const clean = applyReplace(value.text, replace)
      result.paragraphs = formatHtml
        ? htmlParagraphs(clean)
        : clean
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => (skipEmpty ? line.length > 0 : true))
      result.text = clean
    }
    return result
  }

  /* -------------------------------------------------------- JS 沙箱 */

  #makeHost(asyncMode) {
    return (name, ...args) => this.#host(name, args, asyncMode)
  }

  #makeSandbox(asyncMode) {
    const sandbox = {
      __cayHost: this.#makeHost(asyncMode),
      console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Buffer,
      atob,
      btoa,
    }
    sandbox.globalThis = sandbox
    vm.createContext(sandbox)
    vm.runInContext(PRELUDE, sandbox)
    return sandbox
  }

  #syncSandbox() {
    if (!this._syncSandbox) this._syncSandbox = this.#makeSandbox(false)
    return this._syncSandbox
  }

  #evaluateRuleJS(code, value, ctx) {
    try {
      const sandbox = this.#syncSandbox()
      const body = /\breturn\b/.test(code) ? code : `return (${code});`
      const fn = vm.runInContext(`(function(value, ctx, cay) { ${body}\n})`, sandbox, { timeout: this.#scriptTimeout() })
      return toJsonValue(fn(toJsonValue(value), toJsonValue(ctx), sandbox.cay))
    } catch {
      return null
    }
  }

  async #callFunction(name, args) {
    if (!this.script) throw new Error(`脚本函数不存在：${name}（书源没有 script）`)
    const sandbox = this.#makeSandbox(true)
    let fn
    try {
      fn = vm.runInContext(
        `(function(){ ${this.script}\n; return (typeof ${name} !== 'undefined') ? ${name} : (typeof globalThis[${JSON.stringify(name)}] !== 'undefined' ? globalThis[${JSON.stringify(name)}] : undefined); })()`,
        sandbox,
        { timeout: this.#scriptTimeout() },
      )
    } catch (error) {
      throw new Error(`Cay 脚本编译失败：${error?.message || error}`)
    }
    if (typeof fn !== 'function') throw new Error(`脚本函数不存在：${name}`)
    let timer = null
    try {
      const run = Promise.resolve().then(() => fn(...args.map((item) => toJsonValue(item))))
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`脚本函数 ${name} 执行超时`)), this.#scriptTimeout())
        if (timer?.unref) timer.unref()
      })
      const raw = await Promise.race([run, timeout])
      return toJsonValue(raw)
    } catch (error) {
      throw new Error(`Cay 脚本函数 ${name} 失败：${error?.message || error}`)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /* -------------------------------------------------------- 宿主 API */

  #cookiesFor(url) {
    try {
      return this.cookies.get(new URL(url).origin) || new Map()
    } catch {
      return new Map()
    }
  }

  #host(name, args, asyncMode) {
    switch (name) {
      case 'log':
      case 'toast':
        return null
      case 'http.request': {
        if (!asyncMode) throw new Error('cay.http 只能在脚本函数（call/parse）中 await 调用')
        const raw = args[0]
        const opts = typeof raw === 'string' ? { url: raw } : isObj(raw) ? raw : {}
        const headers = {}
        if (isObj(opts.headers)) for (const [key, value] of Object.entries(opts.headers)) headers[key] = String(value ?? '')
        const body = opts.body === undefined || opts.body === null ? null : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
        const timeout = Number(opts.timeout) > 0 ? Math.min(Number(opts.timeout) * 1000, this.optionsTimeoutMs || Number(opts.timeout) * 1000) : this.docTimeoutMs
        return this.#rawFetch({ url: String(opts.url || ''), method: String(opts.method || 'GET').toUpperCase(), headers, body, timeout, charset: String(opts.charset || '') })
      }
      case 'store.get':
        return this.store[String(args[0] ?? '')] ?? ''
      case 'store.set':
        this.store[String(args[0] ?? '')] = args.length > 1 ? (typeof args[1] === 'string' ? args[1] : serialized(args[1])) : ''
        return null
      case 'store.remove':
        delete this.store[String(args[0] ?? '')]
        return null
      case 'cookie.get': {
        const cookies = this.#cookiesFor(String(args[0] ?? ''))
        return Array.from(cookies.entries()).map(([key, value]) => `${key}=${value}`).join('; ')
      }
      case 'cookie.set': {
        try {
          const origin = new URL(String(args[0] ?? '')).origin
          const first = String(args[1] ?? '').split(';')[0].trim()
          const index = first.indexOf('=')
          if (index > 0) {
            if (!this.cookies.has(origin)) this.cookies.set(origin, new Map())
            this.cookies.get(origin).set(first.slice(0, index).trim(), first.slice(index + 1).trim())
          }
        } catch {
          /* ignore */
        }
        return null
      }
      case 'cookie.remove':
        try {
          this.cookies.delete(new URL(String(args[0] ?? '')).origin)
        } catch {
          /* ignore */
        }
        return null
      case 'encoding.base64Encode':
        return Buffer.from(String(args[0] ?? ''), 'utf8').toString('base64')
      case 'encoding.base64Decode':
        return Buffer.from(String(args[0] ?? ''), 'base64').toString('utf8')
      case 'encoding.hexEncode':
        return Buffer.from(String(args[0] ?? ''), 'utf8').toString('hex')
      case 'encoding.hexDecode':
        return Buffer.from(String(args[0] ?? '').replace(/[^0-9a-fA-F]/g, ''), 'hex').toString('utf8')
      case 'crypto.digest': {
        const alg = String(args[0] ?? '').toLowerCase()
        if (!['md5', 'sha1', 'sha256'].includes(alg)) return ''
        return createHash(alg).update(String(args[1] ?? ''), 'utf8').digest('hex')
      }
      case 'crypto.hmac': {
        const alg = String(args[0] ?? '').toLowerCase()
        if (!['md5', 'sha1', 'sha256', 'sha512'].includes(alg)) return ''
        return createHmac(alg, String(args[1] ?? '')).update(String(args[2] ?? ''), 'utf8').digest('hex')
      }
      case 'crypto.aes':
        return cryptoTransform(String(args[0] ?? ''), args[1], 'aes')
      case 'crypto.tripleDES':
        return cryptoTransform(String(args[0] ?? ''), args[1], 'tripleDES')
      case 'html.select': {
        const values = htmlSelectValues(String(args[0] ?? ''), String(args[1] ?? ''), String(args[2] || 'text'), this.baseUrl)
        return values.length === 1 ? values[0] : values
      }
      case 'rule.eval': {
        try {
          return evaluateRule(args[1], args[0] ?? null, { ctx: {}, baseUrl: this.baseUrl, jsEval: null })
        } catch {
          return null
        }
      }
      case 'source.info':
        return this.#sourceInfo()
      case 'source.login':
        return {}
      case 'source.options':
        return {}
      case 'java.put':
        this.javaVars[String(args[0] ?? '')] = args.length > 1 ? (typeof args[1] === 'string' ? args[1] : serialized(args[1])) : ''
        return null
      case 'java.get':
        return this.javaVars[String(args[0] ?? '')] ?? ''
      default:
        throw new Error(`未实现的 Cay 宿主 API：${name}`)
    }
  }

  /* -------------------------------------------------------- 对外接口 */

  #searchResult(book) {
    return {
      name: book.name,
      author: book.author || '',
      bookUrl: this.#encodeBookUrl(book),
      tocUrl: this.#encodeBookUrl(book),
      coverUrl: book.cover || '',
      intro: book.intro || '',
      kind: book.kind || '',
      latestChapterTitle: book.lastChapter || '',
      updateTime: '',
      wordCount: book.wordCount || '',
      type: 0,
    }
  }

  async search(keyword, page = 1) {
    const op = this.source.search
    if (!op) throw new Error('Cay 书源缺少 search 操作')
    const ctx = this.#context({ page: Number(page) || 1 })
    ctx.key = String(keyword ?? '')
    const result = await this.#runOperation(op, ctx)
    return result.items.map((item) => this.#bookMeta(item, String(keyword ?? ''))).filter(Boolean).map((book) => this.#searchResult(book))
  }

  /** 发现：Cay 的 explore 是带 operation 的条目数组；这里只跑声明式 list/fields，不做 App 发现页契约。 */
  async explore(entry, page = 1) {
    const list = Array.isArray(this.source.explore) ? this.source.explore : []
    let target = null
    if (typeof entry === 'string') target = list.find((item) => item?.title === entry) || null
    else if (isObj(entry)) target = entry
    if (!target) target = list[0]
    if (!target) throw new Error('Cay 书源没有发现入口（explore）')
    const op = { call: target.call, request: target.request, parse: target.parse, list: target.list, fields: target.fields, meta: target.meta, error: target.error }
    const ctx = this.#context({ page: Number(page) || 1, extra: { entry: this.#entryJSON(target) } })
    ctx.pageIndex = Math.max(0, (Number(page) || 1) - 1)
    const result = await this.#runOperation(op, ctx)
    return result.items.map((item) => this.#bookMeta(item, String(target.title || ''))).filter(Boolean).map((book) => this.#searchResult(book))
  }

  #entryJSON(entry) {
    const out = { title: String(entry.title ?? '') }
    if (entry.group) out.group = entry.group
    if (entry.style) out.style = entry.style
    const vars = isObj(entry.vars) ? entry.vars : {}
    return { ...vars, ...out, vars }
  }

  async info(bookUrl) {
    const decoded = this.#decodeUrl(bookUrl)
    if (decoded.kind !== 'book' || !isObj(decoded.book)) throw new Error('Cay info 需要书籍地址（cay://…/b/…）')
    let book = decoded.book
    if (this.source.detail) {
      const ctx = this.#context({ book: this.#bookJSON(book) })
      const result = await this.#runOperation(this.source.detail, ctx)
      const item = result.items[0]
      if (item !== undefined && item !== null) {
        const next = this.#bookMeta(item, book.name, book)
        if (next) book = next
      }
    }
    return {
      name: book.name,
      author: book.author || '',
      kind: book.kind || '',
      intro: book.intro || '',
      coverUrl: book.cover || '',
      wordCount: book.wordCount || '',
      latestChapterTitle: book.lastChapter || '',
      bookUrl: String(bookUrl),
      tocUrl: this.#encodeBookUrl(book),
      type: 0,
    }
  }

  async chapter(tocUrl) {
    const decoded = this.#decodeUrl(tocUrl)
    const book = decoded.book
    if (!isObj(book) || !book.id) throw new Error('Cay 目录需要书籍地址')
    const op = this.source.toc
    if (!op) throw new Error('Cay 书源缺少 toc 操作')
    const chapters = []
    let page = 1
    let meta = { hasMore: false }
    while (page <= 400) {
      const ctx = this.#context({ book: this.#bookJSON(book), page })
      const result = await this.#runOperation(op, ctx)
      for (const item of result.items) {
        const chapter = this.#chapterMeta(item, chapters.length)
        if (chapter) chapters.push(chapter)
      }
      meta = this.#pageMeta(result.meta, page, result.items.length)
      if (!op.paginated || !result.items.length || !meta.hasMore) break
      page += 1
    }
    if (this.source.extraToc) {
      try {
        const result = await this.#runOperation(this.source.extraToc, this.#context({ book: this.#bookJSON(book) }))
        for (const item of result.items) {
          const chapter = this.#chapterMeta(item, -1)
          if (chapter) chapters.unshift(chapter)
        }
      } catch {
        /* extraToc 失败不影响主目录 */
      }
    }
    return chapters.map((chapter, index) => ({
      name: chapter.title,
      chapterId: this.#encodeChapterUrl(book, chapter),
      index,
      isVolume: chapter.vars?.isVolume === true || chapter.vars?.isVolume === 'true',
      tag: typeof chapter.vars?.tag === 'string' ? chapter.vars.tag : '',
    }))
  }

  async content(chapterUrl) {
    const decoded = this.#decodeUrl(chapterUrl)
    if (decoded.kind !== 'chapter' || !isObj(decoded.chapter)) throw new Error('Cay content 需要章节地址（cay://…/c/…）')
    const op = this.source.content
    if (!op) throw new Error('Cay 书源缺少 content 操作')
    const ctx = this.#context({ book: this.#bookJSON(decoded.book), chapter: this.#chapterJSON(decoded.chapter) })
    const result = await this.#runContent(op, ctx)
    const text = String(result?.text ?? '')
    if (!text.trim()) throw new Error('Cay 正文为空')
    return text
  }

  /** 规则 runtime 的附加接口：抓原始页面文本（调试/抓取用）。 */
  async fetchPage(url) {
    const response = await this.#rawFetch({ url: String(url ?? ''), method: 'GET', timeout: this.docTimeoutMs })
    return response.body
  }

}

export function createCayRuntime(source, options = {}) {
  return new CaySourceRuntime(source, options)
}

export { evaluateRule, evaluateList, renderTemplate, jsonPathEvaluate, htmlParagraphs }
