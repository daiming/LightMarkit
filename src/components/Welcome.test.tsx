import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Welcome } from './Welcome'
import type { RecentItem } from '../utils/recentStorage'

const sampleRecents: RecentItem[] = [
  { type: 'file', path: 'C:\\docs\\a.md', name: 'a.md', ts: 2 },
  { type: 'folder', path: 'C:\\notes', name: 'notes', ts: 1 },
]

describe('Welcome', () => {
  it('应渲染产品名与三个入口', () => {
    render(
      <Welcome
        recentItems={[]}
        isMacOS={false}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onNewDocument={() => {}}
        onOpenRecent={() => {}}
        onRemoveRecent={() => {}}
      />
    )

    expect(screen.getByTestId('welcome-page')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'LightMarkit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开文件 Ctrl+O' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开文件夹 Ctrl+Shift+O' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新建文档 Ctrl+N' })).toBeInTheDocument()
  })

  it('没有最近记录时应显示空提示', () => {
    render(
      <Welcome
        recentItems={[]}
        isMacOS={false}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onNewDocument={() => {}}
        onOpenRecent={() => {}}
        onRemoveRecent={() => {}}
      />
    )

    expect(screen.getByText('还没有打开过任何文档。')).toBeInTheDocument()
  })

  it('点击入口与最近记录应触发对应回调', () => {
    const onOpenFile = vi.fn()
    const onOpenFolder = vi.fn()
    const onNewDocument = vi.fn()
    const onOpenRecent = vi.fn()
    render(
      <Welcome
        recentItems={sampleRecents}
        isMacOS={false}
        onOpenFile={onOpenFile}
        onOpenFolder={onOpenFolder}
        onNewDocument={onNewDocument}
        onOpenRecent={onOpenRecent}
        onRemoveRecent={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '打开文件 Ctrl+O' }))
    fireEvent.click(screen.getByRole('button', { name: '打开文件夹 Ctrl+Shift+O' }))
    fireEvent.click(screen.getByRole('button', { name: '新建文档 Ctrl+N' }))
    fireEvent.click(screen.getByRole('button', { name: '文件 a.md' }))

    expect(onOpenFile).toHaveBeenCalledTimes(1)
    expect(onOpenFolder).toHaveBeenCalledTimes(1)
    expect(onNewDocument).toHaveBeenCalledTimes(1)
    expect(onOpenRecent).toHaveBeenCalledWith(sampleRecents[0])
  })

  it('单条移除不应触发打开', () => {
    const onOpenRecent = vi.fn()
    const onRemoveRecent = vi.fn()
    render(
      <Welcome
        recentItems={sampleRecents}
        isMacOS={false}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onNewDocument={() => {}}
        onOpenRecent={onOpenRecent}
        onRemoveRecent={onRemoveRecent}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '移除 notes' }))

    expect(onRemoveRecent).toHaveBeenCalledWith(sampleRecents[1])
    expect(onOpenRecent).not.toHaveBeenCalled()
  })

  it('macOS 下快捷键应以 ⌘ 显示', () => {
    render(
      <Welcome
        recentItems={[]}
        isMacOS={true}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onNewDocument={() => {}}
        onOpenRecent={() => {}}
        onRemoveRecent={() => {}}
      />
    )

    expect(screen.getByText('⌘O')).toBeInTheDocument()
    expect(screen.getByText('⌘P')).toBeInTheDocument()
  })
})
