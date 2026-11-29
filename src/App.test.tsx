import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { open, save } from '@tauri-apps/plugin-dialog'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { listen } from '@tauri-apps/api/event'
import App from './App'
import { scanFolder } from './utils/folderApi'
import { openExportedFile } from './utils/exportApi'
import {
  FILE_NOT_FOUND_ERROR,
  fileRead,
  fileWrite,
  getCurrentFile,
  markFrontendReady,
  setCurrentFile,
} from './utils/fileApi'
import packageInfo from '../package.json'

// Mock Tauri APIs
vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn(),
  revealItemInDir: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(),
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => ({
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
    startDragging: vi.fn(),
    onCloseRequested: vi.fn().mockResolvedValue(vi.fn()),
    onDragDropEvent: vi.fn().mockResolvedValue(vi.fn()),
    onResized: vi.fn().mockResolvedValue(vi.fn()),
    isFullscreen: vi.fn().mockResolvedValue(false),
    setFullscreen: vi.fn().mockResolvedValue(undefined),
  })),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}))

vi.mock('./utils/fileApi', async (importOriginal) => ({
  // 错误码判断与文案翻译是纯函数，保留真实实现；IPC 封装替换为 mock
  ...(await importOriginal<typeof import('./utils/fileApi')>()),
  fileRead: vi.fn(),
  fileWrite: vi.fn(),
  fileNeedsReload: vi.fn().mockResolvedValue(false),
  releaseFile: vi.fn().mockResolvedValue(undefined),
  getCurrentFile: vi.fn().mockResolvedValue(null),
  markFrontendReady: vi.fn().mockResolvedValue(undefined),
  setCurrentFile: vi.fn(),
  watchCurrentFile: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./utils/exportApi', () => ({
  exportHtml: vi.fn(),
  exportPdf: vi.fn(),
  openExportedFile: vi.fn(),
}))

vi.mock('./utils/folderApi', () => ({
  scanFolder: vi.fn(),
}))

describe('App', () => {
  const mockWindow = {
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
    startDragging: vi.fn(),
    onCloseRequested: vi.fn().mockResolvedValue(vi.fn()),
    onDragDropEvent: vi.fn().mockResolvedValue(vi.fn()),
    onResized: vi.fn().mockResolvedValue(vi.fn()),
    isFullscreen: vi.fn().mockResolvedValue(false),
    setFullscreen: vi.fn().mockResolvedValue(undefined),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.mocked(open).mockResolvedValue(null)
    vi.mocked(save).mockResolvedValue(null)
    vi.mocked(scanFolder).mockResolvedValue([])
    vi.mocked(getCurrentFile).mockResolvedValue(null)
    vi.mocked(markFrontendReady).mockResolvedValue(undefined)
    vi.mocked(fileRead).mockResolvedValue('')
    vi.mocked(check).mockResolvedValue(null)
    vi.mocked(relaunch).mockResolvedValue(undefined)
    vi.mocked(openExportedFile).mockResolvedValue(undefined)
    vi.mocked(revealItemInDir).mockResolvedValue(undefined)
    vi.mocked(listen).mockResolvedValue(vi.fn())
    vi.mocked(getCurrentWindow).mockReturnValue(
      mockWindow as unknown as ReturnType<typeof getCurrentWindow>
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('不应该在顶部栏渲染应用标题', () => {
    render(<App />)
    const header = screen.getByRole('banner')
    expect(within(header).queryByRole('heading', { name: 'LightMarkit' })).not.toBeInTheDocument()
  })

  it('不应该在顶部栏渲染应用副标题', () => {
    render(<App />)
    expect(screen.queryByText('轻量级 Markdown 编辑器')).not.toBeInTheDocument()
  })

  it('应该渲染编辑器组件', () => {
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.getByTestId('editor-container')).toBeInTheDocument()
  })

  it('应该默认打开空白文档', () => {
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    const container = screen.getByTestId('editor-container')
    expect(container.textContent).not.toContain('Welcome to LightMarkit')
  })

  it('switches to another open tab when its tab is clicked', async () => {
    vi.mocked(open).mockResolvedValueOnce('C:\\notes\\first.md').mockResolvedValueOnce('C:\\notes\\second.md')
    vi.mocked(fileRead).mockImplementation(async (filePath) =>
      filePath.includes('first') ? '# First document' : '# Second document'
    )

    render(<App />)

    const openFile = async (expectedContent: string) => {
      fireEvent.click(document.querySelector('.menu-trigger') as HTMLElement)
      fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
      // 打开文件默认进入预览模式，先断言预览再切回编辑断言编辑器内容
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent(expectedContent)
      )
      fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
      await waitFor(() =>
        expect(screen.getByTestId('editor-container')).toHaveTextContent(expectedContent)
      )
    }

    await openFile('First document')
    await openFile('Second document')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(2)
    expect(screen.getByTestId('editor-container')).toHaveTextContent('Second document')
    expect(document.querySelectorAll('.tab-view-panel.active')).toHaveLength(1)
    expect(document.querySelectorAll('.tab-view-panel:not(.active)')).toHaveLength(1)

    fireEvent.click(tabs[0])

    await waitFor(() => {
      expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByTestId('editor-container')).toHaveTextContent('First document')
    })
  })

  it('应该在启动时加载当前文件内容', async () => {
    vi.mocked(getCurrentFile).mockResolvedValue('C:\\notes\\from-shell.md')
    vi.mocked(fileRead).mockResolvedValue('# From Shell')

    render(<App />)

    // 打开文件默认进入预览模式
    await waitFor(() => {
      expect(fileRead).toHaveBeenCalledWith('C:\\notes\\from-shell.md')
      expect(screen.getByTestId('preview-container').textContent).toContain('From Shell')
    })

    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })

    await waitFor(() => {
      expect(screen.getByTestId('editor-container').textContent).toContain('From Shell')
    })
  })

  it('打开文件失败时应该显示错误提示', async () => {
    vi.mocked(open).mockResolvedValue('C:\\notes\\legacy.md')
    vi.mocked(fileRead).mockRejectedValueOnce('Failed to decode UTF-8 file')

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('无法打开文件')
    expect(alert).toHaveTextContent('Failed to decode UTF-8 file')
  })

  it('应该移除顶部视图模式切换按钮', () => {
    render(<App />)
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '预览' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '分屏' })).not.toBeInTheDocument()
  })

  it('应该通过独立设置页分别设置预览与编辑器的宽度', async () => {
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    // 默认值：编辑器铺满（沿用既有行为），预览使用阅读宽度
    expect(screen.getByTestId('editor-container')).toHaveClass('full-width-editor')
    fireEvent.click(screen.getByRole('button', { name: '设置' }))

    expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument()
    const previewGroup = screen.getByRole('radiogroup', { name: '预览宽度' })
    const editorGroup = screen.getByRole('radiogroup', { name: '编辑器宽度' })
    expect(within(previewGroup).getByRole('radio', { name: /默认阅读宽度/ })).toBeChecked()
    expect(within(editorGroup).getByRole('radio', { name: /铺满/ })).toBeChecked()

    // 预览切为铺满：切到预览视图验证，编辑器宽度不受影响（仍在预览看不到编辑器，回编辑模式核对）
    fireEvent.click(within(previewGroup).getByRole('radio', { name: /铺满/ }))
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('preview-container')).toHaveClass('full-width-preview')
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('editor-container')).toHaveClass('full-width-editor')

    // 编辑器切为阅读宽度：预览保持铺满，两组互不干扰
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const editorGroupReopened = screen.getByRole('radiogroup', { name: '编辑器宽度' })
    fireEvent.click(within(editorGroupReopened).getByRole('radio', { name: /默认阅读宽度/ }))
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(screen.getByTestId('editor-container')).not.toHaveClass('full-width-editor')
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('preview-container')).toHaveClass('full-width-preview')

    // 各自的选择分别持久化（持久化在启动恢复完成后异步落盘，等待写入）
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('lightmarkit.app-state.v1') ?? '{}') as {
        previewWidthMode?: string
        editorWidthMode?: string
      }
      expect(stored.previewWidthMode).toBe('full')
      expect(stored.editorWidthMode).toBe('reading')
    })
  })

  it('应该同步调整并保存编辑器与预览的字体字号', async () => {
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    fireEvent.click(screen.getByRole('button', { name: '设置' }))

    expect(screen.getByRole('heading', { name: '字体与字号' })).toBeInTheDocument()
    const contentFont = screen.getByRole('combobox', { name: '编辑与预览字体' })
    const contentSize = screen.getByRole('slider', { name: '编辑与预览字号' })

    expect(contentFont).toHaveValue('system')
    expect(contentSize).toHaveValue('16')
    expect(screen.getByText('Ctrl++')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+-')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+0')).toBeInTheDocument()

    fireEvent.change(contentFont, { target: { value: 'serif' } })
    fireEvent.change(contentSize, { target: { value: '20' } })

    // 持久化在启动恢复完成后才首次落盘，属于异步写：等待而不是同步断言
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('lightmarkit.app-state.v1') ?? '{}') as {
        typography?: Record<string, unknown>
      }
      expect(stored.typography).toEqual({
        fontFamily: 'serif',
        fontSize: 20,
        paragraphBreak: 'break',
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '设置' }))

    const contentArea = document.querySelector('.main-content') as HTMLElement
    expect(contentArea.style.getPropertyValue('--content-font-family')).toContain('Noto Serif SC')
    expect(contentArea.style.getPropertyValue('--content-font-size')).toBe('20px')

    expect(fireEvent.keyDown(window, { key: '=', ctrlKey: true })).toBe(false)
    expect(contentArea.style.getPropertyValue('--content-font-size')).toBe('21px')
    expect(fireEvent.keyDown(window, { key: '-', ctrlKey: true })).toBe(false)
    expect(contentArea.style.getPropertyValue('--content-font-size')).toBe('20px')

    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('preview-container')).toBeInTheDocument()
    expect(contentArea.style.getPropertyValue('--content-font-size')).toBe('20px')

    expect(fireEvent.keyDown(window, { key: '0', ctrlKey: true })).toBe(false)
    expect(contentArea.style.getPropertyValue('--content-font-size')).toBe('16px')
  })

  it('应该忽略旧版宽度字段并默认使用铺满模式', () => {
    localStorage.setItem('lightmarkit.app-state.v1', JSON.stringify({ isEditorFullWidth: false }))

    render(<App />)
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    expect(screen.getByTestId('editor-container')).toHaveClass('full-width-editor')
  })

  it('应该始终显示大纲且显隐按钮只切换偏好', () => {
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    expect(screen.getByLabelText('文档大纲为空')).toBeInTheDocument()
    // 大纲开关是标题栏上的"大纲"按钮（aria-pressed 表状态），不再是菜单项
    const outlineToggle = screen.getByRole('button', { name: '大纲' })
    expect(outlineToggle).toHaveAttribute('aria-pressed', 'true')
  })

  it('窄窗口应自动折叠大纲与文件树，拉宽后恢复', () => {
    // 模拟窄窗口（低于大纲折叠阈值 1100px）
    window.innerWidth = 800
    render(<App />)
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    expect(screen.queryByLabelText('文档大纲为空')).not.toBeInTheDocument()

    // 拉宽到桌面默认尺寸后大纲恢复（偏好未被窄窗折叠改变）
    window.innerWidth = 1280
    fireEvent(window, new Event('resize'))

    expect(screen.getByLabelText('文档大纲为空')).toBeInTheDocument()

    window.innerWidth = 1280
  })

  it('应该按分类渲染顶部工具栏', () => {
    render(<App />)
    const menuBar = screen.getByLabelText('应用菜单')
    const fileButton = screen.getByRole('button', { name: '文件' })
    const exportButton = screen.getByRole('button', { name: '导出' })
    const settingsButton = screen.getByRole('button', { name: '设置' })
    const viewModeButton = screen.getByRole('button', { name: '切换到预览' })
    const fileTreeButton = screen.getByRole('button', { name: '文件树' })
    const outlineToggle = screen.getByRole('button', { name: '大纲' })
    const fullscreenButton = screen.getByRole('button', { name: '全屏' })
    const focusButton = screen.getByRole('button', { name: '专注模式' })
    const navBackButton = screen.getByRole('button', { name: '后退' })
    const navForwardButton = screen.getByRole('button', { name: '前进' })
    const undoButton = screen.getByRole('button', { name: '撤销' })

    expect(Array.from(menuBar.children)).toEqual([
      fileButton.closest('.toolbar-menu'),
      exportButton.closest('.toolbar-menu'),
      settingsButton,
      viewModeButton,
      fileTreeButton,
      outlineToggle,
      fullscreenButton,
      focusButton,
      navBackButton,
      navForwardButton,
      undoButton,
    ])
    // 无历史时后退/前进都不可用；没有打开文件夹时文件树开关不可用
    expect(navBackButton).toBeDisabled()
    expect(navForwardButton).toBeDisabled()
    expect(fileTreeButton).toBeDisabled()
    expect(settingsButton).toHaveTextContent('设置')
    expect(screen.queryByRole('button', { name: '关于' })).not.toBeInTheDocument()
    expect(screen.queryByText('视图')).not.toBeInTheDocument()
  })

  it('应该在设置右边提供逐步撤销按钮', async () => {
    const user = userEvent.setup()
    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后进入编辑器
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    const undoButton = screen.getByRole('button', { name: '撤销' })
    const settingsButton = screen.getByRole('button', { name: '设置' })
    const menuBar = screen.getByLabelText('应用菜单')
    // 设置按钮之后依次是编辑/预览切换、后退、前进和撤销按钮
    expect(settingsButton.nextElementSibling).toBe(
      screen.getByRole('button', { name: '切换到预览' })
    )
    expect(undoButton.parentElement).toBe(menuBar)
    expect(undoButton).toBeDisabled()

    const editorElement = screen
      .getByTestId('editor-container')
      .querySelector('.cm-content') as HTMLElement
    await user.click(editorElement)
    await user.keyboard('abc')

    await waitFor(() => {
      expect(undoButton).toBeEnabled()
    })

    await user.click(undoButton)

    await waitFor(() => {
      expect(screen.getByTestId('editor-container')).not.toHaveTextContent('abc')
      expect(undoButton).toBeDisabled()
    })
  })

  it('编辑时输入字符不应重置编辑器滚动位置', async () => {
    // 通过外部文件变更触发内容状态更新（与输入字符走同一条 tabs 状态更新路径），
    // 避免测试环境中 CodeMirror 自身 scrollIntoView 对 scrollTop 的干扰
    let fileChangedHandler: ((event: { payload: string }) => void) | undefined
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === 'file-changed') {
        fileChangedHandler = handler as unknown as typeof fileChangedHandler
      }
      return vi.fn()
    })
    const currentPath = 'C:\\notes\\scroll.md'
    vi.mocked(getCurrentFile).mockResolvedValue(currentPath)
    vi.mocked(fileRead).mockResolvedValue('# 初始内容')

    render(<App />)

    // 打开文件默认进入预览模式，切回编辑模式
    await waitFor(() =>
      expect(screen.getByTestId('preview-container')).toHaveTextContent('初始内容')
    )
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })

    // 等待切换视图触发的滚动恢复回调执行完毕，再模拟用户已滚动到中部
    await new Promise((resolve) => window.setTimeout(resolve, 50))
    const scroller = document.querySelector('.cm-scroller') as HTMLElement
    scroller.scrollTop = 120

    // 外部程序修改文件 → 内容状态更新（等价于输入字符引起的状态链路）
    vi.mocked(fileRead).mockResolvedValue('# 初始内容 已更新')
    fileChangedHandler?.({ payload: currentPath })

    await waitFor(() =>
      expect(screen.getByTestId('editor-container')).toHaveTextContent('已更新')
    )
    // 等待潜在的 requestAnimationFrame 恢复回调执行完毕
    await new Promise((resolve) => window.setTimeout(resolve, 100))

    expect(scroller.scrollTop).toBe(120)
  })

  it('应该通过 Tauri Updater 检查、下载并安装新版本', async () => {
    const [major, minor, patch] = packageInfo.version.split('.').map(Number)
    const latestVersion = `${major}.${minor}.${patch + 1}`
    const downloadAndInstall = vi.fn(async (onEvent?: (event: DownloadEvent) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 50 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 50 } })
      onEvent?.({ event: 'Finished' })
    })
    vi.mocked(check).mockResolvedValue({
      version: latestVersion,
      downloadAndInstall,
      close: vi.fn(),
    } as unknown as Update)
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '关于' }))

    expect(screen.getByRole('heading', { name: '设置' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '关于 LightMarkit' })).toBeVisible()
    expect(screen.getByText(`版本 ${packageInfo.version}`)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '专注写作' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '轻巧高效' })).toBeInTheDocument()
    expect(screen.getByText('MIT License')).toBeInTheDocument()
    expect(screen.getByText('软件更新')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'GitHub' }))
    expect(openUrl).toHaveBeenCalledWith('https://github.com/daiming/LightMarkit')

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))

    expect(await screen.findByText(`发现新版本 v${latestVersion}`)).toBeInTheDocument()
    expect(check).toHaveBeenCalledWith({ timeout: 30_000 })

    fireEvent.click(screen.getByRole('button', { name: '下载并安装' }))

    await waitFor(() => expect(downloadAndInstall).toHaveBeenCalledTimes(1))
    expect(
      await screen.findByText(`下载完成，正在验证签名并安装 v${latestVersion}…`)
    ).toBeInTheDocument()
    expect(relaunch).toHaveBeenCalledTimes(1)
  })

  it('当前版本最新时应该显示提示且不提供下载按钮', async () => {
    vi.mocked(check).mockResolvedValue(null)
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '关于' }))
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))

    expect(await screen.findByText(`当前已是最新版本 v${packageInfo.version}`)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '下载并安装' })).not.toBeInTheDocument()
  })

  it('更新签名验证失败时应该停止并显示错误', async () => {
    const downloadAndInstall = vi.fn().mockRejectedValue(new Error('Signature verification failed'))
    vi.mocked(check).mockResolvedValue({
      version: '99.0.0',
      downloadAndInstall,
      close: vi.fn(),
    } as unknown as Update)
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '关于' }))
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    fireEvent.click(await screen.findByRole('button', { name: '下载并安装' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('更新签名验证失败，已停止安装。')
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('应该渲染自定义窗口控制按钮', () => {
    render(<App />)
    expect(screen.getByRole('group', { name: '窗口控制' })).toHaveClass('windows')
    expect(screen.getByRole('button', { name: '最小化' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '最大化' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('macOS 应该交给系统标题栏渲染原生窗口控制按钮', () => {
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    render(<App />)

    expect(screen.queryByRole('group', { name: '窗口控制' })).not.toBeInTheDocument()
    expect(document.querySelector('.app-header')).toHaveClass('platform-macos')
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    expect(screen.getByRole('menuitem', { name: '打开文件' })).toHaveAttribute(
      'title',
      '打开文件 (⌘O)'
    )
    expect(screen.getByRole('button', { name: '撤销' })).toHaveAttribute('title', '撤销上一步 (⌘Z)')
    expect(screen.getByRole('button', { name: '切换到预览' })).toHaveAttribute(
      'title',
      '切换到预览 (⌘E)'
    )

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(
      screen.getByRole('heading', { name: '设置' }).closest('.settings-sidebar')
    ).not.toBeNull()
  })

  it('双击标题栏空白区域应触发最大化/还原，且第二次按下不再启动拖拽', () => {
    render(<App />)

    const header = document.querySelector('.app-header') as HTMLElement

    // 第一次按下：记录按压并启动窗口拖拽
    fireEvent.pointerDown(header, { button: 0, detail: 1, clientX: 300, clientY: 10 })
    expect(mockWindow.startDragging).toHaveBeenCalledTimes(1)

    // 第二次快速按下（间隔与偏移在双击阈值内）：切换最大化，不再启动拖拽
    fireEvent.pointerDown(header, { button: 0, detail: 2, clientX: 302, clientY: 12 })
    expect(mockWindow.toggleMaximize).toHaveBeenCalledTimes(1)
    expect(mockWindow.startDragging).toHaveBeenCalledTimes(1)
  })

  it('双击标题栏上的按钮不应触发最大化', () => {
    render(<App />)

    const settingsButton = screen.getByRole('button', { name: '设置' })
    fireEvent.pointerDown(settingsButton, { button: 0, detail: 1, clientX: 100, clientY: 10 })
    fireEvent.pointerDown(settingsButton, { button: 0, detail: 2, clientX: 100, clientY: 10 })

    expect(mockWindow.toggleMaximize).not.toHaveBeenCalled()
  })

  it('macOS 应该使用 Command 触发应用级快捷键', () => {
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    render(<App />)
    fireEvent.keyDown(window, { key: 'n', metaKey: true })

    fireEvent.keyDown(window, { key: 'e', metaKey: true })
    expect(screen.getByTestId('preview-container')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'o', metaKey: true })
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: false }))

    fireEvent.keyDown(window, { key: 'o', metaKey: true, shiftKey: true })
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ directory: true }))

    fireEvent.keyDown(window, { key: 's', metaKey: true })
    expect(save).toHaveBeenCalled()
  })

  it('应该响应系统菜单和托盘发出的应用操作', async () => {
    let systemMenuHandler: ((event: { payload: string }) => void) | undefined
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === 'system-menu-action') {
        systemMenuHandler = handler as unknown as typeof systemMenuHandler
      }
      return vi.fn()
    })

    render(<App />)

    await waitFor(() => expect(systemMenuHandler).toBeDefined())
    systemMenuHandler?.({ payload: 'settings' })

    expect(await screen.findByRole('heading', { name: '设置' })).toBeInTheDocument()

    systemMenuHandler?.({ payload: 'open-file' })
    await waitFor(() => {
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: false }))
    })
  })

  it('应该打开 macOS 访达发送的文件', async () => {
    let openFileHandler: ((event: { payload: string }) => void) | undefined
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === 'open-file-requested') {
        openFileHandler = handler as unknown as typeof openFileHandler
      }
      return vi.fn()
    })
    vi.mocked(fileRead).mockResolvedValue('# From Finder')

    render(<App />)

    await waitFor(() => expect(openFileHandler).toBeDefined())
    openFileHandler?.({ payload: '/Users/test/Documents/from-finder.md' })

    // 打开文件默认进入预览模式
    await waitFor(() => {
      expect(fileRead).toHaveBeenCalledWith('/Users/test/Documents/from-finder.md')
      expect(screen.getByTestId('preview-container')).toHaveTextContent('From Finder')
    })
  })

  it('应该调用 Tauri 窗口控制 API', async () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '最小化' }))
    expect(mockWindow.minimize).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '最大化' }))
    expect(mockWindow.toggleMaximize).toHaveBeenCalledTimes(1)

    // 关闭前会先把各标签页未落盘的内容保存完，再销毁窗口
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => {
      expect(mockWindow.destroy).toHaveBeenCalledTimes(1)
    })
  })

  it('应该展开文件菜单显示文件操作', () => {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '文件' }))

    expect(screen.getByRole('menuitem', { name: '打开文件' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: '打开文件夹' })).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: '保存' })).not.toBeInTheDocument()
  })

  it('export completion provides actions for the exported file and its folder', async () => {
    vi.mocked(save).mockResolvedValue('C:\\exports\\document.pdf')

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PDF' }))

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'PDF 导出完成' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: '打开文件' })).toBeVisible()
    expect(screen.getByRole('button', { name: '打开所在文件夹' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    expect(openExportedFile).toHaveBeenCalledWith('C:\\exports\\document.pdf')

    vi.mocked(save).mockResolvedValue('C:\\exports\\document.pdf')
    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PDF' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'PDF 导出完成' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: '打开所在文件夹' }))
    expect(revealItemInDir).toHaveBeenCalledWith('C:\\exports\\document.pdf')
  })

  it('closes the settings page when opening the file or export menu', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    expect(screen.queryByRole('heading', { name: '设置' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '打开文件' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    expect(screen.queryByRole('heading', { name: '设置' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '导出 HTML' })).toBeVisible()
  })

  it('应该展开导出菜单显示导出操作', () => {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '导出' }))

    expect(screen.getByRole('menuitem', { name: '导出 HTML' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: '导出 PDF' })).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: '导出 Markdown' })).not.toBeInTheDocument()
  })

  it('应该为导出保存框提供默认文件名', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 HTML' }))
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultPath: 'LightMarkit Document.html' })
    )

    fireEvent.click(screen.getByRole('button', { name: '导出' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PDF' }))
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultPath: 'LightMarkit Document.pdf' })
    )
  })

  it('临时文件 Ctrl+S 应该为保存框提供默认 Markdown 文件名', async () => {
    render(<App />)

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: 'LightMarkit Document.md' })
      )
    })
  })

  it('应该保留多次打开的文件夹并显示文件夹名称', async () => {
    vi.mocked(open).mockResolvedValueOnce('C:\\notes\\方案').mockResolvedValueOnce('D:\\work\\归档')
    vi.mocked(scanFolder).mockImplementation(async (folderPath) => {
      if (folderPath === 'C:\\notes\\方案') {
        return [
          {
            name: '升级技术方案.md',
            path: 'C:\\notes\\方案\\升级技术方案.md',
            is_dir: false,
          },
        ]
      }

      return [
        {
          name: '会议记录.md',
          path: 'D:\\work\\归档\\会议记录.md',
          is_dir: false,
        },
      ]
    })

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }))

    await waitFor(() => {
      const sidebar = document.querySelector('.file-sidebar') as HTMLElement
      // 欢迎页最近列表也可能出现同名条目，这里只断言文件树中存在
      expect(within(sidebar).getAllByText('方案').length).toBeGreaterThan(0)
      expect(within(sidebar).getAllByText('升级技术方案.md').length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }))

    await waitFor(() => {
      const sidebar = document.querySelector('.file-sidebar') as HTMLElement
      expect(within(sidebar).getAllByText('方案').length).toBeGreaterThan(0)
      expect(within(sidebar).getAllByText('归档').length).toBeGreaterThan(0)
      expect(within(sidebar).getAllByText('会议记录.md').length).toBeGreaterThan(0)
    })
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: true }))
  })

  it('打开文件所在文件夹后，点击树中同一文件应切回已有 Tab 而不是新建重复 Tab', async () => {
    const folderPath = 'D:\\WorkProjects\\xizang\\gaize\\HisDemo\\docs\\整体结构设计'
    const fileA = `${folderPath}\\系统架构.md`
    const fileB = `${folderPath}\\模块设计.md`
    const sidebar = () => document.querySelector('.file-sidebar') as HTMLElement

    // 第一步：直接打开文件夹中的某个文件（对话框返回普通路径形式）
    vi.mocked(open).mockResolvedValueOnce(fileA)
    vi.mocked(fileRead).mockResolvedValue('# 系统架构内容')

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /系统架构\.md/ })).toHaveAttribute('title', fileA)
    })

    // 第二步：打开该文件所在的文件夹；扫描结果必须返回与对话框一致的普通路径
    // （此前 Rust 端 canonicalize 会泄漏 `\\?\` 前缀，导致同一文件被视为两个路径）
    vi.mocked(open).mockResolvedValueOnce(folderPath)
    vi.mocked(scanFolder).mockResolvedValue([
      { name: '系统架构.md', path: fileA, is_dir: false },
      { name: '模块设计.md', path: fileB, is_dir: false },
    ])

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }))

    await waitFor(() => {
      expect(within(sidebar()).getByText('模块设计.md')).toBeInTheDocument()
    })

    // 第三步：在文件树点击另一个文件 → 新增一个 Tab
    vi.mocked(fileRead).mockResolvedValue('# 模块设计内容')
    fireEvent.click(within(sidebar()).getByText('模块设计.md'))

    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(2)
    })

    // 第四步：再点击最初的文件 → 应切回已有 Tab（总数不变），且该 Tab 处于选中态
    fireEvent.click(within(sidebar()).getByText('系统架构.md'))

    await waitFor(() => {
      const activeTab = screen
        .getAllByRole('tab')
        .find((tab) => tab.getAttribute('aria-selected') === 'true')
      expect(activeTab).toHaveAttribute('title', fileA)
    })
    expect(screen.getAllByRole('tab')).toHaveLength(2)
  })

  it('文件加载在途时切换 Tab，不应被在途加载抢占激活', async () => {
    const folderPath = 'D:\\docs\\多标签'
    const pathOf = (name: string) => `${folderPath}\\${name}`
    vi.mocked(open).mockResolvedValueOnce(folderPath)
    vi.mocked(scanFolder).mockResolvedValue([
      { name: 'A.md', path: pathOf('A.md'), is_dir: false },
      { name: 'B.md', path: pathOf('B.md'), is_dir: false },
      { name: 'C.md', path: pathOf('C.md'), is_dir: false },
    ])

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }))

    const sidebar = () => within(document.querySelector('.file-sidebar') as HTMLElement)
    await waitFor(() => expect(sidebar().getByText('C.md')).toBeInTheDocument())

    const activeTabTitle = () =>
      screen
        .getAllByRole('tab')
        .find((tab) => tab.getAttribute('aria-selected') === 'true')
        ?.getAttribute('title')

    // 正常打开 3 个文件，建立 3 个 Tab，当前停留在最后一个（C）
    for (const name of ['A.md', 'B.md', 'C.md']) {
      vi.mocked(fileRead).mockResolvedValue(`# ${name}`)
      fireEvent.click(sidebar().getByText(name))
      await waitFor(() => expect(activeTabTitle()).toBe(pathOf(name)))
    }
    expect(screen.getAllByRole('tab')).toHaveLength(3)

    // 再次点击树中 C：loadFile 走已有 Tab 路径，让其停在 setCurrentFile 的 IPC 等待处
    let releaseSetCurrentFile: (() => void) | undefined
    vi.mocked(setCurrentFile).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSetCurrentFile = resolve
        })
    )
    fireEvent.click(sidebar().getByText('C.md'))
    await waitFor(() => expect(releaseSetCurrentFile).toBeDefined())

    // 在途期间用户点击倒数第二个 Tab（B）：这是一次真实的切换，应立即生效
    fireEvent.click(screen.getByRole('tab', { name: /B\.md/ }))
    expect(activeTabTitle()).toBe(pathOf('B.md'))

    // 放行 IPC：在途的 loadFile(C) 恢复后不得抢占激活权，
    // 也不得把当前内容/文件偷换成 C（此前表现为点击 B 却跳到最后一个 C）
    releaseSetCurrentFile?.()

    // 等待在途加载的恢复微任务执行完毕
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(activeTabTitle()).toBe(pathOf('B.md'))
    expect(screen.getAllByRole('tab')).toHaveLength(3)
  })

  it('应该默认为纯 Markdown 源码编辑模式', () => {
    render(<App />)
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.getByTestId('editor-container')).toHaveClass('source-editor')
    expect(screen.getByTestId('editor-container')).not.toHaveClass('wysiwyg-editor')
    expect(screen.queryByTestId('preview-container')).not.toBeInTheDocument()
  })

  it('应该在标题栏设置按钮后提供带快捷键提示的编辑预览切换入口', () => {
    render(<App />)
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    const previewButton = screen.getByRole('button', { name: '切换到预览' })
    expect(previewButton).toHaveTextContent('预览')
    expect(previewButton).toHaveTextContent('Ctrl+E')
    // 切换入口应位于标题栏内（设置按钮之后）
    expect(previewButton.closest('header')).not.toBeNull()

    fireEvent.click(previewButton)

    expect(screen.getByTestId('preview-container')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '切换到编辑' })).toHaveTextContent('Ctrl+E')
  })

  it('打开 Markdown 文件后应默认进入预览模式', async () => {
    vi.mocked(open).mockResolvedValueOnce('C:\\notes\\preview-default.md')
    vi.mocked(fileRead).mockResolvedValue('# 默认预览内容')

    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))

    await waitFor(() => {
      expect(screen.getByTestId('preview-container')).toHaveTextContent('默认预览内容')
    })
    expect(screen.queryByTestId('editor-container')).not.toBeInTheDocument()
  })

  it('应该只使用单栏并且不渲染分割条', () => {
    render(<App />)
    expect(screen.queryByTestId('resizer')).not.toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.queryByTestId('resizer')).not.toBeInTheDocument()
  })

  it('应该通过 Ctrl+E 切换视图模式', () => {
    render(<App />)
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    // 初始（空白文档）为源码编辑模式
    expect(screen.getByTestId('editor-container')).toBeInTheDocument()
    expect(screen.queryByTestId('preview-container')).not.toBeInTheDocument()

    // 第一次按 Ctrl+E 切换到预览模式
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.queryByTestId('editor-container')).not.toBeInTheDocument()
    expect(screen.getByTestId('preview-container')).toBeInTheDocument()

    // 第二次按 Ctrl+E 回到源码编辑模式
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('editor-container')).toBeInTheDocument()
    expect(screen.queryByTestId('preview-container')).not.toBeInTheDocument()
  })

  it('编辑器聚焦时切换预览不应该插入 HTML 注释或重写文件', async () => {
    vi.mocked(getCurrentFile).mockResolvedValue('C:\\notes\\unchanged.md')
    vi.mocked(fileRead).mockResolvedValue('# 未修改')
    render(<App />)

    // 打开文件默认进入预览模式；等预览出现内容（加载流程完成）后再切回编辑模式
    await waitFor(() =>
      expect(screen.getByTestId('preview-container')).toHaveTextContent('未修改')
    )
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    vi.mocked(fileWrite).mockClear()

    const editorContent = screen
      .getByTestId('editor-container')
      .querySelector<HTMLElement>('.cm-content')
    expect(editorContent).not.toBeNull()

    // 编辑器聚焦状态下切换到预览再切回，不应插入注释或写盘
    fireEvent.keyDown(editorContent as HTMLElement, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('preview-container')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    expect(screen.getByTestId('editor-container')).toBeInTheDocument()
    expect(screen.getByTestId('editor-container')).not.toHaveTextContent('<!--')
    expect(screen.getByTestId('editor-container')).not.toHaveTextContent('-->')

    await new Promise((resolve) => window.setTimeout(resolve, 550))
    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('显式保存未修改的文件时也不应该触碰磁盘', async () => {
    vi.mocked(getCurrentFile).mockResolvedValue('C:\\notes\\unchanged.md')
    vi.mocked(fileRead).mockResolvedValue('# 未修改')
    render(<App />)

    await waitFor(() => expect(screen.getByText('未修改')).toBeInTheDocument())
    vi.mocked(fileWrite).mockClear()
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(() => expect(fileWrite).not.toHaveBeenCalled())
  })

  it('预览模式点击大纲时应该把对应标题精确滚动到顶部', async () => {
    vi.mocked(getCurrentFile).mockResolvedValue('C:\\notes\\outline.md')
    vi.mocked(fileRead).mockResolvedValue('# 第一节\n\n正文\n\n## 第二节\n\n更多正文')
    render(<App />)

    // 打开文件默认进入预览模式，无需再切换
    await waitFor(() => expect(screen.getByRole('button', { name: '第二节' })).toBeInTheDocument())

    const scroller = await screen.findByTestId('preview-container')
    const heading = scroller.querySelector<HTMLElement>('h2[data-source-line="5"]')
    expect(heading).not.toBeNull()

    scroller.scrollTop = 120
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 640,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    } as DOMRect)
    vi.spyOn(heading as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      top: 310,
      bottom: 350,
      left: 0,
      right: 600,
      width: 600,
      height: 40,
      x: 0,
      y: 310,
      toJSON: () => ({}),
    } as DOMRect)

    fireEvent.click(screen.getByRole('button', { name: '第二节' }))

    expect(scroller.scrollTop).toBe(390)
  })

  describe('启动恢复', () => {
    const APP_STATE_KEY = 'lightmarkit.app-state.v1'
    const savedPath = 'C:\\docs\\alpha.md'

    /** 往 localStorage 写入"上次会话"的状态（等效于上一次正常退出时的落盘结果） */
    const seedLastSession = () => {
      localStorage.setItem(
        APP_STATE_KEY,
        JSON.stringify({
          openedFolders: [{ name: 'docs', path: 'C:\\docs', files: [] }],
          currentFile: savedPath,
        })
      )
    }

    const storedCurrentFile = () => {
      const stored = JSON.parse(localStorage.getItem(APP_STATE_KEY) ?? '{}') as {
        currentFile?: string | null
      }
      return stored.currentFile
    }

    it('重启后应恢复上次打开的文档，且持久化状态不再被初始值覆盖', async () => {
      seedLastSession()
      vi.mocked(getCurrentFile).mockResolvedValue(null)
      vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')

      render(<App />)

      // 历史缺陷：挂载时持久化 effect 先把存储里的 currentFile 覆盖成 null，
      // 恢复逻辑随后只能读到 null，重启后永远回到空白状态
      await waitFor(() => expect(fileRead).toHaveBeenCalledWith(savedPath))
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha 文档')
      )

      // 恢复完成后照常落盘，currentFile 保持为恢复结果而不是 null
      await waitFor(() => expect(storedCurrentFile()).toBe(savedPath))
    })

    it('上次文档已被删除时给出提示并回到空状态', async () => {
      seedLastSession()
      vi.mocked(fileRead).mockRejectedValue(FILE_NOT_FOUND_ERROR)

      render(<App />)

      const banner = await screen.findByRole('alert')
      expect(banner).toHaveTextContent('无法恢复上次打开的文件')
      expect(banner).toHaveTextContent('文件已被删除或移动')

      // 界面仍可正常使用（回到欢迎页空状态）；失效路径不再写回存储
      expect(screen.getByTestId('welcome-page')).toBeInTheDocument()
      await waitFor(() => expect(storedCurrentFile()).toBeNull())
    })

    it('系统打开请求应优先于启动恢复', async () => {
      const openFileHandlers: Array<(event: { payload: string }) => void> = []
      vi.mocked(listen).mockImplementation(async (event, handler) => {
        if (event === 'open-file-requested') {
          openFileHandlers.push(handler as unknown as (event: { payload: string }) => void)
        }
        return vi.fn()
      })

      seedLastSession()
      const systemPath = 'C:\\docs\\beta.md'

      // 恢复流程卡在 getCurrentFile 上，保证系统请求先于恢复的磁盘核对到达
      let resolveGetCurrentFile: ((value: string | null) => void) | undefined
      vi.mocked(getCurrentFile).mockReturnValue(
        new Promise<string | null>((resolve) => {
          resolveGetCurrentFile = resolve
        })
      )
      vi.mocked(fileRead).mockImplementation(async (filePath) =>
        filePath === systemPath ? '# Beta 文档' : '# Alpha 文档'
      )

      render(<App />)

      // 系统请求（文件关联、单实例转发）抢先到达：恢复必须让路
      openFileHandlers[0]?.({ payload: systemPath })
      resolveGetCurrentFile?.(null)

      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Beta 文档')
      )
      // 被系统请求超越的恢复不得再加载旧文档
      expect(fileRead).toHaveBeenCalledTimes(1)
      expect(fileRead).toHaveBeenCalledWith(systemPath)

      await waitFor(() => expect(storedCurrentFile()).toBe(systemPath))
    })
  })

  describe('文档导航', () => {
    const pathA = 'C:\\docs\\alpha.md'

    /** 通过"文件 → 打开文件"菜单打开 path，等待预览出现 expectedText */
    const openFileViaMenu = async (path: string, expectedText: string) => {
      vi.mocked(open).mockResolvedValueOnce(path)
      fireEvent.click(screen.getByRole('button', { name: '文件' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent(expectedText)
      )
    }

    it('点击相对 Markdown 链接应切换文档，后退可返回上一文档', async () => {
      vi.mocked(fileRead).mockImplementation(async (filePath) =>
        filePath === pathA ? '# Alpha\n\n[下一章](beta.md)\n' : '# Beta\n\nBeta 正文'
      )
      render(<App />)
      await openFileViaMenu(pathA, 'Alpha')

      fireEvent.click(screen.getByRole('link', { name: '下一章' }))
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Beta 正文')
      )

      // 后退回 A；回到起点后后退不可用、前进可用
      fireEvent.click(screen.getByRole('button', { name: '后退' }))
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha')
      )
      expect(screen.getByRole('button', { name: '后退' })).toBeDisabled()
      expect(screen.getByRole('button', { name: '前进' })).toBeEnabled()

      // 前进再去 B
      fireEvent.click(screen.getByRole('button', { name: '前进' }))
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Beta 正文')
      )
    })

    it('页内锚点跳转记录历史，后退回到文档顶部', async () => {
      vi.mocked(fileRead).mockResolvedValue('# Alpha\n\n[跳到第一节](#第一节)\n\n## 第一节\n\n正文')
      render(<App />)
      await openFileViaMenu(pathA, 'Alpha')

      fireEvent.click(screen.getByRole('link', { name: '跳到第一节' }))

      // 跳转后前进不可用（没有更靠前的轨迹），后退可用
      await waitFor(() => expect(screen.getByRole('button', { name: '前进' })).toBeDisabled())
      expect(screen.getByRole('button', { name: '后退' })).toBeEnabled()

      // 后退回到"文档顶部"位置
      fireEvent.click(screen.getByRole('button', { name: '后退' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '后退' })).toBeDisabled())
      expect(screen.getByRole('button', { name: '前进' })).toBeEnabled()
    })

    it('点击指向不存在文件的链接应提示并留在当前文档', async () => {
      vi.mocked(fileRead).mockImplementation(async (filePath) => {
        if (filePath === pathA) return '# Alpha\n\n[下一章](missing.md)\n'
        throw FILE_NOT_FOUND_ERROR
      })
      render(<App />)
      await openFileViaMenu(pathA, 'Alpha')

      fireEvent.click(screen.getByRole('link', { name: '下一章' }))

      const banner = await screen.findByRole('alert')
      expect(banner).toHaveTextContent('找不到文件')
      expect(banner).toHaveTextContent('missing.md')
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha')
      )
    })
  })

  describe('验证修复', () => {
    it('快速打开应能搜到子目录中的文档', async () => {
      vi.mocked(open).mockResolvedValueOnce('C:/docs')
      vi.mocked(scanFolder).mockResolvedValueOnce([
        {
          name: '技术文档',
          path: 'C:/docs/技术文档',
          is_dir: true,
          children: [
            { name: '架构说明.md', path: 'C:/docs/技术文档/架构说明.md', is_dir: false },
          ],
        },
        { name: 'README.md', path: 'C:/docs/README.md', is_dir: false },
      ])
      render(<App />)

      fireEvent.click(screen.getByRole('button', { name: '文件' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }))
      await waitFor(() => expect(scanFolder).toHaveBeenCalled())

      fireEvent.keyDown(window, { key: 'p', ctrlKey: true })
      const input = await screen.findByRole('textbox', { name: '筛选文件' })
      fireEvent.change(input, { target: { value: '架构' } })

      // 此前只遍历文件夹顶层，子目录里的文档搜不到（文件树里也有同名条目，故限定在浮层内断言）
      const dialog = screen.getByRole('dialog', { name: '快速打开' })
      expect(await within(dialog).findByText('架构说明.md')).toBeInTheDocument()
    })

    it('有待恢复的文档时首次渲染不显示欢迎页（避免先闪一下欢迎页）', async () => {
      localStorage.setItem(
        'lightmarkit.app-state.v1',
        JSON.stringify({ openedFolders: [], currentFile: 'C:/docs/alpha.md' })
      )
      vi.mocked(getCurrentFile).mockResolvedValue(null)
      let resolveRead: (value: string) => void = () => {}
      vi.mocked(fileRead).mockReturnValue(
        new Promise<string>((resolve) => {
          resolveRead = resolve
        })
      )

      render(<App />)

      // 磁盘读取尚未返回：既不是欢迎页，也不是空白编辑器
      expect(screen.queryByTestId('welcome-page')).not.toBeInTheDocument()
      expect(screen.queryByTestId('editor-container')).not.toBeInTheDocument()

      resolveRead('# Alpha')
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha')
      )
    })

    it('启动恢复的文档不应进入最近打开列表', async () => {
      localStorage.setItem(
        'lightmarkit.app-state.v1',
        JSON.stringify({ openedFolders: [], currentFile: 'C:/docs/alpha.md' })
      )
      vi.mocked(getCurrentFile).mockResolvedValue(null)
      vi.mocked(fileRead).mockResolvedValue('# Alpha')

      render(<App />)
      await waitFor(() =>
        expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha')
      )

      // 否则"清空最近打开"之后一重启，恢复的文档又会出现在列表里
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem('lightmarkit.recent.v1') ?? '[]') as unknown[]
        expect(stored).toEqual([])
      })
    })

    it('F11 应切换系统全屏', async () => {
      render(<App />)

      fireEvent.keyDown(window, { key: 'F11' })

      await waitFor(() => expect(mockWindow.setFullscreen).toHaveBeenCalledWith(true))
    })

    it('关闭最后一个标签页后后退与前进都不可用', async () => {
      vi.mocked(fileRead).mockImplementation(async (filePath) =>
        filePath === 'C:/docs/alpha.md' ? '# Alpha\n\n[下一章](beta.md)\n' : '# Beta\n\nBeta 正文'
      )
      render(<App />)

      vi.mocked(open).mockResolvedValueOnce('C:/docs/alpha.md')
      fireEvent.click(screen.getByRole('button', { name: '文件' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
      await waitFor(() => expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha'))

      fireEvent.click(screen.getByRole('link', { name: '下一章' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '后退' })).toBeEnabled())

      // 依次关闭两个标签页，回到空状态
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: '关闭 beta.md' }))
      await user.click(screen.getByRole('button', { name: '关闭 alpha.md' }))

      await waitFor(() => expect(screen.getByTestId('welcome-page')).toBeInTheDocument())
      expect(screen.getByRole('button', { name: '后退' })).toBeDisabled()
      expect(screen.getByRole('button', { name: '前进' })).toBeDisabled()
    })

    it('清空最近打开后列表与存储都为空', async () => {
      vi.mocked(fileRead).mockResolvedValue('# Alpha')
      render(<App />)

      vi.mocked(open).mockResolvedValueOnce('C:/docs/alpha.md')
      fireEvent.click(screen.getByRole('button', { name: '文件' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
      await waitFor(() => expect(screen.getByTestId('preview-container')).toHaveTextContent('Alpha'))
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem('lightmarkit.recent.v1') ?? '[]') as unknown[]
        expect(stored).toHaveLength(1)
      })

      fireEvent.click(screen.getByRole('button', { name: '设置' }))
      fireEvent.click(screen.getByRole('button', { name: '清空最近打开' }))

      const stored = JSON.parse(localStorage.getItem('lightmarkit.recent.v1') ?? 'null')
      expect(stored).toEqual([])
    })
  })
})
