/**
 * 快速打开浮层（QuickOpen）
 *
 * 用途：Ctrl+P 在"已打开文件夹的全部 Markdown 文件"里按文件名 / 相对路径
 * 模糊搜索并打开。↑↓ 选择、Enter 打开、Esc 关闭；无结果时给出明确提示。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { matchFiles, type OpenableFile } from '../utils/fileMatch'
import './QuickOpen.css'

interface QuickOpenProps {
  /** 候选文件（来自已打开的文件夹） */
  files: OpenableFile[]
  /** 空候选时的提示文案（如"请先打开文件夹"） */
  emptyHint: string
  onClose: () => void
  onOpen: (path: string) => void
}

export function QuickOpen({ files, emptyHint, onClose, onOpen }: QuickOpenProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const results = useMemo(() => matchFiles(files, query), [files, query])

  // 查询变化导致结果集变小时，把选中项收敛到有效范围（等效于回到第一项）
  const effectiveIndex = Math.min(activeIndex, Math.max(results.length - 1, 0))

  // 打开时聚焦输入框（浮层由 App 条件渲染，挂载即聚焦）
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // 选中项滚入可视区
  useEffect(() => {
    const list = listRef.current
    if (!list) return
    const item = list.children[effectiveIndex] as HTMLElement | undefined
    item?.scrollIntoView({ block: 'nearest' })
  }, [effectiveIndex])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(Math.min(effectiveIndex + 1, Math.max(results.length - 1, 0)))
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(Math.max(effectiveIndex - 1, 0))
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()
      const target = results[effectiveIndex]
      if (target) {
        onOpen(target.path)
        onClose()
      }
    }
  }

  return (
    <div
      className="quick-open-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        // 点击浮层以外区域关闭（容器内点击不关闭）
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        className="quick-open"
        role="dialog"
        aria-modal="true"
        aria-label="快速打开"
        data-testid="quick-open"
      >
        <input
          ref={inputRef}
          type="text"
          className="quick-open-input"
          placeholder="按文件名或路径筛选…"
          aria-label="筛选文件"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        {files.length === 0 ? (
          <p className="quick-open-empty">{emptyHint}</p>
        ) : results.length === 0 ? (
          <p className="quick-open-empty">没有匹配的文件</p>
        ) : (
          <ul className="quick-open-list" ref={listRef} role="listbox" aria-label="匹配结果">
            {results.map((file, index) => (
              <li
                key={file.path}
                role="option"
                aria-selected={index === effectiveIndex}
                className={`quick-open-item ${index === effectiveIndex ? 'active' : ''}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => {
                  onOpen(file.path)
                  onClose()
                }}
                title={file.path}
              >
                <span className="quick-open-item-name">{file.name}</span>
                {file.relativePath !== file.name && (
                  <span className="quick-open-item-path">{file.relativePath}</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="quick-open-hint">
          <kbd>↑</kbd>
          <kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭
        </p>
      </div>
    </div>
  )
}
