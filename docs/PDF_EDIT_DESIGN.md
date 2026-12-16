# PDF 编辑功能技术方案

> 状态：待评审 · 日期：2026-12-15 · 目标平台：macOS（Intel / Apple Silicon）+ Windows 10/11 x64

## 1. 目标与边界

在现有本地优先阅读器内增加「阅读 / 编辑」双模式：

- 编辑作用于**纯 PDF 内存工作副本**，原文件永不修改，保存始终另存为新 PDF。
- 页面结构操作：删除、旋转、拖拽重排、插入空白页、复制页、从外部 PDF 插入页、提取所选页另存。
- 内容叠加对象：文本框（`NotoSansSC-Regular`）、图片（JPEG/PNG，其他格式转 PNG）、视觉遮盖块（非脱敏）、手写签名（含本地签名库）。
- 页面操作与对象操作共用一套完整撤销/重做栈；编辑会话支持在阅读/编辑间切换，但崩溃不恢复。
- 编辑模式不加载、不修改 SQLite 中的标注与阅读进度；保存时可选把当前标注拍平进副本。

明确不做：改写原正文/图片排版、裁剪或改页面尺寸、真 redaction、加密 PDF 编辑、表单/书签/链接/附件编辑、对象多选/吸附/图层面板、新增字重或字体家族。

## 2. 总体架构

```text
┌──────────────────────────── 前端（WebView） ────────────────────────────┐
│ main.ts 模式路由 / 标签页 / 未保存守卫 / 工具栏适配                      │
│   ├─ 阅读模式：现有 Viewer（尽量不改）                                  │
│   └─ 编辑模式：Editor                                                    │
│        ├─ 状态：pages[] / objects[] / assets / History（快照命令）       │
│        ├─ 渲染：独立 pdf.js 文档 + 虚拟页面 + DOM 对象叠加层             │
│        └─ 交互：选择/缩放/旋转/文本编辑/缩略图拖拽/多选/签名板           │
│                                                                          │
│ edit.ts 保存/提取流程                                                    │
│   └─ edit.worker.ts ── editpdf.ts（纯函数，Vitest 可直接测）             │
│         ├─ 复用 pdf-lib + fontkit + NotoSansSC                          │
│         └─ 复用 printpdf 的标注拍平 / 文本换行 / 字体嵌入                │
└──────────────────────────────────────────────────────────────────────────┘
                 │ HTTP POST 字节（新增 /edit/stage）
                 ▼
┌──────────────────────────── Go 后端 ─────────────────────────────────────┐
│ printstage 暂存（复用） + SaveEditedPDF（原生保存面板 + 路径保护 + 原子写）│
│ PickPDFSource / PickImage（原生对话框，外部源注册临时流 token）          │
│ internal/signature：签名库本地文件存储 + 列表/保存/删除绑定              │
└──────────────────────────────────────────────────────────────────────────┘
```

核心原则：

1. **编辑视图与阅读视图解耦**。现有 `Viewer` 与单一 pdf.js 文档、标注层、文本选区强耦合，页面删改/重排后无法直接复用其页面列表。新增独立 `Editor`，复用 pdf.js 渲染能力与现有样式/缩略图交互习惯；阅读路径不回归。
2. **纯核心与 UI 分离**。坐标换算、页面列表操作、对象命中测试、PDF 生成、命名规则全部放在无 DOM 依赖的模块中，便于 Vitest 覆盖；UI 只做状态绑定与事件。
3. **导出仍在 Web Worker**做，主线程预览实时，保存/提取一次性生成 PDF 字节，沿用打印导出的进度、取消与暂存管线。

## 3. 数据模型

### 3.1 页面

```ts
interface EditPage {
  id: string;                 // 稳定 id，对象按 pageId 挂载，撤销/重排不丢
  kind: "original" | "external" | "blank";
  sourceIndex: number;        // original: 原 PDF 0-based 页索引；external: 外部 PDF 页索引
  sourceKey?: string;         // external: 外部源 id（对应 EditSource）
  rotationDelta: number;      // 用户叠加旋转，0/90/180/270，模 360
  // blank 页尺寸（PDF points）；插入空白页默认沿用相邻页尺寸，无相邻页用 A4 (595×842)
  blankWidth?: number;
  blankHeight?: number;
  // 用于渲染与保存的原始页尺寸/固有旋转缓存
  baseRotation: number;       // 源页固有 /Rotate
  baseWidth: number;          // 未旋转时 CropBox 宽（points）
  baseHeight: number;
}
```

外部 PDF 作为 `EditSource { key, docInfo, bytes?, pageSizes[] }` 缓存；编辑时抓取一次字节，Worker 导出通过临时流 URL 或传入字节获取。

### 3.2 内容对象

```ts
interface ObjectBase {
  id: string;
  pageId: string;
  // 归一化到页面 canonical 坐标系（见 3.3）的左上角与宽高，0..1
  x: number; y: number; w: number; h: number;
  rotation: number;           // 对象自身旋转角度（canonical 视图顺时针为正）
}

interface TextObject extends ObjectBase {
  kind: "text";
  text: string;
  fontSize: number;           // PDF points
  color: string;              // #RRGGBB
  align: "left" | "center" | "right";
  lineHeight: number;         // 倍率，例如 1.3
  // 高度由换行结果自动推导，始终不裁切文本；宽度由用户拖动决定
}

interface ImageObject extends ObjectBase {
  kind: "image";
  assetId: string;            // 指向 assets 中的 PNG/JPEG 字节与自然尺寸
  sourceName?: string;
}

interface SignatureObject extends ObjectBase {
  kind: "signature";
  assetId: string;            // 签名板生成的透明 PNG（同样进入 assets）
}

interface WhiteoutObject extends ObjectBase {
  kind: "whiteout";
  color: string;              // 默认 #FFFFFF
}
```

- `assets: Map<string, { bytes: Uint8Array; mime: "image/png" | "image/jpeg"; width; height }>`，不进入撤销快照，仅按 id 引用；撤销快照只保存轻量的页面与对象元数据。
- 文本对象在渲染层按当前宽度与字号自动换行、自动增高；保存时用同一换行算法（`textlayout.ts`）生成相同断行。

### 3.3 坐标系统（关键）

为避免页面固有旋转、用户旋转、对象旋转互相污染，**对象统一存放在 canonical 坐标系**：

- canonical 视图 = 页面 CropBox 未旋转、未应用 `/Rotate` 的「左上角为原点、y 向下」归一化坐标 `u ∈ [0,1]`。
- 映射到 PDF 用户空间（y 向上）：
  - `px = crop.x + ux * crop.width`
  - `py = crop.y + (1 - uy) * crop.height`
- 屏幕显示坐标 = canonical 经页面总旋转 `R = (baseRotation + rotationDelta) mod 360` 变换后的归一化坐标；复用/扩展现有 `printcore.rotatePoint` 思路，新增并单测：
  - `canonicalPointToDisplay(u, R)` / `displayPointToCanonical(d, R)`
  - `canonicalRectToDisplay(rect, R)`
  - 对象自身旋转：显示角 = 根据 `R` 调整后的角度；保存在 PDF 时由内容流矩阵处理。
- 页面旋转只改 PDF `/Rotate` 元数据并刷新显示变换，页面已有对象与像素内容一起旋转，符合直觉。
- 页面使用 pdf.js `getViewport({ scale, rotation: R })` 渲染（显式传总旋转角）。
- 绘图到 PDF 时一律画在页面**未旋转内容空间**，由 PDF 阅读器按 `/Rotate` 旋转展示；每个对象通过 `q ... cm ... Q`（pdf-lib 低层操作符）在局部坐标系内绘制，规避 `drawText` 锚点/旋转矩阵易错问题。

### 3.4 编辑会话与撤销

```ts
interface EditSnapshot {
  pages: EditPage[];
  objects: EditObject[];
}

interface EditSession {
  docInfo: DocInfo;
  pdfjsDoc: PdfDocumentProxy;      // 仅渲染背景
  sessionId: string;
  sources: Map<string, EditSource>;
  snapshot: EditSnapshot;          // 当前状态（不可变替换）
  assets: Map<string, Asset>;
  history: History;                // 复用 history.ts
  dirty: boolean;
  selectedPageIds: string[];
  selectedObjectId: string | null;
  tool: "select" | "text" | "image" | "signature" | "whiteout";
  // 视图状态：scale、zoomMode、currentPage、rotation?（不再用全局旋转，旋转落到页面）
}
```

- 每个已提交操作 = 一个 `SnapshotCommand`：捕获 `before/after` 快照，`do` 应用 `after`、`undo` 应用 `before`；`history.push` 执行 do。
- 拖拽/缩放/旋转过程中直接更新 DOM 与临时几何，`pointerup` 且有变化时才提交一次命令；文本编辑 `blur`/提交时生成一条命令。
- 删除页面时连带移除其对象；撤销快照完整恢复。
- `dirty` 在 push 后为 true，保存成功清为 false；`History` 上限沿用 100 步。

## 4. 编辑视图（Editor）

新增 `frontend/src/editor.ts`（可拆 `editor/` 目录），与 `Viewer` 平行：

- **加载**：用 `pdfjsLib.getDocument(docInfo.url)` 创建独立 loadingTask；若触发密码/加密异常，提示「暂不支持加密 PDF 的编辑」并阻止进入编辑模式。
- **页面渲染**：复用阅读器的 IntersectionObserver + 离屏任务取消模式，只渲染可见页；按 `dpr ≤ 2`、`scale ≤ 3` 限制画布；空白页绘制纯白底。缩略图栏在编辑模式下由 Editor 接管（`thumb-*` 样式复用），异步渲染当前页面列表。
- **对象叠加层**：每页一个 `div.page-edit-layer`，对象用绝对定位 DOM 表示（文字/图片/白块/签名），比 SVG 更便于文本输入与无障碍；选中对象显示 8 个缩放手柄 + 旋转手柄（独立 overlay，不随对象旋转变形）。坐标更新走 rAF，避免拖动抖动。
- **文本编辑**：选中文本框双击进入编辑；覆盖一个与对象同位置同字体的 `textarea`/`contenteditable`（使用 `@font-face` 加载 `NotoSansSC-Regular.ttf`），失焦或 Esc 提交、Ctrl/⌘+Enter 也可提交；换行使用共享 `textlayout.ts` 同一套贪心折行（中文逐字、西文按词），字号/行高与导出一致。
- **图片/签名**：通过 Native 对话框选图后，非 JPEG/PNG 用 canvas 转 PNG（处理 EXIF 方向由浏览器解码自然完成），限制单图（例如 ≤ 20 MB，超限提示）。
- **签名板**：模态 canvas 手写（Pointer Events 支持鼠标/触控板），笔迹平滑（二次贝塞尔中点法），按 bounding box 裁剪留白，3×DPR 导出透明 PNG；可「仅插入」或「保存并插入」；签名库面板列出历史签名，可插入/删除。
- **页面操作**：
  - 缩略图栏支持 Ctrl/Cmd、Shift 多选；HTML5 drag-and-drop / pointer 排序（显示插入指示线）。
  - 工具条按钮：删除页、向左/向右旋转 90°、插入空白页、复制页（插到当前选中页后）、从 PDF 插入页（范围选择弹窗）、提取所选页、撤销/重做、保存。
  - 单击背景取消选中；页面点击定位当前页；双击缩略图跳转。
- **对象交互**：
  - 选择工具下单击命中对象（按创建顺序倒序，`order` 隐式 = 数组顺序）；拖动移动、8 手柄缩放（保持最小尺寸约 12pt，按 Shift 等比可选）、旋转手柄（15° 吸附可选，不强制）。
  - 方向键微调 1pt，Shift+方向键 10pt；Delete/Backspace 删除（文本编辑态忽略）；Esc 取消选中/退出文本编辑。
  - 右键菜单：「置顶」「置底」。
  - 文本框、图片、白块、签名的通用属性条：颜色（文字/白块）、字号/对齐（文字）；图片无额外参数。
- **缩放/导航适配**：从 `main.ts` 抽出 `TabController` 轻量接口（`getPages/getCurrentPage/goToPage/zoomIn/zoomOut/fitWidth/fitPage/actualSize/getScale` 等），阅读模式委托给 `Viewer`，编辑模式委托给 `Editor`；顶部页码、缩放、翻页按钮根据当前模式路由。编辑模式下隐藏标注工具面板，禁用搜索/夜间模式入口（或忽略快捷键），保留侧栏与标签页。
- **模式切换**：`DocTab` 增加 `mode: "read" | "edit"` 与 `editSession: EditSession | null`；首次进入编辑模式创建会话并显示 Editor，切回阅读时隐藏 Editor、恢复 Viewer；会话与未保存快照保留在内存。退出/关闭时若 `dirty` 触发守卫。

## 5. PDF 生成（editpdf.ts + edit.worker.ts）

### 5.1 Job 结构

```ts
interface EditPDFJob {
  type: "edit-export";
  mode: "save" | "extract";
  originalUrl: string;
  fontUrl: string;                  // /fonts/NotoSansSC-Regular.ttf
  pages: EditPage[];                // 输出顺序，extract 时即所选页
  objects: EditObject[];            // 包含未输出页也没关系，按 pageId 过滤
  assets: Record<string, { mime: string; base64: string }>; // 或 transfer ArrayBuffer
  externalSources: Record<string, { url: string }>;
  includeAnnotations: boolean;      // 仅 save 且用户勾选
  annotations: Annotation[];        // 与当前标签页一致
}
```

Worker 通过 `fetch(url)` 读取原始 PDF、外部 PDF 与字体；进度阶段：`load → copy → draw → annotations → save`，取消方式与现有 `print.ts` 一致（terminate worker + abort stage 请求）。

### 5.2 两条生成路径

1. **原地内容编辑路径（页面结构未变时优先）**
   - 条件：所有页 `kind === "original"`、顺序与原文档完全一致、`pages.length === originalPageCount`、且无复制页/空白页/外部页。
   - 做法：`PDFDocument.load(original)` 后直接在原页面上 `setRotation`（处理 rotationDelta）并绘制对象。
   - 优点：最大程度保留书签、链接、表单、附件等文档级结构（pdf-lib 不重建 Catalog）；与现有 `printpdf.ts` 的做法一致。
2. **结构重建路径（重排/删页/插页/外部页/空白页/提取等）**
   - 新建 `PDFDocument.create()`，按输出图纸顺序：
     - original 页：`out.copyPages(srcDoc, [sourceIndex])` 后 `addPage`
     - external 页：按需 `externalDoc` 缓存并 `copyPages`
     - blank 页：`out.addPage([blankWidth, blankHeight])`
     - 复制页：再次 `copyPages`
   - 逐页设置 `/Rotate = (baseRotation + rotationDelta) mod 360`。
   - 复制原文档元数据（Title/Author/Subject/Keywords/Producer 等，`updateMetadata: false` 减少抖动）。
   - 局限：Catalog 级结构（大纲、AcroForm、附件、部分页面链接注释）可能丢失 -> 保存前检测并提示（见 7.4）。
3. **提取模式**：始终走重建路径（仅所选页），保持页面旋转与叠加对象；工作副本不变。

### 5.3 对象绘制

- 页面定位：用 `page.getCropBox()` 得到 canonical → PDF 点；`PdfPageBox` 可复用 `printcore.ts`。
- 每个对象：`side = page.getSize()` 仅用于 content 空间；实际使用 cropBox 偏移；用 `pushGraphicsState` + `concatTransformationMatrix` 将原点移到对象左上角（PDF y 翻转 + 对象旋转矩阵），再按局部坐标绘制，最后 `popGraphicsState`。所有矩阵参数集中在一个纯函数 `objectMatrix(obj, crop)` 中并单测。
- 文本：一次 embed 字体（`subset: true`），复用 `wrapText` 逻辑生成每行；逐行 `moveText/drawText` 或 `page.drawText` 计算基线，颜色 `rgb(...)`，对齐按行宽偏移。
- 图片/签名：`embedPng` / `embedJpg` 一次并按 assetId 缓存 xref；`drawImage` 在局部变换下铺满 `w×h`（签名 PNG 透明背景直接叠放）。
- 白块：`drawRectangle({ x:0, y:0, width, height, color })` 于最上层（按对象数组顺序绘制；数组顺序即层序，右键置顶/置底修改顺序）。
- 可选标注拍平：只有 `includeAnnotations` 且 job 页可映射到原页索引时，复用从 `printpdf.ts` 抽取的共享标注绘制函数（`drawAnnotation` / `appendNotes`），按页面 canonical/display 规则绘制；复制页也可获得同源标注。若结构变化导致无法映射则跳过并归入警告/不提供该选项？→ 设计定为：按 sourceIndex 映射，所有 original 来源页都可拍平。

### 5.4 字体与文本布局

- 新增 `textlayout.ts`：`wrapText(text, measure, maxWidth)`、`computeTextHeight(lines, fontSize, lineHeight)`。Worker 用 pdf-lib `PDFFont.widthOfTextAtSize`，Editor 懒加载 `pdf-lib`+fontkit 读取同一 TTF 计算（缓存单例），确保预览与导出断行一致（含 CJK 与标点避头尾不做复杂排版，仅贪心折行、保留手动换行）。
- 复用 `NotoSansSC-Regular.ttf`，不新增字体资源。
- 文本颜色/白块颜色用 `hexToRgb`（已有 `printcore.ts`）。

### 5.5 错误与校验

- 加密/密码：pdf-lib load 抛错或检测 `isEncrypted` -> 友好提示「暂不支持加密 PDF 的编辑」。
- 空页列表（删光全部页）：保存/提取前拦截提示至少保留一页。
- 失败统一 `friendlyEditError(e)` 归类网络/字体/写入/解析错误，并写 Go 日志（沿用 `api.logError`）。
- 取消/失败清理 worker 与暂存文件。

## 6. Go 后端扩展

### 6.1 暂存与保存

- 复用 `internal/printstage` 存储与 `POST /print/stage` 的落盘校验模式，新增 `POST /edit/stage`（同样校验已打开文档 token、大小上限、`%PDF-` 头；`Stage(body, docPath, docName, false)`），返回 `{ id }`。
- 新增绑定 `SaveEditedPDF(id, defaultName, kind string, protectedPaths []string) (string, error)`：
  - 原生 `SaveFileDialog`：标题按 `kind`（「保存编辑副本」/「提取所选页面」），默认目录原文件目录，默认文件名由前端传入（`{原名}-edited.pdf` / `{原名}-提取.pdf`）；确保 `.pdf` 后缀。
  - **路径保护**：保存前对目标路径与 `job.DocPath`、`protectedPaths`（外部源 PDF 路径）做规范化（`filepath.Abs`、`EvalSymlinks`，Windows 忽略大小写）比较；命中则拒绝并提示「原文件只读，请另存为副本」。
  - 写入复用 `printstage.Store.SaveTo` 原子写入（临时文件 + rename/权限），成功后记录日志并返回路径；用户取消返回 `""`。
- 暂存丢弃复用 `DiscardStagedPDF`。

### 6.2 外部文件与图片选择

- 新增 `PickPDFSource() (*DocInfo, error)`：原生打开对话框（filter `*.pdf`），登记一个**临时流 token**（不写入最近文件、不创建阅读数据），返回 `DocInfo` 供前端 fetch 与 pdf.js 渲染；添加 `CloseTransientDocument(token)` 或用现有 `CloseDocument` 释放。额外返回/记录源路径用于保存路径保护。
- 新增 `PickImage() (string, error)`：原生打开对话框（png/jpg/jpeg/webp/bmp/gif），限制大小（如 20 MB），读成 `data:image/...;base64,...` 返回前端；格式转换在 canvas 完成。
- 临时 token 生命周期与文档关闭/标签关闭绑定，避免泄漏。

### 6.3 签名库（`internal/signature`）

- 存储目录 `cfgDir/signatures/`（0700）：`<id>.png` + `index.json` 元数据（id、创建时间、宽高、可选名称）；单文件大小上限（如 2 MB），数量上限（如 50，超出拒绝提示删除旧签名）。
- 绑定：`ListSignatures() ([]Signature, error)`、`SaveSignature(pngBase64 string) (Signature, error)`、`DeleteSignature(id string) error`；校验 PNG 魔数与 base64 大小，写入采用临时文件+rename，id 用随机 hex，删除校验 id 合法性防路径穿越。
- 单元测试覆盖权限、非法内容、损坏 index 恢复、删除。

### 6.4 前端桥接

更新 `frontend/src/bridge.ts` 增加上述方法；`model.ts` 增加 `Signature`、编辑相关类型或放 `edit-types.ts`。Wails 构建时重新生成 `wailsjs` 绑定。

## 7. UI 入口与流程

### 7.1 入口

- 顶栏右侧新增「编辑」切换按钮（阅读/编辑两态，当前文档就绪后可用）；编辑模式下显示编辑工具条（可复用现有 tool-palette 位置/样式或独立 `edit-toolbar`），包含：选择、文字、图片、签名、白块 | 删除/旋转/空白页/复制页/从 PDF 插入/提取 | 撤销/重做 | 保存。
- 属性条（选中对象时出现在页面顶部/工具条下方）：文字字号、颜色、对齐；白块颜色；通用置顶/置底/删除。
- 缩略图栏编辑模式增加拖拽排序指示、多选高亮、悬停页操作按钮（旋转/删除/复制）。

### 7.2 保存编辑副本流程

1. 点击保存（或 ⌘/Ctrl+S）-> 若页列表为空拦截。
2. 弹出轻量选项弹窗：显示页数、结构变化提示、已检测到的高级结构警告、复选框「同时叠加当前标注（默认不勾）」；确认后关闭弹窗。
3. 若文档 > 500 页或 > 100 MB：进入编辑时已提示过；保存阶段显示进度窗口（复用 `print.ts` 进度弹窗样式，抽取公共 `progressui` 组件）。
4. `edit.worker.ts` 生成字节（进度 + 可取消）→ `POST /edit/stage` → `SaveEditedPDF`（默认名 `{原名}-edited.pdf`）→ 成功后：
   - 清 dirty；把保存出的新文件 `api.openDocument(saved)` 作为新标签页在阅读模式打开（标注/进度从零开始）；原编辑标签页保留并可继续编辑/关闭。
   - toast「已保存到 …」带「显示文件」。
   - 取消保存面板则保留编辑状态、不丢修改。
5. 提取所选页：缩略图多选后点击「提取」→ 若未选页提示；生成模式 `extract`（仅当前工作副本所选页，含叠加对象，不含被删页），默认名 `{原名}-提取.pdf`；成功后 toast「已提取 N 页」+「打开」动作（`api.openDocument(saved)`），工作副本与 dirty 状态不变；路径保护同上（同时不可覆盖原文件/外部源文件）。

### 7.3 从 PDF 插入页流程

1. `PickPDFSource()` 选文件 → 读取 `pdfjsDoc.numPages` 与页尺寸。
2. 弹窗输入页码范围（复用 `printcore.parsePageSpec`，支持中文标点/全角数字），实时显示解析页数与错误；插入位置默认当前选中页之后，无选中则末尾；可切「之前/之后/末尾」。
3. 确认后抓取外部 PDF 字节并登记 EditSource，批量插入页面（单个撤销命令）；若外部 PDF 加密/损坏则报错不插入。

### 7.4 高级结构提示与加密检测

- 进入编辑模式加载 pdf.js 文档时，静默检查：`getOutline()`（书签）、各页 `getAnnotations()` 中 Link/Widget（链接/表单）、`getAttachments()`（附件），以及 pdf-lib 加载后是否加密。
- 保存前若有结构操作且检测到上述结构，在选项弹窗中列出可能无法保留的项目（信息性确认，不阻断）；原地内容编辑路径也可保留，仅在有结构变化时强调。
- 加密 PDF：进入编辑模式即拒绝并 toast；不创建 EditSession。

### 7.5 大文件与未保存守卫

- `doc.size > 100MB` 或页数 > 500：进入编辑模式前弹类似 `confirmLarge` 的提示「编辑可能较慢，是否继续」；不设硬上限。
- `dirty` 守卫：关闭编辑标签、打开新文件导致关闭、退出应用（接入现有 `pdfviewer:save-before-quit` 事件流程）统一弹「保存 / 放弃 / 取消」：
  - 保存：走 7.2 保存流程；保存成功（或用户取消关闭？）按结果决定；若原生保存面板取消则中止关闭。
  - 放弃：丢弃会话关闭。
  - 取消：中止关闭/退出（退出流程不调用 `quitAfterSave`）。
- 切回阅读模式不弹窗、不丢编辑；切到其他已经打开的标签不触发守卫。

## 8. 文件改动清单

**新增（前端）**

- `frontend/src/edit-types.ts`：EditPage / EditObject / EditSession / Job 类型
- `frontend/src/editcore.ts`：坐标与旋转变换、命中测试、页面列表操作（删除/旋转/重排/插入/复制/提取）、命名规则
- `frontend/src/textlayout.ts`：共享折行与文本高度计算
- `frontend/src/editpdf.ts`：`generateEditPDF`（可在 Node 测试）
- `frontend/src/edit.worker.ts`：Worker 入口
- `frontend/src/editor.ts`：Editor 视图与交互（可拆 editor/ 子模块）
- `frontend/src/edit.ts`：保存/提取流程、进度弹窗、提示确认、路径保护参数
- `frontend/src/progressui.ts`（可选）：从 print.ts 抽出的进度/确认弹窗

**修改（前端）**

- `frontend/src/main.ts`：编辑模式切换、TabController 路由、标签关闭/退出守卫、模式相关快捷键
- `frontend/src/bridge.ts`、`model.ts`：新绑定与类型
- `frontend/src/viewer.ts`：尽量零改动；仅必要时暴露模式禁用接口
- `frontend/index.html`、`styles.css`：编辑按钮/工具条/属性条/缩略图多选/签名板样式
- `frontend/src/printpdf.ts`：把 `drawAnnotation`、`wrapText`、`appendNotes` 等抽成可复用导出（保持现有打印测试全绿）
- 可选统一 `print.ts` 与 `edit.ts` 的进度弹窗实现

**新增/修改（Go）**

- `internal/signature/store.go` + `store_test.go`
- `app.go`：`PickPDFSource`、`PickImage`、`SaveEditedPDF`、签名库绑定、`/edit/stage` 端点（复用 printstage）、临时 token 清理
- `internal/printstage/store.go`（如需支持通用暂存标题/名称；尽量只加最小改动）
- `frontend/wailsjs/` 重新生成的绑定

**文档**

- `docs/DESIGN.md`、`README.md` 功能与结构说明更新；本方案文档转正/归档

## 9. 测试计划

**前端 Vitest（纯函数/导出）**

- `editcore.test.ts`：canonical ↔ display 变换（R=0/90/180/270 与页面固有旋转）、对象矩阵、命中测试、缩放边界、页面操作（删除/旋转/重排/复制/插入/提取选择）、`editFileName`/`extractFileName`。
- `textlayout.test.ts`：CJK/英文混排、手动换行、标点、宽度/高度计算。
- `editpdf.test.ts`：参考 `printpdf.test.ts`（内存 fixture + 读取 `NotoSansSC-Regular.ttf`）：
  - 原地路径不重建 Catalog；结构路径页序/页数正确、旋转角度正确、空白页尺寸正确、外部页复制正确；
  - 文本/图片/白块/签名写入后重新用 pdf-lib 加载校验页面数、旋转、内容流可解析；
  - 提取模式仅保留所选页且工作副本不受影响（纯函数输入不可变）；
  - includeAnnotations 叠加标注映射到正确页（含重排/复制页）；加密文档错误提示；空页列表拒绝。
- `printpdf.test.ts`/`printcore.test.ts` 保持通过，确保抽取复用未破坏打印导出。

**Go 测试**

- `internal/signature/store_test.go`：保存/列表/删除、base64/字体外内容校验、路径穿越、目录权限、损坏索引恢复。
- `app` 测试（仿照 `app_print_test.go`）：`SaveEditedPDF` 拒绝目标等于原文件/外部源（含符号链接路径）、允许正常另存、取消返回空；临时 token 生命周期与关闭清理。

**手工验收（macOS + Windows）**

- 各页面操作 + 撤销重做；带固有旋转（/Rotate 90）的 PDF 上放置对象、再旋转页、保存后用系统预览/Acrobat 打开核对位置；中文文本、换行、对齐、图片/签名清晰度；扫描件/大文档进度与取消；保存覆盖原文件被阻止；未保存关闭/退出三种选择；从外部 PDF 插入页与提取；加密 PDF 拒绝；签名库重启后保留。

**交付前（按 agent.md）**

- `cd frontend && npm test && npm run build`；`go test ./...`；然后执行 `make mac` 确认桌面应用构建成功。Windows 构建如环境允许可执行 `make win`。

## 10. 实施顺序

1. **核心与导出层**：`edit-types` / `editcore` / `textlayout` / `editpdf` / `edit.worker.ts` + 上述单元测试（不依赖 UI 即可验证 PDF 正确性）。
2. **Editor 视图与状态**：页面渲染、模式切换、缩放/翻页适配、缩略图重排/多选/页面操作、撤销重做、未保存状态展示。
3. **内容对象与签名**：文字/图片/白块/签名对象交互与属性条；签名板 + Go 签名库 + 测试。
4. **保存/提取闭环**：`/edit/stage`、`SaveEditedPDF` 路径保护、选项弹窗与高级结构检测、Large/加密提示、进度取消、保存后打开新文件、未保存守卫。
5. **收尾**：样式打磨、键盘快捷键冲突检查、文档更新、全量测试与 `make mac` / 可用的 Windows 构建。

## 11. 风险与对策

| 风险 | 对策 |
|------|------|
| pdf-lib 重建页面丢失大纲/链接/表单/附件 | 页面结构未变时走原地编辑保留 Catalog；结构变化前检测并信息性确认；文档明确「尽力保留」，测试覆盖两条路径 |
| 旋转后坐标错位（固有旋转 + 用户旋转 + 对象旋转） | 单一 canonical 坐标系 + 纯函数矩阵；单测覆盖 0/90/180/270 及带 `/Rotate` 的 fixture；导出后用 pdf-lib/pdf.js 重新解析校验 |
| 大文档内存/卡顿 | 主线程不预载原 PDF 字节（交给 pdf.js/worker fetch）；导出在 Worker；仅渲染可见页；进度+取消；大文件提前提示 |
| 预览换行与导出一致性 | DOM 与 Worker 共用 `textlayout.ts` 与同一 TTF 字体度量（主线程懒加载 fontkit 缓存），文本框高度自动增长不裁切 |
| 现有阅读模式回归 / main.ts 单文件耦合 | Editor 与 Viewer 隔离；仅通过 `TabController` 适配层和守卫接入；不动阅读核心逻辑；保留既有测试 |
| 原生对话框/临时 token 跨平台差异 | 所有文件选择走 Wails 原生对话框（与现有插件/打开流程一致）；临时 token 不写最近/笔记库并显式清理；在 macOS/Windows 各做手工验收 |
| 保存误覆盖源文件 | Go 侧规范化路径（含符号链接、Windows 大小写不敏感）拦截原文件与外部源；只经暂存原子写入 |
| 签名库损坏/非法输入 | 严格 base64/PNG 校验、大小/数量限制、id 白名单、原子写入与损坏索引容错测试 |


## 12. 增量：直接修改原 PDF 文字（MuPDF.js）

> 在保持原方案页面操作/叠加对象的基础上，为满足「直接编辑原正文」需求引入 MuPDF.js（`mupdf@1.28.6`，AGPL-3.0-or-later / Artifex 商业双授权；详见 `THIRD_PARTY_NOTICES.md`）。

### 12.1 能力边界
- 支持对**原 PDF 有文字层的页面**按行改写/删除原文字；真正删除原文字（redaction），不是白块遮盖。扫描件需先 OCR。
- 替换文字仍使用现有 `NotoSansSC-Regular` + pdf-lib 绘制；替换后字形/字体可能与原字体不同（按源行字号/颜色初始化）。
- 提取原文字行与执行 redaction 走两个独立 Worker，避免 WASM 初始化阻塞主线程；MuPDF WASM 仅在首次使用「改原文」或保存含原文替换时加载。
- 替换对象复用 `TextObject`，新增 `replaceOriginal` canonical rect 字段；撤销/重做、页面重排/提取、预览遮罩都基于该字段。

### 12.2 数据与渲染
- 新增工具 `source`（「改原文」）：通过 `sourceText.worker.ts` 懒加载 `sourceTextCore.ts`（缓存按 URL 打开的 MuPDF 文档），调用 `mupdf-ops.extractLinesFromDoc` 从 `StructuredText.walk` 聚合每一行文字、字号、颜色、方向角与字形 bbox。
- 坐标转换：MuPDF 页面坐标与 structured text bbox 已应用页面固有 `/Rotate`（y 向下）；归一化后按 `rotateQuad(rect, -baseRotation)` 转回 canonical 坐标，方向角用 `displayVectorToCanonical` 转回 canonical。渲染覆盖层与替换对象时再按 `totalPageRotation` 转回显示坐标。
- 点击原文行：若已有同 `replaceOriginal` 的替换对象则进入编辑；否则创建带 `replaceOriginal` 的 `TextObject` 并全选文字进入编辑。清空文字即只删除不替换。
- 编辑预览：在原文字区域叠加白色 `.edit-redact-mask` 遮罩（仅预览；真实输出时由 MuPDF 删除原文字），避免原文字与替换文字重叠显示。

### 12.3 导出流程
- `editpdf.ts` 收集所有 `TextObject.replaceOriginal`，按 `sourceIndex` 分组；有 redaction 时动态 `import("./mupdf-ops")`，调用 `applyRedactionGroups`：
  1. MuPDF 打开原 PDF；
  2. canonical rect → `canonicalRectToDisplay(rect, baseRotation)` → MuPDF 页面坐标 bbox；
  3. 为每块创建 `Redact` 注释并 `applyRedactions(false, 0, 0, 0)`（黑框=false，保留图片/线稿，仅删除文字）；
  4. `saveToBuffer` 得到真正删除了原文的 PDF 字节。
- 再用 pdf-lib 加载删除后的字节，走原有原地/重建路径并绘制替换文字（空文字不绘制），最后按需叠加标注并输出。
- 页面结构重建/复制页面时，redaction 作用于源页索引，替换对象按逻辑页面挂载；重复页共享同一源页 redaction 属于已知限制。

### 12.4 构建与许可
- Vite 配置 `worker.format = "es"` 以支持 Worker 内动态导入 WASM chunk；`mupdf-wasm-*.wasm` 约 10MB 作为静态资源随前端分发。
- sourceText Worker 入口先同步安装 `onmessage` 再动态导入含 MuPDF 的 core，避免 WASM 初始化期间丢失首条消息。
- 许可：AGPL-3.0-or-later 或 Artifex 商业授权；闭源分发需评估 AGPL 义务或购买商业许可。
