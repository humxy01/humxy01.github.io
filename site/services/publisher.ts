import siteConfig from '../../site.config.json'
import type { Attachment, Delta, Draft, Job } from '../types'
import { normalizeCategory } from '../shared/categories'
import { serialize, makeEntry, imagePaths, parse, patchPinnedMarkdown } from '../shared/documents'
import { GitHub, GitHubError } from './github'

function checkBranch(job: Job) {
  if (job.branch !== undefined && job.branch !== `notes-${job.id}`) throw new Error('临时分支与任务不匹配')
}

export async function cancel(draft: Draft, api: GitHub): Promise<void> {
  if (!draft.job) return
  checkBranch(draft.job)
  if (draft.job.branch) await api.removeStage(draft.job.branch)
  delete draft.job
}

// Git uses the hash of the header and the raw bytes, not the base64 payload.
async function blobSha(blob: Blob) {
  const data = new Blob([`blob ${blob.size}\0`, blob])
  const digest = await crypto.subtle.digest('SHA-1', await data.arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function conflict(): never {
  throw new Error('文档冲突：远端已修改，请保留草稿并核对最新版本')
}

export async function publish(draft: Draft, api: GitHub | null, save: (draft: Draft) => Promise<void>, sourceMarkdown?: string, aboutPath = siteConfig.aboutPath): Promise<Delta> {
  await save(draft)
  if (!api) throw new Error('草稿已保存，请先配置 GitHub Token')
  const { path, meta, body, baseSha } = draft
  if (!/^[a-z0-9_-]+$/.test(meta.slug) || path !== `docs/${meta.slug}.md`) throw new Error('无效的文档路径')
  if (!meta.title.trim()) throw new Error('请填写标题')
  if (!baseSha && sourceMarkdown===undefined && path!==aboutPath) {
    try { normalizeCategory(meta.category) } catch { throw new Error('请先选择分类') }
  }
  let markdown = sourceMarkdown ?? serialize(meta, body)
  if (sourceMarkdown !== undefined) {
    const patched = parse(sourceMarkdown)
    if (patched.body !== body || patched.meta.pinned !== meta.pinned) throw new Error('置顶修改与原文不一致。')
  }
  if (draft.job?.markdown && draft.job.markdown !== markdown) {
    const frozen = parse(draft.job.markdown)
    if (frozen.body === body && serialize(frozen.meta as Draft['meta'], body) === markdown) {
      markdown = draft.job.markdown // Resume a legacy frozen job without changing its staged bytes.
    }
  }
  const entry = makeEntry(path, markdown, '')
  const images = new Set(imagePaths(body))
  const attachments = draft.attachments.filter(a => images.has(a.path))
  if (sourceMarkdown !== undefined && attachments.length) throw new Error('置顶修改不能同时上传图片。')
  const local = new Map(attachments.map(a => [a.path, a]))
  if (local.size !== attachments.length || attachments.some(a => a.path.split('/')[2] !== meta.slug)) {
    throw new Error('图片路径与文档不匹配')
  }

  const job: Job = draft.job ??= { id: crypto.randomUUID(), markdown, uploaded: [] }
  checkBranch(job)
  if (job.markdown !== markdown) throw new Error('草稿已更改，请先取消上次发布')
  await save(draft)

  async function attempt(client: GitHub): Promise<{ commit: string; blob: string }> {
    const base = await client.head()
    const current = await client.readAt(path, base)
    // A lost response may mean the previous write actually succeeded. Never
    // substitute a newly observed SHA for the version the author edited.
    if (current?.markdown !== markdown && current?.sha !== baseSha) conflict()
    if (sourceMarkdown !== undefined && (!baseSha || !current ||
        (current.markdown !== markdown && patchPinnedMarkdown(current.markdown,meta.pinned===true) !== markdown))) conflict()
    const missing: Attachment[] = []
    if (sourceMarkdown === undefined) for (const src of images) {
      const attachment = local.get(src)
      const remote = await client.imageSha(src, base)
      if (!remote) {
        if (!attachment) throw new Error(`远端图片不存在：${src}`)
        missing.push(attachment)
      } else if (attachment && remote !== await blobSha(attachment.blob)) {
        throw new Error(`图片路径冲突：${src}`)
      }
    }
    if (current?.markdown === markdown && !missing.length) return { commit: base, blob: current.sha }
    if (sourceMarkdown !== undefined || !images.size) return client.put(path, markdown, baseSha)

    // Stage even references to existing images: the non-forced update also
    // protects against an image being deleted between validation and publish.
    if (job.branch && job.base !== base) {
      await client.removeStage(job.branch)
      delete job.branch
    }
    let tip = job.branch ? await client.stageHead(job.branch) : null
    const branch = `notes-${job.id}`
    if (!tip) {
      job.branch = branch
      job.base = base
      job.uploaded = []
      await save(draft) // persist the cleanup handle before creating the ref
      await client.createStage(branch, base)
      tip = base
    }
    const resume = tip !== base
    const changes = new Map<string, string>()
    for (const { path: src, blob } of missing) {
      // Check the branch, not just the checkpoint: a PUT or local save may
      // have failed after the server committed the file.
      const existing = resume && await client.imageSha(src, tip)
      if (existing) {
        if (existing !== await blobSha(blob)) throw new Error(`临时图片冲突：${src}`)
        changes.set(src, existing)
      } else {
        const result = await client.put(src, blob, undefined, branch)
        tip = result.commit
        changes.set(src, result.blob)
      }
      if (!job.uploaded.includes(src)) job.uploaded.push(src)
      await save(draft)
    }
    const staged = resume ? await client.readAt(path, tip) : current
    let blob: string
    if (staged?.markdown === markdown) {
      blob = staged.sha
    } else {
      if (staged?.sha !== baseSha) conflict()
      const result = await client.put(path, markdown, baseSha, branch)
      tip = result.commit
      blob = result.blob
    }
    if (blob !== current?.sha) changes.set(path, blob)
    await client.promote(base, tip, changes)
    return { commit: tip, blob }
  }

  for (let retry = 0; ; retry++) {
    let result
    try {
      result = await attempt(api)
    } catch (error) {
      // GitHub reports a non-fast-forward ref update as 409 or 422.
      if (retry < 1 && error instanceof GitHubError && [409, 422].includes(error.status)) continue
      throw error
    }
    // The caller atomically replaces this draft (including its job) with the delta.
    const delta: Delta = { entry: { ...entry, contentSha: result.blob }, markdown, commit: result.commit, attachments }
    if (job.branch) {
      try {
        await api.removeStage(job.branch)
      } catch {
        // Main has already advanced. Cleanup failure must not hide a successful publish.
        delta.cleanupBranch = job.branch
      }
    }
    return delta
  }
}
