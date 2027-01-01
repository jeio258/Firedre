---
layout: post
title: 关于本站
---

## 关于本站

本站是 Firedre 的示例站点。Firedre 是一个部署在 EdgeOne Makers 上的动态博客系统，基于 Astro 7（SSR）与 Svelte 5，数据存于 Cloudflare D1、文件存于 Cloudflare R2，自带后台管理。文章、动态、相册、友链与页面内容都可以在后台直接编辑。

### 技术架构

| 层 | 选型 |
| --- | --- |
| 前端 | Astro 7（SSR）+ Svelte 5 |
| 托管 | EdgeOne Makers（`@edgeone/astro`，SSR） |
| 数据库 | Cloudflare D1（通过 HTTP API 访问） |
| 对象存储 | Cloudflare R2（通过 S3 兼容接口访问） |
| 会话 | HMAC 签名 Cookie |
| 认证 | bcrypt 密码哈希 + 登录限流 |
| 样式 | Tailwind CSS 4 |

### 主要功能

- 内容存储：文章、动态、相册、友链、公告与站点设置存于 D1，封面与相册图片存于 R2
- 后台管理：`/admin/` 管理文章、相册、友链、公告、动态、关于页与站点设置
- 保存生效：后台保存后通过配置版本号使前台缓存失效，无需重新构建
- 本地开发：在 `.dev.vars` 配置 D1 HTTP 与 R2 S3 凭据后运行 `pnpm dev`，直接访问远程 D1 / R2
- 初始数据：空库首次访问自动建表并播种默认文章与关于页；不预置用户，首个管理员在 `/register/` 初始化

### 相关链接

- 项目站点：<https://firedre.994613.xyz>
- 开源地址：<https://github.com/jeio258/Firedre>

### 致谢

视觉风格与部分组件参考了以下开源项目：

- [Firefly](https://github.com/CuteLeaf/Firefly)
- [Fuwari](https://github.com/saicaca/fuwari)
