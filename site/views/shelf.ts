import { ArrowLeft, ArrowRight, ArrowUpRight, CalendarDays, CodeXml, Feather, Plus, Search, Settings, Trash2, Files, Leaf, FileText, Github, Pin } from 'lucide'
import { authorEntry,config, github, profile, url } from '../config'
import { button,date,el,icon,input,link,picture,toast, type Page } from '../components/ui'
import { importControl } from '../components/import-dialog'
import { api } from '../services/auth'
import { archiveYears, articlesInMonth, type ArchiveYear } from '../services/archive'
import { articles, categories, imageResolver, setPinned } from '../services/repository'
import { search } from '../services/search'
import { documentTrail } from '../shared/categories'
import { cleanLegacyPreview } from '../shared/documents'
import { pagination,pageSizes } from '../shared/pagination'
import { documentPath } from '../shared/paths'
import { kinds,type Entry } from '../types'

function mark(text:string,q:string) {
  const fragment=document.createDocumentFragment()
  if(!q) {fragment.append(text); return fragment}
  const terms=q.split(/\s+/).filter(Boolean).map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  const parts=text.split(new RegExp(`(${terms.join('|')})`,'ig'))
  parts.forEach((part,i)=>fragment.append(i%2?el('mark','',part):part))
  return fragment
}
export function sticker(e:Entry) {
  return el('span','sticker',icon(CodeXml,16),kinds.note)
}
export function card(e:Entry,src:(path:string)=>string,q='',snippet='',fromCategory='') {
  const href=`#/docs/${encodeURIComponent(e.slug)}${fromCategory?'?category='+encodeURIComponent(fromCategory):''}`
  const a=link('',href,'sheet card')
  const head=el('div','row',sticker(e))
  if(e.language) head.append(el('code','language',e.language))
  if(e.category&&!q.trim()) head.append(el('small','muted',e.category))
  if(q.trim()) head.append(el('small','muted doc-path',documentTrail(e.category)))
  if(e.pinned) head.append(el('small','pinned-note',icon(Pin,13),'置顶'))
  const footer=el('div','row meta')
  for(const tag of e.tags) footer.append(el('span','tag','#',mark(tag,q)))
  const amount=`${e.wordCount.toLocaleString()} 字${e.imageCount?` · ${e.imageCount} 张图`:''}`
  footer.append(el('small','push row',icon(CalendarDays,14),date(e.updated),`· ${amount}`))
  if(e.cover) {
    const cover=picture(src(e.cover),'','cover'); cover.onerror=()=>cover.remove(); a.append(cover)
  }
  const preview=e.preview ?? cleanLegacyPreview(e.summary,Array.from(e.summary).length===120)
  a.append(head,el('h2','',mark(e.title,q)),el('p','',mark(q&&snippet?snippet:preview,q)),footer)
  return a
}
function identity() {
  const username=github.username
  const handle=username?profile:authorEntry?'#/settings':'#/'
  const avatar=link('',handle,'avatar')
  const img=picture(username?`${profile}.png?size=240`:url('hills.svg'),username||'山间落日')
  img.onerror=()=>avatar.replaceChildren(username.slice(0,1).toUpperCase()||'闲')
  avatar.append(img)
  const address=link(username?`github.com/${username}`:authorEntry?'配置 GitHub 身份':config.site.title,handle,'address',Github)
  address.append(icon(ArrowUpRight,14))
  const text=el('div','profile-info',el('h2','',username||config.site.title),address)
  if(github.bio) text.append(el('p','',github.bio))
  return el('aside','sheet profile',avatar,text,el('div','sprig',icon(Leaf,19)))
}
function empty() {
  const writer=api()
  const paper=el('section','sheet empty ruled',picture(url('desk.svg'),'','desk'),
    el('h2','',writer?'这里还什么都没有 —— 随手记第一篇':'笔记本刚刚翻开'),
    el('p','',writer?'写两行说明，贴一段命令或截图，就可以发布了。':'这里还什么都没有，第一篇笔记还在路上。'))
  if(writer) paper.append(link('记一篇','#/new','btn primary',Plus),el('small','','也可以拖一个 .md 文件到这里'))
  else {
    paper.append(link('先去看看关于','#/about','btn primary',ArrowRight))
    if(authorEntry) paper.append(el('small','','去',link('设置','#/settings','ink',Settings),'填入 GitHub 令牌即可开始写作。'))
  }
  return paper
}
function archivePanel(years:ArchiveYear[],group?:ArchiveYear,selectedMonth?:number) {
  const panel=el('section','sheet archive-panel')
  panel.setAttribute('aria-label','文档归档')
  if(!group) {
    if(!years.length) panel.append(el('p','muted','还没有已发布文档。'))
    else {
      const list=el('div','archive-years')
      for(const year of years) {
        const row=link('',`#/?year=${year.year}`,'archive-year')
        row.setAttribute('aria-label',`查看 ${year.year} 年各月文档，共 ${year.count} 篇`)
        row.append(el('span','',`${year.year} 年`),el('small','',`${year.count} 篇`))
        list.append(row)
      }
      panel.append(list)
    }
    return panel
  }
  panel.append(el('div','archive-heading',link('返回年份','#/','ink archive-back',ArrowLeft),el('span','archive-current-year',`${group.year} 年`)))
  const months=el('div','archive-months')
  group.months.forEach((count,index)=>{
    const number=String(index+1).padStart(2,'0')
    const month=link('',`#/?year=${group.year}&month=${number}`,`archive-month${count?'':' is-empty'}${selectedMonth===index+1?' is-selected':''}`)
    month.setAttribute('aria-label',`${group.year} 年 ${number} 月，${count} 篇文档`)
    if(selectedMonth===index+1) month.setAttribute('aria-current','page')
    month.append(el('span','',`${number} 月`),el('small','',`${count} 篇`))
    months.append(month)
  })
  panel.append(months)
  return panel
}
export function home(params=new URLSearchParams()):Page {
  const all=articles(), images=imageResolver(), years=archiveYears(all)
  const group=years.find(year=>year.year===params.get('year'))
  const requestedMonth=params.get('month')||''
  const period=group?.year===params.get('year') && /^(0[1-9]|1[0-2])$/.test(requestedMonth)
    ? {year:group.year,month:Number(requestedMonth)} : null
  const shown=period?articlesInMonth(all,period.year,period.month):all.slice(0,config.homeRecentCount)
  const heading=period?`${period.year} 年 ${String(period.month).padStart(2,'0')} 月文档`:'最近写的'
  const title=el('div','heading row',icon(Feather,26),el('h1','',heading),el('span','count',`共 ${period?shown.length:all.length} 篇`))
  if(period) title.append(link('返回最近写的',`#/?year=${period.year}`,'ink push'))
  const more=link('全部文档','#/docs','ink more'); more.append(icon(ArrowRight))
  const feed=el('section','feed',title,...(shown.length?shown.map(entry=>card(entry,images.src)):
    [period?el('section','sheet empty',el('h2','','本月还没有已发布文档。'),el('p','','换个月份看看，或返回最近写的。')):empty()]),more)
  const node=el('div','home',feed,el('div','home-sidebar',identity(),archivePanel(years,group,period?.month)))
  if(period) requestAnimationFrame(()=>{
    const name=title.querySelector('h1')!
    if(!name.isConnected) return
    name.tabIndex=-1
    name.focus({preventScroll:true})
    if(matchMedia('(max-width:899px)').matches) name.scrollIntoView({block:'start'})
  })
  else if(group) requestAnimationFrame(()=>{
    const back=node.querySelector<HTMLAnchorElement>('.archive-back')
    if(back?.isConnected) back.focus({preventScroll:true})
  })
  return {node,dispose:images.release}
}
export function documents(params:URLSearchParams):Page {
  let all=articles()
  const images=imageResolver()
  const title=el('div','row heading',icon(FileText,25),el('h1','','文档'),el('span','count',`共 ${all.length} 篇`))
  const importer=api()?importControl():undefined
  if(importer) {
    importer.button.id='import-toggle'
    title.append(link('草稿箱','#/drafts','push ink',Files),link('回收站','#/trash','ink',Trash2),importer.button,link('记一篇','#/new','btn primary',Plus))
  }
  const node=el('section','documents',title)
  const query=input('搜标题、命令，或者一行报错…',params.get('q')||'','search'); query.maxLength=180
  const filters=el('div','filters row')
  const results=el('div','results'), pager=el('div','document-pagination')
  pager.setAttribute('role','navigation');pager.setAttribute('aria-label','文档分页')
  const form=el('div','filterBox',el('label','lookup',icon(Search,21),query),filters)
  const options=(values:string[])=>Object.fromEntries([...new Set(values.filter(Boolean))].sort().map(x=>[x,x]))
  function select(name:string,placeholder:string,values:Record<string,string>) {
    const control=el('select'); control.setAttribute('aria-label',placeholder)
    control.add(new Option(placeholder,''))
    for(const [key,text] of Object.entries(values)) if(key) control.add(new Option(text,key))
    const initial=params.get(name)||''
    if(initial&&!Object.hasOwn(values,initial)) control.add(new Option(initial,initial))
    control.value=initial
    control.onchange=()=>update(name,control.value)
    filters.append(control)
  }
  select('category','全部分类',Object.fromEntries(categories().map(name=>[name,name])))
  select('tag','全部标签',options(all.flatMap(e=>e.tags))); select('sort','最近更新',{words:'字数最多'})
  filters.append(button('清空筛选',()=>{
    const size=params.get('size')
    params=new URLSearchParams(size?{size}:undefined)
    query.value=''; filters.querySelectorAll('select').forEach(s=>s.value=''); update('q','')
  },'ink'))
  function update(name:string,value:string) {
    if(value) params.set(name,value); else params.delete(name)
    params.delete('page')
    history.replaceState(null,'',`#/docs${params.size?'?'+params:''}`)
    draw()
  }
  function resultCard(entry:Entry,q:string,snippet:string) {
    const item=card(entry,images.src,q,snippet)
    if(!api()||entry.deleted||entry.path===config.aboutPath||!documentPath.test(entry.path)) return item
    const wrapper=el('div','pin-card',item)
    const wasPinned=Boolean(entry.pinned)
    const control=button(wasPinned?'取消置顶':'置顶',async()=>{
      await setPinned(entry,!wasPinned)
      all=articles()
      if(!wasPinned) params.delete('page')
      draw()
      const replacement=[...results.querySelectorAll<HTMLButtonElement>('.pin-action')]
        .find(button=>button.dataset.path===entry.path)
      if(replacement) replacement.focus({preventScroll:true})
      else {
        const status=pager.querySelector<HTMLElement>('.page-status')
        if(status) {status.tabIndex=-1;status.focus({preventScroll:true})}
      }
      toast(wasPinned?'已取消置顶。':'已置顶，公开读者将在部署后看到。')
    },'pin-action',Pin)
    control.dataset.path=entry.path
    control.title=wasPinned?`取消置顶《${entry.title}》`:`置顶《${entry.title}》`
    control.setAttribute('aria-label',`${wasPinned?'取消置顶':'置顶'}《${entry.title}》`)
    control.setAttribute('aria-pressed',String(wasPinned))
    wrapper.append(control)
    return wrapper
  }
  function draw() {
    const q=params.get('q')?.trim()||''
    const hits=search(all,params), state=pagination(hits.length,params)
    params=state.params
    const current=`#/docs${params.size?'?'+params:''}`
    if(location.hash!==current) history.replaceState(null,'',current)
    results.replaceChildren(...hits.slice(state.start,state.end).map(h=>resultCard(h.entry,q,h.snippet)))
    if(!hits.length) results.append(all.length?el('p','sheet empty','没翻到这篇，换个关键词或清空筛选试试。'):empty())
    const size=el('select');size.setAttribute('aria-label','每页篇数')
    for(const value of pageSizes)size.add(new Option(String(value),String(value)))
    size.value=String(state.size)
    size.onchange=()=>{
      const next=new URLSearchParams(params);next.delete('page')
      if(size.value==='10')next.delete('size');else next.set('size',size.value)
      location.hash=`#/docs${next.size?'?'+next:''}`
    }
    const status=el('small','muted page-status',`${hits.length?`显示 ${state.start+1}–${state.end} 篇 · `:''}共 ${hits.length} 篇${state.pages>1?` · 第 ${state.page}/${state.pages} 页`:''}`)
    status.setAttribute('aria-live','polite')
    pager.replaceChildren(el('div','row page-info',status,el('label','row page-size','每页',size,'篇')))
    if(state.pages<=1)return
    const href=(page:number)=>{
      const next=new URLSearchParams(params)
      if(page===1)next.delete('page');else next.set('page',String(page))
      return `#/docs${next.size?'?'+next:''}`
    }
    const controls=el('div','row page-controls')
    const previous=button('上一页',()=>{location.hash=href(state.page-1)},'btn')
    previous.disabled=state.page===1;controls.append(previous)
    const first=Math.max(1,Math.min(state.page-2,state.pages-4))
    for(let number=first;number<=Math.min(first+4,state.pages);number++) {
      const page=button(String(number),()=>{location.hash=href(number)},'page-number')
      page.setAttribute('aria-label',`第 ${number} 页`)
      if(number===state.page)page.setAttribute('aria-current','page')
      controls.append(page)
    }
    const next=button('下一页',()=>{location.hash=href(state.page+1)},'btn')
    next.disabled=state.page===state.pages;controls.append(next)
    const field=input('页码','','number');field.min='1';field.max=String(state.pages);field.step='1';field.required=true
    const jump=el('form','row page-jump',el('label','row','跳至',field,'页'))
    const submit=el('button','btn','跳转');submit.type='submit';jump.append(submit)
    jump.onsubmit=event=>{
      event.preventDefault()
      const page=Number(field.value)
      if(!Number.isSafeInteger(page)||page<1||page>state.pages) {field.reportValidity();return}
      location.hash=href(page)
    }
    pager.append(controls,jump)
  }
  query.oninput=()=>update('q',query.value.trim())
  if(all.length>500) node.append(el('p','muted','已有 500 多篇笔记，检索变慢时可考虑 FlexSearch。'))
  node.append(form,results,pager); draw()
  return {node,dispose:()=>{importer?.close(false);images.release()}}
}
