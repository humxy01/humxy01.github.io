import { ArrowLeft, Bold, CodeXml, Heading2, ImagePlus, Italic, Link2, Quote, Send, Save, Trash2 } from 'lucide'
import { config } from '../config'
import { kinds,type Draft } from '../types'
import { button,el,failure,icon,input,link,message,missing,toast,tool,type Page } from '../components/ui'
import { abandonJob,fromEntry,makeDraft,start } from '../services/drafts'
import { api } from '../services/auth'
import { prepare } from '../services/images'
import { about,articles,categories,imageResolver,pendingCategories,submit } from '../services/repository'
import { categoryKey, normalizeCategory } from '../shared/categories'
import { dropDraft,saveDraft,getDraft } from '../services/storage'
import { renderMarkdown } from '../services/markdown'
import { collectTags,formatTagInput,parseTagInput,recommendTags } from '../services/tag-suggestions'
import { exportsFor } from './manage'

export async function choose(params=new URLSearchParams()):Promise<Page> {
  const draft=makeDraft()
  const selected=categories().find(name=>categoryKey(name)===categoryKey(params.get('category')||''))
  if(selected)draft.meta.category=selected
  await start(draft)
  return {node:el('p','','正在打开草稿…')}
}
export async function edit(slug:string,isAbout=false):Promise<Page> {
  const entry=isAbout?about():articles().find(e=>e.slug===slug)
  if(!entry&&!isAbout) return missing()
  const draft=entry?await fromEntry(entry):makeDraft('note','',undefined,true)
  draft.meta.title ||= isAbout?'关于这里':''
  await start(draft)
  return {node:el('p','','正在打开草稿…')}
}
export async function editor(id:string):Promise<Page> {
  const draft=await getDraft(id)
  if(!draft)return missing()
  if(!draft.job) draft.meta.type='note'
  if(draft.move) return {node:el('section','manage',link('返回草稿箱','#/drafts','ink',ArrowLeft),
    el('h1','','移动任务待核对'),el('p','muted',`${draft.move.source} → ${draft.move.target}。原文已保存在本地，不能在此编辑；请下载备份或从草稿箱重新提交。`),
    exportsFor(draft),button('重新提交',async()=>{
      const entry=await submit(draft);location.hash=entry.deleted?'#/trash':`#/docs/${entry.slug}`
    },'btn primary',Send))}
  return workbench(draft)
}
function workbench(d:Draft):Page {
  const node=el('section','editor'), m=d.meta, isAbout=d.path===config.aboutPath
  const knownTags=isAbout?[]:collectTags(articles(),config.aboutPath)
  const status=el('small','muted','已保存到本地'), alert=el('div','danger')
  const fields=el('fieldset','fields'), title=input('给这篇笔记起个名字',m.title)
  const category=el('select');category.setAttribute('aria-label','分类')
  category.add(new Option('请选择分类（发布前必选）',''))
  const knownCategories=categories()
  for(const name of knownCategories) category.add(new Option(name,name))
  const current=knownCategories.find(name=>categoryKey(name)===categoryKey(m.category))||m.category
  if(current&&!knownCategories.includes(current)) category.add(new Option(current,current))
  category.value=current
  const categoryField=el('div','category-field',category,link('新建分类','#/categories','ink'))
  const tags=input('标签，用空格或逗号分隔；多词标签请加双引号',formatTagInput(m.tags))
  const summary=input('摘要（留空自动提取）',m.summary)
  const suggestions=el('div','tag-suggestions',el('small','muted','正文匹配的已有标签 · 点击添加'))
  const tagChoices=el('div','row tag-choices')
  suggestions.setAttribute('role','group');suggestions.setAttribute('aria-label','正文匹配的已有标签')
  suggestions.append(tagChoices);suggestions.hidden=true
  const slug=input('文件名标识',m.slug);slug.readOnly=!!d.baseSha||!!d.attachments.length||isAbout
  const meta=el('details','details',el('summary','',`文档路径 · ${d.path}`),el('label','','文件标识（插图或首次发布后固定）',slug))
  title.className='title'
  fields.append(title)
  if(!isAbout)fields.append(el('div','edit-meta',categoryField,tags,summary),suggestions,meta)
  const body=el('textarea'); body.value=d.body; body.setAttribute('aria-label','Markdown 正文');body.placeholder='随手记点什么，也可以粘贴或拖入截图。'
  const preview=el('div','preview'),work=el('div','work',body,preview)
  let images=imageResolver(d.attachments)
  let busy=false, processing=false,dirty=false,discarding=false,revision=0,previewTimer=0
  let pending=Promise.resolve()
  function renderSuggestions() {
    const names=recommendTags(knownTags,body.value,m.tags)
    suggestions.hidden=!names.length
    tagChoices.replaceChildren(...names.map(name=>{
      const add=button(name,()=>{
        if(fields.disabled)return
        const selected=parseTagInput(tags.value)
        if(selected.some(tag=>tag.toLowerCase()===name.toLowerCase()))return
        tags.value=formatTagInput([...selected,name]);change();renderSuggestions();tags.focus()
      },'tag-suggestion')
      add.setAttribute('aria-label',`添加推荐标签 ${name}`)
      return add
    }))
  }
  function render() {
    clearTimeout(previewTimer)
    preview.replaceChildren(renderMarkdown(body.value,images.src,toast))
    renderSuggestions()
  }
  function flush() {
    if(discarding)return pending
    const seq=revision
    pending=pending.catch(()=>{}).then(async()=>{
      if(!dirty || seq!==revision) return
      try {
        await saveDraft(d)
        if(seq===revision){dirty=false;status.textContent='已保存到本地 · 刚刚'}
      } catch(e) { status.textContent='保存失败，请先下载备份';alert.textContent=message(e);throw e }
    })
    return pending
  }
  function change() {
    if(d.job||busy)return
    m.title=title.value.trim();m.tags=parseTagInput(tags.value)
    m.category=category.value.trim();m.summary=summary.value.trim();d.body=body.value
    if(!slug.readOnly && /^[a-z\d_-]+$/.test(slug.value) && `docs/${slug.value}.md`!==config.aboutPath) {
      m.slug=slug.value; d.path=`docs/${m.slug}.md`;meta.querySelector('summary')!.textContent=`文档路径 · ${d.path}`
    }
    dirty=true; revision++;status.textContent='正在保存…';alert.textContent=''
    void flush().catch(()=>{})
    clearTimeout(previewTimer);previewTimer=window.setTimeout(render,220)
  }
  fields.oninput=change
  category.onchange=change
  function insert(left:string,right='',hint='') {
    if(fields.disabled)return
    const start=body.selectionStart, end=body.selectionEnd
    const selection=body.value.slice(start,end)||hint
    body.setRangeText(left+selection+right,start,end,'end');body.focus()
    if(selection) body.setSelectionRange(start+left.length,start+left.length+selection.length)
    change()
  }
  const chooser=input('插入截图','','file');chooser.accept='image/png,image/webp,image/jpeg,image/gif';chooser.multiple=true;chooser.hidden=true
  const backup=el('div','backup')
  function refreshExports(){ backup.replaceChildren(exportsFor(d)) }
  async function attach(files:File[]) {
    if(!files.length||processing||fields.disabled)return
    if(slug.value!==m.slug)throw new Error('请先修正文件标识。')
    processing=true;slug.readOnly=true
    try {
      for(const file of files) {
        const att=await prepare(file,m.slug)
        d.attachments.push(att);images.release();images=imageResolver(d.attachments)
        body.setSelectionRange(body.selectionEnd,body.selectionEnd)
        insert('\n![',`](../${att.path})\n`,'图片说明'); refreshExports();await flush()
      }
    } finally {processing=false;slug.readOnly=!!d.baseSha||!!d.attachments.length||isAbout;chooser.value=''}
  }
  chooser.onchange=()=>attach([...(chooser.files||[])]).catch(failure)
  body.onpaste=e=>{
    const files=[...(e.clipboardData?.files||[])]
    if(files.length){e.preventDefault();void attach(files).catch(failure)}
  }
  work.ondragover=e=>e.preventDefault()
  work.ondrop=e=>{
    e.preventDefault();e.stopPropagation();void attach([...(e.dataTransfer?.files||[])]).catch(failure)
  }
  const toolbar=el('div','row toolbar',chooser,
    tool(Heading2,'二级标题',()=>insert('\n## ', '\n','标题')),tool(Bold,'加粗',()=>insert('**','**','重点')),
    tool(Italic,'斜体',()=>insert('*','*','文字')),tool(Link2,'链接',()=>insert('[','](https://)','链接文字')),
    tool(CodeXml,'代码块',()=>insert('\n```bash\n','\n```\n','命令')),tool(Quote,'引用',()=>insert('\n> ')),
    tool(ImagePlus,'插入图片',()=>chooser.click()))
  const modes=el('div','row modes')
  for (const [key,name] of Object.entries({write:'编辑',split:'双栏',show:'预览'})) {
    const b=button(name,()=>{node.dataset.mode=key;render()},'ink '+key); modes.append(b)
  }
  fields.append(el('div','row tools-line',toolbar,modes),work)
  node.dataset.mode=innerWidth<768?'write':'split'
  const save=button('发布',send,'btn primary',Send)
  const discard=d.baseSha?button('放弃本次修改',discardEdit,'btn discard-edit',Trash2):null
  const retry=button('重新提交',send,'btn primary',Send)
  const continueEdit=d.pin?button('放弃本次置顶',async()=>{
    if(!confirm('丢弃这份本地置顶任务？不会撤销已发生的 GitHub 提交；请先核对远端版本并下载备份。'))return
    await abandonJob(d);await dropDraft(d.id,d.saved);location.replace('#/docs')
  }):button('取消本次提交，继续写',async()=>{
    if(!confirm('取消未完成的发布并清理临时分支？本地草稿会保留。')) return
    await abandonJob(d); location.reload()
  })
  const compare=button('核对远端版本',async()=>{
    const remote=await api()?.read(d.path)
    if(!remote) throw new Error('远端还没有这篇文档。')
    const area=el('textarea');area.readOnly=true;area.value=remote.markdown
    const panel=el('section','sheet panel',el('h3','','GitHub 当前版本 · 请先复制需要保留的内容'),area)
    if(d.pin) panel.append(el('p','muted','如需编辑正文，请先放弃置顶任务，再重新打开文档。'))
    else panel.append(button('保留本地正文，以此版本为修改基础',async()=>{
      if(!confirm('请确认已核对差异。下一次发布将用合并后的本地正文替换此远端版本。'))return
      await abandonJob(d);d.baseSha=remote.sha;await saveDraft(d);location.reload()
    }))
    compare.replaceWith(panel)
  },'ink')
  const recovery=el('div','row recovery',retry,continueEdit,compare)
  function lock(){
    fields.disabled=busy||!!d.job||!!d.pin;save.hidden=!!d.job||!!d.pin;recovery.hidden=(!d.job&&!d.pin)||busy
    if(discard) discard.hidden=busy||!!d.job||!!d.pin
    if((d.job||d.pin)&&!busy) status.textContent=`等待重试 · 已上传 ${d.job?.uploaded.length??0} 张图`
  }
  async function discardEdit() {
    if(busy||processing||d.job) return toast('请等图片处理或提交完成。')
    if(!confirm('确定放弃本次修改？只会删除这份本地草稿和未发布图片，不会更改 GitHub 中的原文。操作无法撤销，建议先下载备份。')) return
    busy=true;discarding=true;lock();status.textContent='正在放弃本次修改…';alert.textContent=''
    let removed=false
    try {
      await pending.catch(()=>{})
      await dropDraft(d.id,d.saved)
      dirty=false;removed=true
    } catch(e) {
      status.textContent='放弃失败，本地草稿仍在';alert.textContent=message(e)
    } finally {discarding=false;busy=false;lock()}
    if(removed)location.replace(isAbout?'#/about':`#/docs/${m.slug}`)
  }
  async function send() {
    if(busy||processing) return toast('请等当前操作完成。')
    if(slug.value!==m.slug) throw new Error('标识只允许小写字母、数字、短横线和下划线，不能占用关于页。')
    if(!isAbout&&!d.baseSha&&!d.pin) {
      let selected:string
      try { selected=normalizeCategory(category.value) } catch { alert.textContent='请先选择分类';category.focus();return }
      if(pendingCategories().some(job=>job.action==='delete' && categoryKey(job.name)===categoryKey(selected))) {
        alert.textContent='该分类正在删除，请选择其他分类';category.focus();return
      }
    }
    busy=true;lock(); alert.textContent=''
    try {
      await flush(); status.textContent='正在提交…'
      const entry=await submit(d,s=>status.textContent=s)
      toast('已写入 GitHub，这里可以直接读了。')
      location.replace(isAbout?'#/about':entry.deleted?'#/trash':`#/docs/${entry.slug}`)
    } catch(e) {
      status.textContent=dirty?'未保存，请下载备份':'未发布 · 本地草稿已保留';alert.textContent=message(e)
    } finally {busy=false;lock()}
  }
  const saveLocal=()=>discarding?Promise.resolve():flush().then(()=>toast('已保存到本地'))
  function key(e:KeyboardEvent) {if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();void saveLocal().catch(failure)}}
  window.addEventListener('keydown',key)
  node.append(el('div','row editor-head',link('草稿箱','#/drafts','ink',ArrowLeft),el('span','sticker',isAbout?'关于页':kinds.note),status,tool(Save,'保存本地草稿',saveLocal),...(discard?[discard]:[]),save),alert,recovery,fields,backup)
  lock();render();refreshExports()
  return {node,busy:()=>dirty||processing||busy,async leave(){
    if(processing||busy) {toast('请等图片处理或提交完成。');return false}
    if(dirty && !confirm('改动尚在保存，保存完成后离开？'))return false
    try {await flush();return true} catch {return confirm('未能保存！建议取消离开并下载备份。仍要离开吗？')}
  },dispose(){window.removeEventListener('keydown',key);clearTimeout(previewTimer);images.release()}}
}
