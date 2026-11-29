/**
 * 快速打开的文件名模糊匹配。
 *
 * 设计取舍：不做完整的 subsequence 模糊（500+ 文件时打分排序不稳、
 * 中文场景收益低），以"子串命中 + 位置与边界加分"为主：
 * - 大小写不敏感；
 * - 查询词可带路径分隔（如 `技术/说明`），整段子串出现在相对路径或文件名即命中；
 * - 命中位置越靠前分越高；命中在文件名开头（词边界）加成；
 * - 命中文件名比命中路径加分更多；完全相等得分最高。
 */

export interface OpenableFile {
  /** 绝对路径（去重键） */
  path: string
  /** 文件名（含扩展名） */
  name: string
  /** 相对已打开文件夹的路径片段（如 `技术文档/API 参考.md`），用于路径命中 */
  relativePath: string
}

/**
 * 计算查询词对单个文件的匹配得分；不匹配返回 null。
 * 得分越高排序越靠前（内部约定，无绝对含义）。
 */
export function scoreFileMatch(query: string, file: OpenableFile): number | null {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) {
    return 0
  }

  const name = file.name.toLowerCase()
  // 查询与路径的分隔符统一：Windows 路径用反斜杠，用户输入正斜杠也应命中
  const separatorPattern = /[\\/]+/g
  const normalizedQueryWithSep = normalizedQuery.replace(separatorPattern, '\\')
  const relativePath = file.relativePath.toLowerCase().replace(separatorPattern, '\\')

  // 完全相等的文件名是最高意图
  if (name === normalizedQuery) {
    return 1000
  }

  const nameIndex = name.indexOf(normalizedQuery)
  const pathIndex = relativePath.indexOf(normalizedQueryWithSep)

  if (nameIndex < 0 && pathIndex < 0) {
    return null
  }

  let score = 0

  if (nameIndex >= 0) {
    // 命中文件名：越靠前越高；开头命中（词边界）再加成
    score += 300 - Math.min(nameIndex, 100)
    if (nameIndex === 0) {
      score += 100
    }
  }

  if (pathIndex >= 0) {
    score += 150 - Math.min(pathIndex, 100)
  }

  // 查询词越长（越具体），匹配越可信
  score += Math.min(normalizedQuery.length, 20) * 2

  return score
}

/**
 * 对文件列表做匹配与排序。
 *
 * @param files 候选文件（来自已打开文件夹）
 * @param query 查询词；空白时返回前 limit 个原始顺序条目
 * @param limit 返回条数上限（浮层列表只渲染前若干条）
 */
export function matchFiles(files: OpenableFile[], query: string, limit = 50): OpenableFile[] {
  const normalizedQuery = query.trim()
  if (!normalizedQuery) {
    return files.slice(0, limit)
  }

  return files
    .map((file) => ({ file, score: scoreFileMatch(normalizedQuery, file) }))
    .filter((entry): entry is { file: OpenableFile; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.file)
}
