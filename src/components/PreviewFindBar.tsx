/**
 * 预览查找条（PreviewFindBar）
 *
 * 用途：预览模式下 Ctrl+F 唤起的右上角浮层。显示「第 n / 共 N 处」，
 * Enter / Shift+Enter 与 ↑↓ 按钮在匹配项之间跳转，Esc 关闭。
 * 高亮用 CSS Custom Highlight API（不改 DOM、不影响渲染与导出）；
 * 运行环境不支持时仅保留跳转能力。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { findTextMatches, scrollRangeIntoView } from '../utils/previewSearch'
import './PreviewFindBar.css'

/** Custom Highlight 高亮的注册名（与 ::highlight(preview-find) 对应） */
const HIGHLIGHT_NAME = 'preview-find'

interface PreviewFindBarProps {
  /** 预览内容根元素（匹配与高亮的作用范围） */
  getRoot: () => HTMLElement | null
  /** 内容版本号：预览重渲后重新计算匹配 */
  contentKey: string
  onClose: () => void
}

export function PreviewFindBar({ getRoot, contentKey, onClose }: PreviewFindBarProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const matches = useMemo(() => {
    const root = getRoot()
    return root ? findTextMatches(root, query) : []
    // contentKey 变化（内容重渲）后必须重算，故纳入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, contentKey, getRoot])

  // 查询或内容变化后把焦点项收敛到有效范围
  const effectiveIndex = matches.length > 0 ? Math.min(activeIndex, matches.length - 1) : 0

  // 高亮注册：CSS Custom Highlight API；不支持的环境跳过（不影响计数与跳转）
  useEffect(() => {
    const highlightApi = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights
    if (!highlightApi) {
      return
    }

    if (matches.length === 0) {
      highlightApi.delete(HIGHLIGHT_NAME)
      return
    }

    try {
      const HighlightConstructor = (
        globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
      ).Highlight
      if (!HighlightConstructor) return
      highlightApi.set(HIGHLIGHT_NAME, new HighlightConstructor(...matches))
    } catch {
      highlightApi.delete(HIGHLIGHT_NAME)
    }

    return () => {
      highlightApi.delete(HIGHLIGHT_NAME)
    }
  }, [matches])

  // 挂载时聚焦输入框
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const jumpTo = (index: number) => {
    if (matches.length === 0) return
    const next = ((index % matches.length) + matches.length) % matches.length
    setActiveIndex(next)
    scrollRangeIntoView(matches[next])
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }

    if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault()
      jumpTo(effectiveIndex + (event.shiftKey && event.key === 'Enter' ? -1 : 1))
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      jumpTo(effectiveIndex - 1)
    }
  }

  const countText =
    query.trim() === ''
      ? ''
      : matches.length === 0
        ? '无结果'
        : `第 ${effectiveIndex + 1} / 共 ${matches.length} 处`

  return (
    <div
      className="preview-find-bar"
      role="search"
      aria-label="查找"
      data-testid="preview-find-bar"
    >
      <input
        ref={inputRef}
        type="text"
        className="preview-find-input"
        placeholder="在文档中查找…"
        aria-label="查找内容"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setActiveIndex(0)
        }}
        onKeyDown={handleKeyDown}
      />
      <span className="preview-find-count" role="status" aria-live="polite">
        {countText}
      </span>
      <button
        type="button"
        className="preview-find-button"
        onClick={() => jumpTo(effectiveIndex - 1)}
        disabled={matches.length === 0}
        aria-label="上一处"
        title="上一处 (Shift+Enter)"
      >
        ↑
      </button>
      <button
        type="button"
        className="preview-find-button"
        onClick={() => jumpTo(effectiveIndex + 1)}
        disabled={matches.length === 0}
        aria-label="下一处"
        title="下一处 (Enter)"
      >
        ↓
      </button>
      <button
        type="button"
        className="preview-find-button"
        onClick={onClose}
        aria-label="关闭查找"
        title="关闭 (Esc)"
      >
        ×
      </button>
    </div>
  )
}
