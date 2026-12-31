// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { describe,it,expect } from 'vitest'
import { makeDraft,start } from '../site/services/drafts'
import { getDraft,dropDraft,saveDraft } from '../site/services/storage'
import { formatTagInput,parseTagInput } from '../site/services/tag-suggestions'

describe('逐篇导入的本地落点',()=>{
  it('保存期间取消时撤销本次新草稿',async()=>{
    const draft=makeDraft('note','# 尚未完成')
    draft.pendingImport=true
    const controller=new AbortController()
    const saving=start(draft,controller.signal,'#/drafts')
    controller.abort()
    await saving
    expect(await getDraft(draft.id)).toBeUndefined()
  })

  it('成功保存后进入待上传区，后续关闭弹窗不丢失草稿',async()=>{
    const draft=makeDraft('note','# 已导入')
    draft.pendingImport=true
    const controller=new AbortController()
    await start(draft,controller.signal,'#/drafts')
    expect(location.hash).toBe('#/drafts')
    controller.abort()
    expect(await getDraft(draft.id)).toMatchObject({pendingImport:true,body:'# 已导入'})
    await dropDraft(draft.id,draft.saved)
  })

  it('保存导入标签且旧版本不能覆盖新标签',async()=>{
    const draft=makeDraft('note','# 带标签的文章')
    draft.pendingImport=true;draft.meta.tags=['Node.js 开发','Git']
    await start(draft,undefined,'#/drafts')
    const stored=(await getDraft(draft.id))!
    expect(parseTagInput(formatTagInput(stored.meta.tags))).toEqual(['Node.js 开发','Git'])
    const candidate={...stored,meta:{...stored.meta,tags:parseTagInput('Git "C++ 教程" Git')}}
    await saveDraft(candidate)
    expect((await getDraft(draft.id))?.meta.tags).toEqual(['Git','C++ 教程'])
    const stale={...stored,meta:{...stored.meta,tags:['过期标签']}}
    await expect(saveDraft(stale)).rejects.toThrow('草稿已在别处修改')
    expect((await getDraft(draft.id))?.meta.tags).toEqual(['Git','C++ 教程'])
    const cleared={...candidate,meta:{...candidate.meta,tags:parseTagInput('')}}
    await saveDraft(cleared)
    expect((await getDraft(draft.id))?.meta.tags).toEqual([])
    await dropDraft(draft.id,cleared.saved)
  })
})
