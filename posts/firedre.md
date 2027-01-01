---
title: Firedre：部署在 EdgeOne Makers 上的动态博客系统
date: 2026-08-31T00:00:00+08:00
cover: https://tc.alcy.cc/tc/20260429/0c0f723777b9c6cf7fd2baa16fa5f111.webp
summary: Firedre 是部署在 EdgeOne Makers 上的动态博客系统，使用 Astro 7 SSR，数据存于 Cloudflare D1、文件存于 R2，支持后台管理，内容保存后立即生效。
categories:
  - 技术
tags:
  - Astro
  - EdgeOne
  - Cloudflare
  - 博客
  - 部署
slug: firedre
---

## 项目概述

Firedre 是一个部署在 EdgeOne Makers 上的动态博客系统。内容与配置存储在 Cloudflare D1 / R2，服务端通过 HTTP / S3 适配层读写；通过 `/admin/` 后台管理文章、友链、动态、公告、关于页、相册与站点设置，保存后前台立即生效，不需要重新构建和部署。

- 在线预览：https://firedre.994613.xyz/
- 开源地址：https://github.com/jeio258/Firedre
- 上游主题文档（参考）：https://docs-firefly.cuteleaf.cn

## 技术架构

```
浏览器 ── EdgeOne Makers（@edgeone/astro SSR，Astro 7 + Svelte 5）
              │
              ├── D1（HTTP API）：文章 / 站点设置 / 公告 / 动态 / 友链 / 链接 / 用户
              ├── R2（S3 API）  ：文章 Markdown、图片上传、相册、关于页
              └── 环境变量      ：CF_ACCOUNT_ID / D1_DATABASE_ID / CF_API_TOKEN / S3_* / SESSION_SECRET
```

- 渲染：Astro 7 SSR 运行在 EdgeOne Makers，通过 `src/lib/eo-env.ts` 适配 `env.DB`（D1 HTTP API）与 `env.BUCKET`（R2 S3 接口）
- 缓存：`caches.default` 映射为进程内缓存，配置版本号参与 HTML 缓存 key
- 会话：HMAC 签名 Cookie（HttpOnly / SameSite=Lax），管理员 4 小时、普通用户 30 天；登录失败按 IP 限流
- 类型：前台 Astro / Svelte 与服务端业务层均为 TypeScript
- 后台：Svelte 5 单页应用，面板切换不刷新页面

## 功能一览

### 后台管理（/admin/）

登录后进入管理后台，各模块如下：

| 模块 | 说明 |
| --- | --- |
| 仪表盘 | 文章、动态、友链、标签与字数统计 |
| 文章管理 | 列表 / 新建 / 编辑 / 删除；EasyMDE 编辑器；支持置顶、草稿、分类、标签、系列、访问密码 |
| 友链管理 | 友链增删改（名称 / 头像 / 地址 / 描述 / 标签 / 权重 / 启用） |
| 链接管理 | 导航栏、页脚、个人资料、打赏四类站点链接 |
| 动态管理 | 短内容发布 |
| 公告管理 | 全站公告编辑 |
| 关于页 | Markdown 编辑 |
| 相册管理 | 相册增删改与照片上传，本地图床 / WebDAV 两种数据源，支持相册密码 |
| 站点设置 | 按站点、外观、功能、页面、扩展分类组织，修改后「保存全部」生效 |

公告、动态、友链、相册各有独立编辑器。

### 前台页面

首页（列表 / 网格 / 瀑布流布局）、文章页、归档、分类、标签、系列、搜索、关于页、友链、留言板、动态、相册、书签导航、哔哩哔哩、番组计划、MyAnimeList、VNDB、打赏页，以及 RSS、Sitemap、robots.txt。

### 前台功能

音乐播放器、樱花飘落、波浪动画、KaTeX 公式、Mermaid 图表、文章访问密码、Fancybox 图片预览、GitHub 卡片、代码分组、首页打字机效果。

## 部署指南

### 本地开发

在根目录创建 `.dev.vars`，填入以下变量（其余会话与邮件配置参考 `.dev.vars.example`）：

| 变量 | 用途 |
| --- | --- |
| `CF_ACCOUNT_ID` / `D1_DATABASE_ID` / `CF_API_TOKEN` | 访问 Cloudflare D1 HTTP API |
| `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` / `S3_ACCESS_KEY_SECRET` | 通过 S3 兼容接口访问 R2 |
| `S3_BUCKET` | R2 桶名（可选，默认 `firedre-blog`） |
| `SESSION_SECRET` | 会话签名密钥（≥32 字符强随机） |

```bash
pnpm install
pnpm dev            # http://localhost:4321
```

本地直接连接远程 D1 与 R2，不使用本地 SQLite 模拟。空库首次访问会自动应用基线迁移并播种默认文章与关于页；数据库没有任何用户时，打开 `/register/` 会进入初始化模式，创建的第一个账号为管理员。

### 部署到 EdgeOne Makers

当前 EdgeOne 部署分支为 `deploy/edgeone`（`master` 为原 Cloudflare Pages 分支）。先在 Cloudflare 创建资源：

| 资源 | 用途 |
| --- | --- |
| D1 `firedre-blog` | 数据库（HTTP API 访问） |
| R2 `firedre-blog` | 文件存储（S3 兼容接口访问） |

```bash
npx wrangler d1 create firedre-blog
npx wrangler r2 bucket create firedre-blog
pnpm d1:migrate     # 可选：远程迁移；空库首次访问也会自动建表
```

在 EdgeOne Makers 控制台通过 Git 集成导入仓库并配置：

| 项 | 值 |
| --- | --- |
| 分支 | `deploy/edgeone` |
| Build command | `pnpm install && pnpm build` |
| Build output directory | `.edgeone` |

在项目环境变量中设置 `CF_ACCOUNT_ID`、`D1_DATABASE_ID`、`CF_API_TOKEN`、`S3_ENDPOINT`、`S3_ACCESS_KEY_ID`、`S3_ACCESS_KEY_SECRET`、`S3_BUCKET`、`SESSION_SECRET`（强随机，≥32 字符），并按需设置邮件相关变量。构建产物由 `@edgeone/astro` 与 `scripts/eo-postbuild.mjs` 生成在 `.edgeone/`。

## 说明

- 仓库不包含真实凭据，密钥通过 EdgeOne Makers 项目环境变量设置
- 配置版本号保存在 D1，保存配置后前台缓存随之失效
- 前台主题的配置说明可参考 [Firefly 文档](https://docs-firefly.cuteleaf.cn/)
