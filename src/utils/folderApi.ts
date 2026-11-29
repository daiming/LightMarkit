import { invoke } from '@tauri-apps/api/core'

// 文件信息接口
export interface FileInfo {
  name: string
  path: string
  is_dir: boolean
  children?: FileInfo[]
}

/**
 * 扫描文件夹中的所有 Markdown 文件
 * @param folderPath 文件夹路径
 * @returns 文件信息列表
 */
export async function scanFolder(folderPath: string): Promise<FileInfo[]> {
  return await invoke<FileInfo[]>('scan_folder', { folderPath })
}

/**
 * 分类一个拖放路径（文件 / 文件夹 / 不存在）。
 * WebView 只能拿到路径字符串，文件与文件夹的区分交给 Rust 端 stat。
 */
export async function classifyPath(path: string): Promise<'file' | 'dir' | 'missing'> {
  return await invoke<'file' | 'dir' | 'missing'>('classify_path', { path })
}
