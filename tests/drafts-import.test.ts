// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { describe,it,expect } from 'vitest'
import { makeDraft,start } from '../site/services/drafts'
import { getDraft,dropDraft } from '../site/services/storage'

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
})
