/**
 * 预览表格的形态分类。
 *
 * "宽表横向滚动"不能一刀切：对所有单元格一律单行，会让两列的"快捷键 / 说明"表
 * 因为说明文字长而被撑到需要横向拖动；一律允许换行，又会把 8 列的接口表压成
 * 每格两三个字、八九行的细长条。这里在渲染后测量一次，按形态分三类：
 * - compact：内容全部单行也放得下 —— 单行显示并占满正文宽度；
 * - wide：列多且放不下 —— 单元格单行显示，容器横向滚动；
 * - wrap：列少但内容长 —— 占满正文宽度，在单元格内换行（每列保底 6em）。
 * 对应的样式见 Preview.css 中 .table-wrapper 的三个修饰类。
 */

export type TableLayout = 'compact' | 'wide' | 'wrap'

/** 放不下时，达到这个列数才算"宽表"（单行 + 横向滚动）；更少列数视为长文本表（换行） */
const WIDE_TABLE_MIN_COLUMNS = 4

/**
 * 根据测量结果判定表格形态。
 *
 * @param naturalWidth 全部单元格单行时表格的自然宽度（CSS 像素）
 * @param availableWidth 容器的可用宽度（CSS 像素）
 * @param columns 列数
 */
export function classifyTable(
  naturalWidth: number,
  availableWidth: number,
  columns: number
): TableLayout {
  if (naturalWidth <= availableWidth + 1) {
    return 'compact'
  }

  return columns >= WIDE_TABLE_MIN_COLUMNS ? 'wide' : 'wrap'
}

/**
 * 给预览里的每个表格容器打上形态类。必须在容器已完成布局（已挂载且有宽度）时调用；
 * 测量态只在同一次同步执行内存在，不会在界面上闪现。
 *
 * @param root 预览内容根元素
 */
export function applyTableLayouts(root: ParentNode): void {
  const wrappers = Array.from(root.querySelectorAll<HTMLElement>('.table-wrapper'))
  if (wrappers.length === 0) {
    return
  }

  wrappers.forEach((wrapper) => wrapper.classList.add('is-probe'))

  const measured = wrappers.map((wrapper) => {
    const table = wrapper.querySelector('table')
    // 列数取第一行的单元格数：表格有 thead 与 tbody 两个分组，
    // 用 "tr:first-child > *" 会把表头行与表体首行各算一遍
    const firstRow = table?.querySelector('tr')
    return {
      wrapper,
      naturalWidth: table ? table.getBoundingClientRect().width : 0,
      availableWidth: wrapper.clientWidth,
      columns: firstRow ? firstRow.children.length : 0,
    }
  })

  for (const { wrapper, naturalWidth, availableWidth, columns } of measured) {
    wrapper.classList.remove('is-probe')
    wrapper.classList.add(`is-${classifyTable(naturalWidth, availableWidth, columns)}`)
  }
}
