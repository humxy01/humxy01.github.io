import { describe, expect, it } from 'vitest'
import { makeEntry } from '../site/shared/documents'
import { archiveYears, articlesInMonth } from '../site/services/archive'

function entry(path:string,created:string,updated=created,deleted=false) {
  return makeEntry(path,`---\ncreated: ${created}\nupdated: ${updated}\ndeleted: ${deleted}\n---\n正文`,'blob')
}

describe('article archive',()=>{
  it('counts all articles by their creation year and month, not their last edit',()=>{
    const years=archiveYears([
      entry('docs/old.md','2024-02-29'),
      entry('docs/late.md','2025-12-31T23:30:00-08:00'),
      entry('docs/first.md','2026-01-01','2027-04-09'),
      entry('docs/second.md','2026-12-24'),
      entry('docs/removed.md','2026-05-08','2026-05-08',true),
      entry('trash/old--12345678-1234-1234-1234-123456789abc.md','2023-01-01')
    ])
    expect(years.map(({year,count})=>[year,count])).toEqual([['2026',2],['2025',1],['2024',1]])
    expect(years[0].months).toEqual([1,0,0,0,0,0,0,0,0,0,0,1])
    expect(years[1].months[11]).toBe(1)
    expect(years[2].months[1]).toBe(1)
    expect(years.every(group=>group.months.length===12)).toBe(true)
  })

  it('keeps future publication years and omits years without published articles',()=>{
    const years=archiveYears([
      entry('docs/future.md','2027-03-02'),
      entry('docs/current.md','2026-11-04'),
      entry('docs/removed.md','2028-01-01','2028-01-01',true),
      entry('trash/old--12345678-1234-1234-1234-123456789abc.md','2029-01-01'),
      entry('docs/invalid.md','2030-13-01')
    ])
    expect(years.map(({year,count})=>[year,count])).toEqual([['2027',1],['2026',1]])
    expect(years[0].months[2]).toBe(1)
    expect(years[0].months.reduce((total,count)=>total+count,0)).toBe(1)
  })

  it('returns an empty archive for no documents or invalid creation dates',()=>{
    expect(archiveYears([])).toEqual([])
    expect(archiveYears([
      entry('docs/missing.md',''),
      entry('docs/bad-month.md','2026-13-01'),
      entry('docs/bad-day.md','2025-02-29'),
      entry('docs/unreadable.md','not-a-date')
    ])).toEqual([])
  })

  it('filters every published article in the creation month without changing its order',()=>{
    const entries=[
      entry('docs/newer.md','2026-02-04','2028-09-10'),
      entry('docs/older.md','2026-02-01','2026-02-02'),
      entry('docs/other-month.md','2026-03-01','2026-02-02'),
      entry('docs/other-year.md','2025-02-01'),
      entry('docs/offset.md','2025-12-31T23:30:00-08:00'),
      entry('docs/removed.md','2026-02-03','2026-02-03',true),
      entry('trash/old--12345678-1234-1234-1234-123456789abc.md','2026-02-01'),
      entry('docs/invalid.md','2026-02-30')
    ]
    const matches=articlesInMonth(entries,'2026',2)
    expect(matches.map(({path})=>path)).toEqual(['docs/newer.md','docs/older.md'])
    expect(archiveYears(entries).find(group=>group.year==='2026')?.months[1]).toBe(matches.length)
    expect(articlesInMonth(entries,'2025',12).map(({path})=>path)).toEqual(['docs/offset.md'])
    expect(articlesInMonth(entries,'2026',4)).toEqual([])
  })
})
