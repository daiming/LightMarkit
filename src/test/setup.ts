import { expect, afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import * as matchers from '@testing-library/jest-dom/matchers'

expect.extend(matchers)

// 界面测试默认在 1280px 视口下运行，与桌面默认窗口（1200×800）一致；
// happy-dom 默认 1024px 会触发窄窗自动折叠、隐藏大纲，干扰绝大多数用例。
// 需要验证"窄窗自动折叠"的用例自行改写 window.innerWidth 并派发 resize 事件。
window.innerWidth = 1280

afterEach(() => {
  cleanup()
})
