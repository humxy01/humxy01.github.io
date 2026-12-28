import type { Snapshot, Entry, Draft, Delta, Attachment, CategoryJob } from '../types'
import { categoryKey, categoryNames } from '../shared/categories'
import { authorEntry,config,github,ready,url } from '../config'
import { api } from './auth'
import * as store from './storage'
import { publish } from './publisher'
import { publishMove } from './trash'

export async function merge(snapshot:Snapshot, changes:Delta[], included?:(commit:string, head:string)=>Promise<boolean>) {
  const deployed = new Map([...snapshot.documents,...snapshot.trash||[]].map(e=>[e.path,e]))
  if (snapshot.about) deployed.set(snapshot.about.path,snapshot.about)
  const entries = new Map(deployed)
  const retired:Delta[] = [], active:Delta[] = []
  let prefix = true
  for (const delta of changes) {
    const found = deployed.get(delta.entry.path)
    const verified = Boolean(snapshot.sourceCommit) && (snapshot.sourceCommit === delta.commit ||
      (included && await included(delta.commit,snapshot.sourceCommit).catch(()=>false)))
    // Identical text is enough for an ordinary edit, but never for a move:
    // a restore can write the exact same blob as an older deployment.
    const sameEdit = !delta.removedPath && found?.contentSha === delta.entry.contentSha
    if (prefix && (verified || sameEdit)) {
      retired.push(delta)
    } else {
      prefix = false
      if (delta.removedPath) entries.delete(delta.removedPath)
      entries.set(delta.entry.path,delta.entry)
      active.push(delta)
    }
  }
  return {entries,retired,active}
}

async function publicAncestry(commit:string,head:string) {
  if (!ready || !/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{40}$/.test(head)) return false
  const response = await fetch(`https://api.github.com/repos/${github.username}/${github.repo}/compare/${commit}...${head}?per_page=1`,{
    credentials:'omit',cache:'no-store',headers:{Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(7000)
  })
  if (!response.ok) return false
  const comparison = await response.json()
  return comparison.status==='ahead' || comparison.status==='identical'
}

const empty:Snapshot = {version:1,sourceCommit:'',generatedAt:'',documents:[]}
let snapshot = empty
let list = new Map<string,Entry>()
let overlays:Delta[] = []
let categoryQueue:CategoryJob[] = []
export let offline = false
export const articles = (deleted=false) => [...list.values()].filter(e=>e.path!==config.aboutPath && Boolean(e.deleted)===deleted).sort((a,b)=>Date.parse(b.updated)-Date.parse(a.updated))
export const categories = () => categoryNames(snapshot.categories ?? [],articles().map(e=>e.category),categoryQueue.map(job=>job.name))
export const pendingCategories = () => [...categoryQueue]
export async function createCategory(name:string) {
  const job=await store.queueCategory(name)
  categoryQueue=await store.categoryJobs()
  const client=api()
  if(!client) throw new Error('分类已保存在本地，请先恢复令牌后重试。')
  const result=await client.addCategory(job.name)
  await store.confirmCategory(job.name,result.commit)
  categoryQueue=await store.categoryJobs()
  return result.name
}
export const about = () => list.get(config.aboutPath)
export function pendingAttachments(path:string) {
  const found = new Map<string,Attachment>()
  for (const delta of overlays) if (delta.entry.path===path) {
    for (const attachment of delta.attachments) found.set(attachment.path,attachment)
  }
  return [...found.values()]
}
export function imageResolver(extra:Attachment[]=[]) {
  const urls = new Map<string,string>()
  const images = [...extra,...overlays.flatMap(d=>d.attachments)]
  return {
    src(path:string) {
      const attachment = images.find(a=>a.path===path)
      if (!attachment) return url(path)
      if (!urls.has(path)) urls.set(path,URL.createObjectURL(attachment.blob))
      return urls.get(path)!
    },
    release(){ for (const object of urls.values()) URL.revokeObjectURL(object); urls.clear() }
  }
}
export async function sync() {
  let fresh:Snapshot|null = null
  try {
    const response = await fetch(url('index.json'),{cache:'no-cache',signal:AbortSignal.timeout(7000)})
    if (!response.ok) throw new Error()
    const data = await response.json()
    if (!Array.isArray(data.documents) || (data.trash && !Array.isArray(data.trash))) throw new Error()
    fresh = data
  } catch { /* Continue with a last verified snapshot. */ }
  offline = !fresh
  const checkpoint = authorEntry ? await store.getCache('checkpoint').catch(()=>null) : null
  const checked = checkpoint && typeof checkpoint !== 'string' ? checkpoint : null
  const client = fresh && api()
  const checkedCommits = new Map<string,Promise<boolean>>()
  const included = fresh ? (commit:string,head:string) => {
    const key=`${commit}:${head}`
    if (!checkedCommits.has(key)) checkedCommits.set(key,client ? client.isIncluded(commit,head) : publicAncestry(commit,head))
    return checkedCommits.get(key)!
  } : undefined
  if (fresh && checked?.sourceCommit && checked.sourceCommit !== fresh.sourceCommit &&
      !(await included!(checked.sourceCommit,fresh.sourceCommit).catch(()=>false))) {
    // A CDN or offline cache must never roll back a snapshot whose journal
    // prefix has already been retired.
    snapshot = checked
    offline = true
  } else if (fresh) snapshot = fresh
  else {
    const cached = await store.getCache('index').catch(()=>null)
    snapshot = checked || (cached && typeof cached !== 'string' ? cached : snapshot)
  }
  const changes = authorEntry ? await store.changes().catch(()=>[]) : []
  const result = await merge(snapshot,changes,authorEntry ? included : undefined)
  list = result.entries
  overlays = result.active
  const jobs = authorEntry ? await store.categoryJobs().catch(()=>[]) : []
  const retiredCategories:string[] = []
  if (fresh) {
    const deployed = new Set((snapshot.categories ?? []).map(categoryKey))
    for (const job of jobs) if (deployed.has(categoryKey(job.name)) ||
      (job.commit && snapshot.sourceCommit && (job.commit===snapshot.sourceCommit ||
        await included!(job.commit,snapshot.sourceCommit).catch(()=>false)))) {
      retiredCategories.push(categoryKey(job.name))
    }
  }
  categoryQueue = jobs.filter(job=>!retiredCategories.includes(categoryKey(job.name)))
  if (authorEntry) {
    const pending = await store.drafts().catch(()=>[])
    for (const draft of pending) if (draft.move?.commit) list.delete(draft.move.source)
    if (fresh) await store.acceptSnapshot(snapshot,result.retired,checked?.sourceCommit,retiredCategories).catch(()=>{offline=true})
    if (client) {
      for (const branch of await store.pendingCleanup().catch(()=>[])) {
        try { await client.removeStage(branch); await store.dropCleanup(branch) } catch { /* Retry next sync. */ }
      }
    }
  } else if (fresh) await store.setCache('index',snapshot).catch(()=>{})
}
export async function load(entry:Entry) {
  const local = overlays.findLast(d=>d.entry.path===entry.path && d.entry.contentSha===entry.contentSha)
  if (local) return local.markdown
  const cached = await store.getCache(entry.contentSha).catch(()=>null)
  if (typeof cached === 'string') return cached
  const response = await fetch(`${url(entry.path)}?rev=${entry.contentSha}`)
  if (!response.ok) throw new Error('没能取到正文，请联网后刷新页面。')
  const text = await response.text()
  await store.setCache(entry.contentSha,text).catch(()=>{})
  return text
}
export async function submit(draft:Draft, progress?:(s:string)=>void) {
  if (!draft.job && !draft.move) draft.meta.updated = new Date().toISOString()
  const delta = draft.move ? await publishMove(draft,api(),store.saveDraft) :
    await publish(draft,api(),async d=>{
      await store.saveDraft(d)
      if (d.job) progress?.(`提交中 · 已传 ${d.job.uploaded.length} 张图`)
    })
  delta.operationId = draft.id
  await store.finalize(draft,delta)
  if (delta.removedPath) list.delete(delta.removedPath)
  list.set(delta.entry.path,delta.entry)
  if (!overlays.some(d=>d.sequence===delta.sequence)) overlays = [...overlays,delta]
  return delta.entry
}
