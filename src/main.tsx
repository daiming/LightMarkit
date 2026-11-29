import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'

/**
 * 在 React 挂载前先把主题写到 <html data-theme>，避免深色用户首帧闪白。
 * 读取逻辑与 App 内的主题状态一致：显式选择优先，否则跟随系统。
 * 后续切换由 App 的 effect 接管（监听系统主题变化并同步持久化值）。
 */
const APP_STATE_STORAGE_KEY = 'lightmarkit.app-state.v1'

function resolveInitialTheme(): 'light' | 'dark' {
  try {
    const raw = localStorage.getItem(APP_STATE_STORAGE_KEY)
    const theme = raw ? (JSON.parse(raw) as { theme?: string }).theme : null
    if (theme === 'dark') return 'dark'
    if (theme === 'light') return 'light'
  } catch {
    // 存储损坏时按跟随系统处理
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

document.documentElement.dataset.theme = resolveInitialTheme()

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
