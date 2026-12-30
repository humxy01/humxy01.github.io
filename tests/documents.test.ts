import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assetPath, cleanHeadingFont, cleanLegacyPreview, imagePaths, makeEntry, parse, patchPinnedMarkdown, serialize } from '../site/shared/documents'
import type { Meta, Snapshot } from '../site/types'

const meta: Meta = {
  slug: 'intro', title: 'Git: #1', type: 'note', summary: '陈旧的摘要', category: '常用', tags: ['Git'],
  created: '2026-02-03', updated: '2026-02-04', deleted: false
}
const image = '../assets/2026/example/img-notebook.svg'
const archivedPaths = [
  'trash/intro--00000000-0000-4000-8000-000000000001.md',
  'trash/intro--00000000-0000-4000-8000-000000000002.md',
]

describe('documents', () => {
  it('round-trips YAML strings and preserves body separators', () => {
    const body = '正文\n\n---\n\n第二段\n'
    const markdown = serialize(meta, body).replace(/\n/g, '\r\n')
    expect(parse(markdown)).toEqual({ meta, body })
    expect(parse(body)).toEqual({ meta: {}, body })
    expect(() => parse('---\ntitle: !!js/regexp /x/\n---\n')).toThrow()
    expect(() => parse('---\ntitle: unclosed')).toThrow()
  })

  it('patches only pinned metadata without changing unknown YAML, dates, or body bytes', () => {
    const original = '---\r\ntitle: 旧笔记\r\nupdated: 2025-01-01\r\nextra: keep me # 原样保留\r\n---\r\n正文\r\n\r\n---\r\n'
    const pinned = patchPinnedMarkdown(original, true)
    expect(pinned).toBe(original.replace('---\r\n正文', 'pinned: true\r\n---\r\n正文'))
    expect(makeEntry('docs/old.md', original, 'old').pinned).toBe(false)
    expect(makeEntry('docs/old.md', pinned, 'new')).toMatchObject({ pinned: true, updated: '2025-01-01' })
    expect(patchPinnedMarkdown(pinned, false)).toBe(pinned.replace('pinned: true', 'pinned: false'))
    expect(patchPinnedMarkdown('正文\n', true)).toBe('---\npinned: true\n---\n正文\n')
    const commented = '---\npinned: false # 用户备注\nextra: keep\n---\n正文'
    expect(patchPinnedMarkdown(commented, true)).toBe(commented.replace('pinned: false', 'pinned: true'))
    expect(parse(serialize({ ...meta, pinned: true }, '正文')).meta.pinned).toBe(true)
    expect(() => parse('---\npinned: yes\n---\n正文')).toThrow(/pinned 必须是布尔值/)
    expect(() => patchPinnedMarkdown('---\n"pinned": true\n---\n正文', false)).toThrow(/无法安全修改/)
  })

  it('accepts legacy types as notes without imposing essay-specific fields', () => {
    for (const type of ['essay','walkthrough']) for (const fields of ['tags: [分类]', 'summary: 简介\ntags: [" "]']) {
      const source = `---\ntype: ${type}\n${fields}\n---\n正文`
      expect(parse(source).meta.type).toBe('note')
      expect(makeEntry('docs/legacy.md', source, 'abc')).toMatchObject({type:'note',searchText:'正文'})
    }
    expect(() => parse('---\ntype: unknown\n---\n正文')).toThrow(/未知的文档类型/)
  })

  it('recomputes note summaries on edit without indexing YAML as body text', () => {
    const body = '用 **Git** 查状态\n\n```Bash\ngit status\n```\n\n后记'
    expect(makeEntry('docs/intro.md', serialize(meta, body), 'abc').summary).toBe(meta.summary)
    const entry = makeEntry('docs/renamed.md', serialize({ ...meta, summary: '' }, body), 'abc')
    expect(entry).toMatchObject({ slug: 'renamed', contentSha: 'abc', language: 'bash', summary: '用 Git 查状态', wordCount: 9 })
    expect(entry.searchText).toContain('git status')
    expect(entry.searchText).not.toContain(meta.summary)
    expect(serialize(entry, body)).not.toContain('contentSha')
  })

  it('derives a clean card preview before truncation without changing summary or search text', () => {
    const url = 'http://example.org/centos'
    const rows = Array.from({ length: 8 }, (_, index) =>
      `- <!-- 这是一个链接，标题为：第${index}篇 --> [第${index}篇](https://example.org/${index})`)
    const body = ['目录', '', ...rows, '', `<!-- 这是一个链接，标题为：${url} --> ${url}`].join(String.fromCharCode(10))
    const entry = makeEntry('docs/links.md', body, 'abc')
    expect(entry.summary).toContain('<!-- 这是一个链接，标题为：')
    expect(entry.searchText).toContain(`<!-- 这是一个链接，标题为：${url} --> ${url}`)
    expect(entry.preview).toContain('目录 第0篇 第1篇')
    expect(entry.preview).not.toContain('<!--')
    expect(entry.preview).toContain(url)
    expect(Array.from(entry.preview ?? '').length).toBeLessThanOrEqual(120)
    expect(serialize(entry, body)).not.toContain('preview:')
  })

  it('does not clean code, mismatched links, or explicit summaries for card previews', () => {
    const body = ['`<!-- 这是一个链接，标题为：示例 --> 示例`', '',
      '<!-- 这是一个链接，标题为：错误 --> [正确](https://example.org)'].join(String.fromCharCode(10))
    const entry = makeEntry('docs/code.md', body, 'abc')
    expect(entry.preview ?? entry.summary).toContain('<!-- 这是一个链接，标题为：示例 --> 示例')
    expect(entry.preview ?? entry.summary).toContain('<!-- 这是一个链接，标题为：错误 --> 正确')
    const explicit = makeEntry('docs/code.md', serialize(meta, body), 'abc')
    expect(explicit.summary).toBe(meta.summary)
    expect(explicit.preview).toBeUndefined()
    const truncated = ('摘要 '.repeat(36) + '<!-- 这是一个链接，标题为：').slice(0, 120)
    expect(cleanLegacyPreview(truncated, true)).toBe('摘要 '.repeat(36).trimEnd() + '…')
    expect(cleanLegacyPreview('前缀 <!-- 这是一个链接，标题为：《教程》 --> 《教程》 --> 《教程》')).toBe('前缀 《教程》')
    expect(cleanLegacyPreview('前缀 <!-- 这是一个链接，标题为：《甲》 --> 《乙》')).toContain('这是一个链接，标题为')
  })

  it('cleans only paired presentational font wrappers in derived titles, not code or source text', () => {
    const font = '<font style="color:rgb(24, 24, 24);">'
    const body = [`# ${font}Cannot allocate memory</font>`, '',
      `正文 ${font}保留</font>`, '', `## \`${font}代码标题</font>\``,
      '', '```text', `${font}代码块</font>`, '```'].join(String.fromCharCode(10))
    const entry = makeEntry('docs/font.md', body, 'abc')
    expect(entry.title).toBe('Cannot allocate memory')
    expect(entry.summary).toContain(`${font}保留</font>`)
    expect(entry.searchText).toContain(`${font}Cannot allocate memory</font>`)
    expect(entry.searchText).toContain(`${font}代码块</font>`)
    expect(parse(body).body).toBe(body)
    expect(makeEntry('docs/code.md', `# \`${font}字面内容</font>\``, 'abc').title).toBe(`${font}字面内容</font>`)
    expect(makeEntry('docs/mixed.md', `# ${font}可读</font> 与 \`${font}代码</font>\``, 'abc').title)
      .toBe(`可读 与 ${font}代码</font>`)
    expect(makeEntry('docs/explicit.md', serialize({ ...meta, title: `${font}手写标题</font>` }, body), 'abc').title)
      .toBe(`${font}手写标题</font>`)
    expect(cleanHeadingFont('<font onclick="bad()">文字</font>')).toBe('<font onclick="bad()">文字</font>')
    expect(cleanHeadingFont('<font style="color:red;">未闭合')).toBe('<font style="color:red;">未闭合')
    expect(cleanHeadingFont('<font style="color:red;">普通</font>')).toBe('普通')
  })

  it('normalizes and deduplicates inline and reference images in order', () => {
    const body = `![界面](${image} "图注")\n![再次][same]\n![第二张](../assets/2026/demo/two.png)\n\n[same]: ${image}`
    expect(imagePaths(body)).toEqual(['assets/2026/example/img-notebook.svg', 'assets/2026/demo/two.png'])
    expect(makeEntry('docs/demo.md', body, 'abc')).toMatchObject({ cover: assetPath(image), imageCount: 2 })
    expect(imagePaths('`![示例](x.png)`')).toEqual([])
  })

  it('indexes duplicate archived slugs by path and keeps legacy soft deletions in docs/', () => {
    const body = `![封面](${image})\n[原文](../docs/intro.md)\n`
    const archived = archivedPaths.map(path => makeEntry(path, serialize(meta, body), 'same-blob'))
    expect(archived.map(entry => entry.slug)).toEqual(['intro', 'intro'])
    expect(archived.map(entry => entry.path)).toEqual(archivedPaths)
    expect(archived.every(entry => entry.deleted && entry.cover === assetPath(image) && entry.imageCount === 1)).toBe(true)
    expect(archived[0].searchText).toContain('原文')
    const legacy = makeEntry('docs/legacy.md', serialize({ ...meta, deleted: true, deletedAt: '2020-01-01T00:00:00.000Z' }, body), 'legacy-blob')
    expect(legacy).toMatchObject({ path: 'docs/legacy.md', slug: 'legacy', deleted: true, deletedAt: '2020-01-01T00:00:00.000Z' })
    expect(() => makeEntry('trash/intro.md', serialize(meta, body), 'same-blob')).toThrow(/回收站/)
  })

  it.each(['https://example.org/x.png', '/assets/2026/x/y.png', '../assets/2026/../y.png',
    '../assets/2026/x/%2e%2e/y.png', '../assets/2026/x/y.txt', 'data:image/png;base64,AAAA', 'data:text/plain,abc'])
  ('rejects disallowed image %s', src => {
    expect(assetPath(src)).toBe('')
    expect(() => imagePaths(`![图](${src})`)).toThrow()
  })
})

it('builds copied templates and about separately without replacing Vite output', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'notes-index-'))
  const build = (target: string, ...args: string[]): Snapshot => {
    execFileSync(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), resolve('scripts/build-index.ts'), ...args],
      { cwd, env: { ...process.env, GITHUB_SHA: 'test-commit' } })
    return JSON.parse(readFileSync(join(cwd, target, 'index.json'), 'utf8'))
  }
  try {
    writeFileSync(join(cwd, 'site.config.json'), JSON.stringify({ aboutPath: 'docs/about.md' }))
    mkdirSync(join(cwd, 'docs'))
    expect(build('.dev-public', '--dev').documents).toEqual([])
    writeFileSync(join(cwd, 'categories.json'), JSON.stringify({categories:['常用','空分类',' 常用 ']}))
    cpSync('templates', join(cwd, 'docs'), { recursive: true })
    writeFileSync(join(cwd, 'docs/about.md'), '---\ncategory: 站务\n---\n## 关于这个测试站点\n')
    writeFileSync(join(cwd, 'docs/legacy.md'), serialize({ ...meta, category:'旧分类', deleted: true }, '旧版软删除'))
    const archivedBody = `![封面](${image})\n[原文](../docs/intro.md)\n`
    const archivedMarkdown = serialize({ ...meta, pinned: true }, archivedBody)
    writeFileSync(join(cwd, 'docs/intro.md'), archivedMarkdown)
    mkdirSync(join(cwd, 'trash'))
    for (const path of archivedPaths) writeFileSync(join(cwd, path), archivedMarkdown)
    cpSync(assetPath(image), join(cwd, assetPath(image)))
    mkdirSync(join(cwd, 'dist'))
    writeFileSync(join(cwd, 'dist/index.html'), 'vite')
    const snapshot = build('dist')
    expect(snapshot.sourceCommit).toBe('test-commit')
    expect(snapshot.documents.map(entry => entry.type)).toEqual(['note', 'note', 'note', 'note', 'note'])
    expect(snapshot.categories).toEqual(['使用指南','写作','常用','空分类'].sort((a,b)=>a.localeCompare(b,'zh-CN')))
    expect(snapshot.categories).not.toContain('站务')
    expect(snapshot.categories).not.toContain('旧分类')
    expect(snapshot.documents.find(entry => entry.path === 'docs/legacy.md')).toMatchObject({ deleted: true, slug: 'legacy' })
    expect(snapshot.trash?.map(entry => entry.path)).toEqual(archivedPaths)
    expect(snapshot.trash?.map(entry => entry.slug)).toEqual(['intro', 'intro'])
    const archiveSha = execFileSync('git', ['hash-object', '--stdin'], { input: archivedMarkdown, encoding: 'utf8' }).trim()
    expect(snapshot.trash?.map(entry => entry.contentSha)).toEqual([archiveSha, archiveSha])
    expect(snapshot.documents.find(entry => entry.path === 'docs/intro.md')).toMatchObject({ contentSha: archiveSha, pinned: true })
    expect(snapshot.trash?.every(entry => entry.deleted && entry.cover === assetPath(image) && entry.imageCount === 1)).toBe(true)
    expect(snapshot.about?.path).toBe('docs/about.md')
    const about = readFileSync(join(cwd, 'dist/docs/about.md'))
    expect(snapshot.about?.contentSha).toBe(execFileSync('git', ['hash-object', '--stdin'], { input: about, encoding: 'utf8' }).trim())
    expect(readFileSync(join(cwd, 'dist/docs/intro.md'), 'utf8')).toBe(archivedMarkdown)
    for (const path of archivedPaths) {
      expect(readFileSync(join(cwd, 'dist', path), 'utf8')).toBe(archivedMarkdown)
      expect(readFileSync(join(cwd, 'dist', path), 'utf8')).toContain('[原文](../docs/intro.md)')
      expect(readFileSync(join(cwd, 'dist', path), 'utf8')).toContain(`![封面](${image})`)
    }
    expect(readFileSync(join(cwd, 'dist', assetPath(image)))).toEqual(readFileSync(assetPath(image)))
    expect(readFileSync(join(cwd, 'dist/index.html'), 'utf8')).toBe('vite')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 15000)

it('builds Chinese-default and explicit category order from live documents, rejecting invalid manifests', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'notes-category-order-'))
  const build = (): Snapshot => {
    execFileSync(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), resolve('scripts/build-index.ts'), '--dev'],
      { cwd, env: { ...process.env, BUILD_SOURCE_COMMIT: 'category-test' }, stdio: ['ignore', 'pipe', 'pipe'] })
    return JSON.parse(readFileSync(join(cwd, '.dev-public/index.json'), 'utf8'))
  }
  const note = (category: string, deleted = false) =>
    `---\ncategory: ${category}\ndeleted: ${deleted}\n---\n正文`
  try {
    writeFileSync(join(cwd, 'site.config.json'), JSON.stringify({ aboutPath: 'docs/about.md' }))
    mkdirSync(join(cwd, 'docs'))
    mkdirSync(join(cwd, 'trash'))
    writeFileSync(join(cwd, 'docs/about.md'), note('站务'))
    writeFileSync(join(cwd, 'docs/first.md'), note('写作'))
    writeFileSync(join(cwd, 'docs/second.md'), note('技术'))
    writeFileSync(join(cwd, 'docs/third.md'), note('工具'))
    writeFileSync(join(cwd, 'docs/deleted.md'), note('已删除', true))
    writeFileSync(join(cwd, archivedPaths[0]), note('归档'))
    expect(build().categories).toEqual(['工具', '技术', '写作'])

    const manifest = join(cwd, 'categories.json')
    writeFileSync(manifest, JSON.stringify({ categories: ['空分类', '写作', ' 写作 '], note: 'retain' }))
    expect(build().categories).toEqual(['工具', '技术', '空分类', '写作'])
    writeFileSync(manifest, JSON.stringify({ categories: ['空分类', '写作'],
      order: ['写作', '空分类', '过期', '技术', '写作'] }))
    const snapshot = build()
    expect(snapshot.sourceCommit).toBe('category-test')
    expect(snapshot.categories).toEqual(['写作', '空分类', '技术', '工具'])
    expect(snapshot.categories).not.toContain('站务')
    expect(snapshot.categories).not.toContain('已删除')
    expect(snapshot.categories).not.toContain('归档')
    expect(snapshot.categories).not.toContain('过期')

    for (const invalid of [{ categories: 'not a list' }, { categories: [], order: ['bad/name'] },
      { categories: [], order: false }, { categories: [null] }]) {
      writeFileSync(manifest, JSON.stringify(invalid))
      expect(build).toThrow()
    }
    writeFileSync(manifest, '{ invalid json')
    expect(build).toThrow()
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 20000)
