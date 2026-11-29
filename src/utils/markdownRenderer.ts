import MarkdownIt from 'markdown-it'
import footnote from 'markdown-it-footnote'
import taskLists from 'markdown-it-task-lists'
// highlight.js common 子集：约 35 种常用语言（ts/js、python、rust、bash、json 等），
// 自带别名映射（ts→typescript、py→python、sh→bash 等），且按需引入可显著减小打包体积
import hljs from 'highlight.js/lib/common'
import { readImageAsDataUrl } from './imageApi'

interface MarkdownRenderOptions {
  currentFile?: string | null
  /**
   * 段落内单个换行的处理方式：
   * - 'break'（默认）：渲染为 <br>，所见即所得；
   * - 'ignore'：按标准 Markdown 处理，段落内单换行显示为空格，需要空行才是新段落。
   */
  softBreak?: 'break' | 'ignore'
}

interface MarkdownRenderEnv {
  currentFile?: string | null
}

const MATH_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ϵ',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  pi: 'π',
  sigma: 'σ',
  phi: 'ϕ',
  omega: 'ω',
  sum: '∑',
  prod: '∏',
  infty: '∞',
  cdot: '⋅',
  times: '×',
  mid: '∣',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  neq: '≠',
  pm: '±',
}

function escapeMathText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderMathText(value: string, variant = 'normal'): string {
  return `<mrow>${Array.from(value)
    .map((character) => {
      if (/\d/.test(character)) return `<mn>${character}</mn>`
      if (/[A-Za-z]/.test(character)) {
        return `<mi mathvariant="${variant}">${escapeMathText(character)}</mi>`
      }
      return `<mo>${escapeMathText(character)}</mo>`
    })
    .join('')}</mrow>`
}

function renderMathExpression(source: string): string {
  let cursor = 0

  const skipWhitespace = () => {
    while (/\s/.test(source[cursor] ?? '')) cursor += 1
  }

  const readRawArgument = (): string => {
    skipWhitespace()
    if (source[cursor] !== '{') return source[cursor++] ?? ''

    cursor += 1
    const start = cursor
    let depth = 1

    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '{') depth += 1
      if (source[cursor] === '}') depth -= 1
      cursor += 1
    }

    return source.slice(start, Math.max(start, cursor - 1))
  }

  const parseSequence = (stopAtClosingBrace = false): string => {
    const nodes: string[] = []

    while (cursor < source.length) {
      skipWhitespace()
      const character = source[cursor]

      if (!character) break
      if (stopAtClosingBrace && character === '}') {
        cursor += 1
        break
      }

      if (character === '^' || character === '_') {
        cursor += 1
        const script = parseArgument()
        const base = nodes.pop() ?? '<mo>□</mo>'
        nodes.push(character === '^' ? `<msup>${base}${script}</msup>` : `<msub>${base}${script}</msub>`)
        continue
      }

      nodes.push(parseAtom())
    }

    return nodes.join('')
  }

  const parseArgument = (): string => {
    skipWhitespace()
    if (source[cursor] === '{') {
      cursor += 1
      return `<mrow>${parseSequence(true)}</mrow>`
    }
    return parseAtom()
  }

  const parseCommand = (): string => {
    cursor += 1
    const commandStart = cursor

    while (/[A-Za-z]/.test(source[cursor] ?? '')) cursor += 1

    const command = source.slice(commandStart, cursor)
    if (!command) {
      return `<mo>${escapeMathText(source[cursor++] ?? '')}</mo>`
    }

    if (command === 'frac') {
      return `<mfrac>${parseArgument()}${parseArgument()}</mfrac>`
    }

    if (command === 'mathrm' || command === 'text' || command === 'operatorname') {
      const variant = command === 'text' ? 'normal' : 'normal'
      return renderMathText(readRawArgument(), variant)
    }

    if (command === 'mathbf' || command === 'boldsymbol') {
      return renderMathText(readRawArgument(), 'bold')
    }

    if (command === 'mathit') {
      return renderMathText(readRawArgument(), 'italic')
    }

    if (command === 'left' || command === 'right') {
      return ''
    }

    if (command === 'log' || command === 'ln' || command === 'sin' || command === 'cos') {
      return `<mi mathvariant="normal">${command}</mi>`
    }

    const symbol = MATH_SYMBOLS[command]
    if (symbol) return `<mo>${symbol}</mo>`

    return `<mtext>${escapeMathText(`\\${command}`)}</mtext>`
  }

  const parseAtom = (): string => {
    const character = source[cursor]

    if (character === '{') {
      cursor += 1
      return `<mrow>${parseSequence(true)}</mrow>`
    }

    if (character === '\\') return parseCommand()

    if (/\d/.test(character ?? '')) {
      const start = cursor
      while (/[\d.]/.test(source[cursor] ?? '')) cursor += 1
      return `<mn>${source.slice(start, cursor)}</mn>`
    }

    cursor += 1
    if (/[A-Za-z]/.test(character ?? '')) return `<mi>${escapeMathText(character)}</mi>`
    if ('=+-*/(),[]<>|'.includes(character ?? '')) {
      const operator = character === '-' ? '−' : character
      return `<mo>${escapeMathText(operator)}</mo>`
    }
    return `<mtext>${escapeMathText(character ?? '')}</mtext>`
  }

  return parseSequence()
}

function renderMathHtml(source: string, displayMode: boolean): string {
  const display = displayMode ? 'block' : 'inline'
  const body = renderMathExpression(source.trim()) || '<mtext>□</mtext>'
  return `<math class="math-${display}" xmlns="http://www.w3.org/1998/Math/MathML" display="${display}"><mrow>${body}</mrow></math>`
}

const WINDOWS_DRIVE_PATH_PATTERN = /^[a-zA-Z]:(?:[\\/]|$)/
const WINDOWS_DRIVE_ENCODED_PATH_PATTERN = /^[a-zA-Z]:(?:%5[cC]|%2[fF])/
const LOCAL_IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#].*)?$/i
const URL_PROTOCOL_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:/

function safeDecodeUrl(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    try {
      return decodeURI(value)
    } catch {
      return value
    }
  }
}

function stripQueryAndHash(path: string): string {
  const queryIndex = path.indexOf('?')
  const hashIndex = path.indexOf('#')
  const indexes = [queryIndex, hashIndex].filter((index) => index >= 0)

  return indexes.length > 0 ? path.slice(0, Math.min(...indexes)) : path
}

function isImagePath(path: string): boolean {
  return LOCAL_IMAGE_EXTENSION_PATTERN.test(path)
}

/**
 * 把 file:// 形式的图片地址转换为本地路径。
 *
 * 返回 null 表示"不是可用的本地路径"：协议不是 file:，或者它指向另一台主机。
 * 图片路径完全由文档内容决定：放行 `file://host/share/a.png` 这类指向其它主机的地址，
 * 意味着仅打开一个文档，本机就会向任意主机发起 SMB 连接并自动做 NTLM 认证
 * （Rust 端的 read_image_as_data_url 还有同样的检查作为兜底）。
 */
function fileUrlToPath(value: string): string | null {
  try {
    const url = new URL(value)

    if (url.protocol !== 'file:') {
      return null
    }

    const decodedPath = safeDecodeUrl(url.pathname)

    // 主机名非空且不是本机：file://host/share/a.png 是指向另一台主机的 UNC 路径
    if (url.host && url.host.toLowerCase() !== 'localhost') {
      return null
    }

    // file:////host/share/a.png：主机部分为空、路径以 // 开头，在 Windows 上同样会被当成 UNC
    if (decodedPath.startsWith('//')) {
      return null
    }

    if (/^\/[a-zA-Z]:\//.test(decodedPath)) {
      return decodedPath.slice(1).replace(/\//g, '\\')
    }

    return decodedPath
  } catch {
    return null
  }
}

function getDirectoryName(path: string): string {
  const normalizedPath = stripQueryAndHash(path)
  const separatorIndex = Math.max(normalizedPath.lastIndexOf('\\'), normalizedPath.lastIndexOf('/'))

  return separatorIndex >= 0 ? normalizedPath.slice(0, separatorIndex) : ''
}

function normalizeJoinedPath(path: string): string {
  const isWindowsPath = WINDOWS_DRIVE_PATH_PATTERN.test(path) || path.includes('\\')
  const separator = isWindowsPath ? '\\' : '/'
  const driveMatch = path.match(/^([a-zA-Z]:)[\\/]?/)
  const hasRoot = path.startsWith('/') || path.startsWith('\\')
  const prefix = driveMatch ? driveMatch[1] : hasRoot ? separator : ''
  const rest = driveMatch ? path.slice(driveMatch[0].length) : path.replace(/^[\\/]+/, '')
  const parts: string[] = []

  rest.split(/[\\/]+/).forEach((part) => {
    if (!part || part === '.') {
      return
    }

    if (part === '..') {
      parts.pop()
      return
    }

    parts.push(part)
  })

  if (driveMatch) {
    return `${prefix}${separator}${parts.join(separator)}`
  }

  return `${prefix}${parts.join(separator)}`
}

function resolveRelativeImagePath(src: string, currentFile?: string | null): string | null {
  if (!currentFile || !isImagePath(src)) {
    return null
  }

  const baseDirectory = getDirectoryName(currentFile)

  if (!baseDirectory) {
    return null
  }

  const separator = WINDOWS_DRIVE_PATH_PATTERN.test(currentFile) || currentFile.includes('\\') ? '\\' : '/'

  return normalizeJoinedPath(`${baseDirectory}${separator}${src}`)
}

export function resolveLocalImagePath(src: string | null, currentFile?: string | null): string | null {
  if (!src) {
    return null
  }

  const rawSrc = src.trim()

  if (!rawSrc) {
    return null
  }

  if (WINDOWS_DRIVE_ENCODED_PATH_PATTERN.test(rawSrc)) {
    const decodedPath = stripQueryAndHash(safeDecodeUrl(rawSrc))
    return isImagePath(decodedPath) ? decodedPath : null
  }

  const fileUrlPath = fileUrlToPath(rawSrc)

  if (fileUrlPath) {
    const cleanPath = stripQueryAndHash(fileUrlPath)
    return isImagePath(cleanPath) ? cleanPath : null
  }

  const decodedSrc = safeDecodeUrl(rawSrc)
  const cleanSrc = stripQueryAndHash(decodedSrc)

  // 以两个分隔符开头的是 UNC / 设备路径（\\host\share、\\?\、\\.\、//host/share），
  // 与 file://host 一样指向其它主机或设备命名空间，不作为本地图片读取
  if (cleanSrc.startsWith('\\\\') || cleanSrc.startsWith('//')) {
    return null
  }

  if (WINDOWS_DRIVE_PATH_PATTERN.test(cleanSrc)) {
    return isImagePath(cleanSrc) ? cleanSrc : null
  }

  if (cleanSrc.startsWith('/') && isImagePath(cleanSrc)) {
    return cleanSrc
  }

  if (URL_PROTOCOL_PATTERN.test(cleanSrc)) {
    return null
  }

  return resolveRelativeImagePath(cleanSrc, currentFile)
}

/** 当前是否 Windows 运行环境；平台信息缺失时按 Windows 处理 */
function isWindowsRuntimePlatform(): boolean {
  if (typeof navigator === 'undefined') return true
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const platform = (nav.userAgentData?.platform ?? nav.platform ?? '').toLowerCase()
  return platform === '' || platform.includes('win')
}

/**
 * 把文档内相对路径的 Markdown 链接解析为绝对路径（以当前文档所在目录为基准）。
 *
 * 供预览的「文档间跳转」使用：`./API 参考.md#section` 这类链接解析后交给
 * 应用内打开流程。仅处理相对路径；绝对路径、网络路径与其它协议不在此处理。
 *
 * @returns 解析出的绝对路径；无法解析时返回 null（调用方保持现有行为）
 */
export function resolveRelativeDocPath(src: string, currentFile?: string | null): string | null {
  const cleanSrc = stripQueryAndHash(safeDecodeUrl(src.trim()))
  if (!cleanSrc || cleanSrc.startsWith('\\\\') || cleanSrc.startsWith('//')) return null
  // 绝对 Windows 路径不依赖当前文档，直接规范化后返回。
  // 必须先于协议判断：单字母盘符（D:\…）会被 URL 协议正则误判
  if (WINDOWS_DRIVE_PATH_PATTERN.test(cleanSrc)) return normalizeJoinedPath(cleanSrc)
  // macOS / Linux 上以 / 开头的是绝对路径（Windows 上这种写法不指向本地文件，由调用方拒绝）
  if (cleanSrc.startsWith('/') && !isWindowsRuntimePlatform()) {
    return normalizeJoinedPath(cleanSrc)
  }
  if (URL_PROTOCOL_PATTERN.test(cleanSrc)) return null

  if (!currentFile) return null

  const baseDirectory = getDirectoryName(currentFile)
  if (!baseDirectory) return null

  const separator =
    WINDOWS_DRIVE_PATH_PATTERN.test(currentFile) || currentFile.includes('\\') ? '\\' : '/'

  return normalizeJoinedPath(`${baseDirectory}${separator}${cleanSrc}`)
}

/**
 * 围栏代码块语法高亮（highlight.js）。
 *
 * 职责与约束：
 * - 仅对已注册语言生效，未注册语言或高亮异常时返回空串，
 *   markdown-it 会退回默认的 HTML 转义，保证任何输入都得到安全的纯文本回退；
 * - highlight.js 输出自带 HTML 转义，可安全嵌入预览与导出 HTML；
 * - ignoreIllegals 防止个别语法在非法片段上抛错导致整块渲染失败。
 *
 * @param code 围栏代码块的原始内容
 * @param language 围栏信息字符串中的首个语言词（markdown-it 已按空白切分）
 * @returns 高亮后的 HTML 片段；空串表示交由 markdown-it 默认转义
 */
function highlightCodeBlock(code: string, language: string): string {
  const lang = language.trim().toLowerCase()

  if (!lang || !hljs.getLanguage(lang)) {
    return ''
  }

  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
  } catch {
    return ''
  }
}

// 创建 markdown-it 实例并配置 GFM 插件
const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: true,
  // 围栏代码块语法高亮：着色只影响渲染产物（预览/导出 HTML），不会写回 Markdown 源文件
  highlight: (code, language) => highlightCodeBlock(code, language),
})
  // 预览为只读视图，复选框仅作展示；勾选请在编辑器中进行。
  // 注意不要开启 label / labelAfter：插件在这两个模式下会把任务项的原始 Markdown 源码
  // 直接拼进 html_inline token（不经 escapeHtml），等于绕过上方 html:false 的转义，
  // 使任务项中的任意 HTML 标签（含 <script>、事件属性）原样进入预览与导出文件；
  // 同时还会把含行内格式的任务项渲染两遍。复选框已禁用，label 本身也没有用途。
  .use(taskLists, { enabled: false })
  .use(footnote)
  .enable(['table', 'strikethrough'])

md.block.ruler.before('fence', 'math_block', (state, startLine, _endLine, silent) => {
  const start = state.bMarks[startLine] + state.tShift[startLine]
  const end = state.eMarks[startLine]
  const firstLine = state.src.slice(start, end).trim()

  if (!firstLine.startsWith('$$')) return false

  let nextLine = startLine + 1
  // 下方 if/else 各可达分支都会先赋值（else 分支直接 return），无需无意义的初始值
  let content: string

  if (firstLine.length > 4 && firstLine.endsWith('$$')) {
    content = firstLine.slice(2, -2).trim()
  } else if (firstLine === '$$') {
    while (nextLine < _endLine) {
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine]
      const lineEnd = state.eMarks[nextLine]
      const line = state.src.slice(lineStart, lineEnd).trim()

      if (line === '$$') break
      nextLine += 1
    }

    if (nextLine >= _endLine) return false
    content = state.getLines(startLine + 1, nextLine, state.blkIndent, true).trim()
    nextLine += 1
  } else {
    return false
  }

  if (silent) return true

  const token = state.push('math_block', 'div', 0)
  token.block = true
  token.map = [startLine, nextLine]
  token.content = content
  state.line = nextLine
  return true
})

md.inline.ruler.before('escape', 'math_inline', (state, silent) => {
  const start = state.pos
  if (state.src.charCodeAt(start) !== 0x24 || state.src.charCodeAt(start + 1) === 0x24) {
    return false
  }

  let end = start + 1
  while (end < state.posMax) {
    if (state.src.charCodeAt(end) === 0x24 && state.src.charCodeAt(end - 1) !== 0x5c) break
    if (state.src.charCodeAt(end) === 0x0a) return false
    end += 1
  }

  if (end >= state.posMax || end === start + 1) return false

  const content = state.src.slice(start + 1, end)
  if (!content.trim() || /^\s|\s$/.test(content)) return false
  if (silent) return true

  const token = state.push('math_inline', '', 0)
  token.content = content
  token.markup = '$'
  state.pos = end + 1
  return true
})

md.renderer.rules.math_block = (tokens, idx) => {
  const sourceLine = tokens[idx].attrGet('data-source-line')
  const sourceAttr = sourceLine ? ` data-source-line="${sourceLine}"` : ''
  return `<div class="math-block"${sourceAttr}>${renderMathHtml(tokens[idx].content, true)}</div>`
}
md.renderer.rules.math_inline = (tokens, idx) => renderMathHtml(tokens[idx].content, false)

// ===================== 渲染兼容包 =====================
// 目标：让常见于真实文档（GitHub / Typora / Obsidian）的写法在预览中有合理呈现。
// 安全边界与整体渲染器一致：不开启 html:true；一切动态内容都先转义或由白名单重建。

/** front matter 结束行（GitHub 同时接受 --- 与 ...） */
const FRONT_MATTER_CLOSE_PATTERN = /^(?:---|\.\.\.)\s*$/
/** front matter 的键行：顶格、非 # 开头、到第一个冒号、冒号后是空白或行尾（键可为中文） */
const FRONT_MATTER_KEY_PATTERN = /^[^\s:#][^:]*:(?:\s|$)/
/**
 * 一旦出现就说明这是正文而不是 YAML 的行：标题、引用、围栏、图片、有序列表、表格行、水平线。
 * 无序列表（`- 项`）不在此列——它在 YAML 里同样是合法的列表项，靠"首行必须是键"来区分。
 */
const MARKDOWN_BLOCK_LINE_PATTERN =
  /^(?:#{1,6}\s|>|`{3,}|~{3,}|!\[|\d+[.)]\s|\|)|^\s*([-*_])(?:\s*\1){2,}\s*$/

/**
 * 判断 `---` 围栏里的内容是否真的是 front matter。
 *
 * 仅凭"文档第一行是 --- 且后面还有一条 ---"不足以判定：以水平线开头的普通文档
 * 同样满足，整段正文会被误当成属性块。这里用保守的启发式兜底——
 * 首行必须是 `键: 值`、块内不能有空行、不能出现标题 / 引用 / 围栏等正文结构；
 * 任一不满足就按普通 Markdown 渲染。
 */
function looksLikeFrontMatter(content: string): boolean {
  const lines = content.split('\n')
  const nonEmpty = lines.filter((line) => line.trim().length > 0)

  // 空块（--- 紧跟 ---）不当作属性块：更常见的写法是两条相邻的水平线
  if (nonEmpty.length === 0) return false
  // 首尾之外不能有空行：YAML 属性块不会用空行分段
  if (lines.slice(1, -1).some((line) => line.trim() === '')) return false
  if (!FRONT_MATTER_KEY_PATTERN.test(nonEmpty[0].trim())) return false
  if (nonEmpty.some((line) => MARKDOWN_BLOCK_LINE_PATTERN.test(line))) return false

  return true
}
/** 行内 HTML 白名单：只放行无副作用的排版标签，其余一律按纯文本转义显示 */
const INLINE_HTML_WHITELIST = new Set(['br', 'sub', 'sup', 'kbd', 'mark', 'u', 'ins', 'del', 'abbr'])
/** 提示块类型与中文标题（GitHub 语法 > [!NOTE]，共五种） */
const CALLOUT_LABELS: Record<string, string> = {
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '警告',
  caution: '注意',
}

/**
 * front matter（YAML 属性块）：文档开头的 `---` 围栏渲染为可折叠的属性表。
 *
 * 语法与 GitHub 一致：必须是文档第一行，且存在成对的结束行；不满足时整体返回 false，
 * 交给后续规则按普通 Markdown 处理（例如首行的水平线）。内容不做 YAML 解析，
 * 仅按 `key: value` 拆行展示，展示失败时原样放入代码块——预览器不是解析器，
 * 保证任何输入都以安全、可读的方式呈现即可。
 */
md.block.ruler.before('blockquote', 'front_matter', (state, startLine, endLine, silent) => {
  // 只认文档开头（第一行），正文中间的 `---` 仍按水平线渲染
  if (startLine !== 0) return false
  const firstStart = state.bMarks[0] + state.tShift[0]
  const firstEnd = state.eMarks[0]
  if (state.src.slice(firstStart, firstEnd).trim() !== '---') return false

  let closeLine = 1
  while (closeLine < endLine) {
    const lineStart = state.bMarks[closeLine] + state.tShift[closeLine]
    const lineEnd = state.eMarks[closeLine]
    if (FRONT_MATTER_CLOSE_PATTERN.test(state.src.slice(lineStart, lineEnd).trim())) {
      break
    }
    closeLine += 1
  }

  // 没有结束行：不是 front matter，按普通内容渲染
  if (closeLine >= endLine) return false

  const content = state.getLines(1, closeLine, state.blkIndent, true).replace(/\n+$/, '')

  // 有成对的 --- 但内容不像属性块（例如以水平线开头、后面又有一条水平线的正文）：
  // 交还给后续规则按普通 Markdown 渲染
  if (!looksLikeFrontMatter(content)) return false
  if (silent) return true

  const token = state.push('front_matter', 'details', 0)
  token.block = true
  token.map = [0, closeLine + 1]
  token.content = content
  token.attrSet('data-source-line', '1')
  state.line = closeLine + 1
  return true
})

md.renderer.rules.front_matter = (tokens, idx) => {
  const token = tokens[idx]
  const sourceLine = token.attrGet('data-source-line')
  const sourceAttr = sourceLine ? ` data-source-line="${sourceLine}"` : ''
  const escapeHtml = md.utils.escapeHtml
  const lines = token.content.split('\n').filter((line) => line.trim().length > 0)
  const entries: Array<{ key: string; value: string }> = []

  for (const line of lines) {
    const match = line.match(/^([^:]+):\s*(.*)$/)
    if (!match) {
      entries.length = 0
      break
    }
    entries.push({ key: match[1].trim(), value: match[2].trim() })
  }

  // 全部行都能按 key: value 拆开时渲染属性表，否则整块放进代码框保底
  const body =
    entries.length > 0
      ? `<table class="front-matter-table"><tbody>${entries
          .map(
            (entry) =>
              `<tr><th scope="row">${escapeHtml(entry.key)}</th><td>${escapeHtml(entry.value)}</td></tr>`
          )
          .join('')}</tbody></table>`
      : `<pre class="front-matter-raw"><code>${escapeHtml(token.content)}</code></pre>`
  const title = entries.length > 0 ? `文档属性（${entries.length} 项）` : '文档属性'

  return `<details class="front-matter"${sourceAttr}><summary class="front-matter-summary">${title}</summary>${body}</details>\n`
}

/**
 * `==高亮==`：渲染为 <mark>。语法参考 Typora / Obsidian / marko 插件。
 * 与其它行内规则一样不跨行；内层内容继续走完整的行内解析（可嵌套粗体、链接等）。
 */
md.inline.ruler.before('emphasis', 'highlight', (state, silent) => {
  const start = state.pos
  const max = state.posMax
  // 需要连续两个 '='（0x3d），单个 '=' 是普通文本
  if (state.src.charCodeAt(start) !== 0x3d || state.src.charCodeAt(start + 1) !== 0x3d) {
    return false
  }

  let end = start + 2
  while (end + 1 < max) {
    if (state.src.charCodeAt(end) === 0x0a) return false
    if (
      state.src.charCodeAt(end) === 0x3d &&
      state.src.charCodeAt(end + 1) === 0x3d &&
      state.src.charCodeAt(end - 1) !== 0x5c
    ) {
      break
    }
    end += 1
  }

  // 未在行内找到闭合的 ==：按普通文本处理
  if (end + 1 >= max) return false

  const content = state.src.slice(start + 2, end)
  // 内容为空或首尾带空白（如 a == b == c 的比较语义）时不当作高亮
  if (!content.trim() || /^\s|\s$/.test(content)) return false
  if (silent) return true

  const openToken = state.push('mark_open', 'mark', 1)
  openToken.markup = '=='
  const previousPosMax = state.posMax
  state.pos = start + 2
  state.posMax = end
  state.md.inline.tokenize(state)
  state.pos = end + 2
  state.posMax = previousPosMax
  const closeToken = state.push('mark_close', 'mark', -1)
  closeToken.markup = '=='
  return true
})

/**
 * 提示块：`> [!NOTE]` 等五种 GitHub 写法渲染为带中文标题的提示框。
 *
 * 在 core 阶段后处理：找到「块引用的第一个块是段落，且段落首行是 [!TYPE]」的组合，
 * 改写 blockquote_open / blockquote_close 的属性供渲染器分流，并从段落里剥掉标记行。
 * 不在五种之内的 `[!FOO]` 不做任何改写，按普通引用块显示原文本。
 */
md.core.ruler.push('callouts', (state) => {
  const tokens = state.tokens

  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].type !== 'blockquote_open') continue
    if (tokens[index + 1]?.type !== 'paragraph_open' || tokens[index + 2]?.type !== 'inline') {
      continue
    }

    const inline = tokens[index + 2]
    const match = inline.content.match(/^\[!(note|tip|important|warning|caution)\][ \t]*/i)
    if (!match) continue

    const type = match[1].toLowerCase()

    // 段落的声明内容与 children 同步剥掉标记行；标记行剥离后若只剩一个软换行，一并移除，
    // 避免提示框正文顶端多出一个空行
    inline.content = inline.content.slice(match[0].length)
    const firstChild = inline.children?.[0]
    if (firstChild && firstChild.type === 'text') {
      const childMatch = firstChild.content.match(/^\[!(?:note|tip|important|warning|caution)\][ \t]*/i)
      if (childMatch) {
        firstChild.content = firstChild.content.slice(childMatch[0].length)
        if (!firstChild.content && inline.children?.[1]?.type === 'softbreak') {
          inline.children.splice(0, 2)
        }
      }
    }

    // 成对改写：blockquote_close 需要知道自己对应哪种提示框才能输出 </div>
    tokens[index].attrSet('data-callout', type)
    let depth = 0
    for (let scan = index; scan < tokens.length; scan += 1) {
      if (tokens[scan].type === 'blockquote_open') depth += 1
      if (tokens[scan].type === 'blockquote_close') {
        depth -= 1
        if (depth === 0) {
          tokens[scan].attrSet('data-callout-close', type)
          break
        }
      }
    }
  }
})

const defaultBlockquoteOpenRenderer = md.renderer.rules.blockquote_open
md.renderer.rules.blockquote_open = (tokens, idx, options, env, self) => {
  const type = tokens[idx].attrGet('data-callout')

  if (!type) {
    return defaultBlockquoteOpenRenderer
      ? defaultBlockquoteOpenRenderer(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options)
  }

  const label = CALLOUT_LABELS[type] ?? type
  // 保留滚动定位用的源码行号（与普通引用块一致）
  const sourceLine = tokens[idx].attrGet('data-source-line')
  const sourceAttr = sourceLine ? ` data-source-line="${sourceLine}"` : ''
  return `<div class="callout callout-${type}" data-callout="${type}"${sourceAttr}>\n<p class="callout-title">${label}</p>\n`
}

const defaultBlockquoteCloseRenderer = md.renderer.rules.blockquote_close
md.renderer.rules.blockquote_close = (tokens, idx, options, env, self) => {
  if (tokens[idx].attrGet('data-callout-close')) {
    return '</div>\n'
  }

  return defaultBlockquoteCloseRenderer
    ? defaultBlockquoteCloseRenderer(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options)
}

/**
 * 行内 HTML 白名单。
 *
 * 预览保持 html:false（任意 HTML 都转义为纯文本），本规则在此基础上放行一小批
 * 无副作用的排版标签：<br> <sub> <sup> <kbd> <mark> <u> <ins> <del> <abbr>。
 * 约束：
 * - 结束标签只接受 `</tag>`（可带尾随空白）；
 * - 开始标签只接受无属性、`title="…"` 属性与自闭合写法；出现任何其它属性
 *   （class、事件、style 等）整体拒绝，继续按纯文本转义显示；
 * - 输出的 HTML 由固定标签名 + 转义后的 title 拼接，不存在注入路径；
 *   title 的引号值中不允许出现换行（行内规则本身不跨行）。
 */
md.inline.ruler.before('html_inline', 'safe_inline_html', (state, silent) => {
  const { pos, posMax, src } = state
  if (src.charCodeAt(pos) !== 0x3c /* < */) return false

  let cursor = pos + 1
  let isClosingTag = false
  if (src.charCodeAt(cursor) === 0x2f /* / */) {
    isClosingTag = true
    cursor += 1
  }

  const nameStart = cursor
  while (cursor < posMax && /[a-zA-Z0-9]/.test(src.charAt(cursor))) cursor += 1
  const tagName = src.slice(nameStart, cursor).toLowerCase()
  if (!INLINE_HTML_WHITELIST.has(tagName)) return false

  if (isClosingTag) {
    let end = cursor
    while (end < posMax && /\s/.test(src.charAt(end))) end += 1
    if (src.charCodeAt(end) !== 0x3e /* > */) return false
    if (!silent) {
      const token = state.push('html_inline', '', 0)
      token.content = `</${tagName}>`
    }
    state.pos = end + 1
    return true
  }

  /** 逐属性扫描：只放行 title="…"；任何其它写法（无引号、未知属性）都返回 false */
  let titleValue: string | null = null
  let selfClosing = false
  let scan = cursor
  while (scan < posMax) {
    while (scan < posMax && /\s/.test(src.charAt(scan))) scan += 1
    if (src.charCodeAt(scan) === 0x3e /* > */) {
      scan += 1
      break
    }
    if (src.charCodeAt(scan) === 0x2f /* / */ && src.charCodeAt(scan + 1) === 0x3e) {
      selfClosing = true
      scan += 2
      break
    }

    const attrNameStart = scan
    while (scan < posMax && /[a-zA-Z-]/.test(src.charAt(scan))) scan += 1
    const attrName = src.slice(attrNameStart, scan).toLowerCase()
    if (!attrName) return false
    while (scan < posMax && /\s/.test(src.charAt(scan))) scan += 1
    if (src.charCodeAt(scan) !== 0x3d /* = */) return false
    scan += 1
    while (scan < posMax && /\s/.test(src.charAt(scan))) scan += 1
    const quote = src.charAt(scan)
    if (quote !== '"' && quote !== "'") return false
    scan += 1
    const valueStart = scan
    while (scan < posMax && src.charAt(scan) !== quote) scan += 1
    if (scan >= posMax) return false
    const value = src.slice(valueStart, scan)
    scan += 1

    if (attrName === 'title') {
      titleValue = value
    } else {
      return false
    }
  }

  if (scan > posMax) return false
  if (!silent) {
    const token = state.push('html_inline', '', 0)
    const titleAttr =
      titleValue !== null ? ` title="${md.utils.escapeHtml(titleValue)}"` : ''
    token.content = `<${tagName}${titleAttr}${selfClosing ? ' />' : '>'}`
  }
  state.pos = scan
  return true
})

const defaultValidateLink = md.validateLink.bind(md)
md.validateLink = (url) => {
  return url.toLowerCase().startsWith('file:') || defaultValidateLink(url)
}

// 为块级节点写入源码行号，供分屏滚动同步使用
md.core.ruler.push('source_line_attrs', (state) => {
  for (const token of state.tokens) {
    if (token.map && token.map.length >= 1 && token.type.endsWith('_open')) {
      token.attrSet('data-source-line', String(token.map[0] + 1))
    }

    if (token.map && token.type === 'fence') {
      token.attrSet('data-source-line', String(token.map[0] + 1))
    }

    if (token.map && token.type === 'html_block') {
      token.attrSet('data-source-line', String(token.map[0] + 1))
    }

    if (token.map && token.type === 'math_block') {
      token.attrSet('data-source-line', String(token.map[0] + 1))
    }
  }
})

/**
 * 把标题文本转换为 GitHub 兼容的锚点 id：
 * 小写、去掉行内标记与标点、空白转连字符；中文等 Unicode 文字原样保留。
 */
function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    // 行内标记残留（粗体/斜体/代码/删除线的符号）不进入锚点
    .replace(/[*_~`]+/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
}

/** 从行内 token 的 children 里抽取纯文本（标题锚点的依据） */
function extractInlinePlainText(token: { children?: { type: string; content: string }[] | null }): string {
  return (token.children ?? [])
    .map((child) => (child.type === 'text' || child.type === 'code_inline' ? child.content : ''))
    .join('')
}

// 标题锚点：为每个标题生成 GitHub 风格的 id，页内锚点（[TOC]、目录链接）据此跳转。
// seen 表按次渲染新建，保证同一次渲染内的重名标题依次追加 -1、-2。
md.core.ruler.push('heading_anchor', (state) => {
  const seen = new Map<string, number>()

  for (let index = 0; index < state.tokens.length; index += 1) {
    if (state.tokens[index].type !== 'heading_open') continue

    const inline = state.tokens[index + 1]
    if (inline?.type !== 'inline') continue

    const baseSlug = slugifyHeading(extractInlinePlainText(inline))
    // 全部被标点吃掉时（如标题只有符号），回退为 heading-N 保证仍有锚点可用
    const slug = baseSlug || `heading-${index}`
    const count = seen.get(slug) ?? 0
    seen.set(slug, count + 1)

    state.tokens[index].attrSet('id', count === 0 ? slug : `${slug}-${count}`)
  }
})

// 添加 Mermaid 代码块处理
const defaultFenceRenderer = md.renderer.rules.fence!
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const code = token.content.trim()
  const info = token.info ? token.info.trim() : ''

  if (info === 'mermaid') {
    const sourceLine = token.attrGet('data-source-line')
    const sourceAttr = sourceLine ? ` data-source-line="${sourceLine}"` : ''
    // title 提示用户可双击放大查看；错误态（无 SVG）时双击不会触发查看器
    return `<div class="mermaid"${sourceAttr} title="双击放大查看">${md.utils.escapeHtml(code)}</div>`
  }

  return defaultFenceRenderer(tokens, idx, options, env, self)
}

const defaultImageRenderer = md.renderer.rules.image
md.renderer.rules.image = (tokens, idx, options, env: MarkdownRenderEnv, self) => {
  const token = tokens[idx]
  const rawSrc = token.attrGet('src')
  const localPath = resolveLocalImagePath(rawSrc, env.currentFile)

  if (localPath) {
    token.attrSet('data-local-src', localPath)
    token.attrSet('data-original-src', rawSrc ?? localPath)
  } else if (/^[a-z][a-z\d+.-]*:/i.test(rawSrc ?? '')) {
    // 远程图片：不随请求发送来源页地址（默认会带上应用的页面来源）
    token.attrSet('referrerpolicy', 'no-referrer')
  }

  return defaultImageRenderer
    ? defaultImageRenderer(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options)
}

const defaultLinkOpenRenderer = md.renderer.rules.link_open
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const href = token.attrGet('href') ?? ''

  if (/^https?:\/\//i.test(href)) {
    token.attrJoin('class', 'preview-external-link')
    token.attrSet('target', '_blank')
    token.attrSet('rel', 'noopener noreferrer')
    token.attrSet('data-external-link', 'true')
  }

  return defaultLinkOpenRenderer
    ? defaultLinkOpenRenderer(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options)
}

/**
 * 宽表容器：给每个表格包一层可横向滚动的容器。
 *
 * 多列表格（如 8 列的接口文档）此前被压进正文宽度，单元格逐字折行；
 * 由容器承担溢出滚动后，每个单元格有保底宽度，不再被挤成两三个字。样式分工：
 * - 预览（Preview.css）：容器横向滚动 + 每列保底 6em；
 * - 导出（lib.rs 的 EXPORT_DOCUMENT_STYLE）：打印纸张没有滚动条，
 *   容器仅保留溢出兜底，单元格按词折行（不逐字断开），保证可读与完整。
 * 表格自身的属性（data-source-line，供滚动定位使用）必须保留，故走 renderToken。
 */
const defaultTableOpenRenderer = md.renderer.rules.table_open
const defaultTableCloseRenderer = md.renderer.rules.table_close
md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
  `<div class="table-wrapper">\n${
    defaultTableOpenRenderer
      ? defaultTableOpenRenderer(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options)
  }`
md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
  `${
    defaultTableCloseRenderer
      ? defaultTableCloseRenderer(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options)
  }\n</div>\n`

/**
 * 渲染结果 LRU 缓存：切换文档回到已看过的内容时跳过 markdown-it + hljs
 * 的全文同步渲染（预览面板随 Tab 激活重挂载，此前每次切换都要整篇重渲，
 * 是切换卡顿的主要来源之一）。
 * 缓存键为「当前文件路径 + 全文内容」，内容变化自动失效。
 */
const RENDER_CACHE_LIMIT = 16
const renderCache = new Map<string, string>()

/** 清空渲染缓存（测试隔离与内存紧张时手动释放） */
export function clearMarkdownRenderCache(): void {
  renderCache.clear()
}

export function renderMarkdownToHtml(content: string, options: MarkdownRenderOptions = {}): string {
  const softBreak = options.softBreak ?? 'break'
  // 缓存键必须包含影响渲染结果的全部选项，否则切换选项后会命中旧缓存
  const key = `${options.currentFile ?? ''}\u0000${softBreak}\u0000${content}`
  const cached = renderCache.get(key)

  if (cached !== undefined) {
    // LRU 触碰：命中后移到末尾
    renderCache.delete(key)
    renderCache.set(key, cached)
    return cached
  }

  // md 是模块级单例：按本次调用的选项设置软换行行为（单线程下顺序执行互不干扰）
  md.set({ breaks: softBreak === 'break' })
  const html = md.render(content, { currentFile: options.currentFile })
  renderCache.set(key, html)

  if (renderCache.size > RENDER_CACHE_LIMIT) {
    const oldestKey = renderCache.keys().next().value
    if (oldestKey !== undefined) {
      renderCache.delete(oldestKey)
    }
  }

  return html
}

/**
 * 布局方向规整：横向流程图（LR/RL）整链横排不利于阅读；
 * 统一改写为自上而下（TD）展开——每条流程向下延伸，多个分组
 * （subgraph）由布局器自然横向并列，整体宽度仍适配容器。
 */
function normalizeMermaidDirection(definition: string): string {
  return definition.replace(/^(\s*(?:graph|flowchart)\s+)(?:LR|RL)\b/im, '$1TD')
}

/**
 * 为每个未显式声明方向的 subgraph 注入 direction TD。
 *
 * 背景（实测 mermaid 11）：`flowchart TD` 中 subgraph 内部的布局
 * 方向不会继承主图方向——分组内的链式节点默认横向铺开，整图被
 * 撑成横向长条（如「出入库管理」动线 B：3200px 宽 × 318px 高），
 * 压缩到容器宽度后图形过小。注入 direction TD 后分组内流程恢复
 * 自上而下展开（动线 B 实测变为 523px 宽 × 1176px 高）。
 * 已显式声明 direction 的 subgraph 不做改动；跨分组连线时
 * mermaid 会忽略该声明改用主图方向（主图已被规整为 TD），
 * 两种情况均为纵向，行为一致。
 */
function ensureSubgraphDirectionTd(definition: string): string {
  const lines = definition.split('\n')
  const output: string[] = []

  for (let index = 0; index < lines.length; index += 1) {
    output.push(lines[index])

    const subgraphMatch = lines[index].match(/^(\s*)subgraph\s+/)
    if (!subgraphMatch) {
      continue
    }

    // 找到 subgraph 声明后的第一个非空行，判断是否已有 direction 声明
    let next = index + 1
    while (next < lines.length && lines[next].trim() === '') {
      next += 1
    }

    const hasDirection =
      next < lines.length && /^\s*direction\s+/.test(lines[next])

    if (!hasDirection) {
      output.push(`${subgraphMatch[1]}    direction TD`)
    }
  }

  return output.join('\n')
}

export async function renderMermaidDiagrams(
  root: ParentNode,
  options: { theme?: 'light' | 'dark' } = {}
): Promise<void> {
  const mermaidElements = Array.from(root.querySelectorAll<HTMLElement>('.mermaid'))

  if (mermaidElements.length === 0 || typeof window === 'undefined') {
    return
  }

  const mermaidModule = await import('mermaid')
  const mermaid = mermaidModule.default

  const isDark = options.theme === 'dark'

  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? 'dark' : 'default',
    securityLevel: 'strict',
    // 整体配色取自应用 Markdown 主题色板（Preview.css），保持预览观感统一：
    // 节点对应表头蓝系、分组框对应引用块（浅底 + 紫边）、分支色对应标题分级。
    // mermaid 11 中 flowchart 节点实际读取 mainBkg/nodeBorder/textColor
    //（primaryColor 系列不必然派生到 flowchart），需同时显式声明。
    // 深色一套为独立设计（不是浅色反转）：底色随阅读区画布、文字提亮。
    themeVariables: isDark
      ? {
          primaryColor: '#1e3448',
          primaryBorderColor: '#7cb1ff',
          primaryTextColor: '#a8c7fa',
          mainBkg: '#1e3448',
          nodeBorder: '#7cb1ff',
          textColor: '#d6d9dd',
          lineColor: '#8a94a3',
          edgeLabelBackground: '#26292e',
          clusterBkg: '#26292e',
          clusterBorder: '#9a7ed9',
          secondaryColor: '#2c2440',
          tertiaryColor: '#173028',
          fontSize: '16px',
        }
      : {
          primaryColor: '#e8f0fe', // 矩形节点底：表头底色
          primaryBorderColor: '#7da7e8', // 节点边框：链接下划线蓝
          primaryTextColor: '#174ea6', // 节点文字：表头文字深蓝
          mainBkg: '#e8f0fe', // flowchart 节点背景（同 primaryColor）
          nodeBorder: '#7da7e8', // flowchart 节点边框（同 primaryBorderColor）
          textColor: '#174ea6', // flowchart 节点文字（同 primaryTextColor）
          lineColor: '#8593ad', // 连线：中性灰蓝
          edgeLabelBackground: '#f6f8fc', // 连线标签底：应用浅底
          clusterBkg: '#f8f9fe', // 分组背景：引用块底色
          clusterBorder: '#7f56d9', // 分组边框：引用块紫色左线
          secondaryColor: '#f1eef9', // 分支节点：H3 紫浅化
          tertiaryColor: '#e9f4ee', // 第三层级：H5 绿浅化
        },
    flowchart: {
      // 适度加大节点间距与层级间距避免拥挤，但不过分撑大整图
      //（间距越大整体越宽，useMaxWidth 压缩后节点反而越小）
      nodeSpacing: 50,
      rankSpacing: 60,
      padding: 15,
      // 平滑曲线连接，观感柔和（不用折线/直线）
      curve: 'basis',
      // 图整体适配容器宽度，不出现横向滚动条；
      // 多分组场景由 subgraph 并列 + 各自向下展开保证可读性
      useMaxWidth: true,
    },
    sequence: {
      // 时序图不压缩：宽度由参与者数量决定（常见 1000px 以上），useMaxWidth 的
      // 等比压缩会把 16px 文字压到 9px 左右。按自然宽度渲染、超出部分由容器横向滚动
      //（Preview.css 对 sequence 图放开了 max-width）。
      // 注意：mermaid 11 已不再读取 actorFontSize / messageFontSize / noteFontSize，
      // 字号统一由 themeVariables.fontSize 决定，这里不再声明。
      useMaxWidth: false,
    },
  })

  /** 把渲染产物写入元素并做统一的视觉后处理（圆角、文字着色） */
  const applyRenderedSvg = (
    element: HTMLElement,
    svg: string,
    bindFunctions?: (el: HTMLElement) => void
  ) => {
    element.innerHTML = svg
    element.removeAttribute('data-mermaid-error')
    // 直角矩形节点改为圆角矩形；已有圆角的形状（胶囊/圆）保持原样
    element.querySelectorAll('.node rect, rect.actor').forEach((rect) => {
      if (Number(rect.getAttribute('rx') ?? 0) === 0) {
        rect.setAttribute('rx', '8')
        rect.setAttribute('ry', '8')
      }
    })
    element.querySelectorAll<SVGTextElement>('text').forEach((textElement) => {
      const hasExplicitFill = textElement.hasAttribute('fill')
      const hasStyleFill = /(?:^|;)\s*fill\s*:/.test(textElement.getAttribute('style') ?? '')

      if (!hasExplicitFill && !hasStyleFill) {
        textElement.setAttribute('fill', 'currentColor')
      }
    })
    bindFunctions?.(element)
  }

  await Promise.all(
    mermaidElements.map(async (element, index) => {
      const originalDefinition = element.textContent?.trim() ?? ''

      if (!originalDefinition || element.querySelector('svg')) {
        return
      }

      // 布局规整（主图 LR/RL → TD + 分组内注入 direction TD）后的定义；
      // 渲染失败时回退原始定义
      const processedDefinition = ensureSubgraphDirectionTd(
        normalizeMermaidDirection(originalDefinition)
      )
      const id = `mermaid-${Date.now()}-${index}`

      try {
        const { svg, bindFunctions } = await mermaid.render(id, processedDefinition)
        applyRenderedSvg(element, svg, bindFunctions)
      } catch (error) {
        // 布局预处理（隐形链/方向改写）与个别图源不兼容时，回退原始定义重试
        if (processedDefinition !== originalDefinition) {
          try {
            const fallback = await mermaid.render(`${id}-fallback`, originalDefinition)
            applyRenderedSvg(element, fallback.svg, fallback.bindFunctions)
            return
          } catch {
            // 回退也失败则走统一错误展示，落到下方 catch 流程
          }
        }

        // 单个图表失败不应影响其他图表，同时要让用户看到失败原因而不是一段原始文本
        const message = error instanceof Error ? error.message : String(error)

        element.setAttribute('data-mermaid-error', 'true')
        element.textContent = ''

        const errorTitle = document.createElement('strong')
        errorTitle.className = 'mermaid-error-title'
        errorTitle.textContent = 'Mermaid 图表渲染失败'

        const errorMessage = document.createElement('pre')
        errorMessage.className = 'mermaid-error-message'
        errorMessage.textContent = message

        const source = document.createElement('pre')
        source.className = 'mermaid-error-source'
        source.textContent = originalDefinition

        element.append(errorTitle, errorMessage, source)

        // mermaid 解析失败时会把临时节点留在 body 上，需要自行清理
        document.getElementById(id)?.remove()
        document.getElementById(`d${id}`)?.remove()
        document.getElementById(`${id}-fallback`)?.remove()
        document.getElementById(`d${id}-fallback`)?.remove()
      }
    })
  )
}

/**
 * 本地图片 data URL 缓存：切换文档回到已看过的内容时跳过逐张 IPC 读取，
 * 图片即时显示（此前每次切换预览都重新读盘，是切换卡顿的另一来源）。
 * 双重上限控制内存：条数 + 字节预算；单张超大数据（base64 后 > 4MB）不缓存。
 */
const IMAGE_CACHE_LIMIT = 24
const IMAGE_CACHE_BUDGET_BYTES = 48 * 1024 * 1024
const imageDataUrlCache = new Map<string, string>()

/** 清空图片缓存（测试隔离与内存紧张时手动释放） */
export function clearImageDataUrlCache(): void {
  imageDataUrlCache.clear()
}

function touchImageDataUrlCache(path: string, dataUrl: string): void {
  imageDataUrlCache.delete(path)
  imageDataUrlCache.set(path, dataUrl)
}

function storeImageDataUrl(path: string, dataUrl: string): void {
  if (dataUrl.length > 4 * 1024 * 1024) {
    return
  }

  touchImageDataUrlCache(path, dataUrl)

  if (imageDataUrlCache.size > IMAGE_CACHE_LIMIT) {
    const oldestKey = imageDataUrlCache.keys().next().value
    if (oldestKey !== undefined) {
      imageDataUrlCache.delete(oldestKey)
    }
  }

  // 按字节预算从最旧开始逐出（base64 字符数近似字节数）
  let totalBytes = 0
  for (const value of imageDataUrlCache.values()) {
    totalBytes += value.length
  }
  while (totalBytes > IMAGE_CACHE_BUDGET_BYTES && imageDataUrlCache.size > 1) {
    const oldestKey = imageDataUrlCache.keys().next().value
    if (oldestKey === undefined) {
      break
    }
    totalBytes -= imageDataUrlCache.get(oldestKey)?.length ?? 0
    imageDataUrlCache.delete(oldestKey)
  }
}

export async function hydrateLocalImages(
  root: ParentNode,
  options: MarkdownRenderOptions = {}
): Promise<void> {
  const images = Array.from(root.querySelectorAll('img'))

  await Promise.all(
    images.map(async (image) => {
      const localPath =
        image.getAttribute('data-local-src') ||
        resolveLocalImagePath(image.getAttribute('src'), options.currentFile)

      if (!localPath) {
        return
      }

      image.setAttribute('data-local-src', localPath)

      const cachedDataUrl = imageDataUrlCache.get(localPath)

      if (cachedDataUrl !== undefined) {
        touchImageDataUrlCache(localPath, cachedDataUrl)
        image.setAttribute('src', cachedDataUrl)
        image.removeAttribute('data-local-src')
        image.removeAttribute('data-local-image-state')
        return
      }

      image.setAttribute('data-local-image-state', 'loading')

      try {
        const dataUrl = await readImageAsDataUrl(localPath)
        storeImageDataUrl(localPath, dataUrl)
        image.setAttribute('src', dataUrl)
        image.removeAttribute('data-local-src')
        image.removeAttribute('data-local-image-state')
      } catch (error) {
        image.setAttribute('data-local-image-state', 'error')
        image.setAttribute(
          'title',
          `图片加载失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    })
  )
}

export async function renderMarkdownToHtmlWithEmbeddedImages(
  content: string,
  options: MarkdownRenderOptions = {}
): Promise<string> {
  const wrapper = document.createElement('div')
  wrapper.innerHTML = renderMarkdownToHtml(content, options)
  await hydrateLocalImages(wrapper, options)

  return wrapper.innerHTML
}

export async function renderMarkdownToExportHtml(
  content: string,
  options: MarkdownRenderOptions = {}
): Promise<string> {
  const wrapper = document.createElement('div')
  wrapper.innerHTML = renderMarkdownToHtml(content, options)
  await hydrateLocalImages(wrapper, options)
  await renderMermaidDiagrams(wrapper)

  return wrapper.innerHTML
}
