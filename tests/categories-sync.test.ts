// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  author: true,
  client: null as null | { addCategory: (name: string) => Promise<{ name: string; commit: string }> },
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
import { categories, createCategory, pendingCategories, sync } from '../site/services/repository'
import { categoryJobs } from '../site/services/storage'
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
  expect(pendingCategories()).toEqual([{ name: '离线分类' }])
  await sync()
  expect(categories()).toEqual(['离线分类'])
  state.author = false
  await sync()
  expect(categories()).toEqual([])
  expect(pendingCategories()).toEqual([])
  expect(await categoryJobs()).toEqual([{ name: '离线分类' }])
})

it('retries a failed category write and waits for a deployed snapshot before retiring its job', async () => {
  await sync()
  state.client = { addCategory: vi.fn().mockRejectedValue(new Error('offline')) }
  await expect(createCategory(' Dev ')).rejects.toThrow('offline')
  expect(await categoryJobs()).toEqual([{ name: 'Dev' }])
  const commit = 'a'.repeat(40)
  state.client = { addCategory: vi.fn().mockResolvedValue({ name: 'Dev', commit }) }
  expect(await createCategory('dev')).toBe('Dev')
  expect(state.client.addCategory).toHaveBeenCalledExactlyOnceWith('Dev')
  expect(pendingCategories()).toEqual([{ name: 'Dev', commit }])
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
