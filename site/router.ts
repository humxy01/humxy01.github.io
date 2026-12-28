import {authorEntry,config} from './config'
import {api} from './services/auth'
import {offline} from './services/repository'
import {importFile} from './services/drafts'
import {button,el,failure,link,message,missing,toast,type Page} from './components/ui'
import {navbar} from './components/navbar'
import {home,documents} from './views/shelf'
import {categoryList,categoryDetail} from './views/categories'
import {read} from './views/reader'
import {choose,edit,editor} from './views/editor'
import {settings,draftList,trash} from './views/manage'

type View=(query:URLSearchParams)=>Page|Promise<Page>
const views:Record<string,View>={home,documents,categories:categoryList,about:q=>read('',q,true)}
const main=document.querySelector('main')!
let page:Page|undefined, last='',active='',version=0
async function route() {
  let hash=location.hash||'#/'
  const seq=++version
  if(page?.leave && !(await page.leave())) {history.replaceState(null,'',last);return}
  if(seq!==version)return
  if(hash.split('?')[0]==='#/search') {
    const q=new URLSearchParams(hash.split('?')[1]).get('q')?.trim().slice(0,180)
    hash=`#/docs${q?'?'+new URLSearchParams({q}):''}`
    history.replaceState(null,'',hash)
  }
  const [route,query]=hash.split('?'), params=new URLSearchParams(query)
  const tab=config.nav.find(n=>n.route===route)
  const [key,id]=route.slice(2).split('/')
  active=tab?.key || (key==='edit-about'?'about':key==='categories'||key==='settings'?key:'documents')
  navbar(active,true)
  let result:Page
  try {
    if(tab && Object.hasOwn(views,tab.key)) result=await views[tab.key](params)
    else if(key==='categories'&&id&&route.split('/').length===3) {
      try {result=categoryDetail(decodeURIComponent(id))} catch {result=missing()}
    }
    else if(key==='docs'&&id) result=await read(decodeURIComponent(id),params)
    else if(!authorEntry && ['new','drafts','edit','edit-about','trash'].includes(key)) result=missing()
    else if(key==='settings') result=await settings()
    else if(route==='#/drafts') result=await draftList()
    else if(!api()&&['new','drafts','edit','edit-about','trash'].includes(key)) result=await settings()
    else if(key==='new')result=await choose(params)
    else if(key==='edit'||key==='edit-about')result=await edit(id,key==='edit-about')
    else if(key==='drafts'&&id)result=await editor(id)
    else if(key==='trash') result=trash()
    else result=missing()
  } catch(e) {
    result={node:el('section','sheet empty',el('h2','','这页暂时没打开'),el('p','',message(e)),link('回首页','#/','ink'),button('重试',()=>location.reload()))}
  }
  if(seq!==version){result.dispose?.();return}
  page?.dispose?.();page=result;last=hash
  document.title=result.node.classList.contains('category-detail')?`${result.node.querySelector('h1')?.textContent} · ${config.site.title}`:
    tab?`${tab.label} · ${config.site.title}`:config.site.title
  main.replaceChildren(result.node)
  if(offline)main.prepend(el('p','warning row','索引暂时无法更新，仅显示本地内容。',button('重试',()=>location.reload(),'ink')))
  scrollTo(0,0)
}
export function run(){
  window.addEventListener('theme',()=>navbar(active))
  window.addEventListener('hashchange',route)
  window.addEventListener('beforeunload',e=>{if(page?.busy?.()){e.preventDefault();e.returnValue=true}})
  window.addEventListener('storage',e=>{if(!e.key) {navbar(active);void route()}})
  window.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files'))e.preventDefault()})
  window.addEventListener('drop',e=>{
    e.preventDefault()
    if(!api()||!e.dataTransfer?.files.length || page?.leave)return
    if(e.dataTransfer.files.length!==1)return toast('一次只拖入一个 Markdown 文件。')
    if(!/\.md$/i.test(e.dataTransfer.files[0].name))return toast('拖入仅支持 .md；其他格式请使用文档页的「导入」。')
    importFile(e.dataTransfer.files[0]).catch(failure)
  })
  void route()
}
