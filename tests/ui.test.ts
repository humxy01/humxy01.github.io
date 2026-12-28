// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { el, input } from '../site/components/ui'

describe('native autocomplete', () => {
  it('disables saved suggestions on all input types, text areas, and forms', () => {
    for (const type of ['text', 'search', 'password', 'file']) {
      const field=input('输入内容', '', type)
      expect(field.type).toBe(type)
      expect(field.getAttribute('autocomplete')).toBe('off')
    }
    for (const tag of ['input', 'textarea', 'form'] as const) {
      expect(el(tag).getAttribute('autocomplete')).toBe('off')
    }
  })
})
