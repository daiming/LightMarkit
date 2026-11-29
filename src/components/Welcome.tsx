/**
 * 欢迎页（Welcome）
 *
 * 用途：没有任何打开的文档时替代正文区显示，引导新用户开始、
 * 让老用户快速回到最近看过的内容。打开任意文档后由 App 卸载。
 *
 * 内容：产品名与一句话说明、三个入口（打开文件 / 打开文件夹 / 新建文档）、
 * 最近打开列表（文件与文件夹混合，可单条移除）、拖放提示与常用快捷键。
 */
import type { RecentItem } from '../utils/recentStorage'
import './Welcome.css'

interface WelcomeProps {
  /** 最近打开列表（最新在前） */
  recentItems: RecentItem[]
  isMacOS: boolean
  onOpenFile: () => void
  onOpenFolder: () => void
  onNewDocument: () => void
  /** 点击一条最近记录（App 决定打开文件还是加入文件夹列表） */
  onOpenRecent: (item: RecentItem) => void
  /** 移除单条最近记录 */
  onRemoveRecent: (item: RecentItem) => void
}

/** 快捷键标签：macOS 用修饰键符号（⌘⇧⌥）且不带 + 连接，Windows/Linux 原样显示 */
function shortcut(isMacOS: boolean, combo: string): string {
  if (!isMacOS) return combo
  const symbols: Record<string, string> = { Ctrl: '⌘', Shift: '⇧', Alt: '⌥' }
  return combo
    .split('+')
    .map((part) => (part === '' ? '+' : (symbols[part] ?? part)))
    .join('')
}

export function Welcome({
  recentItems,
  isMacOS,
  onOpenFile,
  onOpenFolder,
  onNewDocument,
  onOpenRecent,
  onRemoveRecent,
}: WelcomeProps) {
  return (
    <div className="welcome" data-testid="welcome-page">
      <div className="welcome-inner">
        <div className="welcome-hero">
          <h1 className="welcome-title">LightMarkit</h1>
          <p className="welcome-tagline">轻量级 Markdown 编辑器 —— 打开即读，随手即写。</p>
        </div>

        <div className="welcome-actions">
          <button type="button" className="welcome-action" onClick={onOpenFile}>
            <span className="welcome-action-title">打开文件</span>
            <span className="welcome-action-hint">{shortcut(isMacOS, 'Ctrl+O')}</span>
          </button>
          <button type="button" className="welcome-action" onClick={onOpenFolder}>
            <span className="welcome-action-title">打开文件夹</span>
            <span className="welcome-action-hint">{shortcut(isMacOS, 'Ctrl+Shift+O')}</span>
          </button>
          <button type="button" className="welcome-action" onClick={onNewDocument}>
            <span className="welcome-action-title">新建文档</span>
            <span className="welcome-action-hint">{shortcut(isMacOS, 'Ctrl+N')}</span>
          </button>
        </div>

        <section className="welcome-recent" aria-label="最近打开">
          <h2 className="welcome-section-title">最近打开</h2>
          {recentItems.length === 0 ? (
            <p className="welcome-recent-empty">还没有打开过任何文档。</p>
          ) : (
            <ul className="welcome-recent-list">
              {recentItems.map((item) => (
                <li key={item.path} className="welcome-recent-row">
                  <button
                    type="button"
                    className="welcome-recent-item"
                    onClick={() => onOpenRecent(item)}
                    title={item.path}
                  >
                    <span className={`welcome-recent-kind is-${item.type}`}>
                      {item.type === 'folder' ? '文件夹' : '文件'}
                    </span>
                    <span className="welcome-recent-name">{item.name}</span>
                  </button>
                  <button
                    type="button"
                    className="welcome-recent-remove"
                    onClick={() => onRemoveRecent(item)}
                    aria-label={`移除 ${item.name}`}
                    title="从最近列表移除"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <footer className="welcome-footer">
          <p className="welcome-drop-hint">把 Markdown 文件拖进窗口即可打开。</p>
          <ul className="welcome-shortcuts" aria-label="常用快捷键">
            <li>
              <kbd>{shortcut(isMacOS, 'Ctrl+E')}</kbd> 切换编辑 / 预览
            </li>
            <li>
              <kbd>{shortcut(isMacOS, 'Ctrl+P')}</kbd> 快速打开
            </li>
            <li>
              <kbd>{shortcut(isMacOS, 'Ctrl+-')}</kbd>
              <kbd>{shortcut(isMacOS, 'Ctrl++')}</kbd> 缩放正文
            </li>
            <li>
              <kbd>F8</kbd> 专注模式
            </li>
          </ul>
        </footer>
      </div>
    </div>
  )
}
