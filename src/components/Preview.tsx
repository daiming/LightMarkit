import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { openUrl } from '@tauri-apps/plugin-opener'
import {
  hydrateLocalImages,
  renderMarkdownToHtml,
  renderMermaidDiagrams,
} from '../utils/markdownRenderer'
import { resolveMarkdownDocLink, type ResolvedDocLink } from '../utils/docLink'
import { copyTextToClipboard } from '../utils/clipboard'
import { DiagramViewer } from './DiagramViewer'
import { applyTableLayouts } from '../utils/previewTables'
import { PreviewFindBar } from './PreviewFindBar'
import './Preview.css'

interface PreviewProps {
  content: string
  currentFile?: string | null
  /** 段落内单个换行的渲染方式；默认显示为换行，设置页可切换为标准 Markdown 行为 */
  softBreak?: 'break' | 'ignore'
  /** 当前实际主题（浅色/深色）：决定 Mermaid 图的配色；切换时重渲图表 */
  theme?: 'light' | 'dark'
  /**
   * 待滚动到的标题锚点。非空时预览在渲染完成后滚动到对应标题并回调
   * onAnchorHandled 置空；用于文档间跳转带锚点、以及后退/前进恢复锚点位置。
   */
  pendingAnchor?: string | null
  /** 点击指向其它 Markdown 文档的相对链接时触发（由应用负责打开与历史记录） */
  onOpenDocLink?: (link: ResolvedDocLink) => void
  /** 锚点滚动完成后回调（App 据此清空 pendingAnchor） */
  onAnchorHandled?: () => void
  className?: string
}

const CODE_LANGUAGE_LABELS: Record<string, string> = {
  javascript: 'JS',
  js: 'JS',
  typescript: 'TS',
  ts: 'TS',
  python: 'PY',
  py: 'PY',
  shell: 'SH',
  bash: 'SH',
}

export function Preview({
  content,
  currentFile = null,
  softBreak = 'break',
  theme = 'light',
  pendingAnchor = null,
  onOpenDocLink,
  onAnchorHandled,
  className = '',
}: PreviewProps) {
  const previewRef = useRef<HTMLDivElement>(null)
  const previewContentRef = useRef<HTMLDivElement>(null)
  const collapsedCodeBlocksRef = useRef<Map<string, Set<string>>>(new Map())
  // 查看器当前展示的节点：双击 Mermaid 图表（SVG）或单击文档图片（img）；null 表示关闭
  const [viewingDiagram, setViewingDiagram] = useState<SVGSVGElement | HTMLImageElement | null>(
    null
  )
  /** 预览查找条（Ctrl+F）是否打开 */
  const [isFindOpen, setIsFindOpen] = useState(false)

  // Ctrl+F 打开预览内查找。预览区是不可聚焦的普通元素，键盘事件的目标通常是 body，
  // 挂在容器上的 React onKeyDown 收不到；本组件只在"激活标签页处于预览模式"时挂载，
  // 所以直接在 window 捕获阶段监听即可，无需再判断当前视图模式。
  // 编辑模式的查找由 CodeMirror 自己的键位处理（那时本组件未挂载）。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isFindShortcut =
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'f'
      if (isFindShortcut) {
        event.preventDefault()
        event.stopPropagation()
        setIsFindOpen(true)
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [])
  const renderedHtml = useMemo(
    () => renderMarkdownToHtml(content, { currentFile, softBreak }),
    [content, currentFile, softBreak]
  )

  /**
   * 渲染内容里的链接点击处理。
   *
   * 分流规则：
   * - `#锚点`：在文档内跳转。有对应 id 的标题时滚动到标题（并允许后退/前进记录），
   *   没有时保持浏览器默认行为；
   * - 指向其它 Markdown 文档的相对链接：交给应用的打开流程（新标签页或切换标签页）；
   * - 网页链接：按"解析后的协议"判断（https:/host、//host 这类不规范写法也算），
   *   交给系统默认浏览器打开；
   * - 其余一律阻止：file: 与自定义协议若交给 WebView 默认行为，会让整个应用页面被
   *   导航——相对链接会命中前端资源的回退入口导致应用整页重载，未保存的未命名文档
   *   随之丢失。
   *
   * 监听挂在 document 的捕获阶段：图表查看器通过 Portal 渲染在 document.body 上，
   * Mermaid 的节点链接是只带 xlink:href 的 SVG <a>，只挂在预览根节点上会漏掉它们。
   */
  useEffect(() => {
    const findRenderedContentLink = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return null

      const link = target.closest('a')
      return link?.closest('.preview-container, .diagram-viewer') ? link : null
    }

    const handleLinkClick = (event: MouseEvent) => {
      // 同时挂载多个预览实例时只由第一个监听器处理
      if (event.defaultPrevented) return

      const link = findRenderedContentLink(event.target)
      if (!link) return

      const href = link.getAttribute('href') ?? link.getAttribute('xlink:href') ?? ''

      // 指向其它 Markdown 文档的链接：交给应用打开流程（含可选锚点）
      const docLink = resolveMarkdownDocLink(href, currentFile)
      if (docLink) {
        event.preventDefault()
        event.stopPropagation()
        onOpenDocLink?.(docLink)
        return
      }

      if (href.startsWith('#')) {
        // 页内锚点：命名文档交给应用滚动并记录导航历史（支持后退/前进）；
        // 未命名文档保持浏览器默认跳转（没有导航上下文可记录）
        if (currentFile && onOpenDocLink) {
          event.preventDefault()
          event.stopPropagation()
          onOpenDocLink({ path: currentFile, anchor: decodeURIComponent(href.slice(1)) })
        }
        return
      }

      event.preventDefault()
      event.stopPropagation()

      try {
        const url = new URL(href, window.location.href)
        // 必须指向其它主机：相对链接按当前页面地址解析后协议同样是 http，
        // 但它指向的是应用自己的页面，交给浏览器打开是毫无意义的
        const isWebLink =
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          url.host !== window.location.host

        if (isWebLink) {
          void openUrl(url.href).catch((error) => {
            console.error('Failed to open link:', error)
          })
        }
      } catch {
        // 无法解析的地址：默认行为已被阻止，无需再做任何事
      }
    }

    // 中键等辅助点击同样不得交给 WebView 默认行为
    const handleLinkAuxClick = (event: MouseEvent) => {
      if (findRenderedContentLink(event.target)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    document.addEventListener('click', handleLinkClick, true)
    document.addEventListener('auxclick', handleLinkAuxClick, true)

    return () => {
      document.removeEventListener('click', handleLinkClick, true)
      document.removeEventListener('auxclick', handleLinkAuxClick, true)
    }
  }, [currentFile, onOpenDocLink])

  useEffect(() => {
    const root = previewContentRef.current

    if (!root) {
      return
    }

    root.innerHTML = renderedHtml

    // 表格形态分类（窄表 / 宽表 / 长文本表），需要容器已有布局宽度，故在写入内容后立即测量
    applyTableLayouts(root)

    // 双击 Mermaid 图表打开全窗口查看器（SVG 矢量缩放，无损放大）
    const handleDiagramDoubleClick = (event: MouseEvent) => {
      const target = event.target

      if (!(target instanceof Element)) {
        return
      }

      const mermaid = target.closest<HTMLElement>('.mermaid')

      // 仅响应渲染成功（含 SVG）的图表；错误态显示的是失败信息，不触发查看器
      if (!mermaid || !root.contains(mermaid)) {
        return
      }

      const svg = mermaid.querySelector('svg')

      if (svg instanceof SVGSVGElement) {
        setViewingDiagram(svg)
      }
    }

    root.addEventListener('dblclick', handleDiagramDoubleClick)

    // 单击文档图片打开查看器（复用图表查看器的缩放与平移）。
    // 链接内的图片不触发：点击语义优先跟随链接
    const handleImageClick = (event: MouseEvent) => {
      const target = event.target

      if (!(target instanceof Element)) {
        return
      }

      const image = target.closest('img')

      if (!image || !root.contains(image) || image.closest('a')) {
        return
      }

      setViewingDiagram(image)
    }

    root.addEventListener('click', handleImageClick)

    const documentKey = currentFile ?? '__untitled__'
    const collapsedBlockKeys = collapsedCodeBlocksRef.current.get(documentKey) ?? new Set<string>()
    const feedbackTimers: number[] = []

    root.querySelectorAll<HTMLPreElement>('pre').forEach((codeBlock, index) => {
      const codeElement = codeBlock.querySelector('code')
      const sourceLine =
        codeBlock.getAttribute('data-source-line') ?? codeElement?.getAttribute('data-source-line')
      const blockKey = sourceLine ? `line-${sourceLine}` : `index-${index}`
      const wrapper = document.createElement('div')
      const summary = document.createElement('div')
      const languageLabel = document.createElement('span')
      const firstLineLabel = document.createElement('span')
      const lineCountLabel = document.createElement('span')
      const copyButton = document.createElement('button')
      const toggle = document.createElement('button')
      const normalizedCode = (codeElement?.textContent ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/\n$/, '')
      const codeLines = normalizedCode ? normalizedCode.split('\n') : []
      const firstLine = codeLines.find((line) => line.trim())?.trim() ?? '空代码块'
      const languageClass = Array.from(codeElement?.classList ?? []).find((className) =>
        className.startsWith('language-')
      )
      const rawLanguage = languageClass?.slice('language-'.length).toLowerCase() ?? 'code'

      wrapper.className = 'preview-code-block'
      codeBlock.parentNode?.insertBefore(wrapper, codeBlock)
      wrapper.append(codeBlock)

      summary.className = 'preview-code-summary'
      languageLabel.className = 'preview-code-language'
      languageLabel.textContent = CODE_LANGUAGE_LABELS[rawLanguage] ?? rawLanguage.toUpperCase()
      firstLineLabel.className = 'preview-code-first-line'
      firstLineLabel.textContent = firstLine
      firstLineLabel.title = firstLine
      lineCountLabel.className = 'preview-code-line-count'
      lineCountLabel.textContent = `${codeLines.length} 行`
      summary.append(languageLabel, firstLineLabel, lineCountLabel)
      wrapper.append(summary)

      copyButton.type = 'button'
      copyButton.className = 'preview-code-copy'
      copyButton.textContent = '复制'
      copyButton.setAttribute('aria-label', '复制代码')
      copyButton.title = '复制代码'
      copyButton.addEventListener('click', () => {
        void copyTextToClipboard(normalizedCode)
          .then(() => {
            copyButton.textContent = '已复制'
            copyButton.classList.add('is-copied')
          })
          .catch(() => {
            copyButton.textContent = '复制失败'
            copyButton.classList.add('is-error')
          })
          .finally(() => {
            feedbackTimers.push(
              window.setTimeout(() => {
                copyButton.textContent = '复制'
                copyButton.classList.remove('is-copied', 'is-error')
              }, 1600)
            )
          })
      })
      wrapper.append(copyButton)

      toggle.type = 'button'
      toggle.className = 'preview-code-toggle'
      wrapper.append(toggle)

      const setCollapsed = (collapsed: boolean) => {
        codeBlock.hidden = collapsed
        summary.hidden = !collapsed
        wrapper.classList.toggle('is-collapsed', collapsed)
        toggle.setAttribute('aria-expanded', String(!collapsed))
        toggle.setAttribute('aria-label', collapsed ? '展开代码块' : '折叠代码块')
        toggle.title = collapsed ? '展开代码块' : '折叠代码块'
      }

      setCollapsed(collapsedBlockKeys.has(blockKey))

      toggle.addEventListener('click', () => {
        const collapsed = !codeBlock.hidden

        if (collapsed) {
          collapsedBlockKeys.add(blockKey)
          collapsedCodeBlocksRef.current.set(documentKey, collapsedBlockKeys)
        } else {
          collapsedBlockKeys.delete(blockKey)
        }

        setCollapsed(collapsed)
      })
    })

    void hydrateLocalImages(root, { currentFile })
    void renderMermaidDiagrams(root, { theme }).catch((error) => {
      console.error('Mermaid rendering error:', error)
    })

    return () => {
      feedbackTimers.forEach((timer) => window.clearTimeout(timer))
      root.removeEventListener('dblclick', handleDiagramDoubleClick)
      root.removeEventListener('click', handleImageClick)
    }
    // theme 变化时整体重写内容：Mermaid 已渲染的 SVG 无法就地换主题，需按新主题重画
  }, [renderedHtml, currentFile, theme])

  // 窗口尺寸变化后容器宽度改变，表格形态需要重新判定（拖动侧栏、缩放窗口都会触发）
  useEffect(() => {
    let timer: number | null = null
    const handleResize = () => {
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const root = previewContentRef.current
        if (root) applyTableLayouts(root)
      }, 150)
    }
    window.addEventListener('resize', handleResize)
    return () => {
      if (timer) window.clearTimeout(timer)
      window.removeEventListener('resize', handleResize)
    }
  }, [])

  // 锚点滚动：App 通过 pendingAnchor 下发目标（文档间跳转带锚点、后退/前进、页内锚点）。
  // 本 effect 声明在 innerHTML 写入之后，同一次提交内保证滚动发生在内容渲染完成以后。
  useEffect(() => {
    if (!pendingAnchor) {
      return
    }

    const target =
      document.getElementById(pendingAnchor) ??
      document.getElementById(decodeURIComponent(pendingAnchor))

    if (target) {
      target.scrollIntoView({ block: 'start', inline: 'nearest' })
    }

    // 找不到目标也照常置空，避免无效锚点反复触发滚动
    onAnchorHandled?.()
  }, [pendingAnchor, renderedHtml, onAnchorHandled])

  return (
    <div
      ref={previewRef}
      className={`preview-container ${className}`}
      data-testid="preview-container"
    >
      <div ref={previewContentRef} className="preview-content" />
      {isFindOpen && (
        <PreviewFindBar
          getRoot={() => previewContentRef.current}
          contentKey={renderedHtml}
          onClose={() => setIsFindOpen(false)}
        />
      )}
      {viewingDiagram
        ? // 通过 Portal 渲染到 document.body：查看器必须脱离预览面板的祖先层叠上下文，
          // 否则 fixed 遮罩会被 .app-header（z-index: 100）等局部层叠上下文压制，
          // 导致标题栏悬浮在遮罩之上；挂到 body 后 z-index 3000 在文档根层级生效，
          // 可完整覆盖整个窗口（含标题栏与设置页之上的层叠）
          createPortal(
            <DiagramViewer diagram={viewingDiagram} onClose={() => setViewingDiagram(null)} />,
            document.body
          )
        : null}
    </div>
  )
}
