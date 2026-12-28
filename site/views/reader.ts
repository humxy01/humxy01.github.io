import { ArrowLeft, ChevronRight, EyeOff, List, ListCollapse, MoveHorizontal, MoveLeft, MoveRight, Pencil, Trash2 } from 'lucide'
import { config } from '../config'
import { button,date,el,icon,link,missing,toast,tool,type Page } from '../components/ui'
import { api } from '../services/auth'
import { about,articles,imageResolver,load,pendingAttachments,submit } from '../services/repository'
import { fromEntry } from '../services/drafts'
import { moveDraft } from '../services/trash'
import { parse } from '../shared/documents'
import { categoryKey } from '../shared/categories'
import { search } from '../services/search'
import type { Entry } from '../types'
import { sticker } from './shelf'
import { renderMarkdown } from '../services/markdown'

export async function toggleDelete(entry:Entry) {
  if(!confirm(`确定${entry.deleted?'恢复':'移入回收站'}《${entry.title}》？${entry.deleted?'':'文件会移至 GitHub 仓库的 trash/ 目录，不会自动删除。'}`)) return
  if(entry.deleted && !entry.path.startsWith('trash/')) {
    // Older installations kept deleted documents in docs/; restore their flag once.
    const draft=await fromEntry(entry)
    draft.meta.deleted=false
    draft.meta.deletedAt=undefined
    await submit(draft)
  } else {
    const draft=moveDraft(entry,await load(entry),pendingAttachments(entry.path))
    await submit(draft)
  }
  toast(entry.deleted?'已经恢复':'已移入仓库回收站。')
  location.hash=entry.deleted ? `#/docs/${entry.slug}` : '#/docs'
}
export async function read(slug:string, params:URLSearchParams,isAbout=false):Promise<Page> {
  const entry=isAbout?about():articles().find(e=>e.slug===slug)
  if(!entry && !isAbout) return missing()
  const body=entry ? parse(await load(entry)).body:''
  const text=body.trim()?body:'这里用于记录技术笔记。站主可在设置页配置仅本仓库 Contents 读写的 Fine-grained PAT，再到文档页新增笔记。令牌仅供自用，泄露请在 GitHub Developer settings 撤销。本站使用 Vite、TypeScript 和 GitHub Pages。'
  const images=imageResolver(), prose=renderMarkdown(text,images.src,toast)
  const category=entry?.category||''
  const fromCategory=category && params.get('category') && categoryKey(params.get('category')!)===categoryKey(category)
  const back=fromCategory?`#/categories/${encodeURIComponent(category)}`:isAbout?'#/':'#/docs'
  const node=el('article','reader'), actions=el('div','row actions',link(fromCategory?'返回分类':isAbout?'首页':'返回文档',back,'ink',ArrowLeft))
  if(api()) {
    actions.append(link(isAbout?'编辑此页':'编辑',isAbout?'#/edit-about':`#/edit/${slug}`,'ink push',Pencil))
    if(!isAbout&&entry) actions.append(button('移入回收站',()=>toggleDelete(entry),'ink danger',Trash2))
  }
  const article=el('div','reading',actions)
  const title=entry?.title||'关于这里'
  if(entry&&!isAbout) {
    const meta=el('div','row muted',sticker(entry),...entry.tags.map(tag=>link('#'+tag,'#/docs?tag='+encodeURIComponent(tag),'tag')))
    const count=`${entry.wordCount} 字${entry.imageCount?` · ${entry.imageCount} 张图`:''}`
    const byline=el('small','byline',`${date(entry.updated)} · ${count}`)
    if(category) byline.append(' · ',link(category,`#/categories/${encodeURIComponent(category)}`,'ink'))
    article.append(meta,el('h1','',title),byline)
  } else if (!/^#\s/.test(text)) article.append(el('h1','',title))
  article.append(prose)
  if(entry&&!isAbout) {
    const neighbors=search(articles(),new URLSearchParams(fromCategory?{category}:undefined)).map(hit=>hit.entry)
    const index=neighbors.findIndex(item=>item.path===entry.path)
    if(index>=0&&neighbors.length>1) {
      const adjacent=el('div','article-neighbors')
      adjacent.setAttribute('role','navigation');adjacent.setAttribute('aria-label','相邻文档')
      function neighbor(offset:number,label:string,cls:string) {
        const other=neighbors[index+offset]
        if(!other)return
        const href=`#/docs/${encodeURIComponent(other.slug)}${fromCategory?'?category='+encodeURIComponent(category):''}`
        const a=link('',href,'ink article-neighbor '+cls)
        a.title=other.title
        a.append(el('span','neighbor-copy',el('small','neighbor-label',label),el('strong','neighbor-title',other.title)))
        if(offset<0)a.prepend(icon(MoveLeft,24));else a.append(icon(MoveRight,24))
        adjacent.append(a)
      }
      neighbor(-1,'上一篇','article-previous');neighbor(1,'下一篇','article-next')
      article.append(adjacent)
    }
  }
  node.append(article)
  const readingDoc=Boolean(entry&&!isAbout)
  const progress=el('progress','progress'); progress.max=1
  if(readingDoc) {
    node.prepend(progress)
    try {node.classList.toggle('wide',localStorage.getItem('wide')==='true')} catch {}
    const width=button('',()=>{
      const value=node.classList.toggle('wide'); label.textContent=value?'标准宽度':'加宽'
      try {localStorage.setItem('wide',String(value))} catch {}
    },'ink',MoveHorizontal)
    const label=el('span','',node.classList.contains('wide')?'标准宽度':'加宽');width.append(label);actions.append(width)
  }
  const headings=[...prose.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')]
  const toc=el('aside','toc')
  toc.id='article-outline'; toc.tabIndex=0; toc.setAttribute('aria-label','文章目录')
  const mobile=matchMedia('(max-width:899px)')
  const stack:{depth:number;index:number}[]=[]
  const items=headings.map((h,i)=>{
    h.id ||= `part-${i+1}`
    const depth=Number(h.dataset.outlineDepth||1)
    while(stack.length && stack[stack.length-1].depth>=depth) stack.pop()
    const parent=stack.at(-1)?.index??-1
    stack.push({depth,index:i})
    const row=el('div','toc-item')
    row.id=`toc-entry-${i+1}`
    row.style.paddingInlineStart=`${Math.min((depth-1)*8,24)}px`
    const section=new URLSearchParams(fromCategory?{category,section:h.id}:{section:h.id})
    const a=link('',`${location.hash.split('?')[0]}?${section}`,'toc-link')
    a.append(el('span','toc-number',`${h.dataset.outlineNumber||''} `),el('span','toc-label',h.dataset.outlineLabel||h.textContent||''))
    a.title=a.textContent.trim()
    a.onclick=e=>{e.preventDefault(); history.replaceState(null,'',a.href); h.scrollIntoView(); toc.classList.remove('open'); syncTrigger()}
    row.append(a)
    return {row,link:a,parent,children:[] as number[],disclosure:undefined as HTMLButtonElement|undefined}
  })
  items.forEach((item,i)=>{if(item.parent>=0) items[item.parent].children.push(i)})
  const branches=items.filter(item=>item.children.length)
  function setExpanded(item:typeof items[number],expanded:boolean) {
    const control=item.disclosure!
    control.setAttribute('aria-expanded',String(expanded))
    control.title=`${expanded?'折叠':'展开'}${item.link.textContent.trim()}的子标题`
    control.setAttribute('aria-label',control.title)
  }
  for(const item of branches) {
    const control=button('',()=>{setExpanded(item,control.getAttribute('aria-expanded')!=='true'); updateVisibility()},'toc-disclosure',ChevronRight)
    control.setAttribute('aria-controls',item.children.map(i=>items[i].row.id).join(' '))
    item.disclosure=control; item.row.prepend(control); setExpanded(item,true)
  }
  const controls=el('div','toc-controls')
  const hide=tool(EyeOff,'隐藏大纲',()=>{
    toc.hidden=true; toc.classList.remove('open'); node.classList.add('outline-hidden')
    syncTrigger(); trigger.focus()
  })
  hide.classList.add('toc-action'); controls.append(hide)
  const fold=branches.length ? tool(ListCollapse,'折叠多级标题',()=>{
    const collapse=branches.some(item=>item.disclosure?.getAttribute('aria-expanded')==='true')
    for(const item of branches) setExpanded(item,!collapse)
    updateVisibility()
  }) : undefined
  if(fold) {fold.classList.add('toc-action'); fold.setAttribute('aria-pressed','false'); controls.append(fold)}
  const triggerLabel=el('span','','目录')
  const trigger=button('',()=>{
    if(toc.hidden) {toc.hidden=false; node.classList.remove('outline-hidden')}
    if(mobile.matches) toc.classList.toggle('open')
    else hide.focus()
    syncTrigger()
  },'btn toc-trigger',List)
  trigger.append(triggerLabel); trigger.setAttribute('aria-controls',toc.id)
  function syncTrigger() {
    triggerLabel.textContent=mobile.matches?'目录':toc.hidden?'显示大纲':'目录'
    trigger.setAttribute('aria-expanded',String(mobile.matches ? !toc.hidden&&toc.classList.contains('open') : !toc.hidden))
  }
  function updateVisibility() {
    for(const item of items) item.row.hidden=item.parent>=0 && (items[item.parent].row.hidden || items[item.parent].disclosure?.getAttribute('aria-expanded')==='false')
    fold?.setAttribute('aria-pressed',String(branches.every(item=>item.disclosure?.getAttribute('aria-expanded')==='false')))
    update()
  }
  const onBreakpoint=()=>{toc.classList.remove('open'); syncTrigger()}
  if(items.length) {
    toc.append(el('div','toc-head',el('h3','','这篇写了什么'),controls),...items.map(item=>item.row))
    node.append(toc,trigger); syncTrigger()
    mobile.addEventListener('change',onBreakpoint)
  } else node.classList.add('solo')
  let highlighted:HTMLAnchorElement|undefined
  function update() {
    let current=Math.max(0,headings.findLastIndex(h=>h.getBoundingClientRect().top<155))
    while(items[current]?.row.hidden) current=items[current].parent
    const next=items[current]?.link
    if(highlighted!==next) {
      highlighted?.classList.remove('active'); next?.classList.add('active'); highlighted=next
    }
    if(readingDoc) progress.value=scrollY/Math.max(1,document.documentElement.scrollHeight-innerHeight)
  }
  window.addEventListener('scroll',update,{passive:true})
  requestAnimationFrame(()=>{
    if(!node.isConnected) return
    document.title=(isAbout?'关于':title)+' · '+config.site.title
    headings.find(h=>h.id===params.get('section'))?.scrollIntoView(); update()
  })
  return {node,dispose(){window.removeEventListener('scroll',update);mobile.removeEventListener('change',onBreakpoint);images.release()}}
}
