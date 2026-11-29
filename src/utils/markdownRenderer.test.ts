import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readImageAsDataUrl } from './imageApi'
import {
  clearImageDataUrlCache,
  clearMarkdownRenderCache,
  hydrateLocalImages,
  renderMermaidDiagrams,
  renderMarkdownToExportHtml,
  renderMarkdownToHtml,
  renderMarkdownToHtmlWithEmbeddedImages,
  resolveLocalImagePath,
  resolveRelativeDocPath,
} from './markdownRenderer'

vi.mock('./imageApi', () => ({
  readImageAsDataUrl: vi.fn(),
}))

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({
      svg: '<svg data-testid="rendered-mermaid"><rect fill="#ff8800" stroke="#0088ff"></rect><text style="color:#ffffff;fill:#ffffff">Flow</text></svg>',
      bindFunctions: vi.fn(),
    })),
  },
}))

describe('markdownRenderer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 渲染与图片缓存为模块级状态，测试之间必须清空以保证隔离
    clearMarkdownRenderCache()
    clearImageDataUrlCache()
  })

  it('应该识别 Typora 风格的 Windows 本地图片路径', () => {
    const content =
      '![image-20260706010200965](C:\\\\Users\\\\Lenovo\\\\AppData\\\\Roaming\\\\Typora\\\\typora-user-images\\\\image-20260706010200965.png)'
    const html = renderMarkdownToHtml(content)
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const image = wrapper.querySelector('img')

    expect(image).not.toBeNull()
    expect(image).toHaveAttribute(
      'data-local-src',
      'C:\\Users\\Lenovo\\AppData\\Roaming\\Typora\\typora-user-images\\image-20260706010200965.png'
    )
  })

  it('应该接受 file URL 图片路径', () => {
    const content =
      '![image](file:///C:/Users/Lenovo/AppData/Roaming/Typora/typora-user-images/image.png)'
    const html = renderMarkdownToHtml(content)
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const image = wrapper.querySelector('img')

    expect(image).not.toBeNull()
    expect(image).toHaveAttribute(
      'data-local-src',
      'C:\\Users\\Lenovo\\AppData\\Roaming\\Typora\\typora-user-images\\image.png'
    )
  })

  it('应该按当前 Markdown 文件位置解析相对图片路径', () => {
    const path = resolveLocalImagePath('./assets/diagram.png', 'D:\\notes\\draft.md')

    expect(path).toBe('D:\\notes\\assets\\diagram.png')
  })

  it('指向其它主机的图片路径不得被当作本地图片读取', () => {
    // 图片路径完全由文档内容决定；放行这些写法等于让"打开一个文档"触发本机向任意主机
    // 发起 SMB 连接并自动做 NTLM 认证
    const remoteSources = [
      'file://attacker.example/share/a.png',
      'file:////attacker.example/share/a.png',
      '//attacker.example/share/a.png',
      '%5C%5Cattacker.example%5Cshare%5Ca.png',
      '\\\\attacker.example\\share\\a.png',
      '\\\\?\\C:\\a.png',
    ]

    remoteSources.forEach((source) => {
      expect(resolveLocalImagePath(source, 'D:\\notes\\draft.md')).toBeNull()
    })

    // 本机路径不受影响
    expect(resolveLocalImagePath('file:///C:/Users/me/a.png')).toBe('C:\\Users\\me\\a.png')
    expect(resolveLocalImagePath('file://localhost/C:/Users/me/a.png')).toBe('C:\\Users\\me\\a.png')
    expect(resolveLocalImagePath('C:\\Users\\me\\a.png')).toBe('C:\\Users\\me\\a.png')
    expect(resolveLocalImagePath('./assets/a.png', 'D:\\notes\\draft.md')).toBe(
      'D:\\notes\\assets\\a.png'
    )
  })

  it('渲染含远程主机图片路径的文档时不得产生本地图片读取标记', () => {
    const html = renderMarkdownToHtml(
      '![x](file://attacker.example/share/a.png)\n\n![y](//attacker.example/share/b.png)'
    )
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html

    wrapper.querySelectorAll('img').forEach((image) => {
      expect(image).not.toHaveAttribute('data-local-src')
    })
  })

  it('应该保留远程图片地址', () => {
    const html = renderMarkdownToHtml('![remote](https://example.com/image.png)')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const image = wrapper.querySelector('img')

    expect(image).toHaveAttribute('src', 'https://example.com/image.png')
    expect(image).not.toHaveAttribute('data-local-src')
  })

  it('应该正确渲染脚注，而不是生成指向脚注正文的普通链接', () => {
    const html = renderMarkdownToHtml('正文引用了脚注[^1]。\n\n[^1]: 第一条脚注')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const reference = wrapper.querySelector('.footnote-ref a')
    const item = wrapper.querySelector('.footnote-item')

    expect(reference).toHaveAttribute('href', '#fn1')
    expect(item).toHaveTextContent('第一条脚注')
    expect(wrapper.querySelector('.footnotes')).not.toBeNull()
    expect(wrapper.querySelector('a[href="%E7%AC%AC%E4%B8%80%E6%9D%A1%E8%84%9A%E6%B3%A8"]')).toBeNull()
  })

  it('预览中的任务复选框应该是只读的', () => {
    const html = renderMarkdownToHtml('- [x] 已完成\n- [ ] 未完成')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const checkboxes = wrapper.querySelectorAll<HTMLInputElement>('.task-list-item-checkbox')

    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    checkboxes.forEach((checkbox) => expect(checkbox).toBeDisabled())
  })

  it('should escape raw HTML from Markdown content', () => {
    const html = renderMarkdownToHtml('<script>alert("xss")</script><img src=x onerror=alert(1)>')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html

    expect(wrapper.querySelector('script')).toBeNull()
    expect(wrapper.querySelector('img')).toBeNull()
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('&lt;img')
  })

  it('任务列表项中的原始 HTML 必须被转义，不得绕过 html:false', () => {
    // markdown-it-task-lists 的 label / labelAfter 模式会把任务项源码原样拼成 html_inline，
    // 这里固化"任务项与其它块级元素一样转义"的行为，防止该选项被改回去。
    const content = [
      '- [ ] <img src=x onerror=alert(1)>',
      '- [x] <script>window.__pwned = 1</script>',
      '1. [ ] <img data-local-src="C:/Windows/win.ini" src="x.png">',
      '- [ ] <meta http-equiv="refresh" content="0; url=https://example.invalid/">',
    ].join('\n')
    const html = renderMarkdownToHtml(content)
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html

    // 只允许存在插件自己生成的只读复选框，不能出现任何来自文档内容的标签
    const inputs = wrapper.querySelectorAll<HTMLInputElement>('input')
    expect(inputs).toHaveLength(4)
    inputs.forEach((checkbox) => expect(checkbox).toBeDisabled())
    expect(wrapper.querySelector('img, script, meta, label')).toBeNull()
    // 导出 HTML 使用同一段渲染结果并经 innerHTML 往返序列化，因此对序列化结果同样断言
    expect(wrapper.innerHTML).not.toMatch(/<(img|script|meta|label)[\s>/]/i)
    // 原文以转义文本的形式保留
    expect(wrapper.textContent).toContain('<img src=x onerror=alert(1)>')
  })

  it('任务列表项中的行内格式只渲染一次，不重复显示原始标记', () => {
    const html = renderMarkdownToHtml('- [ ] 先看 **重点** 再做 `代码`')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = html
    const item = wrapper.querySelector('.task-list-item')

    expect(item).not.toBeNull()
    expect(item?.querySelector('strong')).toHaveTextContent('重点')
    expect(item?.querySelector('code')).toHaveTextContent('代码')
    expect(item?.textContent).toMatch(/^\s*先看 重点 再做 代码\s*$/)
  })

  describe('渲染兼容包', () => {
    /** 渲染并解析为 DOM 的便捷封装 */
    const render = (content: string, options?: Parameters<typeof renderMarkdownToHtml>[1]) => {
      const wrapper = document.createElement('div')
      wrapper.innerHTML = renderMarkdownToHtml(content, options)
      return wrapper
    }

    describe('front matter 属性块', () => {
      it('文档开头的 front matter 应渲染为折叠的属性表，而不是二级标题', () => {
        const wrapper = render('---\ntitle: 发布说明\ndate: 2026-11-29\n---\n\n# 正文标题\n')
        const details = wrapper.querySelector('details.front-matter')

        expect(details).not.toBeNull()
        expect(details?.querySelector('.front-matter-summary')).toHaveTextContent('文档属性（2 项）')
        expect(details?.querySelector('th')).toHaveTextContent('title')
        expect(details?.querySelector('td')).toHaveTextContent('发布说明')
        // 正文照常渲染，front matter 不得变成标题
        expect(wrapper.querySelectorAll('h1')).toHaveLength(1)
        expect(wrapper.querySelectorAll('h2')).toHaveLength(0)
      })

      it('没有结束行的 --- 不是 front matter，按普通内容渲染', () => {
        const wrapper = render('---\ntitle: 未闭合\n\n# 正文\n')
        expect(wrapper.querySelector('details.front-matter')).toBeNull()
        expect(wrapper.querySelector('hr')).not.toBeNull()
      })

      it('正文中间的 --- 仍按水平线渲染', () => {
        const wrapper = render('# 标题\n\n---\n\n段落')
        expect(wrapper.querySelector('details.front-matter')).toBeNull()
        expect(wrapper.querySelector('hr')).not.toBeNull()
      })

      it('首行是键、但含列表值时不按简单键值拆分，整块放入代码框保底', () => {
        const wrapper = render('---\ntags:\n  - 第一项\n  - 第二项\n---\n\n正文\n')
        const details = wrapper.querySelector('details.front-matter')

        expect(details).not.toBeNull()
        expect(details?.querySelector('.front-matter-raw code')).toHaveTextContent('第二项')
        expect(details?.querySelector('table')).toBeNull()
      })

      it('front matter 内容必须转义，不得注入 HTML', () => {
        const wrapper = render('---\ntitle: <img src=x onerror=alert(1)>\n---\n\n正文\n')

        expect(wrapper.querySelector('img')).toBeNull()
        expect(wrapper.querySelector('td')?.textContent).toContain('<img src=x onerror=alert(1)>')
      })
    })

    describe('==高亮==', () => {
      it('应渲染为 mark 元素', () => {
        const wrapper = render('这段是==重点内容==，其余普通。')
        const mark = wrapper.querySelector('mark')

        expect(mark).not.toBeNull()
        expect(mark).toHaveTextContent('重点内容')
      })

      it('高亮内可嵌套行内格式', () => {
        const wrapper = render('==**加粗**与`代码`==')
        const mark = wrapper.querySelector('mark')

        expect(mark?.querySelector('strong')).toHaveTextContent('加粗')
        expect(mark?.querySelector('code')).toHaveTextContent('代码')
      })

      it('比较语义的 a == b == c 不当作高亮', () => {
        const wrapper = render('判断 a == b == c 的结果')
        expect(wrapper.querySelector('mark')).toBeNull()
        expect(wrapper.textContent).toContain('a == b == c')
      })

      it('未闭合的 == 按普通文本显示', () => {
        const wrapper = render('这里有 == 一个未闭合的高亮')
        expect(wrapper.querySelector('mark')).toBeNull()
      })
    })

    describe('提示块', () => {
      const cases = [
        ['[!NOTE]', '说明', 'callout-note'],
        ['[!TIP]', '提示', 'callout-tip'],
        ['[!IMPORTANT]', '重要', 'callout-important'],
        ['[!WARNING]', '警告', 'callout-warning'],
        ['[!CAUTION]', '注意', 'callout-caution'],
      ] as const

      it.each(cases)('%s 渲染为带标题的提示框', (marker, label, className) => {
        const wrapper = render(`> ${marker}\n> 这是提示内容`)
        const callout = wrapper.querySelector(`.${className}`)

        expect(callout).not.toBeNull()
        expect(callout?.querySelector('.callout-title')).toHaveTextContent(label)
        expect(callout?.textContent).toContain('这是提示内容')
        expect(wrapper.querySelector('blockquote')).toBeNull()
      })

      it('标记行之后的正文从下一行开始，顶部不得多出空行', () => {
        const wrapper = render('> [!NOTE]\n> 第一行正文\n> 第二行正文')
        const title = wrapper.querySelector('.callout-title')

        expect(title?.nextElementSibling?.textContent).not.toMatch(/^\s/)
      })

      it('未知类型的 [!FOO] 保持普通引用块并显示原文', () => {
        const wrapper = render('> [!FOO]\n> 内容')

        expect(wrapper.querySelector('.callout')).toBeNull()
        expect(wrapper.querySelector('blockquote')).not.toBeNull()
        expect(wrapper.querySelector('blockquote')?.textContent).toContain('[!FOO]')
      })

      it('普通引用块不受影响', () => {
        const wrapper = render('> 普通引用')

        expect(wrapper.querySelector('blockquote')).not.toBeNull()
        expect(wrapper.querySelector('.callout')).toBeNull()
      })
    })

    describe('行内 HTML 白名单', () => {
      it('白名单标签应正常渲染', () => {
        const wrapper = render(
          '快捷键<kbd>Ctrl</kbd><kbd>S</kbd>、化学式 H<sub>2</sub>O、上标 x<sup>2</sup>、<mark>标记</mark>与<u>下划线</u><br>换行后<del>删除</del><ins>新增</ins><abbr title="World Wide Web">WWW</abbr>'
        )

        expect(wrapper.querySelectorAll('kbd')).toHaveLength(2)
        expect(wrapper.querySelector('sub')).toHaveTextContent('2')
        expect(wrapper.querySelector('sup')).toHaveTextContent('2')
        expect(wrapper.querySelector('mark')).toHaveTextContent('标记')
        expect(wrapper.querySelector('u')).toHaveTextContent('下划线')
        expect(wrapper.querySelector('br')).not.toBeNull()
        expect(wrapper.querySelector('del')).toHaveTextContent('删除')
        expect(wrapper.querySelector('ins')).toHaveTextContent('新增')
        expect(wrapper.querySelector('abbr')).toHaveAttribute('title', 'World Wide Web')
      })

      it('带非 title 属性的标签整体按纯文本转义', () => {
        const wrapper = render('<mark class="x">内容</mark><u onclick="evil()">点我</u>')

        expect(wrapper.querySelector('mark')).toBeNull()
        expect(wrapper.querySelector('u')).toBeNull()
        // typographer 会把直引号转成弯引号，这里只断言标签与属性名的原始形态保留为文本
        expect(wrapper.textContent).toContain('<mark class=')
        expect(wrapper.textContent).toContain('<u onclick=')
      })

      it('script 与 iframe 等危险标签不得进入渲染产物', () => {
        const html = renderMarkdownToHtml(
          '<script>alert(1)</script><iframe src="https://example.invalid"></iframe>'
        )
        const wrapper = document.createElement('div')
        wrapper.innerHTML = html

        expect(wrapper.querySelector('script')).toBeNull()
        expect(wrapper.querySelector('iframe')).toBeNull()
        expect(html).toContain('&lt;script&gt;')
      })

      it('title 属性值必须转义', () => {
        const wrapper = render('<abbr title="&quot;><script>alert(1)</script>">X</abbr>')

        expect(wrapper.querySelector('script')).toBeNull()
        const abbr = wrapper.querySelector('abbr')
        // 引号被转义后属性值保持单一字符串，不会截断标签或注入新标签
        expect(abbr).not.toBeNull()
      })

      it('白名单结束标签正常渲染，未知结束标签转义', () => {
        const wrapper = render('<kbd>Ctrl</kbd></div>')

        expect(wrapper.querySelector('kbd')).not.toBeNull()
        expect(wrapper.querySelector('div')).toBeNull()
        expect(wrapper.textContent).toContain('</div>')
      })
    })

    describe('软换行开关', () => {
      const content = '第一行\n第二行'

      it('默认（break）把段落内单换行渲染为 <br>', () => {
        const wrapper = render(content)
        expect(wrapper.querySelector('p > br')).not.toBeNull()
      })

      it("softBreak: 'ignore' 时单换行不产生 <br>", () => {
        const wrapper = render(content, { softBreak: 'ignore' })
        expect(wrapper.querySelector('br')).toBeNull()
        expect(wrapper.querySelector('p')).toHaveTextContent('第一行 第二行')
      })

      it('两种模式各自命中缓存且互不串扰', () => {
        const first = render(content)
        const second = render(content, { softBreak: 'ignore' })
        const again = render(content)

        expect(first.querySelector('br')).not.toBeNull()
        expect(second.querySelector('br')).toBeNull()
        expect(again.querySelector('br')).not.toBeNull()
      })
    })

    describe('标题锚点', () => {
      it('标题应生成 GitHub 风格的 id，页内锚点可跳转', () => {
        const wrapper = render('## 快速 开始！\n\n[跳转](#快速-开始！)')

        expect(wrapper.querySelector('h2')).toHaveAttribute('id', '快速-开始')
        // markdown-it 会把 href 里的中文标准化为百分号编码，浏览器解析时自动解码
        const href = wrapper.querySelector('a')?.getAttribute('href') ?? ''
        expect(href.startsWith('#')).toBe(true)
        expect(decodeURIComponent(href.slice(1))).toBe('快速-开始！')
      })

      it('行内标记与标点不进入锚点，重名标题依次追加序号', () => {
        const wrapper = render('# **API** 参考\n\n# API 参考\n\n# API 参考\n')
        const headings = wrapper.querySelectorAll('h1')

        expect(headings[0]).toHaveAttribute('id', 'api-参考')
        expect(headings[1]).toHaveAttribute('id', 'api-参考-1')
        expect(headings[2]).toHaveAttribute('id', 'api-参考-2')
      })

      it('全符号标题仍生成可用的锚点', () => {
        const wrapper = render('# !!!\n')

        expect(wrapper.querySelector('h1')).toHaveAttribute('id', 'heading-0')
      })

      it('每次渲染的序号互不影响（缓存外的两次渲染结果一致）', () => {
        const first = render('# 重复\n\n# 重复\n')
        const second = render('# 重复\n\n# 重复\n')

        expect(second.querySelectorAll('h1')[1].id).toBe(first.querySelectorAll('h1')[1].id)
      })
    })

    describe('相对文档路径解析', () => {
      it('应基于当前文档所在目录解析相对路径', () => {
        expect(resolveRelativeDocPath('./api.md', 'C:\\docs\\guide\\readme.md')).toBe(
          'C:\\docs\\guide\\api.md'
        )
        expect(resolveRelativeDocPath('../other.md', 'C:\\docs\\guide\\readme.md')).toBe(
          'C:\\docs\\other.md'
        )
      })

      it('无当前文档或带协议的地址不解析', () => {
        expect(resolveRelativeDocPath('./api.md', null)).toBeNull()
        expect(resolveRelativeDocPath('https://example.com/a.md', 'C:\\docs\\a.md')).toBeNull()
        expect(resolveRelativeDocPath('//host/share/a.md', 'C:\\docs\\a.md')).toBeNull()
      })
    })
  })

  it('应该把 Markdown 本地图片替换为 data URL', async () => {
    vi.mocked(readImageAsDataUrl).mockResolvedValue('data:image/png;base64,abc')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml('![image](C:\\\\Users\\\\Lenovo\\\\image.png)')

    await hydrateLocalImages(wrapper)

    const image = wrapper.querySelector('img')
    expect(readImageAsDataUrl).toHaveBeenCalledWith('C:\\Users\\Lenovo\\image.png')
    expect(image).toHaveAttribute('src', 'data:image/png;base64,abc')
    expect(image).not.toHaveAttribute('data-local-src')
  })

  it('应该处理 HTML img 标签中的本地图片路径', async () => {
    vi.mocked(readImageAsDataUrl).mockResolvedValue('data:image/png;base64,html')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = '<img src="C:\\Users\\Lenovo\\html-image.png" alt="html">'

    await hydrateLocalImages(wrapper)

    const image = wrapper.querySelector('img')
    expect(readImageAsDataUrl).toHaveBeenCalledWith('C:\\Users\\Lenovo\\html-image.png')
    expect(image).toHaveAttribute('src', 'data:image/png;base64,html')
  })

  it('应该为导出 HTML 嵌入本地图片 data URL', async () => {
    vi.mocked(readImageAsDataUrl).mockResolvedValue('data:image/png;base64,export')

    const html = await renderMarkdownToHtmlWithEmbeddedImages('![image](./images/export.png)', {
      currentFile: 'D:\\notes\\draft.md',
    })

    expect(readImageAsDataUrl).toHaveBeenCalledWith('D:\\notes\\images\\export.png')
    expect(html).toContain('data:image/png;base64,export')
    expect(html).not.toContain('data-local-src')
  })

  it('should render Mermaid diagrams before exporting HTML', async () => {
    const html = await renderMarkdownToExportHtml(
      ['```mermaid', 'flowchart TD', '  A --> B', '```'].join('\n')
    )

    expect(html).toContain('data-testid="rendered-mermaid"')
    expect(html).toContain('fill="#ff8800"')
    expect(html).toContain('color:#ffffff')
    expect(html).not.toContain('flowchart TD')
  })

  it('should initialize Mermaid in strict security mode', async () => {
    const mermaidModule = await import('mermaid')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(
      ['```mermaid', 'flowchart TD', '  A --> B', '```'].join('\n')
    )

    await renderMermaidDiagrams(wrapper)

    expect(mermaidModule.default.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: 'strict',
        // 主题色取自应用 Markdown 色板：节点=表头蓝系、分组框=引用块紫系
        themeVariables: expect.objectContaining({
          primaryColor: '#e8f0fe',
          clusterBkg: '#f8f9fe',
          clusterBorder: '#7f56d9',
        }),
        flowchart: expect.objectContaining({
          nodeSpacing: 50,
          rankSpacing: 60,
          useMaxWidth: true,
        }),
      })
    )
  })

  it('未声明方向的 subgraph 应注入 direction TD 保证列内向下展开', async () => {
    const mermaidModule = await import('mermaid')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(
      [
        '```mermaid',
        'flowchart TD',
        '    subgraph 动线B["动线 B"]',
        '        Q0["提交"] --> Q1["审批"]',
        '    end',
        '    subgraph 动线A["动线 A"]',
        '        direction LR',
        '        M1["入库"] --> M2["记账"]',
        '    end',
        '```',
      ].join('\n')
    )

    await renderMermaidDiagrams(wrapper)

    const renderedDefinition = vi.mocked(mermaidModule.default.render).mock.calls[0][1]
    // 未声明方向的分组注入 direction TD（mermaid 11 中 subgraph
    // 不会继承主图方向，不注入则分组内链条横向铺开撑宽整图）
    expect(renderedDefinition).toContain('subgraph 动线B["动线 B"]\n        direction TD')
    // 已显式声明方向的分组不重复注入
    expect(renderedDefinition.match(/direction TD/g)).toHaveLength(1)
    expect(renderedDefinition).toContain('direction LR')
  })

  it('方向改写渲染失败时应回退原始定义重试', async () => {
    const mermaidModule = await import('mermaid')
    vi.mocked(mermaidModule.default.render)
      .mockRejectedValueOnce(new Error('unknown diagram type'))
      .mockResolvedValueOnce({
        svg: '<svg data-testid="fallback-rendered"><g class="node"><rect></rect></g></svg>',
        bindFunctions: vi.fn(),
      } as never)
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(
      ['```mermaid', 'flowchart LR', '    A --> B', '```'].join('\n')
    )

    await renderMermaidDiagrams(wrapper)

    // 第一次用改写后的 TD 定义失败，第二次回退原始 LR 定义成功
    expect(mermaidModule.default.render).toHaveBeenCalledTimes(2)
    const processedDefinition = vi.mocked(mermaidModule.default.render).mock.calls[0][1]
    const fallbackDefinition = vi.mocked(mermaidModule.default.render).mock.calls[1][1]
    expect(processedDefinition).toContain('flowchart TD')
    expect(fallbackDefinition).toContain('flowchart LR')
    expect(wrapper.querySelector('[data-testid="fallback-rendered"]')).not.toBeNull()
    expect(wrapper.querySelector('.mermaid')).not.toHaveAttribute('data-mermaid-error')
  })

  it('横向流程图应改写为自上而下展开', async () => {
    const mermaidModule = await import('mermaid')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(
      ['```mermaid', 'graph LR', '  A --> B --> C', '```'].join('\n')
    )

    await renderMermaidDiagrams(wrapper)

    expect(mermaidModule.default.render).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('graph TD')
    )
  })

  it('直角矩形节点应渲染为圆角矩形', async () => {
    const mermaidModule = await import('mermaid')
    vi.mocked(mermaidModule.default.render).mockResolvedValueOnce({
      svg: '<svg data-testid="rounded-rect"><g class="node"><rect width="100" height="40"></rect></g></svg>',
      bindFunctions: vi.fn(),
    } as never)
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(['```mermaid', 'flowchart TD', '  A', '```'].join('\n'))

    await renderMermaidDiagrams(wrapper)

    const rect = wrapper.querySelector('.node rect')
    expect(rect).toHaveAttribute('rx', '8')
    expect(rect).toHaveAttribute('ry', '8')
  })

  it('单个 Mermaid 图表失败时应该显示错误并继续渲染其他图表', async () => {
    const mermaidModule = await import('mermaid')
    vi.mocked(mermaidModule.default.render)
      .mockRejectedValueOnce(new Error('Parse error on line 2'))
      .mockResolvedValueOnce({
        svg: '<svg data-testid="second-diagram"></svg>',
        bindFunctions: vi.fn(),
      })
    const wrapper = document.createElement('div')
    wrapper.innerHTML = renderMarkdownToHtml(
      [
        '```mermaid',
        'not a valid graph',
        '```',
        '',
        '```mermaid',
        'flowchart TD',
        '  A --> B',
        '```',
      ].join('\n')
    )

    await expect(renderMermaidDiagrams(wrapper)).resolves.toBeUndefined()

    const diagrams = wrapper.querySelectorAll<HTMLElement>('.mermaid')
    expect(diagrams[0]).toHaveAttribute('data-mermaid-error', 'true')
    expect(diagrams[0].querySelector('.mermaid-error-title')).toHaveTextContent(
      'Mermaid 图表渲染失败'
    )
    expect(diagrams[0].querySelector('.mermaid-error-message')).toHaveTextContent(
      'Parse error on line 2'
    )
    expect(diagrams[0].querySelector('.mermaid-error-source')).toHaveTextContent(
      'not a valid graph'
    )
    expect(diagrams[1].querySelector('[data-testid="second-diagram"]')).not.toBeNull()
  })
})

describe('代码块语法高亮', () => {
  it('已知语言应生成 highlight.js token span', () => {
    const html = renderMarkdownToHtml(['```ts', 'const answer: number = 42', '```'].join('\n'))

    expect(html).toContain('language-ts')
    expect(html).toContain('hljs-keyword')
    expect(html).toContain('hljs-number')
  })

  it('代码中的 HTML 应被转义而非注入', () => {
    const html = renderMarkdownToHtml(['```html', '<div class="evil">&</div>', '```'].join('\n'))

    // 高亮输出必须经过转义：不允许出现未转义的原始标签
    expect(html).not.toContain('<div class="evil">')
    expect(html).toContain('&lt;')
    expect(html).toContain('&amp;')
  })

  it('未注册语言应回退为纯文本并保留 language 类名', () => {
    const html = renderMarkdownToHtml(['```notalang', 'const answer = 42', '```'].join('\n'))

    expect(html).toContain('language-notalang')
    expect(html).not.toContain('hljs-')
    // 回退路径由 markdown-it 默认转义，内容仍应安全呈现
    expect(html).toContain('const answer = 42')
  })

  it('语言别名应正常映射高亮', () => {
    const html = renderMarkdownToHtml(['```py', 'print("hi")', '```'].join('\n'))

    expect(html).toContain('language-py')
    expect(html).toContain('hljs-')
  })

  it('mermaid 代码块不走语法高亮分支', () => {
    const html = renderMarkdownToHtml(['```mermaid', 'graph TD; A-->B;', '```'].join('\n'))

    expect(html).toContain('class="mermaid"')
    expect(html).toContain('title="双击放大查看"')
    expect(html).not.toContain('hljs-')
  })

  it('行内代码不参与语法高亮', () => {
    const html = renderMarkdownToHtml('`const answer = 42`')

    expect(html).not.toContain('hljs-')
  })

  it('导出 HTML 应携带高亮标记', async () => {
    const html = await renderMarkdownToExportHtml(['```ts', 'const answer = 42', '```'].join('\n'))

    expect(html).toContain('hljs-keyword')
  })

  it('相同内容与文件路径的渲染应命中缓存且结果一致', () => {
    const content = ['# 标题', '', '正文段落'].join('\n')

    const first = renderMarkdownToHtml(content, { currentFile: 'C:\\docs\\a.md' })
    const second = renderMarkdownToHtml(content, { currentFile: 'C:\\docs\\a.md' })

    // 命中缓存时返回同一份 HTML
    expect(second).toBe(first)

    // 内容变化后 key 失效，重新渲染出不同结果
    const changed = renderMarkdownToHtml(`${content}\n新增段落`, { currentFile: 'C:\\docs\\a.md' })
    expect(changed).not.toBe(first)

    // currentFile 参与缓存键：同内容不同文件时，相对路径图片解析为
    // 不同绝对路径，两条缓存互不干扰
    const imageContent = '![img](./pic.png)'
    const fromA = renderMarkdownToHtml(imageContent, { currentFile: 'C:\\docs\\a.md' })
    const fromB = renderMarkdownToHtml(imageContent, { currentFile: 'D:\\other\\b.md' })
    expect(fromA).toContain('C:\\docs\\pic.png')
    expect(fromB).toContain('D:\\other\\pic.png')
  })

  it('同一本地图片重复水合应命中缓存不重复读取', async () => {
    vi.mocked(readImageAsDataUrl).mockResolvedValue('data:image/png;base64,cached')
    const wrapper = document.createElement('div')
    wrapper.innerHTML = '<img src="C:\\Users\\Lenovo\\repeat.png" alt="img">'

    await hydrateLocalImages(wrapper)
    const firstImage = wrapper.querySelector('img')
    expect(firstImage).toHaveAttribute('src', 'data:image/png;base64,cached')

    // 第二次水合（模拟切换文档切回）：命中缓存，不再发起 IPC
    const secondWrapper = document.createElement('div')
    secondWrapper.innerHTML = '<img src="C:\\Users\\Lenovo\\repeat.png" alt="img">'
    await hydrateLocalImages(secondWrapper)

    expect(readImageAsDataUrl).toHaveBeenCalledTimes(1)
    expect(secondWrapper.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,cached')
  })

  describe('验证修复', () => {
    /** 渲染并解析为 DOM（与"渲染兼容包"里的同名辅助函数一致，作用域彼此独立） */
    const render = (content: string) => {
      const wrapper = document.createElement('div')
      wrapper.innerHTML = renderMarkdownToHtml(content)
      return wrapper
    }

    it('以水平线开头、后面又有水平线的普通文档不得被当作 front matter', () => {
      const content = '---\n这里是以水平线开头的普通文档。\n\n# 的小标题\n\n- 列表项一\n- 列表项二\n\n---\n\n以上内容应正常渲染。\n'
      const wrapper = render(content)

      expect(wrapper.querySelector('details.front-matter')).toBeNull()
      expect(wrapper.querySelector('h1')).toHaveTextContent('的小标题')
      expect(wrapper.querySelectorAll('li')).toHaveLength(2)
      // 两条水平线都按水平线渲染
      expect(wrapper.querySelectorAll('hr')).toHaveLength(2)
    })

    it('围栏内出现标题 / 引用等正文结构时不是 front matter', () => {
      const wrapper = render('---\ntitle: 看起来像属性\n# 但这是标题\n---\n\n正文\n')
      expect(wrapper.querySelector('details.front-matter')).toBeNull()
      expect(wrapper.querySelector('h1')).toHaveTextContent('但这是标题')
    })

    it('空的 --- 围栏按普通内容渲染', () => {
      const wrapper = render('---\n---\n\n正文\n')
      expect(wrapper.querySelector('details.front-matter')).toBeNull()
    })

    it('键为中文、值里带冒号的 front matter 仍正常识别', () => {
      const wrapper = render('---\n标题: 发布说明\n地址: https://example.com/a\n---\n\n正文\n')
      const details = wrapper.querySelector('details.front-matter')
      expect(details?.querySelector('.front-matter-summary')).toHaveTextContent('文档属性（2 项）')
    })

    it('宽表容器应保留表格的源码行号（滚动定位依赖它）', () => {
      const wrapper = render('段落\n\n| A | B |\n| --- | --- |\n| 1 | 2 |')
      expect(wrapper.querySelector('.table-wrapper table')).toHaveAttribute('data-source-line', '3')
    })

    it('提示块应保留源码行号', () => {
      const wrapper = render('段落\n\n> [!NOTE]\n> 内容')
      expect(wrapper.querySelector('.callout')).toHaveAttribute('data-source-line', '3')
    })
  })
})
