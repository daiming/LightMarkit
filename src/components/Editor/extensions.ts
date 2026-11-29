import { EditorState, Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { EditorView } from 'codemirror'
import { slashCommandSource } from './slashCommands'

const headingHighlightStyle = HighlightStyle.define([{ tag: tags.heading, class: 'cm-heading' }])
/**
 * 语法着色总表：所有会出现的标签都映射到带主题令牌的类（颜色定义在 Editor.css）。
 *
 * 这里不再叠加 CodeMirror 的 defaultHighlightStyle——它的颜色是硬编码的浅色值
 * （如链接 #221199、行内代码 #404740），不随主题变化，深色画布上对比度只有 1.3:1。
 * 没有被任何规则命中的标签不着色、继承正文色，任何主题下都可读。
 */
const codeHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.modifier],
    class: 'cm-code-token-keyword',
  },
  { tag: [tags.string, tags.regexp], class: 'cm-code-token-string' },
  { tag: [tags.number, tags.bool, tags.null, tags.character, tags.color, tags.unit], class: 'cm-code-token-literal' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'cm-code-token-comment' },
  { tag: [tags.typeName, tags.className], class: 'cm-code-token-type' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    class: 'cm-code-token-function',
  },
  {
    tag: [tags.operator, tags.compareOperator, tags.logicOperator],
    class: 'cm-code-token-operator',
  },
  // 转义序列（\* \[ 等）：此前沿用 defaultHighlightStyle 的暗橙色，
  // 在深色画布上对比度只有 3.8:1，统一到字面量蓝保证 ≥ 4.5:1
  { tag: tags.escape, class: 'cm-code-token-literal' },
  // Markdown 源码里常见的其余标记（此前由 defaultHighlightStyle 硬编码着色）
  { tag: [tags.link, tags.url], class: 'cm-code-token-link' },
  { tag: tags.monospace, class: 'cm-code-token-string' },
  { tag: [tags.meta, tags.processingInstruction, tags.docComment, tags.docString], class: 'cm-code-token-comment' },
  { tag: [tags.attributeName, tags.tagName], class: 'cm-code-token-type' },
  { tag: [tags.attributeValue], class: 'cm-code-token-string' },
  {
    tag: [
      tags.contentSeparator,
      tags.angleBracket,
      tags.bracket,
      tags.paren,
      tags.squareBracket,
      tags.brace,
      tags.punctuation,
    ],
    class: 'cm-code-token-punctuation',
  },
  // 强调：只改字形（斜体 / 加粗），颜色继承正文
  { tag: tags.emphasis, class: 'cm-code-token-emphasis' },
  { tag: tags.strong, class: 'cm-code-token-strong' },
])

/**
 * 包裹选中文字的辅助函数
 */
function wrapSelection(view: EditorView, before: string, after: string = before) {
  const { state } = view
  const { from, to } = state.selection.main
  const selectedText = state.sliceDoc(from, to)

  if (selectedText) {
    // 有选中文字，包裹它
    view.dispatch({
      changes: [{ from, to, insert: `${before}${selectedText}${after}` }],
      selection: { anchor: from + before.length + selectedText.length + after.length },
    })
  } else {
    // 没有选中文字，插入标记并将光标放在中间
    view.dispatch({
      changes: [{ from, insert: `${before}${after}` }],
      selection: { anchor: from + before.length },
    })
  }

  return true
}

/**
 * 检测当前行是否是列表项
 */
function getCurrentLineListPrefix(state: EditorState, pos: number): string | null {
  const line = state.doc.lineAt(pos)
  const lineText = line.text
  const match = lineText.match(/^(\s*[-*+]\s+)/)
  return match ? match[1] : null
}

/**
 * 列表自动续行
 */
function autoListContinuation(view: EditorView) {
  const { state } = view
  const { from } = state.selection.main
  const listPrefix = getCurrentLineListPrefix(state, from)

  if (listPrefix) {
    const line = state.doc.lineAt(from)
    const lineText = line.text

    // 如果当前行只有列表标记（空列表项），则删除标记
    if (lineText.trim() === listPrefix.trim()) {
      view.dispatch({
        changes: [{ from: line.from, to: line.to, insert: '' }],
        selection: { anchor: line.from },
      })
      return true
    }

    // 否则，插入换行并续行
    view.dispatch({
      changes: [{ from, insert: `\n${listPrefix}` }],
      selection: { anchor: from + 1 + listPrefix.length },
    })
    return true
  }

  return false
}

/**
 * 处理粘贴事件，自动生成链接
 */
function handlePaste(view: EditorView, event: ClipboardEvent) {
  const { state } = view
  const { from, to } = state.selection.main
  const selectedText = state.sliceDoc(from, to)
  const pastedText = event.clipboardData?.getData('text/plain')

  // 如果有选中文字，且粘贴的是 URL，则自动生成链接
  if (
    selectedText &&
    pastedText &&
    (pastedText.startsWith('http://') || pastedText.startsWith('https://'))
  ) {
    event.preventDefault()
    view.dispatch({
      changes: [{ from, to, insert: `[${selectedText}](${pastedText})` }],
      selection: { anchor: from + selectedText.length + pastedText.length + 4 },
    })
    return true
  }

  return false
}

/**
 * 创建编辑辅助扩展
 */
export function createEditingExtensions(): Extension[] {
  return [
    // 默认按键绑定
    keymap.of(defaultKeymap),

    // Tab 键绑定
    keymap.of([indentWithTab]),

    // 括号自动闭合
    closeBrackets(),
    keymap.of(closeBracketsKeymap),

    // Slash commands for common Markdown blocks
    autocompletion({
      override: [slashCommandSource],
      icons: false,
      maxRenderedOptions: 10,
    }),

    // 语法着色全部走带主题令牌的自定义样式（不叠加 CodeMirror 的默认主题，
    // 它的颜色是硬编码的浅色值，深色下不可见）
    syntaxHighlighting(headingHighlightStyle),
    syntaxHighlighting(codeHighlightStyle),

    // 自定义按键绑定
    keymap.of([
      // Ctrl+B 加粗
      {
        key: 'Mod-b',
        preventDefault: true,
        run: (view) => wrapSelection(view, '**'),
      },
      // Ctrl+I 斜体
      {
        key: 'Mod-i',
        preventDefault: true,
        run: (view) => wrapSelection(view, '*'),
      },
      // Enter 键 - 列表自动续行
      {
        key: 'Enter',
        run: (view) => {
          if (autoListContinuation(view)) {
            return true
          }
          return false // 返回 false 使用默认行为
        },
      },
    ]),

    // 粘贴事件处理
    EditorView.domEventHandlers({
      paste: (event, view) => {
        return handlePaste(view, event)
      },
    }),
  ]
}
