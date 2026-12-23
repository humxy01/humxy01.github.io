// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, expect, it, vi } from 'vitest'
import { scope } from '../site/config'
import { articles, offline, sync } from '../site/services/repository'
import { acceptSnapshot, changes, clearCache, dropDraft, finalize, getCache, getDraft, saveDraft } from '../site/services/storage'
import { checkMoveAbandon, moveDraft, publishMove } from '../site/services/trash'
import { makeEntry, serialize } from '../site/shared/documents'
import type { GitHub } from '../site/services/github'
import type { Delta, Draft, Meta, Snapshot } from '../site/types'

vi.mock('../site/config', () => ({
  scope: 'notes:persistent-trash-tests', authorEntry: true, ready: true,
  config: { aboutPath: 'docs/about.md' },
  github: { username: 'writer', repo: 'notes', branch: 'main' },
  url: (path: string) => `https://pages.example/${path}`,
}))

const meta: Meta = {
  slug: 'note', title: '测试', type: 'note', summary: '', category: '', tags: [],
  created: '2026-01-01', updated: '2026-01-02', deleted: false,
}
const path = 'docs/note.md'
const archive = 'trash/note--00000000-0000-4000-8000-000000000001.md'
const otherArchive = 'trash/note--00000000-0000-4000-8000-000000000002.md'
const markdown = serialize(meta, '![图](../assets/2026/note/photo.png)\n[原文](../docs/note.md)\n')
const blob = 'a'.repeat(40)
const commit = 'b'.repeat(40)
const document = makeEntry(path, markdown, blob)
const archived = makeEntry(archive, markdown, blob)
const deployed: Snapshot = { version: 1, sourceCommit: commit, generatedAt: '', documents: [], trash: [archived] }

async function clearStorage() {
  const database = await openDB(scope)
  const tx = database.transaction(['drafts', 'changes', 'events', 'cache'], 'readwrite')
  for (const name of ['drafts', 'changes', 'events', 'cache'] as const) await tx.objectStore(name).clear()
  await tx.done
  database.close()
}
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await clearStorage()
})

it('upgrades IndexedDB v1 without losing legacy changes, drafts, or the offline index', async () => {
  // This must run before storage opens its singleton v2 connection in this file.
  const database = await openDB(scope, 1, {
    upgrade(db) {
      for (const name of ['drafts', 'changes', 'cache']) db.createObjectStore(name)
    },
  })
  const legacy: Delta = {
    entry: { ...document, deleted: true }, markdown, commit: 'c'.repeat(40), attachments: [],
  }
  const draft: Draft = { id: 'legacy-draft', saved: 17, path, meta, body: '未完成', attachments: [] }
  const oldIndex: Snapshot = { version: 1, sourceCommit: '0'.repeat(40), generatedAt: '', documents: [document] }
  const tx = database.transaction(['drafts', 'changes', 'cache'], 'readwrite')
  await tx.objectStore('drafts').put(draft, draft.id)
  await tx.objectStore('changes').put(legacy, path)
  await tx.objectStore('cache').put(oldIndex, 'index')
  await tx.objectStore('cache').put(markdown, blob)
  await tx.done
  database.close()

  expect(await getDraft(draft.id)).toEqual(draft)
  expect(await getCache('index')).toEqual(oldIndex)
  expect(await getCache(blob)).toBe(markdown)
  expect(await changes()).toEqual([legacy])
  const next: Delta = { entry: archived, removedPath: path, markdown, commit, attachments: [], operationId: 'D1' }
  await finalize({ ...draft, id: 'new-draft', saved: 0 }, next)
  expect((await changes()).map(event => [event.operationId, event.sequence])).toEqual([
    [undefined, undefined], ['D1', expect.any(Number)],
  ])
  expect(await getDraft(draft.id)).toEqual(draft)
  expect(await getCache('index')).toEqual(oldIndex)
})

it('uses anonymous ancestry to retire only the deployed D1 → R1 → D2 prefix with identical blobs', async () => {
  const commits = ['0', '1', '2', '3'].map(digit => digit.repeat(40))
  const second = makeEntry(otherArchive, markdown, blob)
  const snapshots: Snapshot[] = [
    { ...deployed, sourceCommit: commits[0], documents: [document], trash: [] },
    { ...deployed, sourceCommit: commits[1], trash: [archived] },
    { ...deployed, sourceCommit: commits[2], documents: [document], trash: [] },
    { ...deployed, sourceCommit: commits[3], trash: [second] },
  ]
  const moves = [
    { operationId: 'D1', entry: archived, removedPath: path, commit: commits[1] },
    { operationId: 'R1', entry: document, removedPath: archive, commit: commits[2] },
    { operationId: 'D2', entry: second, removedPath: path, commit: commits[3] },
  ]
  for (const move of moves) {
    await finalize({ id: move.operationId, saved: 0, path: move.entry.path, meta, body: '', attachments: [] }, {
      ...move, markdown, attachments: [],
    })
  }
  let served = snapshots[0]
  let unavailable = false
  const fetcher = vi.fn<typeof fetch>(async (input, options) => {
    if (input === 'https://pages.example/index.json') return Response.json(served)
    const match = /^https:\/\/api\.github\.com\/repos\/writer\/notes\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})\?per_page=1$/.exec(String(input))
    if (!match) throw new Error(`Unexpected request: ${input}`)
    expect(options).toMatchObject({ credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } })
    if (unavailable && match[1] === commits[1] && match[2] === commits[2]) return new Response(null, { status: 503 })
    return Response.json({ status: commits.indexOf(match[1]) <= commits.indexOf(match[2]) ? 'ahead' : 'behind' })
  })
  vi.stubGlobal('fetch', fetcher)

  for (let index = 0; index < snapshots.length; index++) {
    served = snapshots[index]
    if (index === 2) {
      unavailable = true
      await sync() // A failed compare cannot replace the checkpoint or retire R1.
      expect(offline).toBe(true)
      expect(await getCache('checkpoint')).toEqual(snapshots[1])
      expect((await changes()).map(event => event.operationId)).toEqual(['R1', 'D2'])
      unavailable = false
    }
    await sync()
    expect(offline).toBe(false)
    expect(await getCache('checkpoint')).toEqual(served)
    expect((await changes()).map(event => event.operationId)).toEqual(['D1', 'R1', 'D2'].slice(index))
    expect(articles()).toEqual([])
    expect(articles(true).map(entry => entry.path)).toEqual([otherArchive])
  }
  expect(fetcher.mock.calls.some(([input]) => String(input).includes(`/compare/${commits[2]}...${commits[1]}`))).toBe(true)
})

it('keeps the checkpoint, index, and archived entry when Pages serves a rolled-back snapshot or goes offline', async () => {
  await acceptSnapshot(deployed, [])
  const stale: Snapshot = { ...deployed, sourceCommit: '0'.repeat(40), documents: [document], trash: [] }
  const comparison = `https://api.github.com/repos/writer/notes/compare/${commit}...${stale.sourceCommit}?per_page=1`
  const fetcher = vi.fn<typeof fetch>(async input => {
    if (input === 'https://pages.example/index.json') return Response.json(stale)
    if (input === comparison) return Response.json({ status: 'behind' })
    throw new Error(`Unexpected request: ${input}`)
  })
  vi.stubGlobal('fetch', fetcher)
  await sync()
  expect(fetcher).toHaveBeenCalledWith('https://pages.example/index.json', expect.objectContaining({ cache: 'no-cache' }))
  expect(fetcher).toHaveBeenCalledWith(comparison, expect.objectContaining({
    credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/vnd.github+json' },
  }))
  expect(offline).toBe(true)
  expect(articles()).toEqual([])
  expect(articles(true).map(entry => entry.path)).toEqual([archive])
  expect(await getCache('checkpoint')).toEqual(deployed)
  expect(await getCache('index')).toEqual(deployed)

  await clearCache()
  expect(await getCache('index')).toBeUndefined()
  expect(await getCache('checkpoint')).toEqual(deployed)
  fetcher.mockRejectedValue(new Error('offline'))
  await sync()
  expect(articles(true).map(entry => entry.path)).toEqual([archive])
  expect(articles()).toEqual([])
})

it('keeps legacy soft-deleted docs in the trash listing without inventing an archive', async () => {
  const legacy = makeEntry('docs/legacy.md', serialize({ ...meta, deleted: true, deletedAt: '2020-01-01T00:00:00.000Z' }, '旧文'), blob)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    version: 1, sourceCommit: '0'.repeat(40), generatedAt: '', documents: [legacy],
  } satisfies Snapshot)))
  await sync()
  expect(articles()).toEqual([])
  expect(articles(true)).toEqual([legacy])
  expect(await getCache('checkpoint')).toMatchObject({ documents: [legacy] })
})

it('creates distinct permanent archive paths without changing the blob and restores only matching paths', () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('00000000-0000-4000-8000-000000000001')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
  const first = moveDraft(document, markdown)
  const second = moveDraft(document, markdown)
  expect([first.path, second.path]).toEqual([archive, otherArchive])
  expect([first.move?.sourceSha, second.move?.sourceSha]).toEqual([blob, blob])
  expect(first.move).toMatchObject({ source: path, target: archive, markdown })
  expect(moveDraft(archived, markdown).move).toMatchObject({ source: archive, target: path, sourceSha: blob, markdown })
  expect(() => moveDraft(makeEntry('docs/about.md', markdown, blob), markdown)).toThrow(/路径/)
  expect(() => moveDraft(archived, serialize({ ...meta, deleted: true }, '旧格式'))).toThrow(/deleted: true/)
})

it('persists an offline move draft without a PAT and hides a committed pending source', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  const draft = moveDraft(document, markdown)
  await expect(publishMove(draft, null, saveDraft)).rejects.toThrow(/Token/)
  expect(await getDraft(draft.id)).toMatchObject({
    id: draft.id, path: archive, baseSha: blob,
    move: { source: path, target: archive, sourceSha: blob, markdown },
  })
  expect(await changes()).toEqual([])

  draft.move!.commit = commit // The ref advanced, but the token is no longer available.
  await saveDraft(draft)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    version: 1, sourceCommit: '0'.repeat(40), generatedAt: '', documents: [document], trash: [],
  } satisfies Snapshot)))
  await sync()
  expect(articles()).toEqual([])
  expect(await getDraft(draft.id)).toMatchObject({ move: { commit, source: path, target: archive } })
  expect(await changes()).toEqual([])
  expect(() => checkMoveAbandon(draft)).toThrow(/不能安全删除/)
})

it('refuses stale-tab deletion after another tab checkpoints a move commit', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  const draft = moveDraft(document, markdown)
  await saveDraft(draft)
  const stale = structuredClone(draft)
  expect(() => checkMoveAbandon(stale)).not.toThrow()
  draft.move!.commit = commit
  await saveDraft(draft)
  expect(draft.saved).toBeGreaterThan(stale.saved)
  await expect(dropDraft(stale.id, stale.saved)).rejects.toThrow(/别处/)
  expect(await getDraft(draft.id)).toEqual(draft)
  expect(() => checkMoveAbandon(draft)).toThrow(/不能安全删除/)
})

it('recovers a lost ref response using the saved commit and finalizes the move exactly once', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  const draft = moveDraft(document, markdown)
  const moveDocument = vi.fn<GitHub['moveDocument']>()
    .mockImplementationOnce(async (_opts, onCommit) => {
      await onCommit(commit)
      throw new Error('ref response lost')
    })
    .mockResolvedValueOnce({ commit, blob })
  const client = { moveDocument } as unknown as GitHub
  await expect(publishMove(draft, client, saveDraft)).rejects.toThrow('ref response lost')
  const resumed = (await getDraft(draft.id))!
  expect(resumed.move?.commit).toBe(commit)
  expect(await changes()).toEqual([])

  const delta = await publishMove(resumed, client, saveDraft)
  expect(moveDocument.mock.calls.map(([opts]) => opts.expectedCommit)).toEqual([undefined, commit])
  expect(delta).toMatchObject({ entry: archived, removedPath: path, commit, operationId: draft.id, markdown })
  await finalize(resumed, delta)
  expect(await getDraft(draft.id)).toBeUndefined()
  const [stored] = await changes()
  expect(stored).toMatchObject({ ...delta, sequence: expect.any(Number) })
  await finalize(resumed, delta)
  expect(await changes()).toEqual([stored])
  await expect(finalize(resumed, { ...delta, commit: 'c'.repeat(40) })).rejects.toThrow(/别处/)
  expect(await changes()).toEqual([stored])
})

it('does not advance the ref or journal if persisting the move commit fails', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  const draft = moveDraft(document, markdown)
  let advanced = false
  const moveDocument = vi.fn<GitHub['moveDocument']>(async (_opts, onCommit) => {
    await onCommit(commit)
    advanced = true
    return { commit, blob }
  })
  await expect(publishMove(draft, { moveDocument } as unknown as GitHub, async value => {
    if (value.move?.commit) throw new Error('checkpoint failed')
    await saveDraft(value)
  })).rejects.toThrow('checkpoint failed')
  expect(advanced).toBe(false)
  expect(await getDraft(draft.id)).toMatchObject({ move: { source: path, target: archive, sourceSha: blob } })
  expect((await getDraft(draft.id))?.move?.commit).toBeUndefined()
  expect(await changes()).toEqual([])
})
