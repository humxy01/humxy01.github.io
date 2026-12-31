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

interface LakeOptions { slug: string; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }

class LakeImportError extends Error {}

function lakeItemError(kind: '图片' | '代码块' | '卡片', index: number, total: number, cause: unknown): Error {
  if (cause instanceof LakeImportError && cause.message === '已取消导入。') return cause
  const unit = kind === '代码块' ? '个' : '张'
  const reason = cause instanceof LakeImportError ? cause.message : '处理失败，请检查文件或重试。'
  return new Error(`Lake 第 ${index} ${unit}${kind}（共 ${total} ${unit}）导入失败：${reason}`, { cause })
}

function lakeCardData(card: Element, kind: string): Record<string, unknown> {
  if (card.childNodes.length) throw new LakeImportError(`该 Lake ${kind}卡片的嵌套内容尚未支持。`)
  const value = card.getAttribute('value') ?? ''
  if (!/^data:%7b/i.test(value)) throw new LakeImportError(`Lake ${kind}卡片数据不正确。`)
  try {
    const decoded: unknown = JSON.parse(decodeURIComponent(value.slice(5)))
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('invalid card')
    return decoded as Record<string, unknown>
  } catch { throw new LakeImportError(`Lake ${kind}卡片数据不正确。`) }
}

function lakeCodeBlock(card: Element): HTMLElement {
  const { mode, code } = lakeCardData(card, '代码')
  if (typeof mode !== 'string' || !/^[a-z0-9][a-z0-9_+.#-]{0,49}$/i.test(mode) || typeof code !== 'string') {
    throw new LakeImportError('Lake 代码卡片缺少有效语言或代码。')
  }
  const pre = card.ownerDocument.createElement('pre')
  const element = card.ownerDocument.createElement('code')
  if (mode !== 'plain') element.className = `language-${mode}`
  element.textContent = code
  pre.append(element)
  return pre
}

function lakeImageURL(src: string): URL {
  let url: URL
  try { url = new URL(src) }
  catch { throw new LakeImportError('Lake 图片链接不是有效的绝对地址。') }
  if (url.protocol === 'http:') throw new LakeImportError('Lake 图片使用 HTTP 链接；HTTPS 站点无法安全下载，请换 HTTPS 图片地址。')
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const parts = host.split('.')
  const ip = parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part))
  const [first, second, third] = ip ? parts.map(Number) : [0,0,0]
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !host.includes('.') ||
    host.startsWith('[') || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host) ||
    host.endsWith('.home.arpa') || ip && (first === 0 || first === 10 || first === 127 || first >= 224 ||
      first === 100 && second >= 64 && second <= 127 || first === 169 && second === 254 ||
      first === 172 && second >= 16 && second <= 31 || first === 192 && (second === 0 || second === 168) ||
      first === 198 && second >= 18 && second <= 19 || first === 192 && second === 0 && third === 2 ||
      first === 198 && second === 51 && third === 100 || first === 203 && second === 0 && third === 113)) {
    throw new LakeImportError('Lake 图片链接必须为不含凭据的公网 HTTPS 地址。')
  }
  url.hash = ''
  return url
}

function lakeImageSource(card: Element): URL {
  if (card.getAttribute('name') !== 'image' || card.getAttribute('type') !== 'inline') {
    throw new LakeImportError('该 Lake 文件包含尚未支持的卡片，无法完整导入。')
  }
  const data = lakeCardData(card, '图片')
  if (data.crop !== undefined && (!Array.isArray(data.crop) ||
    data.crop.length !== 4 || data.crop.some((n,i) => n !== [0,0,1,1][i])) ||
    data.rotation !== undefined && data.rotation !== 0 ||
    data.style !== undefined && data.style !== 'none') {
    throw new LakeImportError('Lake 图片含暂不支持的裁剪或旋转，请先另存图片。')
  }
  if (typeof data.src !== 'string') throw new LakeImportError('Lake 图片卡片缺少有效地址。')
  return lakeImageURL(data.src)
}

function lakeImageType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((b,i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 &&
    (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) return 'image/gif'
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0,4)) === 'RIFF' &&
    new TextDecoder().decode(bytes.subarray(8,12)) === 'WEBP') return 'image/webp'
  throw new LakeImportError('图片不是有效的 PNG、JPEG、WebP 或 GIF 文件。')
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
  throw new LakeImportError('图片缺少有效尺寸，请换一张图片。')
}

async function downloadLakeImage(url: URL, slug: string, signal?: AbortSignal) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal?.aborted) throw new LakeImportError('已取消导入。')
  signal?.addEventListener('abort', cancel, { once: true })
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; controller.abort() }, 20000)
  try {
    const response = await fetch(url.href, {
      mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal
    })
    if (!response.ok) throw new LakeImportError(`图片下载失败（HTTP ${response.status}）。`)
    const length = Number(response.headers.get('content-length'))
    if (length > lakeImageLimit) throw new LakeImportError('图片超过允许的下载大小。')
    const reader = response.body?.getReader()
    if (!reader) throw new LakeImportError('浏览器无法读取图片数据。')
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > lakeImageLimit) throw new LakeImportError('图片超过允许的下载大小。')
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const type = lakeImageType(bytes)
    const declared = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (declared && declared !== type && declared !== 'application/octet-stream') {
      throw new LakeImportError('图片的实际格式与响应类型不一致。')
    }
    const [width, height] = lakeImageDimensions(bytes, type)
    if (!width || !height || width > lakeSideLimit || height > lakeSideLimit || width * height > lakePixelLimit) {
      throw new LakeImportError('图片像素尺寸过大或不正确，请缩小后重新导入。')
    }
    let attachment: Attachment
    try { attachment = await prepare(new Blob([bytes], { type }), slug) }
    catch (cause) { throw new LakeImportError('图片无法解码，请下载原图后重新尝试。', { cause }) }
    if (signal?.aborted || controller.signal.aborted) throw new LakeImportError('已取消导入。')
    return attachment
  } catch (error) {
    controller.abort()
    if (signal?.aborted) throw new LakeImportError('已取消导入。', { cause: error })
    if (timedOut) throw new LakeImportError('图片下载超时，请重试。', { cause: error })
    if (error instanceof TypeError || error instanceof DOMException && error.name === 'AbortError') {
      throw new LakeImportError('无法读取图片，请检查网络和图片站点的跨域（CORS）权限；也可下载原图后手动添加。', { cause: error })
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
  if (document.body.querySelector('picture,source,svg,math,canvas,video,audio,iframe,object,embed')) {
    throw new Error('该 Lake 文件包含尚未支持的图形或嵌入内容。')
  }
  if ([...document.body.querySelectorAll('th,td')].some(cell =>
    (cell as HTMLTableCellElement).colSpan !== 1 || (cell as HTMLTableCellElement).rowSpan !== 1)) {
    throw new Error('该 Lake 文件包含尚未支持的合并单元格。')
  }
  if (document.body.querySelector('a[href^="#"]')) throw new Error('该 Lake 文件包含尚未支持的目录锚点链接。')
  const elements = [...document.body.querySelectorAll('card,img')]
  const isCard = (element: Element) => element.tagName.toLowerCase() === 'card'
  const imageTotal = elements.filter(element => !isCard(element) || element.getAttribute('name') === 'image').length
  const codeTotal = elements.filter(element => isCard(element) && element.getAttribute('name') === 'codeblock').length
  const cardTotal = elements.filter(isCard).length
  const images: { element: Element; url: URL; index: number }[] = []
  let imageIndex = 0, codeIndex = 0, cardIndex = 0
  for (const element of elements) {
    if (isCard(element)) cardIndex++
    if (!isCard(element) || element.getAttribute('name') === 'image') {
      imageIndex++
      try {
        let url: URL
        if (!isCard(element)) {
          if (element.hasAttribute('srcset') || element.hasAttribute('sizes') || element.getAttribute('style')?.trim()) {
            throw new LakeImportError('该 Lake 文件包含尚未支持的多源或裁剪图片。')
          }
          url = lakeImageURL(element.getAttribute('src') ?? '')
        } else url = lakeImageSource(element)
        images.push({ element, url, index: imageIndex })
      } catch (error) { throw lakeItemError('图片', imageIndex, imageTotal, error) }
    } else if (element.getAttribute('name') === 'codeblock') {
      codeIndex++
      try {
        if (element.getAttribute('type') !== 'inline') {
          throw new LakeImportError('该 Lake 文件包含尚未支持的卡片，无法完整导入。')
        }
        element.replaceWith(lakeCodeBlock(element))
      } catch (error) { throw lakeItemError('代码块', codeIndex, codeTotal, error) }
    } else {
      throw lakeItemError('卡片', cardIndex, cardTotal, new LakeImportError('该 Lake 文件包含尚未支持的卡片，无法完整导入。'))
    }
  }
  if (images.length && !options?.slug) throw new Error('Lake 图片导入需要先创建本地草稿。')
  const attachments: Attachment[] = []
  const imported = new Map<string, Attachment>()
  const total = new Set(images.map(image => image.url.href)).size
  if (total) options?.onProgress?.(0, total)
  for (const { element, url, index } of images) {
    if (options?.signal?.aborted) throw new LakeImportError('已取消导入。')
    let attachment = imported.get(url.href)
    if (!attachment) {
      try { attachment = await downloadLakeImage(url, options!.slug, options?.signal) }
      catch (error) { throw lakeItemError('图片', index, imageTotal, error) }
      imported.set(url.href, attachment)
      attachments.push(attachment)
      options?.onProgress?.(imported.size, total)
    }
    const img = document.createElement('img')
    img.setAttribute('src', `../${attachment.path}`)
    img.setAttribute('alt', '图片')
    element.replaceWith(img)
  }
  const body = await htmlToMarkdown(document.body.innerHTML, 'Lake', true)
  if (options?.signal?.aborted) throw new LakeImportError('已取消导入。')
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
  if (new TextEncoder().encode(body).byteLength > textLimit) throw new Error('转换后的文档过大，请拆分后再导入。')
  return body
}

export async function wordToMarkdown(html: string): Promise<{ body: string; warning?: string }> {
  const hasImages = /<img\b/i.test(html)
  const body = await htmlToMarkdown(html, 'DOCX')
  return { body, ...(hasImages && { warning: 'Word 中的图片未导入，请在编辑器中重新添加。' }) }
}
