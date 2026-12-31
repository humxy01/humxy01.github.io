import { describe,it,expect } from 'vitest'
import { checkImportQueue,importOrder,pendingImport,publishImportQueue } from '../site/services/import-queue'
import type { Draft } from '../site/types'

function imported(id:string,category='写作'):Draft {
  return {id,meta:{slug:id,title:`文章 ${id}`,type:'note',summary:'',category,tags:[],created:'2026-01-01T00:00:00Z',updated:'2026-01-01T00:00:00Z',deleted:false},
    path:`docs/${id}.md`,body:`正文 ${id}`,attachments:[],saved:1,pendingImport:true}
}

describe('待上传导入队列',()=>{
  it('仅收录未发布且没有待核对任务的导入稿',()=>{
    const draft=imported('first')
    expect(pendingImport(draft)).toBe(true)
    expect(pendingImport({...draft,pendingImport:undefined})).toBe(false)
    expect(pendingImport({...draft,baseSha:'old'})).toBe(false)
    expect(pendingImport({...draft,job:{id:'job',markdown:'',uploaded:[]}})).toBe(false)
    expect(pendingImport({...draft,move:{source:'old',target:'new',sourceSha:'sha',markdown:''}})).toBe(false)
    expect(pendingImport({...draft,pin:{markdown:'',meta:draft.meta}})).toBe(false)
    expect(pendingImport({...draft,meta:{...draft.meta,deleted:true}})).toBe(false)
  })

  it('提前检查所有标题、路径和分类，阻止整批远端写入',async()=>{
    const first=imported('first'), second=imported('second','')
    let writes=0
    await expect(publishImportQueue([first,second],[],async id=>[first,second].find(d=>d.id===id),async()=>{writes++},()=>{}))
      .rejects.toThrow('文章 second：请先选择有效分类')
    expect(writes).toBe(0)
    expect(()=>checkImportQueue([first,imported('third','归档')],['归档'])).toThrow('该分类正在删除')
    expect(()=>checkImportQueue([{...first,meta:{...first.meta,title:''}}],[])).toThrow('请先填写标题')
    expect(()=>checkImportQueue([{...first,path:'docs/about.md'}],[])).toThrow('文档路径无效')
    expect(()=>checkImportQueue([],[])).toThrow('没有待上传')
  })

  it('按队列顺序逐篇发布，并转发当前篇进度',async()=>{
    const list=[imported('first'),imported('second'),imported('third')]
    const writes:string[]=[],progress:string[]=[]
    const result=await publishImportQueue(list,[],async id=>list.find(d=>d.id===id),async(d,update)=>{
      writes.push(d.id);update('上传图片 1/1')
    },(index,total,d,text)=>progress.push(`${index}/${total} ${d.id} ${text||''}`))
    expect(result.published.map(d=>d.id)).toEqual(['first','second','third'])
    expect(result.failed).toBeUndefined()
    expect(writes).toEqual(['first','second','third'])
    expect(progress).toEqual(['1/3 first ','1/3 first 上传图片 1/1','2/3 second ',
      '2/3 second 上传图片 1/1','3/3 third ','3/3 third 上传图片 1/1'])
  })

  it('修改标签更新草稿版本后仍按首次导入顺序发布',async()=>{
    const first=imported('first'), second=imported('second')
    first.importedAt=100;first.saved=900
    second.importedAt=200;second.saved=300
    const list=[second,first].sort((a,b)=>importOrder(a)-importOrder(b))
    const writes:string[]=[]
    await publishImportQueue(list,[],async id=>list.find(d=>d.id===id),async d=>{writes.push(d.id)},()=>{})
    expect(writes).toEqual(['first','second'])
    expect(importOrder(imported('legacy'))).toBe(1)
  })

  it('遇到失败立即停下，保留未开始的文章供下次提交',async()=>{
    const list=[imported('first'),imported('second'),imported('third')]
    const attempted:string[]=[], failure=new Error('暂存分支提交失败')
    const result=await publishImportQueue(list,[],async id=>list.find(d=>d.id===id),async d=>{
      attempted.push(d.id)
      if(d.id==='second')throw failure
    },()=>{})
    expect(attempted).toEqual(['first','second'])
    expect(result.published.map(d=>d.id)).toEqual(['first'])
    expect(result.failed?.draft.id).toBe('second')
    expect(result.failed?.error).toBe(failure)
    expect(pendingImport(list[2])).toBe(true)
  })

  it('每篇发布前重新读取并拒绝版本变化或任务生成，不再提交后续文章',async()=>{
    const list=[imported('first'),imported('second'),imported('third')]
    const writes:string[]=[]
    const result=await publishImportQueue(list,[],async id=>{
      const draft=list.find(d=>d.id===id)!
      return id==='second'?{...draft,saved:2}:draft
    },async d=>{writes.push(d.id)},()=>{})
    expect(writes).toEqual(['first'])
    expect(result.failed?.error).toBeInstanceOf(Error)
    expect((result.failed?.error as Error).message).toContain('已在别处修改')
    const withJob=await publishImportQueue([list[0]],[],async()=>({...list[0],job:{id:'job',markdown:'',uploaded:[]}}),async d=>{writes.push(d.id)},()=>{})
    expect(withJob.failed?.draft.id).toBe('first')
    expect(writes).toEqual(['first'])
  })
})
