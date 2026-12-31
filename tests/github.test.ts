import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { CategoryInUseError, GitHub } from '../site/services/github'

const repo = { username: 'writer', repo: 'my.notes', branch: 'feature/notes' }
const root = 'https://api.github.com/repos/writer/my.notes'
const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40)
const d = 'd'.repeat(40), e = 'e'.repeat(40), f = 'f'.repeat(40)
const doc = 'docs/note.md'
const trash = 'trash/note--00000000-0000-4000-8000-000000000001.md'
const move = { from: doc, to: trash, sha: b, aboutPath: 'docs/about.md' }
const client = () => new GitHub(repo, crypto.randomUUID())
const file = (hash: string, text = 'body') => Response.json({
  type: 'file', sha: hash, encoding: 'base64', content: Buffer.from(text).toString('base64'),
})
const missing = () => new Response(null, { status: 404 })

function mockFetch() {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  return request
}

// Two immutable commit trees and a compare response with GitHub's 300-file cap.
function promotionRepo(baseFiles: Record<string, string>, tipFiles: Record<string, string>) {
  interface Entry { path: string; mode: string; type: string; sha: string }
  interface Node { children: Map<string, Node | string> }
  const trees = new Map<string, { sha: string; truncated: boolean; tree: Entry[] }>()
  const build = (files: Record<string, string>) => {
    const root: Node = { children: new Map() }
    for (const [path, blob] of Object.entries(files)) {
      const parts = path.split('/')
      let node = root
      for (const part of parts.slice(0, -1)) {
        if (!node.children.has(part)) node.children.set(part, { children: new Map() })
        node = node.children.get(part) as Node
      }
      node.children.set(parts.at(-1)!, blob)
    }
    const tree = (node: Node): string => {
      const entries = [...node.children].sort(([left], [right]) => left.localeCompare(right))
        .map(([path, child]): Entry => typeof child === 'string'
          ? { path, mode: '100644', type: 'blob', sha: child }
          : { path, mode: '040000', type: 'tree', sha: tree(child) })
      const id = createHash('sha1').update(JSON.stringify(entries)).digest('hex')
      trees.set(id, { sha: id, truncated: false, tree: entries })
      return id
    }
    return tree(root)
  }
  const baseTree = build(baseFiles), tipTree = build(tipFiles)
  const changedPaths = [...new Set([...Object.keys(baseFiles), ...Object.keys(tipFiles)])]
  const fixture = {
    request: mockFetch(), baseTree, tipTree, trees,
    status: 'ahead',
    files: changedPaths.filter(path => baseFiles[path] !== tipFiles[path]).map(filename => ({
      filename, sha: tipFiles[filename] ?? baseFiles[filename],
      status: !(filename in tipFiles) ? 'removed' : filename in baseFiles ? 'modified' : 'added',
    })).slice(0, 300),
    onTree: undefined as undefined | ((id: string) => Response | undefined),
  }
  fixture.request.mockImplementation(async (input, options) => {
    const url = new URL(String(input))
    const endpoint = url.pathname.slice('/repos/writer/my.notes'.length)
    const method = options?.method
    if (endpoint === `/compare/${a}...${b}` && method === 'GET') {
      expect(url.search).toBe('?per_page=1')
      return Response.json({ status: fixture.status, files: fixture.files })
    }
    if (endpoint === `/git/commits/${a}` && method === 'GET') return Response.json({ tree: { sha: baseTree } })
    if (endpoint === `/git/commits/${b}` && method === 'GET') return Response.json({ tree: { sha: tipTree } })
    if (endpoint.startsWith('/git/trees/') && method === 'GET') {
      expect(url.search).toBe('') // Recursive responses may be truncated; request one level only.
      const id = endpoint.slice('/git/trees/'.length)
      return fixture.onTree?.(id) ?? (trees.has(id) ? Response.json(trees.get(id)) : missing())
    }
    if (endpoint === `/git/refs/heads/${repo.branch}` && method === 'PATCH') {
      expect(JSON.parse(String(options?.body))).toEqual({ sha: b, force: false })
      return Response.json({ object: { sha: b } })
    }
    throw new Error(`Unexpected GitHub API request: ${method} ${endpoint}`)
  })
  return fixture
}

// A small Git database: Contents reads, recursive trees, blobs, commits, and non-forced ref writes.
// In particular, changing HEAD during PATCH makes the attempted update non-fast-forward.
function categoryRepo(categories: string[] | null | { categories: string[]; order?: string[]; [key: string]: unknown }, documents: Record<string, string> = {}) {
  const apiPath = '/repos/writer/my.notes'
  const blobs = new Map<string, Buffer>()
  const trees = new Map<string, Map<string, string>>()
  const commits = new Map<string, { tree: string; parent?: string }>()
  let sequence = 256
  const nextSha = () => (sequence++).toString(16).padStart(40, '0')
  const blob = (text: string) => {
    const id = nextSha()
    blobs.set(id, Buffer.from(text))
    return id
  }
  const files = new Map(Object.entries(documents).map(([path, text]) => [path, blob(text)]))
  if (categories) files.set('categories.json', blob(JSON.stringify(Array.isArray(categories) ? { categories } : categories) + '\n'))
  const initialTree = nextSha()
  trees.set(initialTree, files)
  let head = a
  commits.set(head, { tree: initialTree })
  const state: {
    request: ReturnType<typeof mockFetch>; onPatch?: (sha: string) => Response | 'lost' | 'lost-descendant' | undefined
    onPut?: (data: { sha?: string; content: string }) => Response | 'lost' | undefined
    onBlob?: (sha: string) => Response | undefined
    truncated: boolean; head: () => string; readManifest: () => Record<string, unknown> | null
    writeFixture: (path: string, text: string) => void
  } = {
    request: mockFetch(), truncated: false, head: () => head,
    readManifest() {
      const id = trees.get(commits.get(head)!.tree)?.get('categories.json')
      return id ? JSON.parse(blobs.get(id)!.toString()) : null
    },
    writeFixture(path, text) {
      const updated = new Map(trees.get(commits.get(head)!.tree)!)
      updated.set(path, blob(text))
      const tree = nextSha()
      trees.set(tree, updated)
      const commit = nextSha()
      commits.set(commit, { tree, parent: head })
      head = commit
    },
  }
  state.request.mockImplementation(async (url, options) => {
    const { pathname, searchParams } = new URL(String(url))
    const method = options?.method || 'GET'
    const suffix = pathname.slice(apiPath.length)
    const input = () => JSON.parse(String(options?.body))
    if (suffix === `/git/ref/heads/${repo.branch}` && method === 'GET') {
      return Response.json({ object: { sha: head } })
    }
    if (suffix === '/contents/categories.json' && method === 'GET') {
      const at = searchParams.get('ref')!
      const id = trees.get(commits.get(at)?.tree || '')?.get('categories.json')
      return id ? file(id, blobs.get(id)!.toString()) : missing()
    }
    if (suffix === '/contents/categories.json' && method === 'PUT') {
      const data = input()
      if (data.branch !== repo.branch) throw new Error('Unexpected manifest branch')
      const reply = state.onPut?.(data)
      if (reply instanceof Response) return reply
      const source = trees.get(commits.get(head)!.tree)!
      if (data.sha !== source.get('categories.json')) {
        return Response.json({ message: 'Manifest SHA changed' }, { status: 409 })
      }
      const updated = new Map(source)
      const id = blob(Buffer.from(data.content, 'base64').toString('utf8'))
      updated.set('categories.json', id)
      const tree = nextSha()
      trees.set(tree, updated)
      const commit = nextSha()
      commits.set(commit, { tree, parent: head })
      head = commit
      if (reply === 'lost') throw new Error('connection lost after PUT')
      return Response.json({ commit: { sha: commit }, content: { sha: id } })
    }
    const commitRef = /^\/git\/commits\/([a-f0-9]{40})$/.exec(suffix)
    if (commitRef && method === 'GET') {
      const item = commits.get(commitRef[1])
      return item ? Response.json({ tree: { sha: item.tree } }) : missing()
    }
    const treeRef = /^\/git\/trees\/([a-f0-9]{40})$/.exec(suffix)
    if (treeRef && method === 'GET') {
      const entries = trees.get(treeRef[1])
      return entries ? Response.json({ truncated: state.truncated, tree: [...entries].map(([path, sha]) => ({
        path, mode: '100644', type: 'blob', sha,
      })) }) : missing()
    }
    const blobRef = /^\/git\/blobs\/([a-f0-9]{40})$/.exec(suffix)
    if (blobRef && method === 'GET') {
      const reply = state.onBlob?.(blobRef[1])
      if (reply) return reply
      const content = blobs.get(blobRef[1])
      return content ? Response.json({ sha: blobRef[1], encoding: 'base64', size: content.length,
        content: content.toString('base64') }) : missing()
    }
    const comparison = /^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(suffix)
    if (comparison && method === 'GET') {
      let current: string | undefined = comparison[2]
      while (current && current !== comparison[1]) current = commits.get(current)?.parent
      return Response.json({ status: current ? 'ahead' : 'diverged' })
    }
    if (suffix === '/git/trees' && method === 'POST') {
      const data = input()
      const source = trees.get(data.base_tree)
      if (!source || data.tree.length !== 1 || data.tree[0].path !== 'categories.json' ||
          data.tree[0].mode !== '100644' || data.tree[0].type !== 'blob') throw new Error('Unexpected tree write')
      const updated = new Map(source)
      updated.set('categories.json', blob(data.tree[0].content))
      const tree = nextSha()
      trees.set(tree, updated)
      return Response.json({ sha: tree })
    }
    if (suffix === '/git/commits' && method === 'POST') {
      const data = input()
      if (!trees.has(data.tree) || data.parents.length !== 1 || !commits.has(data.parents[0])) {
        throw new Error('Unexpected commit write')
      }
      const commit = nextSha()
      commits.set(commit, { tree: data.tree, parent: data.parents[0] })
      return Response.json({ sha: commit })
    }
    if (suffix === `/git/refs/heads/${repo.branch}` && method === 'PATCH') {
      const data = input()
      if (data.force !== false) throw new Error('Forced ref write')
      const reply = state.onPatch?.(data.sha)
      if (reply instanceof Response) return reply
      if (commits.get(data.sha)?.parent !== head) return Response.json({ message: 'Not a fast forward' }, { status: 422 })
      head = data.sha
      if (reply === 'lost-descendant') state.writeFixture('README.md', 'New descendant')
      if (reply === 'lost' || reply === 'lost-descendant') throw new Error('connection lost after PATCH')
      return Response.json({ object: { sha: head } })
    }
    throw new Error(`Unexpected GitHub API request: ${method} ${suffix}`)
  })
  return state
}
afterEach(() => vi.unstubAllGlobals())

it('checks repo permissions and branch access, and reads base64 UTF-8 at that ref', async () => {
  const text = '中文笔记 🌿'
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ permissions: { push: true } }))
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(Response.json({ type: 'file', sha: b, encoding: 'base64', content: Buffer.from(text).toString('base64') }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  const api = client()
  await api.verify()
  expect(await api.read('docs/about.md')).toEqual({ sha: b, markdown: text })
  expect(await api.read('docs/new.md')).toBeNull()
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    root, `${root}/git/ref/heads/feature/notes`, `${root}/contents/docs/about.md?ref=feature%2Fnotes`,
    `${root}/contents/docs/new.md?ref=feature%2Fnotes`,
  ])
  expect(request.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true)
})

it('distinguishes access failures from missing files and does not expose arbitrary server error bodies', async () => {
  mockFetch().mockResolvedValueOnce(Response.json({ permissions: { push: false } }))
    .mockResolvedValueOnce(new Response('private details', { status: 403 }))
    .mockResolvedValueOnce(Response.json({ type: 'dir' }))
  const api = client()
  await expect(api.verify()).rejects.toThrow(/权限/)
  const failure = api.read('docs/a.md')
  await expect(failure).rejects.toMatchObject({ status: 403, message: expect.stringContaining('GitHub 请求失败 (403)') })
  await expect(failure).rejects.not.toThrow(/private details/)
  await expect(api.read('docs/a.md')).rejects.toThrow(/文件/)
})

it('shows a bounded GitHub JSON reason when a publish is denied without leaking the token', async () => {
  const token = 'github_pat_test-only-not-real'
  const request = mockFetch().mockResolvedValueOnce(Response.json({
    message: `Resource not accessible by personal access token ${token}`,
    documentation_url: 'https://docs.github.com/rest',
  }, { status: 403 }))
  const api = new GitHub(repo, token)
  const failure = api.put('docs/new.md', '测试正文')
  await expect(failure).rejects.toMatchObject({ status: 403,
    message: expect.stringContaining('GitHub 写入失败 (403) · Resource not accessible by personal access token [令牌已隐藏]') })
  await expect(failure).rejects.not.toThrow(new RegExp(token))
  expect(request.mock.calls[0][0]).toBe(`${root}/contents/docs/new.md`)
  expect(request.mock.calls[0][1]?.method).toBe('PUT')
})

it('falls back to a generic 403 for malformed JSON and never displays HTML', async () => {
  mockFetch().mockResolvedValueOnce(new Response('{not JSON', { status: 403, headers: { 'Content-Type': 'application/json' } }))
    .mockResolvedValueOnce(new Response('<html>secret</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }))
  const api = client()
  for (const body of ['{not JSON', '<html>secret</html>']) {
    const failure = api.put('docs/new.md', '测试正文')
    await expect(failure).rejects.toMatchObject({ status: 403, message: expect.stringContaining('GitHub 写入失败 (403)') })
    await expect(failure).rejects.not.toThrow(new RegExp(body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

it('checks commit ancestry in the correct direction', async () => {
  const request = mockFetch().mockResolvedValueOnce(Response.json({ status: 'ahead' }))
    .mockResolvedValueOnce(Response.json({ status: 'behind' }))
    .mockResolvedValueOnce(Response.json({ status: 'diverged' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  const api = client()
  expect(await api.isIncluded(a, a)).toBe(true)
  expect(await api.isIncluded(a, b)).toBe(true)
  expect(request.mock.calls[0][0]).toBe(`${root}/compare/${a}...${b}?per_page=1`)
  expect(await api.isIncluded(b, a)).toBe(false)
  expect(await api.isIncluded(a, b)).toBe(false)
  expect(await api.isIncluded(a, b)).toBe(false)
})

function bulkPromotion() {
  const expected = new Map<string, string>(Array.from({ length: 301 }, (_, i) =>
    [`docs/bulk/entry-${String(i).padStart(3, '0')}.md`, c]))
  const baseFiles: Record<string, string> = { 'docs/bulk/entry-000.md': d, 'docs/archive/old.md': e, 'assets/keep/logo.png': f }
  const tipFiles: Record<string, string> = { ...baseFiles, ...Object.fromEntries(expected) }
  return { expected, baseFiles, tipFiles }
}

it('promotes more than 300 expected files by comparing fixed-commit trees without traversing unchanged directories', async () => {
  const { expected, baseFiles, tipFiles } = bulkPromotion()
  const fixture = promotionRepo(baseFiles, tipFiles)
  expect(fixture.files).toHaveLength(300) // The 301st change is absent from GitHub's compare files.
  await client().promote(a, b, expected)
  const urls = fixture.request.mock.calls.map(([url]) => String(url))
  expect(urls.slice(0, 3)).toEqual([
    `${root}/compare/${a}...${b}?per_page=1`, `${root}/git/commits/${a}`, `${root}/git/commits/${b}`,
  ])
  expect(urls.filter(url => url.includes('/git/trees/'))).toHaveLength(6) // Root, docs, bulk; not archive or assets.
  expect(urls.at(-1)).toBe(`${root}/git/refs/heads/${repo.branch}`)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it('uses the complete trees at the 300-expected-file boundary even with a short compare response', async () => {
  const { expected, baseFiles, tipFiles } = bulkPromotion()
  expected.delete('docs/bulk/entry-300.md')
  delete tipFiles['docs/bulk/entry-300.md']
  const fixture = promotionRepo(baseFiles, tipFiles)
  fixture.files = fixture.files.slice(0, 299)
  await client().promote(a, b, expected)
  expect(fixture.request.mock.calls.some(([url]) => String(url).includes('/git/trees/'))).toBe(true)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it.each(['extra file', 'deleted file', 'missing expected file', 'wrong blob SHA'])(
  'refuses promotion of 301 expected files with a %s', async problem => {
    const { expected, baseFiles, tipFiles } = bulkPromotion()
    if (problem === 'extra file') tipFiles['docs/hidden/extra.md'] = f
    if (problem === 'deleted file') delete tipFiles['docs/archive/old.md']
    if (problem === 'missing expected file') delete tipFiles['docs/bulk/entry-300.md']
    if (problem === 'wrong blob SHA') expected.set('docs/bulk/entry-300.md', d)
    const fixture = promotionRepo(baseFiles, tipFiles)
    // The compare response can conceal an extra or deleted path at its 300-file cap.
    fixture.files = fixture.files.filter(file => expected.has(file.filename)).slice(0, 300)
    await expect(client().promote(a, b, expected)).rejects.toThrow(/临时分支/)
    expect(writes(fixture.request, 'PATCH')).toHaveLength(0)
  },
)

it.each(['truncated', 'invalid', 'missing'])('rejects a %s tree without writing the ref', async problem => {
  const { expected, baseFiles, tipFiles } = bulkPromotion()
  const fixture = promotionRepo(baseFiles, tipFiles)
  fixture.onTree = id => {
    if (id !== fixture.tipTree) return undefined
    if (problem === 'missing') return missing()
    const listing = fixture.trees.get(id)!
    return problem === 'truncated'
      ? Response.json({ ...listing, truncated: true })
      : Response.json({ ...listing, tree: [...listing.tree, listing.tree[0]] }) // Duplicate entry.
  }
  await expect(client().promote(a, b, expected)).rejects.toThrow()
  expect(writes(fixture.request, 'PATCH')).toHaveLength(0)
})

it('requires ahead ancestry even for large promotions', async () => {
  const { expected, baseFiles, tipFiles } = bulkPromotion()
  const fixture = promotionRepo(baseFiles, tipFiles)
  fixture.status = 'diverged'
  await expect(client().promote(a, b, expected)).rejects.toThrow(/临时分支/)
  expect(fixture.request).toHaveBeenCalledOnce()
})

it('keeps the short compare fast path and rejects duplicated filenames without tree fetches', async () => {
  const fixture = promotionRepo({ [doc]: d }, { [doc]: e })
  await client().promote(a, b, new Map([[doc, e]]))
  expect(fixture.request.mock.calls.map(([url]) => url)).toEqual([
    `${root}/compare/${a}...${b}?per_page=1`, `${root}/git/refs/heads/${repo.branch}`,
  ])
  fixture.files = [fixture.files[0], fixture.files[0]]
  await expect(client().promote(a, b, new Map([[doc, e], ['docs/other.md', f]])))
    .rejects.toThrow(/临时分支/)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it('rejects invalid repositories, refs, SHAs and paths before sending requests', async () => {
  const request = mockFetch()
  for (const branch of ['', '.hidden', '../main', 'a//b', 'bad.lock', 'main?x', 'refs/heads/main', 'a%2fb', 'a@{b', 'a.', `notes-${crypto.randomUUID()}`]) {
    expect(() => new GitHub({ ...repo, branch }, crypto.randomUUID())).toThrow()
  }
  for (const repoName of ['..', 'one/two', 'name#x']) {
    expect(() => new GitHub({ ...repo, repo: repoName }, crypto.randomUUID())).toThrow()
  }
  expect(() => new GitHub(repo, '')).toThrow()
  const api = client()
  await expect(api.isIncluded(a, '../main')).rejects.toThrow()
  await expect(api.removeStage('feature/notes')).rejects.toThrow()
  await expect(api.read('docs/../a.md')).rejects.toThrow()
  await expect(api.read('docs/a.md?ref=main')).rejects.toThrow()
  await expect(api.imageSha('assets/2026/../a.png', a)).rejects.toThrow()
  await expect(api.put('docs/a.md', 'text', 'not-a-sha')).rejects.toThrow()
  await expect(api.put(`assets/2026/a/img-${crypto.randomUUID()}.png`, new Blob())).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
})

it('moves a document atomically with the original blob and checkpoints before updating the ref', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ tree: { sha: c } }))
    .mockResolvedValueOnce(Response.json({ sha: d }))
    .mockResolvedValueOnce(Response.json({ sha: e }))
    .mockResolvedValueOnce(Response.json({ object: { sha: e } }))
  const onCommit = vi.fn(async (commit: string) => {
    expect(commit).toBe(e)
    expect(request).toHaveBeenCalledTimes(6)
  })
  expect(await client().moveDocument(move, onCommit)).toEqual({ commit: e, blob: b })
  expect(onCommit).toHaveBeenCalledOnce()
  expect(request.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
    [`${root}/git/ref/heads/feature/notes`, 'GET'],
    [`${root}/contents/${doc}?ref=${a}`, 'GET'],
    [`${root}/contents/${trash}?ref=${a}`, 'GET'],
    [`${root}/git/commits/${a}`, 'GET'],
    [`${root}/git/trees`, 'POST'],
    [`${root}/git/commits`, 'POST'],
    [`${root}/git/refs/heads/feature/notes`, 'PATCH'],
  ])
  expect(JSON.parse(String(request.mock.calls[4][1]?.body))).toEqual({
    base_tree: c,
    tree: [
      { path: doc, mode: '100644', type: 'blob', sha: null },
      { path: trash, mode: '100644', type: 'blob', sha: b },
    ],
  })
  expect(JSON.parse(String(request.mock.calls[5][1]?.body))).toEqual({
    message: `Move ${doc} to ${trash}`, tree: d, parents: [a],
  })
  expect(JSON.parse(String(request.mock.calls[6][1]?.body))).toEqual({ sha: e, force: false })
})

it('restores a trashed document by deleting its archive and reusing its blob', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ tree: { sha: c } }))
    .mockResolvedValueOnce(Response.json({ sha: d }))
    .mockResolvedValueOnce(Response.json({ sha: e }))
    .mockResolvedValueOnce(Response.json({ object: { sha: e } }))
  expect(await client().moveDocument({ ...move, from: trash, to: doc }, async () => {}))
    .toEqual({ commit: e, blob: b })
  expect(JSON.parse(String(request.mock.calls[4][1]?.body)).tree).toEqual([
    { path: trash, mode: '100644', type: 'blob', sha: null },
    { path: doc, mode: '100644', type: 'blob', sha: b },
  ])
})

it('reads archived markdown but still refuses to publish directly to trash', async () => {
  const request = mockFetch().mockResolvedValueOnce(file(b, '回收站正文'))
  expect(await client().readAt(trash, a)).toEqual({ sha: b, markdown: '回收站正文' })
  expect(request.mock.calls[0][0]).toBe(`${root}/contents/${trash}?ref=${a}`)
  await expect(client().put(trash, 'no')).rejects.toThrow(/路径/)
  expect(request).toHaveBeenCalledOnce()
})

it('rejects invalid or protected moves and SHAs before fetching', async () => {
  const request = mockFetch()
  const api = client()
  const onCommit = vi.fn(async () => {})
  for (const options of [
    { ...move, aboutPath: doc },
    { ...move, to: 'trash/other--00000000-0000-4000-8000-000000000001.md' },
    { ...move, from: 'docs/../note.md' },
    { ...move, from: trash, to: doc, aboutPath: doc },
    { ...move, sha: 'wrong' },
    { ...move, expectedCommit: '../main' },
  ]) {
    await expect(api.moveDocument(options, onCommit)).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  expect(onCommit).not.toHaveBeenCalled()
})

it.each(['occupied destination', 'altered source'])(
  'does not create a tree for an %s', async reason => {
    const request = mockFetch()
      .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
      .mockResolvedValueOnce(file(reason === 'altered source' ? c : b))
      .mockResolvedValueOnce(reason === 'occupied destination' ? file(c) : missing())
    await expect(client().moveDocument(move, async () => {})).rejects.toThrow(/冲突/)
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${root}/git/ref/heads/feature/notes`, `${root}/contents/${doc}?ref=${a}`,
      `${root}/contents/${trash}?ref=${a}`,
    ])
  },
)

it('stops before PATCH when saving the new commit fails', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ tree: { sha: c } }))
    .mockResolvedValueOnce(Response.json({ sha: d }))
    .mockResolvedValueOnce(Response.json({ sha: e }))
  await expect(client().moveDocument(move, async commit => {
    expect(commit).toBe(e)
    throw new Error('checkpoint failed')
  })).rejects.toThrow('checkpoint failed')
  expect(request).toHaveBeenCalledTimes(6)
})

it('verifies a lost PATCH response against the published commit without a second write', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ tree: { sha: c } }))
    .mockResolvedValueOnce(Response.json({ sha: d }))
    .mockResolvedValueOnce(Response.json({ sha: e }))
    .mockRejectedValueOnce(new Error('connection lost after PATCH'))
    .mockResolvedValueOnce(Response.json({ object: { sha: e } }))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(file(b))
  const onCommit = vi.fn(async () => {})
  expect(await client().moveDocument(move, onCommit)).toEqual({ commit: e, blob: b })
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(e)
  expect(request.mock.calls.map(([, options]) => options?.method)).toEqual([
    'GET', 'GET', 'GET', 'GET', 'POST', 'POST', 'PATCH', 'GET', 'GET', 'GET',
  ])
})

it('recognizes a saved move in a later descendant HEAD without reapplying it', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: f } }))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(Response.json({ status: 'ahead' }))
  expect(await client().moveDocument({ ...move, expectedCommit: e }, async () => {
    throw new Error('should not save again')
  })).toEqual({ commit: e, blob: b })
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${root}/git/ref/heads/feature/notes`, `${root}/contents/${doc}?ref=${f}`,
    `${root}/contents/${trash}?ref=${f}`, `${root}/compare/${e}...${f}?per_page=1`,
  ])
})

it('rejects a saved commit when HEAD includes it but the move is no longer intact', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: f } }))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(file(c))
    .mockResolvedValueOnce(Response.json({ status: 'ahead' }))
  await expect(client().moveDocument({ ...move, expectedCommit: e }, async () => {}))
    .rejects.toThrow(/冲突/)
  expect(request).toHaveBeenCalledTimes(4)
})

it('retries a 422 on an unrelated HEAD update without changing the original source SHA', async () => {
  const g = '1'.repeat(40), h = '2'.repeat(40), i = '3'.repeat(40)
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ tree: { sha: c } }))
    .mockResolvedValueOnce(Response.json({ sha: d }))
    .mockResolvedValueOnce(Response.json({ sha: e }))
    .mockResolvedValueOnce(Response.json({ message: 'Update is not a fast forward' }, { status: 422 }))
    .mockResolvedValueOnce(Response.json({ object: { sha: f } }))
    .mockResolvedValueOnce(file(b))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ status: 'diverged' }))
    .mockResolvedValueOnce(Response.json({ tree: { sha: g } }))
    .mockResolvedValueOnce(Response.json({ sha: h }))
    .mockResolvedValueOnce(Response.json({ sha: i }))
    .mockResolvedValueOnce(Response.json({ object: { sha: i } }))
  const onCommit = vi.fn(async () => {})
  expect(await client().moveDocument(move, onCommit)).toEqual({ commit: i, blob: b })
  expect(onCommit.mock.calls).toEqual([[e], [i]])
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${root}/git/ref/heads/feature/notes`, `${root}/contents/${doc}?ref=${a}`,
    `${root}/contents/${trash}?ref=${a}`, `${root}/git/commits/${a}`,
    `${root}/git/trees`, `${root}/git/commits`, `${root}/git/refs/heads/feature/notes`,
    `${root}/git/ref/heads/feature/notes`, `${root}/contents/${doc}?ref=${f}`,
    `${root}/contents/${trash}?ref=${f}`, `${root}/compare/${e}...${f}?per_page=1`,
    `${root}/git/commits/${f}`, `${root}/git/trees`, `${root}/git/commits`,
    `${root}/git/refs/heads/feature/notes`,
  ])
  expect(JSON.parse(String(request.mock.calls[12][1]?.body))).toEqual({
    base_tree: g,
    tree: [
      { path: doc, mode: '100644', type: 'blob', sha: null },
      { path: trash, mode: '100644', type: 'blob', sha: b },
    ],
  })
  expect(JSON.parse(String(request.mock.calls[13][1]?.body)).parents).toEqual([f])
})

it('writes a new category only to the fixed manifest path without widening document writes', async () => {
  const request = mockFetch().mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(missing())
    .mockResolvedValueOnce(Response.json({ commit: { sha: c }, content: { sha: d } }))
  expect(await client().addCategory('  工具  ')).toEqual({ name: '工具', commit: c })
  expect(request.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
    [`${root}/git/ref/heads/feature/notes`, 'GET'],
    [`${root}/contents/categories.json?ref=${a}`, 'GET'],
    [`${root}/contents/categories.json`, 'PUT'],
  ])
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
    message: 'Add category 工具', branch: repo.branch,
    content: Buffer.from('{"categories":["工具"]}\n').toString('base64'),
  })
  await expect(client().put('categories.json', 'overwrite')).rejects.toThrow(/路径/)
  await expect(client().read('categories.json')).rejects.toThrow(/路径/)
  await expect(client().addCategory('bad/name')).rejects.toThrow(/分类名称/)
  expect(request).toHaveBeenCalledTimes(3)
})

it.each([409, 422])('merges another author’s category after a %i conflict', async status => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b, '{"categories":["原有"]}'))
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json({ object: { sha: c } }))
    .mockResolvedValueOnce(file(d, '{"categories":["原有","他人"]}'))
    .mockResolvedValueOnce(Response.json({ commit: { sha: e }, content: { sha: f } }))
  expect(await client().addCategory('我新增的')).toEqual({ name: '我新增的', commit: e })
  const writes = request.mock.calls.filter(([, options]) => options?.method === 'PUT')
    .map(([, options]) => JSON.parse(String(options?.body)))
  expect(writes.map(write => write.sha)).toEqual([b, d])
  expect(JSON.parse(Buffer.from(writes[1].content, 'base64').toString('utf8'))).toEqual({
    categories: ['原有', '他人', '我新增的'],
  })
})

it('recovers a lost category PUT response by reading the latest manifest without writing twice', async () => {
  const request = mockFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: a } }))
    .mockResolvedValueOnce(file(b, '{"categories":[]}'))
    .mockRejectedValueOnce(new Error('connection dropped after PUT'))
    .mockResolvedValueOnce(Response.json({ object: { sha: c } }))
    .mockResolvedValueOnce(file(d, '{"categories":["新增"]}'))
  expect(await client().addCategory('新增')).toEqual({ name: '新增', commit: c })
  expect(request.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1)
})

it('preserves raw manifest names, order, and unknown fields across add and remove writes', async () => {
  const fixture = categoryRepo({
    categories: ['Zulu', '  Café  ', 'CAFÉ'], order: ['Café', 'Zulu', '过期'],
    settings: { owner: 'writer' },
  })
  const api = client()
  expect(await api.addCategory('café')).toEqual({ name: 'Café', commit: a })
  expect(writes(fixture.request, 'PUT')).toHaveLength(0)
  const added = await api.addCategory('新类')
  expect(added.commit).toBe(fixture.head())
  expect(fixture.readManifest()).toEqual({
    categories: ['Zulu', '  Café  ', 'CAFÉ', '新类'],
    order: ['Café', 'Zulu', '过期'], settings: { owner: 'writer' },
  })
  const removed = await api.removeCategory(' CAFÉ ', 'docs/about.md', async () => {})
  expect(removed).toEqual({ name: 'Café', commit: fixture.head() })
  expect(fixture.readManifest()).toEqual({
    categories: ['Zulu', '新类'], order: ['Zulu', '过期'], settings: { owner: 'writer' },
  })
  const treeWrite = writes(fixture.request, 'POST').find(([url]) => url === `${root}/git/trees`)!
  expect(JSON.parse(String(treeWrite[1]?.body)).tree[0].content).toBe(
    '{"categories":["Zulu","新类"],"order":["Zulu","过期"],"settings":{"owner":"writer"}}\n',
  )
})

it('reorders by manifest SHA without changing raw categories or unrelated fields', async () => {
  const fixture = categoryRepo({
    categories: ['工具', '写作', '空分类'], order: ['工具', '写作', '空分类'],
    unknown: { preserved: true },
  })
  const api = client()
  const previous = await api.readCategories()
  const result = await api.reorderCategories(['写作', '工具'], ['工具', '写作'])
  expect(result).toEqual({ commit: fixture.head(), order: ['写作', '空分类', '工具'] })
  expect(fixture.readManifest()).toEqual({
    categories: ['工具', '写作', '空分类'], order: result.order, unknown: { preserved: true },
  })
  const write = JSON.parse(String(writes(fixture.request, 'PUT')[0][1]?.body))
  expect(write).toMatchObject({ sha: previous.sha, branch: repo.branch, message: 'Reorder categories' })
  expect(JSON.parse(Buffer.from(write.content, 'base64').toString('utf8'))).toEqual(fixture.readManifest())
  expect(await api.reorderCategories(['写作', '工具'], ['工具', '写作']))
    .toEqual({ commit: result.commit, order: ['写作', '空分类', '工具'] })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
})

it('reorders a newly committed local category despite default collation placing it before deployed names', async () => {
  const fixture = categoryRepo(['B', 'C', 'A'])
  const result = await client().reorderCategories(['B', 'A', 'C'], ['B', 'C', 'A'], ['A'])
  expect(result).toEqual({ commit: fixture.head(), order: ['B', 'A', 'C'] })
  expect(fixture.readManifest()).toEqual({ categories: ['B', 'C', 'A'], order: ['B', 'A', 'C'] })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
})

it.each(['already deleted', 'deleted during the conditional write'])(
  'rejects an unpublished local category %s instead of silently omitting it', async timing => {
    const fixture = categoryRepo(timing === 'already deleted' ? ['B', 'C'] : ['B', 'C', 'A'])
    if (timing !== 'already deleted') {
      fixture.onPut = () => {
        fixture.onPut = undefined
        fixture.writeFixture('categories.json', '{"categories":["B","C"]}\n')
        return undefined
      }
    }
    await expect(client().reorderCategories(['B', 'A', 'C'], ['B', 'C', 'A'], ['A']))
      .rejects.toThrow(/分类|删除/)
    expect(fixture.readManifest()).toEqual({ categories: ['B', 'C'] })
    expect(writes(fixture.request, 'PUT')).toHaveLength(timing === 'already deleted' ? 0 : 1)
  },
)

it('preserves an explicit document-only order anchor even when the client and raw manifest omit it', async () => {
  const fixture = categoryRepo({ categories: ['A', 'B'], order: ['A', 'C', 'B'] })
  const api = client()
  const result = await api.reorderCategories(['B', 'A'], ['A', 'B'])
  expect(result).toEqual({ commit: fixture.head(), order: ['B', 'A', 'C'] })
  expect(fixture.readManifest()).toEqual({ categories: ['A', 'B'], order: ['B', 'A', 'C'] })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
  expect(await api.reorderCategories(['B', 'A'], ['A', 'B']))
    .toEqual({ commit: result.commit, order: ['B', 'A', 'C'] })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
})

it('persists the order of derived document categories without adding them to raw manifest names', async () => {
  const fixture = categoryRepo({ categories: ['B', 'C'], order: ['B', 'C'] })
  const result = await client().reorderCategories(['C', 'D', 'B'], ['B', 'C', 'D'], [], ['D'])
  expect(result).toEqual({ commit: fixture.head(), order: ['C', 'D', 'B'] })
  expect(fixture.readManifest()).toEqual({ categories: ['B', 'C'], order: ['C', 'D', 'B'] })
})

it('rebases a reorder after a concurrent add while retaining the new name at its anchor', async () => {
  const fixture = categoryRepo({ categories: ['甲', '乙'], order: ['甲', '乙'], extra: 'keep' })
  fixture.onPut = () => {
    fixture.onPut = undefined
    fixture.writeFixture('categories.json', JSON.stringify({
      categories: ['甲', '乙', '新增'], order: ['甲', '乙', '新增'], extra: 'keep',
    }) + '\n')
    return undefined
  }
  const result = await client().reorderCategories(['乙', '甲'], ['甲', '乙'])
  expect(result).toEqual({ commit: fixture.head(), order: ['乙', '新增', '甲'] })
  expect(fixture.readManifest()).toEqual({ categories: ['甲', '乙', '新增'], order: result.order, extra: 'keep' })
  const updates = writes(fixture.request, 'PUT').map(([, options]) => JSON.parse(String(options?.body)))
  expect(updates).toHaveLength(2)
  expect(updates[0].sha).not.toBe(updates[1].sha)
})

it('rebases a reorder past a concurrent category deletion without putting the deleted name back', async () => {
  const fixture = categoryRepo({ categories: ['甲', '乙', '丙'], order: ['甲', '乙', '丙'], note: 'keep' })
  fixture.onPut = () => {
    fixture.onPut = undefined
    fixture.writeFixture('categories.json', '{"categories":["甲","丙"],"order":["甲","丙"],"note":"keep"}\n')
    return undefined
  }
  const result = await client().reorderCategories(['乙', '甲', '丙'], ['甲', '乙', '丙'])
  expect(result).toEqual({ commit: fixture.head(), order: ['甲', '丙'] })
  expect(fixture.readManifest()).toEqual({ categories: ['甲', '丙'], order: ['甲', '丙'], note: 'keep' })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
})

it('rejects a concurrent conflicting reorder rather than overwriting it', async () => {
  const fixture = categoryRepo({ categories: ['甲', '乙', '丙'], order: ['甲', '乙', '丙'] })
  fixture.onPut = () => {
    fixture.onPut = undefined
    fixture.writeFixture('categories.json', '{"categories":["甲","乙","丙"],"order":["甲","丙","乙"]}\n')
    return undefined
  }
  await expect(client().reorderCategories(['乙', '甲', '丙'], ['甲', '乙', '丙']))
    .rejects.toThrow(/排序已变化/)
  expect(fixture.readManifest()?.order).toEqual(['甲', '丙', '乙'])
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
})

it('recovers an uncertain reorder response by reading the written order without duplicating the write', async () => {
  const fixture = categoryRepo({ categories: ['甲', '乙'], order: ['甲', '乙'] })
  fixture.onPut = () => { fixture.onPut = undefined; return 'lost' }
  expect(await client().reorderCategories(['乙', '甲'], ['甲', '乙']))
    .toEqual({ commit: fixture.head(), order: ['乙', '甲'] })
  expect(writes(fixture.request, 'PUT')).toHaveLength(1)
  expect(fixture.readManifest()?.categories).toEqual(['甲', '乙'])
})

it('rechecks the latest manifest and order after a competing change during deletion', async () => {
  const fixture = categoryRepo({ categories: ['甲', '乙', '丙'], order: ['甲', '乙', '丙'], note: 'keep' })
  fixture.onPatch = () => {
    fixture.onPatch = undefined
    fixture.writeFixture('categories.json', '{"categories":["甲","乙","丙"],"order":["丙","乙","甲"],"note":"keep"}\n')
    return undefined
  }
  const checkpoint = vi.fn(async () => {})
  const result = await client().removeCategory('乙', 'docs/about.md', checkpoint)
  expect(result.commit).toBe(fixture.head())
  expect(fixture.readManifest()).toEqual({ categories: ['甲', '丙'], order: ['丙', '甲'], note: 'keep' })
  expect(checkpoint).toHaveBeenCalledTimes(2)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(2)
})

it('refuses malformed manifest order and invalid reorder baselines before writing', async () => {
  const request = mockFetch()
  const api = client()
  for (const [names, baseline] of [
    [['甲', '甲'], ['甲', '乙']], [['甲'], ['甲', '乙']], [['bad/name'], ['甲']], [['甲', '乙'], ['乙', '丙']],
  ]) {
    await expect(api.reorderCategories(names, baseline)).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  const fixture = categoryRepo({ categories: ['甲'], order: ['bad/name'] })
  await expect(client().readCategories()).rejects.toThrow(/分类名称/)
  await expect(client().addCategory('乙')).rejects.toThrow(/分类名称/)
  await expect(client().reorderCategories(['甲'], ['甲'])).rejects.toThrow(/分类名称/)
  await expect(client().removeCategory('甲', 'docs/about.md', async () => {})).rejects.toThrow(/分类名称/)
  expect(writes(fixture.request, 'PUT')).toHaveLength(0)
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
})

const markdown = (category: string, deleted = false) =>
  `---\ncategory: ${JSON.stringify(category)}\ndeleted: ${deleted}\n---\n正文`
const writes = (request: ReturnType<typeof mockFetch>, method: string) =>
  request.mock.calls.filter(([, options]) => options?.method === method)

it('blocks deletion for a live non-indexed Markdown document anywhere under docs/, with normalized category matching', async () => {
  const fixture = categoryRepo(['Café'], { 'docs/hidden/Unindexed.MD': markdown('  CAFÉ  ') })
  const checkpoint = vi.fn(async () => {})
  const failure = client().removeCategory('  café  ', 'docs/about.md', checkpoint)
  await expect(failure).rejects.toBeInstanceOf(CategoryInUseError)
  await expect(failure).rejects.toThrow('该分类下还有文档，无法删除该分类')
  expect(fixture.request.mock.calls.some(([url]) => String(url).startsWith(`${root}/git/blobs/`))).toBe(true)
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
  expect(checkpoint).not.toHaveBeenCalled()
})

it('deletes only the matching manifest category after scanning fixed-HEAD docs, leaving document blobs untouched', async () => {
  const fixture = categoryRepo(['Other', '  Café  ', '  Other  ', 'CAFÉ'], {
    'docs/about.md': markdown('café'),
    'docs/soft_deleted.md': markdown('CAFÉ', true),
    'trash/archived.md': markdown('Café'),
    'docs/uncategorized.md': 'A note without frontmatter',
    'docs/other.md': markdown('Other'),
  })
  const checkpoint = vi.fn(async (commit: string) => {
    expect(fixture.request.mock.calls.at(-1)?.[0]).toBe(`${root}/git/commits`)
    expect(writes(fixture.request, 'PATCH')).toHaveLength(0)
    expect(commit).toMatch(/^[a-f0-9]{40}$/)
  })
  const result = await client().removeCategory('  café ', 'docs/about.md', checkpoint)
  expect(result).toEqual({ name: 'Café', commit: fixture.head() })
  expect(checkpoint).toHaveBeenCalledExactlyOnceWith(result.commit)
  const treeWrite = JSON.parse(String(writes(fixture.request, 'POST')[0][1]?.body))
  expect(treeWrite.tree).toEqual([{ path: 'categories.json', mode: '100644', type: 'blob',
    content: '{"categories":["Other","  Other  "]}\n' }])
  const commitWrite = JSON.parse(String(writes(fixture.request, 'POST')[1][1]?.body))
  expect(commitWrite.parents).toEqual([a])
  expect(JSON.parse(String(writes(fixture.request, 'PATCH')[0][1]?.body))).toEqual({ sha: result.commit, force: false })
  expect(fixture.request.mock.calls.filter(([url]) => String(url).includes('/git/blobs/'))).toHaveLength(3)
  expect(fixture.request.mock.calls.filter(([url]) => String(url).includes('/contents/docs/'))).toHaveLength(0)
})

it('treats a missing category or missing manifest as an idempotent no-op only after checking live documents', async () => {
  const fixture = categoryRepo(null, { 'docs/other.md': markdown('Other') })
  expect(await client().removeCategory('Unused', 'docs/about.md', async () => {}))
    .toEqual({ name: 'Unused', commit: a })
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
  fixture.writeFixture('docs/new.md', markdown('Unused'))
  await expect(client().removeCategory('Unused', 'docs/about.md', async () => {}))
    .rejects.toBeInstanceOf(CategoryInUseError)
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
})

it.each([
  ['a truncated tree', { truncated: true }],
  ['malformed Markdown', { document: '---\ncategory: Topic\ninvalid: [' }],
  ['invalid category metadata', { document: '---\ncategory: [Topic]\n---\n' }],
])('fails closed for %s without changing the manifest', async (_reason, setup) => {
  const fixture = categoryRepo(['Topic'], { 'docs/odd-name.md': 'document' in setup ? setup.document : markdown('Other') })
  fixture.truncated = 'truncated' in setup && setup.truncated
  await expect(client().removeCategory('Topic', 'docs/about.md', async () => {})).rejects.toThrow()
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
  expect(fixture.head()).toBe(a)
})

it.each(['blob fetch fails', 'blob is incomplete'])('fails closed when a Markdown %s', async failure => {
  const fixture = categoryRepo(['Topic'], { 'docs/unindexed.md': markdown('Other') })
  fixture.onBlob = id => failure === 'blob fetch fails'
    ? Response.json({ message: 'Unavailable' }, { status: 503 })
    : Response.json({ sha: id, encoding: 'base64', content: Buffer.from(markdown('Other')).toString('base64'), size: 9999 })
  await expect(client().removeCategory('Topic', 'docs/about.md', async () => {})).rejects.toThrow()
  expect(writes(fixture.request, 'POST')).toHaveLength(0)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(0)
})

it('rejects invalid names, about paths and saved commits before any API call', async () => {
  const request = mockFetch()
  const checkpoint = vi.fn(async () => {})
  const api = client()
  await expect(api.removeCategory('bad/name', 'docs/about.md', checkpoint)).rejects.toThrow()
  await expect(api.removeCategory('Topic', 'docs/../about.md', checkpoint)).rejects.toThrow()
  await expect(api.removeCategory('Topic', 'docs/about.md', checkpoint, 'bad')).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
})

it('does not publish the deletion when a new category document advances HEAD during PATCH', async () => {
  const fixture = categoryRepo(['Topic'])
  fixture.onPatch = () => {
    fixture.onPatch = undefined
    fixture.writeFixture('docs/new.md', markdown('Topic'))
    return undefined
  }
  const checkpoint = vi.fn(async () => {})
  await expect(client().removeCategory('Topic', 'docs/about.md', checkpoint))
    .rejects.toBeInstanceOf(CategoryInUseError)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
  expect(writes(fixture.request, 'POST')).toHaveLength(2)
  expect(checkpoint).toHaveBeenCalledOnce()
})

it('rechecks a competing unrelated HEAD update and retries on the new parent', async () => {
  const fixture = categoryRepo(['Topic'])
  fixture.onPatch = () => {
    fixture.onPatch = undefined
    fixture.writeFixture('README.md', 'Concurrent, unrelated change')
    return undefined
  }
  const checkpoint = vi.fn(async () => {})
  const result = await client().removeCategory('Topic', 'docs/about.md', checkpoint)
  expect(result.commit).toBe(fixture.head())
  expect(checkpoint).toHaveBeenCalledTimes(2)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(2)
  const commits = writes(fixture.request, 'POST').filter(([url]) => url === `${root}/git/commits`)
    .map(([, options]) => JSON.parse(String(options?.body)))
  expect(commits[0].parents).toEqual([a])
  expect(commits[1].parents).not.toEqual([a])
})

it('recovers a lost PATCH response by verifying inclusion, without writing twice', async () => {
  const fixture = categoryRepo(['Topic'])
  fixture.onPatch = () => { fixture.onPatch = undefined; return 'lost' }
  const checkpoint = vi.fn(async () => {})
  const result = await client().removeCategory('Topic', 'docs/about.md', checkpoint)
  expect(result).toEqual({ name: 'Topic', commit: fixture.head() })
  expect(checkpoint).toHaveBeenCalledExactlyOnceWith(result.commit)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
  expect(writes(fixture.request, 'POST')).toHaveLength(2)
  expect(await client().removeCategory('Topic', 'docs/about.md', async () => {
    throw new Error('should not checkpoint again')
  }, result.commit)).toEqual(result)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it('recognizes the saved deletion in a later descendant HEAD after a lost PATCH response', async () => {
  const fixture = categoryRepo(['Topic'])
  fixture.onPatch = () => { fixture.onPatch = undefined; return 'lost-descendant' }
  const saved = vi.fn(async () => {})
  const result = await client().removeCategory('Topic', 'docs/about.md', saved)
  expect(result.commit).not.toBe(fixture.head())
  expect(saved).toHaveBeenCalledExactlyOnceWith(result.commit)
  expect(fixture.request.mock.calls.map(([url]) => url)).toContain(`${root}/compare/${result.commit}...${fixture.head()}?per_page=1`)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it('rechecks a recreated empty category and lets a saved deletion retry safely', async () => {
  const fixture = categoryRepo(['Topic'])
  const first = await client().removeCategory('Topic', 'docs/about.md', async () => {})
  fixture.writeFixture('categories.json', '{"categories":["Topic"]}\n')
  const checkpoint = vi.fn(async () => {})
  const second = await client().removeCategory('Topic', 'docs/about.md', checkpoint, first.commit)
  expect(second.commit).toBe(fixture.head())
  expect(second.commit).not.toBe(first.commit)
  expect(checkpoint).toHaveBeenCalledExactlyOnceWith(second.commit)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(2)
})

it('never retries a saved deletion when a recreated category has acquired a live document', async () => {
  const fixture = categoryRepo(['Topic'])
  const first = await client().removeCategory('Topic', 'docs/about.md', async () => {})
  fixture.writeFixture('categories.json', '{"categories":["Topic"]}\n')
  fixture.writeFixture('docs/new.md', markdown('Topic'))
  await expect(client().removeCategory('Topic', 'docs/about.md', async () => {}, first.commit))
    .rejects.toBeInstanceOf(CategoryInUseError)
  expect(writes(fixture.request, 'PATCH')).toHaveLength(1)
})

it('stops before PATCH when saving the category commit fails', async () => {
  const fixture = categoryRepo(['Topic'])
  await expect(client().removeCategory('Topic', 'docs/about.md', async () => {
    throw new Error('checkpoint failed')
  })).rejects.toThrow('checkpoint failed')
  expect(writes(fixture.request, 'PATCH')).toHaveLength(0)
  expect(fixture.head()).toBe(a)
})

it.each([409, 422])('bounds retries when GitHub keeps refusing the ref with %i', async status => {
  const fixture = categoryRepo(['Topic'])
  fixture.onPatch = () => Response.json({ message: 'Conflict' }, { status })
  const checkpoint = vi.fn(async () => {})
  await expect(client().removeCategory('Topic', 'docs/about.md', checkpoint))
    .rejects.toMatchObject({ status })
  expect(writes(fixture.request, 'PATCH')).toHaveLength(3)
  expect(checkpoint).toHaveBeenCalledTimes(3)
  expect(fixture.head()).toBe(a)
})
