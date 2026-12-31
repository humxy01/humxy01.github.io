export type Kind = 'note'
export const kinds: Record<Kind, string> = { note: '技术笔记' }
export interface Repo { username: string; repo: string; branch: string }
export interface Meta {
  slug: string; title: string; type: Kind; summary: string; category: string; tags: string[]
  created: string; updated: string; deleted: boolean; pinned?: boolean; deletedAt?: string
}
export interface Entry extends Meta {
  path: string; contentSha: string; searchText: string; cover: string; imageCount: number; wordCount: number; language: string
  preview?: string
}
export interface Snapshot { version: number; sourceCommit: string; generatedAt: string; documents: Entry[]; trash?: Entry[]; about?: Entry; categories?: string[] }
export interface CategoryJob { name: string; action?: 'add' | 'delete'; id?: string; commit?: string; applied?: boolean }
export interface CategoryOrderJob { id: string; names: string[]; base: string[]; status: 'draft' | 'saving' | 'committed' | 'conflict'; started?: number; commit?: string; attempted?: boolean; unpublished?: string[] }
export interface Attachment { path: string; blob: Blob }
export interface Job { id: string; markdown: string; branch?: string; base?: string; uploaded: string[] }
export interface MoveJob { source: string; target: string; sourceSha: string; markdown: string; commit?: string }
export interface Draft {
  id: string; meta: Meta; body: string; path: string; baseSha?: string; attachments: Attachment[]; saved: number; job?: Job; move?: MoveJob
  pendingImport?: boolean; importedAt?: number; pin?: { markdown: string; meta: Meta }
}
export interface Delta { cleanupBranch?:string; entry: Entry; markdown: string; commit: string; attachments: Attachment[]; removedPath?: string; operationId?: string; sequence?: number }
