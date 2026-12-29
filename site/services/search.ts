import type { Entry } from '../types'
import { categoryKey } from '../shared/categories'

function excerpt(entry: Entry, terms: string[]): string {
  const text = entry.searchText
  const lower = text.toLowerCase()
  const hits = terms.map(term => lower.indexOf(term)).filter(i => i >= 0)
  if (!hits.length) return entry.summary || (terms.length ? text.slice(0,120) : '')
  const start = Math.max(0, Math.min(...hits) - 40)
  const end = start + 120
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export function search(entries: Entry[], params: URLSearchParams): { entry: Entry; snippet: string }[] {
  const terms = (params.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const category = params.get('category')
  const tag = params.get('tag')
  const byWords = params.get('sort') === 'words'
  const matches: { entry: Entry; score: number }[] = []
  for (const entry of entries) {
    if (entry.deleted || (category && categoryKey(entry.category) !== categoryKey(category))
      || (tag && !entry.tags.includes(tag))) continue
    const title = entry.title.toLowerCase()
    const metadata = [entry.summary, entry.category, ...entry.tags, entry.language].join(' ').toLowerCase()
    const body = entry.searchText.toLowerCase()
    let score = 0
    for (const term of terms) {
      if (title.includes(term)) score += 5
      else if (metadata.includes(term)) score += 2
      else if (body.includes(term)) score++
      else { score = -1; break }
    }
    if (score >= 0) matches.push({ entry, score })
  }
  matches.sort((a, b) => Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned))
    || (byWords ? b.entry.wordCount - a.entry.wordCount : 0)
    || b.score - a.score || Date.parse(b.entry.updated) - Date.parse(a.entry.updated)
    || a.entry.path.localeCompare(b.entry.path))
  return matches.map(({ entry }) => ({ entry, snippet: excerpt(entry, terms) }))
}
