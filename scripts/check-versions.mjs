/**
 * 版本一致性检查：五处 package.json 必须同版本，关于页更新日志口径必须对得上。
 *
 *   node scripts/check-versions.mjs
 *
 * 规则（发版由主人决定，未发版不擅自改版本号）：
 * - 五处 package.json 的 version 必须完全一致，以根 package.json 为准；
 * - 更新日志最新条目版本 == package 版本时，date 必须是 YYYY-MM-DD（已发布）；
 * - 更新日志最新条目版本 > package 版本时，date 必须是「未发布」，
 *   表示改动已进 main 但还没发版，运行版本仍是 package 版本；
 * - 更新日志最新条目版本 < package 版本直接失败（发了版却没写日志）。
 */

import { readFileSync } from 'node:fs'

const PACKAGE_FILES = [
  'package.json',
  'apps/web/package.json',
  'apps/server/package.json',
  'packages/legado-source/package.json',
  'packages/source-runtime/package.json',
]

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const versions = PACKAGE_FILES.map((file) => {
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  return { file, version: pkg.version }
})
const rootVersion = versions[0].version
check('root version is semver', /^\d+\.\d+\.\d+$/.test(rootVersion || ''), rootVersion)
for (const { file, version } of versions) {
  check(`${file} version matches root`, version === rootVersion, `${version} vs ${rootVersion}`)
}

const settings = readFileSync('apps/web/src/views/Settings.vue', 'utf8')
const changelogMatch = /const CHANGELOG = \[\s*\{\s*version: '([^']+)',\s*date: '([^']+)'/.exec(settings)
check('changelog latest entry found', Boolean(changelogMatch))
if (changelogMatch) {
  const [, changelogVersion, changelogDate] = changelogMatch
  const toTuple = (v) => v.split('.').map((n) => Number(n))
  const cmp = (a, b) => {
    const ta = toTuple(a); const tb = toTuple(b)
    for (let i = 0; i < 3; i += 1) { if (ta[i] !== tb[i]) return ta[i] - tb[i] }
    return 0
  }
  const order = cmp(changelogVersion, rootVersion)
  if (order === 0) {
    check('changelog latest == package version, date is a release date',
      /^\d{4}-\d{2}-\d{2}$/.test(changelogDate), `${changelogVersion} ${changelogDate}`)
  } else if (order > 0) {
    check('changelog latest > package version, marked unreleased',
      changelogDate === '未发布', `${changelogVersion} ${changelogDate}, package ${rootVersion}`)
  } else {
    check('changelog latest >= package version', false,
      `changelog ${changelogVersion} < package ${rootVersion}`)
  }
}

console.log(failed ? `\n${failed} version check(s) failed` : '\nall version checks passed')
if (failed) process.exit(1)
