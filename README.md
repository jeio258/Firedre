# Firedre

部署在 EdgeOne Makers 上的动态博客系统：Astro 7（SSR）+ Svelte 5，数据存于 Cloudflare D1，文件存于 Cloudflare R2，自带后台管理。内容与配置在后台修改后保存即生效，无需重新构建仓库。

当前分支 `deploy/edgeone` 为 EdgeOne Makers 部署分支；`master` 分支仍对应原 Cloudflare Pages 部署形态。

- 在线地址：<https://firedre.994613.xyz>
- 开源地址：<https://github.com/jeio258/Firedre>

## 技术栈

| 层 | 选型 |
| --- | --- |
| 前端 | Astro 7（SSR）+ Svelte 5 |
| 托管 | EdgeOne Makers（`@edgeone/astro` 适配器，SSR） |
| 数据库 | Cloudflare D1（通过 HTTP API 访问） |
| 对象存储 | Cloudflare R2（通过 S3 兼容接口访问；文章 Markdown、封面、相册、关于页） |
| 会话 | HMAC 签名 Cookie（管理员 4 小时，普通用户 30 天） |
| 认证 | bcrypt 密码哈希、登录限流（D1 计数） |
| 样式 | Tailwind CSS 4 |

## 本地开发

先安装依赖，再在根目录创建 `.dev.vars`（可参考 `.dev.vars.example`）：

```bash
pnpm install
```

`.dev.vars` 至少配置：

| 变量 | 说明 |
| --- | --- |
| `CF_ACCOUNT_ID` | Cloudflare 账户 ID，用于 D1 HTTP API |
| `D1_DATABASE_ID` | D1 数据库 ID |
| `CF_API_TOKEN` | 具有 D1 查询权限的 Cloudflare API Token |
| `S3_ENDPOINT` | R2 S3 端点（`https://<account_id>.r2.cloudflarestorage.com`） |
| `S3_ACCESS_KEY_ID` / `S3_ACCESS_KEY_SECRET` | R2 S3 API 的 Access Key / Secret Key |
| `S3_BUCKET` | R2 桶名（可选，默认 `firedre-blog`） |
| `S3_REGION` | S3 区域（可选，默认 `auto`） |
| `SESSION_SECRET` | 会话签名密钥（≥32 字符强随机） |

然后启动开发服务器：

```bash
pnpm dev      # http://localhost:4321
```

- 本地与线上都通过 `src/lib/eo-env.ts` 把 `env.DB` / `env.BUCKET` 映射到远程 D1 HTTP API 与 R2 S3 接口，不再使用本地 SQLite 模拟 D1；`caches.default` 映射为进程内缓存。
- 空数据库首次访问会自动应用基线迁移，并在文章表为空时播种默认文章；R2 中没有关于页时会写入默认关于页。
- 不预置用户。首个管理员在 `/register/` 初始化（数据库无用户时该页面进入初始化模式）。

质量检查：

```bash
pnpm check      # astro/svelte 类型检查 + 配置检查 + 单元测试 + tsc
pnpm test       # vitest
pnpm build      # 生产构建并执行 EdgeOne 收尾脚本，输出 .edgeone/
```

## 环境变量

除上文的 `CF_ACCOUNT_ID`、`D1_DATABASE_ID`、`CF_API_TOKEN`、`S3_*` 与 `SESSION_SECRET` 外，常用可选变量：

| 变量 | 说明 |
| --- | --- |
| `USER_SESSION_SECRET` | 普通用户会话签名密钥（未设置时回退会话密钥体系，生产建议单独配置） |
| `MAIL_PROVIDER` / `SMTP_*` / `BREVO_API_KEY` | 邮件通道（可选，用于注册验证、找回密码） |
| `WEBDAV_PASSWORD` | 相册 WebDAV 源密码（可选） |

不需要 KV：HTML 缓存使用进程内缓存，会话为自有 HMAC Cookie。EdgeOne 侧通过环境变量提供凭据，不绑定 Cloudflare `DB` / `BUCKET`。

## 部署

### 云端资源

```bash
npx wrangler d1 create firedre-blog     # database_id 用于 D1_DATABASE_ID
npx wrangler r2 bucket create firedre-blog
```

如需手动执行远程迁移（也可依靠空库首次访问自动建表）：

```bash
pnpm d1:migrate
```

R2 的 S3 访问凭据在 Cloudflare Dashboard → R2 → 管理 R2 API 令牌 中创建。

### EdgeOne Makers（Git 集成）

在 EdgeOne Makers 控制台导入本仓库并选择分支，配置：

| 项 | 值 |
| --- | --- |
| 分支 | `deploy/edgeone` |
| Build command | `pnpm install && pnpm build` |
| Build output directory | `.edgeone` |

在项目环境变量中配置 `CF_ACCOUNT_ID`、`D1_DATABASE_ID`、`CF_API_TOKEN`、`S3_*`、`SESSION_SECRET`（及可选邮件变量）。

`pnpm build` 执行 `astro build` 后运行 `scripts/eo-postbuild.mjs`，将 pnpm 外部依赖复制进 `.edgeone` 产物；适配器为 `astro.config.mjs` 中的 `@edgeone/astro`。

### 初始化管理员

部署完成后打开 `/register/`，若数据库没有任何用户，该页面进入初始化模式，创建的第一个账号为管理员（`users.role = 'admin'`）。

## 后台

| 模块 | 说明 |
| --- | --- |
| 仪表盘 | 文章、动态、友链、标签、字数统计 |
| 文章管理 | 列表 / 新建 / 编辑 / 删除；EasyMDE 编辑器；支持置顶、草稿、分类、标签、系列、访问密码 |
| 友链 / 链接 / 公告 / 动态 | 对应内容管理 |
| 关于页 | 在线编辑 Markdown（存 R2 `about/index.md`） |
| 相册管理 | 相册增删改、照片上传，本地图床 / WebDAV 两种数据源，支持相册密码 |
| 站点设置 | 按站点、外观、功能、页面、扩展分类组织，修改后「保存全部」统一生效 |

配置生效方式：保存写入 D1 并递增配置版本号，前台 HTML 缓存 key 含版本号，刷新即取到新配置。

## 数据表

`migrations/0001_init.sql` 为当前基线，包含 21 张表（空库首次访问会自动应用）：

| 分组 | 表 |
| --- | --- |
| 内容 | `posts`、`post_taxonomy`、`site_settings`、`notice_board`、`dynamics`、`friends`、`site_links`、`comments`、`post_likes` |
| 相册 | `albums`、`album_photos`、`album_passwords`、`album_webdav` |
| 用户与权限 | `users`、`user_emails`、`user_permissions`、`permission_requests`、`email_verifications`、`oauth_accounts` |
| 运维 | `rate_limits`、`mail_log` |

## 项目结构

```
src/pages/              页面路由（含 /admin/* 后台、/api/* 接口）
src/components/         前台组件（admin 后台、layout 布局、widget 侧栏、features 功能）
src/layouts/            页面布局
src/utils/              前端工具函数
src/lib/                EdgeOne 运行时适配（eo-env.ts：D1 HTTP / R2 S3 / 内存缓存）、后台保存等基础设施
server/                 业务层（posts / gallery / settings / auth / about / admin）
shared/                 前后端共享配置与工具
scripts/                构建收尾脚本（eo-postbuild.mjs）
migrations/             D1 迁移
types/                  全局类型
tests/                  单元测试、e2e 与门禁
```

## 上游说明

视觉风格与部分组件参考了 Firefly 与 Fuwari 两个开源项目；内容层、数据层与部署形态为本项目自己的实现，与上游没有从属或跟随关系。

- Firefly：<https://github.com/CuteLeaf/Firefly>
- Fuwari：<https://github.com/saicaca/fuwari>
