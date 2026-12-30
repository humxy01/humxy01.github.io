import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { scope } from '../config'
import type { Draft, Snapshot, Delta, CategoryJob, CategoryOrderJob } from '../types'
import { categoryKey, normalizeCategory } from '../shared/categories'

interface Schema extends DBSchema {
  drafts: { key:string; value:Draft }
  changes: { key:string; value:Delta }
  events: { key:number; value:Delta; indexes: { operationId:string } }
  cache: { key:string; value:Snapshot | string }
  categoryJobs: { key:string; value:CategoryJob }
  categoryOrder: { key:string; value:CategoryOrderJob }
}
let connection:Promise<IDBPDatabase<Schema>>|undefined
const db = () => {
  let active:IDBPDatabase<Schema>|undefined, timedOut=false
  const request=openDB<Schema>(scope,4,{
    upgrade(database,oldVersion) {
      if(oldVersion<1) for(const store of ['drafts','changes','cache'] as const) database.createObjectStore(store)
      if(oldVersion<2) database.createObjectStore('events',{autoIncrement:true}).createIndex('operationId','operationId',{unique:true})
      if(oldVersion<3) database.createObjectStore('categoryJobs')
      if(oldVersion<4) database.createObjectStore('categoryOrder')
    },
    blocking() {active?.close();connection=undefined},
  })
  return new Promise<IDBPDatabase<Schema>>((resolve,reject)=>{
    const timer=setTimeout(()=>{
      timedOut=true
      reject(new Error('本地数据库升级受阻，请关闭其他已打开的旧版站点标签页，然后刷新。'))
    },7000)
    request.then(database=>{
      clearTimeout(timer)
      if(timedOut) database.close()
      else {active=database;resolve(database)}
    },error=>{clearTimeout(timer);reject(error)})
  })
}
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
export const categoryOrder = async () => (await open()).get('categoryOrder','current')

function orderNames(values:string[]) {
  const names=values.map(normalizeCategory)
  if(new Set(names.map(categoryKey)).size!==names.length) throw new Error('分类排序不能包含重复名称。')
  return names
}

function extendOrderBaseline(names:string[],current:string[],visible:string[]) {
  const wanted=new Set(names.map(categoryKey)), stable=current.filter(name=>wanted.has(categoryKey(name)))
  const known=new Set(stable.map(categoryKey)), extras=new Map<string,string[]>()
  let anchor=''
  for(const name of visible) {
    const key=categoryKey(name)
    if(known.has(key)) anchor=key
    else if(wanted.has(key)) extras.set(anchor,[...(extras.get(anchor)??[]),name])
  }
  const base=[...(extras.get('')??[]),...stable.flatMap(name=>[name,...(extras.get(categoryKey(name))??[])])]
  if(new Set(base.map(categoryKey)).size!==names.length) throw new Error('分类列表已变化，请刷新后重新排序。')
  return base
}

export async function queueCategoryOrder(values:string[],baseline:string[],expectedId?:string,unpublished:string[]=[]) {
  const names=orderNames(values),visible=orderNames(baseline),incoming=orderNames(unpublished)
  const tx=(await open()).transaction('categoryOrder','readwrite')
  const current=await tx.store.get('current')
  if(current?.id!==expectedId) { await tx.done;throw new Error('分类排序已在别处更新，请刷新后重试。') }
  if(current && current.status!=='draft') { await tx.done;throw new Error('请先核对正在提交的分类排序。') }
  const base=current ? extendOrderBaseline(names,current.base,visible) : visible
  if(new Set(base.map(categoryKey)).size!==names.length || !base.every(name=>names.some(item=>categoryKey(item)===categoryKey(name)))) {
    await tx.done;throw new Error('分类列表已变化，请刷新后重新排序。')
  }
  const hidden=new Set([...(current?.unpublished??[]),...incoming].map(categoryKey))
  const job:CategoryOrderJob={id:crypto.randomUUID(),names,base,status:'draft',attempted:current?.attempted,
    unpublished:base.filter(name=>hidden.has(categoryKey(name)))}
  await tx.store.put(job,'current')
  await tx.done
  return job
}

export async function beginCategoryOrder(job:CategoryOrderJob) {
  const tx=(await open()).transaction('categoryOrder','readwrite')
  const current=await tx.store.get('current')
  if(current?.id!==job.id) { await tx.done;throw new Error('分类排序已在别处更新，请刷新后重试。') }
  if(current.status==='saving' && Date.now()-(current.started??0)<45000) {
    await tx.done;throw new Error('分类排序正在提交，请稍后核对。')
  }
  if(current.status!=='draft' && current.status!=='saving') { await tx.done;throw new Error('请先等待分类排序部署完成。') }
  const saving:CategoryOrderJob={...current,status:'saving',started:Date.now(),attempted:true}
  await tx.store.put(saving,'current')
  await tx.done
  return saving
}

export async function confirmCategoryOrder(job:CategoryOrderJob,commit:string) {
  if(!/^[a-f0-9]{40}$/.test(commit)) throw new Error('无效的 Git SHA')
  const tx=(await open()).transaction('categoryOrder','readwrite')
  const current=await tx.store.get('current')
  const matches=current?.id===job.id && current.status==='saving' && current.started===job.started
  if(matches) await tx.store.put({...current,status:'committed',commit,started:undefined},'current')
  await tx.done
  return matches
}

export async function failCategoryOrder(job:CategoryOrderJob) {
  const tx=(await open()).transaction('categoryOrder','readwrite')
  const current=await tx.store.get('current')
  if(current?.id===job.id && current.status==='saving' && current.started===job.started) {
    await tx.store.put({...current,status:'draft',started:undefined},'current')
  }
  await tx.done
}

export async function dropCategoryOrder(job:CategoryOrderJob) {
  const tx=(await open()).transaction('categoryOrder','readwrite')
  const current=await tx.store.get('current')
  if(current?.id!==job.id || current.status!=='draft' && current.status!=='conflict') {
    await tx.done;throw new Error('分类排序已提交或已在别处更新，请刷新核对。')
  }
  await tx.store.delete('current')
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
export async function acceptSnapshot(snapshot:Snapshot, retired:Delta[], previous?:string, retiredCategories:CategoryJob[]=[],
  orderResult?:{job:CategoryOrderJob; status:'retired'|'conflict'}) {
  const tx = (await open()).transaction(['cache','changes','events','categoryJobs','categoryOrder'],'readwrite')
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
  if(orderResult) {
    const orders=tx.objectStore('categoryOrder'), current=await orders.get('current')
    if(current?.id===orderResult.job.id && current.commit===orderResult.job.commit) {
      if(orderResult.status==='retired') await orders.delete('current')
      else await orders.put({...current,status:'conflict'},'current')
    }
  }
  await cache.put(snapshot,'checkpoint')
  await cache.put(snapshot,'index')
  await tx.done
}
