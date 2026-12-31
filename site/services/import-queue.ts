import type { Draft } from '../types'
import { categoryKey,normalizeCategory } from '../shared/categories'

export const pendingImport = (draft:Draft) => draft.pendingImport===true && !draft.baseSha &&
  !draft.job && !draft.move && !draft.pin && !draft.meta.deleted
export const importOrder = (draft:Draft) => draft.importedAt??draft.saved

export function checkImportQueue(queue:Draft[],deleting:string[]) {
  if(!queue.length) throw new Error('没有待上传的文档。')
  const blocked=new Set(deleting.map(categoryKey))
  for(const draft of queue) {
    const title=draft.meta.title.trim()||'未命名笔记'
    if(!pendingImport(draft)) throw new Error(`${title}：请先核对这篇文档的待提交任务。`)
    if(!draft.meta.title.trim()) throw new Error('未命名笔记：请先填写标题。')
    if(!/^[a-z0-9_-]+$/.test(draft.meta.slug) || draft.path!==`docs/${draft.meta.slug}.md`) {
      throw new Error(`${title}：文档路径无效，请先编辑核对。`)
    }
    let category:string
    try {category=normalizeCategory(draft.meta.category)}
    catch {throw new Error(`${title}：请先选择有效分类。`)}
    if(blocked.has(categoryKey(category))) throw new Error(`${title}：该分类正在删除，请选择其他分类。`)
  }
}

export async function publishImportQueue(
  queue:Draft[],deleting:string[],read:(id:string)=>Promise<Draft|undefined>,
  publish:(draft:Draft,progress:(text:string)=>void)=>Promise<unknown>,
  progress:(index:number,total:number,draft:Draft,text?:string)=>void
) {
  checkImportQueue(queue,deleting)
  const published:Draft[]=[]
  for(const [index,draft] of queue.entries()) {
    try {
      const current=await read(draft.id)
      if(!current || current.saved!==draft.saved || !pendingImport(current)) {
        throw new Error('草稿已在别处修改，请刷新草稿箱并核对。')
      }
      checkImportQueue([current],deleting)
      progress(index+1,queue.length,current)
      await publish(current,text=>progress(index+1,queue.length,current,text))
      published.push(current)
    } catch(error) {
      return {published,failed:{draft,error}}
    }
  }
  return {published}
}
