import type { Snapshot, Entry, Draft, Delta, Attachment, CategoryJob, CategoryOrderJob } from '../types'
import { categoryKey, categoryNames, normalizeCategory, orderedCategories, sameCategoryOrder } from '../shared/categories'
import { makeEntry,patchPinnedMarkdown } from '../shared/documents'
import { documentPath } from '../shared/paths'
import { authorEntry,config,github,ready,url } from '../config'
import { api } from './auth'
import { CategoryInUseError } from './github'
import * as store from './storage'
import { makeDraft } from './drafts'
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
let orderQueue:CategoryOrderJob|undefined
export let offline = false
export const articles = (deleted=false) => [...list.values()].filter(e=>e.path!==config.aboutPath && Boolean(e.deleted)===deleted)
  .sort((a,b)=>Number(Boolean(b.pinned))-Number(Boolean(a.pinned)) || Date.parse(b.updated)-Date.parse(a.updated) || a.path.localeCompare(b.path))
function authorCategories(order:string[]) {
  const entries=articles().map(e=>e.category)
  const deleted=new Set(categoryQueue.filter(job=>job.action==='delete').map(job=>categoryKey(job.name)))
  const used=new Set(entries.map(categoryKey))
  const names=orderedCategories(order,snapshot.categories??[],entries,categoryQueue.filter(job=>job.action!=='delete').map(job=>job.name))
  return names.filter(name=>!deleted.has(categoryKey(name))||used.has(categoryKey(name)))
}
export const categories = () => !authorEntry
  ? orderedCategories(snapshot.categories??[],snapshot.categories??[],articles().map(e=>e.category))
  : authorCategories(orderQueue?.status==='conflict' ? snapshot.categories??[] : orderQueue?.names??snapshot.categories??[])
export const pendingCategories = () => authorEntry ? [...categoryQueue] : []
export const pendingCategoryOrder = () => authorEntry ? orderQueue : undefined

function sortableCategories() {
  if(!authorEntry || !api()) throw new Error('请先在作者模式验证令牌。')
  if(orderQueue && orderQueue.status!=='draft') throw new Error('请先核对正在提交的分类排序。')
  if(categoryQueue.some(job=>!job.commit || job.action==='delete' && !job.applied)) {
    throw new Error('请先完成正在提交的分类增删任务。')
  }
  return categories()
}
async function recordCategoryOrder(current:string[],changed:string[]) {
  if(sameCategoryOrder(current,changed)) return
  const baseline=authorCategories(snapshot.categories??[])
  if(orderQueue && !orderQueue.attempted && sameCategoryOrder(changed,baseline)) {
    await store.dropCategoryOrder(orderQueue)
    orderQueue=undefined
  } else {
    const unpublished=categoryQueue.filter(job=>job.action==='add' && job.commit).map(job=>job.name)
    orderQueue=await store.queueCategoryOrder(changed,baseline,orderQueue?.id,unpublished)
  }
}
export async function moveCategory(name:string,direction:-1|1) {
  const current=sortableCategories(),index=current.findIndex(item=>categoryKey(item)===categoryKey(normalizeCategory(name)))
  if(index<0 || index+direction<0 || index+direction>=current.length) throw new Error('分类已变化，请刷新后重试。')
  const changed=[...current];[changed[index],changed[index+direction]]=[changed[index+direction],changed[index]]
  await recordCategoryOrder(current,changed)
}
export async function moveCategoryBefore(name:string,before?:string) {
  const current=sortableCategories(),sourceKey=categoryKey(normalizeCategory(name))
  const targetKey=before===undefined ? undefined : categoryKey(normalizeCategory(before))
  const index=current.findIndex(item=>categoryKey(item)===sourceKey)
  if(index<0 || targetKey!==undefined && !current.some(item=>categoryKey(item)===targetKey)) {
    throw new Error('分类已变化，请刷新后重试。')
  }
  if(sourceKey===targetKey) return
  const changed=[...current],source=changed.splice(index,1)[0]
  changed.splice(targetKey===undefined ? changed.length : changed.findIndex(item=>categoryKey(item)===targetKey),0,source)
  await recordCategoryOrder(current,changed)
}
export async function saveCategoryOrder() {
  if(!authorEntry) throw new Error('请先在作者模式验证令牌。')
  const client=api()
  if(!client) throw new Error('分类排序保存在本机，请先恢复令牌后重试。')
  const job=orderQueue
  if(!job) throw new Error('没有待保存的分类排序。')
  const saving=await store.beginCategoryOrder(job)
  orderQueue=saving
  try {
    const result=await client.reorderCategories(saving.names,saving.base,saving.unpublished??[],articles().map(entry=>entry.category))
    if(!await store.confirmCategoryOrder(saving,result.commit)) throw new Error('分类排序已在别处更新，请刷新核对。')
  } catch(error) {
    await store.failCategoryOrder(saving)
    throw error
  } finally {
    orderQueue=await store.categoryOrder()
  }
}
export async function discardCategoryOrder() {
  if(!authorEntry || !orderQueue) throw new Error('没有待处理的分类排序。')
  await store.dropCategoryOrder(orderQueue)
  orderQueue=await store.categoryOrder()
}

export async function createCategory(name:string) {
  if(orderQueue?.status==='draft' || orderQueue?.status==='saving') throw new Error('请先保存或放弃分类排序。')
  const job=await store.queueCategory(name)
  categoryQueue=await store.categoryJobs()
  const client=api()
  if(!client) throw new Error('分类已保存在本地，请先恢复令牌后重试。')
  const result=await client.addCategory(job.name)
  if(!await store.confirmCategory(job,result.commit)) {
    categoryQueue=await store.categoryJobs()
    throw new Error('分类任务已在别处更新，请刷新核对。')
  }
  categoryQueue=await store.categoryJobs()
  return result.name
}
export async function deleteCategory(name:string) {
  if(orderQueue?.status==='draft' || orderQueue?.status==='saving') throw new Error('请先保存或放弃分类排序。')
  const value=normalizeCategory(name)
  if(articles().some(entry=>categoryKey(entry.category)===categoryKey(value))) {
    throw new CategoryInUseError()
  }
  const job=await store.queueCategory(value,'delete')
  categoryQueue=await store.categoryJobs()
  const client=api()
  if(!client) throw new Error('删除任务已保存在本地，请先恢复令牌后重试。')
  try {
    const result=await client.removeCategory(job.name,config.aboutPath,async commit=>{
      if(!await store.confirmCategory(job,commit,false)) throw new Error('分类任务已在别处更新，请刷新核对。')
    },job.commit)
    if(!await store.confirmCategory(job,result.commit)) throw new Error('分类任务已在别处更新，请刷新核对。')
  } catch(error) {
    if(error instanceof CategoryInUseError) await store.dropCategory(job)
    throw error
  } finally {
    categoryQueue=await store.categoryJobs()
  }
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
  const orderJob = authorEntry ? await store.categoryOrder().catch(()=>undefined) : undefined
  const retiredCategories:CategoryJob[] = []
  let orderResult:{job:CategoryOrderJob;status:'retired'|'conflict'}|undefined
  if (fresh) {
    const deployed = new Set(categoryNames(snapshot.categories??[],snapshot.documents.filter(entry=>!entry.deleted && entry.path!==config.aboutPath)
      .map(entry=>entry.category)).map(categoryKey))
    for (const job of jobs) {
      const present=deployed.has(categoryKey(job.name))
      const verified=Boolean(job.commit && snapshot.sourceCommit && (job.commit===snapshot.sourceCommit ||
        await included!(job.commit,snapshot.sourceCommit).catch(()=>false)))
      if (job.action==='delete' ? !present && verified : present && (verified || !job.commit && !job.id)) {
        retiredCategories.push(job)
      }
    }
    if (orderJob?.status==='committed' && orderJob.commit && snapshot.sourceCommit &&
        (orderJob.commit===snapshot.sourceCommit || await included!(orderJob.commit,snapshot.sourceCommit).catch(()=>false))) {
      const expected=new Set(orderJob.names.map(categoryKey))
      const deployed=(snapshot.categories??categoryNames(snapshot.documents.filter(entry=>!entry.deleted && entry.path!==config.aboutPath)
        .map(entry=>entry.category))).filter(name=>expected.has(categoryKey(name)))
      const actual=new Set(deployed.map(categoryKey))
      orderResult={job:orderJob,status:sameCategoryOrder(orderJob.names.filter(name=>actual.has(categoryKey(name))),deployed)
        ? 'retired' : 'conflict'}
    }
  }
  categoryQueue = jobs.filter(job=>!retiredCategories.includes(job))
  orderQueue=orderJob
  if (authorEntry) {
    const pending = await store.drafts().catch(()=>[])
    for (const draft of pending) if (draft.move?.commit) list.delete(draft.move.source)
    if (fresh) await store.acceptSnapshot(snapshot,result.retired,checked?.sourceCommit,retiredCategories,orderResult).catch(()=>{offline=true})
    categoryQueue=await store.categoryJobs().catch(()=>categoryQueue)
    orderQueue=await store.categoryOrder().catch(()=>orderQueue)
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
export async function setPinned(entry:Entry,pinned:boolean) {
  const client=api()
  if (!client) throw new Error('请先在作者模式验证令牌。')
  if (entry.deleted || entry.path===config.aboutPath || !documentPath.test(entry.path)) throw new Error('只有路径有效的已发布文档可以置顶。')
  const current=list.get(entry.path)
  if (!current || current.contentSha!==entry.contentSha) throw new Error('文档已更新，请刷新后重试置顶。')
  if (Boolean(current.pinned)===pinned) return current
  if ((await store.drafts()).some(draft=>draft.path===entry.path)) {
    throw new Error('这篇文档有未发布的本地草稿，请先处理草稿箱中的修改。')
  }
  const source=await client.read(entry.path)
  if (!source || source.sha!==current.contentSha) throw new Error('GitHub 上的文档与当前索引不一致，请等待部署并刷新后重试置顶。')
  const markdown=source.markdown
  const patched=patchPinnedMarkdown(markdown,pinned)
  const dated=makeEntry(entry.path,patched,source.sha)
  if (!Number.isFinite(Date.parse(dated.created)) || !Number.isFinite(Date.parse(dated.updated))) {
    throw new Error('这篇文档缺少有效的创建或更新时间，请先在文档头部补齐日期后再置顶。')
  }
  const draft=makeDraft('note',markdown,current)
  draft.meta.updated=current.updated
  draft.meta.pinned=pinned
  draft.pin={markdown:patched,meta:structuredClone(draft.meta)}
  return submit(draft)
}
export async function submit(draft:Draft, progress?:(s:string)=>void) {
  if (draft.pin && JSON.stringify(draft.meta)!==JSON.stringify(draft.pin.meta)) {
    throw new Error('置顶任务的文档信息已改动，请先核对草稿，再放弃本次置顶。')
  }
  if (draft.pin) {
    const dated=makeEntry(draft.path,draft.pin.markdown,draft.baseSha||'')
    if (!Number.isFinite(Date.parse(dated.created)) || !Number.isFinite(Date.parse(dated.updated))) {
      throw new Error('这篇文档缺少有效的创建或更新时间，请先在文档头部补齐日期后再置顶。')
    }
  }
  if (!draft.baseSha && !draft.move && !draft.pin && draft.path!==config.aboutPath) {
    let selected:string
    try { selected=normalizeCategory(draft.meta.category) } catch { throw new Error('请先选择分类') }
    if ((await store.categoryJobs()).some(job=>job.action==='delete' && categoryKey(job.name)===categoryKey(selected))) {
      throw new Error('该分类正在删除，请选择其他分类')
    }
  }
  if (!draft.job && !draft.move && !draft.pin) draft.meta.updated = new Date().toISOString()
  const delta = draft.move ? await publishMove(draft,api(),store.saveDraft) :
    await publish(draft,api(),async d=>{
      await store.saveDraft(d)
      if (d.job) progress?.(`提交中 · 已传 ${d.job.uploaded.length} 张图`)
    },draft.pin?.markdown,config.aboutPath)
  delta.operationId = draft.id
  await store.finalize(draft,delta)
  if (delta.removedPath) list.delete(delta.removedPath)
  list.set(delta.entry.path,delta.entry)
  if (!overlays.some(d=>d.sequence===delta.sequence)) overlays = [...overlays,delta]
  return delta.entry
}
