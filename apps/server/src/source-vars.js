/**
 * 书源变量存储：按「用户 + 书源地址」分文件，放在 DATA_DIR/vars 下。
 *
 * 旧版只按书源地址分文件，多用户下变量（常含起点系密钥）跨用户共享读写。
 * 现在文件名哈希包含 userId；历史文件只对默认用户（id=1，单用户时代的
 * 所有者）做只读回退迁移，其他用户读不到，写入一律落新文件。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const varsDir = (dataDir) => {
  const dir = join(dataDir || process.env.DATA_DIR || 'data', 'vars')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 忽略 */
  }
  return dir
}

const hashOf = (scope) => createHash('sha1').update(String(scope)).digest('hex').slice(0, 16)

export function sourceVarsFile(userId, bookSourceUrl, dataDir) {
  return join(varsDir(dataDir), `${hashOf(`${Number(userId) || 1}:${bookSourceUrl || 'default'}`)}.json`)
}

const legacyVarsFile = (bookSourceUrl, dataDir) =>
  join(varsDir(dataDir), `${hashOf(bookSourceUrl || 'default')}.json`)

export function readSourceVars(userId, bookSourceUrl, dataDir) {
  const file = sourceVarsFile(userId, bookSourceUrl, dataDir)
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    /* 落到历史文件迁移 */
  }
  if (Number(userId) === 1) {
    const legacy = legacyVarsFile(bookSourceUrl, dataDir)
    if (legacy !== file && existsSync(legacy)) {
      try {
        return JSON.parse(readFileSync(legacy, 'utf8'))
      } catch {
        return {}
      }
    }
  }
  return {}
}

export function writeSourceVars(userId, bookSourceUrl, vars, dataDir) {
  // 变量常含密钥，文件权限收紧到仅所有者可读写
  writeFileSync(sourceVarsFile(userId, bookSourceUrl, dataDir), JSON.stringify(vars, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  })
}
