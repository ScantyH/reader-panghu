/**
 * 2.0.19 本章说 / 作者说独立接口：mock 上游书源（content 给 dp marker，
 * qget 给 /qddp/api 面板与 comments/review 楼中楼），走真实
 * source-runtime + Fastify inject，验证字段、分页、鉴权 NEED_LOGIN。
 *
 *   node --test apps/server/test/chapter-comments.test.js
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'
import { openDatabase } from '../src/db.js'
import { registerReader3 } from '../src/reader3.js'
import { hashPassword, registerAuth } from '../src/auth.js'
import {
  AUTHOR_PARAGRAPH,
  authorNoteCard,
  extractAuthorNote,
  extractAuthorNoteDetailed,
  mergeChapterComments,
  normalizeAuthorNote,
  parseCommentPage,
  runAuthorNoteSelfCheck,
  summarizeShape,
  withParagraphId,
} from '../src/chapter-comments.js'

const dirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-panghu-comments-'))
  dirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const comment = (id, agree, extra = {}) => ({
  Id: id,
  UserName: `用户${id}`,
  UserHeadIcon: `https://img.example/${id}.png`,
  Content: `评论${id}`,
  AgreeAmount: agree,
  CreateTime: 1700000000 + agree,
  Floor: agree,
  ReviewCount: id === 'G' ? 1 : 0,
  IpLocation: '上海',
  ...extra,
})

// paragraphId -> 面板评论（0=标题段，1/2=正文段，-10=作者说）
const PANELS = {
  0: [comment('F', 90)],
  1: [comment('A', 100), comment('B', 50), comment('C', 10)],
  2: [comment('D', 80), comment('E', 60)],
  '-10': [comment('G', 30), comment('H', 20)],
}
const AUTHOR_NOTE = {
  Content: '作者的话：今天两更。',
  UserName: '作者甲',
  CreateTime: 1700000100,
  Images: ['https://img.example/note.png'],
}

function mockSourceHtml({ authorPid = '-10', nestedNote = false } = {}) {
  const marker = (count, paragraphId) =>
    `<img src="dp:${count},{&quot;js&quot;:&quot;showCmt('https://upstream.example/qddp?bookId=111&chapterId=222&paragraphId=${paragraphId}')&quot;}"/>`
  const contentHtml = [
    marker(1, 0),
    `<p>第一段正文。</p>${marker(3, 1)}`,
    `<p>第二段正文。</p>${marker(2, 2)}`,
    '<p>第三段正文。</p>',
  ].join('\n')
  return `<html><body><script>
var CONTENT = ${JSON.stringify(contentHtml)};
var PANELS = ${JSON.stringify(PANELS)};
var AUTHOR_PID = ${JSON.stringify(authorPid)};
var NESTED_NOTE = ${JSON.stringify(nestedNote)};
if (AUTHOR_PID !== '-10') { PANELS[AUTHOR_PID] = PANELS['-10']; PANELS['-10'] = []; }
var AUTHOR_NOTE = ${JSON.stringify(AUTHOR_NOTE)};
function search() { return '[]'; }
function info() { return '{}'; }
function chapter() { return '[]'; }
function content() { return CONTENT; }
window.qget = function (url) {
  var u = new URL(url);
  if (u.pathname.indexOf('/comments/review') >= 0) {
    var replies = u.searchParams.get('paragraphId') === AUTHOR_PID
      ? [{ Id: 'R1', UserName: '作者甲', Content: '回复楼中楼', AgreeAmount: 5,
           CreateTime: 1700000200, Floor: 1, IsAuthor: true, ReplyToUserName: '用户G' }]
      : [];
    return { statusCode: 200, data: JSON.stringify({
      Data: { DataList: replies, TotalCount: replies.length } }) };
  }
  var pid = u.searchParams.get('paragraphId');
  var list = (PANELS[pid] || []).slice();
  if (u.searchParams.get('sort') === '0') {
    list.sort(function (a, b) { return b.CreateTime - a.CreateTime; });
  } else {
    list.sort(function (a, b) { return b.AgreeAmount - a.AgreeAmount; });
  }
  var offset = Number(u.searchParams.get('offset') || 0);
  var pz = Number(u.searchParams.get('pz') || 10);
  var data = {
    DataList: list.slice(offset, offset + pz),
    TotalCount: list.length,
    Counts: { all: list.length, img: 0, audio: 0 }
  };
  if (pid === AUTHOR_PID) data.AuthorNote = AUTHOR_NOTE;
  if (NESTED_NOTE && pid === '1') data.Chapter = { WriterSay: { Info: { Html: '<p>嵌套作者说</p>' } } };
  return { statusCode: 200, data: JSON.stringify({ Data: data }) };
};
</script></body></html>`
}

async function buildApp({ withPasswordUser = false, ...mockOptions } = {}) {
  const dir = tempDir()
  const store = openDatabase(join(dir, 'reader.db'))
  const origin = 'https://source.example'
  store.saveSource({
    bookSourceName: 'mock起点源',
    bookSourceUrl: origin,
    html: mockSourceHtml(mockOptions),
    enabled: true,
  })
  store.saveBook({
    bookUrl: 'https://source.example/book/111',
    origin,
    name: '测试书',
    author: '作者甲',
  })
  store.saveChapters('https://source.example/book/111', origin, [
    { title: '第一章', url: 'https://source.example/book/111/chapter/222', index: 0 },
  ])
  if (withPasswordUser) store.createUser('admin', hashPassword('secret123'), 'admin')
  const app = Fastify()
  // 与 index.js 相同注册顺序：reader3 先、auth 后，验证 NEED_LOGIN 仍生效
  registerReader3(app, { store, dataDir: dir })
  registerAuth(app, { store })
  await app.ready()
  return { app, store }
}

const post = (app, url, payload) =>
  app.inject({ method: 'POST', url, payload }).then((res) => ({
    status: res.statusCode,
    body: JSON.parse(res.body),
  }))

test('parseCommentPage: page/pageSize 与 offset/limit 兼容，钳制上限', () => {
  assert.deepEqual(parseCommentPage({ page: 2, pageSize: 5 }), {
    page: 2, pageSize: 5, offset: 5, limit: 5, sort: 'hot', tab: 'all',
  })
  assert.equal(parseCommentPage({ offset: 20, limit: 10 }).page, 3)
  assert.equal(parseCommentPage({ pageSize: 999 }).pageSize, 20)
  assert.equal(parseCommentPage({ sort: 'bogus' }).sort, 'hot')
})

test('mergeChapterComments: 去重、热度排序、真分页 hasMore/isEnd', () => {
  const groups = [
    { paragraph: 0, comments: [{ id: 'A', agree: 1, paragraph: 0 }, { id: 'B', agree: 9, paragraph: 0 }] },
    { paragraph: 1, comments: [{ id: 'B', agree: 9, paragraph: 1 }, { id: 'C', agree: 5, paragraph: 1 }] },
  ]
  const page1 = mergeChapterComments(groups, { page: 1, pageSize: 2, sort: 'hot', total: 3 })
  assert.deepEqual(page1.comments.map((c) => c.id), ['B', 'C'])
  assert.equal(page1.hasMore, true)
  assert.equal(page1.isEnd, false)
  const page2 = mergeChapterComments(groups, { page: 2, pageSize: 2, sort: 'hot', total: 3 })
  assert.deepEqual(page2.comments.map((c) => c.id), ['A'])
  assert.equal(page2.hasMore, false)
  assert.equal(page2.cursor, null)
})

test('withParagraphId / extractAuthorNote: 作者说定位与字段提取', () => {
  assert.equal(
    withParagraphId('https://h.example/qddp?bookId=1&paragraphId=3', -10),
    'https://h.example/qddp?bookId=1&paragraphId=-10',
  )
  const note = extractAuthorNote({ data: { AuthorNote: AUTHOR_NOTE }, fallbackUser: '作者甲' })
  assert.equal(note.text, '作者的话：今天两更。')
  assert.deepEqual(note.images, ['https://img.example/note.png'])
  assert.equal(extractAuthorNote({ data: { DataList: [] } }), null)
})

test('getChapterComments: 逐段合并分页、字段与 paragraph', async () => {
  const { app, store } = await buildApp()
  try {
    const page1 = await post(app, '/reader3/getChapterComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 1, pageSize: 2,
    })
    assert.equal(page1.status, 200)
    assert.equal(page1.body.isSuccess, true)
    const data = page1.body.data
    assert.equal(data.total, 6)
    assert.equal(data.page, 1)
    assert.equal(data.pageSize, 2)
    assert.equal(data.hasMore, true)
    assert.equal(data.isEnd, false)
    assert.deepEqual(data.comments.map((c) => c.id), ['A', 'F'])
    assert.deepEqual(data.comments.map((c) => c.paragraph), [0, -1])
    assert.equal(data.comments[0].user, '用户A')
    assert.equal(data.comments[0].isAuthor, false)
    assert.deepEqual(data.failedParagraphs, [])
    assert.equal(data.totalParagraphs, 3)

    const page3 = await post(app, '/reader3/getChapterComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 3, pageSize: 2,
    })
    assert.deepEqual(page3.body.data.comments.map((c) => c.id), ['B', 'C'])
    assert.equal(page3.body.data.hasMore, false)
    assert.equal(page3.body.data.isEnd, true)
  } finally {
    await app.close()
    store.db.close()
  }
})

test('getAuthorNoteComments: paragraphId=-10 评论 + 作者说正文 + 楼中楼', async () => {
  const { app, store } = await buildApp()
  try {
    const res = await post(app, '/reader3/getAuthorNoteComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 1, pageSize: 1,
    })
    assert.equal(res.body.isSuccess, true)
    const data = res.body.data
    assert.equal(data.total, 2)
    assert.equal(data.hasMore, true)
    assert.deepEqual(data.comments.map((c) => c.id), ['G'])
    assert.equal(data.comments[0].paragraph, AUTHOR_PARAGRAPH)
    assert.equal(data.comments[0].replyCount, 1)
    assert.equal(data.paragraphId, -10)
    assert.equal(data.authorNote.text, '作者的话：今天两更。')
    assert.equal(data.authorNote.user, '作者甲')
    assert.deepEqual(data.authorNote.images, ['https://img.example/note.png'])

    const page2 = await post(app, '/reader3/getAuthorNoteComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 2, pageSize: 1,
    })
    assert.deepEqual(page2.body.data.comments.map((c) => c.id), ['H'])
    assert.equal(page2.body.data.hasMore, false)

    const replies = await post(app, '/reader3/getCommentReplies', {
      bookUrl: 'https://source.example/book/111', index: 0,
      paragraph: AUTHOR_PARAGRAPH, rootReviewId: 'G', page: 1, limit: 6,
    })
    assert.equal(replies.body.isSuccess, true)
    assert.equal(replies.body.data.replies[0].id, 'R1')
    assert.equal(replies.body.data.replies[0].isAuthor, true)
    assert.equal(replies.body.data.replies[0].replyTo, '用户G')
  } finally {
    await app.close()
    store.db.close()
  }
})

test('新接口鉴权: 有密码用户未登录返回 401 NEED_LOGIN', async () => {
  const { app, store } = await buildApp({ withPasswordUser: true })
  try {
    for (const url of ['/reader3/getChapterComments', '/reader3/getAuthorNoteComments']) {
      const res = await post(app, url, { bookUrl: 'https://source.example/book/111', index: 0 })
      assert.equal(res.status, 401, url)
      assert.equal(res.body.isSuccess, false)
      assert.equal(res.body.errorMsg, 'NEED_LOGIN')
    }
  } finally {
    await app.close()
    store.db.close()
  }
})

test('新接口书籍不存在时 fail，不回恒空成功', async () => {
  const { app, store } = await buildApp()
  try {
    const res = await post(app, '/reader3/getChapterComments', { bookUrl: 'nope', index: 0 })
    assert.equal(res.body.isSuccess, false)
    assert.equal(res.body.errorMsg, '书籍不存在')
  } finally {
    await app.close()
    store.db.close()
  }
})

test('多路兜底: 嵌套字段/数组/JSON字符串/标记对象/空字段跳过', () => {
  const nested = extractAuthorNoteDetailed({
    payload: { Data: { Chapter: { WriterSay: { Info: { Html: '<p>嵌套正文</p>' } } } } },
  })
  assert.equal(nested.note.text, '嵌套正文')
  assert.equal(nested.source, 'panel-field')
  assert.equal(nested.path, 'payload.Data.Chapter.WriterSay')

  const boot = extractAuthorNoteDetailed({
    boot: { page: { Data: { AuthorNote: ['第一段', { Content: '第二段', Images: [{ Url: 'https://img.example/a.png' }] }] } } },
  })
  assert.equal(boot.note.text, '第一段\n第二段')
  assert.deepEqual(boot.note.images, ['https://img.example/a.png'])

  const jsonString = extractAuthorNoteDetailed({
    data: { AuthorNote: JSON.stringify({ Content: 'JSON正文', CreateTime: 1700000000000 }) },
  })
  assert.equal(jsonString.note.text, 'JSON正文')
  assert.equal(jsonString.note.time, 1700000000)

  const flagged = extractAuthorNoteDetailed({
    data: { Note: { IsAuthorNote: true, Content: '标记正文', UserName: '作者甲' } },
  })
  assert.equal(flagged.note.text, '标记正文')
  assert.equal(flagged.source, 'panel-flag')

  // 空的明确字段不挡后面有值的；诊断记下空字段路径
  const skipped = extractAuthorNoteDetailed({
    data: { AuthorNote: { Content: '' }, Chapter: { AuthorSay: '后面的正文' } },
  })
  assert.equal(skipped.note.text, '后面的正文')
  assert.deepEqual(skipped.attempts[0].emptyFields, ['data.AuthorNote'])
})

test('多路兜底: 普通评论不冒充作者说，形状摘要脱敏', () => {
  const miss = extractAuthorNoteDetailed({
    data: {
      DataList: [{ Content: '普通评论', AuthorNote: '不该被捞' }],
      TotalCount: 1,
      sign: 'SECRET-SIGN-VALUE',
      k: 'SECRET-KEY-VALUE',
    },
  })
  assert.equal(miss.note, null)
  assert.equal(miss.attempts[0].ok, false)
  const shapeText = JSON.stringify(miss.shape)
  assert.ok(!shapeText.includes('SECRET'), shapeText)
  assert.ok(!shapeText.includes('普通评论'), shapeText)
  assert.ok(shapeText.includes('DataList'))
  assert.equal(miss.shape.data.fields.TotalCount.value, 1)
  assert.equal(miss.shape.data.fields.sign.type, 'redacted')

  const shape = summarizeShape({ Content: '正文内容', list: [{ Id: '1' }] })
  assert.deepEqual(shape.fields.Content, { type: 'string', length: 4 })
  assert.deepEqual(shape.fields.list.itemKeys, ['Id'])
})

test('图片卡 alt 变体 + normalize 嵌套包装 + 自检全路通过', () => {
  assert.ok(authorNoteCard([{ alt: '作者感言', src: 'https://img.example/x.png' }]))
  assert.ok(authorNoteCard([{ alt: '', title: '章末感言', src: 'https://img.example/x.png' }]))
  assert.equal(authorNoteCard([{ alt: '神评论', src: 'https://img.example/x.png' }]), null)
  assert.equal(normalizeAuthorNote({ Data: { Detail: { Body: '包装正文' } } }).text, '包装正文')
  assert.equal(normalizeAuthorNote({ Content: '', Images: [] }), null)

  const check = runAuthorNoteSelfCheck()
  assert.equal(check.ok, true, JSON.stringify(check.routes))
  assert.deepEqual(check.paragraphIds, [-10, -11])
})

test('getAuthorNoteComments: -10 空时兜底 -11，段号随之 -12', async () => {
  const { app, store } = await buildApp({ authorPid: '-11' })
  try {
    const res = await post(app, '/reader3/getAuthorNoteComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 1, pageSize: 20,
    })
    assert.equal(res.body.isSuccess, true)
    assert.equal(res.body.data.paragraphId, -11)
    assert.equal(res.body.data.paragraph, -12)
    assert.deepEqual(res.body.data.comments.map((c) => c.id), ['G', 'H'])
    assert.deepEqual(res.body.data.comments.map((c) => c.paragraph), [-12, -12])
    assert.equal(res.body.data.authorNote.text, '作者的话：今天两更。')
    assert.equal(res.body.data.authorNoteSource, 'panel-field')
  } finally {
    await app.close()
    store.db.close()
  }
})

test('getChapterComments: 只增 authorNote/authorNoteSource（嵌套面板字段）', async () => {
  const { app, store } = await buildApp({ nestedNote: true })
  try {
    const res = await post(app, '/reader3/getChapterComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 1, pageSize: 2,
    })
    assert.equal(res.body.isSuccess, true)
    assert.equal(res.body.data.authorNote.text, '嵌套作者说')
    assert.equal(res.body.data.authorNoteSource, 'panel-field')
    assert.equal(res.body.data.total, 6)
  } finally {
    await app.close()
    store.db.close()
  }
})

test('selfCheckAuthorNote: 合成自检 + 最近脱敏诊断，鉴权 NEED_LOGIN', async () => {
  const { app, store } = await buildApp()
  try {
    await post(app, '/reader3/getAuthorNoteComments', {
      bookUrl: 'https://source.example/book/111', index: 0, page: 1, pageSize: 1,
    })
    const res = await post(app, '/reader3/selfCheckAuthorNote', {})
    assert.equal(res.body.isSuccess, true)
    assert.equal(res.body.data.ok, true)
    assert.ok(res.body.data.routes.every((item) => item.ok))
    assert.ok(res.body.data.recent.length >= 1)
    const latest = res.body.data.recent[0]
    assert.equal(latest.endpoint, 'getAuthorNoteComments')
    assert.equal(latest.ok, true)
    assert.equal(latest.source, 'panel-field')
    assert.deepEqual(latest.paragraphIdsTried, [-10])
    assert.ok(!JSON.stringify(latest).includes('作者的话'), '诊断不带正文')
  } finally {
    await app.close()
    store.db.close()
  }

  const locked = await buildApp({ withPasswordUser: true })
  try {
    const res = await post(locked.app, '/reader3/selfCheckAuthorNote', {})
    assert.equal(res.status, 401)
    assert.equal(res.body.errorMsg, 'NEED_LOGIN')
  } finally {
    await locked.app.close()
    locked.store.db.close()
  }
})
