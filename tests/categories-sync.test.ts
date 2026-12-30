// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  author: true,
  dbScope: 'notes:test/categories-sync',
  client: null as null | {
    addCategory: (name: string) => Promise<{ name: string; commit: string }>
    reorderCategories?: (names: string[], base: string[], unpublished?: string[], derived?: string[]) => Promise<{ commit: string; order: string[] }>
    removeCategory?: (name: string, aboutPath: string, onCommit: (commit: string) => Promise<void>, expected?: string) => Promise<{ name: string; commit: string }>
    isIncluded?: (commit: string, source: string) => Promise<boolean>
  },
}))
vi.mock('../site/config', () => ({
  get authorEntry() { return state.author },
  config: { aboutPath: 'docs/about.md' },
  github: { username: 'writer', repo: 'notes', branch: 'main' },
  ready: false,
  get scope() { return state.dbScope },
  url: (path: string) => `https://example.test/notes/${path}`,
}))
vi.mock('../site/services/auth', () => ({ api: () => state.client }))

import { scope } from '../site/config'
import { articles, categories, createCategory, deleteCategory, discardCategoryOrder, moveCategory, moveCategoryBefore, offline, pendingCategories, pendingCategoryOrder, saveCategoryOrder, sync } from '../site/services/repository'
import { acceptSnapshot, beginCategoryOrder, categoryJobs, categoryOrder, confirmCategory, confirmCategoryOrder, dropCategoryOrder, failCategoryOrder, getCache, queueCategory, queueCategoryOrder } from '../site/services/storage'
import { CategoryInUseError } from '../site/services/github'
import { makeEntry } from '../site/shared/documents'
import type { Snapshot } from '../site/types'

const empty: Snapshot = { version: 1, documents: [], sourceCommit: '', generatedAt: '', categories: [] }
let deployed: Snapshot

beforeEach(async () => {
  state.author = true
  state.client = null
  state.dbScope = 'notes:test/categories-sync'
  deployed = empty
  await categoryJobs()
  const database = await openDB(scope)
  const tx = database.transaction(['drafts', 'changes', 'events', 'cache', 'categoryJobs', 'categoryOrder'], 'readwrite')
  for (const name of ['drafts', 'changes', 'events', 'cache', 'categoryJobs', 'categoryOrder'] as const) await tx.objectStore(name).clear()
  await tx.done
  database.close()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(url).toBe('https://example.test/notes/index.json')
    return Response.json(deployed)
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps an offline author category through reload-like sync, but hides it from public readers', async () => {
  await sync()
  await expect(createCategory('离线分类')).rejects.toThrow(/本地/)
  expect(categories()).toEqual(['离线分类'])
  expect(pendingCategories()).toMatchObject([{ name: '离线分类', action: 'add', id: expect.any(String) }])
  await sync()
  expect(categories()).toEqual(['离线分类'])
  state.author = false
  await sync()
  expect(categories()).toEqual([])
  expect(pendingCategories()).toEqual([])
  expect(await categoryJobs()).toMatchObject([{ name: '离线分类', action: 'add' }])
})

it('retries a failed category write and waits for a deployed snapshot before retiring its job', async () => {
  await sync()
  state.client = { addCategory: vi.fn().mockRejectedValue(new Error('offline')) }
  await expect(createCategory(' Dev ')).rejects.toThrow('offline')
  expect(await categoryJobs()).toMatchObject([{ name: 'Dev', action: 'add', id: expect.any(String) }])
  const commit = 'a'.repeat(40)
  state.client = { addCategory: vi.fn().mockResolvedValue({ name: 'Dev', commit }) }
  expect(await createCategory('dev')).toBe('Dev')
  expect(state.client.addCategory).toHaveBeenCalledExactlyOnceWith('Dev')
  expect(pendingCategories()).toMatchObject([{ name: 'Dev', action: 'add', commit }])
  state.client = null
  await sync()
  expect(categories()).toEqual(['Dev'])
  expect(await categoryJobs()).toHaveLength(1)
  deployed = { ...empty, sourceCommit: commit, categories: ['Dev'] }
  await sync()
  expect(categories()).toEqual(['Dev'])
  expect(pendingCategories()).toEqual([])
  expect(await categoryJobs()).toEqual([])
  state.author = false
  await sync()
  expect(categories()).toEqual(['Dev'])
})

it('accepts legacy add jobs saved before category task identities existed', async () => {
  const database=await openDB(scope)
  await database.put('categoryJobs',{ name: '旧分类' },'旧分类')
  database.close()
  deployed={ ...empty, categories: ['旧分类'] }
  await sync()
  expect(categories()).toEqual(['旧分类'])
  expect(pendingCategories()).toEqual([])
  expect(await categoryJobs()).toEqual([])
})

it('merges deployed article categories while excluding deleted documents and the about page', async () => {
  const note = (path: string, category: string, deleted = false) => makeEntry(path,
    `---\ntitle: 笔记\ncategory: ${category}\ndeleted: ${deleted}\n---\n正文`, path)
  deployed = { ...empty, categories: ['空分类'], documents: [
    note('docs/live.md', '文档分类'), note('docs/deleted.md', '旧分类', true),
  ], about: note('docs/about.md', '站务') }
  state.author = false
  await sync()
  expect(categories()).toEqual(['文档分类', '空分类'].sort((a, b) => a.localeCompare(b, 'zh-CN')))
})

it('refuses to delete a category with local published documents before queuing a job', async () => {
  deployed = { ...empty, categories: ['写作'], documents: [makeEntry('docs/live.md',
    '---\ntitle: 笔记\ncategory: 写作\n---\n正文', 'blob')] }
  await sync()
  const removeCategory = vi.fn()
  state.client = { addCategory: vi.fn(), removeCategory }
  await expect(deleteCategory('写作')).rejects.toBeInstanceOf(CategoryInUseError)
  expect(removeCategory).not.toHaveBeenCalled()
  expect(await categoryJobs()).toEqual([])
  expect(articles()).toHaveLength(1)
  expect(categories()).toEqual(['写作'])
})

it('restores a category when a remotely added document blocks its deletion', async () => {
  deployed = { ...empty, categories: ['写作'] }
  await sync()
  state.client = { addCategory: vi.fn(), removeCategory: vi.fn().mockRejectedValue(new CategoryInUseError()) }
  await expect(deleteCategory('写作')).rejects.toBeInstanceOf(CategoryInUseError)
  expect(categories()).toEqual(['写作'])
  expect(await categoryJobs()).toEqual([])
})

it('keeps a delete intent through failures and stale snapshots, retiring only after verified deployment', async () => {
  const commit = 'b'.repeat(40)
  deployed = { ...empty, categories: ['空类'] }
  await sync()
  await expect(deleteCategory('空类')).rejects.toThrow(/令牌/)
  expect(categories()).toEqual([])
  expect(pendingCategories()).toMatchObject([{ name: '空类', action: 'delete' }])
  state.client = { addCategory: vi.fn(), removeCategory: vi.fn(async (name, aboutPath, onCommit) => {
    expect(name).toBe('空类')
    expect(aboutPath).toBe('docs/about.md')
    await onCommit(commit)
    return { name, commit }
  }) }
  await deleteCategory('空类')
  expect(pendingCategories()).toMatchObject([{ name: '空类', action: 'delete', commit, applied: true }])
  await expect(createCategory('空类')).rejects.toThrow(/正在删除/)
  await sync()
  expect(categories()).toEqual([])
  expect(await categoryJobs()).toHaveLength(1)
  state.author = false
  await sync()
  expect(categories()).toEqual(['空类'])
  expect(pendingCategories()).toEqual([])
  state.author = true
  deployed = { ...empty, sourceCommit: commit, categories: [] }
  await sync()
  expect(categories()).toEqual([])
  expect(pendingCategories()).toEqual([])
  expect(await categoryJobs()).toEqual([])
  state.author = false
  await sync()
  expect(categories()).toEqual([])
})

it('retains an unverified deletion commit for safe retry after a lost response', async () => {
  deployed = { ...empty, categories: ['空类'] }
  await sync()
  const commit='f'.repeat(40)
  state.client = { addCategory: vi.fn(), removeCategory: vi.fn(async (_name, _path, onCommit) => {
    await onCommit(commit)
    throw new Error('lost response')
  }) }
  await expect(deleteCategory('空类')).rejects.toThrow('lost response')
  expect(pendingCategories()).toMatchObject([{ name: '空类', action: 'delete', commit, applied: false }])
  state.client.removeCategory = vi.fn(async (name, _path, _onCommit, expected) => {
    expect(expected).toBe(commit)
    return { name, commit }
  })
  await deleteCategory('空类')
  expect(pendingCategories()).toMatchObject([{ name: '空类', action: 'delete', commit, applied: true }])
})

it('does not retire a deletion until both the commit is included and the category is absent', async () => {
  const commit = 'c'.repeat(40), later = 'd'.repeat(40)
  deployed = { ...empty, categories: ['空类'] }
  await sync()
  state.client = { addCategory: vi.fn(), removeCategory: vi.fn(async (name, _path, onCommit) => {
    await onCommit(commit)
    return { name, commit }
  }), isIncluded: vi.fn().mockResolvedValue(true) }
  await deleteCategory('空类')
  deployed = { ...empty, sourceCommit: later, categories: ['空类'] }
  await sync()
  expect(await categoryJobs()).toHaveLength(1)
  expect(categories()).toEqual([])
  deployed = { ...empty, sourceCommit: commit, categories: [] }
  await sync()
  expect(await categoryJobs()).toEqual([])
})

it('does not confirm or retire another tab’s replacement task', async () => {
  const first=await queueCategory('草稿'), commit='a'.repeat(40)
  const second=await queueCategory('草稿','delete')
  expect(await confirmCategory(first,commit)).toBe(false)
  expect(await confirmCategory(second,commit)).toBe(true)
  const newer=await queueCategory('草稿','delete')
  expect(newer).toEqual({ ...second, commit, applied: true })
  await acceptSnapshot({ ...empty, sourceCommit: commit },[],undefined,[first])
  expect(await categoryJobs()).toMatchObject([{ action: 'delete', commit }])
})

it('keeps an author reorder through refresh but exposes only the deployed order to readers', async () => {
  deployed = { ...empty, categories: ['写作', '工具', '技术'] }
  await sync()
  await expect(moveCategory('工具', -1)).rejects.toThrow(/令牌/)
  state.client = { addCategory: vi.fn(), reorderCategories: vi.fn() }
  await moveCategory('工具', -1)
  expect(categories()).toEqual(['工具', '写作', '技术'])
  expect(pendingCategoryOrder()).toMatchObject({
    id: expect.any(String), status: 'draft', names: ['工具', '写作', '技术'], base: ['写作', '工具', '技术'],
  })
  await expect(createCategory('新分类')).rejects.toThrow(/排序/)
  await expect(deleteCategory('技术')).rejects.toThrow(/排序/)
  expect(await categoryJobs()).toEqual([])
  await sync()
  expect(categories()).toEqual(['工具', '写作', '技术'])
  state.author = false
  await sync()
  expect(categories()).toEqual(['写作', '工具', '技术'])
  expect(pendingCategoryOrder()).toBeUndefined()
  expect(await categoryOrder()).toMatchObject({ status: 'draft' })
  state.author = true
  await sync()
  expect(categories()).toEqual(['工具', '写作', '技术'])
  await discardCategoryOrder()
  expect(pendingCategoryOrder()).toBeUndefined()
  expect(categories()).toEqual(['写作', '工具', '技术'])
})

it('inserts a dragged category before its target, restores the baseline, and saves one draft for readers', async () => {
  const baseline=['A','B','C','D','E'],commit='c'.repeat(40)
  const reorderCategories=vi.fn().mockResolvedValue({commit,order:['B','C','D','E','A']})
  deployed={...empty,categories:baseline}
  state.client={addCategory:vi.fn(),reorderCategories}
  await sync()
  await moveCategoryBefore('E','B')
  expect(categories()).toEqual(['A','E','B','C','D'])
  const first=pendingCategoryOrder()!
  expect(first).toMatchObject({status:'draft',base:baseline,names:['A','E','B','C','D']})
  await moveCategoryBefore('E','B')
  await moveCategoryBefore('E','E')
  expect(pendingCategoryOrder()).toEqual(first)
  await expect(moveCategoryBefore('E','absent')).rejects.toThrow(/变化/)
  expect(pendingCategoryOrder()).toEqual(first)
  await moveCategoryBefore('E','A')
  expect(categories()).toEqual(['E','A','B','C','D'])
  await moveCategoryBefore('E')
  expect(categories()).toEqual(baseline)
  expect(pendingCategoryOrder()).toBeUndefined()
  await moveCategoryBefore('A')
  expect(categories()).toEqual(['B','C','D','E','A'])
  await sync()
  expect(categories()).toEqual(['B','C','D','E','A'])
  state.author=false
  await sync()
  expect(categories()).toEqual(baseline)
  await expect(moveCategoryBefore('B','A')).rejects.toThrow(/令牌/)
  state.author=true
  await sync()
  await saveCategoryOrder()
  expect(reorderCategories).toHaveBeenCalledExactlyOnceWith(['B','C','D','E','A'],baseline,[],[])
  await expect(moveCategoryBefore('B','E')).rejects.toThrow(/核对/)
  state.author=false
  await sync()
  expect(categories()).toEqual(baseline)
  deployed={...empty,sourceCommit:commit,categories:['B','C','D','E','A']}
  await sync()
  expect(categories()).toEqual(['B','C','D','E','A'])
  state.author=true
  await sync()
  expect(pendingCategoryOrder()).toBeUndefined()
})

it('removes an untouched order draft when its second move restores the starting order', async () => {
  deployed = { ...empty, categories: ['A', 'B', 'C'] }
  state.client = { addCategory: vi.fn().mockResolvedValue({ name: 'D', commit: 'e'.repeat(40) }),
    reorderCategories: vi.fn() }
  await sync()
  await moveCategory('B', -1)
  expect(pendingCategoryOrder()).toMatchObject({ status: 'draft', names: ['B', 'A', 'C'] })
  await moveCategory('B', 1)
  expect(categories()).toEqual(['A', 'B', 'C'])
  expect(pendingCategoryOrder()).toBeUndefined()
  expect(await categoryOrder()).toBeUndefined()
  await expect(saveCategoryOrder()).rejects.toThrow(/没有待保存/)
  expect(await createCategory('D')).toBe('D')
})

it('retries a failed order save, then retires it only after its ordered commit deploys', async () => {
  const commit = '1'.repeat(40)
  deployed = { ...empty, categories: ['写作', '工具', '技术'] }
  state.client = { addCategory: vi.fn(), reorderCategories: vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ commit, order: ['工具', '写作', '技术'] }) }
  await sync()
  await moveCategory('工具', -1)
  await expect(saveCategoryOrder()).rejects.toThrow('offline')
  expect(pendingCategoryOrder()).toMatchObject({ status: 'draft', attempted: true, names: ['工具', '写作', '技术'] })
  await sync()
  expect(categories()).toEqual(['工具', '写作', '技术'])
  await saveCategoryOrder()
  expect(state.client.reorderCategories).toHaveBeenCalledTimes(2)
  expect(state.client.reorderCategories).toHaveBeenCalledWith(['工具', '写作', '技术'], ['写作', '工具', '技术'], [], [])
  expect(pendingCategoryOrder()).toMatchObject({ status: 'committed', commit })
  await expect(moveCategory('写作', 1)).rejects.toThrow(/核对/)
  await expect(discardCategoryOrder()).rejects.toThrow(/已提交/)
  await sync()
  expect(await categoryOrder()).toMatchObject({ status: 'committed', commit })
  expect(categories()).toEqual(['工具', '写作', '技术'])
  state.author = false
  await sync()
  expect(categories()).toEqual(['写作', '工具', '技术'])
  state.author = true
  deployed = { ...empty, sourceCommit: commit, categories: ['工具', '写作', '技术'] }
  await sync()
  expect(await categoryOrder()).toBeUndefined()
  expect(pendingCategoryOrder()).toBeUndefined()
  expect(categories()).toEqual(['工具', '写作', '技术'])
})

it('resumes a persisted saving order job after its 45-second lease expires', async () => {
  const commit = 'a'.repeat(40)
  deployed = { ...empty, categories: ['A', 'B'] }
  await sync()
  const draft = await queueCategoryOrder(['B', 'A'], ['A', 'B'])
  const database = await openDB(scope)
  await database.put('categoryOrder', { ...draft, status: 'saving', attempted: true,
    started: Date.now() - 60_000 }, 'current')
  database.close()
  const reorderCategories = vi.fn().mockResolvedValue({ commit, order: ['B', 'A'] })
  state.client = { addCategory: vi.fn(), reorderCategories }
  await sync()
  expect(pendingCategoryOrder()).toMatchObject({ status: 'saving', id: draft.id })
  await saveCategoryOrder()
  expect(reorderCategories).toHaveBeenCalledExactlyOnceWith(['B', 'A'], ['A', 'B'], [], [])
  expect(pendingCategoryOrder()).toMatchObject({ status: 'committed', commit })
  deployed = { ...empty, sourceCommit: commit, categories: ['B', 'A'] }
  await sync()
  expect(pendingCategoryOrder()).toBeUndefined()
})

it('expands a draft baseline when a live document introduces a category during refresh', async () => {
  const commit = '5'.repeat(40)
  deployed = { ...empty, categories: ['B', 'C'] }
  const reorderCategories = vi.fn().mockResolvedValue({ commit, order: ['C', 'D', 'B'] })
  state.client = { addCategory: vi.fn(), reorderCategories }
  await sync()
  await moveCategory('C', -1)
  expect(pendingCategoryOrder()).toMatchObject({ names: ['C', 'B'], base: ['B', 'C'] })
  const entry = makeEntry('docs/new.md', '---\ncategory: D\n---\n新增文档', 'blob')
  deployed = { ...empty, categories: ['B', 'C'], documents: [entry] }
  await sync()
  expect(categories()).toEqual(['C', 'B', 'D'])
  await moveCategory('D', -1)
  const job = pendingCategoryOrder()!
  expect(job).toMatchObject({ names: ['C', 'D', 'B'], base: ['B', 'C', 'D'] })
  await saveCategoryOrder()
  expect(reorderCategories).toHaveBeenCalledExactlyOnceWith(job.names, job.base, [], ['D'])
})

it('saves an order containing a newly committed local category that sorts before old categories', async () => {
  const addCommit = '3'.repeat(40), orderCommit = '4'.repeat(40)
  deployed = { ...empty, categories: ['B', 'C'] }
  const reorderCategories = vi.fn().mockResolvedValue({ commit: orderCommit, order: ['B', 'A', 'C'] })
  state.client = { addCategory: vi.fn().mockResolvedValue({ name: 'A', commit: addCommit }), reorderCategories }
  await sync()
  expect(await createCategory('A')).toBe('A')
  const before = categories()
  expect(before).toEqual(['B', 'C', 'A'])
  expect(pendingCategories()).toMatchObject([{ name: 'A', action: 'add', commit: addCommit }])
  await moveCategory('A', -1)
  const job = pendingCategoryOrder()!
  expect(job).toMatchObject({ status: 'draft', names: ['B', 'A', 'C'], base: before, unpublished: ['A'] })
  await saveCategoryOrder()
  expect(reorderCategories).toHaveBeenCalledExactlyOnceWith(job.names, job.base, ['A'], [])
  expect(pendingCategoryOrder()).toMatchObject({ status: 'committed', commit: orderCommit })
})

it('marks a deployed reorder as conflicted if the commit is included but order differs', async () => {
  const commit = '2'.repeat(40)
  deployed = { ...empty, categories: ['写作', '工具', '技术'] }
  state.client = { addCategory: vi.fn(), reorderCategories: vi.fn().mockResolvedValue({
    commit, order: ['工具', '写作', '技术'],
  }) }
  await sync()
  await moveCategory('工具', -1)
  await saveCategoryOrder()
  deployed = { ...empty, sourceCommit: commit, categories: ['写作', '技术', '工具'] }
  await sync()
  expect(pendingCategoryOrder()).toMatchObject({ status: 'conflict', commit })
  expect(await categoryOrder()).toMatchObject({ status: 'conflict', commit })
  expect(categories()).toEqual(['写作', '技术', '工具'])
  await expect(moveCategory('工具', -1)).rejects.toThrow(/核对/)
  await expect(saveCategoryOrder()).rejects.toThrow(/等待/)
  state.author = false
  await sync()
  expect(categories()).toEqual(['写作', '技术', '工具'])
  expect(pendingCategoryOrder()).toBeUndefined()
  state.author = true
  await sync()
  await discardCategoryOrder()
  expect(await categoryOrder()).toBeUndefined()
  expect(categories()).toEqual(['写作', '技术', '工具'])
})

it('does not expose an unusable in-memory conflict when a checkpoint CAS rejects the snapshot', async () => {
  const initial = '6'.repeat(40), ordered = '7'.repeat(40)
  const fresh = '8'.repeat(40), competing = '9'.repeat(40)
  deployed = { ...empty, sourceCommit: initial, categories: ['A', 'B'] }
  await sync()
  let injected = false
  const isIncluded = vi.fn(async (from: string, head: string) => {
    if (!injected && from === initial && head === fresh) {
      injected = true
      await acceptSnapshot({ ...empty, sourceCommit: competing, categories: ['A', 'B'] }, [], initial)
    }
    return true
  })
  state.client = { addCategory: vi.fn(), reorderCategories: vi.fn().mockResolvedValue({
    commit: ordered, order: ['B', 'A'],
  }), isIncluded }
  await moveCategory('B', -1)
  await saveCategoryOrder()
  deployed = { ...empty, sourceCommit: fresh, categories: ['A', 'B'] }
  await sync()
  expect(injected).toBe(true)
  expect(offline).toBe(true)
  expect(await getCache('checkpoint')).toMatchObject({ sourceCommit: competing })
  expect(await categoryOrder()).toMatchObject({ status: 'committed', commit: ordered })
  expect(pendingCategoryOrder()).toMatchObject({ status: 'committed', commit: ordered })
  await expect(discardCategoryOrder()).rejects.toThrow(/已提交/)
})

it('serializes order drafts with CAS and retains the original baseline across local moves', async () => {
  const baseline = ['甲', '乙', '丙']
  const first = await queueCategoryOrder(['乙', '甲', '丙'], baseline)
  const replacement = await queueCategoryOrder(['乙', '丙', '甲'], ['wrong baseline'], first.id)
  expect(replacement).toMatchObject({
    names: ['乙', '丙', '甲'], base: baseline, status: 'draft', attempted: undefined,
  })
  expect(replacement.id).not.toBe(first.id)
  await expect(queueCategoryOrder(baseline, baseline, first.id)).rejects.toThrow(/别处更新/)
  await expect(queueCategoryOrder(['甲', '甲'], baseline, replacement.id)).rejects.toThrow(/重复/)
  await expect(queueCategoryOrder(['bad/name'], baseline, replacement.id)).rejects.toThrow(/分类名称/)
  expect(await categoryOrder()).toEqual(replacement)
  const saving = await beginCategoryOrder(replacement)
  expect(saving).toMatchObject({ status: 'saving', attempted: true, started: expect.any(Number) })
  await expect(beginCategoryOrder(replacement)).rejects.toThrow(/正在提交/)
  await expect(dropCategoryOrder(saving)).rejects.toThrow(/已提交/)
  expect(await confirmCategoryOrder(first, 'a'.repeat(40))).toBe(false)
  await failCategoryOrder(first)
  expect(await categoryOrder()).toEqual(saving)
  await failCategoryOrder(saving)
  expect(await categoryOrder()).toMatchObject({ status: 'draft', attempted: true, started: undefined })
  await dropCategoryOrder(replacement)
  expect(await categoryOrder()).toBeUndefined()
})

it('does not let a stale tab confirm or fail a later saving attempt with the same task id', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const job = await queueCategoryOrder(['乙', '甲'], ['甲', '乙'])
  const original = await beginCategoryOrder(job)
  clock.mockReturnValue(160_000)
  const retried = await beginCategoryOrder(original)
  expect(retried.id).toBe(original.id)
  expect(retried.started).not.toBe(original.started)
  expect(await confirmCategoryOrder(original, 'a'.repeat(40))).toBe(false)
  await failCategoryOrder(original)
  expect(await categoryOrder()).toEqual(retried)
  expect(await confirmCategoryOrder(retried, 'b'.repeat(40))).toBe(true)
  expect(await categoryOrder()).toMatchObject({ status: 'committed', commit: 'b'.repeat(40), attempted: true })
  await expect(dropCategoryOrder(retried)).rejects.toThrow(/已提交/)
})

it('accepts order snapshots atomically without retiring another tab’s replacement job', async () => {
  const database = await openDB(scope)
  expect(database.version).toBe(4)
  expect(database.objectStoreNames.contains('categoryOrder')).toBe(true)
  database.close()
  const first = await queueCategoryOrder(['乙', '甲'], ['甲', '乙'])
  const second = await queueCategoryOrder(['甲', '乙'], ['甲', '乙'], first.id)
  const commit = 'c'.repeat(40)
  await acceptSnapshot({ ...empty, sourceCommit: commit, categories: ['乙', '甲'] }, [], undefined, [],
    { job: { ...first, status: 'committed', commit }, status: 'retired' })
  expect(await categoryOrder()).toEqual(second)
  expect((await getCache('checkpoint'))).toMatchObject({ sourceCommit: commit })
  await expect(acceptSnapshot({ ...empty, sourceCommit: 'd'.repeat(40) }, [], 'wrong', [],
    { job: { ...second, status: 'committed', commit }, status: 'retired' })).rejects.toThrow(/索引已在别处更新/)
  expect((await getCache('checkpoint'))).toMatchObject({ sourceCommit: commit })
  expect(await categoryOrder()).toEqual(second)
})

it('rejects a blocked v3 to v4 IndexedDB upgrade with instructions instead of hanging', async () => {
  const legacyScope = `notes:test/blocked-migration-${crypto.randomUUID()}`
  const legacy = await openDB(legacyScope, 3, {
    upgrade(database) {
      for (const name of ['drafts', 'changes', 'cache', 'categoryJobs']) database.createObjectStore(name)
      database.createObjectStore('events', { autoIncrement: true })
        .createIndex('operationId', 'operationId', { unique: true })
    },
  })
  state.dbScope = legacyScope
  vi.resetModules()
  let guard: ReturnType<typeof setTimeout> | undefined
  try {
    const upgraded = await import('../site/services/storage')
    const bounded = Promise.race([
      upgraded.categoryJobs(),
      new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('Upgrade remained pending beyond the timeout')), 8_500)
      }),
    ])
    await expect(bounded).rejects.toThrow(/数据库升级受阻.*关闭其他.*刷新/)
  } finally {
    if (guard) clearTimeout(guard)
    legacy.close()
    state.dbScope = 'notes:test/categories-sync'
    vi.resetModules()
  }
}, 15000)

it('upgrades existing v3 category jobs to the v4 order store without losing the old queue', async () => {
  const legacyScope = `notes:test/category-migration-${crypto.randomUUID()}`
  const legacy = await openDB(legacyScope, 3, {
    upgrade(database) {
      for (const name of ['drafts', 'changes', 'cache', 'categoryJobs']) database.createObjectStore(name)
      database.createObjectStore('events', { autoIncrement: true })
        .createIndex('operationId', 'operationId', { unique: true })
    },
  })
  await legacy.put('categoryJobs', { name: '旧分类', action: 'add', id: 'legacy' }, '旧分类')
  legacy.close()
  state.dbScope = legacyScope
  vi.resetModules()
  try {
    const upgraded = await import('../site/services/storage')
    expect(await upgraded.categoryJobs()).toMatchObject([{ name: '旧分类', id: 'legacy' }])
    expect(await upgraded.categoryOrder()).toBeUndefined()
    expect(await upgraded.queueCategoryOrder(['乙', '甲'], ['甲', '乙']))
      .toMatchObject({ names: ['乙', '甲'], status: 'draft' })
    const database = await openDB(legacyScope)
    expect(database.version).toBe(4)
    expect(database.objectStoreNames.contains('categoryOrder')).toBe(true)
    database.close()
    expect(await upgraded.categoryJobs()).toMatchObject([{ name: '旧分类', id: 'legacy' }])
  } finally {
    state.dbScope = 'notes:test/categories-sync'
    vi.resetModules()
  }
})
