# 发布说明

## 6.19.0

### 字体与渲染
- 字体栈改为微软雅黑优先（`Microsoft YaHei` → `Microsoft YaHei UI` → 苹方 → Noto CJK），修正 Windows 下文字发虚
- `FontSetup` 去掉重复字体栈，统一由 `--font-sans` 控制
- 半透明文字改为不透明等效色（`--content-meta`、`text-50` 等），字号对齐到 125% 缩放下为整数的值
- 停用 `.onload-animation` 入场动画；导航移除常驻 `will-change`；横幅阴影收敛

### 功能修复
- 站点统计「总字数」改用 D1 `SUM(words)` 聚合（原用摘要估算，通用化后显示 0）
- 后台仪表盘复用同一字数聚合，删除重复 SQL
- 导入 Markdown 时自动补全缺失的 `title`（正文 H1 或文件名）与 `date`（当天）
- 导航「登录 / 注册」改为服务端直出，消除水合前的空白闪烁

### 文档
- 重写 README、关于页与默认文章，去除过时与主观表述

### 部署
- 新增 EdgeOne 部署分支 `deploy/edgeone`：`@edgeone/astro` 适配器 + D1 HTTP / R2 S3 适配层
