import { describe, expect, it } from 'vitest'
import { classifyDropPaths, isMarkdownPath } from './dragDrop'

describe('dragDrop', () => {
  it('识别 Markdown 扩展名（大小写不敏感）', () => {
    expect(isMarkdownPath('C:\\a.md')).toBe(true)
    expect(isMarkdownPath('C:\\b.MARKDOWN')).toBe(true)
    expect(isMarkdownPath('C:\\c.txt')).toBe(false)
    expect(isMarkdownPath('C:\\文件夹')).toBe(false)
  })

  it('路径应分为文件、文件夹与不支持三类', async () => {
    const outcome = await classifyDropPaths(
      [
        'C:\\docs\\a.md',
        'C:\\notes',
        'C:\\img.png',
        'D:\\b.markdown',
        'C:\\ghost.md',
      ],
      async (path) => {
        if (path === 'C:\\notes') return 'dir'
        if (path === 'C:\\ghost.md') return 'missing'
        return 'file'
      }
    )

    expect(outcome.markdownFiles).toEqual(['C:\\docs\\a.md', 'D:\\b.markdown'])
    expect(outcome.folders).toEqual(['C:\\notes'])
    expect(outcome.unsupported).toEqual(['C:\\img.png', 'C:\\ghost.md'])
  })

  it('分类 IPC 抛错时按不存在处理并继续', async () => {
    const outcome = await classifyDropPaths(['C:\\a.md', 'C:\\b.md'], async (path) => {
      if (path === 'C:\\a.md') throw new Error('ipc down')
      return 'file'
    })

    expect(outcome.markdownFiles).toEqual(['C:\\b.md'])
    expect(outcome.unsupported).toEqual(['C:\\a.md'])
  })

  it('文件夹即使带 .md 后缀也按文件夹处理', async () => {
    const outcome = await classifyDropPaths(['C:\\笔记.md'], async () => 'dir')
    expect(outcome.folders).toEqual(['C:\\笔记.md'])
    expect(outcome.markdownFiles).toEqual([])
  })
})
