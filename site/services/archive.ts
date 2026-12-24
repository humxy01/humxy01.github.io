import type { Entry } from '../types'

export interface ArchiveYear { year:string; count:number; months:number[] }

function creationMonth(entry:Entry) {
  if(entry.deleted || !entry.path.startsWith('docs/')) return null
  const match=/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(entry.created)
  if(!match || !Number.isFinite(Date.parse(entry.created))) return null
  const [,year,part,day]=match, month=Number(part)
  if(month<1 || month>12 || Number(day)<1 || Number(day)>new Date(Date.UTC(Number(year),month,0)).getUTCDate()) return null
  return {year,month}
}

export function archiveYears(entries:Entry[]):ArchiveYear[] {
  const years=new Map<string,ArchiveYear>()
  for(const entry of entries) {
    const created=creationMonth(entry)
    if(!created) continue
    const {year,month}=created
    let group=years.get(year)
    if(!group) {group={year,count:0,months:Array(12).fill(0)};years.set(year,group)}
    group.count++;group.months[month-1]++
  }
  return [...years.values()].sort((a,b)=>Number(b.year)-Number(a.year))
}

export function articlesInMonth(entries:Entry[],year:string,month:number):Entry[] {
  return entries.filter(entry=>{
    const created=creationMonth(entry)
    return created?.year===year && created.month===month
  })
}
