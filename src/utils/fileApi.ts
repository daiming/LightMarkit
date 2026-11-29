import { invoke } from '@tauri-apps/api/core'

/**
 * Rust 端 `file_write` 在保存前发现磁盘内容与调用方预期不一致时返回的错误码。
 * 表示磁盘上的文件已被其它程序改写，本次保存被拒绝，调用方应提示用户处理冲突。
 */
export const WRITE_CONFLICT_ERROR = 'FILE_CONFLICT'

/**
 * Rust 端在读取文件、或带版本校验保存时发现文件已不存在时返回的错误码。
 * 表示文件被其它程序删除或移走，调用方应提示用户而不是静默重建。
 */
export const FILE_NOT_FOUND_ERROR = 'FILE_NOT_FOUND'

/**
 * 读取文件内容
 * @param path 文件路径
 * @returns 文件内容（换行已归一化为 LF）
 */
export async function fileRead(path: string): Promise<string> {
  return await invoke<string>('file_read', { path })
}

/**
 * 写入文件内容（原子写入：同目录唯一临时文件 + 改名）。
 *
 * @param path 文件路径
 * @param content 文件内容
 * @param base 该文档上一次与磁盘同步时的内容。传入时 Rust 端会先读取磁盘并确认内容仍等于它：
 *   不等则拒绝写入并抛出 {@link WRITE_CONFLICT_ERROR}，文件不存在则抛出
 *   {@link FILE_NOT_FOUND_ERROR}，两种情况都不会改动磁盘。这是防止"静默覆盖其它程序修改"
 *   的最后一道防线。省略表示不做版本校验（另存为、用户明确选择重建已删除的文件）。
 */
export async function fileWrite(path: string, content: string, base?: string): Promise<void> {
  // 只有确实需要校验时才携带基准，避免无谓地放大 IPC 负载
  await invoke(
    'file_write',
    base === undefined ? { path, content } : { path, content, base }
  )
}

/**
 * 获取当前打开的文件路径
 * @returns 当前文件路径，如果没有打开文件则返回 null
 */
export async function getCurrentFile(): Promise<string | null> {
  return await invoke<string | null>('get_current_file')
}

/**
 * 设置当前打开的文件路径
 * @param path 文件路径，传 null 表示关闭当前文件
 */
export async function setCurrentFile(path: string | null): Promise<void> {
  await invoke('set_current_file', { path })
}

/**
 * 判断某个已打开文件自上次读取 / 本应用保存之后，是否在磁盘上变过。
 *
 * 只做一次 stat（比较长度与修改时间），不读取文件内容，可以放心地在切换标签页、
 * 窗口重新获得焦点时调用；返回 true 时再由调用方真正读取并比较内容。
 * @returns 文件可能变过（含文件已不存在）时为 true
 */
export async function fileNeedsReload(path: string): Promise<boolean> {
  return await invoke<boolean>('file_needs_reload', { path })
}

/**
 * 释放某个已关闭文档在 Rust 端占用的格式快照。
 * @param path 文档路径
 */
export async function releaseFile(path: string): Promise<void> {
  await invoke('release_file', { path })
}

/**
 * 监听外部变更：让 Rust 端的监听器对准指定文件。
 *
 * @param path 当前激活文档的路径；传 null 表示当前没有文件，停止监听
 * @param force 即使目标没变也重建监听器，用于监听可能已经失效的场景
 *   （例如所在目录被删除后重建，系统会取消原监听且不会自动恢复）
 */
export async function watchCurrentFile(path: string | null, force = false): Promise<void> {
  await invoke('watch_current_file', { path, force })
}

/**
 * 通知后端前端事件监听器已经就绪。
 * macOS 会在此时补发应用启动早期由访达送达的打开文件请求。
 */
export async function markFrontendReady(): Promise<void> {
  await invoke('mark_frontend_ready')
}

/** 该错误是否表示"文件已被删除或移动" */
export function isFileNotFound(error: unknown): boolean {
  return error === FILE_NOT_FOUND_ERROR
}

/** 该错误是否表示"磁盘内容已被其它程序改写，保存被拒绝" */
export function isWriteConflict(error: unknown): boolean {
  return error === WRITE_CONFLICT_ERROR
}

/**
 * 把文件操作错误转换成面向用户的说明。
 *
 * Rust 端的两种错误码是程序内部约定，不能直接展示；常见的系统写入错误
 * （只读 / 被占用 / 磁盘满 / 权限不足）各自给一句说明和可执行的下一步；
 * 其它错误原样返回，交由调用方拼接展示。
 * @param error invoke 抛出的错误（字符串或 Error）
 * @returns 中文说明或原始错误信息
 */
export function describeFileError(error: unknown): string {
  if (isWriteConflict(error)) {
    return '文件已被其它程序修改'
  }

  if (isFileNotFound(error)) {
    return '文件已被删除或移动'
  }

  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)

  // Windows 的系统错误同时存在中文文案与 "os error N" 两种形态，一并匹配
  if (/拒绝访问|os error 5\b|permission denied|access is denied/i.test(raw)) {
    return '没有写入权限：文件可能是只读的，或当前用户无权写入，可尝试另存为其它位置'
  }

  if (
    /os error 32\b|另一个程序正在使用此文件|共享冲突|sharing violation|being used by another process/i.test(
      raw
    )
  ) {
    return '文件正被其它程序占用，请关闭占用它的程序后重试，或另存为其它位置'
  }

  if (/os error 112\b|磁盘空间不足|not enough space|disk full/i.test(raw)) {
    return '磁盘空间不足，请清理空间后重试，或另存到其它磁盘'
  }

  if (/os error 13\b|os error 1314\b|权限/i.test(raw)) {
    return '当前用户没有足够的权限，可尝试另存为其它位置'
  }

  return raw
}
