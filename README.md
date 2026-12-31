# Firedre

运行在 Cloudflare 上的动态博客系统：Astro 7（SSR）+ Svelte 5，数据存 D1，文件存 R2，自带后台管理。内容与配置在后台修改后保存即生效，无需重新构建仓库。

- 在线地址：<https://firedre.994613.xyz>
- 开源地址：<https://github.com/jeio258/Firedre>

## 技术栈

| 层 | 选型 |
| --- | --- |
| 前端 | Astro 7（SSR）+ Svelte 5 |
| 托管 | Cloudflare Pages（Workers SSR） |
| 数据库 | Cloudflare D1 |
| 对象存储 | Cloudflare R2（文章 Markdown、封面、相册、关于页） |
| 会话 | HMAC 签名 Cookie（管理员 4 小时，普通用户 30 天） |
| 认证 | bcrypt 密码哈希、登录限流（D1 计数） |
| 样式 | Tailwind CSS 4 |

## 本地开发

```bash
pnpm install
pnpm dev      # http://localhost:4321
```

- 首次启动由 `cf-dev-shim` 自动创建本地 D1（`.wrangler/local-state/local-d1.sqlite`）并按序应用 `migrations/*.sql`；本地 R2 模拟为文件系统目录。
- 不预置文章或管理员数据。首个管理员在 `/register/` 初始化（数据库无用户时该页面进入初始化模式）。

质量检查：

```bash
pnpm check      # astro/svelte 类型检查 + 配置检查 + 单元测试 + tsc
pnpm test       # vitest
pnpm build      # 生产构建，输出 dist/
```

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `SESSION_SECRET` | 会话签名密钥（必需，强随机，≥32 字符） |
| `MAIL_PROVIDER` / `SMTP_*` / `BREVO_API_KEY` | 邮件通道（可选，用于注册验证、找回密码） |
| `WEBDAV_PASSWORD` | 相册 WebDAV 源密码（可选） |

不需要 KV：页面 HTML 缓存使用 `caches.default`，会话为自有 Cookie。绑定只需要 `DB`（D1）与 `BUCKET`（R2）。

## 部署

### 云端资源

```bash
npx wrangler d1 create firedre-blog     # 返回的 database_id 填入 wrangler.toml
npx wrangler r2 bucket create firedre-blog
```

### 方式一：Git 集成

Cloudflare Dashboard → Workers & Pages → Create → Connect to Git，选择本仓库，然后在项目设置里配置：

| 项 | 值 |
| --- | --- |
| Production branch | `master` |
| Build command | `pnpm install && pnpm build` |
| Build output directory | `dist` |
| Root directory | `/` |

构建命令在 Dashboard 项目级配置，`wrangler.toml` 只声明 `pages_build_output_dir` 与绑定。之后在 Bindings 绑定 `DB`（D1）与 `BUCKET`（R2），在 Environment variables 添加 `SESSION_SECRET` 等变量，并对远程库应用迁移：

```bash
pnpm d1:migrate
```

### 方式二：Wrangler 直传

```bash
pnpm build
pnpm deploy
```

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

`migrations/0001_init.sql` 为当前唯一基线，包含 21 张表：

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
src/lib/                本地开发垫片、后台保存等基础设施
server/                 业务层（posts / gallery / settings / auth / about / admin）
shared/                 前后端共享配置与工具
migrations/             D1 迁移
types/                  全局类型
tests/                  单元测试、e2e 与门禁
```

## 上游说明

视觉风格与部分组件参考了 Firefly 与 Fuwari 两个开源项目；内容层、数据层与部署形态为本项目自己的实现，与上游没有从属或跟随关系。

- Firefly：<https://github.com/CuteLeaf/Firefly>
- Fuwari：<https://github.com/saicaca/fuwari>
