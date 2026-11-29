import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { EditorView } from 'codemirror'
import { undo, undoDepth } from '@codemirror/commands'
import { listen } from '@tauri-apps/api/event'
import { open, save } from '@tauri-apps/plugin-dialog'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater'
import { getCurrentWindow } from '@tauri-apps/api/window'
import Editor from './components/Editor'
import { Preview } from './components/Preview'
import { FileList, type FolderGroup } from './components/FileList'
import { Outline } from './components/Outline'
import { Welcome } from './components/Welcome'
import { QuickOpen } from './components/QuickOpen'
import { collectOpenableFiles } from './utils/fileMatch'
import {
  addRecentItem,
  clearRecentItems,
  loadRecentItems,
  persistRecentItems,
  removeRecentItem,
  type RecentItem,
} from './utils/recentStorage'
import {
  describeFileError,
  fileNeedsReload,
  fileRead,
  fileWrite,
  getCurrentFile,
  isFileNotFound,
  isWriteConflict,
  markFrontendReady,
  releaseFile,
  setCurrentFile,
  watchCurrentFile,
} from './utils/fileApi'
import { scanFolder, classifyPath } from './utils/folderApi'
import { classifyDropPaths } from './utils/dragDrop'
import { exportHtml, exportPdf, openExportedFile } from './utils/exportApi'
import { extractMarkdownOutline, type OutlineItem } from './utils/outline'
import { renderMarkdownToExportHtml } from './utils/markdownRenderer'
import type { ResolvedDocLink } from './utils/docLink'
import {
  collectPreviewAnchors,
  editorScrollTopForLine,
  previewScrollTopForLine,
  previewScrollTopForSourceLine,
  resolvePreviewSourceLine,
} from './utils/scrollSync'
import appIconUrl from '../src-tauri/icons/icon.png'
import packageInfo from '../package.json'
import './App.css'

const APP_STATE_STORAGE_KEY = 'lightmarkit.app-state.v1'
const APP_VERSION = packageInfo.version
const REPOSITORY_URL = 'https://github.com/daiming/LightMarkit'
const UPDATE_CHECK_TIMEOUT_MS = 30_000
/**
 * 外部修改事件的防抖时间。其它程序保存一次文件通常会产生 2~4 个事件，且"截断"与"写入"
 * 之间有肉眼可见的中间态；等事件安静下来再读盘，既省掉重复读取，也避免读到半截内容。
 */
const EXTERNAL_CHANGE_DEBOUNCE_MS = 200
/** 读完磁盘后确认文件没有继续被写入的观察窗口 */
const EXTERNAL_CHANGE_SETTLE_MS = 150
/** 保存失败后自动重试一次的延迟 */
const SAVE_RETRY_DELAY_MS = 2000

type ViewMode = 'edit' | 'preview'
type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'
type OperationFormat = 'HTML' | 'PDF'
type ExportPhase = 'preparing' | 'rendering' | 'writing'
type OperationStatus =
  | { state: 'idle' }
  | { state: 'exporting'; format: OperationFormat; progress: number | null; phase: ExportPhase }
  | { state: 'completed'; format: OperationFormat; filePath: string }
  | { state: 'error'; format: OperationFormat; message: string }
type ToolbarMenu = 'file' | 'export' | null
type ExportExtension = 'html' | 'pdf' | 'md'
type ContentFontFamily = 'system' | 'sans' | 'serif' | 'monospace'
type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'latest'; version: string }
  | { state: 'available'; version: string }
  | { state: 'downloading'; version: string; progress: number }
  | { state: 'installing'; version: string }
  | { state: 'error'; message: string }

/** 文档导航历史的一个条目：anchor 为 null 表示"文档顶部" */
interface DocNavEntry {
  path: string
  anchor: string | null
}

interface DocNavHistory {
  entries: DocNavEntry[]
  /** 当前所在条目的下标；-1 表示尚无历史 */
  index: number
}

/** 导航历史上限：足够覆盖一次阅读的跳转轨迹，又不至于无限增长 */
const DOC_NAV_HISTORY_LIMIT = 100

interface EditorTab {
  id: string
  filePath: string | null
  content: string
  lastSyncedContent: string
  viewMode: ViewMode
  editorScrollTop: number
  previewScrollTop: number
  /** 是否已挂载过编辑器（懒挂载：首次进入编辑模式才创建 CodeMirror 实例） */
  editorMounted: boolean
  /**
   * 磁盘上的文件已被其它程序改写，而本标签页还有未保存的修改。
   * 置位期间暂停该标签页的自动保存，由用户决定重新加载、覆盖还是另存为。
   */
  externalChangePending: boolean
  /** 文件在磁盘上已不存在（被其它程序删除或移走）。置位期间暂停自动保存，避免静默重建文件。 */
  fileMissing: boolean
  /**
   * 因外部修改而整体替换内容的次数，作为编辑器的 React key。
   * 外部刷新不属于用户的编辑历史：每次刷新都重新挂载编辑器以清空撤销栈，
   * 否则刷新后按 Ctrl+Z 会把刷新前删除过的文字重新插回来并被自动保存。
   */
  externalReloadCount: number
}

const FALLBACK_DOCUMENT_NAME = 'LightMarkit Document'
const MARKDOWN_EXTENSION_PATTERN = /\.(md|markdown)$/i
const INVALID_FILE_NAME_CHARACTERS = /[<>:"/\\|?*]/g

/** 标签页在界面上显示的名称：文件名，未命名文档显示固定文案 */
function getTabLabel(tab: EditorTab): string {
  return tab.filePath?.split(/[\\/]/).pop() || '未命名文档'
}

/** 标签页是否有尚未落盘的内容（未命名文档只看是否输入过非空白字符） */
function hasUnsavedContent(tab: EditorTab): boolean {
  return tab.filePath
    ? tab.content !== tab.lastSyncedContent
    : tab.content.trim().length > 0
}

/**
 * 标签页是否处于"暂停保存"的状态：磁盘被外部改写而本地也有修改，或文件已被删除。
 * 此时写盘会覆盖其它程序的修改、或把被删掉的文件重建出来，必须等用户决定。
 */
function isSavePaused(tab: EditorTab): boolean {
  return tab.externalChangePending || tab.fileMissing
}
const MIN_SIDEBAR_WIDTH = 180
const MAX_SIDEBAR_WIDTH = 520
const MIN_OUTLINE_WIDTH = 220
const MAX_OUTLINE_WIDTH = 480
const APP_LAYOUT_STORAGE_KEY = 'lightmarkit.layout.v1'
/**
 * 窄窗口自动折叠阈值（视口 CSS 宽度）：
 * 低于 1100px 先收大纲（正文 ≥ 900 - 文件树宽度），低于 900px 连文件树一起收起，
 * 保证最小窗口（800×600）下正文仍有足够宽度。窗口拉大后自动恢复用户的显示偏好。
 */
const OUTLINE_AUTO_COLLAPSE_WIDTH = 1100
const FILE_SIDEBAR_AUTO_COLLAPSE_WIDTH = 900
const MIN_CONTENT_FONT_SIZE = 12
const MAX_CONTENT_FONT_SIZE = 28
let nextTabId = 1

function createEditorTab(overrides: Partial<EditorTab> = {}): EditorTab {
  const id = `tab-${nextTabId++}`

  return {
    id,
    filePath: null,
    content: '',
    lastSyncedContent: '',
    viewMode: 'edit',
    editorScrollTop: 0,
    previewScrollTop: 0,
    editorMounted: false,
    externalChangePending: false,
    fileMissing: false,
    externalReloadCount: 0,
    ...overrides,
  }
}

interface TypographyPreferences {
  fontFamily: ContentFontFamily
  fontSize: number
  /** 段落内单个换行的渲染方式：'break' 显示为换行（默认）；'ignore' 按标准 Markdown 忽略 */
  paragraphBreak: 'break' | 'ignore'
}

/** 外观三态：跟随系统 / 强制浅色 / 强制深色 */
type ThemePreference = 'system' | 'light' | 'dark'

const DEFAULT_TYPOGRAPHY_PREFERENCES: TypographyPreferences = {
  fontFamily: 'system',
  fontSize: 16,
  paragraphBreak: 'break',
}

const FONT_FAMILY_OPTIONS: Array<{ value: ContentFontFamily; label: string }> = [
  { value: 'system', label: '系统默认' },
  { value: 'sans', label: '无衬线字体' },
  { value: 'serif', label: '衬线字体' },
  { value: 'monospace', label: '等宽字体' },
]

const CONTENT_FONT_STACKS: Record<ContentFontFamily, string> = {
  system:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', Helvetica, Arial, sans-serif",
  sans: "'Noto Sans SC', 'Microsoft YaHei UI', 'PingFang SC', Arial, sans-serif",
  serif: "'Noto Serif SC', 'Songti SC', SimSun, Georgia, serif",
  monospace: "SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace",
}

function isContentFontFamily(value: unknown): value is ContentFontFamily {
  return FONT_FAMILY_OPTIONS.some((option) => option.value === value)
}

function normalizeFontSize(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }

  return Math.round(Math.max(MIN_CONTENT_FONT_SIZE, Math.min(MAX_CONTENT_FONT_SIZE, value)))
}

function loadTypographyPreferences(): TypographyPreferences {
  try {
    const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
    if (!raw) return DEFAULT_TYPOGRAPHY_PREFERENCES
    const parsed = JSON.parse(raw) as {
      typography?: Partial<TypographyPreferences> & {
        previewFontFamily?: ContentFontFamily
        previewFontSize?: number
      }
    }
    const stored = parsed.typography
    const storedFontFamily = stored?.fontFamily ?? stored?.previewFontFamily
    const storedFontSize = stored?.fontSize ?? stored?.previewFontSize

    return {
      fontFamily: isContentFontFamily(storedFontFamily)
        ? storedFontFamily
        : DEFAULT_TYPOGRAPHY_PREFERENCES.fontFamily,
      fontSize: normalizeFontSize(storedFontSize, DEFAULT_TYPOGRAPHY_PREFERENCES.fontSize),
      paragraphBreak:
        stored?.paragraphBreak === 'ignore' ? 'ignore' : DEFAULT_TYPOGRAPHY_PREFERENCES.paragraphBreak,
    }
  } catch {
    return DEFAULT_TYPOGRAPHY_PREFERENCES
  }
}

function replaceControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    return character.charCodeAt(0) < 32 ? ' ' : character
  }).join('')
}

function getPathBaseName(path: string): string {
  const trimmedPath = path.replace(/[\\/]+$/g, '')
  const baseName = trimmedPath.split(/[\\/]/).pop()?.trim()

  return baseName || path
}

function getExportFileName(
  content: string,
  currentFile: string | null,
  extension: ExportExtension
): string {
  const currentFileName = currentFile?.split(/[\\/]/).pop()
  const currentBaseName = currentFileName?.replace(MARKDOWN_EXTENSION_PATTERN, '').trim()
  const firstHeading = content.match(/^#\s+(.+)$/m)?.[1]?.trim()
  const documentName = currentBaseName || firstHeading || FALLBACK_DOCUMENT_NAME
  const sanitizedName = replaceControlCharacters(documentName)
    .replace(INVALID_FILE_NAME_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')

  return `${sanitizedName || FALLBACK_DOCUMENT_NAME}.${extension}`
}

function getErrorMessage(error: unknown): string {
  // Rust 端的两种文件错误码是程序内部约定，翻译成用户能看懂的说明
  if (isWriteConflict(error) || isFileNotFound(error)) {
    return describeFileError(error)
  }

  if (error instanceof Error) {
    return error.message
  }

  if (typeof error === 'string') {
    return error
  }

  return '未知错误'
}

function getUpdateErrorMessage(error: unknown): string {
  const message = getErrorMessage(error)

  if (/signature|public key|base64|minisign/i.test(message)) {
    return '更新签名验证失败，已停止安装。'
  }

  if (/network|request|fetch|timeout|timed out|connect|dns|http status/i.test(message)) {
    return '连接更新服务器失败，请检查网络后重试。'
  }

  return `更新失败，未安装任何文件。${message ? ` ${message}` : ''}`
}

function UndoIcon() {
  return (
    <svg className="mode-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 7H4v5" />
      <path d="M4 12c2.3-4.1 7.2-5.7 11.2-3.6 3.5 1.8 4.8 6.1 3 9.6-1.1 2-3.1 3.4-5.4 3.7" />
    </svg>
  )
}

function WindowControlIcon({ action }: { action: 'minimize' | 'maximize' | 'close' }) {
  if (action === 'minimize') {
    return (
      <svg className="window-control-icon" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2 8.5h8" />
      </svg>
    )
  }

  if (action === 'maximize') {
    return (
      <svg className="window-control-icon" viewBox="0 0 12 12" aria-hidden="true">
        <rect x="2.5" y="2.5" width="7" height="7" rx="0.5" />
      </svg>
    )
  }

  return (
    <svg className="window-control-icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 3l6 6" />
      <path d="M9 3L3 9" />
    </svg>
  )
}

interface WindowControlsProps {
  onClose: () => void
  onMinimize: () => void
  onToggleMaximize: () => void
}

function WindowControls({ onClose, onMinimize, onToggleMaximize }: WindowControlsProps) {
  const controls = [
    { action: 'minimize' as const, label: '最小化', onClick: onMinimize },
    { action: 'maximize' as const, label: '最大化', onClick: onToggleMaximize },
    { action: 'close' as const, label: '关闭', onClick: onClose },
  ]

  return (
    <div className="window-controls windows" role="group" aria-label="窗口控制">
      {controls.map(({ action, label, onClick }) => (
        <button
          key={action}
          type="button"
          className={`window-control-button ${action}`}
          onClick={onClick}
          title={label}
          aria-label={label}
        >
          <WindowControlIcon action={action} />
        </button>
      ))}
    </div>
  )
}

function isMacOSPlatform(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }

  return /^Mac/.test(navigator.platform) || /Macintosh|Mac OS X/.test(navigator.userAgent)
}

function getShortcutLabel(isMacOS: boolean, key: string, shift = false): string {
  if (isMacOS) {
    return `${shift ? '⇧' : ''}⌘${key}`
  }

  return `Ctrl+${shift ? 'Shift+' : ''}${key}`
}

interface TypographyControlProps {
  id: string
  title: string
  description: string
  fontFamily: ContentFontFamily
  fontSize: number
  onFontFamilyChange: (fontFamily: ContentFontFamily) => void
  onFontSizeChange: (fontSize: number) => void
}

function TypographyControl({
  id,
  title,
  description,
  fontFamily,
  fontSize,
  onFontFamilyChange,
  onFontSizeChange,
}: TypographyControlProps) {
  const familyId = `${id}-font-family`
  const sizeId = `${id}-font-size`

  return (
    <div className="settings-typography-row">
      <div className="settings-typography-label">
        <strong>{title}</strong>
        <small>{description}</small>
      </div>
      <label className="settings-field" htmlFor={familyId}>
        <span>字体</span>
        <select
          id={familyId}
          aria-label={`${title}字体`}
          value={fontFamily}
          style={{ fontFamily: CONTENT_FONT_STACKS[fontFamily] }}
          onChange={(event) => onFontFamilyChange(event.target.value as ContentFontFamily)}
        >
          {FONT_FAMILY_OPTIONS.map((option) => (
            <option
              key={option.value}
              value={option.value}
              style={{ fontFamily: CONTENT_FONT_STACKS[option.value] }}
            >
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label className="settings-field settings-font-size-field" htmlFor={sizeId}>
        <span>字号</span>
        <span className="settings-font-size-control">
          <input
            id={sizeId}
            type="range"
            min={MIN_CONTENT_FONT_SIZE}
            max={MAX_CONTENT_FONT_SIZE}
            step="1"
            aria-label={`${title}字号`}
            value={fontSize}
            onChange={(event) => onFontSizeChange(Number(event.target.value))}
          />
          <output htmlFor={sizeId}>{fontSize}px</output>
        </span>
      </label>
    </div>
  )
}

interface SettingsPageProps {
  /** 编辑器（源码视图）是否铺满宽度 */
  editorFullWidth: boolean
  /** 预览是否铺满宽度（默认阅读宽度） */
  previewFullWidth: boolean
  typography: TypographyPreferences
  /** 外观偏好：跟随系统 / 浅色 / 深色 */
  themePreference: ThemePreference
  isMacOS: boolean
  updateStatus: UpdateStatus
  onEditorWidthChange: (fullWidth: boolean) => void
  onPreviewWidthChange: (fullWidth: boolean) => void
  onTypographyChange: (preferences: Partial<TypographyPreferences>) => void
  onThemeChange: (theme: ThemePreference) => void
  onClearRecent: () => void
  onOpenRepository: () => void
  onCheckForUpdates: () => void
  onInstallUpdate: () => void
}

/** 宽度选择卡片的文案：同一套卡片用于预览与编辑器两组选项 */
const WIDTH_OPTION_TEXT = {
  full: {
    strong: '铺满',
    small: '充分利用区域宽度，左右保留 24px 间距',
  },
  reading: {
    strong: '默认阅读宽度',
    small: '正文居中显示，最大宽度 920px',
  },
} as const

function SettingsPage({
  editorFullWidth,
  previewFullWidth,
  typography,
  themePreference,
  isMacOS,
  updateStatus,
  onEditorWidthChange,
  onPreviewWidthChange,
  onTypographyChange,
  onThemeChange,
  onClearRecent,
  onOpenRepository,
  onCheckForUpdates,
  onInstallUpdate,
}: SettingsPageProps) {
  const [activeSection, setActiveSection] = useState<'editor' | 'about'>('editor')
  return (
    <section
      className={`settings-page ${isMacOS ? 'platform-macos' : 'platform-windows'}`}
      aria-labelledby="settings-page-title"
    >
      <aside className="settings-sidebar">
        <header className="settings-sidebar-header">
          <h1 id="settings-page-title">设置</h1>
        </header>
        <nav className="settings-navigation" aria-label="设置分类">
          <button
            type="button"
            className={`settings-navigation-item ${activeSection === 'editor' ? 'active' : ''}`}
            onClick={() => setActiveSection('editor')}
            aria-current={activeSection === 'editor' ? 'page' : undefined}
          >
            编辑
          </button>
          <button
            type="button"
            className={`settings-navigation-item ${activeSection === 'about' ? 'active' : ''}`}
            onClick={() => setActiveSection('about')}
            aria-current={activeSection === 'about' ? 'page' : undefined}
          >
            关于
          </button>
        </nav>
      </aside>

      <main className="settings-detail">
        {activeSection === 'editor' ? (
          <section className="settings-detail-section" aria-labelledby="editor-settings-title">
            <header className="settings-content-header">
              <h2 id="editor-settings-title">编辑</h2>
              <p>设置编辑与预览内容的显示宽度、字体和字号。</p>
            </header>
            <div className="settings-card">
              <div className="settings-card-heading">
                <h3>外观</h3>
                <p>选择应用的配色方案；阅读区、编辑器与界面会一起切换。</p>
              </div>
              <div className="settings-width-options" role="radiogroup" aria-label="外观">
                {(
                  [
                    ['system', '跟随系统', '与 Windows 或 macOS 的深浅色设置保持一致'],
                    ['light', '浅色', '始终使用浅色配色'],
                    ['dark', '深色', '始终使用深色配色，阅读区同步变暗'],
                  ] as Array<[ThemePreference, string, string]>
                ).map(([value, strong, small]) => (
                  <button
                    key={value}
                    type="button"
                    className={`settings-width-card ${themePreference === value ? 'selected' : ''}`}
                    role="radio"
                    aria-checked={themePreference === value}
                    onClick={() => onThemeChange(value)}
                  >
                    <span>
                      <strong>{strong}</strong>
                      <small>{small}</small>
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-card">
              <div className="settings-card-heading">
                <h3>内容宽度</h3>
                <p>预览与编辑器可以分别选择阅读宽度或铺满。</p>
              </div>
              <div className="settings-width-options" role="radiogroup" aria-label="预览宽度">
                {([false, true] as const).map((full) => (
                  <button
                    key={`preview-${full}`}
                    type="button"
                    className={`settings-width-card ${previewFullWidth === full ? 'selected' : ''}`}
                    role="radio"
                    aria-checked={previewFullWidth === full}
                    onClick={() => onPreviewWidthChange(full)}
                  >
                    <span
                      className={`settings-width-preview ${full ? 'full' : 'reading'}`}
                      aria-hidden="true"
                    >
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>
                      <strong>{WIDTH_OPTION_TEXT[full ? 'full' : 'reading'].strong}</strong>
                      <small>{WIDTH_OPTION_TEXT[full ? 'full' : 'reading'].small}</small>
                    </span>
                  </button>
                ))}
              </div>
              <p className="settings-width-caption">预览：阅读文章时的默认宽度。</p>
              <div className="settings-width-options" role="radiogroup" aria-label="编辑器宽度">
                {([true, false] as const).map((full) => (
                  <button
                    key={`editor-${full}`}
                    type="button"
                    className={`settings-width-card ${editorFullWidth === full ? 'selected' : ''}`}
                    role="radio"
                    aria-checked={editorFullWidth === full}
                    onClick={() => onEditorWidthChange(full)}
                  >
                    <span
                      className={`settings-width-preview ${full ? 'full' : 'reading'}`}
                      aria-hidden="true"
                    >
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>
                      <strong>{WIDTH_OPTION_TEXT[full ? 'full' : 'reading'].strong}</strong>
                      <small>{WIDTH_OPTION_TEXT[full ? 'full' : 'reading'].small}</small>
                    </span>
                  </button>
                ))}
              </div>
              <p className="settings-width-caption">编辑器：撰写与修改源码时的宽度。</p>
            </div>
            <div className="settings-card">
              <div className="settings-card-heading">
                <h3>最近打开</h3>
                <p>清空欢迎页展示的最近打开记录，不影响任何文件。</p>
              </div>
              <button type="button" className="settings-clear-button" onClick={onClearRecent}>
                清空最近打开
              </button>
            </div>
            <div className="settings-card settings-typography-card">
              <div className="settings-card-heading">
                <h3>字体与字号</h3>
                <p>源码编辑与预览使用同一套排版，切换视图时保持一致。</p>
              </div>
              <div className="settings-typography-options">
                <TypographyControl
                  id="content"
                  title="编辑与预览"
                  description="同步应用到 Markdown 源码和渲染后的正文"
                  fontFamily={typography.fontFamily}
                  fontSize={typography.fontSize}
                  onFontFamilyChange={(fontFamily) => onTypographyChange({ fontFamily })}
                  onFontSizeChange={(fontSize) => onTypographyChange({ fontSize })}
                />
              </div>
              <p className="settings-shortcut-hint">
                快捷缩放：<kbd>{isMacOS ? '⌘+' : 'Ctrl++'}</kbd>
                <kbd>{isMacOS ? '⌘-' : 'Ctrl+-'}</kbd>
                <span>恢复默认：</span>
                <kbd>{isMacOS ? '⌘0' : 'Ctrl+0'}</kbd>
              </p>
            </div>
            <div className="settings-card">
              <div className="settings-card-heading">
                <h3>段落换行</h3>
                <p>决定预览与导出如何处理段落内的单个换行。</p>
              </div>
              <div className="settings-width-options" role="radiogroup" aria-label="段落换行">
                <button
                  type="button"
                  className={`settings-width-card ${typography.paragraphBreak === 'break' ? 'selected' : ''}`}
                  role="radio"
                  aria-checked={typography.paragraphBreak === 'break'}
                  onClick={() => onTypographyChange({ paragraphBreak: 'break' })}
                >
                  <span>
                    <strong>显示为换行</strong>
                    <small>回车即换行，适合随手记录；与大多数笔记软件一致</small>
                  </span>
                </button>
                <button
                  type="button"
                  className={`settings-width-card ${typography.paragraphBreak === 'ignore' ? 'selected' : ''}`}
                  role="radio"
                  aria-checked={typography.paragraphBreak === 'ignore'}
                  onClick={() => onTypographyChange({ paragraphBreak: 'ignore' })}
                >
                  <span>
                    <strong>按标准 Markdown</strong>
                    <small>段落内单换行显示为空格，空行才是新段落；文档在其他平台渲染更一致</small>
                  </span>
                </button>
              </div>
            </div>
          </section>
        ) : (
          <section className="settings-detail-section" aria-labelledby="about-title">
            <header className="settings-content-header">
              <h2 id="about-title">关于 LightMarkit</h2>
              <p>版本信息、开源许可与软件更新。</p>
            </header>
            <div className="settings-card settings-about-card">
              <div className="about-dialog-hero">
                <div className="about-dialog-logo-frame">
                  <img className="about-dialog-logo" src={appIconUrl} alt="LightMarkit 图标" />
                </div>
                <p className="about-dialog-version">版本 {APP_VERSION}</p>
                <p className="about-dialog-description">
                  一款轻量、简洁的 Markdown 编辑器，支持所见即所得、文档大纲、Mermaid
                  图表与多格式导出。
                </p>
              </div>

              <div className="about-feature-grid" aria-label="产品特点">
                <div className="about-feature-card">
                  <span className="about-feature-icon" aria-hidden="true">
                    #
                  </span>
                  <div>
                    <h3>专注写作</h3>
                    <p>源码编辑与独立预览，输入位置清晰准确</p>
                  </div>
                </div>
                <div className="about-feature-card">
                  <span className="about-feature-icon" aria-hidden="true">
                    ↔
                  </span>
                  <div>
                    <h3>轻巧高效</h3>
                    <p>基于 Tauri 构建，快速启动、低资源占用</p>
                  </div>
                </div>
              </div>

              <div className="about-details">
                <div className="about-detail-row">
                  <span className="about-detail-label">开源许可</span>
                  <span className="about-detail-value">MIT License</span>
                </div>
                <div className="about-detail-row">
                  <span className="about-detail-label">项目主页</span>
                  <a
                    href={REPOSITORY_URL}
                    className="about-repository-link"
                    onClick={(event) => {
                      event.preventDefault()
                      onOpenRepository()
                    }}
                  >
                    GitHub
                  </a>
                </div>
                <div className="about-detail-row about-update-row">
                  <div>
                    <span className="about-detail-label">软件更新</span>
                    {updateStatus.state === 'latest' && (
                      <p role="status" className="about-update-status latest">
                        当前已是最新版本 v{updateStatus.version}
                      </p>
                    )}
                    {updateStatus.state === 'available' && (
                      <p role="status" className="about-update-status available">
                        发现新版本 v{updateStatus.version}
                      </p>
                    )}
                    {updateStatus.state === 'downloading' && (
                      <div className="about-update-progress" role="status" aria-live="polite">
                        <span>
                          正在下载 v{updateStatus.version}：{updateStatus.progress}%
                        </span>
                        <progress max="100" value={updateStatus.progress}>
                          {updateStatus.progress}%
                        </progress>
                      </div>
                    )}
                    {updateStatus.state === 'installing' && (
                      <p role="status" className="about-update-status available">
                        下载完成，正在验证签名并安装 v{updateStatus.version}…
                      </p>
                    )}
                    {updateStatus.state === 'error' && (
                      <p role="alert" className="about-update-status error">
                        {updateStatus.message}
                      </p>
                    )}
                  </div>
                  {updateStatus.state === 'available' ? (
                    <button type="button" className="about-update-button" onClick={onInstallUpdate}>
                      下载并安装
                    </button>
                  ) : updateStatus.state === 'downloading' ? (
                    <button type="button" className="about-update-button" disabled>
                      下载中 {updateStatus.progress}%
                    </button>
                  ) : updateStatus.state === 'installing' ? (
                    <button type="button" className="about-update-button" disabled>
                      正在安装…
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="about-update-button secondary"
                      onClick={onCheckForUpdates}
                      disabled={updateStatus.state === 'checking'}
                    >
                      {updateStatus.state === 'checking' ? '正在检查…' : '检查更新'}
                    </button>
                  )}
                </div>
              </div>

              <p className="about-dialog-footer">© 2026 zhtdbobo · 让 Markdown 写作更轻松</p>
            </div>
          </section>
        )}
      </main>
    </section>
  )
}

function findActiveOutlineId(items: OutlineItem[], line: number): string | null {
  let activeId: string | null = null

  for (const item of items) {
    if (item.line <= line) {
      activeId = item.id
    } else {
      break
    }
  }

  return activeId
}

/** 视口内用于判定“当前章节”的垂直探针位置（偏上，避免跳到过远的下一段） */
const VIEWPORT_PROBE_RATIO = 0.32

function getEditorViewportLine(view: EditorView): number {
  try {
    const probeOffset = Math.max(12, view.scrollDOM.clientHeight * VIEWPORT_PROBE_RATIO)
    const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + probeOffset)
    return view.state.doc.lineAt(block.from).number
  } catch {
    return 1
  }
}

function getEditorViewportTopLine(view: EditorView): number {
  try {
    const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 1)
    return view.state.doc.lineAt(block.from).number
  } catch {
    return 1
  }
}

function App() {
  const isMacOS = useMemo(() => isMacOSPlatform(), [])
  const openFileShortcut = getShortcutLabel(isMacOS, 'O')
  const openFolderShortcut = getShortcutLabel(isMacOS, 'O', true)
  const undoShortcut = getShortcutLabel(isMacOS, 'Z')
  const navBackShortcut = isMacOS ? '⌘[' : 'Alt+←'
  const navForwardShortcut = isMacOS ? '⌘]' : 'Alt+→'
  const [content, setContent] = useState('')
  const [viewMode, setViewMode] = useState<ViewMode>('edit')
  const [currentFile, setCurrentFilePath] = useState<string | null>(null)
  const [tabs, setTabs] = useState<EditorTab[]>(() => [createEditorTab({ id: 'tab-initial' })])
  const [activeTabId, setActiveTabId] = useState('tab-initial')
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [exportStatus, setExportStatus] = useState<OperationStatus>({ state: 'idle' })
  /** 最近打开（欢迎页展示；打开文件/文件夹成功时记录） */
  const [recentItems, setRecentItems] = useState<RecentItem[]>(loadRecentItems)
  useEffect(() => {
    persistRecentItems(recentItems)
  }, [recentItems])
  const [openedFolders, setOpenedFolders] = useState<FolderGroup[]>(() => {
    try {
      const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
      if (!raw) return []
      const parsed = JSON.parse(raw) as { openedFolders?: FolderGroup[] }
      return Array.isArray(parsed.openedFolders) ? parsed.openedFolders : []
    } catch {
      return []
    }
  })
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_LAYOUT_STORAGE_KEY)
      if (!raw) return 250
      const parsed = JSON.parse(raw) as { sidebarWidth?: number }
      if (typeof parsed.sidebarWidth !== 'number') return 250
      return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, parsed.sidebarWidth))
    } catch {
      return 250
    }
  })
  const [outlineWidth, setOutlineWidth] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_LAYOUT_STORAGE_KEY)
      if (!raw) return 260
      const parsed = JSON.parse(raw) as { outlineWidth?: number }
      if (typeof parsed.outlineWidth !== 'number') return 260
      return Math.max(MIN_OUTLINE_WIDTH, Math.min(MAX_OUTLINE_WIDTH, parsed.outlineWidth))
    } catch {
      return 260
    }
  })
  const [openMenu, setOpenMenu] = useState<ToolbarMenu>(null)
  const [isSettingsPageOpen, setIsSettingsPageOpen] = useState(false)
  const [canUndo, setCanUndo] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ state: 'idle' })
  const [fileError, setFileError] = useState<string | null>(null)
  const outlineItems = useMemo(() => extractMarkdownOutline(content), [content])
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null)
  const [isEditorFullWidth, setIsEditorFullWidth] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
      if (!raw) return true
      const parsed = JSON.parse(raw) as { editorWidthMode?: 'full' | 'reading' }
      return parsed.editorWidthMode !== 'reading'
    } catch {
      return true
    }
  })
  /**
   * 预览宽度：默认使用阅读宽度（正文列宽上限、居中），最大化窗口时不再把一行文字
   * 拉到上千像素。此前预览与编辑器共用同一个宽度开关；拆分后各自独立记忆。
   * 旧版本没有单独的预览字段——沿用当时共用的 editorWidthMode 作为初值，
   * 显式选过"铺满"的用户观感保持不变。
   */
  const [isPreviewFullWidth, setIsPreviewFullWidth] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
      if (!raw) return false
      const parsed = JSON.parse(raw) as {
        previewWidthMode?: 'full' | 'reading'
        editorWidthMode?: 'full' | 'reading'
      }
      const mode = parsed.previewWidthMode ?? parsed.editorWidthMode
      return mode === 'full'
    } catch {
      return false
    }
  })
  /** 文件树 / 大纲的显示偏好；窄窗口会临时自动折叠，偏好本身不受影响 */
  const [isFileSidebarPreferred, setIsFileSidebarPreferred] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_LAYOUT_STORAGE_KEY)
      if (!raw) return true
      const parsed = JSON.parse(raw) as { showFileSidebar?: boolean }
      return parsed.showFileSidebar !== false
    } catch {
      return true
    }
  })
  const [isOutlinePreferred, setIsOutlinePreferred] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_LAYOUT_STORAGE_KEY)
      if (!raw) return true
      const parsed = JSON.parse(raw) as { showOutline?: boolean }
      return parsed.showOutline !== false
    } catch {
      return true
    }
  })
  /** 视口宽度：驱动窄窗口自动折叠（窗口尺寸变化时更新） */
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window === 'undefined' ? 1200 : window.innerWidth
  )
  /** 专注模式：隐藏文件树、大纲与菜单区，只留正文与标签栏（不持久化） */
  const [isFocusMode, setIsFocusMode] = useState(false)
  /** 系统全屏状态（F11 切换） */
  const [isFullscreen, setIsFullscreen] = useState(false)
  /** 专注模式的只读镜像：供不随状态重建的 document 级键盘监听读取 */
  const isFocusModeRef = useRef(isFocusMode)
  useEffect(() => {
    isFocusModeRef.current = isFocusMode
  }, [isFocusMode])
  /** 设置页开关的只读镜像：Esc 的关闭优先级判断用 */
  const isSettingsPageOpenRef = useRef(isSettingsPageOpen)
  useEffect(() => {
    isSettingsPageOpenRef.current = isSettingsPageOpen
  }, [isSettingsPageOpen])

  /** 外观偏好：跟随系统（默认）/ 浅色 / 深色 */
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => {
    try {
      const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
      if (!raw) return 'system'
      const parsed = JSON.parse(raw) as { theme?: ThemePreference }
      return parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'system'
    } catch {
      return 'system'
    }
  })
  /** 系统当前是否深色（themePreference 为 system 时决定实际主题） */
  const [systemPrefersDark, setSystemPrefersDark] = useState(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  /** 解析后的实际主题：供 Mermaid 等渲染层使用 */
  const resolvedTheme: 'light' | 'dark' =
    themePreference === 'system' ? (systemPrefersDark ? 'dark' : 'light') : themePreference

  // 主题应用：写到 <html data-theme>（全部 CSS 按该属性切换），并声明原生控件的配色方案
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme
    document.documentElement.style.colorScheme = resolvedTheme
  }, [resolvedTheme])

  // 跟随系统时监听系统主题变化（用户在系统设置里切换深浅色，应用立即跟随）
  useEffect(() => {
    if (themePreference !== 'system') {
      return
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches)
    }
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [themePreference])
  const [typographyPreferences, setTypographyPreferences] =
    useState<TypographyPreferences>(loadTypographyPreferences)
  const autoSaveTimerRef = useRef<number | null>(null)
  const lastSyncedContentRef = useRef('')
  const contentRef = useRef('')
  const currentFileRef = useRef<string | null>(null)
  const headerActionsRef = useRef<HTMLElement | null>(null)
  const editorPanelRef = useRef<HTMLDivElement | null>(null)
  const previewPanelRef = useRef<HTMLDivElement | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)
  const editorViewsRef = useRef<Map<string, EditorView>>(new Map())
  const tabViewportRef = useRef<HTMLDivElement | null>(null)
  const tabElementRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const tabsRef = useRef(tabs)
  const activeTabIdRef = useRef(activeTabId)
  const availableUpdateRef = useRef<Update | null>(null)
  const isProgrammaticCloseRef = useRef(false)
  const activeOutlineIdRef = useRef<string | null>(null)
  const pendingViewScrollLineRef = useRef<number | null>(null)
  const fileLoadRequestRef = useRef(0)
  const systemOpenRequestRef = useRef(0)
  /** 最新视图模式的只读镜像，供不应随视图切换而重建的回调读取 */
  const viewModeRef = useRef(viewMode)
  /** 每个文件正在进行的保存；同一文件的保存按路径排队串行执行 */
  const saveInFlightRef = useRef<Map<string, Promise<void>>>(new Map())
  /** 保存失败后的自动重试定时器与已重试次数（每轮编辑最多自动重试一次） */
  const saveRetryTimerRef = useRef<number | null>(null)
  const saveRetryCountRef = useRef(0)
  /**
   * 文档导航历史：后退/前进沿「文档间跳转 + 页内锚点跳转」的轨迹往返。
   * index 指向当前所在的条目；发起新的跳转时截断其后的前进分支。
   */
  const [docNavHistory, setDocNavHistory] = useState<DocNavHistory>({
    entries: [],
    index: -1,
  })
  const docNavHistoryRef = useRef(docNavHistory)
  useEffect(() => {
    docNavHistoryRef.current = docNavHistory
  }, [docNavHistory])
  /** 后退/前进进行中的标记：导航自身的加载不再次入栈 */
  const isNavigatingDocRef = useRef(false)
  /** 待滚动到的标题锚点：由 Preview 在渲染完成后消费并回调置空 */
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null)
  /** 每个标签页最近一次磁盘同步请求的序号，用于丢弃被更新请求超越的过期读取结果 */
  const syncRequestRef = useRef<Map<string, number>>(new Map())
  /** 最近一次保存失败的说明与出错的标签页；保存成功或用户处理后清空 */
  const [saveError, setSaveError] = useState<{ tabId: string; message: string } | null>(null)
  /**
   * 本次会话的启动恢复（上次文档 + 文件夹列表）是否已完成。
   * 恢复完成前禁止把应用状态写回 localStorage：挂载瞬间 currentFile 还是初始值 null，
   * 若不加以阻止，持久化 effect 会先于恢复逻辑运行，把 localStorage 里保存的
   * "上次打开的文档"覆盖成 null，导致重启后永远恢复不回来。
   */
  const [isSessionRestored, setIsSessionRestored] = useState(false)
  /** 启动恢复只执行一次的守卫：恢复 effect 的依赖可能变化导致 effect 重跑，恢复不能重跑 */
  const hasSessionRestoreStartedRef = useRef(false)
  /**
   * 挂载瞬间是否处于"即将恢复上次文档"的状态（同步读取存储判断）。
   * 为 true 时正文区先留空：否则界面会先闪一下欢迎页、几十毫秒后再被文档替换。
   * 存储里没有上次文档时初值即为 false，首次渲染就是最终状态（空状态即欢迎页）。
   */
  const [isRestorePending, setIsRestorePending] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
      const parsed = raw ? (JSON.parse(raw) as { currentFile?: unknown }) : null
      return typeof parsed?.currentFile === 'string' && parsed.currentFile.length > 0
    } catch {
      return false
    }
  })

  const exportingPhase = exportStatus.state === 'exporting' ? exportStatus.phase : null

  useEffect(() => {
    if (!exportingPhase) return

    const phaseLimit = {
      preparing: 20,
      rendering: 70,
      writing: 98,
    }[exportingPhase]

    const timer = window.setInterval(() => {
      setExportStatus((current) => {
        if (current.state !== 'exporting' || current.phase !== exportingPhase) return current

        const progress = current.progress ?? 0
        if (progress >= phaseLimit) return current

        return {
          ...current,
          progress: Math.min(phaseLimit, progress + 1),
        }
      })
    }, 120)

    return () => window.clearInterval(timer)
  }, [exportingPhase])

  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  useEffect(() => {
    activeTabIdRef.current = activeTabId
  }, [activeTabId])

  useEffect(() => {
    viewModeRef.current = viewMode
  })

  const updateTabById = useCallback((tabId: string, updater: (tab: EditorTab) => EditorTab) => {
    setTabs((currentTabs) =>
      currentTabs.map((tab) => (tab.id === tabId ? updater(tab) : tab))
    )
  }, [])

  const updateActiveTab = useCallback(
    (updater: (tab: EditorTab) => EditorTab) => {
      updateTabById(activeTabIdRef.current, updater)
    },
    [updateTabById]
  )

  const setActiveContent = useCallback(
    (nextContent: string) => {
      contentRef.current = nextContent
      setContent(nextContent)
      updateActiveTab((tab) => ({ ...tab, content: nextContent }))
    },
    [updateActiveTab]
  )

  /**
   * 同一文件的保存在前端串行执行。
   *
   * 自动保存定时器、Ctrl+S、失焦保存、关闭窗口都会触发保存，彼此并不等待；两次保存
   * 同时写同一个文件时，较旧的内容可能后落盘。这里按文件路径把写入排成一条队列，
   * 后到的保存等前一次结束（无论成败）再开始。
   */
  const enqueueSave = useCallback((filePath: string, task: () => Promise<void>): Promise<void> => {
    const previous = saveInFlightRef.current.get(filePath) ?? Promise.resolve()
    const current = previous
      .catch(() => undefined)
      .then(task)
    saveInFlightRef.current.set(filePath, current)

    const forget = () => {
      if (saveInFlightRef.current.get(filePath) === current) {
        saveInFlightRef.current.delete(filePath)
      }
    }
    void current.then(forget, forget)

    return current
  }, [])

  /**
   * 执行一次写盘，成功后回写同步标记。成功返回 null，失败返回错误（不做任何提示或重试）。
   *
   * `base` 是该标签页上一次与磁盘同步的内容，Rust 端写盘前会确认磁盘内容仍等于它，
   * 不等则拒绝写入。传 null 表示跳过校验：用户明确选择覆盖，或在原位置重建已被删除的文件。
   */
  const attemptPersist = useCallback(
    async (tabId: string, base?: string | null): Promise<unknown> => {
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (!tab?.filePath) return new Error('The document has no file to save to')

      const filePath = tab.filePath
      const tabContent = tab.content
      const expectedBase = base === null ? undefined : base ?? tab.lastSyncedContent

      try {
        await enqueueSave(filePath, () => fileWrite(filePath, tabContent, expectedBase))
      } catch (error) {
        return error ?? new Error('Failed to save file')
      }

      // 写盘期间用户可能继续输入：只有内容没再变化时才把标签页标为"已保存"
      updateTabById(tabId, (current) =>
        current.filePath === filePath && current.content === tabContent
          ? {
              ...current,
              lastSyncedContent: tabContent,
              externalChangePending: false,
              fileMissing: false,
            }
          : current
      )
      if (currentFileRef.current === filePath && contentRef.current === tabContent) {
        lastSyncedContentRef.current = tabContent
      }

      return null
    },
    [enqueueSave, updateTabById]
  )

  /**
   * 保存失败后的统一处理。
   *
   * "磁盘已被其它程序改写"与"文件已不存在"不是写入错误，而是需要用户决定的状态：
   * 在标签页上打标记并暂停自动保存。其它错误（只读、被占用、磁盘满……）显示可重试的
   * 错误提示并自动重试一次——此前所有保存失败都只写控制台，用户会以为已经自动保存。
   */
  const handleSaveFailure = useCallback(
    (tabId: string, error: unknown) => {
      if (isWriteConflict(error) || isFileNotFound(error)) {
        updateTabById(tabId, (tab) => ({
          ...tab,
          externalChangePending: tab.externalChangePending || isWriteConflict(error),
          fileMissing: tab.fileMissing || isFileNotFound(error),
        }))
        setSaveStatus('idle')
        return
      }

      console.error('Failed to save file:', error)
      const tab = tabsRef.current.find((item) => item.id === tabId)
      setSaveStatus('error')
      setSaveError({
        tabId,
        message: `无法保存「${tab ? getTabLabel(tab) : '文档'}」：${describeFileError(error)}`,
      })

      // 持续性的写入失败（只读、被占用等）重试多少次都一样：每轮编辑只自动重试一次，
      // 之后由用户点击"重试"或继续编辑时再试，避免无休止地反复写盘
      if (saveRetryCountRef.current < 1) {
        saveRetryCountRef.current += 1
        if (saveRetryTimerRef.current) {
          window.clearTimeout(saveRetryTimerRef.current)
        }
        saveRetryTimerRef.current = window.setTimeout(() => {
          saveRetryTimerRef.current = null
          // 只重试当初失败的那个标签页，而且仅当它仍有未保存内容、且不需要用户先处理时
          const target = tabsRef.current.find((item) => item.id === tabId)
          if (target && hasUnsavedContent(target) && !isSavePaused(target)) {
            void attemptPersist(tabId).then((failure) => {
              if (failure === null) {
                setSaveStatus('saved')
                setSaveError(null)
              }
            })
          }
        }, SAVE_RETRY_DELAY_MS)
      }
    },
    [attemptPersist, updateTabById]
  )

  /**
   * 把某个标签页当前的内容写盘；失败时按 handleSaveFailure 的规则提示（或安排重试）。
   * 返回是否保存成功。参数含义见 attemptPersist。
   */
  const persistTab = useCallback(
    async (tabId: string, base?: string | null): Promise<boolean> => {
      const failure = await attemptPersist(tabId, base)
      if (failure === null) return true

      handleSaveFailure(tabId, failure)
      return false
    },
    [attemptPersist, handleSaveFailure]
  )

  /**
   * 用磁盘上的最新内容替换标签页内容，它同时成为新的"已同步"基线。
   * 只在标签页没有未保存修改、或用户选择了"重新加载"时调用。
   */
  const applyExternalContent = useCallback(
    (tabId: string, latestContent: string) => {
      // 编辑器会因 externalReloadCount 变化而重新挂载：先记下滚动位置，挂载后还原
      const view = editorViewsRef.current.get(tabId)
      const scrollTop = view?.scrollDOM.scrollTop

      if (tabId === activeTabIdRef.current) {
        lastSyncedContentRef.current = latestContent
        setActiveContent(latestContent)
      }
      updateTabById(tabId, (tab) => ({
        ...tab,
        content: latestContent,
        lastSyncedContent: latestContent,
        externalChangePending: false,
        fileMissing: false,
        externalReloadCount: tab.externalReloadCount + 1,
        editorScrollTop: scrollTop ?? tab.editorScrollTop,
      }))

      if (view && scrollTop !== undefined) {
        window.requestAnimationFrame(() => {
          const nextView = editorViewsRef.current.get(tabId)
          if (nextView) nextView.scrollDOM.scrollTop = scrollTop
        })
      }
    },
    [setActiveContent, updateTabById]
  )

  /**
   * 读取标签页对应文件的磁盘内容并同步到标签页：
   * - 内容没变 → 什么都不做；
   * - 标签页没有未保存修改 → 直接换成最新内容；
   * - 标签页有未保存修改 → 不能覆盖本地输入，标记"外部修改待处理"并交由用户决定。
   *
   * `waitForStable` 为真时，读完会观察一小段时间确认文件没有继续被写入；期间磁盘又变了
   * 就丢弃这次读到的内容并重读，保证应用的永远是完整的一版（用于事件驱动的刷新：
   * 其它程序的保存过程中存在截断、半写等中间态）。
   */
  const syncTabWithDisk = useCallback(
    async (tabId: string, waitForStable = false): Promise<void> => {
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (!tab?.filePath) return
      const filePath = tab.filePath
      const requestId = (syncRequestRef.current.get(tabId) ?? 0) + 1
      syncRequestRef.current.set(tabId, requestId)

      // 读取（以及随后的观察等待）期间，标签页可能已被关闭、换了文件，或有更新的读取请求
      const isCurrentRequest = () => {
        const currentTab = tabsRef.current.find((item) => item.id === tabId)
        return (
          syncRequestRef.current.get(tabId) === requestId && currentTab?.filePath === filePath
        )
      }

      // 最多重读 8 次：对方持续写入（例如一直在输出的日志类文件）时不能无限等下去
      const maxReads = waitForStable ? 8 : 1
      let latestContent = ''

      for (let readCount = 0; readCount < maxReads; readCount += 1) {
        try {
          latestContent = await fileRead(filePath)
        } catch (error) {
          if (isFileNotFound(error)) {
            // 文件被删除或移走：标记出来并暂停自动保存，而不是在下一次输入时静默重建它
            updateTabById(tabId, (current) =>
              current.fileMissing ? current : { ...current, fileMissing: true }
            )
            return
          }
          console.error('Failed to refresh file content:', error)
          return
        }
        if (!isCurrentRequest()) return

        if (!waitForStable || readCount === maxReads - 1) break

        await new Promise((resolve) => window.setTimeout(resolve, EXTERNAL_CHANGE_SETTLE_MS))
        if (!isCurrentRequest()) return
        try {
          if (await fileNeedsReload(filePath)) {
            // 读取之后磁盘又变了：刚才读到的可能只是写入过程中的中间态，丢弃并重读
            continue
          }
        } catch (error) {
          console.error('Failed to confirm the file has finished changing:', error)
        }
        if (!isCurrentRequest()) return
        break
      }

      const currentTab = tabsRef.current.find((item) => item.id === tabId)
      if (!currentTab || currentTab.filePath !== filePath) return

      if (latestContent === currentTab.lastSyncedContent) {
        // 内容与已知的一致（例如只是改了时间戳，或被删除的文件又回来了）
        if (currentTab.fileMissing || currentTab.externalChangePending) {
          updateTabById(tabId, (tab) => ({
            ...tab,
            fileMissing: false,
            externalChangePending: false,
          }))
        }
        return
      }

      if (currentTab.content !== currentTab.lastSyncedContent) {
        updateTabById(tabId, (tab) =>
          tab.externalChangePending ? tab : { ...tab, externalChangePending: true }
        )
        return
      }

      applyExternalContent(tabId, latestContent)
    },
    [applyExternalContent, updateTabById]
  )

  /**
   * 切换到某个标签页、或窗口重新获得焦点时调用：先用一次 stat 判断磁盘是否变过，
   * 没变就直接返回（不读文件内容，切换大文档依然轻快），变了才真正读取并同步。
   *
   * 这是事件监听之外的兜底：后台标签页的文件在切走期间被修改、监听器失效或事件丢失，
   * 都会在这里被发现。`rebuildWatcher` 用于窗口重新获得焦点的场景——磁盘变了而事件
   * 没有到，说明监听器可能已经失效（例如所在目录被删除后重建），顺手重建一次。
   */
  const refreshTabIfStale = useCallback(
    async (tabId: string, rebuildWatcher = false) => {
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (!tab?.filePath) return
      const filePath = tab.filePath

      try {
        if (!(await fileNeedsReload(filePath))) return
      } catch (error) {
        console.error('Failed to check the file for external changes:', error)
        return
      }

      const currentTab = tabsRef.current.find((item) => item.id === tabId)
      if (!currentTab || currentTab.filePath !== filePath) return

      if (rebuildWatcher && tabId === activeTabIdRef.current) {
        void watchCurrentFile(filePath, true).catch((error) => {
          console.error('Failed to restart the file watcher:', error)
        })
      }

      await syncTabWithDisk(tabId)
    },
    [syncTabWithDisk]
  )

  /**
   * 记住激活标签页离开时的视图模式与滚动位置。
   *
   * 视图模式从 ref 读取而不是放进依赖：本函数位于 switchToTab → loadFile 的依赖链上，
   * 一旦随 viewMode 重建，依赖 loadFile 的"启动恢复"等 effect 就会在每次切换视图时
   * 重跑，把激活标签页强行切回上次打开的文件。
   */
  const captureActiveTabPosition = useCallback(() => {
    const tabId = activeTabIdRef.current
    const activeView = editorViewsRef.current.get(activeTabIdRef.current)
    const previewScroller = previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')

    updateTabById(tabId, (tab) => ({
      ...tab,
      editorScrollTop: activeView?.scrollDOM.scrollTop ?? tab.editorScrollTop,
      previewScrollTop: previewScroller?.scrollTop ?? tab.previewScrollTop,
      viewMode: viewModeRef.current,
    }))
  }, [updateTabById])

  const switchToTab = useCallback(
    (tabId: string) => {
      if (tabId === activeTabIdRef.current) return

      // 用户主动切换 Tab 视为一次导航：作废所有在途的文件加载请求。
      // loadFile 内部有两个 await（文件读取与监听注册的 IPC 往返），若不在此作废，
      // 慢一步恢复的 loadFile 会在守卫之后继续执行，创建并激活它自己的 Tab，
      // 把用户刚选中的 Tab 抢走（表现为点击倒数第二个 Tab 却自动跳到最后一个）。
      // 注意：loadFile 自身经守卫校验后调用 switchToTab 的路径不受影响——
      // 其守卫均在调用前执行完毕，此递增只会作废其他更早的在途请求。
      fileLoadRequestRef.current += 1

      captureActiveTabPosition()
      const nextTab = tabsRef.current.find((tab) => tab.id === tabId)
      if (!nextTab) return

      activeTabIdRef.current = tabId
      setActiveTabId(tabId)
      contentRef.current = nextTab.content
      setContent(nextTab.content)
      currentFileRef.current = nextTab.filePath
      setCurrentFilePath(nextTab.filePath)
      lastSyncedContentRef.current = nextTab.lastSyncedContent
      setViewMode(nextTab.viewMode)
      const nextView = editorViewsRef.current.get(tabId)
      editorViewRef.current = nextView ?? null
      setCanUndo(nextView ? undoDepth(nextView.state) > 0 : false)

      // 切到一个已打开的文档时核对磁盘：它在后台期间可能被其它程序修改过，
      // 而那段时间里没有任何监听或记录。先比对磁盘戳，没变就不会产生任何文件读取。
      if (nextTab.filePath) {
        void refreshTabIfStale(tabId)
      }
    },
    [captureActiveTabPosition, refreshTabIfStale]
  )

  const switchTabByOffset = useCallback(
    (offset: number) => {
      const currentTabs = tabsRef.current
      if (currentTabs.length < 2) return

      const currentIndex = Math.max(
        0,
        currentTabs.findIndex((tab) => tab.id === activeTabIdRef.current)
      )
      const nextIndex = (currentIndex + offset + currentTabs.length) % currentTabs.length
      switchToTab(currentTabs[nextIndex].id)
    },
    [switchToTab]
  )

  useEffect(() => {
    const viewport = tabViewportRef.current
    const activeElement = tabElementRefs.current.get(activeTabId)
    if (!viewport || !activeElement) return

    const elementLeft = activeElement.offsetLeft
    const elementRight = elementLeft + activeElement.offsetWidth
    const viewportLeft = viewport.scrollLeft
    const viewportRight = viewportLeft + viewport.clientWidth

    if (elementLeft < viewportLeft) {
      viewport.scrollLeft = elementLeft
    } else if (elementRight > viewportRight) {
      viewport.scrollLeft = elementRight - viewport.clientWidth
    }
  }, [activeTabId, tabs])

  const updateUndoAvailability = useCallback((view: EditorView | null = editorViewRef.current) => {
    setCanUndo(view ? undoDepth(view.state) > 0 : false)
  }, [])

  const adjustContentFontSize = useCallback((change: number) => {
    setTypographyPreferences((current) => ({
      ...current,
      fontSize: normalizeFontSize(
        current.fontSize + change,
        DEFAULT_TYPOGRAPHY_PREFERENCES.fontSize
      ),
    }))
  }, [])

  const resetContentFontSize = useCallback(() => {
    setTypographyPreferences((current) => ({
      ...current,
      fontSize: DEFAULT_TYPOGRAPHY_PREFERENCES.fontSize,
    }))
  }, [])

  const handleToggleViewMode = useCallback(() => {
    const editorView = editorViewRef.current
    const previewScroller =
      previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')

    pendingViewScrollLineRef.current =
      viewMode === 'edit' && editorView
        ? getEditorViewportTopLine(editorView)
        : previewScroller
          ? resolvePreviewSourceLine(previewScroller, 0)
          : null

    const nextMode = viewMode === 'edit' ? 'preview' : 'edit'
    updateActiveTab((tab) => ({ ...tab, viewMode: nextMode }))
    setViewMode(nextMode)
  }, [updateActiveTab, viewMode])

  useEffect(() => {
    contentRef.current = content
    setTabs((currentTabs) => {
      let changed = false
      const nextTabs = currentTabs.map((tab) => {
        if (tab.id !== activeTabIdRef.current || tab.content === content) return tab
        changed = true
        return { ...tab, content }
      })
      return changed ? nextTabs : currentTabs
    })
  }, [content])

  useEffect(() => {
    currentFileRef.current = currentFile
  }, [currentFile])

  useEffect(() => {
    try {
      localStorage.setItem(
        APP_LAYOUT_STORAGE_KEY,
        JSON.stringify({
          sidebarWidth,
          outlineWidth,
          showFileSidebar: isFileSidebarPreferred,
          showOutline: isOutlinePreferred,
        })
      )
    } catch {
      // ignore storage failures
    }
  }, [sidebarWidth, outlineWidth, isFileSidebarPreferred, isOutlinePreferred])

  // 视口宽度跟踪：窗口被拖窄/拉大时驱动侧栏的自动折叠与恢复
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // 全屏状态同步：用户可能不经过本应用的按钮退出全屏（Esc、系统手势、原生菜单），
  // 窗口尺寸变化后向系统查询一次真实状态，保证标题栏按钮的开关态准确
  useEffect(() => {
    let disposed = false
    let timer: number | null = null
    let unlisten: (() => void) | undefined

    void getCurrentWindow()
      .onResized(() => {
        if (timer) window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          void getCurrentWindow()
            .isFullscreen()
            .then((fullscreen) => {
              if (!disposed) setIsFullscreen(fullscreen)
            })
            .catch(() => {})
        }, 200)
      })
      .then((unsubscribe) => {
        if (disposed) {
          unsubscribe()
          return
        }
        unlisten = unsubscribe
      })

    return () => {
      disposed = true
      if (timer) window.clearTimeout(timer)
      unlisten?.()
    }
  }, [])

  // 面板实际可见性 = 用户偏好 ∧ 非专注模式 ∧ 未触发窄窗自动折叠。
  // 自动折叠是临时的：偏好原样保存，窗口拉大后面板自动恢复。
  const isFileSidebarVisible =
    !isFocusMode && isFileSidebarPreferred && windowWidth >= FILE_SIDEBAR_AUTO_COLLAPSE_WIDTH
  const isOutlineVisible =
    !isFocusMode && isOutlinePreferred && windowWidth >= OUTLINE_AUTO_COLLAPSE_WIDTH

  /** 标题栏 / 视图菜单：切换文件树栏的显示偏好 */
  const handleToggleFileSidebar = useCallback(() => {
    setIsFileSidebarPreferred((preferred) => !preferred)
  }, [])

  /** 标题栏 / 视图菜单：切换大纲栏的显示偏好 */
  const handleToggleOutline = useCallback(() => {
    setIsOutlinePreferred((preferred) => !preferred)
  }, [])

  /** F8 / 视图菜单：进入或退出专注模式（只留正文与标签栏） */
  const handleToggleFocusMode = useCallback(() => {
    setIsFocusMode((enabled) => !enabled)
  }, [])

  /** F11 / 视图菜单：进入或退出系统全屏 */
  const handleToggleFullscreen = useCallback(async () => {
    try {
      const appWindow = getCurrentWindow()
      const next = !(await appWindow.isFullscreen())
      await appWindow.setFullscreen(next)
      setIsFullscreen(next)
    } catch (error) {
      console.error('Failed to toggle fullscreen:', error)
    }
  }, [])

  useEffect(() => {
    // 启动恢复完成前不落盘，避免把尚未恢复的初始状态（currentFile 为 null）写进存储
    if (!isSessionRestored) {
      return
    }
    try {
      localStorage.setItem(
        APP_STATE_STORAGE_KEY,
        JSON.stringify({
          openedFolders: openedFolders.map((folder) => ({
            name: folder.name,
            path: folder.path,
            files: [],
          })),
          editorWidthMode: isEditorFullWidth ? 'full' : 'reading',
          previewWidthMode: isPreviewFullWidth ? 'full' : 'reading',
          typography: typographyPreferences,
          theme: themePreference,
          currentFile,
        })
      )
    } catch {
      // ignore storage failures
    }
  }, [
    isSessionRestored,
    openedFolders,
    isEditorFullWidth,
    isPreviewFullWidth,
    typographyPreferences,
    themePreference,
    currentFile,
  ])

  const runToolbarAction = useCallback((action: () => unknown | Promise<unknown>) => {
    setOpenMenu(null)
    void action()
  }, [])

  const handleUndo = useCallback(() => {
    const view = editorViewsRef.current.get(activeTabIdRef.current) ?? editorViewRef.current

    if (!view || viewMode !== 'edit' || isSettingsPageOpen) {
      updateUndoAvailability(null)
      return
    }

    undo(view)
    view.focus()
    updateUndoAvailability(view)
  }, [isSettingsPageOpen, updateUndoAvailability, viewMode])

  const handleMinimizeWindow = useCallback(() => {
    void getCurrentWindow().minimize()
  }, [])

  const handleToggleMaximizeWindow = useCallback(() => {
    void getCurrentWindow().toggleMaximize()
  }, [])

  /**
   * 标题栏指针按下处理：拖拽窗口 + 手动双击检测（最大化/还原）。
   *
   * 为什么不用 onDoubleClick：第一次按下会立即调用 startDragging()，
   * 原生窗口拖拽循环（Windows 的 WM_NCLBUTTONDOWN 模态循环）会吞掉后续的
   * 第二次点击与 DOM dblclick 事件，导致双击最大化永远无法触发。
   * 因此在这里手动做双击判定：两次按下间隔 ≤500ms（对齐系统双击时间）
   * 且位置偏移 ≤6px（对齐系统双击区域）视为双击，直接调用 toggleMaximize。
   */
  const lastTitleBarPressRef = useRef<{ time: number; x: number; y: number } | null>(null)
  const handleDragWindow = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) {
      return
    }

    const target = event.target
    if (
      target instanceof Element &&
      target.closest('button, [role="menu"], .menu-panel, .window-controls')
    ) {
      return
    }

    const now = Date.now()
    const previousPress = lastTitleBarPressRef.current
    const isDoubleClick =
      previousPress !== null &&
      now - previousPress.time <= 500 &&
      Math.abs(event.clientX - previousPress.x) <= 6 &&
      Math.abs(event.clientY - previousPress.y) <= 6

    if (isDoubleClick) {
      // 双击：重置记录并切换最大化/还原，不再启动拖拽
      lastTitleBarPressRef.current = null
      void getCurrentWindow().toggleMaximize()
      return
    }

    lastTitleBarPressRef.current = { time: now, x: event.clientX, y: event.clientY }
    void getCurrentWindow().startDragging()
  }, [])

  const loadFile = useCallback(
    async (filePath: string, options: { recordRecent?: boolean } = {}) => {
    const requestId = ++fileLoadRequestRef.current

    // 已打开的文件：直接切换 Tab 即可，跳过整文件磁盘读取
    // （旧实现先 fileRead 再查 Tab，读取结果对已有 Tab 完全被丢弃，
    // 大文件切换时的卡顿部分来源于这次无用 IO）。
    // 外部修改不会因此被漏掉：切换时 switchToTab 会比对磁盘戳，变了才重读。
    const existingTab = tabsRef.current.find((tab) => tab.filePath === filePath)

    if (existingTab) {
      if (existingTab.id !== activeTabIdRef.current) {
        // switchToTab 同步完成 UI 切换（内部处理滚动位置捕获与在途请求作废）
        switchToTab(existingTab.id)
        // Rust 端当前文件状态随后台同步，不阻塞切换
        await setCurrentFile(filePath)
      } else {
        // 点击当前文件：同步 Rust 端状态，并核对磁盘（文件可能在外部被修改过）
        await setCurrentFile(filePath)
        void refreshTabIfStale(existingTab.id)
      }
      setFileError(null)
      return
    }

    const fileContent = await fileRead(filePath)

    if (requestId !== fileLoadRequestRef.current) {
      return
    }

    await setCurrentFile(filePath)

    if (requestId !== fileLoadRequestRef.current) {
      return
    }

    captureActiveTabPosition()
    const currentTab = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
    const shouldReuseBlankTab = currentTab && currentTab.filePath === null && currentTab.content === ''
    // 打开 Markdown 文件默认进入预览模式（Tab 记忆该模式，切回时保持一致）
    const nextTab = createEditorTab({
      filePath,
      content: fileContent,
      lastSyncedContent: fileContent,
      viewMode: 'preview',
    })

    if (shouldReuseBlankTab) {
      const reusedTab = { ...nextTab, id: activeTabIdRef.current }
      setTabs((currentTabs) =>
        currentTabs.map((tab) => (tab.id === activeTabIdRef.current ? reusedTab : tab))
      )
    } else {
      setTabs((currentTabs) => [...currentTabs, nextTab])
      activeTabIdRef.current = nextTab.id
      setActiveTabId(nextTab.id)
    }

    setContent(fileContent)
    contentRef.current = fileContent
    lastSyncedContentRef.current = fileContent
    currentFileRef.current = filePath
    setCurrentFilePath(filePath)
    setViewMode('preview')
    setFileError(null)

    // 打开成功即记入"最近打开"（欢迎页展示）；重复打开同一路径会置顶刷新。
    // 启动恢复不算一次"打开"：否则用户清空最近列表后，重启恢复的文档又会出现在里面
    if (options.recordRecent !== false) {
      setRecentItems((items) =>
        addRecentItem(items, { type: 'file', path: filePath, name: getPathBaseName(filePath) })
      )
    }
    },
    [captureActiveTabPosition, refreshTabIfStale, switchToTab]
  )

  // 打开文件
  const handleOpenFile = useCallback(async () => {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: 'Markdown',
            extensions: ['md', 'markdown'],
          },
        ],
      })

      if (selected && typeof selected === 'string') {
        await loadFile(selected)
      }
    } catch (error) {
      console.error('Failed to open file:', error)
      setFileError(`无法打开文件：${getErrorMessage(error)}`)
    }
  }, [loadFile])

  // 打开文件夹
  /**
   * 把若干文件夹扫描后加入侧栏（对话框选择、欢迎页最近记录、拖放共用）。
   * 成功加入的文件夹记入"最近打开"。
   */
  const addFoldersByPaths = useCallback(async (folderPaths: string[]) => {
    const scannedFolders = await Promise.all(
      folderPaths.map(async (folderPath) => {
        const files = await scanFolder(folderPath)
        return {
          name: getPathBaseName(folderPath),
          path: folderPath,
          files,
        }
      })
    )

    setOpenedFolders((folders) => {
      const nextFolders = [...folders]

      scannedFolders.forEach((folder) => {
        const existingIndex = nextFolders.findIndex((item) => item.path === folder.path)

        if (existingIndex >= 0) {
          nextFolders[existingIndex] = folder
        } else {
          nextFolders.push(folder)
        }
      })

      return nextFolders
    })

    scannedFolders.forEach((folder) => {
      setRecentItems((items) =>
        addRecentItem(items, { type: 'folder', path: folder.path, name: folder.name })
      )
    })
  }, [])

  const handleOpenFolder = useCallback(async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: true,
      })

      const selectedFolders = (Array.isArray(selected) ? selected : [selected]).filter(
        (folderPath): folderPath is string =>
          typeof folderPath === 'string' && folderPath.length > 0
      )

      if (selectedFolders.length > 0) {
        await addFoldersByPaths(selectedFolders)
      }
    } catch (error) {
      console.error('Failed to open folder:', error)
      setFileError(`无法打开文件夹：${getErrorMessage(error)}`)
    }
  }, [addFoldersByPaths])

  // 从文件列表选择文件
  const handleFileSelect = useCallback(
    async (filePath: string) => {
      try {
        await loadFile(filePath)
      } catch (error) {
        console.error('Failed to open file from list:', error)
        setFileError(`无法打开文件：${getErrorMessage(error)}`)
      }
    },
    [loadFile]
  )

  /**
   * 打开预览里的文档间链接（相对 .md 链接与页内锚点），并记录导航历史。
   *
   * 入栈策略：目标追加到「截断前进分支之后的轨迹」末尾；若轨迹末端不是当前文档
   * （例如刚从后退位置发起新跳转），先把当前位置补进轨迹，保证后退能回到出发点。
   * 同一文档内的锚点跳转同样入栈，后退/前进因此可以在锚点之间往返。
   */
  const handleOpenDocLink = useCallback(
    async (link: ResolvedDocLink) => {
      const currentPath = currentFileRef.current
      const historyBefore = docNavHistoryRef.current

      setDocNavHistory((history) => {
        const entries = history.entries.slice(0, history.index + 1)
        const last = entries[entries.length - 1]
        const currentEntry: DocNavEntry | null = currentPath
          ? { path: currentPath, anchor: null }
          : null

        if (currentEntry && (!last || last.path !== currentEntry.path || last.anchor !== null)) {
          entries.push(currentEntry)
        }
        entries.push({ path: link.path, anchor: link.anchor })

        const trimmed =
          entries.length > DOC_NAV_HISTORY_LIMIT
            ? entries.slice(entries.length - DOC_NAV_HISTORY_LIMIT)
            : entries

        return { entries: trimmed, index: trimmed.length - 1 }
      })

      try {
        await loadFile(link.path)
        // 锚点为 null 时无需滚动（loadFile 已切到目标文档顶部语义由滚动位置继承）
        setPendingAnchor(link.anchor)
      } catch {
        // 目标不存在（或读取失败）：留在当前文档，并把刚才入栈的目标撤掉
        setFileError(`找不到文件「${getPathBaseName(link.path)}」，请确认它是否被移动或删除`)
        setDocNavHistory(historyBefore)
      }
    },
    [loadFile]
  )

  /**
   * 后退 / 前进：沿导航历史移动一格。
   * 目标与当前是同一文档时只滚动锚点（无锚点回到顶部）；否则载入目标文档。
   * 载入失败时提示并回退历史指针，用户停留在原处。
   */
  const navigateDocHistory = useCallback(
    (direction: 'back' | 'forward') => {
      const history = docNavHistoryRef.current
      const nextIndex = direction === 'back' ? history.index - 1 : history.index + 1
      const entry = history.entries[nextIndex]
      if (!entry) return

      setDocNavHistory((current) => ({ ...current, index: nextIndex }))
      isNavigatingDocRef.current = true

      const finishNavigation = () => {
        isNavigatingDocRef.current = false
      }

      if (entry.path === currentFileRef.current) {
        setPendingAnchor(entry.anchor)
        if (!entry.anchor) {
          const previewScroller = document.querySelector('.preview-container')
          if (previewScroller instanceof HTMLElement) {
            previewScroller.scrollTop = 0
          }
        }
        finishNavigation()
        return
      }

      void loadFile(entry.path)
        .then(() => {
          setPendingAnchor(entry.anchor)
          finishNavigation()
        })
        .catch(() => {
          setFileError(`找不到文件「${getPathBaseName(entry.path)}」，请确认它是否被移动或删除`)
          setDocNavHistory((current) => ({ ...current, index: history.index }))
          finishNavigation()
        })
    },
    [loadFile]
  )

  const handleNavDocBack = useCallback(() => navigateDocHistory('back'), [navigateDocHistory])
  const handleNavDocForward = useCallback(() => navigateDocHistory('forward'), [navigateDocHistory])

  const handleNewTab = useCallback(() => {
    // 新建空白 Tab 同样是一次用户导航：作废在途加载，避免其恢复后抢占新 Tab
    fileLoadRequestRef.current += 1
    captureActiveTabPosition()
    const nextTab = createEditorTab()
    setTabs((currentTabs) => [...currentTabs, nextTab])
    activeTabIdRef.current = nextTab.id
    setActiveTabId(nextTab.id)
    setContent('')
    contentRef.current = ''
    currentFileRef.current = null
    setCurrentFilePath(null)
    lastSyncedContentRef.current = ''
    setViewMode('edit')
  }, [captureActiveTabPosition])

  /** 当没有其它标签页还在使用某个文件时，释放它在 Rust 端占用的格式快照。 */
  const releaseSnapshotIfUnused = useCallback((filePath: string, exceptTabId?: string) => {
    const stillUsed = tabsRef.current.some(
      (tab) => tab.filePath === filePath && tab.id !== exceptTabId
    )
    if (stillUsed) return
    void releaseFile(filePath).catch((error) => {
      console.error('Failed to release the file snapshot:', error)
    })
  }, [])

  /**
   * 把指定标签页的内容另存为新文件，成功时返回新路径，取消或失败返回 null。
   *
   * 写入的是标签页当前内容，且不做版本校验（是否覆盖已有文件由保存对话框确认）。
   * 若目标路径已被另一个标签页打开：对方有未保存修改（或正是激活标签页）时拒绝并提示，
   * 否则两个标签页会指向同一个文件并互相覆盖；对方没有未保存内容时直接关闭它，
   * 由本标签页接管该文件。
   */
  const saveTabAs = useCallback(
    async (tabId: string): Promise<string | null> => {
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (!tab) return null
      const previousPath = tab.filePath
      const tabContent = tab.content

      let selected: string | null
      try {
        selected = await save({
          defaultPath: getExportFileName(tabContent, previousPath, 'md'),
          filters: [
            {
              name: 'Markdown',
              extensions: ['md', 'markdown'],
            },
          ],
        })
      } catch (error) {
        console.error('Failed to save file:', error)
        setFileError(`无法保存文件：${getErrorMessage(error)}`)
        return null
      }

      if (!selected) return null

      try {
        const conflictingTab = tabsRef.current.find(
          (item) => item.id !== tabId && item.filePath === selected
        )
        if (conflictingTab) {
          if (
            conflictingTab.id === activeTabIdRef.current ||
            hasUnsavedContent(conflictingTab)
          ) {
            setFileError(
              `「${getTabLabel(conflictingTab)}」已在另一个标签页中打开且有未保存的修改，请先处理该标签页`
            )
            return null
          }

          editorViewsRef.current.delete(conflictingTab.id)
          setTabs((currentTabs) =>
            currentTabs.filter((item) => item.id !== conflictingTab.id)
          )
        }

        await enqueueSave(selected, () => fileWrite(selected, tabContent))
      } catch (error) {
        console.error('Failed to save file:', error)
        setFileError(`无法保存文件：${getErrorMessage(error)}`)
        return null
      }

      // 同步标记记为"刚保存的内容"：保存对话框打开期间如果继续输入了，标签页仍然是有修改的状态
      updateTabById(tabId, (current) => ({
        ...current,
        filePath: selected,
        lastSyncedContent: tabContent,
        externalChangePending: false,
        fileMissing: false,
      }))

      if (tabId === activeTabIdRef.current) {
        lastSyncedContentRef.current = tabContent
        currentFileRef.current = selected
        setCurrentFilePath(selected)
      }
      await setCurrentFile(selected)

      if (previousPath && previousPath !== selected) {
        releaseSnapshotIfUnused(previousPath, tabId)
      }
      console.log('File saved as:', selected)
      return selected
    },
    [enqueueSave, releaseSnapshotIfUnused, updateTabById]
  )

  /**
   * 关闭标签页。有未落盘内容时先保存，而不是静默丢弃：
   * - 文件标签页保存失败（只读、冲突、文件已被删除）时切换过去并提示，标签页保持打开；
   * - 未命名文档没有自动保存，弹出"另存为"由用户决定，取消则不关闭。
   */
  const handleCloseTab = useCallback(
    async (event: React.SyntheticEvent, tabId: string) => {
      event.stopPropagation()
      // 关闭 Tab 后会激活相邻 Tab，同样是一次用户导航：作废在途加载避免抢占
      fileLoadRequestRef.current += 1

      const closingTab = tabsRef.current.find((tab) => tab.id === tabId)
      if (!closingTab) return

      let closingPath = closingTab.filePath

      if (hasUnsavedContent(closingTab)) {
        if (closingTab.filePath) {
          const saved = await persistTab(tabId)
          if (!saved) {
            if (tabId !== activeTabIdRef.current) switchToTab(tabId)
            return
          }
        } else {
          if (tabId !== activeTabIdRef.current) switchToTab(tabId)
          const savedPath = await saveTabAs(tabId)
          if (!savedPath) return
          closingPath = savedPath
        }
      }

      const currentTabs = tabsRef.current
      const closingIndex = currentTabs.findIndex((tab) => tab.id === tabId)
      if (closingIndex < 0) return

      if (closingPath) {
        releaseSnapshotIfUnused(closingPath, tabId)
      }

      editorViewsRef.current.delete(tabId)

      if (currentTabs.length === 1) {
        // 关闭最后一个标签页即回到空状态：导航历史里已没有可往返的文档
        setDocNavHistory({ entries: [], index: -1 })
        const nextTab = createEditorTab()
        setTabs([nextTab])
        activeTabIdRef.current = nextTab.id
        setActiveTabId(nextTab.id)
        setContent('')
        contentRef.current = ''
        currentFileRef.current = null
        setCurrentFilePath(null)
        lastSyncedContentRef.current = ''
        setViewMode('edit')
        return
      }

      const nextTabs = currentTabs.filter((tab) => tab.id !== tabId)
      setTabs(nextTabs)

      // 保存失败提示条指向的标签页被关闭后，"重试 / 另存为"都已无从执行，同步收起提示
      setSaveError((error) => (error && error.tabId === tabId ? null : error))

      // 导航历史中指向被关闭文档的条目一并失效，避免后退/前进跳到已关闭的文档
      if (closingPath) {
        setDocNavHistory((history) => {
          const keptEntries: DocNavEntry[] = []
          let keptBeforeIndex = 0
          history.entries.forEach((entry, entryIndex) => {
            if (entry.path === closingPath) return
            keptEntries.push(entry)
            if (entryIndex < history.index) keptBeforeIndex += 1
          })

          if (keptEntries.length === history.entries.length) {
            return history
          }

          return {
            entries: keptEntries,
            index: keptEntries.length === 0 ? -1 : Math.min(keptBeforeIndex, keptEntries.length - 1),
          }
        })
      }

      if (tabId !== activeTabIdRef.current) return

      const nextTab = nextTabs[Math.max(0, closingIndex - 1)] ?? nextTabs[0]
      activeTabIdRef.current = nextTab.id
      setActiveTabId(nextTab.id)
      setContent(nextTab.content)
      contentRef.current = nextTab.content
      currentFileRef.current = nextTab.filePath
      setCurrentFilePath(nextTab.filePath)
      lastSyncedContentRef.current = nextTab.lastSyncedContent
      setViewMode(nextTab.viewMode)
    },
    [persistTab, releaseSnapshotIfUnused, saveTabAs, switchToTab]
  )

  const handleFolderClose = useCallback((folderPath: string) => {
    setOpenedFolders((folders) => folders.filter((folder) => folder.path !== folderPath))
  }, [])

  /**
   * 没有任何实际内容的未命名文档 = 欢迎页状态：
   * 首次启动、关闭全部标签页、恢复失败回到空状态。
   */
  const showWelcome =
    !isRestorePending && tabs.length === 1 && tabs[0].filePath === null && tabs[0].content === ''

  /** 欢迎页：点击一条最近记录。目标已失效时移除该条并提示 */
  const handleOpenRecentItem = useCallback(
    async (item: RecentItem) => {
      try {
        if (item.type === 'file') {
          await loadFile(item.path)
        } else {
          await addFoldersByPaths([item.path])
        }
      } catch (error) {
        console.error('Failed to open recent item:', error)
        setRecentItems((items) => removeRecentItem(items, item.path))
        setFileError(`无法打开「${item.name}」，已从最近列表移除`)
      }
    },
    [addFoldersByPaths, loadFile]
  )

  /** 欢迎页：移除单条最近记录 */
  const handleRemoveRecentItem = useCallback((item: RecentItem) => {
    setRecentItems((items) => removeRecentItem(items, item.path))
  }, [])

  /**
   * 处理拖入的路径：文件夹加入侧栏、Markdown 文件依次打开（激活最后一个）、
   * 其余文件提示不支持。任何一类失败都继续处理剩余条目。
   */
  const handleDroppedPaths = useCallback(
    async (paths: string[]) => {
      const outcome = await classifyDropPaths(paths, classifyPath)

      for (const folderPath of outcome.folders) {
        try {
          await addFoldersByPaths([folderPath])
        } catch (error) {
          console.error('Failed to open dropped folder:', error)
          setFileError(`无法打开文件夹「${getPathBaseName(folderPath)}」`)
        }
      }

      for (const filePath of outcome.markdownFiles) {
        try {
          await loadFile(filePath)
        } catch (error) {
          console.error('Failed to open dropped file:', error)
          setFileError(`无法打开文件「${getPathBaseName(filePath)}」`)
        }
      }

      if (outcome.unsupported.length > 0) {
        setFileError(
          `仅支持 Markdown 文件（.md / .markdown），已忽略 ${outcome.unsupported.length} 个其它条目`
        )
      }
    },
    [addFoldersByPaths, loadFile]
  )

  /** 拖放悬停遮罩：拖入时显示"松开以打开"，离开 / 放下时隐藏 */
  const [isDragOver, setIsDragOver] = useState(false)

  /** 快速打开浮层（Ctrl+P） */
  const [isQuickOpen, setIsQuickOpen] = useState(false)

  /** 快速打开候选：已打开文件夹的全部 Markdown 文件，含任意深度的子目录 */
  const quickOpenFiles = useMemo(() => collectOpenableFiles(openedFolders), [openedFolders])

  const handleQuickOpenFile = useCallback(
    (path: string) => {
      void loadFile(path).catch((error) => {
        console.error('Failed to open file from quick open:', error)
        setFileError(`无法打开文件「${getPathBaseName(path)}」`)
      })
    },
    [loadFile]
  )

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (disposed) {
          return
        }

        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setIsDragOver(true)
        } else if (event.payload.type === 'drop') {
          setIsDragOver(false)
          void handleDroppedPaths(event.payload.paths)
        } else {
          setIsDragOver(false)
        }
      })
      .then((unsubscribe) => {
        if (disposed) {
          unsubscribe()
          return
        }
        unlisten = unsubscribe
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [handleDroppedPaths])

  /** 设置页：清空最近打开 */
  const handleClearRecentItems = useCallback(() => {
    clearRecentItems()
    setRecentItems([])
  }, [])

  const handleSidebarResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault()

      const startX = event.clientX
      const startWidth = sidebarWidth

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const nextWidth = startWidth + moveEvent.clientX - startX
        setSidebarWidth(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, nextWidth)))
      }

      const handlePointerUp = () => {
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
      }

      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
    },
    [sidebarWidth]
  )

  const handleOutlineResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault()

      const startX = event.clientX
      const startWidth = outlineWidth

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const nextWidth = startWidth + (startX - moveEvent.clientX)
        setOutlineWidth(Math.max(MIN_OUTLINE_WIDTH, Math.min(MAX_OUTLINE_WIDTH, nextWidth)))
      }

      const handlePointerUp = () => {
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
      }

      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
    },
    [outlineWidth]
  )

  // 导出 HTML
  const handleExportHtml = useCallback(async () => {
    const format: OperationFormat = 'HTML'
    setExportStatus({ state: 'exporting', format, progress: 0, phase: 'preparing' })

    try {
      const filePath = await save({
        defaultPath: getExportFileName(content, currentFile, 'html'),
        filters: [
          {
            name: 'HTML',
            extensions: ['html'],
          },
        ],
      })

      if (!filePath) {
        setExportStatus({ state: 'idle' })
        return
      }

      if (filePath) {
        setExportStatus({ state: 'exporting', format, progress: 20, phase: 'rendering' })
        // 渲染 Markdown 为 HTML
        const htmlContent = await renderMarkdownToExportHtml(content, {
          currentFile,
          softBreak: typographyPreferences.paragraphBreak,
        })

        // 获取文档标题（从当前文件名或内容的第一个标题）
        let title = 'LightMarkit Document'
        if (currentFile) {
          title = currentFile.split(/[\\/]/).pop()?.replace(/\.md$/, '') || title
        } else {
          const firstHeading = content.match(/^#\s+(.+)$/m)
          if (firstHeading) {
            title = firstHeading[1]
          }
        }

        setExportStatus({ state: 'exporting', format, progress: 70, phase: 'writing' })
        await exportHtml(filePath, htmlContent, title)
        setExportStatus({ state: 'completed', format, filePath })
        console.log('HTML exported successfully:', filePath)
      }
    } catch (error) {
      console.error('Failed to export HTML:', error)
      setExportStatus({ state: 'error', format, message: getErrorMessage(error) })
    }
  }, [content, currentFile, typographyPreferences.paragraphBreak])

  // 导出 PDF
  const handleExportPdf = useCallback(async () => {
    const format: OperationFormat = 'PDF'
    setExportStatus({ state: 'exporting', format, progress: 0, phase: 'preparing' })

    try {
      const filePath = await save({
        defaultPath: getExportFileName(content, currentFile, 'pdf'),
        filters: [
          {
            name: 'PDF',
            extensions: ['pdf'],
          },
        ],
      })

      if (!filePath) {
        setExportStatus({ state: 'idle' })
        return
      }

      if (filePath) {
        setExportStatus({ state: 'exporting', format, progress: 20, phase: 'rendering' })
        // 渲染 Markdown 为 HTML
        const htmlContent = await renderMarkdownToExportHtml(content, {
          currentFile,
          softBreak: typographyPreferences.paragraphBreak,
        })

        // 获取文档标题
        let title = 'LightMarkit Document'
        if (currentFile) {
          title = currentFile.split(/[\\/]/).pop()?.replace(/\.md$/, '') || title
        } else {
          const firstHeading = content.match(/^#\s+(.+)$/m)
          if (firstHeading) {
            title = firstHeading[1]
          }
        }

        setExportStatus({ state: 'exporting', format, progress: 70, phase: 'writing' })
        await exportPdf(filePath, htmlContent, title)
        setExportStatus({ state: 'completed', format, filePath })
        console.log('PDF exported successfully:', filePath)
      }
    } catch (error) {
      console.error('Failed to export PDF:', error)
      setExportStatus({ state: 'error', format, message: getErrorMessage(error) })
    }
  }, [content, currentFile, typographyPreferences.paragraphBreak])

  /**
   * 严格校验当前文档是否存在未保存修改。
   *
   * 判定规则（两组同源状态各自比较，禁止跨 Tab 混比）：
   * 1. 全局 ref 组（contentRef vs lastSyncedContentRef）判定一致 → 未修改；
   * 2. 全局组判定有差异时，再读取激活 Tab 自身的 content 与 lastSyncedContent 复核：
   *    仅当 Tab 状态是"新鲜的"（content 与全局内容一致）且自身已同步时才否决——
   *    这说明全局标记被在途保存或切换竞态污染出了"假脏"状态；
   *    若 Tab 状态尚未刷新（落后于全局内容），以全局组为准，避免误拦真实编辑。
   *
   * 所有保存入口（自动保存、快捷键、失焦、关闭窗口）必须先通过本校验，
   * 一行未改绝不写盘。
   */
  const hasUnsavedChanges = useCallback(() => {
    if (contentRef.current === lastSyncedContentRef.current) {
      return false
    }

    const activeTab = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
    if (
      activeTab &&
      activeTab.content === contentRef.current &&
      activeTab.lastSyncedContent === activeTab.content
    ) {
      return false
    }

    return true
  }, [])

  // 另存为（激活标签页）
  const handleSaveAsFile = useCallback(async (): Promise<boolean> => {
    const savedPath = await saveTabAs(activeTabIdRef.current)
    return savedPath !== null
  }, [saveTabAs])

  /** 激活标签页是否处于"暂停自动保存"的状态（见 isSavePaused）。 */
  const isAutoSavePaused = useCallback(() => {
    const activeTab = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
    return activeTab ? isSavePaused(activeTab) : false
  }, [])

  // 保存文件
  const handleSaveFile = useCallback(async (): Promise<boolean> => {
    if (!currentFile) {
      return handleSaveAsFile()
    }

    // 所有保存入口最终都经过这里。严格校验修改状态：内容未变化时不触碰磁盘，
    // 避免只切换视图、窗口失焦或关闭窗口就刷新文件时间戳并被 Git/文件监视器误判。
    if (!hasUnsavedChanges()) {
      return true
    }

    // 闭包捕获的 (content, currentFile) 可能落后于实时 refs（定时器或异步回调竞态），
    // 两者不一致说明文档已被切换，放弃本次保存，交给重新武装的防抖定时器处理
    if (currentFile !== currentFileRef.current || content !== contentRef.current) {
      return true
    }

    // 外部修改待处理 / 文件已被删除时不写盘：此时写盘要么覆盖其它程序的修改，
    // 要么把被删掉的文件重建出来。本地修改保留在标签页里，等用户决定。
    if (isAutoSavePaused()) {
      return false
    }

    // 写盘前固化本次要写入的文件与内容，写盘期间发生的一切切换都以固化的值为准。
    // persistTab 会带上"上次与磁盘同步的内容"做版本校验，磁盘已被改写时拒绝保存。
    setSaveStatus('saving')
    const saved = await persistTab(activeTabIdRef.current)

    if (saved) {
      setSaveStatus('saved')
      setSaveError(null)
      console.log('File saved successfully')

      // 提示显示一段时间后复位；期间如果又开始了一次新的保存则保持新状态
      setTimeout(() => {
        setSaveStatus((status) => (status === 'saved' ? 'idle' : status))
      }, 1200)
    }

    return saved
  }, [currentFile, content, handleSaveAsFile, hasUnsavedChanges, isAutoSavePaused, persistTab])

  // 组件卸载时取消尚未触发的保存重试，避免它再去写一个已经不存在的标签页
  useEffect(
    () => () => {
      if (saveRetryTimerRef.current) {
        clearTimeout(saveRetryTimerRef.current)
        saveRetryTimerRef.current = null
      }
    },
    []
  )
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    void listen<string>('system-menu-action', (event) => {
      if (disposed) {
        return
      }

      setOpenMenu(null)

      switch (event.payload) {
        case 'open-file':
          setIsSettingsPageOpen(false)
          void handleOpenFile()
          break
        case 'open-folder':
          setIsSettingsPageOpen(false)
          void handleOpenFolder()
          break
        case 'save-file':
          void handleSaveFile()
          break
        case 'export-html':
          setIsSettingsPageOpen(false)
          void handleExportHtml()
          break
        case 'export-pdf':
          setIsSettingsPageOpen(false)
          void handleExportPdf()
          break
        case 'toggle-view':
          setIsSettingsPageOpen(false)
          handleToggleViewMode()
          break
        case 'toggle-file-sidebar':
          handleToggleFileSidebar()
          break
        case 'toggle-outline':
          handleToggleOutline()
          break
        case 'toggle-fullscreen':
          void handleToggleFullscreen()
          break
        case 'toggle-focus-mode':
          handleToggleFocusMode()
          break
        case 'settings':
          setIsSettingsPageOpen(true)
          break
        default:
          break
      }
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe()
        return
      }
      unlisten = unsubscribe
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [
    handleExportHtml,
    handleExportPdf,
    handleOpenFile,
    handleOpenFolder,
    handleSaveFile,
    handleToggleFileSidebar,
    handleToggleFocusMode,
    handleToggleFullscreen,
    handleToggleOutline,
    handleToggleViewMode,
  ])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    void listen<string>('open-file-requested', (event) => {
      if (disposed) {
        return
      }

      systemOpenRequestRef.current += 1
      setOpenMenu(null)
      setIsSettingsPageOpen(false)
      void loadFile(event.payload).catch((error) => {
        console.error('Failed to open file requested by the system:', error)
        setFileError(`无法打开文件：${getErrorMessage(error)}`)
      })
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe()
        return
      }
      unlisten = unsubscribe

      void markFrontendReady().catch((error) => {
        console.error('Failed to mark frontend ready:', error)
      })
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [loadFile])

  /**
   * 把所有标签页里尚未落盘的内容写到磁盘，逐个处理，同一时刻只写一个文件。
   *
   * 返回 false 表示有内容没能保存（保存失败、外部修改待处理、用户取消了另存为）：
   * 此时已经切换到对应的标签页并给出了提示，调用方不应继续关闭窗口或退出。
   *
   * 此前关闭窗口只处理激活文档。而切换标签页会取消尚未触发的自动保存，后台标签页里
   * "有修改但还没保存"的内容、以及从不自动保存的未命名文档，都会在关窗时静默丢失。
   */
  const flushUnsavedTabs = useCallback(async (): Promise<boolean> => {
    // 先取消尚未触发的自动保存，避免它与下面的保存并发写同一个文件
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }

    for (const tab of tabsRef.current) {
      if (!hasUnsavedContent(tab)) continue

      if (tab.filePath) {
        if (!(await persistTab(tab.id))) {
          if (tab.id !== activeTabIdRef.current) switchToTab(tab.id)
          return false
        }
      } else {
        // 未命名文档没有自动保存：先切到它，让"另存为"对话框对应到用户看得见的文档
        if (tab.id !== activeTabIdRef.current) switchToTab(tab.id)
        if (!(await saveTabAs(tab.id))) return false
      }
    }

    return true
  }, [persistTab, saveTabAs, switchToTab])

  const handleCloseWindow = useCallback(async () => {
    if (!(await flushUnsavedTabs())) {
      return
    }

    isProgrammaticCloseRef.current = true
    await getCurrentWindow().destroy()
  }, [flushUnsavedTabs])

  useEffect(() => {
    let unlisten: (() => void) | undefined

    void getCurrentWindow()
      .onCloseRequested((event) => {
        if (isProgrammaticCloseRef.current) {
          return
        }

        event.preventDefault()
        void handleCloseWindow()
      })
      .then((unsubscribe) => {
        unlisten = unsubscribe
      })

    return () => {
      unlisten?.()
    }
  }, [handleCloseWindow])

  // 自动保存：内容变更后 500ms 防抖触发
  useEffect(() => {
    // 清除之前的定时器
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
    }

    // 只有在有当前文件时才启用自动保存
    if (!currentFile) {
      return
    }

    // 严格校验修改状态：一行未改绝不进入防抖队列
    // （外部同步写入、纯切换文档都不应触发保存）
    if (!hasUnsavedChanges()) {
      return
    }

    // 外部修改待处理 / 文件已被删除时不自动保存：等用户决定，本地修改留在标签页里
    if (isAutoSavePaused()) {
      return
    }

    // 新一轮编辑：重新允许保存失败后自动重试一次
    saveRetryCountRef.current = 0

    // 设置 500ms 防抖
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null
      handleSaveFile()
    }, 500)

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current)
      }
    }
  }, [content, currentFile, handleSaveFile, hasUnsavedChanges, isAutoSavePaused])

  // 窗口失焦/关闭前强制保存
  useEffect(() => {
    const handleBeforeUnload = async (e: BeforeUnloadEvent) => {
      if (currentFile && hasUnsavedChanges()) {
        e.preventDefault()
        await handleSaveFile()
      }
    }

    const handleVisibilityChange = async () => {
      if (document.hidden && currentFile && hasUnsavedChanges()) {
        await handleSaveFile()
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [currentFile, handleSaveFile, hasUnsavedChanges])

  // 加载当前文件 + 恢复上次文件夹（整个流程只在首次挂载时执行一次）
  useEffect(() => {
    // effect 的依赖（loadFile）可能随其它状态变化而更新身份，导致 effect 重跑；
    // 恢复是"一次性"动作，用 ref 保证即使 effect 重跑也不会再恢复一遍
    if (hasSessionRestoreStartedRef.current) {
      return
    }
    hasSessionRestoreStartedRef.current = true

    const loadCurrentFile = async () => {
      const systemOpenRequest = systemOpenRequestRef.current

      try {
        let path = await getCurrentFile()

        if (!path) {
          try {
            const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
            if (raw) {
              const parsed = JSON.parse(raw) as { currentFile?: string | null }
              if (typeof parsed.currentFile === 'string' && parsed.currentFile.length > 0) {
                path = parsed.currentFile
              }
            }
          } catch {
            // ignore
          }
        }

        if (path && systemOpenRequestRef.current === systemOpenRequest) {
          await loadFile(path, { recordRecent: false })
        }
      } catch (error) {
        console.error('Failed to load current file:', error)
        setFileError(`无法恢复上次打开的文件：${getErrorMessage(error)}`)
      }
    }

    const restoreFolders = async () => {
      try {
        const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
        if (!raw) {
          return
        }

        const parsed = JSON.parse(raw) as { openedFolders?: FolderGroup[] }
        const folders = Array.isArray(parsed.openedFolders) ? parsed.openedFolders : []
        if (folders.length === 0) {
          return
        }

        const restored = await Promise.all(
          folders.map(async (folder) => {
            try {
              const files = await scanFolder(folder.path)
              return {
                name: folder.name || getPathBaseName(folder.path),
                path: folder.path,
                files,
              }
            } catch {
              return null
            }
          })
        )

        setOpenedFolders(restored.filter((folder): folder is FolderGroup => folder !== null))
      } catch (error) {
        console.error('Failed to restore folders:', error)
      }
    }

    // 恢复全部结束后再放行状态持久化：此时 currentFile / openedFolders 已是恢复结果，
    // 首次写盘不会破坏 localStorage 里保存的"上次打开的文档"。
    // 文档与文件夹两路恢复互不依赖，并行执行（串行会让大文件的加载拖慢文件树出现）。
    void (async () => {
      try {
        await Promise.all([loadCurrentFile(), restoreFolders()])
      } finally {
        setIsSessionRestored(true)
        setIsRestorePending(false)
      }
    })()
  }, [loadFile])

  // 使用当前平台的主修饰键：Windows/Linux 为 Ctrl，macOS 为 Command。
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const hasPrimaryModifier = isMacOS ? e.metaKey : e.ctrlKey

      if (hasPrimaryModifier && ['+', '=', 'Add'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        adjustContentFontSize(1)
        return
      }

      if (hasPrimaryModifier && ['-', '_', 'Subtract'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        adjustContentFontSize(-1)
        return
      }

      if (hasPrimaryModifier && e.key === '0') {
        e.preventDefault()
        e.stopPropagation()
        resetContentFontSize()
        return
      }

      // 后退 / 前进：Windows/Linux 为 Alt+←/→，macOS 为 ⌘[ / ⌘]
      if (
        isMacOS
          ? hasPrimaryModifier && (e.key === '[' || e.key === ']')
          : e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
      ) {
        e.preventDefault()
        e.stopPropagation()
        if (isMacOS ? e.key === '[' : e.key === 'ArrowLeft') {
          handleNavDocBack()
        } else {
          handleNavDocForward()
        }
        return
      }

      // 模式切换快捷键（Ctrl+E / ⌘E）
      if (hasPrimaryModifier && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        e.stopPropagation()
        handleToggleViewMode()
        return
      }

      if (hasPrimaryModifier && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.stopPropagation()
        handleUndo()
        return
      }

      // 打开文件夹快捷键
      if (hasPrimaryModifier && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        handleOpenFolder()
        return
      }

      // 打开文件快捷键
      if (hasPrimaryModifier && !e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        handleOpenFile()
        return
      }

      // 新建文档快捷键（欢迎页与工具栏入口一致）
      if (hasPrimaryModifier && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        e.stopPropagation()
        handleNewTab()
        return
      }

      // 快速打开（本版用作文件模糊搜索；命令面板日后再定快捷键）
      if (hasPrimaryModifier && !e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        e.stopPropagation()
        setIsQuickOpen((open) => !open)
        return
      }

      // 保存文件快捷键
      if (hasPrimaryModifier && e.key.toLowerCase() === 's') {
        e.preventDefault()
        handleSaveFile()
      }

      // F11 全屏（浏览器的默认行为已被阻止）
      if (e.key === 'F11') {
        e.preventDefault()
        e.stopPropagation()
        void handleToggleFullscreen()
        return
      }

      // F8 专注模式
      if (e.key === 'F8') {
        e.preventDefault()
        e.stopPropagation()
        handleToggleFocusMode()
      }
    }

    // 使用捕获阶段抢先处理 Ctrl/Command+/，避免 CodeMirror 将它解释为“注释当前行”
    // 并向文档写入 <!-- -->。
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [
    adjustContentFontSize,
    handleNavDocBack,
    handleNavDocForward,
    handleNewTab,
    handleOpenFile,
    handleOpenFolder,
    handleSaveFile,
    handleToggleFocusMode,
    handleToggleFullscreen,
    handleToggleViewMode,
    handleUndo,
    isMacOS,
    resetContentFontSize,
  ])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target

      if (!(target instanceof Node) || !headerActionsRef.current?.contains(target)) {
        setOpenMenu(null)
      }
    }

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenu(null)
        // 设置页优先关闭；两者都没打开时 Esc 退出专注模式
        if (isSettingsPageOpenRef.current) {
          setIsSettingsPageOpen(false)
        } else if (isFocusModeRef.current) {
          setIsFocusMode(false)
        }
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleEscape)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [])

  /**
   * 懒挂载编辑器：Tab 首次进入编辑模式时才创建 CodeMirror 实例。
   * 打开文件默认进入预览模式，此前每个新 Tab 一打开就会挂载
   * CodeMirror 并解析全文——既拖慢文档打开速度（切换卡顿来源之一），
   * 也浪费内存；标记一旦置位终身保持，已挂载的编辑器保留撤销栈与光标。
   */
  useEffect(() => {
    if (viewMode !== 'edit') {
      return
    }

    // updater 幂等：已挂载时返回原引用，React 直接跳过更新，不会级联渲染
    // eslint-disable-next-line react-hooks/set-state-in-effect
    updateTabById(activeTabId, (tab) =>
      tab.editorMounted ? tab : { ...tab, editorMounted: true }
    )
  }, [viewMode, activeTabId, updateTabById])

  /**
   * 切换 Tab 或切换视图模式后恢复该 Tab 记忆的滚动位置。
   *
   * 注意：依赖只允许是 [activeTabId, viewMode]。此前依赖误写为包含 tabs，
   * 导致每次输入（tab.content 变化）都会触发本 effect，把编辑器滚动条
   * 强制设回记录位置（表现为输入任何字符滚动条跳顶 + 界面闪烁）。
   * tab 数据改从 tabsRef 读取：内容编辑不会改动 editorScrollTop/previewScrollTop，
   * 在切换时机读取最新值即可满足原语义。
   */
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const tab = tabsRef.current.find((item) => item.id === activeTabId)
      if (!tab) return

      const view = editorViewsRef.current.get(activeTabId)
      if (view) {
        view.scrollDOM.scrollTop = tab.editorScrollTop
      }

      const previewScroller = previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')
      if (previewScroller) {
        previewScroller.scrollTop = tab.previewScrollTop
      }
    })

    return () => window.cancelAnimationFrame(frame)
  }, [activeTabId, viewMode])

  const handleOutlineItemClick = useCallback(
    (item: OutlineItem) => {
      activeOutlineIdRef.current = item.id
      setActiveOutlineId(item.id)

      if (viewMode === 'preview') {
        const previewScroller =
          previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')
        if (!previewScroller) return

        const nextScrollTop = previewScrollTopForSourceLine(previewScroller, item.line)
        if (nextScrollTop !== null) {
          previewScroller.scrollTop = nextScrollTop
        }
        return
      }

      const view = editorViewRef.current
      if (!view) return

      const lineNumber = Math.min(Math.max(item.line, 1), view.state.doc.lines)
      const lineInfo = view.state.doc.line(lineNumber)
      view.dispatch({ selection: { anchor: lineInfo.from, head: lineInfo.from } })
      view.focus()
      view.requestMeasure({
        read: () => editorScrollTopForLine(view.scrollDOM, view, lineNumber),
        write: (scrollTop) => {
          view.scrollDOM.scrollTop = scrollTop
        },
      })
    },
    [viewMode]
  )

  useEffect(() => {
    const line = pendingViewScrollLineRef.current
    if (line === null) return

    const frame = window.requestAnimationFrame(() => {
      if (viewMode === 'preview') {
        const previewScroller =
          previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')
        if (!previewScroller) return

        const exactScrollTop = previewScrollTopForSourceLine(previewScroller, line)
        const anchors = exactScrollTop === null ? collectPreviewAnchors(previewScroller) : []
        const nextScrollTop =
          exactScrollTop ??
          (anchors.length > 0 ? previewScrollTopForLine(anchors, line, previewScroller) : null)
        if (nextScrollTop !== null) {
          previewScroller.scrollTop = nextScrollTop
          pendingViewScrollLineRef.current = null
        }
        return
      }

      const view = editorViewRef.current
      if (!view) return

      view.requestMeasure({
        read: () => editorScrollTopForLine(view.scrollDOM, view, line),
        write: (scrollTop) => {
          view.scrollDOM.scrollTop = scrollTop
          pendingViewScrollLineRef.current = null
        },
      })
    })

    return () => window.cancelAnimationFrame(frame)
  }, [viewMode])

  // 外部修改监听：监听器始终对准"当前激活的文档"，事件经防抖、确认文件写稳后再同步
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    let debounceTimer: number | null = null

    // 把要监听的文件明确交给 Rust 端。此前这里调用的是无参命令，由 Rust 端自己记着
    // "上一次打开的文件"；而点击标签页切换文档并不会更新那份记录，于是监听器一直停在
    // 旧文件上，当前文档的外部修改根本检测不到。未命名文档传 null，停止监听。
    void watchCurrentFile(currentFile).catch((error) => {
      console.error('Failed to start file watcher:', error)
    })

    if (!currentFile) {
      return () => {
        disposed = true
      }
    }

    void listen<string>('file-changed', (event) => {
      if (disposed) {
        return
      }

      // 事件可能在切换文档后才到达，本处理器闭包捕获的 currentFile 已过期，
      // 守卫一律用实时 ref 判断事件文件是否仍是当前激活文件
      const filePath = event.payload
      if (filePath !== currentFileRef.current) {
        return
      }

      // 激活 Tab 必须仍归属于事件文件，防止状态读取错位
      const activeTabId = activeTabIdRef.current
      const activeTab = tabsRef.current.find((tab) => tab.id === activeTabId)
      if (!activeTab || activeTab.filePath !== filePath) {
        return
      }

      // 防抖：其它程序保存一次文件会产生多个事件，等事件安静下来只读一次盘。
      // 同步按标签页进行并自带"标签页仍存在且仍是同一文件"的校验，所以即使防抖期间
      // 用户切到了别的文档，读到的内容也只会落到它自己所属的标签页上。
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        // waitForStable：读完再观察一小段时间，确认对方已经写完才应用，避免显示半截内容
        void syncTabWithDisk(activeTabId, true)
      }, EXTERNAL_CHANGE_DEBOUNCE_MS)
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe()
        return
      }
      unlisten = unsubscribe
    })

    return () => {
      disposed = true
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
      }
      unlisten?.()
    }
  }, [currentFile, syncTabWithDisk])

  // 窗口重新获得焦点 / 从后台切回时核对当前文档。
  // 监听器可能失效（所在目录被删除后重建）、事件可能在窗口隐藏期间丢失，
  // 这里用一次 stat 兜底：磁盘没变就不会产生任何文件读取。
  useEffect(() => {
    let lastCheckAt = 0

    const checkActiveTab = () => {
      // focus 与 visibilitychange 常在切回窗口的同一时刻先后触发，做一次节流
      const now = Date.now()
      if (now - lastCheckAt < 300) return
      lastCheckAt = now

      const tab = tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      if (tab?.filePath) {
        void refreshTabIfStale(tab.id, true)
      }
    }

    const handleVisibilityChange = () => {
      if (!document.hidden) checkActiveTab()
    }

    window.addEventListener('focus', checkActiveTab)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      window.removeEventListener('focus', checkActiveTab)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [refreshTabIfStale])

  const updateActiveOutlineFromLine = useCallback(
    (line: number) => {
      const nextId = findActiveOutlineId(outlineItems, line)
      if (nextId === activeOutlineIdRef.current) {
        return
      }

      activeOutlineIdRef.current = nextId
      setActiveOutlineId(nextId)

      if (!nextId) {
        return
      }

      const activeButton = document.querySelector<HTMLButtonElement>(
        `[data-outline-id="${nextId}"]`
      )
      if (!activeButton) {
        return
      }

      const list = activeButton.closest('.outline-list') as HTMLElement | null
      if (list) {
        const listRect = list.getBoundingClientRect()
        const itemRect = activeButton.getBoundingClientRect()
        const offset =
          itemRect.top - listRect.top - listRect.height / 2 + itemRect.height / 2 + list.scrollTop
        list.scrollTo({ top: Math.max(0, offset), behavior: 'smooth' })
      } else {
        activeButton.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    },
    [outlineItems]
  )

  // 根据当前单栏视图的滚动位置更新大纲高亮。
  useEffect(() => {
    const editorScroller = editorPanelRef.current?.querySelector<HTMLElement>('.cm-scroller')
    const previewScroller =
      previewPanelRef.current?.querySelector<HTMLElement>('.preview-container')
    const view = editorViewRef.current

    const refreshHighlight = () => {
      if (viewMode === 'edit' && view) {
        updateActiveOutlineFromLine(getEditorViewportLine(view))
        return
      }

      if (!previewScroller) {
        return
      }

      const previewLine = resolvePreviewSourceLine(previewScroller)
      if (previewLine !== null) {
        updateActiveOutlineFromLine(previewLine)
      }
    }

    let rafId: number | null = null
    const scheduleRefresh = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        refreshHighlight()
      })
    }

    refreshHighlight()
    editorScroller?.addEventListener('scroll', scheduleRefresh, { passive: true })
    previewScroller?.addEventListener('scroll', scheduleRefresh, { passive: true })

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
      }
      editorScroller?.removeEventListener('scroll', scheduleRefresh)
      previewScroller?.removeEventListener('scroll', scheduleRefresh)
    }
  }, [viewMode, content, outlineItems, updateActiveOutlineFromLine])

  const handleCheckForUpdates = async () => {
    setUpdateStatus({ state: 'checking' })

    try {
      await availableUpdateRef.current?.close()
      availableUpdateRef.current = await check({ timeout: UPDATE_CHECK_TIMEOUT_MS })

      if (availableUpdateRef.current) {
        setUpdateStatus({ state: 'available', version: availableUpdateRef.current.version })
      } else {
        setUpdateStatus({ state: 'latest', version: APP_VERSION })
      }
    } catch (error) {
      console.error('检查更新失败', error)
      availableUpdateRef.current = null
      setUpdateStatus({ state: 'error', message: getUpdateErrorMessage(error) })
    }
  }

  const handleInstallUpdate = async () => {
    const update = availableUpdateRef.current
    if (updateStatus.state !== 'available' || !update) return

    const version = update.version
    let downloadedBytes = 0
    let contentLength: number | undefined
    setUpdateStatus({ state: 'downloading', version, progress: 0 })

    // 安装更新会直接重启进程（Windows 上安装器启动后本进程立即退出），不经过关闭窗口的
    // 保存流程：先把所有标签页里未落盘的内容保存好，否则会随进程一起丢失
    if (!(await flushUnsavedTabs())) {
      setUpdateStatus({ state: 'available', version })
      return
    }

    try {
      await update.downloadAndInstall((event: DownloadEvent) => {
        if (event.event === 'Started') {
          downloadedBytes = 0
          contentLength = event.data.contentLength
          setUpdateStatus({ state: 'downloading', version, progress: 0 })
          return
        }

        if (event.event === 'Progress') {
          downloadedBytes += event.data.chunkLength
          const progress = contentLength
            ? Math.min(99, Math.round((downloadedBytes / contentLength) * 100))
            : 0
          setUpdateStatus({ state: 'downloading', version, progress })
          return
        }

        setUpdateStatus({ state: 'installing', version })
      })

      await relaunch()
    } catch (error) {
      console.error('下载或安装更新失败', error)
      setUpdateStatus({ state: 'error', message: getUpdateErrorMessage(error) })
    }
  }

  /** 用户点击"重试"：清掉失败状态，立刻再保存一次当初保存失败的那个标签页 */
  const handleRetrySave = useCallback(() => {
    const tabId = saveError?.tabId ?? activeTabIdRef.current
    setSaveError(null)
    saveRetryCountRef.current = 0
    void attemptPersist(tabId).then((failure) => {
      if (failure === null) {
        setSaveStatus('saved')
        return
      }
      handleSaveFailure(tabId, failure)
    })
  }, [attemptPersist, handleSaveFailure, saveError])

  /**
   * 用户点击"另存为…"：保存失败时（只读、被占用、权限不足等），把未落盘的内容
   * 换一个可写的路径保存。原文件保持不动，标签页此后指向新路径。
   * 只有保存成功才收起失败提示；用户取消对话框时提示保留，避免误以为问题已解决。
   */
  const handleSaveErrorSaveAs = useCallback(() => {
    const tabId = saveError?.tabId
    if (!tabId) return
    void saveTabAs(tabId).then((savedPath) => {
      if (savedPath) {
        setSaveError(null)
        setSaveStatus('saved')
      }
    })
  }, [saveError, saveTabAs])

  /** 关闭保存失败提示条：同步复位标题栏的"保存失败"状态，两者保持一致 */
  const handleDismissSaveError = useCallback(() => {
    setSaveError(null)
    setSaveStatus('idle')
  }, [])

  /**
   * 处理提示条上针对"磁盘已被外部修改 / 文件已被删除"的用户选择。
   * 每个选择都是用户明确授权的动作，因此可以放弃本地内容或跳过磁盘版本校验。
   */
  const handleResolveExternalChange = useCallback(
    async (action: 'reload' | 'overwrite' | 'save-as' | 'recreate') => {
      const tabId = activeTabIdRef.current
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (!tab?.filePath) return

      if (action === 'save-as') {
        await saveTabAs(tabId)
        return
      }

      if (action === 'reload') {
        let latestContent: string
        try {
          latestContent = await fileRead(tab.filePath)
        } catch (error) {
          setFileError(`无法重新加载「${getTabLabel(tab)}」：${getErrorMessage(error)}`)
          return
        }

        const currentTab = tabsRef.current.find((item) => item.id === tabId)
        if (!currentTab || currentTab.filePath !== tab.filePath) return
        applyExternalContent(tabId, latestContent)
        setFileError(null)
        return
      }

      // overwrite / recreate：以本地内容为准，不做磁盘版本校验
      if (await persistTab(tabId, null)) {
        setSaveStatus('saved')
        setFileError(null)
      }
    },
    [applyExternalContent, persistTab, saveTabAs]
  )

  const isUndoDisabled = isSettingsPageOpen || viewMode !== 'edit' || !canUndo
  /** 当前激活的标签页；"需要用户处理"的提示条只针对它渲染 */
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const exportPhaseText = exportStatus.state === 'exporting'
    ? {
        preparing: '准备导出…',
        rendering: '正在生成内容…',
        writing: '正在写入文件…',
      }[exportStatus.phase]
    : ''
  const toggleViewShortcut = getShortcutLabel(isMacOS, 'E')
  const operationVerb = '导出'
  const toggleViewLabel = viewMode === 'edit' ? '切换到预览' : '切换到编辑'

  return (
    <div className={`app-container ${isFocusMode ? 'focus-mode' : ''}`}>
      <header
        className={`app-header ${isMacOS ? 'platform-macos' : 'platform-windows'}`}
        ref={headerActionsRef}
        onPointerDown={handleDragWindow}
      >
        <nav className="app-menu-bar" aria-label="应用菜单">
          <div className={`toolbar-menu ${openMenu === 'file' ? 'open' : ''}`}>
            <button
              type="button"
              className="menu-trigger"
              onClick={() => {
                setIsSettingsPageOpen(false)
                setOpenMenu((menu) => (menu === 'file' ? null : 'file'))
              }}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'file'}
              aria-label="文件"
            >
              文件
            </button>
            <div className="menu-panel" role="menu">
              <button
                type="button"
                className="menu-item"
                onClick={() => runToolbarAction(handleOpenFile)}
                title={`打开文件 (${openFileShortcut})`}
                role="menuitem"
              >
                打开文件
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => runToolbarAction(handleOpenFolder)}
                title={`打开文件夹 (${openFolderShortcut})`}
                role="menuitem"
              >
                打开文件夹
              </button>
            </div>
          </div>

          <div className={`toolbar-menu ${openMenu === 'export' ? 'open' : ''}`}>
            <button
              type="button"
              className="menu-trigger"
              onClick={() => {
                setIsSettingsPageOpen(false)
                setOpenMenu((menu) => (menu === 'export' ? null : 'export'))
              }}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'export'}
              aria-label="导出"
            >
              导出
            </button>
            <div className="menu-panel" role="menu">
              <button
                type="button"
                className="menu-item"
                onClick={() => runToolbarAction(handleExportHtml)}
                title="导出 HTML"
                role="menuitem"
              >
                导出 HTML
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => runToolbarAction(handleExportPdf)}
                title="导出 PDF"
                role="menuitem"
              >
                导出 PDF
              </button>
            </div>
          </div>

          <button
            type="button"
            className={`menu-trigger settings-trigger ${isSettingsPageOpen ? 'active' : ''}`}
            onClick={() => {
              setOpenMenu(null)
              setIsSettingsPageOpen((isOpen) => !isOpen)
            }}
            title="设置"
            aria-label="设置"
            aria-pressed={isSettingsPageOpen}
          >
            设置
          </button>

          {/* 编辑/预览切换入口：位于设置按钮之后，快捷键 Ctrl+E / ⌘E */}
          <button
            type="button"
            className="menu-trigger view-mode-trigger"
            onClick={() => {
              setOpenMenu(null)
              setIsSettingsPageOpen(false)
              handleToggleViewMode()
            }}
            aria-label={toggleViewLabel}
            title={`${toggleViewLabel} (${toggleViewShortcut})`}
          >
            {viewMode === 'edit' ? '预览' : '编辑'}
            <kbd>{toggleViewShortcut}</kbd>
          </button>

          {/* 面板显隐与视图状态：文件树仅在打开文件夹后有意义 */}
          <button
            type="button"
            className={`undo-button text-button ${isFileSidebarPreferred ? 'is-active' : ''}`}
            onClick={handleToggleFileSidebar}
            disabled={openedFolders.length === 0}
            aria-pressed={isFileSidebarPreferred}
            aria-label="文件树"
            title={isFileSidebarPreferred ? '隐藏文件树' : '显示文件树'}
          >
            文件树
          </button>
          <button
            type="button"
            className={`undo-button text-button ${isOutlinePreferred ? 'is-active' : ''}`}
            onClick={handleToggleOutline}
            aria-pressed={isOutlinePreferred}
            aria-label="大纲"
            title={isOutlinePreferred ? '隐藏大纲' : '显示大纲'}
          >
            大纲
          </button>
          <button
            type="button"
            className={`undo-button text-button ${isFullscreen ? 'is-active' : ''}`}
            onClick={() => void handleToggleFullscreen()}
            aria-pressed={isFullscreen}
            aria-label="全屏"
            title="全屏 (F11)"
          >
            全屏
          </button>
          <button
            type="button"
            className={`undo-button text-button ${isFocusMode ? 'is-active' : ''}`}
            onClick={handleToggleFocusMode}
            aria-pressed={isFocusMode}
            aria-label="专注模式"
            title="专注模式 (F8)，Esc 退出"
          >
            专注
          </button>

          <button
            type="button"
            className="undo-button"
            onClick={handleNavDocBack}
            disabled={docNavHistory.index <= 0}
            title={`后退 (${navBackShortcut})`}
            aria-label="后退"
          >
            ←
          </button>
          <button
            type="button"
            className="undo-button"
            onClick={handleNavDocForward}
            disabled={docNavHistory.index >= docNavHistory.entries.length - 1}
            title={`前进 (${navForwardShortcut})`}
            aria-label="前进"
          >
            →
          </button>

          <button
            type="button"
            className="undo-button"
            onClick={handleUndo}
            disabled={isUndoDisabled}
            title={`撤销上一步 (${undoShortcut})`}
            aria-label="撤销"
          >
            <UndoIcon />
          </button>
        </nav>

        <div className="header-actions" aria-label="文档工具栏">
          {saveStatus === 'saved' && <span className="save-status">✓ 已自动保存</span>}
          {saveStatus === 'error' && (
            <span className="save-status save-status-error" role="status">
              保存失败
            </span>
          )}
          {!isMacOS && (
            <WindowControls
              onClose={handleCloseWindow}
              onMinimize={handleMinimizeWindow}
              onToggleMaximize={handleToggleMaximizeWindow}
            />
          )}
        </div>
      </header>
      {fileError && (
        <div className="file-error-banner" role="alert">
          <span>{fileError}</span>
          <button
            type="button"
            className="file-error-dismiss"
            onClick={() => setFileError(null)}
            aria-label="关闭提示"
            title="关闭提示"
          >
            ×
          </button>
        </div>
      )}
      {saveError && (
        <div className="file-error-banner file-save-error" role="alert">
          <span>{saveError.message}</span>
          <button type="button" className="file-sync-action" onClick={handleRetrySave}>
            重试
          </button>
          <button type="button" className="file-sync-action" onClick={handleSaveErrorSaveAs}>
            另存为…
          </button>
          <button
            type="button"
            className="file-error-dismiss"
            onClick={handleDismissSaveError}
            aria-label="关闭提示"
            title="关闭提示"
          >
            ×
          </button>
        </div>
      )}
      {activeTab?.externalChangePending && (
        <div className="file-sync-banner" role="alert">
          <span>
            「{getTabLabel(activeTab)}」已被其它程序修改，而这里还有未保存的修改。请选择保留哪一版：
          </span>
          <button
            type="button"
            className="file-sync-action"
            onClick={() => void handleResolveExternalChange('reload')}
            title="放弃这里的修改，载入磁盘上的版本"
          >
            重新加载
          </button>
          <button
            type="button"
            className="file-sync-action"
            onClick={() => void handleResolveExternalChange('overwrite')}
            title="用这里的内容覆盖磁盘上的版本"
          >
            保留我的修改并覆盖
          </button>
          <button
            type="button"
            className="file-sync-action"
            onClick={() => void handleResolveExternalChange('save-as')}
          >
            另存为…
          </button>
        </div>
      )}
      {activeTab?.fileMissing && !activeTab.externalChangePending && (
        <div className="file-sync-banner" role="alert">
          <span>「{getTabLabel(activeTab)}」已被删除或移动，自动保存已暂停。</span>
          <button
            type="button"
            className="file-sync-action"
            onClick={() => void handleResolveExternalChange('recreate')}
            title="用这里的内容在原来的位置重新建立该文件"
          >
            在原位置重新创建
          </button>
          <button
            type="button"
            className="file-sync-action"
            onClick={() => void handleResolveExternalChange('save-as')}
          >
            另存为…
          </button>
        </div>
      )}
      {exportStatus.state !== 'idle' && (
        <div className="export-dialog-backdrop" role="presentation">
          <section
            className={'export-dialog ' + exportStatus.state}
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-dialog-title"
          >
            <h2 id="export-dialog-title">
              {exportStatus.state === 'exporting' ? (
                <>{operationVerb}中 {exportStatus.format}</>
              ) : exportStatus.state === 'completed' ? (
                <>{exportStatus.format} {operationVerb}完成</>
              ) : (
                <>{exportStatus.format} {operationVerb}失败</>
              )}
            </h2>
            {exportStatus.state === 'exporting' && (
              <>
                <p>{exportPhaseText}</p>
                <progress max="100" value={exportStatus.progress ?? 90}>
                  {exportStatus.progress ?? 90}%
                </progress>
                <span className="export-dialog-progress">
                  {exportStatus.progress ?? 90}%
                </span>
              </>
            )}
            {exportStatus.state === 'completed' && <p>操作已成功完成。</p>}
            {exportStatus.state === 'error' && <p>{exportStatus.message}</p>}
            {exportStatus.state === 'completed' ? (
              <div className="export-dialog-actions">
                <button
                  type="button"
                  className="export-dialog-button"
                  onClick={() => {
                    if (exportStatus.state !== 'completed') return
                    const filePath = exportStatus.filePath
                    setExportStatus({ state: 'idle' })
                    void openExportedFile(filePath).catch((error) => {
                      setFileError(`无法使用默认程序打开导出文件：${getErrorMessage(error)}`)
                    })
                  }}
                >
                  打开文件
                </button>
                <button
                  type="button"
                  className="export-dialog-button secondary"
                  onClick={() => {
                    if (exportStatus.state !== 'completed') return
                    const filePath = exportStatus.filePath
                    setExportStatus({ state: 'idle' })
                    void revealItemInDir(filePath).catch((error) => {
                      setFileError(`无法打开导出文件所在文件夹：${getErrorMessage(error)}`)
                    })
                  }}
                >
                  打开所在文件夹
                </button>
                <button
                  type="button"
                  className="export-dialog-button secondary"
                  onClick={() => setExportStatus({ state: 'idle' })}
                >
                  关闭
                </button>
              </div>
            ) : exportStatus.state === 'error' ? (
              <button
                type="button"
                className="export-dialog-button"
                onClick={() => setExportStatus({ state: 'idle' })}
              >
                关闭
              </button>
            ) : null}
          </section>
        </div>
      )}
      {isDragOver && (
        <div className="drag-overlay" role="presentation" data-testid="drag-overlay">
          <p className="drag-overlay-hint">松开以打开</p>
          <p className="drag-overlay-sub">支持 Markdown 文件与文件夹</p>
        </div>
      )}
      {isQuickOpen && (
        <QuickOpen
          files={quickOpenFiles}
          emptyHint="请先打开文件夹，才能在其中快速查找文件"
          onClose={() => setIsQuickOpen(false)}
          onOpen={handleQuickOpenFile}
        />
      )}
      <main className="app-main">
        {isSettingsPageOpen ? (
          <SettingsPage
            editorFullWidth={isEditorFullWidth}
            previewFullWidth={isPreviewFullWidth}
            typography={typographyPreferences}
            themePreference={themePreference}
            isMacOS={isMacOS}
            updateStatus={updateStatus}
            onEditorWidthChange={setIsEditorFullWidth}
            onPreviewWidthChange={setIsPreviewFullWidth}
            onTypographyChange={(preferences) =>
              setTypographyPreferences((current) => ({ ...current, ...preferences }))
            }
            onThemeChange={setThemePreference}
            onClearRecent={handleClearRecentItems}
            onOpenRepository={() => void openUrl(REPOSITORY_URL)}
            onCheckForUpdates={() => void handleCheckForUpdates()}
            onInstallUpdate={() => void handleInstallUpdate()}
          />
        ) : (
          <div
            className={`main-content ${
              openedFolders.length > 0 && isFileSidebarVisible ? 'with-sidebar' : ''
            }`}
            style={
              {
                ...(openedFolders.length > 0 ? { '--sidebar-width': `${sidebarWidth}px` } : {}),
                '--outline-width': `${outlineWidth}px`,
                '--content-font-family': CONTENT_FONT_STACKS[typographyPreferences.fontFamily],
                '--content-font-size': `${typographyPreferences.fontSize}px`,
              } as React.CSSProperties
            }
          >
            {openedFolders.length > 0 && isFileSidebarVisible && (
              <aside className="file-sidebar">
                <FileList
                  folders={openedFolders}
                  currentFile={currentFile}
                  onFileSelect={handleFileSelect}
                  onFolderClose={handleFolderClose}
                />
                <div
                  className="sidebar-resizer"
                  onPointerDown={handleSidebarResizeStart}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整文件夹栏宽度"
                  title="拖动调整文件夹栏宽度"
                />
              </aside>
            )}
            <div className={`editor-preview-container mode-${viewMode}`}>
              {isRestorePending ? null : showWelcome ? (
                <Welcome
                  recentItems={recentItems}
                  isMacOS={isMacOS}
                  onOpenFile={handleOpenFile}
                  onOpenFolder={handleOpenFolder}
                  onNewDocument={handleNewTab}
                  onOpenRecent={(item) => void handleOpenRecentItem(item)}
                  onRemoveRecent={handleRemoveRecentItem}
                />
              ) : (
                <>
                {/* 标签栏横跨内容区整行（位于大纲之上），不再被大纲栏截断 */}
                <div className="document-tabs" role="tablist" aria-label="打开的文档">
                  <div ref={tabViewportRef} className="document-tabs-viewport">
                    <div className="document-tabs-list">
                      {tabs.map((tab) => {
                    const label = tab.filePath?.split(/[\\/]/).pop() || '未命名文档'

                    return (
                      <div
                        key={tab.id}
                        role="tab"
                        ref={(element) => {
                          if (element) tabElementRefs.current.set(tab.id, element)
                          else tabElementRefs.current.delete(tab.id)
                        }}
                        tabIndex={tab.id === activeTabId ? 0 : -1}
                        className={`document-tab ${tab.id === activeTabId ? 'active' : ''}`}
                        aria-selected={tab.id === activeTabId}
                        onClick={() => switchToTab(tab.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            switchToTab(tab.id)
                          }
                        }}
                        title={tab.filePath ?? '未命名文档'}
                      >
                        <span className="document-tab-label">{label}</span>
                        {(tab.externalChangePending || tab.fileMissing) && (
                          <span
                            className="document-tab-warning"
                            title={
                              tab.externalChangePending
                                ? '磁盘上的文件已被其它程序修改，请选择保留哪一版'
                                : '文件已被删除或移动，自动保存已暂停'
                            }
                          >
                            !
                          </span>
                        )}
                        {tab.content !== tab.lastSyncedContent && <span className="document-tab-dirty">●</span>}
                        <span
                          role="button"
                          tabIndex={0}
                          className="document-tab-close"
                          aria-label={`关闭 ${label}`}
                          onClick={(event) => handleCloseTab(event, tab.id)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              handleCloseTab(event, tab.id)
                            }
                          }}
                        >
                          ×
                        </span>
                      </div>
                    )
                  })}
                    </div>
                  </div>
                  <div className="document-tab-actions">
                    <button
                      type="button"
                      className="document-tab-nav"
                      onClick={() => switchTabByOffset(-1)}
                      disabled={tabs.length < 2}
                      aria-label="切换到上一个标签页"
                      title="上一个标签页"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      className="document-tab-nav"
                      onClick={() => switchTabByOffset(1)}
                      disabled={tabs.length < 2}
                      aria-label="切换到下一个标签页"
                      title="下一个标签页"
                    >
                      ›
                    </button>
                    <button type="button" className="new-tab-button" onClick={handleNewTab} aria-label="新建标签页">
                      +
                    </button>
                  </div>
                </div>
                <div className="content-body">
                <div className="editor-preview-surface">
                <div className="document-view-area">
                  {tabs.map((tab) => {
                    const isActive = tab.id === activeTabId
                    const tabViewMode = isActive ? viewMode : tab.viewMode

                    return (
                      <div key={tab.id} className={`tab-view-panel ${isActive ? 'active' : ''}`}>
                        <div
                          ref={isActive ? editorPanelRef : undefined}
                          className={`editor-panel ${tabViewMode === 'edit' ? '' : 'is-hidden'}`}
                        >
                          {/* 懒挂载：未进入过编辑模式的 Tab 只渲染占位，不创建 CodeMirror */}
                          {tab.editorMounted ? (
                            <Editor
                              // 每次因外部修改整体替换内容都重新挂载编辑器，让撤销历史不跨越这次替换
                              key={tab.externalReloadCount}
                              value={tab.content}
                              onChange={(nextContent) => {
                                if (isActive) setActiveContent(nextContent)
                              }}
                              wysiwyg={false}
                              currentFile={tab.filePath}
                              testId={isActive && tabViewMode === 'edit' ? 'editor-container' : null}
                              className={isEditorFullWidth ? 'full-width-editor' : ''}
                              onReady={(view) => {
                                editorViewsRef.current.set(tab.id, view)
                                if (isActive) {
                                  editorViewRef.current = view
                                  updateUndoAvailability(view)
                                }
                              }}
                            onUpdate={(view) => {
                              if (isActive) {
                                const nextContent = view.state.doc.toString()
                                if (nextContent !== contentRef.current) {
                                  setActiveContent(nextContent)
                                }
                                updateUndoAvailability(view)
                              }
                            }}
                          />
                          ) : (
                            <div className="editor-wrapper source-editor" />
                          )}
                        </div>
                        {isActive && tabViewMode === 'preview' && (
                          <div ref={previewPanelRef} className="preview-panel">
                            <Preview
                              content={content}
                              currentFile={currentFile}
                              softBreak={typographyPreferences.paragraphBreak}
                              theme={resolvedTheme}
                              pendingAnchor={pendingAnchor}
                              onOpenDocLink={(link) => void handleOpenDocLink(link)}
                              onAnchorHandled={() => setPendingAnchor(null)}
                              className={isPreviewFullWidth ? 'full-width-preview' : ''}
                            />
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
              {isOutlineVisible && (
              <aside
                className="outline-sidebar"
                style={{ width: outlineWidth, flex: `0 0 ${outlineWidth}px` }}
              >
                <Outline
                  items={outlineItems}
                  activeItemId={activeOutlineId}
                  onItemClick={handleOutlineItemClick}
                />
                <div
                  className="outline-resizer"
                  onPointerDown={handleOutlineResizeStart}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整大纲栏宽度"
                  title="拖动调整大纲栏宽度"
                />
              </aside>
              )}
                </div>
                </>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

export default App
