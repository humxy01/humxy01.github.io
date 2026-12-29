import { openDB, type DBSchema } from 'idb'
import { scope } from '../config'
import type { Draft, Snapshot, Delta, CategoryJob } from '../types'
import { categoryKey, normalizeCategory } from '../shared/categories'

interface Schema extends DBSchema {
  drafts: { key:string; value:Draft }
  changes: { key:string; value:Delta }
  events: { key:number; value:Delta; indexes: { operationId:string } }
  cache: { key:string; value:Snapshot | string }
  categoryJobs: { key:string; value:CategoryJob }
}
const db = () => openDB<Schema>(scope, 3, {
  upgrade(database, oldVersion) {
    if (oldVersion < 1) {
      for (const store of ['drafts','changes','cache'] as const) database.createObjectStore(store)
    }
    if (oldVersion < 2) database.createObjectStore('events', { autoIncrement:true }).createIndex('operationId','operationId',{unique:true})
    if (oldVersion < 3) database.createObjectStore('categoryJobs')
  }
})
let connection: ReturnType<typeof db> | undefined
const open = () => connection ??= db()
export const drafts = async () => (await open()).getAll('drafts')
export const getDraft = async (id:string) => (await open()).get('drafts', id)
export async function dropDraft(id:string, expectedSaved?:number) {
  if (expectedSaved === undefined) return (await open()).delete('drafts',id)
  const tx = (await open()).transaction('drafts','readwrite')
  if ((await tx.store.get(id))?.saved !== expectedSaved) throw new Error('草稿已在别处修改，请刷新后核对。')
  await tx.store.delete(id)
  await tx.done
}
export async function changes():Promise<Delta[]> {
  const tx = (await open()).transaction(['changes','events'])
  const [legacy,events,keys] = await Promise.all([
    tx.objectStore('changes').getAll(),tx.objectStore('events').getAll(),tx.objectStore('events').getAllKeys()
  ])
  await tx.done
  return [...legacy,...events.map((event,i)=>({...event,sequence:keys[i]}))]
}
export const categoryJobs = async () => (await open()).getAll('categoryJobs')
const sameCategoryJob = (a:CategoryJob|undefined,b:CategoryJob) => !!a && a.id===b.id &&
  (a.action??'add')===(b.action??'add') && categoryKey(a.name)===categoryKey(b.name)
export async function queueCategory(value:string,action:'add'|'delete'='add') {
  const name=normalizeCategory(value), key=categoryKey(name)
  const tx=(await open()).transaction('categoryJobs','readwrite')
  const existing=await tx.store.get(key)
  if(existing && action==='add' && existing.action==='delete') {
    await tx.done
    throw new Error('该分类正在删除，请先完成删除任务。')
  }
  if(existing && (existing.action??'add')===action) { await tx.done;return existing }
  const job:CategoryJob={name,action,id:crypto.randomUUID()}
  await tx.store.put(job,key)
  await tx.done
  return job
}
export async function confirmCategory(job:CategoryJob,commit:string,applied=true) {
  if(!/^[a-f0-9]{40}$/.test(commit)) throw new Error('无效的 Git SHA')
  const key=categoryKey(job.name)
  const tx=(await open()).transaction('categoryJobs','readwrite')
  const current=await tx.store.get(key)
  const matches=sameCategoryJob(current,job)
  if(current && matches) await tx.store.put({...current,commit,...(current.action==='delete' && {applied})},key)
  await tx.done
  return matches
}
export async function dropCategory(job:CategoryJob) {
  const key=categoryKey(job.name)
  const tx=(await open()).transaction('categoryJobs','readwrite')
  const current=await tx.store.get(key)
  if(sameCategoryJob(current,job) && !current?.commit) await tx.store.delete(key)
  await tx.done
}
export const getCache = async (key:string) => (await open()).get('cache',key)
export async function setCache(key:string, value:Snapshot|string) { await (await open()).put('cache',value,key) }
export async function pendingCleanup() {
  return (await (await open()).getAllKeys('cache')).filter(key=>key.startsWith('cleanup:')).map(key=>key.slice(8))
}
export async function dropCleanup(branch:string) { await (await open()).delete('cache',`cleanup:${branch}`) }
export async function clearCache() {
  const tx = (await open()).transaction('cache','readwrite')
  const keys = await tx.store.getAllKeys()
  for (const key of keys) if (key !== 'checkpoint' && !key.startsWith('cleanup:')) await tx.store.delete(key)
  await tx.done
}

export async function saveDraft(draft:Draft) {
  const prev = draft.saved
  const copy = structuredClone(draft)
  copy.saved = Math.max(Date.now(), prev+1)
  const tx = (await open()).transaction('drafts','readwrite')
  const latest = await tx.store.get(copy.id)
  if ((latest?.saved ?? 0) !== prev) throw new Error('草稿已在别处修改，请下载本页备份后重新打开。')
  await tx.store.put(copy,copy.id)
  await tx.done
  draft.saved = copy.saved
}

export async function finalize(draft:Draft, delta:Delta) {
  const tx = (await open()).transaction(['events','drafts'],'readwrite')
  const store = tx.objectStore('events')
  const existing = delta.operationId ? await store.index('operationId').getKey(delta.operationId) : undefined
  if (existing !== undefined) {
    const prior = await store.get(existing)
    if (prior?.commit !== delta.commit || prior.entry.path !== delta.entry.path || prior.removedPath !== delta.removedPath) {
      throw new Error('草稿已在别处提交，请刷新后核对。')
    }
    delta.sequence = existing
  } else {
    delta.sequence = await store.add(delta)
  }
  const ds = tx.objectStore('drafts')
  if ((await ds.get(draft.id))?.saved === draft.saved) await ds.delete(draft.id)
  await tx.done
}
export async function retire(delta:Delta) {
  const tx = (await open()).transaction(['changes','events'],'readwrite')
  if (delta.sequence !== undefined) {
    const events = tx.objectStore('events')
    if ((await events.get(delta.sequence))?.commit === delta.commit) await events.delete(delta.sequence)
  } else {
    const changes = tx.objectStore('changes')
    if ((await changes.get(delta.entry.path))?.commit === delta.commit) await changes.delete(delta.entry.path)
  }
  await tx.done
}
export async function acceptSnapshot(snapshot:Snapshot, retired:Delta[], previous?:string, retiredCategories:CategoryJob[]=[]) {
  const tx = (await open()).transaction(['cache','changes','events','categoryJobs'],'readwrite')
  const cache = tx.objectStore('cache')
  const current = await cache.get('checkpoint')
  if (current && typeof current !== 'string' && current.sourceCommit !== previous) throw new Error('索引已在别处更新，请刷新重试。')
  for (const delta of retired) {
    if (delta.cleanupBranch) await cache.put(delta.cleanupBranch,`cleanup:${delta.cleanupBranch}`)
    if (delta.sequence !== undefined) {
      const events = tx.objectStore('events')
      if ((await events.get(delta.sequence))?.commit === delta.commit) await events.delete(delta.sequence)
    } else {
      const changes = tx.objectStore('changes')
      if ((await changes.get(delta.entry.path))?.commit === delta.commit) await changes.delete(delta.entry.path)
    }
  }
  const jobs=tx.objectStore('categoryJobs')
  for(const job of retiredCategories) {
    const key=categoryKey(job.name), current=await jobs.get(key)
    if(sameCategoryJob(current,job) && current?.commit===job.commit) await jobs.delete(key)
  }
  await cache.put(snapshot,'checkpoint')
  await cache.put(snapshot,'index')
  await tx.done
}
