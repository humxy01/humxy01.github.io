import { describe, expect, it } from 'vitest'
import { categoryKey, categoryNames, documentTrail, normalizeCategory, orderedCategories, parseCategoryManifest, parseCategoryOrder, sameCategoryOrder } from '../site/shared/categories'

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

  it('uses Chinese collation by default and only promotes currently present names in manifest order', () => {
    const explicit = parseCategoryManifest({ categories: ['工具', '空分类', '写作', 'dev'] })
    const derived = ['使用指南', '技术', 'DEV', '  工具  ', '旧/分类']
    expect(orderedCategories([], explicit, derived)).toEqual(
      categoryNames(explicit, derived),
    )
    expect(orderedCategories(['写作', '未创建', ' DEV ', '写作'], explicit, derived))
      .toEqual(['写作', 'dev', ...categoryNames(['工具', '空分类', '使用指南', '技术'])])
    expect(orderedCategories(['技术', '空分类'], ['空分类'], ['技术', '写作']))
      .toEqual(['技术', '空分类', '写作'])
    expect(sameCategoryOrder([' Dev ', 'é'], ['dev', 'é'])).toBe(true)
    expect(sameCategoryOrder(['工具', '技术'], ['技术', '工具'])).toBe(false)
    expect(sameCategoryOrder(['工具'], ['工具', '技术'])).toBe(false)
  })

  it('normalizes and deduplicates order independently of the sorted manifest names', () => {
    const manifest = { categories: ['技术', '写作'], order: [' 写作 ', 'é', 'É', '技术', '过期'] }
    expect(parseCategoryManifest(manifest)).toEqual(categoryNames(['技术', '写作']))
    expect(parseCategoryOrder(manifest)).toEqual(['写作', 'é', '技术', '过期'])
    expect(orderedCategories(parseCategoryOrder(manifest), parseCategoryManifest(manifest)))
      .toEqual(['写作', '技术'])
    expect(parseCategoryOrder({ categories: ['技术'] })).toEqual([])
    expect(parseCategoryOrder({ categories: ['技术'], order: undefined })).toEqual([])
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
    for (const order of [null, '技术', [null], [''], ['bad/name'], ['a\nname']]) {
      expect(() => parseCategoryOrder({ categories: [], order })).toThrow()
    }
    expect(() => parseCategoryOrder(null)).toThrow(/分类清单/)
  })

  it('renders a readable text path for categorized and uncategorized search hits', () => {
    expect(documentTrail('工具')).toBe('全部文档 > 工具')
    expect(documentTrail('')).toBe('全部文档 > 未分类')
  })
})
