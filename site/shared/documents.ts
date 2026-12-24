import { dump, JSON_SCHEMA, load } from 'js-yaml'
import MarkdownIt from 'markdown-it'
import { kinds, type Entry, type Meta } from '../types'
import { archivePath, originalPath } from './paths'

const yamlOptions = { schema: JSON_SCHEMA }
const fields = ['slug', 'title', 'type', 'summary', 'category', 'tags', 'created', 'updated', 'deleted', 'deletedAt'] as const

export function parse(markdown: string): { meta: Partial<Meta>; body: string } {
  const text = markdown.replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n')
  const opening = /^---[ \t]*\n/.exec(text)
  if (!opening) return { meta: {}, body: text }
  const rest = text.slice(opening[0].length)
  const closing = /^---[ \t]*(?:\n|$)/m.exec(rest)
  if (!closing) throw new Error('文档头部缺少结束标记 ---')
  const raw = load(rest.slice(0, closing.index), yamlOptions) ?? {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('文档头部必须是 YAML 对象')
  const meta: Partial<Meta> = {}
  for (const field of fields) {
    if (!Object.hasOwn(raw, field)) continue
    const value = (raw as Record<string, unknown>)[field]
    if (value == null) continue
    if (field === 'tags') {
      if (!Array.isArray(value) || value.some(tag => typeof tag !== 'string')) throw new Error('tags 必须是字符串列表')
      meta.tags = [...new Set(value.map(tag => tag.trim()).filter(Boolean))]
    } else if (field === 'deleted') {
      if (typeof value !== 'boolean') throw new Error('deleted 必须是布尔值')
      meta.deleted = value
    } else if (field === 'type') {
      if (typeof value !== 'string' || !Object.hasOwn(kinds, value)) throw new Error('未知的文档类型')
      meta.type = value as Meta['type']
    } else {
      if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`)
      meta[field] = value.trim()
    }
  }
  return { meta, body: rest.slice(closing.index + closing[0].length) }
}

export function serialize(meta: Meta, body: string): string {
  // An Entry may be passed in while editing. Never persist its derived index fields.
  const header = Object.fromEntries(fields.map(key => [key, meta[key]]))
  return `---\n${dump(header, { ...yamlOptions, lineWidth: -1, noRefs: true })}---\n${body}`
}

export function assetPath(src: string): string {
  return /^\.\.\/assets\/\d{4}\/[\w-]+\/[\w-][\w.-]*\.(?:png|jpe?g|webp|gif|svg|avif)$/i.test(src)
    ? src.slice(3) : ''
}

const fontTag = /<\/?font\b[^<>]*>/gi
const presentationalFont = /^<font(?:\s+style\s*=\s*(?:"\s*color\s*:\s*[^"<>;]+\s*;?\s*"|'\s*color\s*:\s*[^'<>;]+\s*;?\s*'))?\s*>$/i

export function headingFontRanges(text: string): [number, number][] {
  const openings: { start: number; end: number; allowed: boolean }[] = []
  const ranges: [number, number][] = []
  for (const match of text.matchAll(fontTag)) {
    const tag = match[0]
    if (/^<\/font\s*>$/i.test(tag)) {
      const opening = openings.pop()
      if (opening?.allowed) ranges.push([opening.start, opening.end], [match.index, match.index + tag.length])
    } else {
      openings.push({ start: match.index, end: match.index + tag.length, allowed: presentationalFont.test(tag) })
    }
  }
  return ranges.sort((a, b) => a[0] - b[0])
}

export function cleanHeadingFont(text: string): string {
  const ranges = headingFontRanges(text)
  let cleaned = ''
  let end = 0
  for (const [start, stop] of ranges) {
    cleaned += text.slice(end, start)
    end = stop
  }
  return cleaned + text.slice(end)
}

export function cleanLegacyPreview(text: string, clipped = false): string {
  const withArrow = /<!--\s*这是一个链接，标题为：\s*([^\s<>][^<>]*?)\s*-->\s*\1\s*(?:-->|→)\s*\1(?=\s|$|<)/gu
  const direct = /<!--\s*这是一个链接，标题为：\s*([^\s<>][^<>]*?)\s*-->\s*\1(?=\s|$|<)/gu
  const cleaned = text.replace(withArrow, (_, title: string) => title).replace(direct, (_, title: string) => title)
  if (!clipped) return cleaned
  const start = cleaned.lastIndexOf('<!--')
  if (start < 0 || cleaned.slice(start).includes('-->')) return cleaned
  const rest = cleaned.slice(start + 4).trimStart()
  const marker = '这是一个链接，标题为：'
  return marker.startsWith(rest) || rest.startsWith(marker) ? `${cleaned.slice(0, start).trimEnd()}…` : cleaned
}

// Parse only, never render. See even destinations Markdown-it would silently
// discard, so a forbidden scheme fails validation instead of passing unnoticed.
const parser = new MarkdownIt({ html: false })
parser.validateLink = () => true

function inspect(body: string) {
  if (/data:image\//i.test(body)) throw new Error('请上传图片，不要内嵌 data: 图片')
  const images = new Set<string>()
  const text: string[] = []
  const intro: string[] = []
  const cleanIntro: string[] = []
  let beforeCode = true
  let language = ''
  let heading = ''
  const tokens = parser.parse(body, {})
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'fence' || token.type === 'code_block') {
      beforeCode = false
      language ||= token.info.trim().split(/\s+/)[0].toLowerCase()
      text.push(token.content)
    }
    if (token.type !== 'inline') continue
    let line = ''
    let plain = ''
    let display = ''
    const isHeading = !heading && tokens[i - 1]?.type === 'heading_open'
    let headingDisplay = ''
    let headingPlain = ''
    for (const child of token.children ?? []) {
      let part = ''
      if (child.type === 'image') {
        const path = assetPath(child.attrGet('src') ?? '')
        if (!path) throw new Error('图片必须使用 ../assets/年份/标识/文件名 的相对路径')
        images.add(path)
        part = child.content
      } else if (child.type === 'text' || child.type === 'code_inline') {
        if (child.type === 'text' && /<img\b/i.test(child.content)) throw new Error('请使用 Markdown 图片语法')
        part = child.content
      } else if (child.type === 'softbreak' || child.type === 'hardbreak') part = ' '
      line += part
      if (isHeading) {
        if (child.type === 'code_inline') {
          headingDisplay += cleanHeadingFont(headingPlain) + part
          headingPlain = ''
        } else headingPlain += part
      }
      if (child.type === 'code_inline') {
        display += cleanLegacyPreview(plain) + part
        plain = ''
      } else plain += part
    }
    text.push(line)
    if (tokens[i - 1]?.type === 'heading_open') heading ||= headingDisplay + cleanHeadingFont(headingPlain)
    else if (beforeCode && line.trim()) {
      intro.push(line.trim())
      cleanIntro.push((display + cleanLegacyPreview(plain)).trim())
    }
  }
  const searchText = text.join(' ').replace(/\s+/g, ' ').trim()
  const summary = Array.from(intro.join(' ')).slice(0, 120).join('')
  const preview = Array.from(cleanIntro.join(' ')).slice(0, 120).join('')
  return { images: [...images], searchText, summary, preview, language, heading }
}

export function imagePaths(body: string): string[] {
  return inspect(body).images
}

export function makeEntry(path: string, markdown: string, sha: string): Entry {
  if (path.startsWith('trash/') && !archivePath.test(path)) throw new Error(`无效的回收站文档路径：${path}`)
  const { meta, body } = parse(markdown)
  const type = meta.type ?? 'note'
  const tags = meta.tags ?? []
  if (type === 'essay' && (!meta.summary || !tags.length)) throw new Error(`${path}：长文必须填写摘要和标签`)
  const { images, searchText, summary, preview, language, heading } = inspect(body)
  const slug = (originalPath(path) || path).split('/').at(-1)!.replace(/\.md$/i, '')
  const created = meta.created || meta.updated || ''
  return {
    path, contentSha: sha, slug, type, tags,
    title: meta.title || heading || slug,
    summary: meta.summary || summary,
    ...(!meta.summary && preview !== summary && { preview }),
    category: meta.category || '', created, updated: meta.updated || created,
    deleted: path.startsWith('trash/') || (meta.deleted ?? false), ...(meta.deletedAt && { deletedAt: meta.deletedAt }),
    searchText, language, cover: images[0] || '', imageCount: images.length,
    wordCount: searchText.replace(/\p{Script=Han}/gu, ' $& ').match(/[\p{L}\p{N}_]+/gu)?.length ?? 0
  }
}
