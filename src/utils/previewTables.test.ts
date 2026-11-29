import { describe, expect, it, vi } from 'vitest'
import { applyTableLayouts, classifyTable } from './previewTables'

describe('classifyTable', () => {
  it('全部单行也放得下的表是窄表', () => {
    expect(classifyTable(400, 627, 2)).toBe('compact')
    // 允许 1px 的舍入误差
    expect(classifyTable(628, 627, 2)).toBe('compact')
  })

  it('列多且放不下的表是宽表（单行 + 横向滚动）', () => {
    expect(classifyTable(1400, 627, 8)).toBe('wide')
    expect(classifyTable(1400, 627, 4)).toBe('wide')
  })

  it('列少但内容长的表是长文本表（换行占满）', () => {
    expect(classifyTable(1014, 627, 2)).toBe('wrap')
    expect(classifyTable(1800, 627, 3)).toBe('wrap')
  })
})

describe('applyTableLayouts', () => {
  it('给每个表格容器打上形态类并清除测量态', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<div class="table-wrapper"><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></div>' +
      '<div class="table-wrapper"><table><tbody><tr><td>a</td><td>b</td><td>c</td></tr></tbody></table></div>'

    applyTableLayouts(root)

    const wrappers = Array.from(root.querySelectorAll('.table-wrapper'))
    expect(wrappers).toHaveLength(2)
    for (const wrapper of wrappers) {
      expect(wrapper.classList.contains('is-probe')).toBe(false)
      expect(['is-compact', 'is-wide', 'is-wrap'].some((name) => wrapper.classList.contains(name))).toBe(
        true
      )
    }
  })

  it('列数只按第一行统计（表头与表体分组的表不会把列数翻倍）', () => {
    const root = document.createElement('div')
    // 与 markdown-it 的输出结构一致：thead + tbody 两个分组
    root.innerHTML =
      '<div class="table-wrapper"><table>' +
      '<thead><tr><th>快捷键</th><th>说明</th></tr></thead>' +
      '<tbody><tr><td>Ctrl+E</td><td>很长很长的说明文字</td></tr></tbody>' +
      '</table></div>'

    // 模拟布局：全部单行时 1014px，容器 627px。两列的长文本表应判为"换行占满"
    const table = root.querySelector('table') as HTMLElement
    vi.spyOn(table, 'getBoundingClientRect').mockReturnValue({
      width: 1014,
    } as DOMRect)
    const wrapper = root.querySelector('.table-wrapper') as HTMLElement
    vi.spyOn(wrapper, 'clientWidth', 'get').mockReturnValue(627)

    applyTableLayouts(root)

    // 此前把表头行与表体首行各算一遍，两列被数成四列而误判为宽表
    expect(wrapper.classList.contains('is-wrap')).toBe(true)
    expect(wrapper.classList.contains('is-wide')).toBe(false)
  })

  it('没有表格时什么都不做', () => {
    const root = document.createElement('div')
    root.textContent = '普通正文'
    expect(() => applyTableLayouts(root)).not.toThrow()
  })
})
