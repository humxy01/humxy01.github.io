import { ArrowDown, ArrowLeft, ArrowUp, Folder, Plus, Trash2 } from 'lucide'
import { api } from '../services/auth'
import { articles, categories, createCategory, deleteCategory, discardCategoryOrder, imageResolver, moveCategory, pendingCategories, pendingCategoryOrder, saveCategoryOrder } from '../services/repository'
import { search } from '../services/search'
import { categoryKey, normalizeCategory } from '../shared/categories'
import { button, el, icon, input, link, message, missing, toast, type Page } from '../components/ui'
import { card } from './shelf'

export function categoryList():Page {
  const node=el('section','documents categories-page')
  const heading=el('div','row heading',icon(Folder,25),el('h1','','分类'))
  const list=el('div','category-list'), removals=el('div','category-removals')
  const sorting=el('div','category-order')
  sorting.setAttribute('role','status');sorting.setAttribute('aria-live','polite')
  const error=el('p','danger');error.setAttribute('role','alert')
  const writer=Boolean(api())
  let field:HTMLInputElement|undefined, create:HTMLButtonElement|undefined, busy=false
  let leaseTimer:number|undefined
  if(writer) {
    field=input('请输入分类名称，点击右侧创建');field.maxLength=60
    create=button('创建分类',()=>attempt(field!.value),'btn primary',Plus)
    const form=el('form','row category-form',field,create)
    form.onsubmit=event=>{event.preventDefault();void attempt(field!.value)}
    node.append(heading,form,error)
  } else {
    node.append(heading)
    if(pendingCategories().length) node.append(el('p','muted','本机仍有待提交分类；恢复作者令牌后可重新提交。'))
    if(pendingCategoryOrder()) node.append(el('p','muted','本机仍有分类排序任务；恢复作者令牌后可核对或重试。'))
  }
  node.append(sorting,list,removals)

  function draw() {
    if(leaseTimer!==undefined) clearTimeout(leaseTimer)
    leaseTimer=undefined
    const names=categories(), jobs=pendingCategories(), entries=articles(), order=pendingCategoryOrder()
    const pendingChange=jobs.some(job=>!job.commit || job.action==='delete' && !job.applied)
    if(create)create.disabled=busy || order?.status==='draft' || order?.status==='saving'
    list.replaceChildren();removals.replaceChildren();sorting.replaceChildren()
    if(writer && pendingChange && !order) sorting.append(el('small','muted','请先完成分类增删任务，再调整排序。'))
    if(writer && order) {
      const label=order.status==='committed' ? '排序已写入 GitHub · 等待 Pages 部署并刷新' :
        order.status==='saving' ? '排序正在提交 · 请稍后核对' :
          order.status==='conflict' ? '已部署的排序与本机记录不一致，请核对 GitHub。' :
            order.attempted ? '排序保存结果未确认 · 仅本机预览；请核对或重试' : '排序待保存 · 仅本机预览'
      sorting.append(el('small','muted',label))
      if(order.status==='draft') {
        const save=button(order.attempted?'核对／重试':'保存排序',saveOrder,'btn primary')
        save.disabled=busy
        sorting.append(save,button(order.attempted?'放弃本地记录':'取消预览',clearOrder,'ink'))
      } else if(order.status==='saving') {
        const remaining=45000-(Date.now()-(order.started??0))
        if(remaining>0) leaseTimer=window.setTimeout(()=>{if(node.isConnected)draw()},remaining+50)
        else {
          const retry=button('核对／重试',saveOrder,'btn primary')
          retry.disabled=busy
          sorting.append(retry)
        }
      } else if(order.status==='conflict') sorting.append(button('清除过期本地记录',clearOrder,'ink'))
    }
    if(!names.length) list.append(el('section','sheet empty',el('h2','','还没有分类'),el('p','','已发布文档的分类会出现在这里。')))
    for(const [index,name] of names.entries()) {
      const count=entries.filter(entry=>categoryKey(entry.category)===categoryKey(name)).length
      const job=jobs.find(item=>item.action!=='delete' && categoryKey(item.name)===categoryKey(name))
      const href=`#/categories/${encodeURIComponent(name)}`
      const entry=link('',href,'category-entry')
      entry.append(el('strong','',name),el('small','muted',`${count} 篇文档`))
      const tile=el('div','sheet category-tile',el('div','row category-main',entry))
      if(writer) {
        const up=button('上移',()=>reorder(name,-1),'ink category-move',ArrowUp)
        const down=button('下移',()=>reorder(name,1),'ink category-move',ArrowDown)
        up.setAttribute('aria-label',`上移分类：${name}`)
        down.setAttribute('aria-label',`下移分类：${name}`)
        up.dataset.categoryKey=down.dataset.categoryKey=categoryKey(name)
        up.disabled=busy || pendingChange || index===0 || Boolean(order && order.status!=='draft')
        down.disabled=busy || pendingChange || index===names.length-1 || Boolean(order && order.status!=='draft')
        const remove=button('删除分类',()=>removeCategory(name),'ink category-delete',Trash2)
        remove.setAttribute('aria-label',`删除分类：${name}`)
        remove.disabled=busy || order?.status==='draft' || order?.status==='saving'
        tile.append(el('div','row category-controls',up,down,remove))
      }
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
      const retry=button(job.commit?'核对／重试':'重新删除',()=>removeCategory(job.name,true),'ink')
      retry.disabled=busy || order?.status==='draft' || order?.status==='saving'
      status.append(retry)
      removals.append(status)
    }
  }
  async function reorder(name:string,direction:-1|1) {
    if(busy)return
    busy=true;error.textContent='';draw()
    let moved=false
    try {await moveCategory(name,direction);moved=true}
    catch(e) {error.textContent=message(e)}
    finally {busy=false;draw()}
    if(!moved)return
    const controls=[...list.querySelectorAll<HTMLButtonElement>('.category-move')]
    const target=controls.find(control=>control.dataset.categoryKey===categoryKey(name) &&
      control.textContent===(direction===-1?'上移':'下移') && !control.disabled)
    const tile=controls.find(control=>control.dataset.categoryKey===categoryKey(name))?.closest('.category-tile')
    ;(target??tile?.querySelector<HTMLAnchorElement>('.category-entry'))?.focus({preventScroll:true})
  }
  async function saveOrder() {
    if(busy)return
    busy=true;error.textContent='';if(create)create.disabled=true;draw()
    try {await saveCategoryOrder();toast('排序已写入 GitHub，等待 Pages 部署。')}
    catch(e) {error.textContent=message(e)}
    finally {busy=false;if(create)create.disabled=false;draw()}
  }
  async function clearOrder() {
    if(busy)return
    const order=pendingCategoryOrder()
    if(order?.attempted && !confirm('只清除本机排序记录，不会撤销可能已写入 GitHub 的修改。请先核对仓库中的 categories.json。确定继续？'))return
    error.textContent=''
    try {await discardCategoryOrder();draw()}
    catch(e) {error.textContent=message(e);draw()}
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
  return {node,dispose:()=>{if(leaseTimer!==undefined)clearTimeout(leaseTimer)}}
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
