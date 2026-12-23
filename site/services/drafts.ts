import { config,github,repoURL,ready } from '../config'
import { parse,serialize } from '../shared/documents'
import { type Entry,type Draft,type Kind,type Meta } from '../types'
import { dropDraft,getDraft,saveDraft } from './storage'
import { load } from './repository'
import { api } from './auth'
import { convertDocument } from './imports'
import { toast } from '../components/ui'
import { cancel } from './publisher'
import note from '../../templates/note.md?raw'
import essay from '../../templates/essay.md?raw'
import walkthrough from '../../templates/walkthrough.md?raw'

export function makeDraft(type:Kind,raw?:string,entry?:Entry,about=false):Draft {
  const id=crypto.randomUUID(), stamp=new Date().toISOString()
  const parsed=parse(raw??{note,essay,walkthrough}[type])
  const slug=entry?.slug || (about ? config.aboutPath.slice(5,-3) : `${stamp.slice(0,10)}-${id.slice(0,8)}`)
  const fields=parsed.meta
  const meta:Meta={slug, type,category:fields.category||'',tags:fields.tags||[],created:entry?.created||stamp,updated:stamp,
    title:raw!==undefined?fields.title||entry?.title||'':about?'关于这里':'',summary:raw!==undefined?fields.summary||'':'',deleted:entry?.deleted||false}
  return {id,meta,body:parsed.body,path:about?config.aboutPath:`docs/${slug}.md`,baseSha:entry?.contentSha,attachments:[],saved:0}
}
export async function start(d:Draft,signal?:AbortSignal) {
  if(signal?.aborted)return
  await saveDraft(d)
  if(signal?.aborted) {await dropDraft(d.id);return}
  if(navigator.storage?.persist) void navigator.storage.persist().catch(()=>{})
  location.hash=`#/drafts/${d.id}`
}
export async function importFile(file:File,signal?:AbortSignal) {
  if(!api()) throw new Error('请先在设置中启用作者模式。')
  const {format,body,warning}=await convertDocument(file)
  if(signal?.aborted)return
  const draft=format==='md' ? makeDraft(parse(body).meta.type||'note',body) : makeDraft('note','')
  if(format!=='md') draft.body=body
  draft.meta.title ||= file.name.replace(/\.(?:md|txt|docx)$/i,'').slice(0,120)
  await start(draft,signal)
  if(warning&&!signal?.aborted)toast(warning)
}
export async function fromEntry(entry:Entry) {
  return makeDraft(entry.type,await load(entry),entry,entry.path===config.aboutPath)
}
export async function abandonJob(draft:Draft) {
  if(!draft.job) return
  const client=api()
  if(!client) throw new Error('请先恢复令牌，以便清理未完成的提交。')
  const fresh=await getDraft(draft.id)
  if(fresh?.saved!==draft.saved) throw new Error('草稿有变化，请重新打开。')
  await cancel(draft,client)
  await saveDraft(draft)
}
export function download(draft:Draft,zip=false) {
  const md=draft.move?.markdown || draft.job?.markdown || serialize(draft.meta,draft.body)
  if(!zip) return fileDownload(new Blob([md],{type:'text/markdown;charset=utf-8'}),`${draft.meta.slug}.md`)
  return exportArchive(draft,md)
}
async function exportArchive(draft:Draft,md:string) {
  const {zipSync,strToU8}=await import('fflate')
  const entries:Record<string,Uint8Array>={[draft.move?.source||draft.path]:strToU8(md)}
  for(const a of draft.attachments) entries[a.path]=new Uint8Array(await a.blob.arrayBuffer())
  fileDownload(new Blob([new Uint8Array(zipSync(entries,{level:0}))]),`${draft.meta.slug}.zip`)
}
function fileDownload(blob:Blob,name:string) {
  const a=document.createElement('a'); a.download=name; a.href=URL.createObjectURL(blob); a.click()
  window.setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
export async function copyPR(draft:Draft) {
  if(!ready) throw new Error('请先配置仓库。')
  const base=encodeURIComponent(github.branch)
  const href=draft.job?.branch?`${repoURL}/compare/${base}...${encodeURIComponent(draft.job.branch)}?expand=1`:
    draft.baseSha?`${repoURL}/edit/${base}/${draft.move?.source||draft.path}`:`${repoURL}/new/${base}?filename=${encodeURIComponent(draft.path)}`
  await navigator.clipboard.writeText(href)
}
