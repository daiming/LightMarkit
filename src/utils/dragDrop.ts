/**
 * 拖放打开（把 Markdown 文件 / 文件夹拖进窗口）。
 *
 * Tauri 的 onDragDropEvent 只给出路径字符串，无法区分文件与文件夹；
 * 这里把"路径分类（IPC）+ 扩展名过滤"整理成纯函数便于测试，
 * App 拿到分类结果后分别走打开文件 / 加入侧栏流程。
 */

/** Markdown 文档扩展名（与文件关联、打开对话框保持一致） */
const MARKDOWN_EXTENSION_PATTERN = /\.(md|markdown)$/i

/** 路径分类结果（与 Rust 端 classify_path 的返回一致） */
export type PathKind = 'file' | 'dir' | 'missing'

export interface DropOutcome {
  /** 可打开的 Markdown 文件（保持拖入顺序） */
  markdownFiles: string[]
  /** 文件夹（加入侧栏） */
  folders: string[]
  /** 不支持的普通文件（提示忽略） */
  unsupported: string[]
}

/** 是否为受支持的 Markdown 路径（供测试注入与调用方复用） */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSION_PATTERN.test(path)
}

/**
 * 把拖入路径分成三类。
 *
 * 规则：
 * - 文件夹 → folders（不论扩展名）；
 * - 扩展名为 .md / .markdown 的文件 → markdownFiles；
 * - 其余文件与不存在的路径 → unsupported（不存在多半是拖放瞬态，一并提示忽略）。
 */
export async function classifyDropPaths(
  paths: string[],
  classify: (path: string) => Promise<PathKind>
): Promise<DropOutcome> {
  const outcome: DropOutcome = { markdownFiles: [], folders: [], unsupported: [] }

  for (const path of paths) {
    let kind: PathKind
    try {
      kind = await classify(path)
    } catch {
      kind = 'missing'
    }

    if (kind === 'dir') {
      outcome.folders.push(path)
    } else if (kind === 'file' && isMarkdownPath(path)) {
      outcome.markdownFiles.push(path)
    } else {
      outcome.unsupported.push(path)
    }
  }

  return outcome
}
