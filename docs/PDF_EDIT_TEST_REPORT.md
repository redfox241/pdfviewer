# PDF 编辑功能测试验收报告

> 对应方案：`docs/PDF_EDIT_DESIGN.md`、`docs/PDF_EDIT_TEST_PLAN.md` · 日期：2026-12-15

## 1. 验收环境

| 项 | 值 |
|----|----|
| 主机 | macOS（darwin，arm64 构建 + amd64 交叉构建） |
| Node / npm | Node v26.12.0 |
| 前端测试 | Vitest 3.2.7 |
| Go | 见 `go version`；Go testing + `-race` |
| 桌面构建 | Wails CLI v2.17.1，`make mac` |
| UI 冒烟 | 临时静态托管 `frontend/dist` + mock Wails 绑定 + `agent-browser`（Chromium），未提交到仓库 |

## 2. 执行结果汇总

| 阶段 | 命令 | 结果 |
|------|------|------|
| 前端全量测试 | `cd frontend && npm test` | **13 个测试文件 / 121 个用例全部通过**（含 `mupdf-ops.test.ts` 16 个、`textfont.test.ts` 4 个、`sourceText.test.ts` 5 个、`sourceTextCore.test.ts` 2 个用例） |
| 前端类型检查与构建 | `cd frontend && npm run build`（含 `tsc --noEmit` + Vite） | **通过** |
| Go 全量测试 | `go test ./...` | **全部包通过** |
| Go 竞态测试 | `go test -race ./internal/signature ./internal/printstage` | **通过** |
| 桌面应用构建 | `make mac` | **通过**：`pdfviewer-1.1.0-macos-arm64.zip`、`pdfviewer-1.1.0-macos-amd64.zip` |
| UI 冒烟（mock 后端） | 临时 Harness + agent-browser | **通过**：进入/退出编辑、添加文字并双击编辑、创建白块/图片/签名、旋转页与对象联动、删除页/空白页/撤销、插入外部 PDF（含非法范围校验）、提取所选页、保存副本（含新标签打开与 dirty 清理）、未保存关闭守卫（取消/放弃）；**新增「改原文」端到端**：MuPDF Worker 提取 test.pdf 首页 57 行、点击标题行进入替换编辑、保存产物经 MuPDF/pdf-lib 复核原题 `Attention Is All You Need` 已真正删除、新文字存在且位置接近原行；全程无 `app log` 错误 |

### 自动化用例覆盖（对应测试方案 ID）

- **L1 纯逻辑**：C-01~C-07、P-01~P-08（纯操作与不可变性部分）、H-01/H-05、T-01~T-05 全部通过；另有 `selectPageIds`（F-14）与 `History`（上限/重做分支清除）测试通过。
- **L2 导出集成**：E-01~E-26 自动化通过（E-13 组合场景、E-19 标注按 sourceIndex 映射到重排/复制页、E-20 复制页便签附录唯一性、E-21 加密夹具拒绝、E-24 进度阶段顺序、E-25 60 页冒烟、E-26 打印回归）。E-09 仅校验图片 XObject 与透明 PNG 嵌入成功，未做像素级 alpha 通道比对。
- **L3 流程编排**：F-02~F-09、F-10（警告文案）、F-11/F-12 的守卫决策逻辑通过；F-03 保存顺序/默认文件名/打开新文件、F-04 叠加标注参数、F-05 取消、F-06 保存面板取消、F-07 失败清理、F-08 提取不改 dirty、F-09 外部源保护路径均通过。
- **L4 Go 后端**：G-01~G-27 对应测试全部通过（`app_edit_test.go`、`internal/signature/store_test.go`），包含 `/edit/stage` 校验、`SaveEditedPDF` 原文件/非规范路径/符号链接/外部源保护、临时 token、`PickImage`、签名库输入校验/上限/路径穿越/损坏索引/并发 `-race`。
- **L6 构建**：`npm run build`、`go test ./...`、`make mac` 通过。

## 3. 开发过程中未通过用例及原因分析（均已修复）

| 失败用例 | 现象 | 根因 | 处理 |
|----------|------|------|------|
| editcore 几何断言（rect 旋转、objectMatrix、命中测试） | 浮点误差或期望值符号/坐标写错 | 测试期望未按 y-down canonical 约定手算；命中测试点选在旋转后包围盒外 | 改用 `toBeCloseTo` 并修正测试坐标；实现本身经手算核对正确 |
| editcore 拖拽钳制断言 | 期望 x=0，实际 0.05 | 测试传入的归一化位移不足，未触发边界 | 修正位移输入 |
| editcore 复制页 id 顺序 | 复制 id 分配为倒序 | 实现从后向前遍历插入并分配 id | 改为正序遍历，保证 p1→copy1、p3→copy2 顺序稳定 |
| textlayout 英文/混排折行断言 | 期望换行数与给定 measure 不一致 | 测试 measure 下 "hello world" 未超 maxWidth；中文+英文行宽可容纳整行 | 按实际宽度模型修正 maxWidth/期望 |
| editpdf 白块操作符断言 | 内容流无 `" re"` | pdf-lib 矩形使用 `m/l/h/f` 路径操作符而非 `re` | 改为断言填充色 `1 1 1 rg` 与填充操作符 |
| editpdf 对象层序断言 | `BT` 位置判断失败 | 原文自带 `BT`，取到的是原页文本而非插入文本 | 改为比较白块填充色位置与 `NotoSansSC` 文本操作位置 |
| editpdf 标注颜色映射断言 | 颜色字符串不匹配 | pdf-lib 浮点输出为 `0.44999999999999996`；且原断言 `toContain("rg")` 被原页文本误判为通过（测试本身过弱） | 改用红色高亮并匹配 `1 0.449999` 精确特征，确认仅映射到重排/复制的原页 |
| Go `TestSaveEditedPDFProtectsSources` | `filepath.Rel(".", abs)` 报错 | macOS 临时目录 `/var` 与工作目录 `/Users` 跨卷无法求相对路径 | 改用 `dir/./sub/../book.pdf` 非规范路径覆盖同路径归一化场景 |
| Go 竞态命令 | 首次 `go test` 报 matched no packages | 同一 shell 命令内先 `cd frontend`，后续 `go test ./...` 在 frontend 目录执行 | 在仓库根目录重新执行并通过，非代码问题 |
| UI 冒烟首次 `#edit-save` 点击后短时间未看到弹窗 | 700ms 内未出现选项弹窗 | 此前执行过页面结构操作，保存前会异步检测原 PDF 的书签/链接/表单/附件，检测耗时超过等待窗口 | 等待后弹窗正常出现；保存全流程通过，非功能缺陷（后续可考虑把检测提前到进入编辑时预取以降低点击延迟） |

> 最终状态：不存在仍失败的自动化用例。

## 4. 未执行/未完全覆盖的测试方案用例及原因

以下项属于 L5 手工验收或受当前环境限制，**未在本机完成实机验收**，不计为“通过”：

| 用例范围 | 状态 | 原因与风险 | 建议 |
|----------|------|------------|------|
| M-01、M-02、M-10~M-16、M-20、M-22、M-23、M-25、M-30、M-31、M-35 的核心流程 | 部分通过（浏览器 mock 冒烟） | 仅验证了 DOM/JS 流程与 mock 后端；未验证真实 Wails 窗口交互与系统原生对话框 | 发布前在真实桌面应用上按清单走一遍 |
| 真实鼠标/触控板拖动、8 手柄缩放、旋转手柄、文本编辑光标细节（M-20、M-24、M-26） | 未执行 | 合成 PointerEvent 不能完全替代真实指针捕获与设备手势；几何计算已由单测覆盖 | 在 macOS / Windows 实机手测 |
| 系统预览 / Edge / Chrome 打开导出文件的跨阅读器保真度（M-40） | 未执行 | 当前环境未做多阅读器人工比对；PDF 结构与文本抽取由 L2 校验 | 发布前人工打开核对中文、旋转、图片、签名、白块 |
| 高级结构检测与保留提示（M-34）、真实加密 PDF 进入编辑（M-03） | 部分自动化 | 加密拒绝逻辑由最小加密夹具 + `friendlyEditError` 单测覆盖；真实含大纲/链接/表单/附件 PDF 的检测路径未做自动化/实机验证 | 准备样本人工验证提示文案与保留行为 |
| 大文件（>500 页或 >100MB）真实 UI 体验（M-04、M-37） | 部分自动化 | 阈值判断单测通过；60 页导出冒烟通过；未构造 100MB 级真实文件验证内存与进度取消 | 用 500+ 页文档实测保存/取消与内存占用 |
| 签名板真实手写质量与重启后签名库复用（M-25） | 部分通过 | Go 签名库持久化/校验/并发单测通过；浏览器冒烟验证了绘制并插入；真实重启应用后复用未在实机点击验证 | 实机保存签名→重启→插入 |
| Windows 全部手工项（M-42）及 `make win` 构建 | 未执行 | 当前为 macOS 环境，无 Windows 测试机 | 在 Windows 10/11 实机执行并记录；如无法执行，发布说明需注明 |
| 未保存退出应用守卫（M-35 退出分支） | 部分自动化 | 退出守卫逻辑由 `resolveUnsavedGuard` 单测覆盖；真实 Wails `before-close` 事件闭环未在桌面端实机验证（浏览器 mock 只验证了关闭标签） | 实机测试退出应用时的保存/放弃/取消 |
| 保存/提取进度取消、原生保存面板取消（M-33） | 逻辑已测，UI 未实测 | `editflow.test.ts` 覆盖取消路径；浏览器 mock 无法调起真实系统保存面板与取消按钮交互 | 实机验证取消后编辑状态保留与暂存清理 |

## 4.1 增量验收：MuPDF.js 原文字编辑（2026-12-16）

| 项 | 结果 |
|----|------|
| `mupdf-ops.test.ts`（13 用例） | **通过**：原文字行文本/字号/颜色/bbox 提取；MuPDF 颜色转 RGBA/灰度/CMYK hex；旋转页显示坐标与方向角；真正 redaction 只删目标行保留其它文字与元数据；旋转页 redaction 保留 `/Rotate`；多页多区域一次 redaction；保留图片 XObject 与矢量图形；重排/提取模式下 redaction 与替换文字映射正确；加密 PDF 报可读错误；`generateEditPDF` 替换后旧文字从 MuPDF 与 pdf.js 抽取中均消失、新文字存在；清空文字时仅删除；旋转页替换正确 |
| `sourceText.test.ts`（4 用例） | **通过**：raw 显示坐标 → canonical 坐标的 0/90/180/270 往返一致；方向角随固有旋转换算并 round-trip；空页返回空列表 |
| `sourceTextCore.test.ts`（2 用例） | **通过**：Worker core 按 URL 缓存文档、提取原文字行；fetch 404 返回可读错误 |
| 构建 | `npm run build` 通过，Vite 以 `worker.format: "es"` 输出 `mupdf-wasm-*.wasm`（约 10MB）、`sourceText.worker`、`sourceTextCore`、`mupdf-ops` 动态 chunk |
| 浏览器端到端（mock 后端） | 通过：`sourceText.worker` 动态加载 MuPDF WASM 并提取原文字行；点击原文行创建带 `replaceOriginal` 的替换文字并自动进入编辑；预览出现删除遮罩；保存时 `edit.worker` 动态加载 `mupdf-ops` 完成 redaction 再交由 pdf-lib 输出；下载的阶段性 PDF 经独立 MuPDF/pdf-lib 脚本复核：原题消失、替换文字位于原位置附近、页数与页面旋转不变 |
| 已知限制 | 替换字体固定为 NotoSansSC（可能与原字体/字重不同）；仅支持有文字层的 PDF（扫描件需 OCR）；复制页共享源页 redaction，只对含替换对象的逻辑副本绘制新文字；同一行被拆成多个 text run 时按 MuPDF 行聚合处理 |

## 4.2 增量验收：替换文字字体匹配与基线对齐（2026-12-16）

- **问题**：此前所有替换文字固定用 `NotoSansSC-Regular`，与原 PDF 的衬线/等宽/粗斜体不一致，且顶部对齐导致基线有轻微偏移。
- **处理**：
  - MuPDF 行提取新增字体特征（`isSerif`/`isMono`/`isBold`/`isItalic`）与首字基线 origin；转换为 canonical 坐标后保存。
  - 自动字体匹配：衬线→Times、等宽→Courier、无衬线→Helvetica 及对应粗/斜体组合（pdf-lib 内置 StandardFonts，不增加包体）；含中文/非 WinAnsi 自动回退 NotoSansSC。
  - 编辑属性条新增字体/样式下拉，可手动选择 Noto Sans SC / Times / Helvetica / Courier 与常规/粗体/斜体/粗斜体；CSS 预览与 canvas 度量按同字体族/字重/样式计算。
  - 替换对象初始位置按原字形基线 origin 对齐（非旋转横排文字），减少纵向偏移。
- **验证**：新增 `textfont.test.ts`（4 用例）覆盖 WinAnsi 判断、字体回退、StandardFonts 映射、CSS/测量描述；扩展 `mupdf-ops.test.ts` 覆盖 Times 粗斜体/Courier 字体特征、基线提取、纯英文 Times-Bold 替换不请求 Noto 字体、含中文自动回退 Noto；`sourceText.test.ts` 覆盖基线坐标 round-trip；全部 121 个前端用例通过。`test.pdf` 标题原字体为 serif/bold，实测识别为 Times-Bold 匹配。

## 5. 验收结论

- **代码实现**：设计方案中的页面操作、内容对象、签名库、保存/提取流程、路径保护、大文件与加密提示、未保存守卫、撤销重做均已落地。
- **自动化验收**：前端 121 个用例、Go 全量测试（含新增签名库与编辑后端测试）、竞态测试、前端构建、`make mac` 桌面应用构建全部通过；无残留失败用例。
- **手工验收**：浏览器 mock 冒烟验证了主要交互链路；**真实 macOS/Windows 实机手工项（原生对话框、真实指针手势、多阅读器保真、大文件、Windows 专项、退出应用守卫）尚未执行**，建议按第 4 节在发布前补齐。
