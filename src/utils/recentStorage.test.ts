import { beforeEach, describe, expect, it } from 'vitest'
import {
  addRecentItem,
  clearRecentItems,
  loadRecentItems,
  RECENT_ITEMS_LIMIT,
  removeRecentItem,
  type RecentItem,
} from './recentStorage'

describe('recentStorage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('空存储应返回空数组', () => {
    expect(loadRecentItems()).toEqual([])
  })

  it('记录应按时间倒序去重置顶', () => {
    let items: RecentItem[] = []
    items = addRecentItem(items, { type: 'file', path: 'C:\\a.md', name: 'a.md' })
    items = addRecentItem(items, { type: 'folder', path: 'C:\\docs', name: 'docs' })
    items = addRecentItem(items, { type: 'file', path: 'C:\\a.md', name: 'a.md' })

    expect(items).toHaveLength(2)
    expect(items[0].path).toBe('C:\\a.md')
    expect(items[1].path).toBe('C:\\docs')
  })

  it('超出上限应裁掉最旧条目', () => {
    let items: RecentItem[] = []
    for (let i = 0; i < RECENT_ITEMS_LIMIT + 5; i += 1) {
      items = addRecentItem(items, { type: 'file', path: `C:\\f${i}.md`, name: `f${i}.md` })
    }
    expect(items).toHaveLength(RECENT_ITEMS_LIMIT)
    expect(items[0].name).toBe(`f${RECENT_ITEMS_LIMIT + 4}.md`)
    expect(items.some((item) => item.name === 'f0.md')).toBe(false)
  })

  it('移除与清空应写回存储', () => {
    let items = addRecentItem([], { type: 'file', path: 'C:\\a.md', name: 'a.md' })
    localStorage.setItem('lightmarkit.recent.v1', JSON.stringify(items))
    expect(loadRecentItems()).toHaveLength(1)

    items = removeRecentItem(items, 'C:\\a.md')
    localStorage.setItem('lightmarkit.recent.v1', JSON.stringify(items))
    expect(loadRecentItems()).toEqual([])

    clearRecentItems()
    expect(localStorage.getItem('lightmarkit.recent.v1')).toBeNull()
  })

  it('损坏的存储内容应被忽略', () => {
    localStorage.setItem('lightmarkit.recent.v1', '{not-json')
    expect(loadRecentItems()).toEqual([])
    localStorage.setItem('lightmarkit.recent.v1', JSON.stringify([{ bogus: true }]))
    expect(loadRecentItems()).toEqual([])
  })
})
