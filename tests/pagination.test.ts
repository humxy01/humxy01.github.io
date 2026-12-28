import { describe, expect, it } from 'vitest'
import { pagination } from '../site/shared/pagination'

describe('document pagination', () => {
  it('defaults to ten articles and keeps filter parameters in canonical URLs', () => {
    const state=pagination(51,new URLSearchParams('q=Git&category=%E5%B7%A5%E5%85%B7'))
    expect(state).toMatchObject({size:10,pages:6,page:1,start:0,end:10})
    expect(state.params.toString()).toBe('q=Git&category=%E5%B7%A5%E5%85%B7')
  })

  it.each([10,20,30,40,50])('supports a page size of %i', size => {
    const state=pagination(51,new URLSearchParams({size:String(size),page:'2',tag:'笔记'}))
    expect(state).toMatchObject({size,pages:Math.ceil(51/size),page:2,start:size,end:Math.min(size*2,51)})
    expect(state.params.get('tag')).toBe('笔记')
    expect(state.params.get('size')).toBe(size===10?null:String(size))
  })

  it('clamps out-of-range pages and normalizes malformed values', () => {
    const last=pagination(51,new URLSearchParams('page=999&size=20'))
    expect(last).toMatchObject({size:20,pages:3,page:3,start:40,end:51})
    expect(last.params.toString()).toBe('page=3&size=20')
    for(const query of ['page=0&size=99','page=-1','page=1.5','page=oops','page=01']) {
      const state=pagination(51,new URLSearchParams(query))
      expect(state.page).toBe(1)
      expect(state.params.has('page')).toBe(false)
      expect(state.size).toBe(10)
    }
    expect(pagination(0,new URLSearchParams('page=2'))).toMatchObject({page:1,pages:1,start:0,end:0})
  })
})
