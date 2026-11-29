import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Preview } from './Preview'

// 模拟系统默认浏览器打开
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}))

// 模拟 Mermaid 渲染：跳过真实库加载，返回带 viewBox 的 SVG 供查看器交互测试使用
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({
      svg: '<svg viewBox="0 0 100 100"><rect width="100" height="100"></rect></svg>',
      bindFunctions: vi.fn(),
    })),
  },
}))

describe('Preview', () => {
  it('应该渲染预览容器', () => {
    render(<Preview content="" />)
    const container = screen.getByTestId('preview-container')
    expect(container).toBeInTheDocument()
  })

  it('应该正确渲染普通 Markdown 文本', () => {
    const content = '# 标题\n\n这是一段**粗体**和*斜体*文本。'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    expect(container.querySelector('h1')).toHaveTextContent('标题')
    expect(container.querySelector('strong')).toHaveTextContent('粗体')
    expect(container.querySelector('em')).toHaveTextContent('斜体')
  })

  it('应该正确渲染表格', () => {
    const content = `
| 列1 | 列2 |
| --- | --- |
| 值1 | 值2 |
| 值3 | 值4 |
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')
    const table = container.querySelector('table')

    expect(table).toBeInTheDocument()
    expect(table?.querySelectorAll('th')).toHaveLength(2)
    expect(table?.querySelectorAll('td')).toHaveLength(4)
  })

  it('应该正确渲染任务列表', () => {
    const content = `
- [x] 已完成任务
- [ ] 未完成任务
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')
    const checkboxes = container.querySelectorAll('input[type="checkbox"]')

    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    expect(checkboxes[0]).toBeDisabled()
    expect(checkboxes[1]).toBeDisabled()
  })

  it('应该正确渲染删除线', () => {
    const content = '这是~~删除的文本~~。'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const s = container.querySelector('s')

    expect(s).toBeInTheDocument()
    expect(s).toHaveTextContent('删除的文本')
  })

  it('应该正确渲染链接', () => {
    const content = '[链接文本](https://example.com)'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const link = container.querySelector('a')

    expect(link).toBeInTheDocument()
    expect(link).toHaveAttribute('href', 'https://example.com')
    expect(link).toHaveTextContent('链接文本')
  })

  it('应该正确渲染代码块', () => {
    const content = '`inline code`\n\n```\ncode block\n```'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const inlineCode = container.querySelector('p code')
    const codeBlock = container.querySelector('pre code')

    expect(inlineCode).toHaveTextContent('inline code')
    expect(codeBlock).toHaveTextContent('code block')
    expect(screen.getByRole('button', { name: '复制代码' })).toBeInTheDocument()
  })

  it('renders block and inline mathematical formulas', () => {
    const content = `Inline $p_\\theta(y_t)$

$$
L_{\\mathrm{SFT}} = - \\frac{\\sum_t m_t \\cdot \\log p_\\theta(y_t \\mid x, y_{<t})}{\\sum_t m_t}
$$`

    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    expect(container.querySelector('math.math-inline')).toBeInTheDocument()
    expect(container.querySelector('.math-block math.math-block')).toBeInTheDocument()
    expect(container.querySelector('mfrac')).toBeInTheDocument()
    expect(container.querySelectorAll('msub').length).toBeGreaterThanOrEqual(3)
  })

  it('does not parse formulas inside fenced code blocks', () => {
    render(<Preview content={'```latex\n$$x^2$$\n```'} />)

    const container = screen.getByTestId('preview-container')
    expect(container.querySelector('math')).not.toBeInTheDocument()
    expect(container.querySelector('pre code')).toHaveTextContent('$$x^2$$')
  })

  it('should copy preview code blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<Preview content={'```ts\nconst answer = 42\n```'} />)

    await user.click(screen.getByRole('button', { name: '复制代码' }))

    expect(writeText).toHaveBeenCalledWith('const answer = 42')
    expect(screen.getByRole('button', { name: '复制代码' })).toHaveTextContent('已复制')
  })

  it('应该正确渲染引用块', () => {
    const content = '> 这是引用文本'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const blockquote = container.querySelector('blockquote')

    expect(blockquote).toBeInTheDocument()
    expect(blockquote).toHaveTextContent('这是引用文本')
  })

  it('应该支持自定义 className', () => {
    render(<Preview content="" className="custom-class" />)
    const container = screen.getByTestId('preview-container')
    expect(container).toHaveClass('custom-class')
  })

  it('应该在内容变化时更新渲染', () => {
    const { rerender } = render(<Preview content="# 初始内容" />)
    let container = screen.getByTestId('preview-container')
    expect(container.querySelector('h1')).toHaveTextContent('初始内容')

    rerender(<Preview content="# 更新内容" />)
    container = screen.getByTestId('preview-container')
    expect(container.querySelector('h1')).toHaveTextContent('更新内容')
  })

  it('应该正确渲染嵌套列表', () => {
    const content = `
- 项目 1
  - 子项目 1.1
  - 子项目 1.2
- 项目 2
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')
    const lists = container.querySelectorAll('ul')

    expect(lists.length).toBeGreaterThanOrEqual(2) // 至少有一个主列表和一个嵌套列表
  })

  it('应该正确渲染有序列表', () => {
    const content = `
1. 第一项
2. 第二项
3. 第三项
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')
    const ol = container.querySelector('ol')
    const items = ol?.querySelectorAll('li')

    expect(ol).toBeInTheDocument()
    expect(items).toHaveLength(3)
  })

  it('应该正确渲染分隔线', () => {
    const content = '文本上方\n\n---\n\n文本下方'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const hr = container.querySelector('hr')

    expect(hr).toBeInTheDocument()
  })

  it('应该正确渲染多级标题', () => {
    const content = `
# H1 标题
## H2 标题
### H3 标题
#### H4 标题
##### H5 标题
###### H6 标题
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')

    expect(container.querySelector('h1')).toHaveTextContent('H1 标题')
    expect(container.querySelector('h2')).toHaveTextContent('H2 标题')
    expect(container.querySelector('h3')).toHaveTextContent('H3 标题')
    expect(container.querySelector('h4')).toHaveTextContent('H4 标题')
    expect(container.querySelector('h5')).toHaveTextContent('H5 标题')
    expect(container.querySelector('h6')).toHaveTextContent('H6 标题')
  })

  it('应该正确渲染脚注', () => {
    const content = '正文引用了脚注[^1]。\n\n[^1]: 第一条脚注'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    expect(container.querySelector('.footnote-ref')).toBeInTheDocument()
    expect(container.querySelector('.footnotes')).toBeInTheDocument()
    expect(container.querySelector('.footnote-item')).toHaveTextContent('第一条脚注')
  })

  it('应该自动将 URL 转换为链接', () => {
    const content = '访问 https://example.com 了解更多'
    render(<Preview content={content} />)

    const container = screen.getByTestId('preview-container')
    const link = container.querySelector('a[href="https://example.com"]')

    expect(link).toBeInTheDocument()
  })

  describe('预览中的链接点击', () => {
    /** 触发一次可取消的点击；返回 false 表示默认行为（WebView 页面导航）已被阻止 */
    const click = (element: Element, type = 'click') =>
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))

    beforeEach(() => {
      vi.mocked(openUrl).mockClear()
    })

    it('网页链接应交给系统默认浏览器打开，并阻止页面内导航', () => {
      render(
        <Preview
          content={
            '[标准](https://example.com/a)\n\n[少斜杠](https:/example.com/b)\n\n[协议相对](//example.com/c)'
          }
        />
      )

      const links = Array.from(screen.getByTestId('preview-container').querySelectorAll('a'))
      expect(links).toHaveLength(3)
      links.forEach((link) => expect(click(link)).toBe(false))

      // 按解析后的地址打开：不规范写法也会被正确识别为网页链接
      expect(openUrl).toHaveBeenNthCalledWith(1, 'https://example.com/a')
      expect(openUrl).toHaveBeenNthCalledWith(2, 'https://example.com/b')
      expect(openUrl).toHaveBeenNthCalledWith(
        3,
        new URL('//example.com/c', window.location.href).href
      )
    })

    it('相对链接、file: 链接与自定义协议链接不得导航应用页面', () => {
      // 相对链接若交给 WebView 默认行为，会让整个应用页面被导航并重新加载，
      // 未保存的未命名文档随之丢失；file: 与自定义协议会唤起系统处理器
      render(
        <Preview
          content={[
            '[相对](./other.md)',
            '[文件](file:///C:/Windows/win.ini)',
            '[系统](ms-settings:windowsupdate)',
            '[邮件](mailto:a@example.com)',
          ].join('\n\n')}
        />
      )

      const links = Array.from(screen.getByTestId('preview-container').querySelectorAll('a'))
      expect(links).toHaveLength(4)
      links.forEach((link) => expect(click(link)).toBe(false))

      expect(openUrl).not.toHaveBeenCalled()
    })

    it('中键点击渲染内容里的链接同样不得触发页面导航', () => {
      render(<Preview content="[链接](https://example.com/a)" />)
      const link = screen.getByTestId('preview-container').querySelector('a')

      expect(
        link?.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
      ).toBe(false)
    })

    it('页内锚点链接应保持默认的文档内跳转', () => {
      render(<Preview content={'# 标题\n\n[目录](#标题)\n\n正文[^1]\n\n[^1]: 脚注'} />)

      const links = Array.from(screen.getByTestId('preview-container').querySelectorAll('a'))
      expect(links.length).toBeGreaterThan(0)
      links.forEach((link) => expect(click(link)).toBe(true))

      expect(openUrl).not.toHaveBeenCalled()
    })

    it('Mermaid 图表里的 SVG 链接（只带 xlink:href）也应交给系统默认浏览器', () => {
      render(<Preview content={'```mermaid\nflowchart TD\n  A[节点]\n```\n'} />)

      const container = screen.getByTestId('preview-container')
      const svgNamespace = 'http://www.w3.org/2000/svg'
      const anchor = document.createElementNS(svgNamespace, 'a')
      anchor.setAttribute('xlink:href', 'https://example.com/from-diagram')
      const text = document.createElementNS(svgNamespace, 'text')
      text.textContent = '链接节点'
      anchor.appendChild(text)
      container.querySelector('.mermaid')?.appendChild(anchor)

      expect(click(text)).toBe(false)
      expect(openUrl).toHaveBeenCalledWith('https://example.com/from-diagram')
    })
  })

  it('应该正确渲染混合格式的复杂文档', () => {
    const content = `
# 复杂文档示例

这是一段包含**粗体**、*斜体*和~~删除线~~的文本。

## 任务列表

- [x] 完成的任务
- [ ] 待办任务

## 表格

| 名称 | 状态 |
| --- | --- |
| 任务1 | 完成 |
| 任务2 | 进行中 |

## 代码

\`inline code\` 和代码块：

\`\`\`
function hello() {
  console.log("Hello");
}
\`\`\`

> 引用块内容
    `.trim()

    render(<Preview content={content} />)
    const container = screen.getByTestId('preview-container')

    // 验证各种元素都正确渲染
    expect(container.querySelector('h1')).toBeInTheDocument()
    expect(container.querySelector('h2')).toBeInTheDocument()
    expect(container.querySelector('table')).toBeInTheDocument()
    expect(container.querySelector('input[type="checkbox"]')).toBeInTheDocument()
    expect(container.querySelector('pre code')).toBeInTheDocument()
    expect(container.querySelector('blockquote')).toBeInTheDocument()
    expect(container.querySelector('s')).toBeInTheDocument()
  })
  it('should collapse and expand preview code blocks', async () => {
    const user = userEvent.setup()
    render(<Preview content={'```typescript\n\nconst answer = 42\nconsole.log(answer)\n```'} />)

    const container = screen.getByTestId('preview-container')
    const codeBlock = container.querySelector('pre')
    const collapseButton = screen.getByRole('button', { name: '折叠代码块' })

    expect(codeBlock).not.toHaveAttribute('hidden')
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true')

    await user.click(collapseButton)

    expect(codeBlock).toHaveAttribute('hidden')
    expect(container.querySelector('.preview-code-language')).toHaveTextContent('TS')
    expect(container.querySelector('.preview-code-first-line')).toHaveTextContent(
      'const answer = 42'
    )
    expect(container.querySelector('.preview-code-line-count')).toHaveTextContent('3 行')
    expect(screen.getByRole('button', { name: '展开代码块' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    await user.click(screen.getByRole('button', { name: '展开代码块' }))

    expect(codeBlock).not.toHaveAttribute('hidden')
  })

  it('should keep a code block collapsed when the preview refreshes', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Preview content={'```ts\nconst answer = 42\n```'} />)

    await user.click(screen.getByRole('button', { name: '折叠代码块' }))
    rerender(<Preview content={'```ts\nconst answer = 43\n```\n\nMore text'} />)

    expect(screen.getByTestId('preview-container').querySelector('pre')).toHaveAttribute('hidden')
    expect(
      screen.getByTestId('preview-container').querySelector('.preview-code-first-line')
    ).toHaveTextContent('const answer = 43')
    expect(screen.getByRole('button', { name: '展开代码块' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('双击 Mermaid 图表应打开查看器，ESC 应关闭', async () => {
    render(<Preview content={'```mermaid\ngraph TD; A-->B;\n```'} />)

    // 等待异步 Mermaid 渲染完成（mock 返回带 viewBox 的 SVG）
    const svg = await waitFor(() => {
      const element = document.querySelector('.mermaid svg')
      expect(element).not.toBeNull()
      return element as SVGSVGElement
    })

    fireEvent.dblClick(svg)

    const dialog = await screen.findByRole('dialog', { name: '图表查看器' })
    expect(dialog).toBeInTheDocument()
    // 查看器必须通过 Portal 挂载到 document.body，脱离预览面板的祖先层叠上下文，
    // 否则遮罩无法覆盖应用标题栏（.app-header z-index: 100）
    expect(dialog.parentElement?.isSameNode(document.body)).toBe(true)
    // 查看器内应注入按原始尺寸克隆的 SVG
    expect(document.querySelector('.diagram-viewer-svg-host svg')).not.toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '图表查看器' })).not.toBeInTheDocument()
    })
  })

  it('双击普通文本不应打开图表查看器', () => {
    const { container } = render(<Preview content="普通文本内容" />)

    fireEvent.dblClick(container.querySelector('.preview-content') as HTMLElement)

    expect(screen.queryByRole('dialog', { name: '图表查看器' })).not.toBeInTheDocument()
  })

  it('单击文档图片应打开查看器，ESC 应关闭', async () => {
    const { container } = render(<Preview content={'![示意图](https://example.com/demo.png)'} />)

    const image = container.querySelector('img')
    expect(image).not.toBeNull()

    fireEvent.click(image as HTMLElement)

    const dialog = await screen.findByRole('dialog', { name: '图表查看器' })
    expect(dialog).toBeInTheDocument()
    // 查看器内应注入克隆的图片节点
    expect(document.querySelector('.diagram-viewer-svg-host img')).not.toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '图表查看器' })).not.toBeInTheDocument()
    })
  })

  it('链接内的图片单击应跟随链接语义，不打开查看器', () => {
    const { container } = render(
      <Preview content={'[![示意图](https://example.com/demo.png)](https://example.com)'} />
    )

    const image = container.querySelector('img')
    expect(image).not.toBeNull()

    fireEvent.click(image as HTMLElement)

    expect(screen.queryByRole('dialog', { name: '图表查看器' })).not.toBeInTheDocument()
  })

  it('宽表应包在可横向滚动的容器里', () => {
    const { container } = render(
      <Preview content={'| A | B |\n| --- | --- |\n| 1 | 2 |'}
      />
    )

    const wrapper = container.querySelector('.table-wrapper')
    expect(wrapper).not.toBeNull()
    expect(wrapper?.querySelector('table')).not.toBeNull()
  })
})
