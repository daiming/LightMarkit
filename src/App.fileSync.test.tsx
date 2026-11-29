/**
 * 文件同步与保存回归测试。
 *
 * 覆盖的历史缺陷：
 * 1. file-changed 事件在切换文档的窗口期到达时，旧文件的磁盘内容被写进新激活的 Tab；
 * 2. 未修改任何内容时（纯切换文档、窗口失焦）触发无意义写盘；
 * 3. 自动保存后 Tab 脏点不消失、切走再切回重复写盘；
 * 4. 点击标签页切换文档后，监听器仍停在旧文件上，当前文档的外部修改检测不到；
 * 5. 后台标签页的文件被外部修改后，切回时不刷新；
 * 6. 有未保存修改时外部修改被静默丢弃，随后被自动保存覆盖；
 * 7. 关闭窗口 / 安装更新只保存激活文档，其它标签页的未保存内容丢失；
 * 8. 保存失败没有任何提示也不重试；文件被删除没有提示并在下次输入时被重建；
 * 9. 切换视图、新建标签页会重跑"启动恢复"，把激活标签页强行切回旧文件。
 */
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { open, save } from '@tauri-apps/plugin-dialog'
import { listen } from '@tauri-apps/api/event'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type Update } from '@tauri-apps/plugin-updater'
import App from './App'
import {
  FILE_NOT_FOUND_ERROR,
  fileNeedsReload,
  fileRead,
  fileWrite,
  getCurrentFile,
  releaseFile,
  setCurrentFile,
  watchCurrentFile,
} from './utils/fileApi'

const pathA = 'C:\\docs\\alpha.md'
const pathB = 'C:\\docs\\beta.md'

// 窗口对象固定返回同一组 mock，便于断言 destroy 是否被调用
const windowMocks = {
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

// Mock Tauri APIs（与 App.test.tsx 保持一致的模拟面）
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
  getCurrentWindow: vi.fn(() => windowMocks),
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
  scanFolder: vi.fn().mockResolvedValue([]),
}))

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

const preview = () => screen.getByTestId('preview-container')
const tabs = () => screen.getAllByRole('tab')
const activeTabText = () =>
  tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent ?? '<无激活标签页>'
const dirtyDot = () => document.querySelector('.document-tab-dirty')

describe('App 文件同步与保存', () => {
  /** 捕获到的全部 file-changed 处理器（按注册顺序） */
  let fileChangedHandlers: Array<(event: { payload: string }) => void>

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    fileChangedHandlers = []
    vi.mocked(open).mockResolvedValue(null)
    vi.mocked(getCurrentFile).mockResolvedValue(null)
    vi.mocked(fileRead).mockResolvedValue('')
    vi.mocked(fileWrite).mockResolvedValue(undefined)
    vi.mocked(fileNeedsReload).mockResolvedValue(false)

    // 记录每次注册的 file-changed 处理器，便于模拟"事件投递给某个时点的监听器"
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === 'file-changed') {
        fileChangedHandlers.push(handler as unknown as (event: { payload: string }) => void)
      }
      return vi.fn()
    })
  })

  /** 通过"文件 → 打开文件"菜单打开 path，并等待预览区出现 expectedText（打开流程完成） */
  const openFileViaMenu = async (path: string, expectedText: string) => {
    vi.mocked(open).mockResolvedValueOnce(path)
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
    await waitFor(() => expect(preview()).toHaveTextContent(expectedText))
  }

  /** 让 Alpha 与 Beta 各占一个标签页（磁盘内容固定），B 为激活标签页 */
  const openTwoFiles = async () => {
    vi.mocked(fileRead).mockImplementation(async (filePath) =>
      filePath === pathA ? '# Alpha 文档' : '# Beta 文档'
    )
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')
    await openFileViaMenu(pathB, 'Beta 文档')
  }

  /** 向当前注册的 file-changed 监听器投递一个外部变更事件 */
  const fireExternalChange = async (payload: string) => {
    const handler = fileChangedHandlers[fileChangedHandlers.length - 1]
    expect(handler).toBeTruthy()
    await act(async () => {
      handler?.({ payload })
    })
  }

  /** 在激活标签页的编辑器里输入文字，并等到标签页出现脏点 */
  const typeInEditor = async (text: string) => {
    const user = userEvent.setup()
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    const editorElement = screen.getByTestId('editor-container').querySelector('.cm-content')
    await user.click(editorElement!)
    await user.keyboard(text)
    await waitFor(() => expect(dirtyDot()).toBeInTheDocument())
  }

  it('file-changed 读取在途时切换文档，不得把旧文件内容写入新文档', async () => {
    await openTwoFiles()

    // 切回 A，使监听器针对 A 注册
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 文档'))

    // 拦截外部变更触发的 fileRead 并保持挂起，制造"读取在途期间用户切换文档"的窗口
    let resolveExternalRead!: (content: string) => void
    const pendingRead = new Promise<string>((resolve) => {
      resolveExternalRead = resolve
    })
    vi.mocked(fileRead).mockImplementationOnce(() => pendingRead)
    const readsBefore = vi.mocked(fileRead).mock.calls.length

    await fireExternalChange(pathA)

    // 事件经过防抖后才会真正读盘：等这次读取开始（此时仍挂起）
    await waitFor(
      () => expect(vi.mocked(fileRead).mock.calls.length).toBeGreaterThan(readsBefore),
      { timeout: 2000 }
    )

    // fileRead 挂起期间切换到 B —— 全局状态已同步指向 B
    fireEvent.click(tabs()[1])
    await waitFor(() => expect(preview()).toHaveTextContent('Beta 文档'))

    // 旧文件的磁盘读取此刻才返回（修复点：读取结果只能落到它自己所属的标签页）
    resolveExternalRead('# Alpha 外部修改')
    await sleep(400)

    // B 的内容不得被 A 的外部内容污染，也不得触发写盘
    expect(preview()).toHaveTextContent('Beta 文档')
    expect(preview()).not.toHaveTextContent('外部修改')
    expect(fileWrite).not.toHaveBeenCalled()

    // A 的 Tab 拿到的是它自己文件的外部内容，而不是旧内容或别的文档的内容
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 外部修改'), {
      timeout: 2000,
    })
    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('未修改内容时切换文档与窗口失焦都不得触发写盘', async () => {
    await openTwoFiles()

    // 反复切换文档（跨过自动保存防抖窗口），并模拟窗口失焦
    fireEvent.click(tabs()[0])
    fireEvent.click(tabs()[1])
    fireEvent.click(tabs()[0])
    fireEvent.click(tabs()[1])
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    fireEvent(document, new Event('visibilitychange'))
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })

    await sleep(700)

    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('仅在真实修改后自动保存一次，保存后脏点消失且切回不重写', async () => {
    await openTwoFiles()
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 文档'))

    await typeInEditor(' 新增内容')

    // 500ms 防抖后自动保存，且只保存一次。
    // 注：happy-dom 对 CodeMirror 的输入模拟会打乱字符顺序，
    // 因此只断言内容相对原文件发生了变化（与 App.close.test.tsx 的做法一致）
    await waitFor(() => expect(fileWrite).toHaveBeenCalledTimes(1), { timeout: 2000 })
    expect(fileWrite).toHaveBeenCalledWith(pathA, expect.not.stringMatching(/^# Alpha 文档$/), '# Alpha 文档')

    // 保存成功后脏点消失（Tab 同步标记已回写）
    await waitFor(() => expect(dirtyDot()).not.toBeInTheDocument())

    // 切到 B 再切回 A：内容未再变化，不得重复写盘
    fireEvent.click(tabs()[1])
    fireEvent.click(tabs()[0])
    await sleep(700)
    expect(fileWrite).toHaveBeenCalledTimes(1)
  })

  it('激活文档干净时的外部变更事件应正常刷新内容', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileRead).mockResolvedValue('# Alpha 外部刷新')
    await fireExternalChange(pathA)

    await waitFor(() => expect(preview()).toHaveTextContent('外部刷新'), { timeout: 2000 })
    // 外部同步刷新不应触发写盘
    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('再次打开已打开的文件应直接切换而不重新读取磁盘', async () => {
    await openTwoFiles()
    expect(fileRead).toHaveBeenCalledTimes(2)

    // 第三次打开 A：命中已有 Tab 直接切换。磁盘戳未变化，不触发新的磁盘读取
    //（旧实现每次点击文件树都会整文件重读，结果却被丢弃）
    vi.mocked(open).mockResolvedValueOnce(pathA)
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '打开文件' }))
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 文档'))

    expect(fileRead).toHaveBeenCalledTimes(2)
    expect(fileNeedsReload).toHaveBeenCalledWith(pathA)
    // Rust 端当前文件状态仍被同步（用于启动恢复）
    expect(setCurrentFile).toHaveBeenCalledWith(pathA)
  })

  it('切回的标签页若在后台期间被外部修改，应重新读取并显示最新内容', async () => {
    await openTwoFiles()

    // A 在后台期间被其它程序改写：磁盘戳与标签页记录的不一致
    vi.mocked(fileNeedsReload).mockImplementation(async (filePath) => filePath === pathA)
    vi.mocked(fileRead).mockResolvedValue('# Alpha 外部新版本')

    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('外部新版本'), { timeout: 2000 })

    // 只刷新显示，不写盘
    expect(fileWrite).not.toHaveBeenCalled()
    expect(activeTabText()).toContain('alpha.md')
  })

  it('点击标签页切换文档后，监听器应对准当前文档', async () => {
    await openTwoFiles()
    expect(watchCurrentFile).toHaveBeenLastCalledWith(pathB)

    vi.mocked(watchCurrentFile).mockClear()
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(activeTabText()).toContain('alpha.md'))

    // 旧实现里点击标签页不通知 Rust 端，监听器一直盯着 B
    await waitFor(() => expect(watchCurrentFile).toHaveBeenLastCalledWith(pathA))
  })
  it('窗口重新获得焦点时若磁盘已变，应刷新当前文档并重建监听器', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileNeedsReload).mockResolvedValue(true)
    vi.mocked(fileRead).mockResolvedValue('# Alpha 聚焦后的新内容')

    fireEvent(window, new Event('focus'))

    await waitFor(() => expect(preview()).toHaveTextContent('聚焦后的新内容'), {
      timeout: 2000,
    })
    expect(watchCurrentFile).toHaveBeenLastCalledWith(pathA, true)
  })

  it('外部变更事件应防抖：短时间内连续多次事件只读一次盘', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileRead).mockClear()
    vi.mocked(fileRead).mockResolvedValue('# 合并后的内容')

    for (let index = 0; index < 5; index += 1) {
      await fireExternalChange(pathA)
    }

    await waitFor(() => expect(preview()).toHaveTextContent('合并后的内容'), { timeout: 2000 })
    expect(fileRead).toHaveBeenCalledTimes(1)
  })

  it('外部程序尚未写完时不应用半截内容，等文件稳定后只显示完整的一版', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileRead).mockClear()

    // 第一次读到的是对方写到一半的内容；短暂观察后发现磁盘又变了，于是重读
    vi.mocked(fileRead)
      .mockResolvedValueOnce('# 写到一半')
      .mockResolvedValueOnce('# 完整的新内容')
    vi.mocked(fileNeedsReload).mockResolvedValueOnce(true).mockResolvedValue(false)

    await fireExternalChange(pathA)

    await waitFor(() => expect(preview()).toHaveTextContent('完整的新内容'), { timeout: 2000 })
    expect(preview()).not.toHaveTextContent('写到一半')
    expect(fileRead).toHaveBeenCalledTimes(2)
  })

  it('有未保存修改时收到外部变更：暂停自动保存并提示，选择覆盖后以本地内容写盘', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    await typeInEditor(' 本地新增')

    // 500ms 防抖到期之前，其它程序改写了磁盘上的文件
    vi.mocked(fileRead).mockResolvedValue('# Alpha 外部修改后的内容')
    await fireExternalChange(pathA)

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('已被其它程序修改')

    // 超过自动保存防抖窗口：不得把本地内容写盘覆盖外部版本
    await sleep(900)
    expect(fileWrite).not.toHaveBeenCalled()
    expect(dirtyDot()).toBeInTheDocument()

    // 用户明确选择"保留我的修改并覆盖"
    fireEvent.click(screen.getByRole('button', { name: '保留我的修改并覆盖' }))

    await waitFor(() => expect(fileWrite).toHaveBeenCalledTimes(1))
    expect(fileWrite.mock.calls[0][0]).toBe(pathA)
    expect(fileWrite.mock.calls[0][2]).toBeUndefined()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await waitFor(() => expect(dirtyDot()).not.toBeInTheDocument())
  })

  it('冲突时选择"重新加载"应放弃本地修改并载入磁盘版本', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    await typeInEditor(' 本地新增')

    vi.mocked(fileRead).mockResolvedValue('# Alpha 外部修改后的内容')
    await fireExternalChange(pathA)
    await screen.findByRole('alert')

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))

    await waitFor(() =>
      expect(screen.getByTestId('editor-container')).toHaveTextContent('外部修改后的内容')
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(dirtyDot()).not.toBeInTheDocument()
    // 全程没有写盘：磁盘上的外部版本原样保留
    expect(fileWrite).not.toHaveBeenCalled()
  })

  it('保存前若磁盘已被改写（即使没有收到事件），自动保存应被拒绝并提示', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    // 模拟 Rust 端写盘前的版本校验失败
    vi.mocked(fileWrite).mockRejectedValue('FILE_CONFLICT')

    await typeInEditor(' 本地新增')

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('已被其它程序修改')
    // 冲突未处理前不会反复尝试写盘
    await sleep(2300)
    expect(fileWrite).toHaveBeenCalledTimes(1)
  })

  it('保存失败时应显示错误并自动重试一次，成功后清除提示', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileWrite).mockRejectedValueOnce(
      new Error('Failed to rename temp file: 拒绝访问。 (os error 5)')
    )

    await typeInEditor(' 新增内容')

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('无法保存')
    expect(banner).toHaveTextContent('没有写入权限')
    expect(await screen.findByText('保存失败')).toBeInTheDocument()

    // 2 秒后自动重试一次；成功后错误提示与脏点都消失
    await waitFor(() => expect(fileWrite).toHaveBeenCalledTimes(2), { timeout: 4000 })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await waitFor(() => expect(dirtyDot()).not.toBeInTheDocument())
  })

  it('关闭窗口前，应保存其它处于未保存状态的标签页', async () => {
    await openTwoFiles()
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 文档'))

    await typeInEditor(' A的新增')

    // 500ms 防抖到期前切到 B：A 的自动保存定时器被取消，A 停留在"有修改未保存"状态
    fireEvent.click(tabs()[1])
    await waitFor(() => expect(activeTabText()).toContain('beta.md'))

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(windowMocks.destroy).toHaveBeenCalled())

    expect(fileWrite).toHaveBeenCalledWith(pathA, expect.any(String), '# Alpha 文档')
    expect(fileWrite.mock.invocationCallOrder[0]).toBeLessThan(
      windowMocks.destroy.mock.invocationCallOrder[0]
    )
  })

  it('关闭窗口时若有内容保存失败，应保持窗口打开并提示', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileWrite).mockRejectedValue(new Error('Permission denied'))
    await typeInEditor(' 新增内容')

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法保存')

    await sleep(100)
    expect(windowMocks.destroy).not.toHaveBeenCalled()
  })

  it('关闭有未保存修改的标签页时应先保存；保存失败则保持标签页打开', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileWrite).mockRejectedValue(new Error('Permission denied'))
    await typeInEditor(' 新增内容')
    expect(await screen.findByRole('alert')).toHaveTextContent('无法保存')

    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.md' }))
    await sleep(300)

    // 保存不成功就不能关：否则未落盘的修改会被静默丢弃
    expect(tabs()).toHaveLength(1)
    expect(activeTabText()).toContain('alpha.md')
    expect(dirtyDot()).toBeInTheDocument()
  })

  it('关闭已保存的标签页时应释放它在后端的格式快照', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    fireEvent.click(screen.getByRole('button', { name: '关闭 alpha.md' }))

    await waitFor(() => expect(releaseFile).toHaveBeenCalledWith(pathA))
    // 关闭最后一个文件标签页后进入欢迎页空状态（标签栏随内容区一起收起）
    expect(screen.getByTestId('welcome-page')).toBeInTheDocument()
  })

  it('当前文件被外部删除时应提示用户，期间不自动重建，选择后才重新创建', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileRead).mockRejectedValueOnce(FILE_NOT_FOUND_ERROR)
    await fireExternalChange(pathA)

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('已被删除或移动')

    // 用户继续输入：自动保存已暂停，不会把被删除的文件静默重建出来
    await typeInEditor(' 删除后继续写')
    await sleep(900)
    expect(fileWrite).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '在原位置重新创建' }))

    await waitFor(() => expect(fileWrite).toHaveBeenCalledTimes(1))
    expect(fileWrite.mock.calls[0][0]).toBe(pathA)
    expect(fileWrite.mock.calls[0][2]).toBeUndefined()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('在非"后端当前文件"的标签页里按 Ctrl+E，不应被切到别的文档', async () => {
    await openTwoFiles()

    // 模拟真实情况：后端记录的"当前文件"仍是最后经打开流程载入的 B
    vi.mocked(getCurrentFile).mockResolvedValue(pathB)

    fireEvent.click(tabs()[0])
    await waitFor(() => expect(activeTabText()).toContain('alpha.md'))

    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    await sleep(150)

    expect(activeTabText()).toContain('alpha.md')
  })

  it('在预览模式下点击"+"新建标签页，应停留在新建的空白标签页', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')
    vi.mocked(getCurrentFile).mockResolvedValue(pathA)

    fireEvent.click(screen.getByRole('button', { name: '新建标签页' }))
    await sleep(150)

    expect(activeTabText()).toContain('未命名文档')
    // 未命名文档没有文件可监听：应停止监听，而不是继续盯着旧文件
    expect(watchCurrentFile).toHaveBeenLastCalledWith(null)
  })

  it('安装更新前应先保存所有标签页的未保存内容', async () => {
    const downloadAndInstall = vi.fn().mockResolvedValue(undefined)
    vi.mocked(check).mockResolvedValue({
      version: '99.0.0',
      downloadAndInstall,
      close: vi.fn(),
    } as unknown as Update)
    vi.mocked(relaunch).mockResolvedValue(undefined)

    await openTwoFiles()
    fireEvent.click(tabs()[0])
    await waitFor(() => expect(preview()).toHaveTextContent('Alpha 文档'))
    await typeInEditor(' A的新增')

    // 切到 B 取消 A 的自动保存定时器，让 A 停留在"有修改未保存"状态
    fireEvent.click(tabs()[1])
    await waitFor(() => expect(activeTabText()).toContain('beta.md'))

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '关于' }))
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    fireEvent.click(await screen.findByRole('button', { name: '下载并安装' }))

    await waitFor(() => expect(downloadAndInstall).toHaveBeenCalledTimes(1), { timeout: 3000 })

    // 安装会直接重启进程、不经过关闭窗口的保存流程，所以必须在此之前保存
    expect(fileWrite).toHaveBeenCalledWith(pathA, expect.any(String), '# Alpha 文档')
    expect(fileWrite.mock.invocationCallOrder[0]).toBeLessThan(
      downloadAndInstall.mock.invocationCallOrder[0]
    )
  })

  it('关闭保存失败提示条后，标题栏的保存失败状态应同步复位', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileWrite).mockRejectedValue(new Error('Permission denied'))
    await typeInEditor(' 新增内容')

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('无法保存')
    expect(await screen.findByText('保存失败')).toBeInTheDocument()

    // 此前只清掉了横幅，标题栏会残留"保存失败"
    fireEvent.click(within(banner).getByRole('button', { name: '关闭提示' }))

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.queryByText('保存失败')).not.toBeInTheDocument()
  })

  it('保存失败时可从提示条另存为其它位置', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    // 原路径写入失败（只读、被占用等），标签页里保留着未落盘的修改
    vi.mocked(fileWrite).mockRejectedValueOnce(new Error('Permission denied'))
    await typeInEditor(' 新增内容')
    await screen.findByRole('alert')

    // 另存为新路径后内容落盘，标签页改指向新文件
    vi.mocked(save).mockResolvedValueOnce(pathB)
    fireEvent.click(screen.getByRole('button', { name: '另存为…' }))

    await waitFor(() => expect(activeTabText()).toContain('beta.md'))
    expect(fileWrite).toHaveBeenCalledWith(pathB, expect.any(String))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.queryByText('保存失败')).not.toBeInTheDocument()
  })

  it('另存为被取消或失败时保留提示与未保存状态', async () => {
    vi.mocked(fileRead).mockResolvedValue('# Alpha 文档')
    render(<App />)
    await openFileViaMenu(pathA, 'Alpha 文档')

    vi.mocked(fileWrite).mockRejectedValue(new Error('Permission denied'))
    await typeInEditor(' 新增内容')
    await screen.findByRole('alert')

    // 用户在保存对话框点了取消：不能清掉失败提示，也不能把标签页当已保存处理
    vi.mocked(save).mockResolvedValueOnce(null)
    fireEvent.click(screen.getByRole('button', { name: '另存为…' }))
    await sleep(200)

    expect(activeTabText()).toContain('alpha.md')
    expect(dirtyDot()).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('无法保存')
  })
})
