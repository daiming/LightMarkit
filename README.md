# LightMarkit

<!-- release-version: 0.6.2 -->

LightMarkit 是一款基于 Tauri 2、React 和 TypeScript 构建的轻量级桌面 Markdown 编辑器，支持 Windows 和 macOS。

当前稳定版本：[v0.6.2](https://github.com/daiming/LightMarkit/releases/tag/v0.6.2)

## 功能

### 当前版本重点能力

- 「打开即读」：重启自动回到上次的文档；没有任何打开的文档时显示欢迎页，可从最近打开列表（最多 15 条）一键回到文件或文件夹。
- 跟随系统 / 浅色 / 深色三态外观，深色下阅读区、编辑器、Mermaid 图表与代码着色完整跟随，不再出现"深色界面 + 纯白正文"。
- 预览中的相对链接指向其它 Markdown 文档时直接在应用内打开（已打开则切换标签页），支持 `文档.md#标题` 锚点定位；标题栏提供后退 / 前进（`Alt+←/→`，macOS `⌘[/⌘]`）。
- `Ctrl+P`（macOS `⌘P`）快速打开：在已打开文件夹的全部文档（含子目录）中按文件名或路径模糊查找。
- 预览内 `Ctrl+F` 查找：显示"第 n / 共 N 处"，Enter / Shift+Enter 跳转，高亮不改动文档。
- 把 Markdown 文件或文件夹拖进窗口即可打开；文件树与大纲可一键显隐，窄窗口自动折叠，`F11` 全屏、`F8` 专注模式。
- 支持多 Tab 文档，同时保留每个文档的编辑内容、视图模式和阅读滚动位置；标签栏横跨内容区整行。
- 预览默认使用阅读宽度（正文最大 920px 居中），与编辑器宽度分开设置。
- 支持 `$...$` 与 `$$...$$` 数学公式渲染，以及 Mermaid 图表渲染。
- 导出 HTML/PDF 时显示动态单向进度；导出成功后可直接打开文件或打开所在文件夹。
- 导出的 PDF 可使用系统默认 PDF 程序打开，支持保存到任意本地路径。

### 编辑与文件

- 使用 CodeMirror 6 提供 Markdown 编辑、行号和语法样式。
- 支持打开单个 Markdown 文件或文件夹，并在文件树中切换文档；文件树以彩色图标区分目录与文件，目录与文件标题采用差异化样式，快速识别层级。
- macOS 支持从访达双击 Markdown 文件或通过“打开方式”直接载入文档。
- 把 Markdown 文件或整个文件夹拖进窗口即可打开；其它类型的文件会明确提示忽略。
- 文件内容实际变更后自动保存；切换编辑/预览、切换文档、窗口失焦或保存未修改文档不会重写文件，避免无意义地刷新文件时间戳。
- 保存失败（只读、被占用、磁盘已满、权限不足等）会在顶部用中文说明原因并提供「重试」与「另存为…」；关闭提示时标题栏状态同步复位。关闭窗口、从托盘退出或安装更新前，会先保存所有标签页里尚未落盘的内容。
- 保存时保留文件原有的编码、BOM 与换行格式，同时打开多个文档时同样生效。
- 在行首输入 `/` 可使用 13 个中文快捷命令，快速插入标题、列表、待办事项、引用、代码块、链接、图片和表格等内容。
- 支持 UTF-8、UTF-8 BOM 和常见旧编码 Markdown 文件。
- 监听当前文档的外部变更并自动加载最新内容；切换文档、窗口重新获得焦点时也会核对磁盘，后台标签页在切回时刷新到最新。
- 文档有未保存修改时遇到外部变更会提示选择「重新加载」「保留我的修改并覆盖」或「另存为」，期间暂停自动保存，不会静默覆盖任何一方的修改；保存前也会校验磁盘版本。
- 文件被其它程序删除或移动时明确提示，不会在下一次输入时静默重建。

### 预览

- 实时渲染 Markdown，支持表格、只读任务列表、脚注、删除线、自动链接和软换行；「段落换行」可在设置中切换为标准 Markdown 行为（段落内单换行忽略）。
- 渲染兼容包：文档开头的 front matter（`---` 围栏）显示为折叠的属性表（以水平线开头的普通文档不受影响）；`==高亮==` 渲染为高亮标记；`> [!NOTE]` 等五种 GitHub 提示块渲染为带中文标题的提示框；`<kbd>` `<sub>` `<sup>` `<mark>` `<abbr>` 等少量无副作用标签按白名单渲染，其余 HTML 一律转义显示。
- 支持相对路径、绝对路径和 `file://` 形式的本地图片；指向其它主机的地址（`file://host/…`、UNC 路径）不会被读取。
- 预览中的网页链接使用系统默认浏览器打开；相对链接、`file:` 与自定义协议链接不会触发页面导航。
- 支持 Mermaid 图表渲染；双击图表可打开全窗口查看器，SVG 矢量缩放无损放大，支持滚轮缩放、拖拽平移、适应窗口/100% 切换；单击文档中的图片同样可放大查看。
- 表格按形态处理：内容放得下的表格占满正文宽度；列多的宽表单元格单行显示、横向滚动；列少而内容长的表格在单元格内换行，不被挤成两三个字。导出件中的表格按词折行保持可读。
- 页内标题锚点可跳转（标题自动生成与 GitHub 兼容的锚点 id），页脚注跳转保持可用。
- 预览内 `Ctrl+F` 查找：右上角查找条显示「第 n / 共 N 处」，Enter / Shift+Enter 跳转，Esc 关闭，高亮不改动文档。
- 代码块按语言语法高亮着色（覆盖约 35 种常用语言），配色与编辑器统一；未识别语言回退纯文本。
- 标题分级着色，引用块、表头、行内代码采用与编辑器统一的彩色主题，导出 HTML/PDF 与预览配色一致。
- 提供 Markdown 源码编辑和纯预览两种单栏视图，标题栏设置按钮后提供切换入口，快捷键为 Windows 的 `Ctrl+E` 或 macOS 的 `⌘E`，并保持当前阅读位置和滚动条布局稳定；打开 Markdown 文件默认进入预览模式。
- 在设置中统一调整源码与预览的字体和字号；使用 `Ctrl/⌘++`、`Ctrl/⌘+-` 缩放文档内容，使用 `Ctrl/⌘+0` 恢复默认字号，不影响应用菜单和侧栏。
- 预览代码块保留原始缩进和长行横向滚动，并支持复制与折叠；折叠后显示语言、首个非空代码行和总行数摘要。

### 文档组织

- 根据 Markdown 标题生成可调整宽度的文档大纲。
- 大纲支持按标题层级折叠、当前章节高亮，以及在编辑和预览视图中点击精确置顶跳转；代码围栏内的伪标题不会进入大纲。
- 自动恢复上次打开的文件夹与当前文档（重启回到上次的阅读位置）；没有打开的文档时显示欢迎页与最近打开列表。
- 文件树与大纲可在标题栏（或「视图」菜单）一键显隐并记住偏好；窗口宽度不足时自动折叠（先大纲后文件树），拉宽后自动恢复；`F11` 进入 / 退出全屏，`F8` 进入专注模式（隐藏两侧面板与菜单区，`Esc` 退出）。
- 文件夹栏、编辑区和大纲栏宽度均可调整。

### 导出与更新

- 导出 HTML，并嵌入本地图片和已经渲染的 Mermaid 图表。
- 导出 PDF，复用预览样式和渲染结果。
- 应用界面适配系统明暗外观，并提供「跟随系统 / 浅色 / 深色」三态开关（设置 → 外观）；深色下阅读区同步变暗，导出件始终为浅色。
- 窗口控制适配桌面平台：Windows 使用右上角自定义按钮，macOS 使用系统原生标题栏和红黄绿按钮；双击标题栏空白区域可最大化或还原窗口。
- 系统托盘菜单支持打开文件或文件夹、保存、导出、进入设置以及显示、隐藏和退出应用；macOS 同时提供原生顶部菜单栏。
- 支持在“关于”界面检查、下载并安装经过签名验证的应用更新。

## 下载

当前版本的自动发布流程会同时生成：

- Windows x64 NSIS 安装包（`.exe`）。
- macOS Universal 磁盘映像（`.dmg`），兼容 Intel 和 Apple Silicon。

- [下载最新版本](https://github.com/daiming/LightMarkit/releases/latest)

自动发布还会生成 Windows 和 macOS 更新包、对应的 `.sig` 签名以及包含两个平台信息的 `latest.json`。

macOS DMG 不使用 Apple Developer ID 签名或公证。首次打开时可能出现 Gatekeeper 提示，适合内部使用或由用户手动确认后运行。

## 开发

### 环境要求

- Node.js 22+
- pnpm 11+
- Rust stable
- Windows 10/11，或 macOS 12+
- macOS 本地构建需要 Xcode Command Line Tools

### 安装依赖

```powershell
pnpm install
```

### 常用命令

```powershell
# 启动完整桌面开发环境
pnpm tauri dev

# 仅启动 Vite 前端服务；依赖 Tauri API 的功能不可用
pnpm dev

# 运行全部前端测试
pnpm test:run

# 运行代码检查
pnpm lint

# 构建前端
pnpm build

# 根据当前系统构建桌面应用和安装包（不生成签名更新包）
pnpm tauri:build:local
```

其他命令：

- `pnpm test`：监听模式运行测试。
- `pnpm test:ui`：打开 Vitest UI。
- `pnpm test:coverage`：生成测试覆盖率报告。
- `pnpm format`：格式化 `src` 下的 TypeScript、TSX 和 CSS 文件。

## 测试

前端使用 Vitest、Testing Library 和 happy-dom，Rust 后端使用 Cargo 测试。

提交功能修改前至少执行：

```powershell
pnpm lint
pnpm test:run
pnpm build
```

涉及 Tauri 配置、权限、Rust、文件系统或导出功能时，还需要执行：

```powershell
Set-Location src-tauri
cargo test --target-dir target-codex-test
Set-Location ..
pnpm tauri:build:local
```

`pnpm tauri build` 会同时生成自动更新产物，需要设置
`TAURI_SIGNING_PRIVATE_KEY`；通常仅由 GitHub Actions 发布工作流调用。

完整验收要求见 [docs/testing-standard.md](docs/testing-standard.md)。

## 技术栈

### 前端

- React 19
- TypeScript 5.8
- Vite 7
- CodeMirror 6
- markdown-it
- Mermaid

### 桌面端

- Tauri 2
- Rust
- Tauri Dialog、Opener、Process 和 Updater 插件
- `notify` 文件变更监听
- `headless_chrome` PDF 导出

### 工程工具

- pnpm
- ESLint
- Prettier
- Vitest + Testing Library
- GitHub Actions

## 项目结构

```text
LightMarkit/
|-- src/                    # React 前端
|   |-- components/         # 编辑器、预览、文件树和大纲组件
|   |-- utils/              # 文件、导出、渲染和滚动同步逻辑
|   |-- test/               # 前端测试配置
|   |-- App.tsx             # 应用主界面与状态管理
|   `-- main.tsx            # 前端入口
|-- src-tauri/              # Tauri/Rust 桌面端
|   |-- capabilities/       # Tauri 权限配置
|   |-- src/                # Rust 命令与应用入口
|   |-- tauri.conf.json     # 通用应用、打包和更新配置
|   |-- tauri.local.conf.json # 不生成签名更新包的本地构建配置
|   |-- tauri.windows.conf.json # Windows NSIS 配置
|   `-- tauri.macos.conf.json   # macOS DMG 配置
|-- docs/                   # 开发规范、计划和版本说明
|-- public/                 # 静态资源
|-- CHANGELOG.md            # 版本变更记录
`-- package.json            # 前端依赖与脚本
```

## 发布流程

每次创建版本标签前必须完成以下事项：

1. 更新 README 的功能、下载说明、环境要求以及顶部的 `release-version` 标记。
2. 同步 `package.json`、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json` 中的版本号。
3. 更新 `CHANGELOG.md`，并添加 `docs/releases/vX.Y.Z.md` 版本说明。
4. 按 [测试规范](docs/testing-standard.md) 完成发布前验收。
5. 提交所有版本文件后再创建并推送 `vX.Y.Z` 标签。

GitHub Actions 会在构建安装包前校验标签、应用配置和 README 版本；任一版本不一致都会终止发布。校验通过后会构建 Windows x64 NSIS、macOS Universal DMG 和两个平台的签名更新包，并把更新信息合并到同一份 `latest.json`。发布需要配置 `TAURI_SIGNING_PRIVATE_KEY`，但 unsigned DMG 不需要任何 `APPLE_*` Secrets。

## 开发计划

尚未完成的功能与后续里程碑见 [docs/开发计划.md](docs/开发计划.md)。开发计划中的条目不代表当前已经支持。

## 贡献

欢迎提交 Issue 和 Pull Request。提交代码前请确认：

- [ ] 新功能或行为变更包含测试。
- [ ] `pnpm lint` 通过。
- [ ] `pnpm test:run` 通过。
- [ ] `pnpm build` 通过。
- [ ] 用户可见功能已同步更新 README 和 CHANGELOG。

提交信息格式见 [docs/提交日志规范.md](docs/提交日志规范.md)。

## 许可证

[MIT](LICENSE)
