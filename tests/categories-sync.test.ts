// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  author: true,
  client: null as null | {
    addCategory: (name: string) => Promise<{ name: string; commit: string }>
    removeCategory?: (name: string, aboutPath: string, onCommit: (commit: string) => Promise<void>, expected?: string) => Promise<{ name: string; commit: string }>
    isIncluded?: (commit: string, source: string) => Promise<boolean>
  },
}))
vi.mock('../site/config', () => ({
  get authorEntry() { return state.author },
  config: { aboutPath: 'docs/about.md' },
  github: { username: 'writer', repo: 'notes', branch: 'main' },
  ready: false,
  scope: 'notes:test/categories-sync',
  url: (path: string) => `https://example.test/notes/${path}`,
}))
vi.mock('../site/services/auth', () => ({ api: () => state.client }))

import { scope } from '../site/config'
import { articles, categories, createCategory, deleteCategory, pendingCategories, sync } from '../site/services/repository'
import { acceptSnapshot, categoryJobs, confirmCategory, queueCategory } from '../site/services/storage'
import { CategoryInUseError } from '../site/services/github'
import { makeEntry } from '../site/shared/documents'
import type { Snapshot } from '../site/types'

const empty: Snapshot = { version: 1, documents: [], sourceCommit: '', generatedAt: '', categories: [] }
let deployed: Snapshot

beforeEach(async () => {
  state.author = true
  state.client = null
  deployed = empty
  await categoryJobs()
  const database = await openDB(scope)
  const tx = database.transaction(['drafts', 'changes', 'events', 'cache', 'categoryJobs'], 'readwrite')
  for (const name of ['drafts', 'changes', 'events', 'cache', 'categoryJobs'] as const) await tx.objectStore(name).clear()
  await tx.done
  database.close()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(url).toBe('https://example.test/notes/index.json')
    return Response.json(deployed)
  }))
})
afterEach(() => vi.unstubAllGlobals())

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
