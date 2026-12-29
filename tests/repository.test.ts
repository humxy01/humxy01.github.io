// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scope } from '../site/config'
import { merge } from '../site/services/repository'
import { acceptSnapshot, categoryJobs, changes, confirmCategory, finalize, getCache, getDraft, queueCategory, retire, saveDraft } from '../site/services/storage'
import { makeEntry, serialize } from '../site/shared/documents'
import type { Snapshot, Delta, Draft, Meta } from '../site/types'

const meta:Meta={title:'测试',slug:'test',type:'note',deleted:false,summary:'',category:'',tags:[],created:'2026-01-01',updated:'2026-01-01'}
const markdown=serialize(meta,'hello'),path='docs/test.md'
const old=makeEntry(path,markdown,'a')
const snapshot:Snapshot={documents:[old],version:1,sourceCommit:'old',generatedAt:''}
const delta:Delta={entry:{...old,contentSha:'b',deleted:true},commit:'new',markdown,attachments:[]}

async function clearStorage() {
  // storage.ts keeps its connection open, so clear stores instead of deleting the database.
  await changes()
  const database = await openDB(scope)
  const tx = database.transaction(['drafts', 'changes', 'events', 'cache', 'categoryJobs'], 'readwrite')
  for (const name of ['drafts', 'changes', 'events', 'cache', 'categoryJobs'] as const) await tx.objectStore(name).clear()
  await tx.done
  database.close()
}
beforeEach(clearStorage)
afterEach(clearStorage)

describe('索引与草稿事务',()=>{
  it('远端为空也能读取新增文章',async()=>{
    const result=await merge({...snapshot,documents:[]},[{...delta,entry:old}])
    expect(result.entries.get(path)).toEqual(old)
  })
  it('删除优先于尚未更新的部署',async()=>{
    const result=await merge(snapshot,[delta],async()=>false)
    expect(result.entries.get(path)?.deleted).toBe(true)
    expect(result.active).toEqual([delta])
  })
  it('同步到相同内容或后续提交才移除增量',async()=>{
    expect((await merge({...snapshot,documents:[delta.entry]},[delta])).retired).toHaveLength(1)
    expect((await merge(snapshot,[delta],async()=>true)).entries.get(path)).toEqual(old)
    expect((await merge(snapshot,[delta],async()=>{throw Error('offline')})).active).toHaveLength(1)
  })
  it('replays D1 → R1 → D2 in journal order before and after every deployment, even with equal blobs',async()=>{
    const blob='a'.repeat(40)
    const doc=makeEntry(path,markdown,blob)
    const first='trash/test--00000000-0000-4000-8000-000000000001.md'
    const second='trash/test--00000000-0000-4000-8000-000000000002.md'
    const archived1=makeEntry(first,markdown,blob)
    const archived2=makeEntry(second,markdown,blob)
    const commits=['0','1','2','3'].map(d=>d.repeat(40))
    const operations:Delta[]=[
      {operationId:'D1',entry:archived1,removedPath:path,commit:commits[1],markdown,attachments:[]},
      {operationId:'R1',entry:doc,removedPath:first,commit:commits[2],markdown,attachments:[]},
      {operationId:'D2',entry:archived2,removedPath:path,commit:commits[3],markdown,attachments:[]},
    ]
    for(const operation of operations){
      const draft:Draft={id:operation.operationId!,saved:0,path:operation.entry.path,meta,body:'hello',attachments:[]}
      await saveDraft(draft)
      await finalize(draft,operation)
      expect(await getDraft(draft.id)).toBeUndefined()
    }
    const journal=await changes()
    expect(journal.map(d=>d.operationId)).toEqual(['D1','R1','D2'])
    expect(journal.map(d=>d.sequence)).toEqual([...journal.map(d=>d.sequence)].sort((a,b)=>a!-b!))
    expect(new Set(journal.map(d=>d.sequence)).size).toBe(3)
    expect(journal.map(d=>d.entry.contentSha)).toEqual([blob,blob,blob])
    const snapshots:Snapshot[]=[
      {...snapshot,documents:[doc],trash:[],sourceCommit:commits[0]},
      {...snapshot,documents:[],trash:[archived1],sourceCommit:commits[1]},
      {...snapshot,documents:[doc],trash:[],sourceCommit:commits[2]},
      {...snapshot,documents:[],trash:[archived2],sourceCommit:commits[3]},
    ]
    const included=async (commit:string,head:string)=>commits.indexOf(commit)>=0 && commits.indexOf(commit)<=commits.indexOf(head)
    for(const [index,deployed] of snapshots.entries()){
      const result=await merge(deployed,journal,included)
      expect(result.retired.map(d=>d.operationId)).toEqual(['D1','R1','D2'].slice(0,index))
      expect(result.active.map(d=>d.operationId)).toEqual(['D1','R1','D2'].slice(index))
      expect([...result.entries.keys()]).toEqual([second])
      expect(result.entries.get(second)).toEqual(archived2)
    }
    // A matching blob at a destination never proves that a move's commit was deployed.
    const withoutPat=await merge(snapshots[1],journal)
    expect(withoutPat.retired.map(d=>d.operationId)).toEqual(['D1'])
    expect(withoutPat.active.map(d=>d.operationId)).toEqual(['R1','D2'])
    expect([...withoutPat.entries.keys()]).toEqual([second])
  })
  it('rejects stale snapshot checkpoints without losing the index or pending journal',async()=>{
    const first='trash/test--00000000-0000-4000-8000-000000000001.md'
    const initial={...snapshot,sourceCommit:'0'.repeat(40)}
    const deployed:Snapshot={...snapshot,documents:[],trash:[makeEntry(first,markdown,old.contentSha)],sourceCommit:'1'.repeat(40)}
    const move:Delta={operationId:'D1',entry:deployed.trash![0],removedPath:path,commit:deployed.sourceCommit,markdown,attachments:[]}
    const next:Delta={operationId:'R1',entry:old,removedPath:first,commit:'2'.repeat(40),markdown,attachments:[]}
    await acceptSnapshot(initial,[])
    for(const event of [move,next]) await finalize({id:event.operationId!,saved:0,path:event.entry.path,meta,body:'hello',attachments:[]},event)
    await acceptSnapshot(deployed,[move],initial.sourceCommit)
    expect((await changes()).map(d=>d.operationId)).toEqual(['R1'])
    await expect(acceptSnapshot(initial,[next],initial.sourceCommit)).rejects.toThrow(/别处/)
    expect(await getCache('checkpoint')).toEqual(deployed)
    expect(await getCache('index')).toEqual(deployed)
    expect((await changes()).map(d=>d.operationId)).toEqual(['R1'])
  })
  it('拒绝其它标签页的过期版本并原子交接成功的草稿',async()=>{
    const draft:Draft={id:'id',saved:0,path,meta,body:'hello',attachments:[]}
    await saveDraft(draft)
    const stale=await getDraft('id')
    draft.body='world';await saveDraft(draft)
    await expect(saveDraft(stale!)).rejects.toThrow(/别处/)
    await finalize(draft,delta)
    expect(await getDraft('id')).toBeUndefined()
    expect((await changes()).length).toBe(1)
    await retire({...delta,commit:'stale'})
    expect((await changes()).length).toBe(1)
    await retire(delta)
    expect(await changes()).toEqual([])
  })

  it('keeps one offline category job across retries, then records the remote commit',async()=>{
    const job=await queueCategory('  Dev  ')
    expect(job).toMatchObject({name:'Dev',action:'add',id:expect.any(String)})
    expect(await queueCategory('dev')).toEqual(job)
    expect(await categoryJobs()).toEqual([job])
    await expect(confirmCategory(job,'invalid')).rejects.toThrow(/SHA/)
    expect(await categoryJobs()).toEqual([job])
    const commit='a'.repeat(40)
    expect(await confirmCategory(job,commit)).toBe(true)
    expect(await categoryJobs()).toEqual([{...job,commit}])
    expect(await queueCategory(' dev ')).toEqual({...job,commit})
  })

  it('retires category jobs only with an accepted deployment checkpoint',async()=>{
    const commit='a'.repeat(40)
    const initial:Snapshot={...snapshot,sourceCommit:'0'.repeat(40),categories:[]}
    const deployed:Snapshot={...snapshot,sourceCommit:commit,categories:['空分类']}
    const job=await queueCategory('空分类')
    await confirmCategory(job,commit)
    await acceptSnapshot(initial,[])
    expect(await categoryJobs()).toEqual([{...job,commit}])
    await expect(acceptSnapshot(deployed,[], 'stale', [{...job,commit}])).rejects.toThrow(/别处/)
    expect(await categoryJobs()).toHaveLength(1)
    expect(await getCache('checkpoint')).toEqual(initial)
    await acceptSnapshot(deployed,[],initial.sourceCommit,[{...job,commit}])
    expect(await categoryJobs()).toEqual([])
    expect(await getCache('checkpoint')).toEqual(deployed)
  })
})
