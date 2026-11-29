import { describe, expect, it } from 'vitest'
import { resolveMarkdownDocLink } from './docLink'

describe('resolveMarkdownDocLink', () => {
  const currentFile = 'C:\\docs\\guide\\readme.md'

  it('相对的 .md 链接应解析为绝对路径并携带锚点', () => {
    expect(resolveMarkdownDocLink('api.md', currentFile)).toEqual({
      path: 'C:\\docs\\guide\\api.md',
      anchor: null,
    })
    expect(resolveMarkdownDocLink('./other/notes.md#使用说明', currentFile)).toEqual({
      path: 'C:\\docs\\guide\\other\\notes.md',
      anchor: '使用说明',
    })
    expect(resolveMarkdownDocLink('../ARCHITECTURE.markdown', currentFile)).toEqual({
      path: 'C:\\docs\\ARCHITECTURE.markdown',
      anchor: null,
    })
  })

  it('页内锚点不算文档间链接', () => {
    expect(resolveMarkdownDocLink('#section', currentFile)).toBeNull()
  })

  it('网页、file 与自定义协议不处理', () => {
    expect(resolveMarkdownDocLink('https://example.com/a.md', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('http://example.com/a.md#x', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('file:///C:/docs/a.md', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('mailto:a@example.com', currentFile)).toBeNull()
  })

  it('UNC 与其它主机路径不处理', () => {
    expect(resolveMarkdownDocLink('//host/share/a.md', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('\\\\host\\share\\a.md', currentFile)).toBeNull()
  })

  it('非 Markdown 扩展名不处理', () => {
    expect(resolveMarkdownDocLink('image.png', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('notes.txt', currentFile)).toBeNull()
    expect(resolveMarkdownDocLink('./data', currentFile)).toBeNull()
  })

  it('未命名文档（无当前文件）无法解析相对路径', () => {
    expect(resolveMarkdownDocLink('api.md', null)).toBeNull()
  })

  it('绝对 Windows 路径可直接使用', () => {
    expect(resolveMarkdownDocLink('D:\\notes\\a.md#安装', null)).toEqual({
      path: 'D:\\notes\\a.md',
      anchor: '安装',
    })
  })
})

describe('resolveMarkdownDocLink：站点绝对路径', () => {
  it('Windows 上以单个 / 开头的站点绝对路径不处理', () => {
    expect(resolveMarkdownDocLink('/docs/readme.md', 'C:/docs/a.md')).toBeNull()
    expect(resolveMarkdownDocLink('/docs/readme.md', null)).toBeNull()
  })
})
