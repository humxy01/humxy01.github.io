import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { Draft } from '../site/types'
import { patchPinnedMarkdown, serialize } from '../site/shared/documents'
import { GitHub } from '../site/services/github'
import { cancel, publish } from '../site/services/publisher'

const sha = (value: string) => createHash('sha1').update(value).digest('hex')
const blobSha = (text: string) => sha(`blob ${Buffer.byteLength(text)}\0${text}`)
const path = 'docs/about.md'
const picture = `assets/2026/about/img-${crypto.randomUUID()}.png`
const remote = 'assets/2025/demo/example.svg'
const save = async () => {}
function draft(body = '正文'): Draft {
  return {
    id: crypto.randomUUID(), path, body, saved: 0,
    meta: { slug: 'about', title: '关于', type: 'note', summary: '', category: '', tags: [], deleted: false,
      created: '2026-01-01', updated: '2026-02-01' },
    attachments: [{ path: picture, blob: new Blob(['picture']) }],
  }
}

// In-memory GitHub HTTP responses. Snapshots are immutable so reads at a SHA
// still see that commit when a test races the publisher with another write.
function github(initial: Record<string, string> = {}) {
  const api = new GitHub({ username: 'writer', repo: 'notes', branch: 'main' }, crypto.randomUUID())
  const refs = new Map([['main', sha('base')]])
  const snapshots = new Map([[sha('base'), initial]])
  const files = (ref = 'main') => snapshots.get(refs.get(ref) ?? ref)!
  const commit = (branch: string, name: string, text: string) => {
    const id = sha(String(snapshots.size))
    snapshots.set(id, { ...files(branch), [name]: text })
    refs.set(branch, id)
    return id
  }
  const writes: string[] = []
  const hook: { before?: (method: string, url: string) => Response | void } = {}
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const endpoint = url.pathname.slice('/repos/writer/notes'.length)
    const method = init.method!
    const data = JSON.parse(String(init.body ?? '{}'))
    if (method !== 'GET') writes.push(`${method} ${endpoint}`)
    const override = hook.before?.(method, endpoint)
    if (override) return override
    if (endpoint.startsWith('/git/ref/heads/')) {
      const head = refs.get(endpoint.slice('/git/ref/heads/'.length))
      return head ? Response.json({ object: { sha: head } }) : new Response(null, { status: 404 })
    }
    if (endpoint.startsWith('/contents/')) {
      const name = endpoint.slice('/contents/'.length)
      if (method === 'GET') {
        const text = files(url.searchParams.get('ref')!)[name]
        return text === undefined ? new Response(null, { status: 404 }) : Response.json({
          sha: blobSha(text), type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64'),
        })
      }
      const previous = files(data.branch)[name]
      expect(data.sha).toBe(previous === undefined ? undefined : blobSha(previous))
      const text = Buffer.from(data.content, 'base64').toString()
      const id = commit(data.branch, name, text)
      return Response.json({ commit: { sha: id }, content: { sha: blobSha(text) } })
    }
    if (method === 'POST' && endpoint === '/git/refs') {
      expect(data.ref).toMatch(/^refs\/heads\/notes-[0-9a-f-]{36}$/)
      refs.set(data.ref.slice('refs/heads/'.length), data.sha)
      return Response.json({})
    }
    if (endpoint.startsWith('/compare/')) {
      const [base, tip] = endpoint.slice('/compare/'.length).split('...')
      const changes = Object.entries(files(tip)).filter(([name, text]) => files(base)[name] !== text)
      return Response.json({ status: 'ahead', files: changes.map(([filename, text]) => ({
        filename, sha: blobSha(text), status: filename in files(base) ? 'modified' : 'added',
      })) })
    }
    if (method === 'PATCH' && endpoint === '/git/refs/heads/main') {
      expect(data.force).toBe(false)
      refs.set('main', data.sha)
      return Response.json({})
    }
    if (method === 'DELETE' && endpoint.startsWith('/git/refs/heads/notes-')) {
      const deleted = refs.delete(endpoint.slice('/git/refs/heads/'.length))
      return new Response(null, { status: deleted ? 204 : 404 })
    }
    throw new Error(`Unexpected ${method} ${endpoint}`)
  })
  return { api, refs, files, commit, writes, hook }
}
afterEach(() => vi.unstubAllGlobals())

it('saves offline without discarding the draft or an existing job', async () => {
  const d = draft()
  const checkpoints: Draft[] = []
  const checkpoint = async (value: Draft) => { checkpoints.push(structuredClone(value)) }
  await expect(publish(d, null, checkpoint)).rejects.toThrow(/Token/)
  d.job = { id: crypto.randomUUID(), markdown: 'saved', uploaded: [] }
  await expect(publish(d, null, checkpoint)).rejects.toThrow(/Token/)
  expect(checkpoints).toHaveLength(2)
  expect(checkpoints[1].job).toEqual(d.job)
})

it('retries a transient 409 with the original SHA, preserves updated and skips unused attachments', async () => {
  const { api, files, hook, writes } = github({ [path]: 'before' })
  const d = draft()
  d.baseSha = blobSha('before')
  hook.before = method => {
    if (method === 'PUT') {
      delete hook.before
      return new Response(null, { status: 409 })
    }
  }
  const delta = await publish(d, api, save)
  expect(writes).toEqual([`PUT /contents/${path}`, `PUT /contents/${path}`])
  expect(delta.entry.contentSha).toBe(blobSha(files()[path]))
  expect(delta.entry.updated).toBe('2026-02-01')
  expect(delta.markdown).toContain('正文')
  expect(delta.attachments).toEqual([])
  expect(await publish(d, api, save)).toEqual(delta)
  expect(writes).toHaveLength(2)
})

it('publishes a pinned metadata patch without rewriting unknown fields, dates, or body', async () => {
  const original = '---\ntitle: 关于\nupdated: 2026-02-01\nextra: unchanged\n---\n正文\n'
  const patched = patchPinnedMarkdown(original, true)
  const { api, files, writes } = github({ [path]: original })
  const d = draft('正文\n')
  d.baseSha = blobSha(original)
  d.meta.pinned = true
  const delta = await publish(d, api, save, patched)
  expect(files()[path]).toBe(patched)
  expect(delta.entry).toMatchObject({ pinned: true, updated: '2026-02-01' })
  expect(delta.markdown).toBe(patched)
  expect(await publish(d, api, save, patched)).toEqual(delta)
  expect(writes).toHaveLength(1)
  await expect(publish(draft('改了正文'), api, save, patched)).rejects.toThrow(/置顶修改与原文不一致/)
})

it('rejects a pin patch from stale Pages text even when the index SHA matches GitHub', async () => {
  const stale = '---\ntitle: 关于\nupdated: 2026-02-01\n---\n旧正文'
  const fresh = '---\ntitle: 关于\nupdated: 2026-02-01\n---\n远端新正文'
  const { api, files, writes } = github({ [path]: fresh })
  const d = draft('旧正文')
  d.baseSha = blobSha(fresh)
  d.meta.pinned = true
  await expect(publish(d, api, save, patchPinnedMarkdown(stale, true))).rejects.toThrow(/冲突/)
  expect(files()[path]).toBe(fresh)
  expect(writes).toEqual([])
})

it('pins Markdown with missing image references using one contents write', async () => {
  const original = '---\ntitle: 关于\ncreated: 2026-01-01\n---\n![旧图](../assets/2025/demo/example.svg)\n'
  const { api, files, writes } = github({ [path]: original })
  const d = draft('![旧图](../assets/2025/demo/example.svg)\n')
  d.attachments = []
  d.baseSha = blobSha(original)
  d.meta.pinned = true
  const patched = patchPinnedMarkdown(original, true)
  expect((await publish(d, api, save, patched)).entry.pinned).toBe(true)
  expect(files()[path]).toBe(patched)
  expect(writes).toEqual([`PUT /contents/${path}`])
})

it('does not overwrite a concurrently changed document during a pinned update', async () => {
  const original = '---\ntitle: 关于\n---\n正文'
  const { api, hook, commit, files } = github({ [path]: original })
  const d = draft('正文')
  d.meta.pinned = true
  d.baseSha = blobSha(original)
  hook.before = method => {
    if (method === 'PUT') {
      commit('main', path, '别人在编辑')
      return new Response(null, { status: 409 })
    }
  }
  await expect(publish(d, api, save, patchPinnedMarkdown(original, true))).rejects.toThrow(/冲突/)
  expect(files()[path]).toBe('别人在编辑')
})

it.each([true, false])('does not overwrite a concurrent edit after a 409 (existing: %s)', async existing => {
  const { api, hook, commit, writes, files } = github(existing ? { [path]: 'before' } : {})
  const d = draft()
  if (existing) d.baseSha = blobSha('before')
  hook.before = method => {
    if (method === 'PUT') {
      commit('main', path, 'someone else')
      return new Response(null, { status: 409 })
    }
  }
  await expect(publish(d, api, save)).rejects.toThrow(/冲突/)
  expect(writes).toHaveLength(1)
  expect(files()[path]).toBe('someone else')
})

it('rejects blank titles and path traversal before creating a job', async () => {
  const { api, hook } = github()
  hook.before = () => { throw new Error('unexpected network request') }
  const d = draft()
  d.meta.title = '   '
  await expect(publish(d, api, save)).rejects.toThrow(/标题/)
  d.path = 'docs/../about.md'
  await expect(publish(d, api, save)).rejects.toThrow(/路径/)
  expect(d.job).toBeUndefined()
})

it('requires a category for new and imported documents before creating a publishing job', async () => {
  const { api, writes, hook } = github()
  hook.before = () => { throw new Error('unexpected network request') }
  const d = draft()
  d.path = 'docs/imported.md'
  d.meta.slug = 'imported'
  d.attachments = []
  const saved: Draft[] = []
  await expect(publish(d, api, async value => { saved.push(structuredClone(value)) })).rejects.toThrow('请先选择分类')
  expect(saved).toHaveLength(1)
  expect(saved[0].meta.category).toBe('')
  expect(d.job).toBeUndefined()
  expect(writes).toEqual([])
  d.meta.category = '写作'
  delete hook.before
  expect((await publish(d, api, save)).entry.category).toBe('写作')
  expect(writes).toEqual(['PUT /contents/docs/imported.md'])
})

it('allows editing an old uncategorized published document and the about page', async () => {
  const { api, files } = github({ 'docs/legacy.md': 'before' })
  const legacy = draft()
  legacy.path = 'docs/legacy.md'
  legacy.meta.slug = 'legacy'
  legacy.baseSha = blobSha('before')
  legacy.attachments = []
  expect((await publish(legacy, api, save)).entry.category).toBe('')
  expect(files()['docs/legacy.md']).toContain('正文')
  const about = draft()
  about.attachments = []
  expect((await publish(about, api, save)).entry.category).toBe('')
})

it('limits transient write retries to one and never recreates a deleted document', async () => {
  const { api, hook, writes } = github()
  hook.before = method => {
    if (method === 'PUT') return new Response(null, { status: 409 })
  }
  await expect(publish(draft(), api, save)).rejects.toMatchObject({ status: 409 })
  expect(writes).toHaveLength(2)
  const deleted = draft()
  deleted.baseSha = blobSha('deleted')
  await expect(publish(deleted, api, save)).rejects.toThrow(/冲突/)
  expect(writes).toHaveLength(2)
})

it('checks all nonlocal images before writing anything', async () => {
  const { api, writes } = github()
  const d = draft(`![](../${picture}) ![](../${remote})`)
  await expect(publish(d, api, save)).rejects.toThrow(/图片不存在/)
  expect(writes).toEqual([])
})

it('resumes after a lost image checkpoint, then promotes both files and cleans up', async () => {
  const { api, refs, files, writes } = github({ [remote]: 'svg' })
  const d = draft(`![](../${picture}) ![](../${remote})`)
  let saved = structuredClone(d)
  await expect(publish(d, api, async value => {
    if (value.job?.uploaded.length) throw new Error('interrupted')
    saved = structuredClone(value)
  })).rejects.toThrow('interrupted')
  expect(files()).toEqual({ [remote]: 'svg' })
  expect(files(saved.job!.branch!)[picture]).toBe('picture')
  const delta = await publish(saved, api, save)
  expect(files()).toEqual({ [path]: delta.markdown, [picture]: 'picture', [remote]: 'svg' })
  expect(delta.commit).toBe(refs.get('main'))
  expect(delta.attachments).toEqual(d.attachments)
  expect(writes.filter(w => w.endsWith(picture))).toHaveLength(1)
  expect([...refs.keys()]).toEqual(['main'])
})

it('restarts staging after an unrelated main update without losing it', async () => {
  const { api, files, hook, commit, refs } = github()
  hook.before = method => {
    if (method === 'PATCH') {
      delete hook.before
      commit('main', 'docs/other.md', 'another note')
      return new Response(null, { status: 422 })
    }
  }
  await publish(draft(`![](../${picture})`), api, save)
  expect(files()['docs/other.md']).toBe('another note')
  expect(files()[picture]).toBe('picture')
  expect([...refs.keys()]).toEqual(['main'])
})

it('never publishes extra staged files, and cancel removes only the saved branch', async () => {
  const { api, commit, files, refs } = github()
  const d = draft(`![](../${picture})`)
  await expect(publish(d, api, async value => {
    if (value.job?.uploaded.length) commit(value.job.branch!, 'unrelated', 'extra')
  })).rejects.toThrow(/临时分支/)
  expect(files()).toEqual({})
  const stage = d.job!.branch!
  d.job!.branch = 'main'
  await expect(cancel(d, api)).rejects.toThrow()
  expect(refs.has('main')).toBe(true)
  d.job!.branch = stage
  await cancel(d, api)
  expect(d.job).toBeUndefined()
  expect([...refs.keys()]).toEqual(['main'])
})

it('returns a successful delta even when cleanup needs to be retried', async () => {
  const { api, hook, writes, refs } = github({ [remote]: 'svg' })
  const d = draft(`![](../${remote})`)
  hook.before = method => {
    if (method === 'DELETE') return new Response(null, { status: 503 })
  }
  const delta = await publish(d, api, save)
  expect(delta.commit).toBe(refs.get('main'))
  expect(delta.cleanupBranch).toBe(d.job!.branch)
  delete hook.before
  await api.removeStage(delta.cleanupBranch!)
  expect(writes.filter(w => w.startsWith('PATCH'))).toHaveLength(1)
  expect([...refs.keys()]).toEqual(['main'])
})

it.each(['essay', 'walkthrough'])('resumes an unfinished legacy %s publish without altering frozen Markdown', async type => {
  const { api, files } = github({ [remote]: 'existing image' })
  const d = draft(`![截图](../${remote})\n\n\`\`\`bash\ngit status\n\`\`\``)
  d.meta.category = '工具'
  const frozen = serialize(d.meta, d.body).replace('type: note', `type: ${type}`)
  d.job = { id: crypto.randomUUID(), markdown: frozen, uploaded: [] }
  const result = await publish(d, api, save)
  expect(result.entry).toMatchObject({ type: 'note', category: '工具', imageCount: 1, language: 'bash' })
  expect(result.markdown).toBe(frozen)
  expect(files()[path]).toBe(frozen)
})
