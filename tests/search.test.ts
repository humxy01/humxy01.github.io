import { describe, expect, it } from 'vitest'
import { makeEntry } from '../site/shared/documents'
import { search } from '../site/services/search'

const older = makeEntry('docs/guide.md', `---
type: walkthrough
title: Git 入门
category: 工具
tags: [版本管理]
updated: 2026-01-01
---
${'说明'.repeat(100)}

\`\`\`bash
git status --short
\`\`\``, 'one')
const newer = makeEntry('docs/note.md', '---\nupdated: 2026-02-01\ntitle: 速查\n---\nGit 笔记', 'two')
const entries = [older, newer, { ...newer, deleted: true }]
const find = (params: Record<string, string>) => search(entries, new URLSearchParams(params))

describe('search', () => {
  it('prioritizes title hits over more recent body hits, ignoring case', () => {
    expect(find({ q: ' gIT ' }).map(hit => hit.entry)).toEqual([older, newer])
  })

  it('matches code and returns the excerpt surrounding the hit', () => {
    const hits = find({ q: 'STATUS --short' })
    expect(hits).toHaveLength(1)
    expect(hits[0].snippet).toContain('git status --short')
    expect(hits[0].snippet).not.toContain('说明'.repeat(100))
    expect(find({ q: 'status missing' })).toHaveLength(0)
  })

  it('intersects all selected filters with the query', () => {
    const filters = { category: '工具', tag: '版本管理', q: 'Git' }
    expect(find(filters).map(hit => hit.entry)).toEqual([older])
    for (const field of Object.keys(filters)) expect(find({ ...filters, [field]: 'other' })).toEqual([])
    expect(search([{...older,category:'Dev'}],new URLSearchParams({category:'dev'}))).toHaveLength(1)
    expect(find({...filters,type:'walkthrough'}).map(hit=>hit.entry)).toEqual([older])
  })

  it('hides deleted entries, sorts descending and leaves its input alone', () => {
    expect(find({}).map(hit => hit.entry)).toEqual([newer, older])
    expect(find({ sort: 'updated' })[0].entry).toBe(newer)
    expect(find({ sort: 'words' })[0].entry).toBe(older)
    expect(entries[0]).toBe(older)
  })
})
