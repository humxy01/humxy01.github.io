import { ArrowLeft, Folder, Plus } from 'lucide'
import { api } from '../services/auth'
import { articles, categories, createCategory, imageResolver, pendingCategories } from '../services/repository'
import { search } from '../services/search'
import { categoryKey, normalizeCategory } from '../shared/categories'
import { button, el, icon, input, link, message, missing, type Page } from '../components/ui'
import { card } from './shelf'

export function categoryList():Page {
  const node=el('section','documents categories-page')
  const heading=el('div','row heading',icon(Folder,25),el('h1','','分类'))
  const list=el('div','category-list')
  const error=el('p','danger');error.setAttribute('role','alert')
  const writer=Boolean(api())
  let field:HTMLInputElement|undefined, create:HTMLButtonElement|undefined, busy=false
  if(writer) {
    field=input('新分类名称');field.maxLength=60
    create=button('创建分类',()=>attempt(field!.value),'btn primary',Plus)
    const form=el('form','row category-form',field,create)
    form.onsubmit=event=>{event.preventDefault();void attempt(field!.value)}
    node.append(heading,form,error)
  } else {
    node.append(heading)
    if(pendingCategories().length) node.append(el('p','muted','本机仍有待提交分类；恢复作者令牌后可重新提交。'))
  }
  node.append(list)

  function draw() {
    const names=categories(), jobs=pendingCategories(), entries=articles()
    list.replaceChildren()
    if(!names.length) {
      list.append(el('section','sheet empty',el('h2','','还没有分类'),el('p','','已发布文档的分类会出现在这里。')))
      return
    }
    for(const name of names) {
      const count=entries.filter(entry=>categoryKey(entry.category)===categoryKey(name)).length
      const job=jobs.find(item=>categoryKey(item.name)===categoryKey(name))
      const href=`#/categories/${encodeURIComponent(name)}`
      const tile=el('div','sheet category-tile',link('',href,'category-entry'))
      tile.querySelector('.category-entry')!.append(el('strong','',name),el('small','muted',`${count} 篇文档`))
      if(job) {
        const row=el('div','row category-status',el('small','muted',job.commit?'已写入 GitHub · 等待部署':'待提交 · 仅本机可见'))
        if(writer&&!job.commit) row.append(button('重新提交',()=>attempt(job.name),'ink'))
        tile.append(row)
      }
      list.append(tile)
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
  const job=pendingCategories().find(item=>categoryKey(item.name)===categoryKey(found))
  if(job)node.append(el('p','muted category-notice',job.commit?'已写入 GitHub，等待 Pages 部署后其他读者可见。':'该分类待提交，目前仅本机可见。',link('查看待办','#/categories','ink',ArrowLeft)))
  if(api())node.querySelector('.heading')!.append(link('记一篇',`#/new?category=${encodeURIComponent(found)}`,'btn push',Plus))
  const results=el('div','results',...hits.map(hit=>card(hit.entry,images.src,'','',found)))
  if(!hits.length)results.append(el('section','sheet empty',el('h2','','这个分类还没有文档'),el('p','','为笔记选中此分类并发布后会出现在这里。')))
  node.append(results)
  return {node,dispose:images.release}
}
