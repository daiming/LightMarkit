import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Preview } from './Preview'

/** mock 掉 Mermaid 的动态导入（与既有测试策略一致，避免加载真实依赖） */
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({
      svg: '<svg data-testid="rendered-mermaid"><text>Flow</text></svg>',
      bindFunctions: vi.fn(),
    })),
  },
}))

describe('Preview 预览内查找', () => {
  it('Ctrl+F 打开查找条，Esc 关闭', () => {
    const { container } = render(<Preview content={'# 文档\n\n正文内容'} />)
    const preview = container.querySelector('[data-testid="preview-container"]') as HTMLElement

    fireEvent.keyDown(preview, { key: 'f', ctrlKey: true })
    expect(screen.getByTestId('preview-find-bar')).toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole('textbox', { name: '查找内容' }), { key: 'Escape' })
    expect(screen.queryByTestId('preview-find-bar')).not.toBeInTheDocument()
  })

  it('输入查询词显示计数，Enter 跳转下一处', async () => {
    const { container } = render(<Preview content={'重复一次，再次重复'} />)
    const preview = container.querySelector('[data-testid="preview-container"]') as HTMLElement

    fireEvent.keyDown(preview, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('textbox', { name: '查找内容' })
    fireEvent.change(input, { target: { value: '重复' } })

    // 默认聚焦在输入框上；输入后应显示两处匹配
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('第 1 / 共 2 处')
    })

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('status')).toHaveTextContent('第 2 / 共 2 处')

    // 无匹配时显示「无结果」
    fireEvent.change(input, { target: { value: '不存在' } })
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('无结果')
    })
  })

  it('关闭查找条后其元素被卸载', () => {
    const { container } = render(<Preview content="正文" />)
    const preview = container.querySelector('[data-testid="preview-container"]') as HTMLElement

    fireEvent.keyDown(preview, { key: 'f', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: '关闭查找' }))

    expect(screen.queryByTestId('preview-find-bar')).not.toBeInTheDocument()
  })
})
