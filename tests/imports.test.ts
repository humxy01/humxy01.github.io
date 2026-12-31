// @vitest-environment jsdom
import { zipSync, strToU8 } from 'fflate'
import MarkdownIt from 'markdown-it'
import { describe, expect, it, vi } from 'vitest'
import { convertDocument, wordToMarkdown } from '../site/services/imports'
import { makeDraft } from '../site/services/drafts'
import { firstH1, makeEntry } from '../site/shared/documents'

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
const lakeSource = 'https://cdn.nlark.com/yuque/0/2026/png/sample.png'
const lakeCard = (src = lakeSource, metadata: Record<string, unknown> = {}) => `<card type="inline" name="image" value="data:${encodeURIComponent(JSON.stringify({src,name:'image.png',status:'done',style:'none',rotation:0,crop:[0,0,1,1],...metadata}))}"></card>`
const lakeCodeCard = (code: string, mode = 'shell', metadata: Record<string, unknown> = {}) => `<card type="inline" name="codeblock" value="data:${encodeURIComponent(JSON.stringify({mode,code,autoWrap:false,name:'',search:'',...metadata}))}"></card>`
const lake = (body: string, title = 'lake测试正文') => `<!doctype lake><title>${title}</title><meta name="doc-version" content="1" />${body}`
const png = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1])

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

  it('turns a standalone imported HTML H1 into a real heading without enabling raw HTML', async () => {
    const source = '---\ntitle: 明确标题\nsummary: <h1>元数据</h1>\n---\n' +
      '<h1 id="TbcMh">安装指定版本的openclaw</h1>\n正文\n\n' +
      '```html\n<h1 id="code">代码示例</h1>\n```\n\n' +
      '    <h1>缩进代码</h1>\n\n\\<h1>字面标签</h1>\n\n' +
      '<pre>\n<h1 id="inside">嵌套原文</h1>\n</pre>\n\n' +
      '<h1 onclick="alert(1)">安全 &amp; 标题 *原样*</h1>\n\n' +
      '<h1><img src=x onerror=alert(1)>复杂标签</h1>'
    const { body } = await convertDocument(asFile('test.md', source))
    expect(body).toContain('summary: <h1>元数据</h1>')
    expect(body).toContain('# 安装指定版本的openclaw\n正文')
    expect(body).toContain('```html\n<h1 id="code">代码示例</h1>\n```')
    expect(body).toContain('    <h1>缩进代码</h1>')
    expect(body).toContain('\\<h1>字面标签</h1>')
    expect(body).toContain('<pre>\n<h1 id="inside">嵌套原文</h1>\n</pre>')
    expect(body).toContain('# 安全 & 标题 \\*原样\\*')
    expect(body).toContain('<h1><img src=x onerror=alert(1)>复杂标签</h1>')
    expect(firstH1(makeDraft('note', body).body)).toBe('安装指定版本的openclaw')
    expect(firstH1('## 二级标题\n\n```\n# 代码\n```\n\n# 真正标题')).toBe('真正标题')
    expect(firstH1('## 只有二级标题')).toBe('')
    expect((await convertDocument(asFile('plain.txt', '<h1>普通文字</h1>'))).body).toBe('<h1>普通文字</h1>')
  })

  it('imports the supplied Lake structure as ordered text, title and a local image attachment', async () => {
    const fetchImage = vi.fn(async () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:483,height:280,close() {}}))
    try {
      const source = lake(`<p data-lake-id="p"><span id="text">测试图片</span></p><p>${lakeCard()}</p>`)
      const imported = await convertDocument(asFile('测试.lake', source), {slug:'lake-demo'})
      expect(imported.format).toBe('lake')
      expect(imported.title).toBe('lake测试正文')
      expect(imported.body).toMatch(/^测试图片\s+!\[图片\]\(\.\.\/assets\/\d{4}\/lake-demo\/img-[\w-]+\.png\)$/)
      expect(imported.body).not.toMatch(/<card|data:|cdn\.nlark\.com|data-lake-id/i)
      expect(imported.attachments).toHaveLength(1)
      expect(imported.attachments![0].blob.size).toBe(png.length)
      expect(imported.attachments![0].path).toMatch(/^assets\/\d{4}\/lake-demo\/img-[\w-]+\.png$/)
      expect(fetchImage).toHaveBeenCalledWith(lakeSource, expect.objectContaining({mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'}))
    } finally { vi.unstubAllGlobals() }
  })

  it('preserves semantic Lake headings, drops executable HTML, and de-duplicates repeated images', async () => {
    const fetchImage = vi.fn(async () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:200,height:100,close() {}}))
    try {
      const source = lake(`<h1 onclick="alert(1)">安全 &amp; 标题</h1><p><a href="javascript:alert(1)">链接</a></p><script>alert(2)</script><p>${lakeCard()}</p><p>${lakeCard()}</p>`, '')
      const imported = await convertDocument(asFile('标题.lake', source), {slug:'lake-demo'})
      expect(imported.title).toBe('')
      expect(imported.body).toContain('# 安全 & 标题')
      expect(imported.body).toContain('链接')
      expect(imported.body).not.toMatch(/onclick|javascript:|alert\(|<script|<h1>/i)
      expect(imported.body?.match(/!\[图片\]/g)).toHaveLength(2)
      expect(imported.attachments).toHaveLength(1)
      expect(fetchImage).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it('preserves Lake code languages and ordered-list starting numbers', async () => {
    const result = await convertDocument(asFile('format.lake', lake('<pre><code class="language-ts">const n = 1</code></pre><ol start="4"><li>四</li><li>五</li></ol>')))
    expect(result.body).toMatch(/```ts\nconst n = 1\n```/)
    expect(result.body).toMatch(/4\. +四\n5\. +五/)
  })

  it('imports encoded Lake code cards as ordered, inert fenced blocks', async () => {
    const shell = 'printf "<code>&"\n```not a fence\n最后一行\n'
    const plain = '<script>alert(1)</script>\n'
    const source = lake(`<h1>代码目录</h1><p>前言</p><p>${lakeCodeCard(shell)}</p><p>分隔</p><p>${lakeCodeCard(plain, 'plain')}</p><p>${lakeCodeCard('Get-Date\n', 'powershell')}</p><p>结尾</p>`)
    const result = await convertDocument(asFile('目录.lake', source))
    const blocks = new MarkdownIt().parse(result.body, {}).filter(token => token.type === 'fence')
    expect(result.title).toBe('lake测试正文')
    expect(blocks.map(({info,content}) => [info,content])).toEqual([
      ['shell',shell],['',plain],['powershell','Get-Date\n']
    ])
    expect(result.body).toMatch(/^# 代码目录\s+前言/)
    expect(result.body!.indexOf('分隔')).toBeGreaterThan(result.body!.indexOf('最后一行'))
    expect(result.body!.indexOf('结尾')).toBeGreaterThan(result.body!.indexOf('Get-Date'))
    expect(result.body).not.toMatch(/<card|data:%7b|autoWrap/)
    expect(result.attachments).toEqual([])
  })

  it('imports code and image cards together in document order', async () => {
    const fetchImage = vi.fn(async () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:200,height:100,close() {}}))
    try {
      const source = lake(`<p>第一段</p><p>${lakeCodeCard('echo ready', 'shell')}</p><p>中间</p><p>${lakeCard()}</p><p>末段</p>`)
      const result = await convertDocument(asFile('mixed.lake', source), {slug:'lake-demo'})
      expect(result.body).toMatch(/```shell\necho ready\n```/)
      expect(result.body!.indexOf('第一段')).toBeLessThan(result.body!.indexOf('echo ready'))
      expect(result.body!.indexOf('echo ready')).toBeLessThan(result.body!.indexOf('中间'))
      expect(result.body!.indexOf('中间')).toBeLessThan(result.body!.indexOf('![图片]'))
      expect(result.body!.indexOf('![图片]')).toBeLessThan(result.body!.indexOf('末段'))
      expect(result.attachments).toHaveLength(1)
      expect(fetchImage).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it('downloads public HTTPS card and HTML image links once per URL', async () => {
    const fetchImage = vi.fn(async () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:1,height:1,close() {}}))
    try {
      const remote = 'https://images.example.org/pic.png?token=sample'
      const source = lake(`<p>前文</p><p>${lakeCard(remote + '#preview')}</p><p>${lakeCodeCard('echo ok')}</p><p><img src="${remote}" alt="截图"></p><p>后文</p>`)
      const result = await convertDocument(asFile('external.lake', source), {slug:'demo'})
      expect(result.body?.match(/!\[图片\]/g)).toHaveLength(2)
      expect(result.body).toMatch(/```shell\necho ok\n```/)
      expect(result.body!.indexOf('前文')).toBeLessThan(result.body!.indexOf('![图片]'))
      expect(result.body!.indexOf('echo ok')).toBeLessThan(result.body!.lastIndexOf('![图片]'))
      expect(result.body!.lastIndexOf('![图片]')).toBeLessThan(result.body!.indexOf('后文'))
      expect(result.body).not.toMatch(/images\.example\.org|token=sample|<img|<card/)
      expect(result.attachments).toHaveLength(1)
      expect(fetchImage).toHaveBeenCalledTimes(1)
      expect(fetchImage).toHaveBeenCalledWith(remote, expect.objectContaining({mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'}))
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps Lake code cards without a fixed count limit', async () => {
    const cards = Array.from({ length: 120 }, (_, i) => lakeCodeCard(`第 ${i + 1} 段`, 'plain'))
    const result = await convertDocument(asFile('long.lake', lake(cards.join(''))))
    const blocks = new MarkdownIt().parse(result.body, {}).filter(token => token.type === 'fence')
    expect(blocks).toHaveLength(120)
    expect(blocks[0].content).toBe('第 1 段\n')
    expect(blocks[119].content).toBe('第 120 段\n')
  })

  it('imports more than 20 unique Lake images totaling over 20 MiB', async () => {
    const largePng = new Uint8Array(1024 * 1024)
    largePng.set(png)
    const fetchImage = vi.fn(async () => new Response(largePng, { headers: { 'content-type': 'image/png' } }))
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:1,height:1,close() {}}))
    try {
      const cards = Array.from({length:21}, (_,i) => lakeCard(`https://images.example.org/photo-${i}.png`))
      const progress: [number,number][] = []
      const result = await convertDocument(asFile('many-images.lake', lake(cards.join(''))),
        {slug:'demo',onProgress:(done,total) => progress.push([done,total])})
      expect(result.body?.match(/!\[图片\]/g)).toHaveLength(21)
      expect(result.attachments).toHaveLength(21)
      expect(result.attachments!.reduce((sum,item) => sum + item.blob.size,0)).toBe(21 * 1024 * 1024)
      expect(fetchImage).toHaveBeenCalledTimes(21)
      expect(progress).toEqual(Array.from({length:22}, (_,i) => [i,21]))
    } finally { vi.unstubAllGlobals() }
  })

  it('rejects invalid Lake code cards without producing partial text', async () => {
    await expect(convertDocument(asFile('nested.lake', lake(lakeCodeCard('x').replace('</card>', '<span>extra</span></card>'))))).rejects.toThrow(/代码卡片的嵌套内容/)
    await expect(convertDocument(asFile('bad.lake', lake('<card type="inline" name="codeblock" value="data:%7Bbroken"></card>')))).rejects.toThrow(/代码卡片数据不正确/)
    await expect(convertDocument(asFile('mode.lake', lake(lakeCodeCard('x', 'ts`<script>'))))).rejects.toThrow(/缺少有效语言/)
    await expect(convertDocument(asFile('code.lake', lake(lakeCodeCard('x', 'shell', {code:42}))))).rejects.toThrow(/缺少有效语言或代码/)
    await expect(convertDocument(asFile('type.lake', lake(lakeCodeCard('x').replace('type="inline"', 'type="block"'))))).rejects.toThrow(/尚未支持的卡片/)
  })

  it('identifies the failing codeblock and unknown card in document order', async () => {
    const fetchImage = vi.fn()
    vi.stubGlobal('fetch', fetchImage)
    try {
      const source = lake(`<p>${lakeCodeCard('正常')}</p><p>${lakeCard()}</p><p>${lakeCodeCard('坏代码', 'shell', {code:42})}</p><p>${lakeCodeCard('结束')}</p>`)
      await expect(convertDocument(asFile('bad-code.lake', source), {slug:'demo'}))
        .rejects.toThrow('Lake 第 2 个代码块（共 3 个）导入失败：Lake 代码卡片缺少有效语言或代码。')
      const wrongType = lake(`${lakeCodeCard('一')}${lakeCodeCard('二').replace('type="inline"', 'type="block"')}${lakeCodeCard('三')}`)
      await expect(convertDocument(asFile('code-type.lake', wrongType)))
        .rejects.toThrow('Lake 第 2 个代码块（共 3 个）导入失败：该 Lake 文件包含尚未支持的卡片')
      const unknown = lake(`${lakeCodeCard('一')}${lakeCard()}<card name="video" type="inline"></card>`)
      await expect(convertDocument(asFile('unknown-card.lake', unknown), {slug:'demo'}))
        .rejects.toThrow('Lake 第 3 张卡片（共 3 张）导入失败：该 Lake 文件包含尚未支持的卡片')
      expect(fetchImage).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('validates every image link and unsupported display effect before any download', async () => {
    const fetchImage = vi.fn()
    vi.stubGlobal('fetch', fetchImage)
    try {
      for (const src of ['http://images.example.org/pic.png', 'https://localhost/pic.png',
        'https://127.0.0.1/pic.png', 'https://10.0.0.1/pic.png', 'https://images.example.org:8443/pic.png',
        'https://name:secret@images.example.org/pic.png', 'data:image/png;base64,x', '../pic.png']) {
        const source = lake(`${lakeCard('https://images.example.org/valid.png')}${lakeCard(src)}`)
        await expect(convertDocument(asFile('unsafe.lake', source), {slug:'demo'})).rejects.toThrow(/HTTPS|绝对地址/)
      }
      await expect(convertDocument(asFile('unknown.lake', lake(`${lakeCard()}<card name="video" type="inline"></card>`)), {slug:'demo'})).rejects.toThrow(/尚未支持的卡片/)
      for (const html of [
        '<img src="https://images.example.org/a.png" srcset="https://images.example.org/b.png 2x">',
        '<img src="https://images.example.org/a.png" style="object-fit:cover">',
        '<picture><img src="https://images.example.org/a.png"></picture>'
      ]) {
        await expect(convertDocument(asFile('effect.lake', lake(html)), {slug:'demo'})).rejects.toThrow(/图形或嵌入内容|多源或裁剪图片/)
      }
      expect(fetchImage).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('identifies invalid image cards and HTML images without exposing signed URLs', async () => {
    const fetchImage = vi.fn()
    vi.stubGlobal('fetch', fetchImage)
    try {
      const signed = 'https://images.example.org/pic.png?sign=keep-private'
      const invalidHtml = lake(`${lakeCodeCard('先转换代码')}${lakeCard(signed)}<img src="${signed}" style="object-fit:cover">${lakeCard(signed)}`)
      await expect(convertDocument(asFile('html-image.lake', invalidHtml), {slug:'demo'}))
        .rejects.toThrow('Lake 第 2 张图片（共 3 张）导入失败：该 Lake 文件包含尚未支持的多源或裁剪图片。')
      const invalidCard = lake(`<img src="${signed}">${lakeCodeCard('中间')}${lakeCard(signed)}${lakeCard('https://name:secret@images.example.org/pic.png?sign=keep-private')}`)
      const failure = await convertDocument(asFile('image-card.lake', invalidCard), {slug:'demo'}).catch(cause => cause as Error)
      if (!(failure instanceof Error)) throw new Error('Expected the image card to fail')
      expect(failure.message).toContain('Lake 第 3 张图片（共 3 张）导入失败：Lake 图片链接必须为不含凭据的公网 HTTPS 地址。')
      expect(failure.message).not.toContain('keep-private')
      expect(failure.message).not.toContain('name:secret')
      expect(fetchImage).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('rejects unknown Lake syntax and unsafe image sources instead of silently losing cards', async () => {
    await expect(convertDocument(asFile('wrong.lake', '<p>普通 HTML</p>'))).rejects.toThrow(/Lake 文件格式/)
    await expect(convertDocument(asFile('empty.lake', lake('')))).rejects.toThrow(/没有可导入的正文/)
    await expect(convertDocument(asFile('card.lake', lake('<card name="video" type="inline"></card>')))).rejects.toThrow(/尚未支持的卡片/)
    await expect(convertDocument(asFile('nested.lake', lake(lakeCard().replace('</card>','<span>额外内容</span></card>'))))).rejects.toThrow(/嵌套内容尚未支持/)
    await expect(convertDocument(asFile('selfclosing.lake', lake(`<p>${lakeCard().replace('></card>', '/>')}正文不能丢失</p>`)), {slug:'demo'})).rejects.toThrow(/嵌套内容尚未支持/)
    await expect(convertDocument(asFile('crop.lake', lake(lakeCard(lakeSource, {crop:[0.2,0,1,1]}))), {slug:'demo'})).rejects.toThrow(/裁剪或旋转/)
    await expect(convertDocument(asFile('rotate.lake', lake(lakeCard(lakeSource, {rotation:90}))), {slug:'demo'})).rejects.toThrow(/裁剪或旋转/)
    await expect(convertDocument(asFile('style.lake', lake(lakeCard(lakeSource, {style:'custom'}))), {slug:'demo'})).rejects.toThrow(/裁剪或旋转/)
    await expect(convertDocument(asFile('svg.lake', lake('<p>文字<svg><circle cx="4" cy="4" r="3"/></svg></p>')))).rejects.toThrow(/图形或嵌入内容/)
    await expect(convertDocument(asFile('table.lake', lake('<table><tr><td rowspan="2">甲</td><td>乙</td></tr><tr><td>丙</td></tr></table>')))).rejects.toThrow(/合并单元格/)
    await expect(convertDocument(asFile('link.lake', lake('<p><a href="#section">跳到下文</a></p>')))).rejects.toThrow(/目录锚点链接/)
    await expect(convertDocument(asFile('bad.lake', lake('<card name="image" type="inline" value="data:%7Bbroken"></card>')))).rejects.toThrow(/卡片数据不正确/)
    await expect(convertDocument(asFile('html.lake', lake('<img src="https://images.example.org/pic.png">')))).rejects.toThrow(/本地草稿/)
    await expect(convertDocument(asFile('port.lake', lake(`<p>${lakeCard('https://cdn.nlark.com:8443/yuque/a.png')}</p>`)), {slug:'demo'})).rejects.toThrow(/公网 HTTPS/)
    await expect(convertDocument(asFile('credentials.lake', lake(`<p>${lakeCard('https://name:secret@cdn.nlark.com/yuque/a.png')}</p>`)), {slug:'demo'})).rejects.toThrow(/公网 HTTPS/)
    await expect(convertDocument(asFile('plain.lake', lake(`<p>${lakeCard()}</p>`)))).rejects.toThrow(/本地草稿/)
    await expect(convertDocument(asFile('broken.lake', new Uint8Array([0xff])))).rejects.toThrow(/UTF-8/)
    await expect(convertDocument(asFile('large.lake', new Uint8Array(2*1024*1024+1)))).rejects.toThrow(/过大/)
  })

  it('identifies the first failing occurrence after repeated images and keeps progress by unique URL', async () => {
    const repeated = 'https://images.example.org/same.png?sign=do-not-show'
    const failed = 'https://images.example.org/blocked.png?sign=also-private'
    const fetchImage = vi.fn(async (url: string) => {
      if (url === repeated) return new Response(png, {headers:{'content-type':'image/png'}})
      throw new TypeError('Failed to fetch ' + url)
    })
    vi.stubGlobal('fetch', fetchImage)
    vi.stubGlobal('createImageBitmap', async () => ({width:1,height:1,close() {}}))
    try {
      const document = lake(`${lakeCard(repeated)}${lakeCodeCard('中间')}<img src="${repeated}">${lakeCard(failed)}`)
      const progress: [number,number][] = []
      const failure = await convertDocument(asFile('later-cors.lake', document),
        {slug:'demo',onProgress:(done,total) => progress.push([done,total])}).catch(cause => cause as Error)
      if (!(failure instanceof Error)) throw new Error('Expected the last image to fail')
      expect(failure.message).toContain('Lake 第 3 张图片（共 3 张）导入失败：无法读取图片')
      expect(failure.message).toContain('CORS')
      expect(failure.message).not.toContain('also-private')
      expect(failure.message).not.toContain('Failed to fetch')
      expect(fetchImage.mock.calls.map(([url]) => url)).toEqual([repeated, failed])
      expect(progress).toEqual([[0,2],[1,2]])
      vi.stubGlobal('fetch', async (url: string) => new Response(url === repeated ? png : '', {status:url === repeated ? 200 : 503}))
      await expect(convertDocument(asFile('later-http.lake', document), {slug:'demo'}))
        .rejects.toThrow('Lake 第 3 张图片（共 3 张）导入失败：图片下载失败（HTTP 503）。')
    } finally { vi.unstubAllGlobals() }
  })

  it('rejects failed, oversized and falsely typed Lake image responses', async () => {
    vi.stubGlobal('createImageBitmap', async () => ({width:10,height:10,close() {}}))
    const file = asFile('image.lake', lake(`<p>${lakeCard()}</p>`))
    try {
      vi.stubGlobal('fetch', async () => { throw new TypeError('CORS blocked') })
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/跨域/)
      vi.stubGlobal('fetch', async () => new Response(new Uint8Array(5*1024*1024+1)))
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/超过允许的下载大小/)
      vi.stubGlobal('fetch', async () => new Response(png, { headers: { 'content-type': 'text/html' } }))
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/实际格式与响应类型不一致/)
      vi.stubGlobal('fetch', async () => new Response(new Uint8Array([60,104,116,109,108]), { headers: { 'content-type': 'image/png' } }))
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/不是有效的 PNG/)
      const huge = png.slice()
      huge.set([0,0,32,1], 16)
      vi.stubGlobal('fetch', async () => new Response(huge, { headers: { 'content-type': 'image/png' } }))
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/像素尺寸过大/)
      vi.stubGlobal('fetch', async () => new Response(png.subarray(0,16), { headers: { 'content-type': 'image/png' } }))
      await expect(convertDocument(file, {slug:'demo'})).rejects.toThrow(/缺少有效尺寸/)
    } finally { vi.unstubAllGlobals() }
  })

  it('cancels a pending Lake image request', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', (_url: string, {signal}: RequestInit) => new Promise((_resolve,reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    try {
      const pending = convertDocument(asFile('image.lake', lake(`<p>${lakeCard()}</p>`)), {slug:'demo',signal:controller.signal})
      await new Promise(resolve => setTimeout(resolve, 0))
      controller.abort()
      await expect(pending).rejects.toThrow(/^已取消导入。$/)
    } finally { vi.unstubAllGlobals() }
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
    expect(imported.body).toContain('# 标题')
    expect(firstH1(imported.body)).toBe('标题')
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
