import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { save } from '@tauri-apps/plugin-dialog'
import { getCurrentWindow } from '@tauri-apps/api/window'
import App from './App'
import { fileRead, fileWrite, getCurrentFile } from './utils/fileApi'

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(),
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
  getCurrentFile: vi.fn(),
  markFrontendReady: vi.fn().mockResolvedValue(undefined),
  setCurrentFile: vi.fn(),
  watchCurrentFile: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./utils/exportApi', () => ({
  exportHtml: vi.fn(),
  exportPdf: vi.fn(),
  openExportedFile: vi.fn(),
}))

describe('App window close behavior', () => {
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
    // 本文件此前没有清理 localStorage：以前挂载时的持久化缺陷恰好会在启动时
    // 把上一用例留下的 currentFile 覆盖成 null，掩盖了用例间的状态泄漏；
    // 启动恢复修复后，泄漏的 currentFile 会被真实恢复并改变用例前提，必须显式清理
    localStorage.clear()
    vi.mocked(getCurrentWindow).mockReturnValue(
      mockWindow as unknown as ReturnType<typeof getCurrentWindow>
    )
  })

  it('does not rewrite an unchanged current file before closing the custom window', async () => {
    const currentPath = 'C:\\notes\\draft.md'
    vi.mocked(getCurrentFile).mockResolvedValue(currentPath)
    vi.mocked(fileRead).mockResolvedValue('# Draft')
    vi.mocked(fileWrite).mockResolvedValue()

    render(<App />)

    await waitFor(() => {
      expect(fileRead).toHaveBeenCalledWith(currentPath)
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => {
      expect(mockWindow.destroy).toHaveBeenCalledTimes(1)
    })

    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('saves a modified current file before closing the custom window', async () => {
    const currentPath = 'C:\\notes\\draft.md'
    vi.mocked(getCurrentFile).mockResolvedValue(currentPath)
    vi.mocked(fileRead).mockResolvedValue('# Draft')
    vi.mocked(fileWrite).mockResolvedValue()
    const user = userEvent.setup()

    render(<App />)

    // 打开文件默认进入预览模式；等预览出现内容（加载流程完成）后再切回编辑修改内容
    await waitFor(() =>
      expect(screen.getByTestId('preview-container')).toHaveTextContent('Draft')
    )
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    const editorElement = screen.getByTestId('editor-container').querySelector('.cm-content')
    await user.click(editorElement!)
    await user.keyboard(' updated')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => {
      // 第三个参数是版本校验的基准：该标签页上一次与磁盘同步的内容
      expect(fileWrite).toHaveBeenCalledWith(currentPath, expect.any(String), '# Draft')
      expect(mockWindow.destroy).toHaveBeenCalledTimes(1)
    })
    expect(vi.mocked(fileWrite).mock.calls[0][1]).not.toBe('# Draft')

    expect(vi.mocked(fileWrite).mock.invocationCallOrder[0]).toBeLessThan(
      mockWindow.destroy.mock.invocationCallOrder[0]
    )
  })

  it('asks for a save path before closing an unsaved document', async () => {
    const savedPath = 'C:\\notes\\untitled.md'
    vi.mocked(getCurrentFile).mockResolvedValue(null)
    vi.mocked(save).mockResolvedValue(savedPath)
    vi.mocked(fileWrite).mockResolvedValue()
    const user = userEvent.setup()

    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后才能输入并关闭
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    const editorElement = screen.getByTestId('editor-container').querySelector('.cm-content')
    expect(editorElement).toBeInTheDocument()

    await user.click(editorElement!)
    await user.keyboard('# Draft')

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => {
      expect(save).toHaveBeenCalled()
      expect(fileWrite).toHaveBeenCalledWith(savedPath, expect.stringContaining('#'))
      expect(mockWindow.destroy).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps an unsaved document open when save-as is cancelled', async () => {
    vi.mocked(getCurrentFile).mockResolvedValue(null)
    vi.mocked(save).mockResolvedValue(null)
    const user = userEvent.setup()

    render(<App />)
    // 空白状态显示欢迎页：Ctrl+N 新建未命名文档后才能输入并关闭
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    const editorElement = screen.getByTestId('editor-container').querySelector('.cm-content')
    expect(editorElement).toBeInTheDocument()

    await user.click(editorElement!)
    await user.keyboard('# Draft')

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => {
      expect(save).toHaveBeenCalled()
    })
    expect(mockWindow.destroy).not.toHaveBeenCalled()
  })
})
