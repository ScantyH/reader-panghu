<p align="center">
  <img src="apps/web/public/brand/logo-256.png" alt="胖虎阅读" width="140" />
</p>

<h1 align="center">胖虎阅读</h1>

<p align="center">
  <a href="https://github.com/ScantyH/reader-panghu/actions/workflows/docker-publish.yml"><img src="https://github.com/ScantyH/reader-panghu/actions/workflows/docker-publish.yml/badge.svg" alt="Publish Docker image"></a>
</p>

<p align="center">自建小说阅读服务 · 阅读 3 书源 · 本地书籍 · 多设备同步</p>

---

## 功能

**书源**

- 阅读 3（Legado）书源：CSS / JSONPath / XPath / `@js:` / `@get:` / `@put:` / `##` 正则，另支持 WebView 型书源
- 书源管理：搜索、分组筛选、启停、JSON 编辑、文件/URL 导入、导出
- 书源探索：按 `exploreUrl` 分类拉取书单
- 失效检测：关键词批量检测，可标记失效并一键清理
- 书源调试：搜索 / 详情 / 目录 / 正文逐阶段查看原始响应与解析结果
- 阅读 3 客户端订阅：`/api/subscribe` 供 Legado 自动拉取书源

**书架与阅读**

- 书架：网格/列表布局、多选批量管理、分组
- 本地书籍导入：TXT / EPUB / DOCX / MOBI / AZW3 / PDF
- 书仓：服务端目录即分类，新建分类、上传、一键导入书架
- 阅读器：目录搜索、简繁转换（opencc）、自定义字体、TTS 朗读、正文查找、换源、段落笔记、段评面板
- 缓存管理、替换规则、书签、阅读统计
- 阅读进度多设备同步（服务端权威）

**其它**

- RSS 订阅与定时刷新
- WebDAV 备份/恢复 + 目录浏览
- 备份导出为 JSON
- 多用户：scrypt 密码、会话持久化、按用户隔离数据、管理员角色
- PWA：可安装到桌面/主屏

## 快速开始

```bash
pnpm install
pnpm --filter reader-panghu-web run build
PORT=18080 DATA_DIR=./data node apps/server/src/index.js
```

打开 `http://127.0.0.1:18080`。

### 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 监听端口 | `18080` |
| `DATA_DIR` | 数据目录（SQLite、书仓） | `./data` |
| `LIBRARY_DIR` | 本地书仓根目录（后端所在主机的本地磁盘目录，不依赖云盘） | `$DATA_DIR/library` |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 启动时创建/提权管理员 | 无 |
| `ALLOW_OPEN_REGISTRATION` | `1` 时开放自助注册（新账号最小权限）；默认关闭，仅首次注册的账号可自助创建并成为管理员 | 无 |
| `SOURCE_TIMEOUT_MS` | 书源请求超时 | `30000` |
| `RSS_REFRESH_MINUTES` | RSS 刷新间隔 | `30` |
| `CHAPTER_CHECK_RUNS_PER_DAY` | 每 24 小时随机检查章节更新的次数，0 关闭 | `18` |

## 部署

需要 Docker（或 Docker Compose）。

### 方式一：直接用发布的镜像（推荐）

```bash
docker pull ghcr.io/scantyh/reader-panghu:latest

docker run -d \
  --name reader-panghu \
  --restart unless-stopped \
  -p 18080:18080 \
  -v /你的数据目录:/app/data \
  ghcr.io/scantyh/reader-panghu:latest
```

也可以直接用仓库里的 [docker-compose.yml](docker-compose.yml)：

```bash
docker compose up -d
```

默认监听 `18080`，数据保存在当前目录的 `./data`。打开 `http://127.0.0.1:18080` 即可使用；第一个注册的账号会成为管理员，也可以在 compose 里用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 指定；之后默认关闭自助注册，子账号由管理员在设置里创建（确需开放注册时设置 `ALLOW_OPEN_REGISTRATION=1`，新账号为最小权限）。

> 镜像同时支持 `linux/amd64`（x86_64）和 `linux/arm64`（ARM）。

### 方式二：从源码构建

```bash
docker build -f docker/Dockerfile -t reader-panghu:latest .
docker run -d -p 18080:18080 -v $PWD/data:/app/data reader-panghu:latest
```

开发模式见上面的「快速开始」。

> 数据目录里包含用户、账号密码、书源、书籍和阅读设置，升级镜像不会改动它，请定期备份 `./data`。极空间 NAS 的自动部署脚本见 `scripts/deploy-nas.mjs`。

### 数据与隐私（镜像不含用户数据）

- GHCR 镜像只包含程序代码，**不包含**任何用户、账号密码、书源、书籍、阅读设置或密钥。
- 所有数据都保存在 `DATA_DIR`（默认 `/app/data`）：数据库、书仓、封面缓存等。
- 部署时必须把宿主机目录挂载到 `/app/data`，例如：

  ```yaml
  volumes:
    - /你的目录/reader-panghu:/app/data
  ```

- 换机器或升级镜像时，只需要保留/迁移这个挂载目录；删除容器不会删除数据。
- 每个部署者自行导入自己的书源、账号和阅读设置，项目发布者不上传任何人的数据。

### 更新到最新版本

每次 GitHub Release 都会自动构建并推送 `latest` 和对应版本号标签（同时支持 `linux/amd64` / `linux/arm64`）。

```bash
docker compose pull
docker compose up -d
```

或者：

```bash
docker pull ghcr.io/scantyh/reader-panghu:latest
docker rm -f reader-panghu
# 再执行上面的 docker run 命令
```

## 测试

```bash
node scripts/run-all-tests.mjs
```

覆盖：阅读 3 契约、书源规则引擎、书源工具、书仓、缓存、同步、订阅、EPUB/DOCX/MOBI/PDF 解析、RSS、WebDAV、认证与多用户隔离、阅读增强。

## 目录结构

```
apps/server         Fastify 服务端（/reader3 契约、/api、书源运行时）
apps/web            Vue 3 前端
packages/source-runtime   WebView 书源运行时（jsdom + 桥）
packages/legado-source    规则型书源生成
scripts             测试与部署脚本
docs                功能对照与说明
```

## 许可

见 [LICENSE](LICENSE)。仅供个人自建使用，请遵守内容来源的授权与当地法律。
