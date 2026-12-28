import { createElement, type IconNode } from 'lucide'

export type Child = Node|string
export function el<K extends keyof HTMLElementTagNameMap>(tag:K, cls='', ...children:Child[]) {
  const n=document.createElement(tag)
  n.className=cls
  if(tag==='input'||tag==='textarea'||tag==='form') n.setAttribute('autocomplete','off')
  n.append(...children)
  return n
}
export function icon(shape:IconNode, size=18) {
  const n=createElement(shape)
  n.setAttribute('width',String(size)); n.setAttribute('height',String(size))
  n.setAttribute('aria-hidden','true'); n.setAttribute('stroke-width','1.7')
  return n
}
export function link(text:string,href:string,cls='',shape?:IconNode) {
  const a=el('a',cls,text); a.href=href
  if(shape) a.prepend(icon(shape))
  if (href.startsWith('https://')) { a.target='_blank'; a.rel='noopener noreferrer' }
  return a
}
export function picture(src:string,alt='',cls='') {
  const n=el('img',cls); n.alt=alt; n.loading='lazy'; n.src=src; return n
}
export function input(placeholder:string,value='',type='text') {
  const n=el('input'); n.type=type; n.value=value; n.placeholder=placeholder; n.setAttribute('aria-label',placeholder); return n
}
export function button(text:string, action:()=>unknown,cls='btn',shape?:IconNode) {
  const b=el('button',cls,text); b.type='button'
  if(shape) b.prepend(icon(shape))
  b.onclick=async()=>{
    b.disabled=true
    try { await action() } catch(e) { failure(e) } finally { b.disabled=false }
  }
  return b
}
export function tool(shape:IconNode,label:string,action:()=>unknown) {
  const b=button('',action,'tool',shape); b.title=label; b.setAttribute('aria-label',label); return b
}
let timer=0
export function toast(text:string) {
  const box=document.querySelector<HTMLElement>('#notice')!
  box.hidden=false; box.textContent=text
  clearTimeout(timer); timer=window.setTimeout(()=>box.hidden=true,4200)
}
export function failure(error:unknown) { toast(message(error)) }
export function message(error:unknown) { return error instanceof Error ? error.message : '操作没有完成，请重试。' }
export function date(value:string) {return new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value)).replaceAll('/','.')}
export interface Page { node:HTMLElement; dispose?:()=>void; leave?:()=>Promise<boolean>; busy?:()=>boolean }
export function missing():Page {return {node:el('section','sheet empty',el('h1','','这页找不到了'),link('翻翻其他文档 →','#/docs','ink'))}}
export function watchTheme() {
  const system=matchMedia('(prefers-color-scheme: dark)')
  system.onchange=()=>setTheme(theme())
  setTheme(theme())
}
let pref='system'
try {pref=localStorage.getItem('paper-theme')||pref} catch { /* 仍可在内存里切换 */ }
export const theme=()=>pref
export function setTheme(value:string) {
  pref=value
  try {localStorage.setItem('paper-theme',pref)} catch { /* 无存储权限 */ }
  document.documentElement.dataset.theme=value==='system' ? (matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light') : value
  window.dispatchEvent(new Event('theme'))
}
