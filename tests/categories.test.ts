import { describe, expect, it } from 'vitest'
import { categoryKey, categoryNames, documentTrail, normalizeCategory, parseCategoryManifest } from '../site/shared/categories'

describe('categories', () => {
  it('normalizes names and deduplicates manifest, document, and queued categories', () => {
    expect(normalizeCategory('  技术\t 笔记  ')).toBe('技术 笔记')
    expect(normalizeCategory('é')).toBe('é')
    expect(categoryKey('  DEV  ')).toBe(categoryKey('dev'))
    expect(categoryNames(['DEV', '空分类'], ['dev', '文档'], [' 文档 ', 'é', 'é']))
      .toEqual(['DEV', 'é', '文档', '空分类'].sort((a, b) => a.localeCompare(b, 'zh-CN')))
    expect(parseCategoryManifest({ categories: ['  Dev ', 'dev', '空分类'] }))
      .toEqual(['Dev', '空分类'].sort((a, b) => a.localeCompare(b, 'zh-CN')))
  })

  it('rejects invalid author names and malformed manifests, ignoring invalid legacy document names', () => {
    for (const name of ['', ' \t ', 'too/long', 'back\\slash', 'line\nfeed', 'a\u0000b', 'a‍b', 'x'.repeat(61)]) {
      expect(() => normalizeCategory(name)).toThrow(/分类名称/)
      expect(() => parseCategoryManifest({ categories: [name] })).toThrow(/分类名称/)
    }
    for (const value of [null, {}, { categories: '文字' }, { categories: [null] }]) {
      expect(() => parseCategoryManifest(value)).toThrow(/分类清单/)
    }
    expect(categoryNames(['安全', '含/斜杠', ''])).toEqual(['安全'])
  })

  it('renders a readable text path for categorized and uncategorized search hits', () => {
    expect(documentTrail('工具')).toBe('全部文档 > 工具')
    expect(documentTrail('')).toBe('全部文档 > 未分类')
  })
})
