import MarkdownIt from 'markdown-it'
import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import shell from 'highlight.js/lib/languages/shell'
import python from 'highlight.js/lib/languages/python'
import go from 'highlight.js/lib/languages/go'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import yaml from 'highlight.js/lib/languages/yaml'
import json from 'highlight.js/lib/languages/json'
import sql from 'highlight.js/lib/languages/sql'
import nginx from 'highlight.js/lib/languages/nginx'
import { assetPath, headingFontRanges } from '../shared/documents'
import type { Kind } from '../types'

for (const [name, grammar] of Object.entries({ bash, shell, python, go, javascript, typescript, yaml, json, sql, nginx })) {
  hljs.registerLanguage(name, grammar)
}
hljs.registerAliases(['conf', 'nginx.conf'], { languageName: 'nginx' })
hljs.registerAliases('terminal', { languageName: 'shell' })
hljs.registerLanguage('log', () => ({
  aliases: ['logs'],
  contains: [
    { scope: 'number', begin: /\b\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?)?/ },
    { scope: 'strong', begin: /\b(?:ERROR|FATAL|CRITICAL|PANIC)\b/i },
    { scope: 'keyword', begin: /\bWARN(?:ING)?\b/i },
    { scope: 'string', begin: /\b(?:INFO|DEBUG|TRACE|NOTICE)\b/i },
  ],
}))

const md = new MarkdownIt({ html: false, linkify: true })
md.renderer.rules.link_open = (tokens, i, options, _env, renderer) => {
  if (tokens[i].markup === 'linkify') tokens[i].attrJoin('class', 'auto-url')
  return renderer.renderToken(tokens, i, options)
}
// Keep image paths inert until they have passed the repository path check.
const renderImage = md.renderer.rules.image!
md.renderer.rules.image = (tokens, i, options, env, renderer) => {
  const token = tokens[i]
  token.attrs![token.attrIndex('src')][0] = 'data-image'
  return renderImage(tokens, i, options, env, renderer)
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function button(label: string, action: () => void) {
  const control = element('button', '', label)
  control.type = 'button'
  control.addEventListener('click', action)
  return control
}

const prompt = /^\s*[$#]\s+/
const newline = String.fromCharCode(10)
function enhanceCode(code: HTMLElement, notify: (s: string) => void) {
  const pre = code.parentElement!
  const text = code.textContent ?? ''
  const source = text.endsWith(newline) ? text.slice(0, -1) : text
  const lines = source.split(newline)
  const tag = code.className.replace(/^language-/, '').toLowerCase()
  // A leading # in a shell script may be a comment, not a root prompt.
  const script = /^(bash|sh|zsh)$/.test(tag)
  const session = /^(terminal|console|shellsession)$/.test(tag) ||
    ((tag === '' || tag === 'shell') && lines.some(line => prompt.test(line))) ||
    (script && (/^\s*\$\s+/m.test(source) || lines.every(line => prompt.test(line))))
  const language = session ? 'shell' : tag === 'shell' ? 'bash' : tag
  if (language && hljs.getLanguage(language)) {
    const result = hljs.highlight(source, { language, ignoreIllegals: true })
    code.replaceChildren(DOMPurify.sanitize(result.value, {
      RETURN_DOM_FRAGMENT: true, ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'],
    }) ?? source)
  } else {
    code.textContent = source
  }
  code.classList.add('hljs')
  const block = element('div', session ? 'code-block terminal' : 'code-block')
  const bar = element('div', 'code-bar')
  const label = session ? 'Terminal' : tag || 'text'
  const numbers = element('span', 'line-numbers', lines.map((_, i) => i + 1).join(newline))
  numbers.setAttribute('aria-hidden', 'true')
  pre.prepend(numbers)
  pre.tabIndex = 0
  pre.setAttribute('aria-label', label)

  const long = lines.length > 18
  function setFolded(folded: boolean) {
    fold.textContent = folded ? `展开 ${lines.length} 行` : '折叠'
    fold.setAttribute('aria-expanded', String(!folded))
    pre.hidden = folded && !long
    pre.classList.toggle('folded', folded && long)
  }
  const fold = button('', () => setFolded(fold.getAttribute('aria-expanded') === 'true'))
  setFolded(long)
  const commands = session ? lines.filter(line => prompt.test(line)).map(line => line.replace(prompt, '')) : []
  const copyLabel = commands.length ? '复制命令' : '复制'
  const copy = button(copyLabel, async () => {
    copy.disabled = true
    try {
      await navigator.clipboard.writeText(commands.length ? commands.join(newline) : source)
      copy.textContent = '已复制'
    } catch {
      copy.textContent = '复制失败'
    }
    notify(copy.textContent!)
    window.setTimeout(() => { copy.disabled = false; copy.textContent = copyLabel }, 1500)
  })
  const stack = /^(stack|stacktrace|error|traceback|logs?)$/.test(tag) || /^(Traceback \(most recent call last\):|\s*at .+\(.+:\d+:\d+\)|[\w.]+(?:Exception|Error):)/m.test(source)
  block.classList.toggle('stack',stack)
  const toggleNumbers = button('行号', () => {
    numbers.hidden = !numbers.hidden
    toggleNumbers.setAttribute('aria-pressed',String(!numbers.hidden))
  })
  toggleNumbers.setAttribute('aria-pressed','true')
  bar.append(element('span', '', stack && !tag ? '堆栈' : label), toggleNumbers, fold, copy)
  pre.replaceWith(block)
  block.append(bar, pre)
}

function sectionId(text: string) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s+/g, '-') || 'section'
}

function cleanHeadingNodes(heading: HTMLElement) {
  const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT)
  let nodes: Text[] = []
  function flush() {
    const ranges = headingFontRanges(nodes.map(node => node.data).join(''))
    let offset = 0
    for (const node of nodes) {
      const original = node.data
      const end = offset + original.length
      let text = ''
      let from = offset
      for (const [start, stop] of ranges) {
        if (stop <= offset || start >= end) continue
        text += original.slice(from - offset, Math.max(from, start) - offset)
        from = Math.min(end, stop)
      }
      node.data = text + original.slice(from - offset)
      offset = end
    }
    nodes = []
  }
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest('code')) flush()
    else nodes.push(node)
  }
  flush()
}

function enhanceLinks(root: HTMLElement, image: (path: string) => string) {
  const route = location.hash.split('?')[0]
  const section = (id: string) => route.startsWith('#/') ? `${route}?section=${encodeURIComponent(id)}` : `#${encodeURIComponent(id)}`
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')]
  for (const heading of headings) cleanHeadingNodes(heading)
  const labels = new Map(headings.map(heading => [heading, heading.textContent ?? '']))
  const ids = new Set<string>()
  function assignId(heading: HTMLElement) {
    const base = sectionId(labels.get(heading) ?? '')
    let id = base
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`
    ids.add(id)
    heading.id = id
  }
  for (const heading of headings.filter(heading => /^[Hh][123]$/.test(heading.tagName))) assignId(heading)
  for (const heading of headings.filter(heading => /^[Hh][456]$/.test(heading.tagName))) assignId(heading)

  let roots = 0
  let step = 0
  const outline: { level: number; number: string; children: number }[] = []
  for (const heading of headings) {
    const label = labels.get(heading) ?? ''
    const level = Number(heading.tagName.slice(1))
    while (outline.length && outline[outline.length - 1].level >= level) outline.pop()
    const parent = outline.at(-1)
    const next = parent ? ++parent.children : ++roots
    const number = parent ? `${parent.number}.${next}` : String(next)
    const depth = outline.length + 1
    outline.push({ level, number, children: 0 })
    const authored = /^(\d+(?:\.\d+)+\.?|\d+\.)[ \t]+(?=\S)/.exec(label)
    const manual = authored && authored[1].split('.').filter(Boolean).length === depth ? authored : null
    const prefix = manual ? manual[1] : parent ? number : `${number}.`
    heading.dataset.outlineNumber = prefix
    heading.dataset.outlineDepth = String(depth)
    heading.dataset.outlineLabel = manual ? label.slice(manual[0].length) : label
    if (manual) {
      const first = heading.firstChild
      if (first instanceof Text && first.data.startsWith(manual[0])) {
        first.deleteData(0, manual[0].length)
        heading.prepend(element('span', 'heading-number', manual[0]))
      }
    } else heading.prepend(element('span', 'heading-number', `${prefix} `))
    if (root.classList.contains('walkthrough') && level === 2) {
      heading.dataset.step = String(++step).padStart(2, '0')
    }
    // The visible # is generated in CSS so TOC labels stay clean.
    const anchor = element('a', 'heading-anchor')
    anchor.setAttribute('aria-label', `链接到${label}`)
    anchor.href = section(heading.id)
    heading.append(anchor)
  }
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]:not(.heading-anchor)')) {
    const href = link.getAttribute('href')!
    const doc = /^(?:\.\/|\.\.\/docs\/|\/?docs\/)?([^/?#]+)\.md(?:#(.*))?$/i.exec(href)
    try {
      if (doc) {
        const slug = decodeURIComponent(doc[1])
        if (/[\\/]/.test(slug) || /^\.{1,2}$/.test(slug)) throw new Error('Invalid slug')
        link.href = `#/docs/${encodeURIComponent(slug)}` + (doc[2] ? `?section=${encodeURIComponent(sectionId(decodeURIComponent(doc[2])))}` : '')
      } else if (href.startsWith('#') && !href.startsWith('#/')) {
        link.href = section(sectionId(decodeURIComponent(href.slice(1))))
      } else if (/^(?:https?:)?\/\//i.test(href)) {
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      } else if (!/^(?:mailto:|tel:|#\/)/i.test(href)) {
        const path = assetPath(href)
        if (path) link.href = image(path)
        else link.removeAttribute('href')
      }
    } catch {
      link.removeAttribute('href')
    }
  }
}

function tidyLinks(root: HTMLElement) {
  for (const line of root.querySelectorAll('li,p')) {
    if (line.tagName === 'LI' && line.querySelector(':scope > p')) continue
    if ([...line.children].some(child => child.tagName !== 'A')) continue
    const match = /^(.*?)<!--\s*这是一个链接，标题为：\s*(.*?)\s*-->\s*(.*?)\s*$/s.exec(line.textContent ?? '')
    if (!match) continue
    const [, prefix, title, tail] = match.map(part => part.trim())
    const repeated = /^(.*?)\s*(?:-->|→)\s*(.*?)$/s.exec(tail)
    if (tail !== title && (!repeated || repeated[1].trim() !== title || repeated[2].trim() !== title)) continue
    const links = [...line.querySelectorAll<HTMLAnchorElement>(':scope > a')]
    const final = links.at(-1)
    const href = final?.getAttribute('href')
    if (!href || !title || final?.textContent?.trim() !== title) continue
    if (links.some(link => link.getAttribute('href') !== href)) continue
    if (/^https?:\/\//i.test(title) && title !== href) continue
    if (/^https?:\/\//i.test(title)) final.classList.add('auto-url', 'legacy-link')
    line.replaceChildren(...(prefix ? [`${prefix} `] : []), final)
  }
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a.auto-url[href]')) {
    const href = link.getAttribute('href')!
    const label = link.textContent?.trim() ?? ''
    if (!/^https?:\/\//i.test(href) || (label.length <= 58 && !link.classList.contains('legacy-link')) || link.children.length) continue
    if (link.closest('li,p')?.textContent?.includes('<!-- 这是一个链接，标题为：')) continue
    try {
      const url = new URL(href)
      const address = /^https?:\/\//i.test(label) ? label : `${url.host}${url.pathname}${url.search}${url.hash}`
      link.textContent = address.length > 58 ? `${address.slice(0, 34)}…${address.slice(-17)}` : address
      link.title = href
      link.setAttribute('aria-label', href)
    } catch { /* Keep unusual URLs as they were rendered. */ }
  }
}

function lightbox(root: HTMLElement, images: HTMLImageElement[], index: number) {
  const dialog = element('dialog', 'article-lightbox')
  dialog.setAttribute('aria-label', '查看图片')
  const photo = element('img')
  const caption = element('div', 'photo-caption')
  caption.setAttribute('aria-live', 'polite')
  function move(offset: number) {
    index = (index + offset + images.length) % images.length
    const current = images[index]
    photo.src = current.src
    photo.alt = current.alt
    caption.textContent = `${index + 1} / ${images.length}　${current.title || current.alt}`
  }
  const close = () => dialog.close()
  const actions = element('div', 'photo-actions')
  if (images.length > 1) actions.append(button('上一张', () => move(-1)), button('下一张', () => move(1)))
  actions.append(button('关闭', close))
  dialog.append(photo, caption, actions)
  dialog.addEventListener('close', () => dialog.remove(), { once: true })
  dialog.addEventListener('click', event => { if (event.target === dialog) close() })
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') close()
    else if (event.key === 'ArrowLeft') move(-1)
    else if (event.key === 'ArrowRight') move(1)
    else return
    event.preventDefault()
  })
  let start: Touch | undefined
  dialog.addEventListener('touchstart', event => {
    start = event.touches.length === 1 ? event.touches[0] : undefined
  }, { passive: true })
  dialog.addEventListener('touchend', event => {
    if (!start) return
    const end = event.changedTouches[0]
    const dx = end.clientX - start.clientX
    if (Math.abs(dx) > Math.max(48, Math.abs(end.clientY - start.clientY))) move(dx < 0 ? 1 : -1)
    start = undefined
  })
  move(0)
  root.append(dialog)
  dialog.showModal()
}

function enhanceImages(root: HTMLElement, image: (path: string) => string) {
  const images: HTMLImageElement[] = []
  // Adjacent screenshots separated by a single newline share a Markdown paragraph.
  for (const p of root.querySelectorAll('p')) {
    if (p.textContent?.trim() || !p.querySelector('img') || p.querySelector(':not(img,br)')) continue
    const figures = [...p.querySelectorAll('img')].map(img => {
      const figure = element('figure')
      figure.append(img)
      if (img.title || img.alt) figure.append(element('figcaption', '', img.title || img.alt))
      return figure
    })
    p.replaceWith(...figures)
  }
  for (const img of root.querySelectorAll('img')) {
    const src = img.dataset.image ?? ''
    delete img.dataset.image
    const path = assetPath(src)
    const url = path ? image(path) : ''
    if (!url) {
      ;(img.closest('figure') ?? img).replaceWith(img.alt)
      continue
    }
    img.loading = 'lazy'
    img.decoding = 'async'
    img.referrerPolicy = 'no-referrer'
    img.onerror = () => {
      const placeholder = element('span','muted',`图片暂时无法显示 · ${img.alt || '截图'}`)
      ;(img.closest('.zoom-image') ?? img).replaceWith(placeholder)
    }
    img.src = url
    if (img.closest('a[href]')) continue
    const index = images.push(img) - 1
    const trigger = button('', () => lightbox(root, images, index))
    trigger.className = 'zoom-image'
    trigger.setAttribute('aria-label', `放大图片：${img.alt || img.title || index + 1}`)
    img.replaceWith(trigger)
    trigger.append(img)
  }
}

export function renderMarkdown(body: string, type: Kind, image: (repoPath: string) => string, notify: (s: string) => void): HTMLElement {
  const root = element('div', `prose ${type}`)
  root.append(DOMPurify.sanitize(md.render(body), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'em', 'strong', 's', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'img', 'a'],
    ALLOWED_ATTR: ['class', 'href', 'alt', 'title', 'start', 'data-image'],
  }) ?? body)
  enhanceLinks(root, image)
  tidyLinks(root)
  enhanceImages(root, image)
  for (const code of root.querySelectorAll<HTMLElement>('pre > code')) enhanceCode(code, notify)
  for (const li of root.querySelectorAll('li')) {
    const text = (li.querySelector(':scope > p:first-child') ?? li).firstChild
    if (!(text instanceof Text)) continue
    const match = /^\[([ xX])\]\s+/.exec(text.data)
    if (!match) continue
    const check = element('input')
    check.type = 'checkbox'
    check.checked = match[1] !== ' '
    check.disabled = true
    check.setAttribute('aria-label', check.checked ? '已完成' : '未完成')
    li.classList.add('task-item')
    text.deleteData(0, match[0].length)
    text.before(check)
  }
  for (const table of root.querySelectorAll('table')) {
    const scroll = element('div', 'table-scroll')
    scroll.tabIndex = 0
    table.replaceWith(scroll)
    scroll.append(table)
  }
  return root
}
