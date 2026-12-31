---
layout: post
title: 关于本站
---

## 关于本站

本站是 Firedre 的示例站点。Firedre 是一个运行在 Cloudflare 上的动态博客系统，基于 Astro 7（SSR）与 Svelte 5，数据存于 D1、文件存于 R2，自带后台管理。文章、动态、相册、友链与页面内容都可以在后台直接编辑。

### 技术架构

| 层 | 选型 |
| --- | --- |
| 前端 | Astro 7（SSR）+ Svelte 5 |
| 托管 | Cloudflare Pages（Workers SSR） |
| 数据库 | Cloudflare D1 |
| 对象存储 | Cloudflare R2 |
| 会话 | HMAC 签名 Cookie |
| 认证 | bcrypt 密码哈希 + 登录限流 |
| 样式 | Tailwind CSS 4 |

### 主要功能

- 内容存储：文章、动态、相册、友链、公告与站点设置存于 D1，封面与相册图片存于 R2
- 后台管理：`/admin/` 管理文章、相册、友链、公告、动态、关于页与站点设置
- 保存生效：后台保存后通过配置版本号使前台缓存失效，无需重新构建
- 本地开发：内置 `cf-dev-shim`，首次启动自动创建本地 D1 / R2 并应用迁移

### 相关链接

- 项目站点：<https://firedre.994613.xyz>
- 开源地址：<https://github.com/jeio258/Firedre>

### 致谢

视觉风格与部分组件参考了以下开源项目：

- [Firefly](https://github.com/CuteLeaf/Firefly)
- [Fuwari](https://github.com/saicaca/fuwari)
