/**
 * Thin client for the server's /reader3 contract.
 *
 * The server always answers `{isSuccess, errorMsg, data}`; unwrap it here so
 * views deal in plain values and catch real error messages.
 */

const TOKEN_KEY = 'rp_token'
const APP_KEY = 'rp_app'

/** 原生外壳里的网页：隐藏重复的退出入口，并提供「App 设置」。 */
export const isNativeApp = () => {
  try {
    return Boolean(window.__PANGHU_APP__) || sessionStorage.getItem(APP_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * 外壳首屏会带 ?token=…&app=1 进入：
 * 读出来写进 localStorage，再把地址栏清理干净，后续路由不受影响。
 */
export function bootstrapFromURL() {
  try {
    if (window.__PANGHU_APP__) sessionStorage.setItem(APP_KEY, '1')
    const params = new URLSearchParams(location.search)
    const token = params.get('token')
    if (token) setToken(token)
    if (params.get('app') === '1') sessionStorage.setItem(APP_KEY, '1')
    if (window.__PANGHU_APP__ || params.get('app') === '1') {
      document.documentElement.classList.add('is-app')
    }
    if (params.has('token') || params.has('app')) {
      params.delete('token')
      params.delete('app')
      const rest = params.toString()
      history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash)
    }
  } catch {
    /* 忽略：地址栏不可写时不影响登录态 */
  }
}

export const getToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY) || ''
  } catch {
    return ''
  }
}
export const setToken = (token) => {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* 忽略 */
  }
}

/** 反向代理会剥掉 Cookie 与 Authorization，用查询参数兜底 */
const withToken = (path) => {
  const token = getToken()
  if (!token) return path
  return path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token)
}

const BASE = '/reader3'

async function request(path, { method = 'GET', body, form } = {}) {
  const init = { method }
  if (form) {
    init.body = form
  } else if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const token = getToken()
  const headers = { ...(init.headers || {}) }
  if (token) headers['x-auth-token'] = token
  // token 走 x-auth-token 头和 cookie，不拼进 URL，避免进服务端/代理日志
  const response = await fetch(`${BASE}${path}`, { ...init, headers, credentials: 'same-origin' })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`${path} → HTTP ${response.status} ${text.slice(0, 80)}`)
  }
  if (payload.isSuccess === false) {
    if (payload.errorMsg === 'NEED_LOGIN' && !location.pathname.startsWith('/login')) {
      location.href = '/login'
    }
    throw new Error(payload.errorMsg || '请求失败')
  }
  return payload.data !== undefined ? payload.data : payload
}

export const api = {
  // auth
  getAuthMode: () => request('/getAuthMode'),
  getUserInfo: () => request('/getUserInfo'),
  login: (username, password) => request('/login', { method: 'POST', body: { username, password } }),
  register: (username, password, setupToken) =>
    request('/register', { method: 'POST', body: { username, password, ...(setupToken ? { setupToken } : {}) } }),
  logout: () => request('/logout', { method: 'POST', body: {} }),

  // shelf
  bookshelf: () => request('/getBookshelf'),
  recentBooks: (limit = 3) => request(`/getRecentBooks?limit=${Number(limit) || 3}`),
  shelfWithCache: () => request('/getShelfBookWithCacheInfo'),
  deleteBookCache: (bookUrl) => request('/deleteBookCache', { method: 'POST', body: { bookUrl } }),
  saveBook: (book) => request('/saveBook', { method: 'POST', body: book }),
  deleteBooks: (books) => request('/deleteBooks', { method: 'POST', body: books }),
  saveProgress: (bookUrl, index, position = 0, chapterTitle = '', extra = {}) =>
    request('/saveBookProgress', { method: 'POST', body: { bookUrl, index, position, chapterTitle, ...extra } }),
  getBookProgress: (bookUrl) => request('/getBookProgress?bookUrl=' + encodeURIComponent(bookUrl)),
  cacheBook: (bookUrl, count = 20, refresh = false, start = 0) =>
    request('/cacheBook', { method: 'POST', body: { bookUrl, count, refresh, start } }),
  checkChapterUpdates: () => request('/checkChapterUpdates', { method: 'POST', body: { limit: 30 } }),
  chapterUpdateStatus: () => request('/getChapterUpdateStatus'),
  clearBookUpdate: (bookUrl) => request('/clearBookUpdate', { method: 'POST', body: { bookUrl } }),
  groups: () => request('/getBookGroups'),
  saveBookGroup: (group) => request('/saveBookGroup', { method: 'POST', body: group }),
  deleteBookGroup: (groupId) => request('/deleteBookGroup', { method: 'POST', body: { groupId } }),
  reorderBookGroups: (groupIds) => request('/reorderBookGroups', { method: 'POST', body: { groupIds } }),
  saveBookGroupId: (bookUrl, groupId) => request('/saveBookGroupId', { method: 'POST', body: { bookUrl, groupId } }),
  saveGroup: (group) => request('/saveBookGroup', { method: 'POST', body: group }),
  deleteGroup: (groupId) => request('/deleteBookGroup', { method: 'POST', body: { groupId } }),

  // content
  bookInfo: (url, bookSourceUrl) => request('/getBookInfo', { method: 'POST', body: { url, bookSourceUrl } }),
  chapterList: (params) => request('/getChapterList', { method: 'POST', body: params }),
  content: (params) => request('/getBookContent', { method: 'POST', body: params }),

  // sources
  sources: () => request('/getBookSources'),
  sourceBundles: () => request('/getSourceBundles'),
  sourceList: () => request('/getBookSourceList'),
  bookSource: (bookSourceUrl) => request('/getBookSource', { method: 'POST', body: { bookSourceUrl } }),
  sourceLines: (bookSourceUrl) => request('/getSourceLines?bookSourceUrl=' + encodeURIComponent(bookSourceUrl)),
  setSourceLine: (bookSourceUrl, line) =>
    request('/setSourceLine', { method: 'POST', body: { bookSourceUrl, name: line.name, url: line.url } }),
  sourceBundleLimit: () => request('/getSourceBundleLimit'),
  checkSourceKeys: () => request('/checkSourceKeys', { method: 'POST', body: {} }),
  importSources: (sources, name) => request('/importBookSources', { method: 'POST', body: { sources, name } }),
  setSourceKey: (bookSourceUrl, key) => request('/setSourceKey', { method: 'POST', body: { bookSourceUrl, key } }),
  reorderSources: (urls) => request('/reorderBookSources', { method: 'POST', body: { urls } }),
  saveSources: (sources, bundle) => request('/saveBookSources', { method: 'POST', body: bundle ? { sources, bundle } : sources }),
  renameBundle: (from, to) => request('/renameBundle', { method: 'POST', body: { from, to } }),
  mergeBundles: (names, into) => request('/mergeBundles', { method: 'POST', body: { names, into } }),
  setBundleEnabled: (bundle, enabled) => request('/setBundleEnabled', { method: 'POST', body: { bundle, enabled } }),
  deleteSource: (bookSourceUrl) => request('/deleteBookSource', { method: 'POST', body: { bookSourceUrl } }),
  testSources: (bookSourceUrls, options = {}) =>
    request('/testBookSources', { method: 'POST', body: { bookSourceUrls, ...options } }),
  setSourceEnabled: (bookSourceUrl, enabled) =>
    request('/setSourceEnabled', { method: 'POST', body: { bookSourceUrl, enabled } }),
  invalidSources: () => request('/getInvalidBookSources', { method: 'POST', body: {} }),
  deleteInvalidSources: () => request('/deleteInvalidBookSources', { method: 'POST', body: {} }),
  exploreKinds: (bookSourceUrl) => request('/getExploreKinds', { method: 'POST', body: { bookSourceUrl } }),
  exploreBook: (bookSourceUrl, url, page = 1) =>
    request('/exploreBook', { method: 'POST', body: { bookSourceUrl, url, page } }),
  debugSource: (payload) => request('/debugSource', { method: 'POST', body: payload }),
  setBookSource: (payload) => request('/setBookSource', { method: 'POST', body: payload }),
  availableSources: (payload) => request('/getAvailableBookSource', { method: 'POST', body: payload }),
  saveReadingTime: (payload) => request('/saveReadingTime', { method: 'POST', body: payload }),
  readingStats: () => request('/getReadingStats'),
  webdavList: (payload) => request('/webdavList', { method: 'POST', body: payload }),
  exportBookSources: async () => {
    const token = getToken()
    const response = await fetch('/reader3/exportBookSources', {
      headers: token ? { 'x-auth-token': token } : undefined,
      credentials: 'same-origin',
    })
    if (!response.ok) throw new Error(`导出书源失败：HTTP ${response.status}`)
    return response.blob()
  },
  exportBackup: () => fetch('/reader3/exportBackup').then((r) => r.blob()),
  userList: () => request('/getUserList'),
  createUser: (payload) => request('/createUser', { method: 'POST', body: payload }),
  setUserRole: (payload) => request('/setUserRole', { method: 'POST', body: payload }),
  setUserSettings: (payload) => request('/setUserSettings', { method: 'POST', body: payload }),
  reorderUsers: (usernames) => request('/reorderUsers', { method: 'POST', body: { usernames } }),
  copyUserLibrary: (payload) => request('/copyUserLibrary', { method: 'POST', body: payload }),
  deleteUser: (payload) => request('/deleteUser', { method: 'POST', body: payload }),
  changePassword: (payload) => request('/changePassword', { method: 'POST', body: payload }),
  chapterNotes: (bookUrl) => request('/getChapterNotes?bookUrl=' + encodeURIComponent(bookUrl)),
  paragraphComments: (payload) => request('/getParagraphComments', { method: 'POST', body: payload }),
  paragraphCommentPanel: (payload) => request('/getParagraphCommentPanel', { method: 'POST', body: payload }),
  commentReplies: (payload) => request('/getCommentReplies', { method: 'POST', body: payload }),
  saveChapterNote: (payload) => request('/saveChapterNote', { method: 'POST', body: payload }),
  deleteChapterNote: (payload) => request('/deleteChapterNote', { method: 'POST', body: payload }),
  readRemoteSourceFile: (url) => request('/readSourceFile?url=' + encodeURIComponent(url)),
  importSourceFile: (file) => {
    const form = new FormData()
    form.append('file', file)
    return request('/readSourceFile', { method: 'POST', form })
  },

  // local books
  uploadLocal: (file) => {
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    const routes = { epub: '/uploadEpubBook', docx: '/uploadDocxBook', mobi: '/uploadMobiBook', azw3: '/uploadMobiBook', azw: '/uploadMobiBook', pdf: '/uploadPdfBook' }
    const route = routes[ext] || '/uploadTxtBook'
    const form = new FormData()
    form.append('file', file)
    return request(route, { method: 'POST', form })
  },
  uploadCover: (bookUrl, file) => {
    const form = new FormData()
    form.append('file', file)
    return request(`/uploadBookCover?bookUrl=${encodeURIComponent(bookUrl)}`, { method: 'POST', form })
  },

  // bookmarks
  getUserConfig: () => request('/getUserConfig'),
  saveUserConfig: (config) => request('/saveUserConfig', { method: 'POST', body: config }),
  setAvatar: (avatar) => request('/setAvatar', { method: 'POST', body: { avatar } }),

  rssSources: () => request('/getRssSources'),
  saveRssSource: (source) => request('/saveRssSource', { method: 'POST', body: source }),
  deleteRssSource: (sourceUrl) => request('/deleteRssSource', { method: 'POST', body: { sourceUrl } }),
  rssArticles: (sourceUrl) => request('/getRssArticles', { method: 'POST', body: { sourceUrl } }),
  rssContent: (link) => request('/getRssContent', { method: 'POST', body: { link } }),

  webdavBackup: (payload) => request('/webdavBackup', { method: 'POST', body: payload }),
  webdavRestore: (payload) => request('/webdavRestore', { method: 'POST', body: payload }),

  warehouse: (path = '') => request('/warehouse' + (path ? '?path=' + encodeURIComponent(path) : '')),
  warehouseMkdir: (path, name) => request('/warehouse/mkdir', { method: 'POST', body: { path, name } }),
  warehousePreview: (path) => request('/warehouse/preview', { method: 'POST', body: { path } }),
  warehouseImport: (payload) =>
    request('/warehouse/import', {
      method: 'POST',
      body: typeof payload === 'string' ? { path: payload } : payload,
    }),
  warehouseImportBatch: (paths, group) => request('/warehouse/importBatch', { method: 'POST', body: { paths, group } }),
  warehouseRemoveFromShelf: (path) => request('/warehouse/removeFromShelf', { method: 'POST', body: { path } }),
  warehouseDelete: (path) => request('/warehouse/delete', { method: 'POST', body: { path } }),
  warehouseReorder: (path, names) => request('/warehouse/reorder', { method: 'POST', body: { path, names } }),
  warehouseUpload: (path, file) => {
    const form = new FormData()
    form.append('file', file)
    return request('/warehouse/upload' + (path ? '?path=' + encodeURIComponent(path) : ''), { method: 'POST', form })
  },

  replaceRules: () => request('/getReplaceRules'),
  saveReplaceRule: (rule) => request('/saveReplaceRule', { method: 'POST', body: rule }),
  deleteReplaceRule: (name) => request('/deleteReplaceRule', { method: 'POST', body: { name } }),

  bookmarks: () => request('/getBookmarks'),
  saveBookmark: (bookmark) => request('/saveBookmark', { method: 'POST', body: bookmark }),
  deleteBookmark: (bookmark) => request('/deleteBookmark', { method: 'POST', body: bookmark }),
}

/** SSE multi-source search: onBooks per source batch, resolves when the stream ends. */
export function searchStream({ key, bookSourceUrl, bookSourceGroup, bookSourceBundle, bookSourceBundles, concurrency }, onBooks, signal) {
  const query = new URLSearchParams({ key })
  if (bookSourceUrl) query.set('bookSourceUrl', bookSourceUrl)
  if (bookSourceGroup) query.set('bookSourceGroup', bookSourceGroup)
  if (bookSourceBundle) query.set('bookSourceBundle', bookSourceBundle)
  if (Array.isArray(bookSourceBundles) && bookSourceBundles.length) query.set('bookSourceBundles', bookSourceBundles.join(','))
  if (concurrency) query.set('concurrency', String(concurrency))
  const source = new EventSource(`${BASE}${withToken(`/searchBookMultiSSE?${query}`)}`)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      source.close()
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish()
    if (signal) {
      if (signal.aborted) {
        finish()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    source.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data)
        if (Array.isArray(payload?.data)) onBooks(payload.data)
      } catch {
        /* ignore malformed frame */
      }
    }
    source.addEventListener('end', () => finish())
    source.onerror = () => finish(new Error('搜索连接中断'))
  })
}

/**
 * 书架实时流：任意设备改了书名/作者/分类/分组/封面或删书，这里立刻收到。
 * 断线由 EventSource 自动重连；调用方返回的 close 可用于组件卸载。
 */
export function shelfStream(onBook, onDelete, onOpen) {
  const source = new EventSource(`${BASE}${withToken('/shelfSSE')}`)
  source.onopen = () => onOpen?.()
  source.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data)
      if (payload?.type === 'book' && payload.book) onBook?.(payload.book)
      else if (payload?.type === 'delete' && Array.isArray(payload.bookUrls)) onDelete?.(payload.bookUrls)
    } catch {
      /* ignore malformed frame */
    }
  }
  return () => source.close()
}

/** 下载网络书为 TXT / EPUB，返回 Blob 与建议文件名。 */export async function downloadBook(bookUrl, format = 'txt') {
  const query = new URLSearchParams({ bookUrl, format })
  const token = getToken()
  const response = await fetch(`${BASE}/exportBook?${query}`, {
    headers: token ? { 'x-auth-token': token } : undefined,
    credentials: 'same-origin',
  })
  if (!response.ok) {
    let message = `下载失败：HTTP ${response.status}`
    try {
      const payload = await response.json()
      if (payload?.errorMsg) message = payload.errorMsg
    } catch {
      /* ignore */
    }
    throw new Error(message)
  }
  const disposition = response.headers.get('content-disposition') || ''
  let filename = `book.${format}`
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded[1])
    } catch {
      /* keep fallback */
    }
  }
  return { blob: await response.blob(), filename }
}

export const coverOf = (book) => {
  if (!book) return ''
  if (book.customCoverUrl) return withImageToken(book.customCoverUrl)
  const url = book.coverUrl || ''
  if (!url) return ''
  if (/^(data:|blob:)/i.test(url)) return url
  // <img> 不带 x-auth-token 请求头，必须把 token 放进 query，否则只靠 Cookie 时容易 401。
  const token = getToken()
  const suffix = token ? `&token=${encodeURIComponent(token)}` : ''
  let referer = ''
  try {
    const page = new URL(book.bookUrl || book.origin || '')
    if (/^https?:$/.test(page.protocol)) referer = page.origin + '/'
  } catch {
    /* 本地书或自定义 scheme 没有 referer */
  }
  const refererQuery = referer ? `&referer=${encodeURIComponent(referer)}` : ''
  return `${BASE}/cover?path=${encodeURIComponent(url)}${refererQuery}${suffix}`
}

/** 给 /reader3/* 的图片代理补 token，<img> 无法携带自定义请求头 */
export const withImageToken = (path) => {
  const value = String(path || '')
  if (!value.startsWith('/reader3/')) return value
  const token = getToken()
  if (!token) return value
  return value + (value.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token)
}
