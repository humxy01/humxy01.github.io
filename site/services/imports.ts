import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { parse } from '../shared/documents'

export type ImportFormat = 'md' | 'txt' | 'docx'
export interface ImportedDocument { format: ImportFormat; body: string; warning?: string }

const textLimit = 2 * 1024 * 1024
const docxLimit = 8 * 1024 * 1024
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

export async function convertDocument(file: File): Promise<ImportedDocument> {
  const format = /\.(md|txt|docx)$/i.exec(file.name)?.[1]?.toLowerCase() as ImportFormat | undefined
  if (!format) throw new Error('请选择 .md、.txt 或 .docx 文档。')
  if (!file.size) throw new Error('文件为空，请选择包含正文的文档。')
  if (file.size > (format === 'docx' ? docxLimit : textLimit)) throw new Error('文件过大，请先压缩到允许的大小后再导入。')
  if (format !== 'docx') {
    let body: string
    try { body = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()) }
    catch { throw new Error('只能导入 UTF-8 编码的文本文件。') }
    if (!body.trim()) throw new Error('文件没有可导入的正文。')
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

export async function wordToMarkdown(html: string): Promise<{ body: string; warning?: string }> {
  if (html.length > textLimit * 2) throw new Error('转换后的文档过大，请拆分后再导入。')
  const hasImages = /<img\b/i.test(html)
  const safe = DOMPurify.sanitize(html, { ALLOWED_TAGS: allowedTags, ALLOWED_ATTR: ['href'] })
  const document = new DOMParser().parseFromString(safe, 'text/html')
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (!/^(?:https?:\/\/|mailto:|#)/i.test(anchor.getAttribute('href')?.trim() || '')) anchor.removeAttribute('href')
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
  if (!body) throw new Error('DOCX 文件没有可导入的文字。')
  if (body.length > textLimit) throw new Error('转换后的文档过大，请拆分后再导入。')
  return { body, ...(hasImages && { warning: 'Word 中的图片未导入，请在编辑器中重新添加。' }) }
}
