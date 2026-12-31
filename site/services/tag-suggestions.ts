import MarkdownIt from 'markdown-it'
import type { Entry } from '../types'

export interface KnownTag { label:string; count:number }

const parser = new MarkdownIt({ html:false })

export function collectTags(entries:Entry[], aboutPath:string):KnownTag[] {
  const tags = new Map<string,KnownTag>()
  for (const entry of entries) {
    if (entry.deleted || !entry.path.startsWith('docs/') || entry.path === aboutPath) continue
    const used = new Set<string>()
    for (const raw of entry.tags) {
      const label=raw.trim(), key=label.toLowerCase()
      if (!label || used.has(key)) continue
      used.add(key)
      const known=tags.get(key)
      if (known) known.count++
      else tags.set(key,{label,count:1})
    }
  }
  return [...tags.values()]
}

function visibleText(body:string) {
  const blocks:{text:string;weight:number}[]=[]
  let weight=1
  for (const token of parser.parse(body,{})) {
    if (token.type==='heading_open') weight=3
    else if (token.type==='heading_close') weight=1
    else if (token.type==='inline') {
      const text=(token.children||[]).map(child=>
        child.type==='text' ? child.content : /^(?:softbreak|hardbreak)$/.test(child.type) ? ' ' : ''
      ).join(' ').replace(/(?:https?:\/\/|www\.)[^\s<>]+|\b[^\s@]+@[^\s@]+\b/gi,' ').replace(/\s+/g,' ').trim()
      if (text) blocks.push({text,weight})
    }
  }
  return blocks
}

function matches(text:string,label:string) {
  const short=/^[a-z\d]{1,2}$/i.test(label)
  const haystack=short ? text : text.toLowerCase()
  const needle=short ? label : label.toLowerCase()
  for (let at=haystack.indexOf(needle);at!==-1;at=haystack.indexOf(needle,at+1)) {
    const before=at ? haystack[at-1] : ''
    const after=haystack[at+needle.length]||''
    if (!/[a-z\d_]/i.test(before) && !/[a-z\d_]/i.test(after)) return true
  }
  return false
}

export function recommendTags(known:KnownTag[],body:string,selected:string[]=[],limit=6):string[] {
  if (!body.trim() || !known.length) return []
  const selectedKeys=new Set(selected.map(tag=>tag.toLowerCase()))
  const blocks=visibleText(body)
  return known.flatMap(({label,count})=>{
    if (selectedKeys.has(label.toLowerCase())) return []
    const score=blocks.reduce((sum,block)=>sum+(matches(block.text,label)?block.weight:0),0)
    return score ? [{label,count,score}] : []
  }).sort((a,b)=>b.score-a.score||b.count-a.count||b.label.length-a.label.length||a.label.localeCompare(b.label))
    .slice(0,limit).map(tag=>tag.label)
}

export function parseTagInput(text:string):string[] {
  const result:string[]=[]
  let part='', quoted=false, escape=false
  const flush=()=>{const label=part.trim();if(label && !result.includes(label)) result.push(label);part=''}
  const escaped:Record<string,string>={n:'\n',r:'\r',t:'\t',b:'\b',f:'\f'}
  for (let i=0;i<text.length;i++) {
    const char=text[i]
    if (quoted && escape) {
      if(char==='u' && /^[\da-f]{4}$/i.test(text.slice(i+1,i+5))) {
        part+=String.fromCharCode(parseInt(text.slice(i+1,i+5),16));i+=4
      } else part+=escaped[char]??char
      escape=false
    }
    else if (quoted && char==='\\') escape=true
    else if (char==='"') quoted=!quoted
    else if (!quoted && /[,，\s]/u.test(char)) flush()
    else part+=char
  }
  if (escape) part+='\\'
  flush()
  return result
}

export function formatTagInput(tags:string[]):string {
  return tags.map(tag=>/[\u0000-\u001f,，\s"\\]/u.test(tag)?JSON.stringify(tag):tag).join('，')
}
