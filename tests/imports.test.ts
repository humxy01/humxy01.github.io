// @vitest-environment jsdom
import { zipSync, strToU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { convertDocument, wordToMarkdown } from '../site/services/imports'
import { makeDraft } from '../site/services/drafts'
import { makeEntry } from '../site/shared/documents'

const asFile = (name: string, content: string | Uint8Array): File => {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  return { name, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer } as File
}

function docx(body: string) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(xml)
  })
}

const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`

describe('browser document import', () => {
  it('keeps Markdown and UTF-8 plain text, but rejects unknown formats and invalid encoding', async () => {
    expect(await convertDocument(asFile('note.md', '---\ntitle: A\n---\n# 记录'))).toMatchObject({ format: 'md', body: '---\ntitle: A\n---\n# 记录' })
    const recovered=makeDraft('note','---\ntitle: Archive\nslug: old\ndeleted: true\ndeletedAt: 2020-01-01T00:00:00.000Z\n---\n重新导入')
    expect(recovered.meta.deleted).toBe(false)
    expect(recovered.meta.deletedAt).toBeUndefined()
    expect(recovered.meta.slug).not.toBe('old')
    const legacy=makeDraft('note','---\ntype: walkthrough\ntitle: 带图代码笔记\ncategory: 工具\n---\n![图](../assets/2025/demo/example.svg)\n\n```bash\ngit status\n```')
    expect(legacy.meta).toMatchObject({type:'note',title:'带图代码笔记',category:'工具'})
    expect(legacy.body).toContain('git status')
    const plain=makeDraft('note','')
    expect(plain.meta).toMatchObject({title:'',category:'',tags:[]})
    expect(await convertDocument(asFile('note.txt', '原样导入'))).toMatchObject({ format: 'txt', body: '原样导入' })
    await expect(convertDocument(asFile('legacy.doc', 'text'))).rejects.toThrow(/md.*txt.*docx/)
    await expect(convertDocument(asFile('empty.txt', ''))).rejects.toThrow(/文件为空/)
    await expect(convertDocument(asFile('broken.txt', new Uint8Array([0xff])))).rejects.toThrow(/UTF-8/)
    await expect(convertDocument(asFile('large.txt', new Uint8Array(2*1024*1024+1)))).rejects.toThrow(/过大/)
    await expect(convertDocument(asFile('fake.docx', 'not a zip'))).rejects.toThrow(/格式不正确/)
    await expect(convertDocument(asFile('short.docx', 'x'))).rejects.toThrow(/格式不正确/)
  })

  it('keeps pin state when importing or editing an existing note', () => {
    const source='---\ntitle: 已置顶\npinned: true\n---\n正文'
    const entry=makeEntry('docs/pinned.md',source,'sha')
    expect(makeDraft('note',source,entry).meta.pinned).toBe(true)
    expect(makeDraft('note','---\ntitle: 已置顶\n---\n正文',entry).meta.pinned).toBe(true)
    expect(makeDraft('note',source).meta.pinned).toBe(true)
    expect(makeDraft('note','---\ntitle: 普通笔记\n---\n正文').meta.pinned).toBe(false)
  })

  it('converts Word text and basic structure without carrying executable HTML', async () => {
    const bytes = docx(paragraph('第一段') + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>' + paragraph('第二段'))
    const imported = await convertDocument(asFile('story.docx', bytes))
    expect(imported.format).toBe('docx')
    expect(imported.body).toContain('第一段')
    expect(imported.body).toContain('第二段')
    expect(imported.body).toContain('标题')
    expect(imported.body).not.toMatch(/<script|data:image|javascript:/i)
  })

  it('preserves rows and columns of Word tables as Markdown tables', async () => {
    const headed=await wordToMarkdown('<table><tr><th>项目</th><th>结果</th></tr><tr><td>命令</td><td>成功</td></tr></table>')
    expect(headed.body).toContain('| 项目 | 结果 |\n| --- | --- |\n| 命令 | 成功 |')
    const noHeader=await wordToMarkdown('<table><tr><td>第一行</td><td>A | B</td></tr><tr><td>第二行</td><td>内容</td></tr></table>')
    expect(noHeader.body).toContain('| 列 1 | 列 2 |\n| --- | --- |\n| 第一行 | A \\| B |\n| 第二行 | 内容 |')
    const row=(first: string, second: string) => `<w:tr><w:tc>${paragraph(first)}</w:tc><w:tc>${paragraph(second)}</w:tc></w:tr>`
    const actual=await convertDocument(asFile('table.docx',docx(`<w:tbl>${row('甲','一')}${row('乙','二')}</w:tbl>`)))
    expect(actual.body).toContain('| 甲 | 一 |\n| 乙 | 二 |')
  })

  it('filters active HTML, unsafe links and embedded Word images', async () => {
    const converted=await wordToMarkdown('<p>安全文字<img src="data:image/png;base64,AAA"></p><script>alert(1)</script><p><a href="javascript:alert(1)" onclick="alert(2)">危险链接</a></p>')
    expect(converted.body).toContain('安全文字')
    expect(converted.body).toContain('危险链接')
    expect(converted.body).not.toMatch(/data:image|javascript:|<img|<script|alert\(/i)
    expect(converted.warning).toMatch(/图片未导入/)
  })

  it('rejects malformed Word documents and does not create an empty draft', async () => {
    await expect(convertDocument(asFile('broken.docx', docx('')))).rejects.toThrow(/没有可导入的文字/)
    await expect(convertDocument(asFile('broken.docx', new Uint8Array([80,75,3,4,0])))).rejects.toThrow(/格式不正确/)
    await expect(convertDocument(asFile('huge.docx', new Uint8Array(8*1024*1024+1)))).rejects.toThrow(/过大/)
    const compressed=docx(paragraph('abcdefghijklmnopqrstuvwxyz '.repeat(160000)))
    await expect(convertDocument(asFile('compressed.docx', compressed))).rejects.toThrow(/解压后过大/)
  })
})
