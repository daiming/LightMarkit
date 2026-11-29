/**
 * 文档间链接解析（预览的「点击相对链接跳转到另一篇文档」功能）。
 *
 * 职责：判断一个预览链接的 href 是否指向 Markdown 文档，并将其解析为
 * 绝对路径 + 可选锚点。判断结果供 Preview 与 App 的打开流程使用；
 * 网页链接、页内锚点与其它资源链接都不属于文档间链接，返回 null，
 * 由调用方保持既有行为（系统浏览器打开或忽略）。
 */
import { resolveRelativeDocPath } from './markdownRenderer'

/**
 * 当前是否 Windows。以单个 / 开头的路径在 Windows 上没有意义（网页文档里的
 * /docs/readme.md 这类站点绝对路径），在 macOS / Linux 上则是合法的绝对路径。
 * 平台信息缺失时按 Windows 处理（桌面端的主要平台）。
 */
function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return true
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const platform = (nav.userAgentData?.platform ?? nav.platform ?? '').toLowerCase()
  return platform === '' || platform.includes('win')
}

/** Markdown 文档的扩展名（与文件关联、打开对话框保持一致） */
const MARKDOWN_EXTENSION_PATTERN = /\.(md|markdown)$/i

/** 链接目标解析结果：path 为绝对路径，anchor 为 # 后的锚点（可不存在） */
export interface ResolvedDocLink {
  path: string
  anchor: string | null
}

/**
 * 解析预览里的链接地址。
 *
 * 规则：
 * - `#anchor` 是页内锚点，不算文档间链接（返回 null，默认行为即可跳转）；
 * - 带协议（http:、file:、mailto: 等）或指向 UNC / 其它主机的地址不处理；
 * - 只有扩展名为 .md / .markdown 的目标才是文档间链接；
 * - 相对路径以「当前文档所在目录」为基准解析（`./`、`../` 均支持），
 *   绝对 Windows 路径（C:\…）原样规范化后使用。
 *
 * @param href 预览链接的 href 原始值（可能包含 `#anchor`）
 * @param currentFile 当前文档的绝对路径；null 表示未命名文档，无法解析相对路径
 * @returns 解析结果；不是文档间链接时返回 null
 */
export function resolveMarkdownDocLink(
  href: string,
  currentFile: string | null
): ResolvedDocLink | null {
  const trimmed = href.trim()
  if (!trimmed || trimmed.startsWith('#')) return null

  const hashIndex = trimmed.indexOf('#')
  const rawPath = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const anchor = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : null
  if (!rawPath) return null

  // 带协议的地址交给系统浏览器流程；UNC 路径（//host/…、\\host\…）不读取。
  // 注意 Windows 盘符（C:\…）形如"单字母协议"，要先按绝对路径放行
  const isAbsoluteWindowsPath = /^[a-zA-Z]:[\\/]/.test(rawPath)
  if (!isAbsoluteWindowsPath && /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(rawPath)) return null
  // Windows 上以单个 / 开头的是站点绝对路径：按盘符根目录去拼接只会打开碰巧同名的无关文件
  if (rawPath.startsWith('/') && isWindowsPlatform()) return null
  if (rawPath.startsWith('//') || rawPath.startsWith('\\\\')) return null

  if (!MARKDOWN_EXTENSION_PATTERN.test(rawPath)) return null

  // resolveRelativeDocPath 同时处理相对路径与绝对 Windows 路径
  const resolved = resolveRelativeDocPath(rawPath, currentFile)

  return resolved ? { path: resolved, anchor } : null
}
