import { describe, expect, it } from 'vitest'
import { collectOpenableFiles, matchFiles, scoreFileMatch, type OpenableFile } from './fileMatch'

const files: OpenableFile[] = [
  { path: 'C:\\docs\\api.md', name: 'api.md', relativePath: '技术文档\\api.md' },
  {
    path: 'C:\\docs\\产品笔记\\发布检查清单.md',
    name: '发布检查清单.md',
    relativePath: '产品笔记\\发布检查清单.md',
  },
  { path: 'C:\\docs\\归档\\旧笔记.md', name: '旧笔记.md', relativePath: '归档\\旧笔记.md' },
  { path: 'C:\\docs\\README.md', name: 'README.md', relativePath: 'README.md' },
]

describe('scoreFileMatch', () => {
  it('文件名完全相等得分最高', () => {
    const exact = scoreFileMatch('api.md', files[0])
    const partial = scoreFileMatch('api', files[0])
    expect(exact).not.toBeNull()
    expect(exact!).toBeGreaterThan(partial!)
  })

  it('大小写不敏感', () => {
    expect(scoreFileMatch('README', files[3])).not.toBeNull()
    expect(scoreFileMatch('readme', files[3])).not.toBeNull()
  })

  it('中文子串按原文匹配', () => {
    expect(scoreFileMatch('发布', files[1])).not.toBeNull()
    expect(scoreFileMatch('检查清单', files[1])).not.toBeNull()
  })

  it('路径片段（含分隔符）可以命中，正反斜杠互通', () => {
    expect(scoreFileMatch('归档/旧笔记', files[2])).not.toBeNull()
    // 相对路径实际使用反斜杠，正斜杠查询归一化后同样命中
    expect(scoreFileMatch('归档\\旧笔记', files[2])).not.toBeNull()
  })

  it('不匹配返回 null', () => {
    expect(scoreFileMatch('xyz', files[0])).toBeNull()
  })

  it('文件名命中得分高于路径命中', () => {
    // 'api' 在第一个文件的文件名命中，在其它文件的路径中不出现
    const nameHit = scoreFileMatch('api', files[0])
    const pathOnly = scoreFileMatch('技术', files[0])
    expect(nameHit!).toBeGreaterThan(pathOnly!)
  })
})

describe('matchFiles', () => {
  it('空查询返回原始顺序的前若干条', () => {
    expect(matchFiles(files, '')).toEqual(files)
  })

  it('按得分倒序排序并截断到 limit', () => {
    const results = matchFiles(files, '笔记', 2)
    expect(results).toHaveLength(2)
    // 文件名命中的「旧笔记.md」应排在路径命中的「发布检查清单.md」之前
    expect(results[0].name).toBe('旧笔记.md')
  })

  it('无匹配时返回空数组', () => {
    expect(matchFiles(files, '不存在')).toEqual([])
  })
})

describe('collectOpenableFiles', () => {
  it('递归收集子目录中的文件并保留相对路径', () => {
    const files = collectOpenableFiles([
      {
        name: '文档',
        path: 'C:/docs',
        files: [
          { name: 'README.md', path: 'C:/docs/README.md', is_dir: false },
          {
            name: '技术文档',
            path: 'C:/docs/技术文档',
            is_dir: true,
            children: [
              {
                name: '架构',
                path: 'C:/docs/技术文档/架构',
                is_dir: true,
                children: [
                  { name: '说明.md', path: 'C:/docs/技术文档/架构/说明.md', is_dir: false },
                ],
              },
              { name: 'API 参考.md', path: 'C:/docs/技术文档/API 参考.md', is_dir: false },
            ],
          },
        ],
      },
    ])

    expect(files.map((file) => file.name)).toEqual(['README.md', '说明.md', 'API 参考.md'])
    expect(files[1].relativePath).toBe('技术文档/架构/说明.md')
  })

  it('同一文件被多个文件夹覆盖时按路径去重', () => {
    const entry = { name: 'a.md', path: 'C:/docs/a.md', is_dir: false }
    const files = collectOpenableFiles([
      { name: 'docs', path: 'C:/docs', files: [entry] },
      {
        name: 'C 盘',
        path: 'C:',
        files: [{ name: 'docs', path: 'C:/docs', is_dir: true, children: [entry] }],
      },
    ])
    expect(files).toHaveLength(1)
  })
})
