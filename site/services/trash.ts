import { config } from '../config'
import { makeEntry,parse } from '../shared/documents'
import { archiveFor, movePaths, originalPath } from '../shared/paths'
import type { Attachment, Delta, Draft, Entry, Meta } from '../types'
import type { GitHub } from './github'

export function moveDraft(entry:Entry, markdown:string, attachments:Attachment[]=[]):Draft {
  const id=crypto.randomUUID()
  const source=entry.path
  const target=originalPath(source) || archiveFor(source,id)
  if (!movePaths(source,target,config.aboutPath)) throw new Error('无效的文档移动路径')
  if (originalPath(source) && parse(markdown).meta.deleted) {
    throw new Error('归档文件自身仍标记 deleted: true，请先在 GitHub 修改后再恢复。')
  }
  const meta:Meta={slug:entry.slug,title:entry.title,type:entry.type,summary:entry.summary,category:entry.category,
    tags:entry.tags,created:entry.created,updated:entry.updated,deleted:entry.deleted,...(entry.deletedAt&&{deletedAt:entry.deletedAt})}
  return {id,meta,body:parse(markdown).body,path:target,baseSha:entry.contentSha,attachments,saved:0,
    move:{source,target,sourceSha:entry.contentSha,markdown}}
}

export async function publishMove(draft:Draft,client:GitHub|null,save:(draft:Draft)=>Promise<void>):Promise<Delta> {
  await save(draft)
  const move=draft.move
  if (!move || draft.path!==move.target || !movePaths(move.source,move.target,config.aboutPath)) throw new Error('无效的文档移动任务')
  if (!client) throw new Error('移动任务已保存，请先配置 GitHub Token')
  const result=await client.moveDocument({from:move.source,to:move.target,sha:move.sourceSha,
    expectedCommit:move.commit,aboutPath:config.aboutPath},async commit=>{
    move.commit=commit
    await save(draft)
  })
  return {entry:makeEntry(move.target,move.markdown,result.blob),markdown:move.markdown,
    commit:result.commit,removedPath:move.source,attachments:draft.attachments,operationId:draft.id}
}

export function checkMoveAbandon(draft:Draft) {
  if (draft.move?.commit) {
    throw new Error('移动可能已提交或正在另一标签页提交，不能安全删除任务；请下载备份并从草稿箱重新提交或核对 GitHub。')
  }
}
