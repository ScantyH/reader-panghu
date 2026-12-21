/**
 * Cay 孤岛书源（.cay JSON，协议版本 cay: 1）的格式识别与归一化。
 *
 * Cay 文档没有 bookSourceUrl 字段。后端以书源的 `id` 作为稳定标识，归一化时补上
 * `bookSourceUrl = cay://<encodeURIComponent(id)>`，这样现有的书源 CRUD / 批次 /
 * 启用开关 / 排序都能复用；原始文档字段（cay/id/name/baseUrl/...）原样保留，
 * getBookSource 返回后可以直接编辑再 saveBookSource 回存。
 */

export const CAY_SCHEME = 'cay://'

export function isCayDocument(raw) {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      (Number(raw.cay) === 1 || raw.sourceFormat === 'cay'),
  )
}

export function isCaySource(source) {
  return isCayDocument(source)
}

export function cayBookSourceUrl(id) {
  return `${CAY_SCHEME}${encodeURIComponent(String(id ?? '').trim())}`
}

/** 归一化一个 Cay 文档；不是 Cay 或缺少必填字段时返回 null。 */
export function normalizeCaySource(raw) {
  if (!isCayDocument(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : ''
  if (!id || !name || !baseUrl) return null
  return {
    ...raw,
    cay: 1,
    id,
    name,
    baseUrl,
    // 由文档派生、供现有后端使用的字段（下次保存时以 Cay 文档为准重新派生）
    bookSourceUrl: cayBookSourceUrl(id),
    bookSourceName: name,
    // 用户/导入时显式给出的 bookSourceGroup 优先于文档自带的 group（与编辑回存一致）
    bookSourceGroup: String(raw.bookSourceGroup || raw.group || ''),
    type: 'cay',
    sourceFormat: 'cay',
    enabled: raw.enabled !== false,
  }
}

/** 导入/批量保存时把条目归一化为可存储的书源；无法识别或不合法时返回 null。 */
export function normalizeImportedSource(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  if (isCayDocument(entry)) return normalizeCaySource(entry)
  if (entry.bookSourceUrl) return { ...entry }
  return null
}

/** 展开 .cay 的三种顶层形态：单对象、数组、{ sources: [...], bundle? }。 */
export function cayDocumentList(payload) {
  if (Array.isArray(payload)) return payload
  if (payload && typeof payload === 'object' && Array.isArray(payload.sources)) return payload.sources
  return payload && typeof payload === 'object' ? [payload] : []
}

export function isSearchableSource(source) {
  if (isCayDocument(source)) {
    // Cay 的 search 是可选的：只有发现（explore/exploreItems）的书源也可用
    return Boolean(source.search || (Array.isArray(source.explore) && source.explore.length) || source.exploreItems)
  }
  return Boolean(
    source &&
      (source.html ||
        String(source.searchUrl || '').trim() ||
        source.ruleSearch),
  )
}

/** 书源标签页/App 使用的类型判定：webview / rule / cay。 */
export function sourceType(source) {
  if (isCayDocument(source)) return 'cay'
  return source?.html ? 'webview' : 'rule'
}
