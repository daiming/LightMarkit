import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QuickOpen } from './QuickOpen'
import type { OpenableFile } from '../utils/fileMatch'

const files: OpenableFile[] = [
  { path: 'C:\\docs\\api.md', name: 'api.md', relativePath: '技术文档\\api.md' },
  { path: 'C:\\docs\\旧笔记.md', name: '旧笔记.md', relativePath: '归档\\旧笔记.md' },
]

describe('QuickOpen', () => {
  it('渲染输入框并自动聚焦', () => {
    render(
      <QuickOpen files={files} emptyHint="请先打开文件夹" onClose={() => {}} onOpen={() => {}} />
    )

    const input = screen.getByRole('textbox', { name: '筛选文件' })
    expect(input).toBeInTheDocument()
    expect(input).toHaveFocus()
    // 空查询时列出全部候选
    expect(screen.getByText('api.md')).toBeInTheDocument()
    expect(screen.getByText('旧笔记.md')).toBeInTheDocument()
  })

  it('输入查询词后按匹配过滤', () => {
    render(
      <QuickOpen files={files} emptyHint="请先打开文件夹" onClose={() => {}} onOpen={() => {}} />
    )

    fireEvent.change(screen.getByRole('textbox', { name: '筛选文件' }), {
      target: { value: 'api' },
    })

    expect(screen.getByText('api.md')).toBeInTheDocument()
    expect(screen.queryByText('旧笔记.md')).not.toBeInTheDocument()
  })

  it('无候选时显示提示文案', () => {
    render(<QuickOpen files={[]} emptyHint="请先打开文件夹" onClose={() => {}} onOpen={() => {}} />)

    expect(screen.getByText('请先打开文件夹')).toBeInTheDocument()
  })

  it('Enter 打开选中项并关闭浮层', () => {
    const onOpen = vi.fn()
    const onClose = vi.fn()
    render(<QuickOpen files={files} emptyHint="x" onClose={onClose} onOpen={onOpen} />)

    const input = screen.getByRole('textbox', { name: '筛选文件' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onOpen).toHaveBeenCalledWith('C:\\docs\\api.md')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('ArrowDown 改变选中项后 Enter 打开第二项', () => {
    const onOpen = vi.fn()
    render(<QuickOpen files={files} emptyHint="x" onClose={() => {}} onOpen={onOpen} />)

    const input = screen.getByRole('textbox', { name: '筛选文件' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onOpen).toHaveBeenCalledWith('C:\\docs\\旧笔记.md')
  })

  it('Esc 关闭浮层', () => {
    const onClose = vi.fn()
    render(<QuickOpen files={files} emptyHint="x" onClose={onClose} onOpen={() => {}} />)

    fireEvent.keyDown(screen.getByRole('textbox', { name: '筛选文件' }), { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('点击条目打开对应文件', () => {
    const onOpen = vi.fn()
    render(<QuickOpen files={files} emptyHint="x" onClose={() => {}} onOpen={onOpen} />)

    fireEvent.click(screen.getByText('旧笔记.md'))

    expect(onOpen).toHaveBeenCalledWith('C:\\docs\\旧笔记.md')
  })
})
