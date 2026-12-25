import { ArrowLeft, List, Pencil, Trash2, MoveHorizontal } from 'lucide'
import { config } from '../config'
import { button,date,el,link,missing,toast,type Page } from '../components/ui'
import { api } from '../services/auth'
import { about,articles,imageResolver,load,pendingAttachments,submit } from '../services/repository'
import { fromEntry } from '../services/drafts'
import { moveDraft } from '../services/trash'
import { parse } from '../shared/documents'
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
  const text=body.trim()?body:'这里用于记录技术笔记和长文。站主可在设置页配置仅本仓库 Contents 读写的 Fine-grained PAT，再到文档页新增笔记。令牌仅供自用，泄露请在 GitHub Developer settings 撤销。本站使用 Vite、TypeScript 和 GitHub Pages。'
  const images=imageResolver(), prose=renderMarkdown(text,entry?.type||'note',images.src,toast)
  const node=el('article','reader'), actions=el('div','row actions',link(isAbout?'首页':'返回文档',isAbout?'#/':'#/docs','ink',ArrowLeft))
  if(api()) {
    actions.append(link(isAbout?'编辑此页':'编辑',isAbout?'#/edit-about':`#/edit/${slug}`,'ink push',Pencil))
    if(!isAbout&&entry) actions.append(button('移入回收站',()=>toggleDelete(entry),'ink danger',Trash2))
  }
  const article=el('div','reading',actions)
  const title=entry?.title||'关于这里'
  if(entry&&!isAbout) {
    const meta=el('div','row muted',sticker(entry),...entry.tags.map(tag=>link('#'+tag,'#/docs?tag='+encodeURIComponent(tag),'tag')))
    article.append(meta,el('h1','',title),el('small','byline',`${date(entry.updated)}　·　${entry.type==='walkthrough'?entry.imageCount+' 张截图':entry.wordCount+' 字'}　${entry.category}`))
  } else if (!/^#\s/.test(text)) article.append(el('h1','',title))
  article.append(prose); node.append(article)
  const essay=entry?.type==='essay'&&!isAbout
  const progress=el('progress','progress'); progress.max=1
  if(essay) {
    node.prepend(progress)
    try {node.classList.toggle('wide',localStorage.getItem('wide')==='true')} catch {}
    const width=button('',()=>{
      const value=node.classList.toggle('wide'); label.textContent=value?'标准宽度':'加宽'
      try {localStorage.setItem('wide',String(value))} catch {}
    },'ink',MoveHorizontal)
    const label=el('span','',node.classList.contains('wide')?'标准宽度':'加宽');width.append(label);actions.append(width)
  }
  const headings=[...prose.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')]
  const toc=el('aside','toc',el('h3','','这篇写了什么'))
  toc.tabIndex=0; toc.setAttribute('aria-label','文章目录')
  const links=headings.map((h,i)=>{
    h.id ||= `part-${i+1}`
    const a=link('',`${location.hash.split('?')[0]}?section=${encodeURIComponent(h.id)}`,'toc-link')
    a.style.paddingInlineStart=`${Math.min((Number(h.dataset.outlineDepth||1)-1)*8,24)}px`
    a.append(el('span','toc-number',`${h.dataset.outlineNumber||''} `),el('span','toc-label',h.dataset.outlineLabel||h.textContent||''))
    a.title=a.textContent.trim()
    a.onclick=e=>{e.preventDefault(); history.replaceState(null,'',a.href); h.scrollIntoView(); toc.classList.remove('open')}
    return a
  })
  if (links.length) {
    toc.append(...links)
    node.append(toc,button('目录',()=>toc.classList.toggle('open'),'btn toc-trigger',List))
  } else node.classList.add('solo')
  let previous=-1
  function update() {
    const current=Math.max(0,headings.findLastIndex(h=>h.getBoundingClientRect().top<155))
    if(previous!==current) {
      links[previous]?.classList.remove('active'); links[current]?.classList.add('active'); previous=current
    }
    if(essay) progress.value=scrollY/Math.max(1,document.documentElement.scrollHeight-innerHeight)
  }
  window.addEventListener('scroll',update,{passive:true})
  requestAnimationFrame(()=>{
    if(!node.isConnected) return
    document.title=title+' · '+config.site.title
    headings.find(h=>h.id===params.get('section'))?.scrollIntoView(); update()
  })
  return {node,dispose(){window.removeEventListener('scroll',update);images.release()}}
}
