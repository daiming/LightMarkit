/**
 * 最近打开记录（欢迎页使用）。
 *
 * 记录最近打开的文件与文件夹（各按 path 去重，最新在前，上限 15 条）。
 * 本模块的变更函数都是纯函数（可作为 state updater 调用），持久化由调用方在
 * 状态变化后通过 persistRecentItems 完成。条目失效（文件被删/移动）由调用方在打开失败时移除。
 */

const RECENT_STORAGE_KEY = 'lightmarkit.recent.v1'
const RECENT_ITEMS_LIMIT = 15

export type RecentItemKind = 'file' | 'folder'

export interface RecentItem {
  type: RecentItemKind
  /** 绝对路径（去重键） */
  path: string
  /** 展示名（文件名或文件夹名） */
  name: string
  /** 最近一次打开的时间戳（排序键） */
  ts: number
}

function isRecentItem(value: unknown): value is RecentItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return (
    (item.type === 'file' || item.type === 'folder') &&
    typeof item.path === 'string' &&
    item.path.length > 0 &&
    typeof item.name === 'string' &&
    typeof item.ts === 'number' &&
    Number.isFinite(item.ts)
  )
}

/** 读取最近打开列表（损坏或缺失时返回空数组） */
export function loadRecentItems(): RecentItem[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecentItem).slice(0, RECENT_ITEMS_LIMIT)
  } catch {
    return []
  }
}

function persist(items: RecentItem[]): void {
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(items))
  } catch {
    // ignore quota / private mode errors
  }
}

/**
 * 记录一次打开：同路径条目置顶并刷新时间，其余按时间倒序，超出上限裁掉最旧。
 *
 * @param items 当前列表（React 状态）
 * @returns 新列表（不修改入参）
 */
export function addRecentItem(
  items: RecentItem[],
  entry: { type: RecentItemKind; path: string; name: string }
): RecentItem[] {
  const rest = items.filter((item) => item.path !== entry.path)
  return [{ ...entry, ts: Date.now() }, ...rest].slice(0, RECENT_ITEMS_LIMIT)
}

/** 移除单条（打开失败或用户手动移除） */
export function removeRecentItem(items: RecentItem[], path: string): RecentItem[] {
  return items.filter((item) => item.path !== path)
}

/** 把最近打开列表写入 localStorage（App 在列表变化时调用） */
export function persistRecentItems(items: RecentItem[]): void {
  persist(items)
}

/** 清空全部最近打开（设置页入口） */
export function clearRecentItems(): void {
  try {
    localStorage.removeItem(RECENT_STORAGE_KEY)
  } catch {
    // ignore
  }
}

export { RECENT_ITEMS_LIMIT }
