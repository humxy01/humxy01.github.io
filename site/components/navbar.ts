import { BookOpen, Moon, Pencil, Search, Settings, Sun, X } from 'lucide'
import { authorEntry,config,url } from '../config'
import { el,icon,input,link,picture,setTheme,tool } from './ui'
import { api } from '../services/auth'
import { articles } from '../services/repository'
import { search } from '../services/search'
import { documentTrail } from '../shared/categories'

let dialog:HTMLDialogElement|null=null

function highlight(text:string,q:string) {
  const fragment=document.createDocumentFragment()
  const terms=q.split(/\s+/).filter(Boolean).map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  if(!terms.length) {fragment.append(text);return fragment}
  text.split(new RegExp(`(${terms.join('|')})`,'ig')).forEach((part,i)=>fragment.append(i%2?el('mark','',part):part))
  return fragment
}

function closeSearch(restoreFocus=false) {
  if(!dialog?.open)return
  dialog.dataset.restoreFocus=String(restoreFocus)
  dialog.close()
}

function openSearch() {
  if(dialog?.open)return
  const modal=el('dialog','sheet search-dialog')
  modal.setAttribute('aria-label','搜索文章')
  const field=input('请输入关键字','','search')
  field.id='modal-search';field.maxLength=180
  const results=el('div','search-results')
  results.id='modal-search-results';results.setAttribute('role','region');results.setAttribute('aria-label','搜索结果')
  field.setAttribute('aria-controls',results.id)
  function draw() {
    const q=field.value.trim()
    if(!q) {results.replaceChildren(el('p','muted','输入关键字，搜索标题、标签、正文或命令。'));return}
    const hits=search(articles(),new URLSearchParams({q}))
    const count=el('small','muted',`找到 ${hits.length} 篇`);count.setAttribute('aria-live','polite')
    results.replaceChildren(count)
    if(!hits.length)results.append(el('p','muted','没有找到匹配的文章，试试别的关键词。'))
    for(const {entry,snippet} of hits) {
      const hit=link('',`#/docs/${encodeURIComponent(entry.slug)}`,'search-hit')
      hit.append(el('strong','',highlight(entry.title,q)),el('small','muted doc-path',documentTrail(entry.category)),el('span','muted',highlight(snippet||entry.summary,q)))
      hit.onclick=()=>closeSearch()
      results.append(hit)
    }
  }
  field.oninput=draw;draw()
  modal.append(el('div','search-line',icon(Search,21),field,tool(X,'关闭搜索',()=>closeSearch(true))),results)
  modal.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();closeSearch(true)}
  },true)
  modal.addEventListener('click',event=>{
    if(event.target!==modal)return
    const {left,right,top,bottom}=modal.getBoundingClientRect()
    if(event.clientX<left||event.clientX>right||event.clientY<top||event.clientY>bottom)closeSearch(true)
  })
  modal.addEventListener('close',()=>{
    if(dialog===modal)dialog=null
    modal.remove()
    const toggle=document.querySelector<HTMLButtonElement>('#search-toggle')
    toggle?.setAttribute('aria-expanded','false')
    if(modal.dataset.restoreFocus!=='false')toggle?.focus()
  })
  dialog=modal
  document.body.append(modal)
  modal.showModal()
  document.querySelector('#search-toggle')?.setAttribute('aria-expanded','true')
  field.focus()
}

export function navbar(key:string,resetSearch=false) {
  if(resetSearch)closeSearch()
  const dark=document.documentElement.dataset.theme==='dark'
  const brand=link(config.site.title,'#/','brand'); brand.prepend(picture(url(dark?'notebook-dark.svg':'notebook.svg')))
  const nav=el('nav'); nav.setAttribute('aria-label','主导航')
  for(const item of config.nav) {
    if(item.key==='search') {
      const toggle=el('button','search-toggle',item.label)
      toggle.type='button';toggle.id='search-toggle';toggle.setAttribute('aria-haspopup','dialog')
      toggle.setAttribute('aria-expanded',String(Boolean(dialog?.open)))
      toggle.onclick=openSearch
      nav.append(toggle)
    } else {
      const a=link(item.label,item.route)
      if(item.key===key)a.setAttribute('aria-current','page')
      nav.append(a)
    }
  }
  const tools=el('div','tools',tool(dark?Sun:Moon,dark?'切换浅色':'切换深色',()=>setTheme(dark?'light':'dark')))
  if(authorEntry) {
    const settings=link('','#/settings','tool',Settings); settings.title='设置'; settings.setAttribute('aria-label','设置')
    if(key==='settings')settings.classList.add('selected')
    tools.append(settings)
  }
  const writer=Boolean(api())
  const mode=el('small','mode',icon(writer?Pencil:BookOpen,16),writer?'当前为作者模式':'当前为阅读模式')
  document.querySelector('#bar')!.replaceChildren(el('div','wrap top',brand,nav,mode,tools))
}
