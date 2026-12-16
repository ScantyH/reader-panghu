/**
 * 评论接口时限（工单 t-05c0187ecc3c）：withDeadline 慢任务明确超时失败、
 * 快任务不受影响、零预算不启动任务；safeFetch 慢上游在总时限内失败，
 * 不挂住、不把超时伪装成空响应。
 *
 *   node --test apps/server/test/deadline.test.js
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import {
  COMMENT_TIMEOUTS,
  DeadlineError,
  isDeadlineError,
  remainingMs,
  withDeadline,
} from '../src/deadline.js'
import { safeFetch } from '../src/safe-fetch.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref())

test('评论时限口径齐全且为正', () => {
  for (const key of ['markersMs', 'panelMs', 'hotBatchMs', 'chapterMs',
    'authorMs', 'repliesMs', 'dpProxyMs']) {
    assert.ok(COMMENT_TIMEOUTS[key] > 0, key)
  }
  // 批量总时限必须容得下单段面板，整页不小于热评批
  assert.ok(COMMENT_TIMEOUTS.hotBatchMs >= COMMENT_TIMEOUTS.panelMs)
  assert.ok(COMMENT_TIMEOUTS.chapterMs >= COMMENT_TIMEOUTS.hotBatchMs)
})

test('withDeadline：快任务正常返回', async () => {
  assert.equal(await withDeadline(async () => 42, 1000, '测试'), 42)
})

test('withDeadline：慢任务在时限内以 COMMENT_TIMEOUT 失败', async () => {
  const started = Date.now()
  await assert.rejects(
    withDeadline(() => sleep(5000), 60, '段评接口请求'),
    (error) => {
      assert.ok(error instanceof DeadlineError)
      assert.equal(error.code, 'COMMENT_TIMEOUT')
      assert.ok(isDeadlineError(error))
      assert.match(error.message, /段评接口请求超时（60ms）/)
      return true
    },
  )
  assert.ok(Date.now() - started < 1000, '不应等慢任务跑完')
})

test('withDeadline：零预算立即失败且不启动任务', async () => {
  let started = false
  await assert.rejects(
    withDeadline(() => { started = true }, 0, '段评接口请求'),
    (error) => error.code === 'COMMENT_TIMEOUT',
  )
  assert.equal(started, false)
})

test('remainingMs：过期为 0', () => {
  assert.equal(remainingMs(Date.now() - 1000), 0)
  assert.ok(remainingMs(Date.now() + 1000) > 0)
})

test('safeFetch：慢上游在总时限内失败，不挂住', async () => {
  const server = createServer((req, res) => {
    setTimeout(() => { res.end('late') }, 5000).unref()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const origin = `http://127.0.0.1:${port}`
    const started = Date.now()
    await assert.rejects(
      safeFetch(`${origin}/qddp/api`, {
        trustedOrigins: new Set([origin]),
        timeoutMs: 150,
      }),
    )
    assert.ok(Date.now() - started < 2000, '应在时限附近失败')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('safeFetch：快上游正常返回', async () => {
  const server = createServer((req, res) => res.end('ok-body'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const origin = `http://127.0.0.1:${port}`
    const response = await safeFetch(`${origin}/qddp/api`, {
      trustedOrigins: new Set([origin]),
      timeoutMs: 5000,
    })
    assert.equal(response.ok, true)
    assert.equal(response.buffer.toString('utf8'), 'ok-body')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
