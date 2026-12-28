export function normalizeCategory(value: string): string {
  if (typeof value !== 'string') throw new Error('分类名称必须是文字')
  const name = value.normalize('NFC').trim().replace(/[ \t]+/g, ' ')
  if (!name || Array.from(name).length > 60 || /[\p{Cc}\p{Cf}\\/]/u.test(name)) {
    throw new Error('分类名称需为 1～60 字，不能包含换行、斜杠或控制字符')
  }
  return name
}

export const categoryKey = (name: string) => name.normalize('NFC').trim().toLowerCase()
export const documentTrail = (category: string) => `全部文档 > ${category || '未分类'}`

export function categoryNames(...groups: string[][]): string[] {
  const names = new Map<string, string>()
  for (const group of groups) for (const value of group) {
    let name: string
    try { name = normalizeCategory(value) } catch { continue }
    const key = categoryKey(name)
    if (!names.has(key)) names.set(key, name)
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

export function parseCategoryManifest(data: unknown): string[] {
  if (!data || typeof data !== 'object' || !('categories' in data) ||
      !Array.isArray(data.categories) || data.categories.some(name => typeof name !== 'string')) {
    throw new Error('分类清单必须包含 categories 字符串列表')
  }
  return categoryNames(data.categories.map(normalizeCategory))
}
