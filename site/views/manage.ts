import { Check, Download, Files, Link2, Pencil, Plus, RotateCcw, Trash2, ShieldAlert } from 'lucide'
import { authorEntry,github,ready,repoURL,config } from '../config'
import { api,authorize,clearToken } from '../services/auth'
import { clearCache,drafts,dropDraft,getDraft,saveDraft } from '../services/storage'
import { abandonJob,download,copyPR } from '../services/drafts'
import { checkImportQueue,importOrder,pendingImport,publishImportQueue } from '../services/import-queue'
import { formatTagInput,parseTagInput } from '../services/tag-suggestions'
import { articles,categories,pendingCategories,submit } from '../services/repository'
import { categoryKey } from '../shared/categories'
import { kinds,type Draft } from '../types'
import { checkMoveAbandon } from '../services/trash'
import { button,el,icon,input,link,message,theme,setTheme,toast,type Page } from '../components/ui'
import { importControl } from '../components/import-dialog'
import { toggleDelete } from './reader'

export async function settings():Promise<Page> {
  const writer=api()
  const node=el('section','manage',el('h1','','设置'))
  const modes=el('div','row')
  function choices() {
    modes.replaceChildren(...Object.entries({light:'浅色',dark:'深色',system:'跟随系统'}).map(([value,name])=>button(name,()=>setTheme(value),'btn'+(theme()===value?' chosen':''),theme()===value?Check:undefined)))
  }
  choices(); window.addEventListener('theme',choices)
  if(!authorEntry) {
    node.append(el('section','sheet panel',el('h2','','外观'),modes),el('section','sheet panel',el('h2','','本地数据'),button('清理正文与索引缓存',async()=>{await clearCache();toast('已清理缓存。')},'ink')))
    return {node,dispose:()=>window.removeEventListener('theme',choices)}
  }
  const form=el('section','sheet panel',el('h2','','GitHub 写入权限'),el('p','',writer?'当前标签页会话已授权 · 作者模式':'当前为阅读模式'))
  form.append(ready?link(`${github.username}/${github.repo} · ${github.branch} ↗`,repoURL,'ink'):el('p','danger','尚未配置仓库。通过 GitHub Actions 构建会自动读取仓库信息；本地使用请填写 site.config.json。'))
  const secret=input('粘贴 Fine-grained PAT','','password'); secret.autocomplete='off'; secret.spellcheck=false
  secret.autocapitalize='none'
  secret.setAttribute('autocorrect','off')
  const hint=el('small','muted')
  hint.id='pat-hint'; hint.setAttribute('role','status')
  secret.setAttribute('aria-describedby',hint.id)
  const result=el('p','danger'); result.setAttribute('role','alert')
  function showInputState() {
    result.textContent=''
    hint.textContent=!secret.value.trim() ? '点击输入框后按 Ctrl+V 或 ⌘V，手机可长按粘贴。'
      : ready ? '已输入 · 尚未验证。点击「验证并保存」后仅在本标签页会话中使用。'
      : '已输入 · 仓库尚未配置，暂时不能保存。'
  }
  secret.addEventListener('input',showInputState)
  showInputState()
  const save=button('验证并保存',async()=>{
    result.textContent='正在检查仓库和分支…'
    try {await authorize(secret.value.trim()); secret.value=''; location.reload()} catch(e) {result.textContent=(e as Error).message}
  },'btn primary')
  save.disabled=!ready
  const row=el('div','row',save)
  if(writer) row.append(button('清除本地令牌',()=>{clearToken();location.reload()},'btn danger'))
  form.append(el('div','warning',el('strong','row',icon(ShieldAlert),'仅供个人使用'),el('p','','请用仅限本仓库的 Fine-grained PAT，权限只开 Contents: Read and write。令牌仅存于当前标签页会话，关闭后通常清除，但浏览器恢复会话可能保留；同源脚本仍能读取。不要在公共设备输入。'),el('p','','如有泄露，立即前往 GitHub 撤销。清除本地令牌并不会撤销远端权限。'),el('div','row',link('创建令牌 ↗','https://github.com/settings/personal-access-tokens/new','ink'),link('管理与撤销 ↗','https://github.com/settings/personal-access-tokens','ink'))),secret,hint,el('small','muted','验证只检查访问，不试写。实际发布仍需分支允许写入。'),row,result)
  const local=el('section','sheet panel',el('h2','','本地数据'))
  const saved=await drafts().catch(()=>null)
  if(!saved) local.append(el('p','danger','无法访问 IndexedDB，请先允许浏览器保存本站数据。'))
  else if(writer||saved.length) local.append(link(`草稿箱 · ${saved.length} 篇`,'#/drafts','ink',Files))
  if(writer) local.append(link('回收站','#/trash','ink',Trash2))
  local.append(button('清理正文与索引缓存',async()=>{await clearCache();toast('已清理缓存，草稿和待同步内容仍保留。')},'ink'))
  node.append(el('section','sheet panel',el('h2','','外观'),modes),form,local)
  return {node,dispose:()=>window.removeEventListener('theme',choices)}
}
export function exportsFor(d:Draft) {
  const row=el('div','row',button('下载 .md',()=>download(d),'ink',Download),button('复制提 PR 链接',async()=>{
    await copyPR(d);toast(d.move?'已复制源文件入口；手动提 PR 需同时删除源文件并新增目标文件。':d.job?.branch?'已复制比较链接，提交前请核对分支文件。':'已复制 GitHub 文件入口，请粘贴内容并选择新分支提 PR。')
  },'ink',Link2))
  if(d.attachments.length) row.append(button('含本地图片的 ZIP',()=>download(d,true),'ink',Download))
  return row
}
export async function draftList():Promise<Page> {
  const writer=api(), items=(await drafts()).sort((a,b)=>b.saved-a.saved)
  const queue=items.filter(pendingImport).sort((a,b)=>importOrder(b)-importOrder(a)), others=items.filter(d=>!pendingImport(d))
  const importer=writer?importControl('导入一篇','btn push'):undefined
  const node=el('section','manage',el('div','row',el('h1','','草稿箱'),...(importer?[importer.button,link('记一篇','#/new','btn',Plus)]:[])),el('p','muted','草稿和待上传文档仅保存在当前浏览器。清除网站数据前，请先下载备份。'))
  let busy=false, saving=false, otherCount=others.length
  const dirtyTags=new Set<string>(), tagSaves=new Map<string,HTMLButtonElement>()
  function lock(disabled:boolean) {
    node.querySelectorAll<HTMLButtonElement|HTMLSelectElement|HTMLInputElement>('button,select,input').forEach(control=>control.disabled=disabled)
  }
  function cardFor(d:Draft,queued:boolean) {
    const card=el('section','sheet panel',el('small','muted',`${kinds.note} · ${new Date(d.saved).toLocaleString('zh-CN')}`),el('h2','',d.meta.title||'未命名笔记'))
    if(d.job||d.pin) card.append(el('small','danger',`等待重试 · 已传 ${d.job?.uploaded.length??0} 张图`))
    if(d.move) card.append(el('small','danger',`移动待核对 · ${d.move.source} → ${d.move.target}`))
    if(queued&&writer) {
      const select=el('select');select.setAttribute('aria-label',`分类 · ${d.meta.title||'未命名笔记'}`)
      select.add(new Option('请选择分类（发布前必选）',''))
      const known=categories(), current=known.find(name=>categoryKey(name)===categoryKey(d.meta.category))||d.meta.category
      for(const name of known) select.add(new Option(name,name))
      if(current&&!known.includes(current)) select.add(new Option(current,current))
      select.value=current
      const status=el('small','muted')
      select.onchange=async()=>{
        if(busy||saving)return
        saving=true;lock(true)
        const previous=d.meta.category;d.meta.category=select.value
        status.textContent='正在保存分类…'
        try {await saveDraft(d);status.className='muted';status.textContent='分类已保存到本地'}
        catch(e){d.meta.category=previous;select.value=previous;status.className='danger';status.textContent=message(e)}
        finally {saving=false;lock(false);updateCounts()}
      }
      card.append(el('div','row draft-category',el('label','',`分类 · `,select),link('新建分类','#/categories','ink'),status))
      const tags=input('输入标签',formatTagInput(d.meta.tags))
      tags.setAttribute('aria-label',`标签 · ${d.meta.title||'未命名笔记'}`)
      const hint=el('small','muted','空格或逗号分隔；多词标签请加双引号。')
      const tagStatus=el('small','muted');tagStatus.setAttribute('role','status')
      hint.id=`draft-tags-hint-${d.id}`;tagStatus.id=`draft-tags-status-${d.id}`
      tags.setAttribute('aria-describedby',`${hint.id} ${tagStatus.id}`)
      const saveTags=el('button','btn','保存标签');saveTags.type='button';saveTags.disabled=true
      saveTags.setAttribute('aria-label',`保存标签 · ${d.meta.title||'未命名笔记'}`)
      tagSaves.set(d.id,saveTags)
      tags.oninput=()=>{
        if(tags.value===formatTagInput(d.meta.tags))dirtyTags.delete(d.id)
        else dirtyTags.add(d.id)
        tagStatus.className='muted';tagStatus.textContent=dirtyTags.has(d.id)?'标签尚未保存，请先保存再发布。':''
        updateCounts()
      }
      saveTags.onclick=async()=>{
        if(busy||saving||!dirtyTags.has(d.id))return
        const next={...d,meta:{...d.meta,tags:parseTagInput(tags.value)}}
        saving=true;lock(true);tagStatus.textContent='正在保存标签…'
        try {
          await saveDraft(next)
          d.meta.tags=next.meta.tags;d.saved=next.saved
          tags.value=formatTagInput(d.meta.tags);dirtyTags.delete(d.id)
          tagStatus.className='muted';tagStatus.textContent='标签已保存到本地'
        } catch(e) {
          tagStatus.className='danger'
          tagStatus.textContent=`${message(e)}。${e instanceof Error&&e.message.includes('已在别处修改')?'请复制输入的标签后刷新核对。':'标签尚未保存，可重试或先复制输入内容。'}`
        } finally {saving=false;lock(false);updateCounts()}
      }
      card.append(el('div','draft-tags',el('label','',`标签 · `,tags),saveTags,hint,tagStatus))
    }
    const row=exportsFor(d)
    if(writer) {
      if(!d.move) row.prepend(link(d.job||d.pin?'查看进度':'继续写',`#/drafts/${d.id}`,'ink',Pencil))
      row.prepend(button(queued?'发布':'重新提交',async()=>{
        if(busy||saving)return toast('请等待当前保存或发布完成。')
        if(dirtyTags.size)return toast('请先保存待上传文档的标签。')
        busy=true;lock(true)
        let entry:Awaited<ReturnType<typeof submit>>|undefined
        try {entry=await submit(d)}
        catch(e) {
          if(!queued)throw e
          error.textContent=`${d.meta.title||'未命名笔记'} 发布失败：${message(e)}。本地草稿已保留，请核对后重试。`
          const latest=await getDraft(d.id).catch(()=>undefined)
          if(latest?.job) {
            card.remove();queuedCards.delete(d.id);tagSaves.delete(d.id)
            const index=queue.findIndex(item=>item.id===d.id)
            if(index!==-1)queue.splice(index,1)
            otherSection.append(cardFor(latest,false));otherSection.hidden=false;otherCount++
            otherTitle.textContent=`其他草稿 · ${otherCount} 篇`
          }
        } finally {busy=false;lock(false);updateCounts()}
        if(entry) {
          card.remove()
          if(queued) {
            queuedCards.delete(d.id);tagSaves.delete(d.id)
            const index=queue.findIndex(item=>item.id===d.id)
            if(index!==-1)queue.splice(index,1)
            updateCounts()
          }
          location.hash=entry.path===config.aboutPath?'#/about':entry.deleted?'#/trash':`#/docs/${entry.slug}`
        }
      },'ink',RotateCcw))
      row.append(button('删除',async()=>{
        if(busy||saving)return toast('请等待当前保存或发布完成。')
        if(dirtyTags.size)return toast('请先保存待上传文档的标签。')
        if(!confirm(d.move?'确定丢弃这份本地移动任务？不会撤销已发生的 GitHub 提交，请先下载备份。':'永久删除这份本地草稿和未发布的图片？')) return
        busy=true;lock(true)
        try {
          if(d.move) checkMoveAbandon(d)
          else await abandonJob(d)
          await dropDraft(d.id,d.saved)
        } finally {busy=false;lock(false);updateCounts()}
        location.reload()
      },'ink danger',Trash2))
    }
    card.append(row)
    return card
  }
  const queueTitle=el('h2','',`待上传 · ${queue.length} 篇`)
  const progress=el('p','muted');progress.setAttribute('role','status')
  const error=el('p','danger');error.setAttribute('role','alert')
  const queuedCards=new Map(queue.map(d=>[d.id,cardFor(d,true)]))
  const queueSection=el('section','draft-queue',el('div','row draft-queue-head',queueTitle),el('p','muted','每次导入一篇，先核对正文、分类和标签；集中发布会逐篇写入 GitHub，不是一次性提交。'),progress,error,...queuedCards.values())
  const otherTitle=el('h2','',`其他草稿 · ${otherCount} 篇`)
  const otherSection=el('section','draft-others',otherTitle,...others.map(d=>cardFor(d,false)))
  otherSection.hidden=!otherCount
  const publishAll=el('button','btn primary',`提交发布待上传 ${queue.length} 篇`);publishAll.type='button';publishAll.disabled=!writer||!queue.length
  function updateCounts() {
    queueTitle.textContent=`待上传 · ${queue.length} 篇`
    publishAll.textContent=`提交发布待上传 ${queue.length} 篇`
    publishAll.disabled=!writer||!queue.length||busy||saving||!!dirtyTags.size
    if(importer)importer.button.disabled=busy||saving||!!dirtyTags.size
    for(const [id,save] of tagSaves)save.disabled=busy||saving||!dirtyTags.has(id)
  }
  if(writer) queueSection.querySelector('.draft-queue-head')!.append(publishAll)
  node.append(queueSection,otherSection)
  publishAll.onclick=async()=>{
    if(busy||saving)return
    error.textContent=''
    if(dirtyTags.size){error.textContent='请先保存待上传文档的标签。';return}
    if(!api()){error.textContent='请先在设置中恢复作者令牌。';return}
    const deleting=pendingCategories().filter(job=>job.action==='delete').map(job=>job.name)
    const selected=[...queue].sort((a,b)=>importOrder(a)-importOrder(b))
    try {checkImportQueue(selected,deleting)} catch(e) {error.textContent=message(e);return}
    if(!confirm(`确定逐篇发布这 ${selected.length} 篇待上传文档？每篇单独写入 GitHub；已成功的篇目不能通过停止后续提交撤销。`))return
    busy=true;lock(true)
    try {
      const result=await publishImportQueue(selected,deleting,getDraft,(d,update)=>submit(d,update),(index,total,d,text)=>{
        progress.textContent=`正在发布第 ${index}/${total} 篇：${d.meta.title}${text?` · ${text}`:''}`
      })
      for(const d of result.published) {
        queuedCards.get(d.id)?.remove();queuedCards.delete(d.id);tagSaves.delete(d.id)
        const index=queue.findIndex(item=>item.id===d.id)
        if(index!==-1)queue.splice(index,1)
      }
      if(result.failed) {
        const {draft,error:reason}=result.failed
        error.textContent=`${draft.meta.title||'未命名笔记'} 发布失败：${message(reason)}。已成功的文档不会撤销，请核对失败任务后再重试。`
        const latest=await getDraft(draft.id)
        if(latest?.job) {
          queuedCards.get(draft.id)?.remove();queuedCards.delete(draft.id);tagSaves.delete(draft.id)
          const index=queue.findIndex(item=>item.id===draft.id)
          if(index!==-1)queue.splice(index,1)
          otherSection.append(cardFor(latest,false));otherSection.hidden=false;otherCount++
          otherTitle.textContent=`其他草稿 · ${otherCount} 篇`
        }
        progress.textContent=`本次已发布 ${result.published.length}/${selected.length} 篇；后续文档仍在待上传区。`
      } else progress.textContent=`本次已发布 ${result.published.length} 篇；读者需等待 Pages 部署后刷新。`
      updateCounts()
    } catch(e) {error.textContent=message(e)}
    finally {busy=false;lock(false);updateCounts()}
  }
  if(!writer) node.append(link('恢复令牌后可继续写作 →','#/settings','ink'))
  return {node,busy:()=>busy||saving||!!dirtyTags.size,leave:async()=>{
    if(busy||saving){toast('请等待当前保存或发布完成。');return false}
    if(dirtyTags.size){toast('请先保存待上传文档的标签。');return false}
    return true
  },dispose:()=>importer?.close(false)}
}
export function trash():Page {
  const items=articles(true)
  const node=el('section','manage',el('h1','','回收站'),el('p','muted','文档保留在 GitHub 仓库的 trash/ 目录，不设自动清理期限；旧版在 docs/ 中标记删除的文档也可恢复。公开仓库、Git 历史、Pages 旧部署、缓存和图片仍可能被他人访问。'))
  for(const entry of items) {
    const location=entry.path.startsWith('trash/')?`仓库路径 ${entry.path} · 不会自动删除`:`旧版软删除 · ${entry.path} · 不会自动删除`
    node.append(el('div','sheet panel row',el('div','',el('strong','',entry.title),el('p','muted',location)),button('恢复',()=>toggleDelete(entry),'btn push',RotateCcw)))
  }
  if(!items.length) node.append(el('p','sheet empty','回收站是空的。'))
  return {node}
}
