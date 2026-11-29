/**
 * 预览内查找（纯函数部分）。
 *
 * 在预览 DOM 中定位查询词的所有出现位置（Range 列表），供查找条
 * 计数、跳转与 CSS Custom Highlight API 高亮使用。
 * 边界约定：单个文本节点内匹配（跨节点的词拆开显示在 HTML 中本就罕见，
 * 换来实现简单可靠）；大小写不敏感；跳过 script / style 与查看器浮层。
 */

const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT'])

/** 遍历 root 下的可见文本节点（跳过脚本样式等不可见内容） */
function collectTextNodes(root: Element): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      if (SKIPPED_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT
      if (parent.closest('.preview-find-bar')) return NodeFilter.FILTER_REJECT
      // 代码块工具条上的"复制""折叠"等是界面文字，不属于文档内容
      if (parent.closest('button')) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })

  let current = walker.nextNode()
  while (current) {
    nodes.push(current as Text)
    current = walker.nextNode()
  }
  return nodes
}

/**
 * 找出查询词的全部出现位置。
 *
 * @param root 预览内容根元素
 * @param query 查询词；空白（含空串）返回空数组
 * @returns Range 列表（按文档顺序）
 */
export function findTextMatches(root: Element, query: string): Range[] {
  const normalizedQuery = query.toLowerCase()
  if (!normalizedQuery) {
    return []
  }

  const ranges: Range[] = []

  for (const node of collectTextNodes(root)) {
    const text = (node.data ?? '').toLowerCase()
    if (!text) continue

    let from = text.indexOf(normalizedQuery)
    while (from >= 0) {
      const range = document.createRange()
      range.setStart(node, from)
      range.setEnd(node, from + normalizedQuery.length)
      ranges.push(range)
      from = text.indexOf(normalizedQuery, from + normalizedQuery.length)
    }
  }

  return ranges
}

/** 把匹配处滚动到可视区中央（利用 Range 所在元素） */
export function scrollRangeIntoView(range: Range): void {
  const element =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement
  element?.scrollIntoView({ block: 'center', inline: 'nearest' })
}
