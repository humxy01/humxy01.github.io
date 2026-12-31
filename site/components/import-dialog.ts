import { FileText, Upload, X } from 'lucide'
import { importFile } from '../services/drafts'
import { button,el,icon,input,message,tool } from './ui'

export function importControl(label='导入',cls='btn primary') {
  let dialog:HTMLDialogElement|null=null, pending:AbortController|null=null
  function closeImport(restoreFocus=true) {
    if(!dialog?.open)return
    pending?.abort();pending=null
    dialog.dataset.restoreFocus=String(restoreFocus)
    dialog.close()
  }
  function openImport() {
    if(dialog?.open)return
    const modal=el('dialog','sheet import-dialog')
    const heading=el('h2','','选择导入文件的格式');heading.id='import-heading'
    modal.setAttribute('aria-labelledby',heading.id)
    const picker=input('选择导入文件','','file');picker.hidden=true;picker.multiple=false
    const error=el('p','danger');error.setAttribute('role','alert')
    const progress=el('p','muted');progress.setAttribute('role','status')
    const options=el('div','import-options')
    for(const [format,name,hint] of [
      ['md','Markdown · .md','保留文档正文和元信息。'],
      ['txt','纯文本 · .txt','按 UTF-8 读取，保存为 Markdown 草稿。'],
      ['docx','Word · .docx','转换文字和基础排版；图片需重新添加。'],
      ['lake','语雀 · .lake','转换正文并下载可读取的图片链接；失败则不创建草稿。']
    ]) {
      const option=button('',()=>{picker.accept=`.${format}`;picker.click()},'import-option')
      option.append(icon(FileText,22),el('span','',el('strong','',name),el('small','muted',hint)))
      options.append(option)
    }
    picker.onchange=async()=>{
      const file=picker.files?.[0], format=picker.accept.slice(1);picker.value=''
      if(!file||pending)return
      if(!file.name.toLowerCase().endsWith(`.${format}`)) {error.textContent=`请选择 .${format} 文件。`;return}
      const operation=new AbortController();pending=operation
      const buttons=options.querySelectorAll<HTMLButtonElement>('button')
      buttons.forEach(button=>button.disabled=true)
      error.textContent='';progress.textContent='正在导入…关闭窗口可取消。'
      try {
        await importFile(file,operation.signal,(done,total)=>{
          progress.textContent=`正在导入图片 ${done}/${total}…关闭窗口可取消。`
        })
        if(!operation.signal.aborted)closeImport(false)
      } catch(e) {
        progress.textContent=''
        if(!operation.signal.aborted)error.textContent=message(e)
      } finally {
        if(pending===operation)pending=null
        buttons.forEach(button=>button.disabled=false)
      }
    }
    modal.append(el('div','row import-heading',heading,tool(X,'关闭导入',()=>closeImport())),el('p','muted','一次选择一篇，导入后保存在本机草稿箱的待上传区；不会自动发布。'),options,picker,progress,error)
    modal.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();closeImport()}
    },true)
    modal.addEventListener('click',event=>{
      if(event.target!==modal)return
      const {left,right,top,bottom}=modal.getBoundingClientRect()
      if(event.clientX<left||event.clientX>right||event.clientY<top||event.clientY>bottom)closeImport()
    })
    modal.addEventListener('close',()=>{
      if(dialog===modal)dialog=null
      modal.remove();toggle.setAttribute('aria-expanded','false')
      if(modal.dataset.restoreFocus!=='false'&&toggle.isConnected)toggle.focus()
    })
    dialog=modal;document.body.append(modal);modal.showModal()
    toggle.setAttribute('aria-expanded','true')
    options.querySelector<HTMLButtonElement>('button')?.focus()
  }
  const toggle=button(label,openImport,cls,Upload)
  toggle.setAttribute('aria-haspopup','dialog');toggle.setAttribute('aria-expanded','false')
  return {button:toggle,close:closeImport}
}
