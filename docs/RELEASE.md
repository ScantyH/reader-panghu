# 发布规则

发版由主人决定。改动进 main 不等于发版：未发版时版本号不擅自改，
关于页更新日志的待发布条目 date 写「未发布」；决定发版时再按下面流程走。

## 版本号

- 版本唯一来源是根 `package.json`，以下五处 `version` 必须完全一致：
  - `package.json`
  - `apps/web/package.json`
  - `apps/server/package.json`
  - `packages/legado-source/package.json`
  - `packages/source-runtime/package.json`
- 版本序列是 `2.0.x` 补丁位递增（…→ 2.0.20 → 2.0.21 → …），
  不做「尾数满 10 进位」；旧文档的进位规则已废止，与实际发布序列冲突。
- 一致性由 `node scripts/check-versions.mjs` 校验（CI 与发布流水线都会跑）：
  五处不一致、或更新日志最新条目与 package 版本口径对不上（已发布却标未发布、
  未发布却写了日期、发了版没写日志）都会失败。
- 前端顶栏版本号由 `apps/web/vite.config.js` 构建时从根 `package.json` 注入；
  `/api/health` 也返回同一版本，部署后可直接核对落地版本。

## 发版流程（主人决定发版后）

1. 五处 `package.json` 同步升到新版本，更新日志对应条目 date 改为发布日期。
2. 本地验证：`pnpm verify`（部署静态检查 + 版本一致性 + 全套件）。
3. 推送 `main`（CI 会跑版本检查、部署静态检查、单元测试与前端构建）。
4. 创建 GitHub Release：tag 为 `v<version>`，target 为 `main` 最新提交。
   Release 发布后 `.github/workflows/docker-publish.yml` 先跑同一套 CI，
   全过才构建 `ghcr.io/scantyh/reader-panghu:<version>` 和 `:latest` 多架构镜像；
   测试不过镜像不会推送。
5. 部署 NAS：根目录 `docker-compose.yml` 是生产口径，含 `Reader-PH` 与
   `Watchtower-Reader`（每 300 秒检查，只更新带
   `com.centurylinklabs.watchtower.enable=true` 标签的容器，更新后清理旧镜像）。
   `:latest` 更新后 NAS 自动拉取并重启，数据卷 `/app/data` 不受影响；
   容器带健康检查（`/api/health`）与日志轮转（单文件 10MB、保留 3 份），
   停机走 SIGTERM 优雅关闭（30 秒宽限）。
   `docker/compose.yml` 是本地构建调试口径，没有 Watchtower，不要拿它部署生产。
6. 验证落地：请求 `/api/health`，确认 `version` 是新版本、`uptime` 已重置、
   `webUi` 为 true；再看公网首页引用的 `assets/index-*.js` 是新产物。

## 注意

- 数据和密钥永不进仓库；GitHub 仓库公开，Release、tag、GHCR 镜像可匿名访问。
- Watchtower 拉镜像若因网络失败卡住，查 NAS 拉取任务状态并手动重试，
  不要假设自动更新一定成功——以 `/api/health` 的 version 为准。
- 每次发布后在提交信息或 `PROJECT-STATUS.md` 留一句变更摘要。
