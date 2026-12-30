import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { assetPath, parse } from '../shared/documents'
import type { Attachment } from '../types'
import { prepare } from './images'

export type ImportFormat = 'md' | 'txt' | 'docx' | 'lake'
export interface ImportedDocument { format: ImportFormat; body: string; warning?: string; title?: string; attachments?: Attachment[] }

const textLimit = 2 * 1024 * 1024
const docxLimit = 8 * 1024 * 1024
const lakeImageLimit = 5 * 1024 * 1024
const lakeTotalLimit = 20 * 1024 * 1024
const lakeCardLimit = 20
const lakePixelLimit = 16 * 1024 * 1024
const lakeSideLimit = 8192
const allowedTags = ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em',
  'blockquote', 'pre', 'code', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td']
const htmlBlocks = new MarkdownIt({ html: true })
const standaloneH1 = /^( {0,3})<h1\b[^<>]*>([^<>]*)<\/h1>[ \t]*$/i

function normalizeHeadings(markdown: string): string {
  const normalized = markdown.replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n')
  const { body } = parse(markdown)
  const prefix = normalized.slice(0, normalized.length - body.length)
  const lines = body.split('\n')
  let changed = false
  for (const token of htmlBlocks.parse(body, {})) {
    if (token.type !== 'html_block' || !token.map) continue
    const i = token.map[0]
    const match = standaloneH1.exec(lines[i] ?? '')
    if (!match) continue
    const text = new DOMParser().parseFromString(`<h1>${match[2]}</h1>`, 'text/html')
      .body.textContent?.replace(/\s+/g, ' ').trim()
    if (!text) continue
    lines[i] = `${match[1]}# ${text.replace(/[\\`*_{}\[\]()#+.!|<>~-]/g, '\\$&')}`
    changed = true
  }
  return changed ? prefix + lines.join('\n') : markdown
}

interface LakeOptions { slug: string; signal?: AbortSignal }

function lakeCardData(card: Element, kind: string): Record<string, unknown> {
  if (card.childNodes.length) throw new Error(`该 Lake ${kind}卡片的嵌套内容尚未支持。`)
  const value = card.getAttribute('value') ?? ''
  if (!/^data:%7b/i.test(value)) throw new Error(`Lake ${kind}卡片数据不正确。`)
  try {
    const decoded: unknown = JSON.parse(decodeURIComponent(value.slice(5)))
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('invalid card')
    return decoded as Record<string, unknown>
  } catch { throw new Error(`Lake ${kind}卡片数据不正确。`) }
}

function lakeCodeBlock(card: Element): HTMLElement {
  const { mode, code } = lakeCardData(card, '代码')
  if (typeof mode !== 'string' || !/^[a-z0-9][a-z0-9_+.#-]{0,49}$/i.test(mode) || typeof code !== 'string') {
    throw new Error('Lake 代码卡片缺少有效语言或代码。')
  }
  const pre = card.ownerDocument.createElement('pre')
  const element = card.ownerDocument.createElement('code')
  if (mode !== 'plain') element.className = `language-${mode}`
  element.textContent = code
  pre.append(element)
  return pre
}

function lakeImageSource(card: Element): URL {
  if (card.getAttribute('name') !== 'image' || card.getAttribute('type') !== 'inline') {
    throw new Error('该 Lake 文件包含尚未支持的卡片，无法完整导入。')
  }
  const data = lakeCardData(card, '图片')
  if (data.crop !== undefined && (!Array.isArray(data.crop) ||
    data.crop.length !== 4 || data.crop.some((n,i) => n !== [0,0,1,1][i])) ||
    data.rotation !== undefined && data.rotation !== 0 ||
    data.style !== undefined && data.style !== 'none') {
    throw new Error('Lake 图片含暂不支持的裁剪或旋转，请先另存图片。')
  }
  const src = data.src
  if (typeof src !== 'string') throw new Error('Lake 图片卡片缺少有效地址。')
  let url: URL
  try { url = new URL(src) }
  catch { throw new Error('Lake 图片卡片地址不正确。') }
  if (url.protocol !== 'https:' || url.hostname !== 'cdn.nlark.com' || url.port || url.username || url.password ||
    !url.pathname.startsWith('/yuque/') || url.hash) {
    throw new Error('Lake 图片必须来自语雀 CDN 的 HTTPS 地址。')
  }
  return url
}

function lakeImageType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((b,i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 &&
    (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) return 'image/gif'
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0,4)) === 'RIFF' &&
    new TextDecoder().decode(bytes.subarray(8,12)) === 'WEBP') return 'image/webp'
  throw new Error('语雀图片不是有效的 PNG、JPEG、WebP 或 GIF 文件。')
}

function lakeImageDimensions(bytes: Uint8Array, type: string): [number, number] {
  if (type === 'image/png' && bytes.length >= 24 &&
    [73,72,68,82].every((b,i) => bytes[12+i] === b)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset)
    return [view.getUint32(16), view.getUint32(20)]
  }
  if (type === 'image/gif' && bytes.length >= 10) {
    return [bytes[6] | bytes[7] << 8, bytes[8] | bytes[9] << 8]
  }
  if (type === 'image/webp' && bytes.length >= 30) {
    const chunk = new TextDecoder().decode(bytes.subarray(12,16))
    if (chunk === 'VP8X') {
      return [1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
        1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16)]
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      return [1 + bytes[21] + ((bytes[22] & 0x3f) << 8),
        1 + (bytes[23] << 2) + ((bytes[22] & 0xc0) >> 6) + ((bytes[24] & 0x0f) << 10)]
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return [(bytes[26] | bytes[27] << 8) & 0x3fff, (bytes[28] | bytes[29] << 8) & 0x3fff]
    }
  }
  if (type === 'image/jpeg') {
    let i = 2
    while (i + 3 < bytes.length && i < 1024 * 1024) {
      if (bytes[i++] !== 0xff) break
      while (bytes[i] === 0xff) i++
      const marker = bytes[i++]
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd8) continue
      const length = bytes[i] << 8 | bytes[i+1]
      if (length < 2 || i + length > bytes.length) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
        if (length < 7) break
        return [bytes[i+5] << 8 | bytes[i+6], bytes[i+3] << 8 | bytes[i+4]]
      }
      i += length
    }
  }
  throw new Error('语雀图片缺少有效尺寸，请换一张图片。')
}

async function downloadLakeImage(url: URL, slug: string, remaining: number, signal?: AbortSignal) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal?.aborted) throw new Error('已取消导入。')
  signal?.addEventListener('abort', cancel, { once: true })
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; controller.abort() }, 20000)
  try {
    const response = await fetch(url.href, {
      mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal
    })
    if (!response.ok) throw new Error(`语雀图片下载失败（HTTP ${response.status}）。`)
    const length = Number(response.headers.get('content-length'))
    if (length > lakeImageLimit || length > remaining) throw new Error('语雀图片超过允许的下载大小。')
    const reader = response.body?.getReader()
    if (!reader) throw new Error('浏览器无法读取语雀图片数据。')
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > lakeImageLimit || size > remaining) throw new Error('语雀图片超过允许的下载大小。')
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const type = lakeImageType(bytes)
    const declared = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (declared && declared !== type && declared !== 'application/octet-stream') {
      throw new Error('语雀图片的实际格式与响应类型不一致。')
    }
    const [width, height] = lakeImageDimensions(bytes, type)
    if (!width || !height || width > lakeSideLimit || height > lakeSideLimit || width * height > lakePixelLimit) {
      throw new Error('语雀图片像素尺寸过大或不正确，请缩小后重新导入。')
    }
    let attachment: Attachment
    try { attachment = await prepare(new Blob([bytes], { type }), slug) }
    catch (cause) { throw new Error('语雀图片无法解码，请下载原图后重新尝试。', { cause }) }
    if (signal?.aborted || controller.signal.aborted) throw new Error('已取消导入。')
    return { attachment, size }
  } catch (error) {
    controller.abort()
    if (signal?.aborted) throw new Error('已取消导入。', { cause: error })
    if (timedOut) throw new Error('语雀图片下载超时，请重试。', { cause: error })
    if (error instanceof TypeError || error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('无法读取语雀图片，请检查网络或图片的跨域访问权限。', { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', cancel)
  }
}

async function lakeToMarkdown(raw: string, options?: LakeOptions) {
  const document = new DOMParser().parseFromString(raw, 'text/html')
  if (document.doctype?.name.toLowerCase() !== 'lake') throw new Error('Lake 文件格式不正确。')
  if (document.body.querySelector('img')) throw new Error('该 Lake 文件包含尚未支持的图片格式。')
  if (document.body.querySelector('svg,math,canvas,video,audio,iframe,object,embed')) {
    throw new Error('该 Lake 文件包含尚未支持的图形或嵌入内容。')
  }
  if ([...document.body.querySelectorAll('th,td')].some(cell =>
    (cell as HTMLTableCellElement).colSpan !== 1 || (cell as HTMLTableCellElement).rowSpan !== 1)) {
    throw new Error('该 Lake 文件包含尚未支持的合并单元格。')
  }
  if (document.body.querySelector('a[href^="#"]')) throw new Error('该 Lake 文件包含尚未支持的目录锚点链接。')
  const cards = [...document.body.querySelectorAll('card')]
  const images: { card: Element; url: URL }[] = []
  for (const card of cards) {
    if (card.getAttribute('name') === 'codeblock' && card.getAttribute('type') === 'inline') {
      card.replaceWith(lakeCodeBlock(card))
    } else images.push({ card, url: lakeImageSource(card) })
  }
  if (images.length > lakeCardLimit) throw new Error('Lake 图片数量过多，请拆分后导入。')
  if (images.length && !options?.slug) throw new Error('Lake 图片导入需要先创建本地草稿。')
  const attachments: Attachment[] = []
  const imported = new Map<string, Attachment>()
  let downloaded = 0
  for (const { card, url } of images) {
    let attachment = imported.get(url.href)
    if (!attachment) {
      const image = await downloadLakeImage(url, options!.slug, lakeTotalLimit - downloaded, options?.signal)
      downloaded += image.size
      attachment = image.attachment
      imported.set(url.href, attachment)
      attachments.push(attachment)
    }
    const img = document.createElement('img')
    img.setAttribute('src', `../${attachment.path}`)
    img.setAttribute('alt', '图片')
    card.replaceWith(img)
  }
  const body = await htmlToMarkdown(document.body.innerHTML, 'Lake', true)
  if (options?.signal?.aborted) throw new Error('已取消导入。')
  return { body, title: document.title.replace(/\s+/g, ' ').trim().slice(0,120), attachments }
}

export async function convertDocument(file: File, lake?: LakeOptions): Promise<ImportedDocument> {
  const format = /\.(md|txt|docx|lake)$/i.exec(file.name)?.[1]?.toLowerCase() as ImportFormat | undefined
  if (!format) throw new Error('请选择 .md、.txt、.docx 或 .lake 文档。')
  if (!file.size) throw new Error('文件为空，请选择包含正文的文档。')
  if (file.size > (format === 'docx' ? docxLimit : textLimit)) throw new Error('文件过大，请先压缩到允许的大小后再导入。')
  if (format !== 'docx') {
    let body: string
    try { body = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()) }
    catch { throw new Error('只能导入 UTF-8 编码的文本文件。') }
    if (!body.trim()) throw new Error('文件没有可导入的正文。')
    if (format === 'lake') return { format, ...await lakeToMarkdown(body, lake) }
    return { format, body: format === 'md' ? normalizeHeadings(body) : body }
  }

  const bytes = await file.arrayBuffer()
  if (bytes.byteLength < 4) throw new Error('DOCX 文件格式不正确；旧版 .doc 文件不能直接导入。')
  const signature = new Uint8Array(bytes, 0, 4)
  if (signature[0] !== 0x50 || signature[1] !== 0x4b || signature[2] !== 0x03 || signature[3] !== 0x04) {
    throw new Error('DOCX 文件格式不正确；旧版 .doc 文件不能直接导入。')
  }
  const { unzipSync } = await import('fflate')
  let files = 0, total = 0, hasDocument = false
  try {
    unzipSync(new Uint8Array(bytes), { filter: entry => {
      files++; total += entry.originalSize
      if (files > 512 || entry.originalSize > 16 * 1024 * 1024 ||
        (entry.name === 'word/document.xml' && entry.originalSize > 4 * 1024 * 1024) || total > 48 * 1024 * 1024) {
        throw new Error('DOCX 解压后过大，请精简文件后再导入。')
      }
      if (entry.name === 'word/document.xml') hasDocument = true
      return false
    } })
  } catch (e) {
    if (e instanceof Error && e.message.includes('解压后过大')) throw e
    throw new Error('DOCX 文件格式不正确；旧版 .doc 文件不能直接导入。', { cause: e })
  }
  if (!hasDocument) throw new Error('DOCX 文件中没有正文，请确认文件未损坏。')
  const mammoth = await import('mammoth')
  let html: string
  try {
    const result = await mammoth.convertToHtml({ arrayBuffer: bytes, buffer: bytes as unknown as Buffer }, {
      convertImage: mammoth.images.imgElement(async () => ({ src: '' }))
    })
    html = result.value
  } catch(e) { throw new Error('无法读取 DOCX 文件，请确认文件未损坏。',{cause:e}) }
  return { format, ...await wordToMarkdown(html) }
}

async function htmlToMarkdown(html: string, kind: 'DOCX' | 'Lake', images = false): Promise<string> {
  if (html.length > textLimit * 2) throw new Error('转换后的文档过大，请拆分后再导入。')
  const safe = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: images ? [...allowedTags, 'img'] : allowedTags,
    ALLOWED_ATTR: images ? ['href', 'src', 'alt', 'class', 'start'] : ['href']
  })
  const document = new DOMParser().parseFromString(safe, 'text/html')
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (!/^(?:https?:\/\/|mailto:|#)/i.test(anchor.getAttribute('href')?.trim() || '')) anchor.removeAttribute('href')
  }
  for (const img of document.querySelectorAll('img')) {
    if (!assetPath(img.getAttribute('src') ?? '')) throw new Error('Lake 图片未能转换为本地附件。')
    img.alt = '图片'
  }
  const { default: TurndownService } = await import('turndown')
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  converter.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      const rows = [...(node as HTMLTableElement).rows].map(row => [...row.cells].map(cell =>
        converter.turndown(cell.innerHTML).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim()))
      const columns = Math.max(0, ...rows.map(row => row.length))
      if (!columns) return '\n\n'
      const padded = rows.map(row => Array.from({ length: columns }, (_, i) => row[i] || ''))
      const hasHeader = (node as HTMLTableElement).rows[0]?.cells[0]?.tagName === 'TH'
      const header = hasHeader ? padded.shift()! : Array.from({ length: columns }, (_, i) => `列 ${i + 1}`)
      return `\n\n| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n${padded.map(row => `| ${row.join(' | ')} |`).join('\n')}\n\n`
    }
  })
  const body = converter.turndown(document.body.innerHTML).trim()
  if (!body) throw new Error(kind === 'DOCX' ? 'DOCX 文件没有可导入的文字。' : 'Lake 文件没有可导入的正文。')
  if (body.length > textLimit) throw new Error('转换后的文档过大，请拆分后再导入。')
  return body
}

export async function wordToMarkdown(html: string): Promise<{ body: string; warning?: string }> {
  const hasImages = /<img\b/i.test(html)
  const body = await htmlToMarkdown(html, 'DOCX')
  return { body, ...(hasImages && { warning: 'Word 中的图片未导入，请在编辑器中重新添加。' }) }
}
