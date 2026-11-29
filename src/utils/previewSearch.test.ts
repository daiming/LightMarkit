import { describe, expect, it } from 'vitest'
import { findTextMatches } from './previewSearch'

/** 构造带文本内容的预览结构 */
function buildRoot(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}

describe('findTextMatches', () => {
  it('找出全部出现位置并按文档顺序返回', () => {
    const root = buildRoot('<p>苹果很好吃，苹果酱也是</p>')
    const ranges = findTextMatches(root, '苹果')

    expect(ranges).toHaveLength(2)
    expect(ranges[0].toString()).toBe('苹果')
    expect(ranges[1].toString()).toBe('苹果')
    // 顺序：第一处在第二处之前
    expect(ranges[0].compareBoundaryPoints(Range.START_TO_START, ranges[1])).toBe(-1)
    root.remove()
  })

  it('大小写不敏感', () => {
    const root = buildRoot('<p>hello Hello HELLO</p>')
    expect(findTextMatches(root, 'hello')).toHaveLength(3)
    root.remove()
  })

  it('单个文本节点内的相邻匹配各自成段', () => {
    const root = buildRoot('<p>啊啊啊啊</p>')
    expect(findTextMatches(root, '啊啊')).toHaveLength(2)
    root.remove()
  })

  it('跳过 script 与 style 中的文本', () => {
    const root = buildRoot('<p>目标词</p><script>目标词</script><style>.a{目标词}</style>')
    expect(findTextMatches(root, '目标词')).toHaveLength(1)
    root.remove()
  })

  it('空查询与无匹配返回空数组', () => {
    const root = buildRoot('<p>正文</p>')
    expect(findTextMatches(root, '')).toEqual([])
    expect(findTextMatches(root, '   ')).toEqual([])
    expect(findTextMatches(root, '不存在')).toEqual([])
    root.remove()
  })

  it('同一节点的匹配不重叠（长查询优先连续位置）', () => {
    const root = buildRoot('<p>aaaa</p>')
    const ranges = findTextMatches(root, 'aa')
    expect(ranges).toHaveLength(2)
    expect(ranges[0].toString()).toBe('aa')
    root.remove()
  })
})

describe('findTextMatches：查找范围', () => {
  it('界面控件上的文字（代码块工具条的按钮）不计入匹配', () => {
    const root = buildRoot(
      '<p>复制这段</p><div class="preview-code-block"><button>复制</button><span>复制</span></div>'
    )
    const ranges = findTextMatches(root, '复制')
    // 段落里一处 + 工具条的非按钮文字一处；按钮里的"复制"不算
    expect(ranges).toHaveLength(2)
    root.remove()
  })
})
