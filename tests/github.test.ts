import { afterEach, expect, it, vi } from 'vitest'
import { GitHub } from '../site/services/github'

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
    categories: ['原有', '他人'].sort((left, right) => left.localeCompare(right, 'zh-CN')).concat('我新增的'),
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
