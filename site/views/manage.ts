import { Check, Download, Files, Link2, Pencil, Plus, RotateCcw, Trash2, ShieldAlert } from 'lucide'
import { authorEntry,github,ready,repoURL,config } from '../config'
import { api,authorize,clearToken } from '../services/auth'
import { clearCache,drafts,dropDraft } from '../services/storage'
import { abandonJob,download,copyPR } from '../services/drafts'
import { articles,submit } from '../services/repository'
import { kinds,type Draft } from '../types'
import { checkMoveAbandon } from '../services/trash'
import { button,el,icon,input,link,theme,setTheme,toast,type Page } from '../components/ui'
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
  const node=el('section','manage',el('div','row',el('h1','','草稿箱'),...(writer?[link('记一篇','#/new','btn push',Plus)]:[])),el('p','muted','草稿保存在当前浏览器。清除网站数据前，请先下载备份。'))
  if(!items.length) node.append(el('p','sheet empty','这里没有没写完的笔记。'))
  for(const d of items) {
    const card=el('section','sheet panel',el('small','muted',`${kinds.note} · ${new Date(d.saved).toLocaleString('zh-CN')}`),el('h2','',d.meta.title||'未命名笔记'))
    if(d.job||d.pin) card.append(el('small','danger',`等待重试 · 已传 ${d.job?.uploaded.length??0} 张图`))
    if(d.move) card.append(el('small','danger',`移动待核对 · ${d.move.source} → ${d.move.target}`))
    const row=exportsFor(d)
    if(writer) {
      if(!d.move) row.prepend(link(d.job||d.pin?'查看进度':'继续写',`#/drafts/${d.id}`,'ink',Pencil))
      row.prepend(button('重新提交',async()=>{
        const entry=await submit(d); location.hash=entry.path===config.aboutPath?'#/about':entry.deleted?'#/trash':`#/docs/${entry.slug}`
      },'ink',RotateCcw))
      row.append(button('删除',async()=>{
        if(!confirm(d.move?'确定丢弃这份本地移动任务？不会撤销已发生的 GitHub 提交，请先下载备份。':'永久删除这份本地草稿和未发布的图片？')) return
        if(d.move) checkMoveAbandon(d)
        else await abandonJob(d)
        await dropDraft(d.id,d.saved); location.reload()
      },'ink danger',Trash2))
    }
    card.append(row); node.append(card)
  }
  if(!writer) node.append(link('恢复令牌后可继续写作 →','#/settings','ink'))
  return {node}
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
