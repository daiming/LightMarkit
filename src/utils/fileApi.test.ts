import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  FILE_NOT_FOUND_ERROR,
  WRITE_CONFLICT_ERROR,
  describeFileError,
  fileNeedsReload,
  fileRead,
  fileWrite,
  getCurrentFile,
  isFileNotFound,
  isWriteConflict,
  markFrontendReady,
  releaseFile,
  setCurrentFile,
  watchCurrentFile,
} from './fileApi'

// Mock Tauri API
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

import { invoke } from '@tauri-apps/api/core'

const mockedInvoke = vi.mocked(invoke)

describe('fileApi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('fileRead', () => {
    it('应该调用 file_read 命令读取文件', async () => {
      const mockContent = '# Test Content'
      mockedInvoke.mockResolvedValueOnce(mockContent)

      const result = await fileRead('/path/to/file.md')

      expect(mockedInvoke).toHaveBeenCalledWith('file_read', { path: '/path/to/file.md' })
      expect(result).toBe(mockContent)
    })

    it('应该在读取失败时抛出错误', async () => {
      mockedInvoke.mockRejectedValueOnce(new Error('File not found'))

      await expect(fileRead('/path/to/nonexistent.md')).rejects.toThrow('File not found')
    })
  })

  describe('fileWrite', () => {
    it('应该调用 file_write 命令写入文件', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await fileWrite('/path/to/file.md', '# New Content')

      expect(mockedInvoke).toHaveBeenCalledWith('file_write', {
        path: '/path/to/file.md',
        content: '# New Content',
      })
    })

    it('应该在写入失败时抛出错误', async () => {
      mockedInvoke.mockRejectedValueOnce(new Error('Permission denied'))

      await expect(fileWrite('/path/to/file.md', '# Content')).rejects.toThrow('Permission denied')
    })

    it('传入基准内容时应随命令一起发送，用于保存前的版本校验', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await fileWrite('/path/to/file.md', '# New Content', '# Old Content')

      expect(mockedInvoke).toHaveBeenCalledWith('file_write', {
        path: '/path/to/file.md',
        content: '# New Content',
        base: '# Old Content',
      })
    })

    it('Rust 端拒绝覆盖时原样抛出冲突错误码', async () => {
      mockedInvoke.mockRejectedValueOnce(WRITE_CONFLICT_ERROR)

      await expect(fileWrite('/path/to/file.md', '# New Content', '# Old Content')).rejects.toBe(
        WRITE_CONFLICT_ERROR
      )
    })
  })

  describe('fileNeedsReload', () => {
    it('应该调用 file_needs_reload 命令并返回是否需要重读', async () => {
      mockedInvoke.mockResolvedValueOnce(true)

      const result = await fileNeedsReload('/path/to/file.md')

      expect(mockedInvoke).toHaveBeenCalledWith('file_needs_reload', { path: '/path/to/file.md' })
      expect(result).toBe(true)
    })
  })

  describe('releaseFile', () => {
    it('应该调用 release_file 命令释放格式快照', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await releaseFile('/path/to/file.md')

      expect(mockedInvoke).toHaveBeenCalledWith('release_file', { path: '/path/to/file.md' })
    })
  })

  describe('watchCurrentFile', () => {
    it('应该把要监听的文件路径交给 Rust 端，而不是让 Rust 端自己猜', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await watchCurrentFile('/path/to/file.md')

      expect(mockedInvoke).toHaveBeenCalledWith('watch_current_file', {
        path: '/path/to/file.md',
        force: false,
      })
    })

    it('应该支持传 null 停止监听，以及强制重建监听器', async () => {
      mockedInvoke.mockResolvedValue(undefined)

      await watchCurrentFile(null)
      await watchCurrentFile('/path/to/file.md', true)

      expect(mockedInvoke).toHaveBeenNthCalledWith(1, 'watch_current_file', {
        path: null,
        force: false,
      })
      expect(mockedInvoke).toHaveBeenNthCalledWith(2, 'watch_current_file', {
        path: '/path/to/file.md',
        force: true,
      })
    })
  })

  describe('describeFileError', () => {
    it('应该把 Rust 端的错误码翻译成用户可读的说明', () => {
      expect(describeFileError(WRITE_CONFLICT_ERROR)).toBe('文件已被其它程序修改')
      expect(describeFileError(FILE_NOT_FOUND_ERROR)).toBe('文件已被删除或移动')
    })

    it('应该把常见的系统写入错误翻译成说明与建议动作', () => {
      // Windows 的中文文案与 os error 编码两种形态都要能识别
      expect(describeFileError('Failed to rename temp file: 拒绝访问。 (os error 5)')).toBe(
        '没有写入权限：文件可能是只读的，或当前用户无权写入，可尝试另存为其它位置'
      )
      expect(describeFileError(new Error('Permission denied'))).toBe(
        '没有写入权限：文件可能是只读的，或当前用户无权写入，可尝试另存为其它位置'
      )
      expect(describeFileError('os error 32: 另一个程序正在使用此文件，进程无法访问。')).toBe(
        '文件正被其它程序占用，请关闭占用它的程序后重试，或另存为其它位置'
      )
      expect(describeFileError(new Error('写入失败: os error 112'))).toBe(
        '磁盘空间不足，请清理空间后重试，或另存到其它磁盘'
      )
    })

    it('无法识别的错误应保留原始信息', () => {
      expect(describeFileError('未知错误 xyz')).toBe('未知错误 xyz')
    })

    it('应该能识别文件不存在与写入冲突两种错误码', () => {
      expect(isFileNotFound(FILE_NOT_FOUND_ERROR)).toBe(true)
      expect(isFileNotFound(new Error(FILE_NOT_FOUND_ERROR))).toBe(false)
      expect(isWriteConflict(WRITE_CONFLICT_ERROR)).toBe(true)
      expect(isWriteConflict('Permission denied')).toBe(false)
    })
  })

  describe('getCurrentFile', () => {
    it('应该返回当前打开的文件路径', async () => {
      mockedInvoke.mockResolvedValueOnce('/path/to/current.md')

      const result = await getCurrentFile()

      expect(mockedInvoke).toHaveBeenCalledWith('get_current_file')
      expect(result).toBe('/path/to/current.md')
    })

    it('应该在没有打开文件时返回 null', async () => {
      mockedInvoke.mockResolvedValueOnce(null)

      const result = await getCurrentFile()

      expect(result).toBeNull()
    })
  })

  describe('setCurrentFile', () => {
    it('应该设置当前文件路径', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await setCurrentFile('/path/to/file.md')

      expect(mockedInvoke).toHaveBeenCalledWith('set_current_file', {
        path: '/path/to/file.md',
      })
    })

    it('应该支持传入 null 关闭当前文件', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await setCurrentFile(null)

      expect(mockedInvoke).toHaveBeenCalledWith('set_current_file', { path: null })
    })
  })

  describe('markFrontendReady', () => {
    it('应该通知后端前端文件打开监听器已经就绪', async () => {
      mockedInvoke.mockResolvedValueOnce(undefined)

      await markFrontendReady()

      expect(mockedInvoke).toHaveBeenCalledWith('mark_frontend_ready')
    })
  })
})
