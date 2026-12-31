import type { Repo } from '../types'
import { archivePath, documentPath, movePaths } from '../shared/paths'
import { categoryKey, categoryNames, normalizeCategory, orderedCategories, parseCategoryManifest, parseCategoryOrder, sameCategoryOrder } from '../shared/categories'
import { parse } from '../shared/documents'

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const staging = new RegExp(`^notes-${uuid}$`)
const assetPath = /^assets\/\d{4}\/[\w-]+\/[\w-][\w.-]*\.(?:png|jpe?g|webp|gif|svg|avif)$/i
const uploadPath = new RegExp(`^assets/\\d{4}/[a-z0-9_-]+/img-${uuid}\\.(?:png|jpg|webp|gif)$`)

function sha(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('无效的 Git SHA')
  return value
}

function temporary(branch: string) {
  if (!staging.test(branch)) throw new Error('无效的临时分支')
  return branch
}

function encode(data: Uint8Array) {
  let binary = ''
  for (let i = 0; i < data.length; i += 0x8000) {
    binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export class GitHubError extends Error {
  constructor(readonly status: number, detail?: string, action = '请求') {
    const advice = status === 403
      ? '请检查令牌的仓库范围和 Contents 写权限、组织审批及分支规则；若 GitHub 提示限流，请稍后重试。'
      : ''
    super([`GitHub ${action}失败 (${status})`, detail, advice].filter(Boolean).join(' · '))
  }
}

export class CategoryInUseError extends Error {
  constructor() {
    super('该分类下还有文档，无法删除该分类')
    this.name = 'CategoryInUseError'
  }
}

interface FileInfo { type: string; sha: string; content: string; encoding: string }
interface Ref { object: { sha: string } }
interface WriteResult { commit: { sha: string }; content: { sha: string } }
interface TreeEntry { path: string; mode: string; type: string; sha: string }
interface TreeListing { sha: string; truncated: boolean; tree: TreeEntry[] }

export class GitHub {
  readonly #url: string
  readonly #branch: string
  readonly #token: string

  constructor({ username, repo, branch }: Repo, token: string) {
    if (!/^[a-z\d-]+$/i.test(username) || !/^[\w.-]+$/.test(repo) || /^\.+$/.test(repo)) {
      throw new Error('无效的 GitHub 仓库')
    }
    if (staging.test(branch) || branch === 'HEAD' || branch.startsWith('-') || branch.startsWith('refs/') ||
        branch.includes('..') || branch.split('/').some(part => !/^[\w-][\w.-]*$/.test(part) || /(?:\.|\.lock)$/.test(part))) {
      throw new Error('无效的 Git 分支')
    }
    if (!token.trim()) throw new Error('请先配置 GitHub Token')
    this.#url = `https://api.github.com/repos/${username}/${repo}`
    this.#branch = branch
    this.#token = token.trim()
  }

  async #request<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
    const response = await fetch(this.#url + path, {
      method, redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: {
        Accept: method === 'GET' && path.startsWith('/contents/') ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
        Authorization: `Bearer ${this.#token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(data !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: data ? JSON.stringify(data) : undefined,
    })
    if (!response.ok) {
      let detail: string | undefined
      if (/\bjson\b/i.test(response.headers.get('Content-Type') || '')) {
        try {
          const error: unknown = await response.json()
          if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
            detail = error.message.replaceAll(this.#token, '[令牌已隐藏]')
              .replace(/\b(?:github_pat_[\w-]+|gh[pousr]_[\w-]+)\b/g, '[令牌已隐藏]')
              .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 300)
          }
        } catch { /* Ignore unrecognized error bodies. */ }
      }
      throw new GitHubError(response.status, detail, method === 'GET' ? '请求' : '写入')
    }
    return response.status === 204 ? undefined as T : response.json()
  }

  async #optional<T>(path: string, method = 'GET') {
    try {
      return await this.#request<T>(path, method)
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null
      throw error
    }
  }

  async verify(): Promise<void> {
    const repo = await this.#request<{ permissions?: { push?: boolean } }>('')
    if (repo.permissions?.push === false) throw new Error('没有仓库写入权限')
    await this.head()
  }

  async head() {
    const ref = await this.#request<Ref>(`/git/ref/heads/${this.#branch}`)
    return sha(ref.object.sha)
  }

  async #file(path: string, commit?: string) {
    const ref = commit === undefined ? this.#branch : sha(commit)
    const file = await this.#optional<FileInfo>(`/contents/${path}?ref=${encodeURIComponent(ref)}`)
    if (file && file.type !== 'file') throw new Error(`不是文件：${path}`)
    if (file) sha(file.sha)
    return file
  }

  async read(path: string): Promise<{ sha: string; markdown: string } | null> {
    return this.readAt(path)
  }

  async readAt(path: string, commit?: string) {
    if (!documentPath.test(path) && !archivePath.test(path)) throw new Error('无效的文档路径')
    const file = await this.#file(path, commit)
    if (!file) return null
    if (file.encoding !== 'base64') throw new Error('无法读取文档内容')
    const bytes = Uint8Array.from(atob(file.content), c => c.charCodeAt(0))
    return { sha: file.sha, markdown: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  }

  async readCategories() {
    const head = await this.head()
    const file = await this.#file('categories.json', head)
    if (file && file.encoding !== 'base64') throw new Error('无法读取分类清单')
    const text = file ? new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(file.content), c => c.charCodeAt(0))) : ''
    const data: Record<string, unknown> = file ? JSON.parse(text) : { categories: [] }
    const names = parseCategoryManifest(data), order = parseCategoryOrder(data)
    return { names, rawNames: data.categories as string[], order, data, sha: file?.sha, head }
  }

  async addCategory(value: string): Promise<{ name: string; commit: string }> {
    const name = normalizeCategory(value)
    let error: unknown
    for (let retry = 0; retry < 3; retry++) {
      const { names, rawNames, data, sha: previous, head } = await this.readCategories()
      const existing = names.find(item => categoryKey(item) === categoryKey(name))
      if (existing) return { name: existing, commit: head }
      const content = encode(new TextEncoder().encode(JSON.stringify({ ...data, categories: [...rawNames, name] }) + '\n'))
      try {
        const result = await this.#request<WriteResult>('/contents/categories.json', 'PUT', {
          message: `Add category ${name}`, branch: this.#branch, content, sha: previous,
        })
        return { name, commit: sha(result.commit.sha) }
      } catch (cause) {
        error = cause
        if (cause instanceof GitHubError && ![409, 422].includes(cause.status)) throw cause
      }
    }
    const latest = await this.readCategories().catch(() => null)
    const existing = latest?.names.find(item => categoryKey(item) === categoryKey(name))
    if (existing) return { name: existing, commit: latest!.head }
    throw error
  }

  async reorderCategories(values:string[],baseline:string[],unpublished:string[]=[],derived:string[]=[]):Promise<{commit:string;order:string[]}> {
    const names=values.map(normalizeCategory),base=baseline.map(normalizeCategory)
    const keys=new Set(names.map(categoryKey))
    if(names.length!==base.length || keys.size!==names.length ||
      new Set(base.map(categoryKey)).size!==base.length || !base.every(name=>keys.has(categoryKey(name)))) {
      throw new Error('分类列表已变化，请刷新后重新排序。')
    }
    const pending=new Set(categoryNames(unpublished).map(categoryKey))
    const available=(remote:Awaited<ReturnType<GitHub['readCategories']>>) =>
      new Set(categoryNames(remote.names,derived).map(categoryKey))
    const desired=(remote:Awaited<ReturnType<GitHub['readCategories']>>) => {
      const allowed=available(remote)
      if([...pending].some(key=>keys.has(key) && !allowed.has(key))) {
        throw new Error('GitHub 上刚创建的分类已被删除，请先核对分类再重新排序。')
      }
      return names.filter(name=>allowed.has(categoryKey(name)))
    }
    const confirmed=(remote:Awaited<ReturnType<GitHub['readCategories']>>) => {
      const selected=desired(remote)
      return sameCategoryOrder(orderedCategories(remote.order,selected),selected)
    }
    let error:unknown
    for(let retry=0;retry<3;retry++) {
      const remote=await this.readCategories(),selected=desired(remote)
      if(confirmed(remote)) return {commit:remote.head,order:remote.order}
      const allowed=available(remote)
      const ignored=new Set([...pending].filter(key=>!remote.order.some(name=>categoryKey(name)===key)))
      const comparable=base.filter(name=>allowed.has(categoryKey(name)) && !ignored.has(categoryKey(name)))
      if(!sameCategoryOrder(orderedCategories(remote.order,comparable),comparable)) {
        throw new Error('GitHub 上的分类排序已变化，请刷新后核对。')
      }
      const wanted=new Set(selected.map(categoryKey)),extras=new Map<string,string[]>()
      let anchor=''
      for(const name of remote.order) {
        const key=categoryKey(name)
        if(keys.has(key) && !allowed.has(key)) continue
        if(wanted.has(key)) anchor=key
        else extras.set(anchor,[...(extras.get(anchor)??[]),name])
      }
      const order=[...(extras.get('')??[]),...selected.flatMap(name=>[name,...(extras.get(categoryKey(name))??[])])]
      const content=encode(new TextEncoder().encode(JSON.stringify({...remote.data,order})+'\n'))
      try {
        const result=await this.#request<WriteResult>('/contents/categories.json','PUT',{
          message:'Reorder categories',branch:this.#branch,content,sha:remote.sha,
        })
        return {commit:sha(result.commit.sha),order}
      } catch(cause) {
        error=cause
        if(cause instanceof GitHubError && [409,422].includes(cause.status)) continue
        const latest=await this.readCategories().catch(()=>null)
        if(latest && confirmed(latest)) return {commit:latest.head,order:latest.order}
        throw cause
      }
    }
    const latest=await this.readCategories().catch(()=>null)
    if(latest && confirmed(latest)) return {commit:latest.head,order:latest.order}
    throw error
  }

  async #emptyCategoryTree(head: string, name: string, aboutPath: string) {
    const base = await this.#request<{ tree: { sha: string } }>(`/git/commits/${head}`)
    const tree = sha(base.tree.sha)
    const listing = await this.#request<{
      truncated: boolean; tree: { path: string; mode: string; type: string; sha: string }[]
    }>(`/git/trees/${tree}?recursive=1`)
    if (listing.truncated !== false || !Array.isArray(listing.tree)) {
      throw new Error('无法确认分类下没有文档：Git 树不完整')
    }
    const key = categoryKey(name)
    for (const entry of listing.tree) {
      if (typeof entry.path !== 'string') throw new Error('无法确认分类下没有文档：Git 树无效')
      if (!entry.path.startsWith('docs/') || !/\.md$/i.test(entry.path) || entry.path === aboutPath) continue
      if (entry.type === 'tree') continue
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
        throw new Error(`无法确认分类下没有文档：${entry.path} 不是普通文件`)
      }
      const blob = await this.#request<{ sha: string; encoding: string; content: string; size: number }>(
        `/git/blobs/${sha(entry.sha)}`,
      )
      if (sha(blob.sha) !== entry.sha || blob.encoding !== 'base64' || typeof blob.content !== 'string' ||
          !Number.isSafeInteger(blob.size) || blob.size < 0) {
        throw new Error(`无法确认分类下没有文档：${entry.path} 内容不完整`)
      }
      const bytes = Uint8Array.from(atob(blob.content), char => char.charCodeAt(0))
      if (bytes.length !== blob.size) throw new Error(`无法确认分类下没有文档：${entry.path} 内容不完整`)
      const { meta } = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (meta.deleted || !meta.category) continue
      if (categoryKey(normalizeCategory(meta.category)) === key) throw new CategoryInUseError()
    }
    return tree
  }

  async removeCategory(
    value: string, aboutPath: string, onCommit: (commit: string) => Promise<void>, expectedCommit?: string,
  ): Promise<{ name: string; commit: string }> {
    const name = normalizeCategory(value)
    if (!documentPath.test(aboutPath)) throw new Error('无效的关于页面路径')
    let expected = expectedCommit === undefined ? undefined : sha(expectedCommit)
    let matchedName: string | undefined
    let lastError: unknown

    for (let retry = 0; ; retry++) {
      const { names, rawNames, order, data, head } = await this.readCategories()
      // Check the complete Git tree at this exact HEAD, not the deployed index or a moving branch ref.
      const baseTree = await this.#emptyCategoryTree(head, name, aboutPath)
      const key = categoryKey(name)
      const existing = names.find(item => categoryKey(item) === key)
      if (!existing) {
        return { name: matchedName ?? name, commit: expected && await this.isIncluded(expected, head) ? expected : head }
      }
      // A category re-added after an included deletion is a new write, not a permanent conflict.
      // Only retry it after the complete, current-HEAD document check above has passed.
      if (retry === 3) throw lastError
      matchedName = existing

      const tree = await this.#request<{ sha: string }>('/git/trees', 'POST', {
        base_tree: baseTree,
        tree: [{ path: 'categories.json', mode: '100644', type: 'blob',
          content: JSON.stringify({ ...data, categories: rawNames.filter(item => categoryKey(normalizeCategory(item)) !== key),
            ...('order' in data && { order: order.filter(item => categoryKey(item) !== key) }) }) + '\n' }],
      })
      const commit = await this.#request<{ sha: string }>('/git/commits', 'POST', {
        message: `Remove category ${existing}`, tree: sha(tree.sha), parents: [head],
      })
      expected = sha(commit.sha)
      await onCommit(expected) // Save the recovery handle before making the deletion visible.
      try {
        await this.#request(`/git/refs/heads/${this.#branch}`, 'PATCH', { sha: expected, force: false })
        return { name: existing, commit: expected }
      } catch (error) {
        if (error instanceof GitHubError && ![409, 422].includes(error.status)) throw error
        // A competing commit or a lost response: recheck the next fixed HEAD before retrying.
        lastError = error
      }
    }
  }

  async imageSha(path: string, commit: string) {
    if (!assetPath.test(path)) throw new Error('无效的图片路径')
    return (await this.#file(path, commit))?.sha
  }

  async isIncluded(commit: string, sourceCommit: string): Promise<boolean> {
    if (sha(commit) === sha(sourceCommit)) return true
    const comparison = await this.#optional<{ status: string }>(`/compare/${commit}...${sourceCommit}?per_page=1`)
    return comparison?.status === 'ahead' || comparison?.status === 'identical'
  }

  async stageHead(branch: string) {
    const ref = await this.#optional<Ref>(`/git/ref/heads/${temporary(branch)}`)
    return ref && sha(ref.object.sha)
  }

  async createStage(branch: string, base: string) {
    await this.#request('/git/refs', 'POST', { ref: `refs/heads/${temporary(branch)}`, sha: sha(base) })
  }

  async removeStage(branch: string) {
    await this.#optional(`/git/refs/heads/${temporary(branch)}`, 'DELETE')
  }

  async put(path: string, content: string | Blob, previous?: string, stage?: string) {
    if (typeof content === 'string' ? !documentPath.test(path) : !stage || !uploadPath.test(path) || previous !== undefined) {
      throw new Error('无效的发布路径')
    }
    const branch = stage === undefined ? this.#branch : temporary(stage)
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(await content.arrayBuffer())
    const result = await this.#request<WriteResult>(`/contents/${path}`, 'PUT', {
      message: `Publish ${path}`, branch, content: encode(bytes), sha: previous === undefined ? undefined : sha(previous),
    })
    return { commit: sha(result.commit.sha), blob: sha(result.content.sha) }
  }

  async moveDocument(
    opts: { from: string; to: string; sha: string; expectedCommit?: string; aboutPath: string },
    onCommit: (commit: string) => Promise<void>,
  ): Promise<{ commit: string; blob: string }> {
    const { from, to, aboutPath } = opts
    if (!movePaths(from, to, aboutPath)) throw new Error('无效的文档移动路径')
    const blob = sha(opts.sha)
    let expected = opts.expectedCommit === undefined ? undefined : sha(opts.expectedCommit)

    for (let retry = 0; ; retry++) {
      const head = await this.head()
      const source = await this.#file(from, head)
      const destination = await this.#file(to, head)
      if (expected && await this.isIncluded(expected, head)) {
        if (!source && destination?.sha === blob) return { commit: expected, blob }
        throw new Error('文档冲突：远端文件已更改')
      }
      if (source?.sha !== blob || destination) throw new Error('文档冲突：远端文件已更改')

      const base = await this.#request<{ tree: { sha: string } }>(`/git/commits/${head}`)
      const tree = await this.#request<{ sha: string }>('/git/trees', 'POST', {
        base_tree: sha(base.tree.sha),
        tree: [
          { path: from, mode: '100644', type: 'blob', sha: null },
          { path: to, mode: '100644', type: 'blob', sha: blob },
        ],
      })
      const commit = await this.#request<{ sha: string }>('/git/commits', 'POST', {
        message: `Move ${from} to ${to}`, tree: sha(tree.sha), parents: [head],
      })
      expected = sha(commit.sha)
      await onCommit(expected) // Keep the recovery handle before making the move visible.
      try {
        await this.#request(`/git/refs/heads/${this.#branch}`, 'PATCH', { sha: expected, force: false })
        return { commit: expected, blob }
      } catch (error) {
        // The ref may have advanced, or the response may have been lost after it advanced.
        // Recheck the fixed-head files and our saved commit before attempting another write.
        if (retry < 1 && (!(error instanceof GitHubError) || [409, 422].includes(error.status))) continue
        throw error
      }
    }
  }

  async #checkPromotionTrees(base: string, tip: string, changes: Map<string, string>) {
    const invalid = () => new Error('临时分支内容异常，请取消后重试')
    for (const expected of changes.values()) sha(expected)

    // Resolve both trees at immutable commits; never follow a moving staging ref.
    const baseCommit = await this.#request<{ tree: { sha: string } }>(`/git/commits/${base}`)
    const tipCommit = await this.#request<{ tree: { sha: string } }>(`/git/commits/${tip}`)
    const baseTree = sha(baseCommit.tree.sha), tipTree = sha(tipCommit.tree.sha)
    const readTree = async (id: string) => {
      const listing = await this.#request<TreeListing>(`/git/trees/${id}`)
      if (!listing || listing.sha !== id || listing.truncated !== false || !Array.isArray(listing.tree)) throw invalid()
      const entries = new Map<string, TreeEntry>()
      for (const entry of listing.tree) {
        if (!entry || typeof entry.path !== 'string' || !entry.path || entry.path === '.' || entry.path === '..' ||
            /[\/\0]/.test(entry.path) || entries.has(entry.path) || typeof entry.sha !== 'string' ||
            !/^[a-f0-9]{40}$/.test(entry.sha) ||
            !((entry.type === 'tree' && entry.mode === '040000') ||
              (entry.type === 'blob' && ['100644', '100755', '120000'].includes(entry.mode)) ||
              (entry.type === 'commit' && entry.mode === '160000'))) throw invalid()
        entries.set(entry.path, entry)
      }
      return entries
    }

    const matched = new Set<string>()
    const compare = async (beforeId: string | undefined, afterId: string, prefix = ''): Promise<void> => {
      const before = beforeId ? await readTree(beforeId) : new Map<string, TreeEntry>()
      const after = await readTree(afterId)
      for (const name of before.keys()) if (!after.has(name)) throw invalid()
      for (const [name, entry] of after) {
        const previous = before.get(name)
        if (previous && previous.type === entry.type && previous.mode === entry.mode && previous.sha === entry.sha) continue
        const path = prefix + name
        if (entry.type === 'tree' && (!previous || (previous.type === 'tree' && previous.mode === entry.mode))) {
          await compare(previous?.sha, entry.sha, `${path}/`)
        } else if (entry.type === 'blob' && ['100644', '100755'].includes(entry.mode) &&
                   (!previous || (previous.type === 'blob' && previous.mode === entry.mode && previous.sha !== entry.sha)) &&
                   changes.get(path) === entry.sha && !matched.has(path)) {
          matched.add(path)
        } else {
          throw invalid()
        }
      }
    }
    if (baseTree !== tipTree) await compare(baseTree, tipTree)
    if (matched.size !== changes.size) throw invalid()
  }

  async promote(base: string, tip: string, changes: Map<string, string>) {
    // Never publish unrelated changes from a stale, edited, or partially resumed branch.
    const baseSha = sha(base), tipSha = sha(tip)
    const diff = await this.#request<{ status: string; files: { filename: string; status: string; sha: string }[] }>(
      `/compare/${baseSha}...${tipSha}?per_page=1`,
    )
    if (diff?.status !== 'ahead' || !Array.isArray(diff.files)) throw new Error('临时分支内容异常，请取消后重试')
    // GitHub returns at most 300 files, regardless of commit pagination. Check trees instead at the limit.
    if (diff.files.length >= 300 || changes.size >= 300) {
      await this.#checkPromotionTrees(baseSha, tipSha, changes)
    } else {
      const seen = new Set<string>()
      if (diff.files.length !== changes.size || diff.files.some(file => {
        if (!file || typeof file.filename !== 'string' || seen.has(file.filename) ||
            !['added', 'modified'].includes(file.status) || typeof file.sha !== 'string' ||
            !/^[a-f0-9]{40}$/.test(file.sha) || changes.get(file.filename) !== file.sha) return true
        seen.add(file.filename)
        return false
      })) throw new Error('临时分支内容异常，请取消后重试')
    }
    await this.#request(`/git/refs/heads/${this.#branch}`, 'PATCH', { sha: tipSha, force: false })
  }
}
