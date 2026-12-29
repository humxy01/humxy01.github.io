import { ArrowLeft, Folder, Plus, Trash2 } from 'lucide'
import { api } from '../services/auth'
import { articles, categories, createCategory, deleteCategory, imageResolver, pendingCategories } from '../services/repository'
import { search } from '../services/search'
import { categoryKey, normalizeCategory } from '../shared/categories'
import { button, el, icon, input, link, message, missing, toast, type Page } from '../components/ui'
import { card } from './shelf'

export function categoryList():Page {
  const node=el('section','documents categories-page')
  const heading=el('div','row heading',icon(Folder,25),el('h1','','分类'))
  const list=el('div','category-list'), removals=el('div','category-removals')
  const error=el('p','danger');error.setAttribute('role','alert')
  const writer=Boolean(api())
  let field:HTMLInputElement|undefined, create:HTMLButtonElement|undefined, busy=false
  if(writer) {
    field=input('请输入分类名称，点击右侧创建');field.maxLength=60
    create=button('创建分类',()=>attempt(field!.value),'btn primary',Plus)
    const form=el('form','row category-form',field,create)
    form.onsubmit=event=>{event.preventDefault();void attempt(field!.value)}
    node.append(heading,form,error)
  } else {
    node.append(heading)
    if(pendingCategories().length) node.append(el('p','muted','本机仍有待提交分类；恢复作者令牌后可重新提交。'))
  }
  node.append(list,removals)

  function draw() {
    const names=categories(), jobs=pendingCategories(), entries=articles()
    list.replaceChildren();removals.replaceChildren()
    if(!names.length) list.append(el('section','sheet empty',el('h2','','还没有分类'),el('p','','已发布文档的分类会出现在这里。')))
    for(const name of names) {
      const count=entries.filter(entry=>categoryKey(entry.category)===categoryKey(name)).length
      const job=jobs.find(item=>item.action!=='delete' && categoryKey(item.name)===categoryKey(name))
      const href=`#/categories/${encodeURIComponent(name)}`
      const entry=link('',href,'category-entry')
      entry.append(el('strong','',name),el('small','muted',`${count} 篇文档`))
      const row=el('div','row category-main',entry)
      if(writer) {
        const remove=button('删除分类',()=>removeCategory(name),'ink category-delete',Trash2)
        remove.setAttribute('aria-label',`删除分类：${name}`)
        row.append(remove)
      }
      const tile=el('div','sheet category-tile',row)
      if(job) {
        const status=el('div','row category-status',el('small','muted',job.commit?'已写入 GitHub · 等待部署':'待提交 · 仅本机可见'))
        if(writer&&!job.commit) status.append(button('重新提交',()=>attempt(job.name),'ink'))
        tile.append(status)
      }
      list.append(tile)
    }
    if(writer) for(const job of jobs.filter(item=>item.action==='delete')) {
      const status=el('div','sheet row category-removal',
        el('span','',job.name),el('small','muted',job.applied?'已从 GitHub 删除 · 等待部署':job.commit?'删除提交待核对 · 仅本机隐藏':'待删除 · 仅本机隐藏'))
      status.append(button(job.commit?'核对／重试':'重新删除',()=>removeCategory(job.name,true),'ink'))
      removals.append(status)
    }
  }
  async function removeCategory(name:string,retry=false) {
    if(busy)return
    if(articles().some(entry=>categoryKey(entry.category)===categoryKey(name))) {
      toast('该分类下还有文档，无法删除该分类');return
    }
    if(!retry&&!confirm(`确定删除空分类「${name}」？只删除分类名称，不删除任何文档。`))return
    busy=true
    if(create)create.disabled=true
    error.textContent=''
    try {
      await deleteCategory(name)
      toast('分类已从 GitHub 删除，等待 Pages 部署。')
    } catch(e) {
      if(message(e)==='该分类下还有文档，无法删除该分类') toast(message(e))
      else error.textContent=message(e)
    } finally {
      busy=false
      if(create)create.disabled=false
      draw()
    }
  }
  async function attempt(value:string) {
    if(busy)return
    let name:string
    try {name=normalizeCategory(value)} catch(e) {error.textContent=message(e);return}
    if(categories().some(item=>categoryKey(item)===categoryKey(name)) &&
        !pendingCategories().some(item=>categoryKey(item.name)===categoryKey(name))) {
      error.textContent='分类已存在，点击下方分类即可查看。';return
    }
    busy=true
    if(create)create.disabled=true
    error.textContent=''
    try {
      await createCategory(name)
      if(field)field.value=''
    } catch(e) {
      error.textContent=message(e)
    } finally {
      busy=false
      if(create)create.disabled=false
      draw()
    }
  }
  draw()
  return {node}
}

export function categoryDetail(name:string):Page {
  const found=categories().find(item=>categoryKey(item)===categoryKey(name))
  if(!found)return missing()
  const images=imageResolver()
  const hits=search(articles(),new URLSearchParams({category:found}))
  const node=el('section','documents category-detail',
    el('div','row category-breadcrumb',link('全部文档','#/docs','ink'),el('span','muted','>'),link('分类','#/categories','ink'),el('span','muted','>'),el('span','',found)),
    el('div','row heading',icon(Folder,25),el('h1','',found),el('span','count',`共 ${hits.length} 篇`)))
  const job=pendingCategories().find(item=>item.action!=='delete' && categoryKey(item.name)===categoryKey(found))
  if(job)node.append(el('p','muted category-notice',job.commit?'已写入 GitHub，等待 Pages 部署后其他读者可见。':'该分类待提交，目前仅本机可见。',link('查看待办','#/categories','ink',ArrowLeft)))
  if(api())node.querySelector('.heading')!.append(link('记一篇',`#/new?category=${encodeURIComponent(found)}`,'btn push',Plus))
  const results=el('div','results',...hits.map(hit=>card(hit.entry,images.src,'','',found)))
  if(!hits.length)results.append(el('section','sheet empty',el('h2','','这个分类还没有文档'),el('p','','为笔记选中此分类并发布后会出现在这里。')))
  node.append(results)
  return {node,dispose:images.release}
}
