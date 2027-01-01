# tests/e2e 说明

共享库 `lib.mjs`（launchBrowser / login / startPreview / check / runSuites 等）被本目录所有入口及 `tests/content/posts-format.test.ts` 引用。
`pnpm check` / `pnpm build` 不自动执行本目录脚本，门禁性质的脚本由手动或 CI 触发。

## 入口

- `run.mjs`：唯一入口，按套件批量执行子入口。
  用法 `node tests/e2e/run.mjs <smoke|visual|audit|baseline> [base]`
- `smoke.mjs`：SSR 渲染冒烟 + 后台写入往返（文章新建/删除 CRUD / 设置保存 / EasyMDE 编辑器样式）+ 软导航监听器不变式 + 显示设置面板矩阵。
  用法 `node tests/e2e/smoke.mjs [base] [--update]`；不传 base 时各子套件自行拉起预览（render-smoke 固定 4375，其余用 `startPreview`）。`--update` 重写 `panel-baseline.json`。
- `visual.mjs`：首屏几何 + 全页像素哈希 + 计算样式指纹 + 截图像素级对比度采样。
  用法 `node tests/e2e/visual.mjs [base] [outJson] [--baseline]`；缺省 base 分别为 9001 / 8945 / 4321。`--baseline` 写入几何/像素/样式基线。
- `audit.mjs`：前台移动/桌面交互与可访问性、后台视觉/UX/IA、全功能页面/API 正负用例、全站只读采样。
  用法 `node tests/e2e/audit.mjs [base] [outJson] [--suite=settings]`；缺省 base 分别为 8973 / 9023 / 8941，live-audit 自行起预览（4395）。`--suite=settings` 通过顶部 `.catbar .catbtn` 切换设置分类并枚举各 `.card` 分组的 `.gkey`，分类或分组数量为 0 时失败。
- `baseline.mjs`：biome 存量诊断冻结、@ts-nocheck/as any/!important 只减不增、字符串类选择器无改名残留。
  用法 `node tests/e2e/baseline.mjs [--update]`；`--update` 重写 `biome-baseline.txt`。

## 基线数据（位于本目录，路径与 cwd 无关）

- `panel-baseline.json`：显示设置面板交互矩阵
- `visual-baseline.json` / `visual-pixels.json`：几何与像素哈希
- `style-snapshot.json`：计算样式指纹
- `biome-baseline.txt`：biome 诊断冻结清单

## package.json 快捷入口

`qa:smoke` / `qa:visual` / `qa:audit` / `qa:baseline` 均指向 `run.mjs <suite>`；`qa:stale` 指向 `baseline.mjs`。
