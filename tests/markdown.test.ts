// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { renderMarkdown } from '../site/services/markdown'

const image = vi.fn((path: string) => `/media/${path}`)
const notify = vi.fn()
const note = (body: string) => renderMarkdown(body, 'note', image, notify)
const markdownLines = (...lines: string[]) => lines.join(String.fromCharCode(10))

afterEach(() => {
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps raw markup and code inert and only resolves valid repository images', () => {
  const root = note(markdownLines(
    '', '<script>bad()</script><img onerror="bad()" src="x">', '',
    '[bad](javascript:bad) ![external](https://example.org/tracker.png)', '',
    '![invalid](../assets/2024/post/../file.png) ![ok](../assets/2024/post/file.png)', '',
    '```js', "const text = '<img src=x onerror=bad()>'", '```'
  ))
  expect(root.matches('.prose')).toBe(true)
  expect(root.querySelector('script, [onerror], a[href^="javascript:"]')).toBeNull()
  expect(root.querySelectorAll('img')).toHaveLength(1)
  expect(root.querySelector('img')?.getAttribute('src')).toBe('/media/assets/2024/post/file.png')
  expect(image).toHaveBeenCalledExactlyOnceWith('assets/2024/post/file.png')
  expect(root.querySelector('code')?.textContent).toContain('<img src=x onerror=bad()>')
})

it('routes section and document links with stable unique TOC ids and clean labels', () => {
  history.replaceState(null, '', '#/docs/here?section=previous')
  const root = note(`## Hello *World*!
### Hello World
## 详情
### !!!

[here](#hello-world) [next](./next.md#详情) [other](other.md) [web](https://example.org)`)
  const headings = [...root.querySelectorAll<HTMLElement>('h2,h3')]
  expect(headings.map(h => h.id)).toEqual(['hello-world', 'hello-world-2', '详情', 'section'])
  expect(headings.map(h => h.dataset.outlineNumber)).toEqual(['1.', '1.1', '2.', '2.1'])
  expect(headings[0].textContent).toBe('1. Hello World!')
  expect(headings[1].querySelector('a')?.hash).toBe('#/docs/here?section=hello-world-2')
  const links = [...root.querySelectorAll<HTMLAnchorElement>('p a')]
  expect(links[0].hash).toBe('#/docs/here?section=hello-world')
  expect(decodeURIComponent(links[1].hash)).toBe('#/docs/next?section=详情')
  expect(links[2].hash).toBe('#/docs/other')
  expect(links[3].relList.contains('noopener')).toBe(true)
})

it('anchors first-level body headings alongside second- and third-level headings', () => {
  history.replaceState(null, '', '#/docs/here')
  const root = note(markdownLines('# Centos7 更换yum源', '## Centos7 更换yum源', '### 详情'))
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3')]
  expect(headings.map(heading => heading.id)).toEqual(['centos7-更换yum源', 'centos7-更换yum源-2', '详情'])
  expect(headings[0].textContent).toBe('1. Centos7 更换yum源')
  expect(headings.map(heading => heading.dataset.outlineNumber)).toEqual(['1.', '1.1', '1.1.1'])
  expect(decodeURIComponent(headings[0].querySelector('a')?.hash ?? '')).toBe('#/docs/here?section=centos7-更换yum源')
  expect(headings[0].querySelector('a')?.getAttribute('aria-label')).toBe('链接到Centos7 更换yum源')
})

it('cleans paired presentational font text in headings without enabling HTML or changing inline formatting', () => {
  const font = '<font style="color:rgb(24, 24, 24);">'
  const body = markdownLines(
    `# ${font}Cannot **allocate** memory</font>`,
    '', `非标题 ${font}保留</font>`,
    '', `## \`${font}行内代码</font>\` 和 ${font}普通标题</font>`,
    '', '```text', `${font}代码块</font>`, '```',
    '', '### <font onclick="bad()">未知属性</font>',
    '', '#### <font style="color:red;">未闭合'
  )
  const root = note(body)
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,h4')]
  expect(headings[0].textContent).toBe('1. Cannot allocate memory')
  expect(headings[0].id).toBe('cannot-allocate-memory')
  expect(headings[0].querySelector('strong')?.textContent).toBe('allocate')
  expect(headings[0].querySelector('a.heading-anchor')?.getAttribute('aria-label')).toBe('链接到Cannot allocate memory')
  expect(headings[1].textContent).toContain(`${font}行内代码</font>`)
  expect(headings[1].textContent).toContain('普通标题')
  expect(headings[1].id).toContain('行内代码')
  expect(headings[2].textContent).toContain('<font onclick="bad()">未知属性</font>')
  expect(headings[3].textContent).toContain('<font style="color:red;">未闭合')
  expect(root.querySelector('p')?.textContent).toContain(`${font}保留</font>`)
  expect(root.querySelector('pre code')?.textContent).toContain(`${font}代码块</font>`)
  expect(root.querySelector('font,[onclick]')).toBeNull()
})

it('numbers six heading levels, skipped levels, and authored outline prefixes without changing anchors', () => {
  history.replaceState(null, '', '#/docs/outline')
  const root = note(markdownLines(
    '## 开始', '#### 跳级', '### 同级下节', '###### 更深一节',
    '# 根节点', '## 1.1 手写二级', '### 1.1.1 手写三级',
    '#### 四级', '##### 五级', '###### 六级', '## 下一个二级',
    '# 1.23 Release Notes'
  ))
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')]
  expect(headings.map(h => h.dataset.outlineNumber)).toEqual([
    '1.', '1.1', '1.2', '1.2.1', '2.', '1.1', '1.1.1', '2.1.1.1', '2.1.1.1.1', '2.1.1.1.1.1', '2.2', '3.'
  ])
  expect(headings.map(h => h.dataset.outlineDepth)).toEqual(['1','2','2','3','1','2','3','4','5','6','2','1'])
  expect(headings[5].textContent).toBe('1.1 手写二级')
  expect(headings[6].textContent).toBe('1.1.1 手写三级')
  expect(headings[5].id).toBe('11-手写二级')
  expect(headings.at(-1)?.textContent).toBe('3. 1.23 Release Notes')
  expect(note('# 1 Plain Number').querySelector('h1')?.textContent).toBe('1. 1 Plain Number')
  expect(headings[9].querySelector<HTMLAnchorElement>('a.heading-anchor')?.hash).toContain('section=')
})

it('reserves old h1–h3 duplicate IDs before assigning IDs to new h4–h6 headings', () => {
  const headings = [...note(markdownLines('#### 同名', '## 同名', '###### 同名', '### 同名')).querySelectorAll<HTMLElement>('h2,h3,h4,h6')]
  expect(headings.map(h => h.id)).toEqual(['同名-3','同名','同名-4','同名-2'])
  expect(headings.map(h => h.dataset.outlineNumber)).toEqual(['1.','2.','2.1','2.2'])
})

it('shows legacy comment-and-arrow link lists as one readable link without changing destinations', () => {
  const url = 'https://geekdaxue.co/read/skydeity@linux/oasvid'
  const root = note(`- <!-- 这是一个链接，标题为：《容器学习》 --> 《容器学习》 --> [《容器学习》](https://example.org/study)
- 极客：<!-- 这是一个链接，标题为： ${url} --> ${url} --> ${url}
- <!-- 这是一个链接，标题为：《站内》 --> 《站内》 → [《站内》](./next.md#详情)`)
  const [named, bare, internal] = [...root.querySelectorAll('li')]
  expect(named.textContent?.trim()).toBe('《容器学习》')
  expect(named.querySelectorAll('a')).toHaveLength(1)
  expect(named.querySelector('a')?.getAttribute('href')).toBe('https://example.org/study')
  expect(named.querySelector('a')?.getAttribute('target')).toBe('_blank')
  expect(named.querySelector('a')?.rel).toContain('noopener')
  expect(bare.textContent?.trim()).toBe('极客： https://geekdaxue.co/read/skydeity@linux/oasvid')
  expect(bare.querySelectorAll('a')).toHaveLength(1)
  expect(bare.querySelector('a')?.getAttribute('href')).toBe(url)
  expect(bare.querySelector('a')?.title).toBe(url)
  expect(internal.textContent?.trim()).toBe('《站内》')
  expect(decodeURIComponent(internal.querySelector('a')?.hash ?? '')).toBe('#/docs/next?section=详情')
})

it('collapses outline entries with a comment followed directly by one link', () => {
  const url = 'https://geekdaxue.co/read/skydeity@linux/oasvid'
  const root = note(markdownLines(
    '- <!-- 这是一个链接，标题为：《容器学习》 --> [《容器学习》](https://example.org/study)',
    `- 极客：<!-- 这是一个链接，标题为：${url} --> ${url}`,
    '- <!-- 这是一个链接，标题为：《不同标题》 --> [《实际标题》](https://example.org/other)'
  ))
  const [named, bare, mismatched] = [...root.querySelectorAll('li')]
  expect(named.textContent?.trim()).toBe('《容器学习》')
  expect(named.querySelectorAll('a')).toHaveLength(1)
  expect(named.querySelector('a')?.getAttribute('href')).toBe('https://example.org/study')
  expect(bare.textContent?.trim()).toBe('极客： https://geekdaxue.co/read/skydeity@linux/oasvid')
  expect(bare.querySelectorAll('a')).toHaveLength(1)
  expect(bare.querySelector('a')?.getAttribute('href')).toBe(url)
  expect(mismatched.textContent).toContain('这是一个链接，标题为')
})

it('collapses standalone comment-and-link paragraphs without altering other paragraphs or code', () => {
  const url = 'https://developer.aliyun.com/mirror/centos'
  const root = note(markdownLines(
    '## Centos7 更换yum源', '',
    `<!-- 这是一个链接，标题为：${url} --> ${url}`, '',
    '<!-- 这是一个链接，标题为：《安装指南》 --> [《安装指南》](https://example.org/guide)', '',
    `<!-- 这是一个链接，标题为：${url} --> https://example.org/other`, '',
    '```text', `<!-- 这是一个链接，标题为：${url} --> ${url}`, '```'
  ))
  const [bare, named, mismatched] = [...root.querySelectorAll('p')]
  expect(bare.textContent).toBe('https://developer.aliyun.com/mirror/centos')
  expect(bare.querySelectorAll('a')).toHaveLength(1)
  expect(bare.querySelector('a')?.getAttribute('href')).toBe(url)
  expect(named.textContent).toBe('《安装指南》')
  expect(named.querySelector('a')?.getAttribute('href')).toBe('https://example.org/guide')
  expect(mismatched.textContent).toContain('这是一个链接，标题为')
  expect(root.querySelector('code')?.textContent).toContain('<!-- 这是一个链接，标题为')
})

it('shortens only long automatic URLs and preserves explicit labels and code', () => {
  const url = 'https://example.org/a/very/long/link/to/the-original-page/with-a-detailed-title?chapter=first'
  const root = note(markdownLines(
    `- ${url}`, `- [有标题](${url})`, '- `' + url + '`',
    '', '```text', url, '```'
  ))
  const [bare, named, code] = [...root.querySelectorAll('li')]
  const link = bare.querySelector('a')!
  expect(link.textContent).toMatch(/^https:\/\/example\.org\/a\/very\/long/)
  expect(link.textContent?.length).toBeLessThan(59)
  expect(link.getAttribute('href')).toBe(url)
  expect(link.title).toBe(url)
  expect(link.getAttribute('aria-label')).toBe(url)
  expect(named.querySelector('a')?.textContent).toBe('有标题')
  expect(named.querySelector('a')?.getAttribute('href')).toBe(url)
  expect(code.querySelector('a')).toBeNull()
  expect(root.querySelector('pre code')?.textContent).toBe(url)
})

it('keeps http and https visible on short links as well as in their destinations', () => {
  const http = 'http://www.runoob.com/linux/linux-tutorial.html'
  const https = 'https://example.org/short'
  const root = note(markdownLines(`- <!-- 这是一个链接，标题为：${http} --> ${http}`, `- ${https}`))
  const [legacy, ordinary] = [...root.querySelectorAll('li a')]
  expect(legacy.textContent).toBe(http)
  expect(legacy.getAttribute('href')).toBe(http)
  expect(ordinary.textContent).toBe(https)
  expect(ordinary.getAttribute('href')).toBe(https)
})

it('leaves unrelated, unsafe and inconsistent legacy-like text unchanged', () => {
  const root = note(markdownLines(
    '- <!-- 普通注释 --> [仍可阅读](https://example.org)',
    '- <!-- 这是一个链接，标题为：《甲》 --> 《甲》 --> [《甲》](https://example.org/one) [另一个](https://example.org/two)',
    '- <!-- 这是一个链接，标题为：https://example.org/one --> https://example.org/one --> https://example.org/two',
    '- `<!-- 这是一个链接，标题为：《代码》 -->` 《代码》 --> [《代码》](https://example.org/code)',
    '- <!-- 这是一个链接，标题为：《危险》 --> 《危险》 --> [《危险》](javascript:alert(1))'
  ))
  const rows = [...root.querySelectorAll('li')]
  expect(rows[0].textContent).toContain('普通注释')
  expect(rows[1].textContent).toContain('这是一个链接，标题为')
  expect(rows[1].querySelectorAll('a')).toHaveLength(2)
  expect(rows[2].textContent).toContain('https://example.org/one')
  expect(rows[2].querySelectorAll('a')).toHaveLength(3)
  expect(rows[3].querySelector('code')?.textContent).toContain('<!-- 这是一个链接')
  expect(rows[3].textContent).toContain('《代码》 -->')
  expect(rows[4].textContent).toContain('这是一个链接，标题为')
  expect(rows[4].querySelector('a[href]')).toBeNull()
})

it('preserves formatted tasks and wraps tables for horizontal scrolling', () => {
  const root = note(markdownLines('- [x] **done**', '- [ ] next', '', '|A|B|', '|---|---|', '|one|two|'))
  const boxes = [...root.querySelectorAll('input')]
  expect(boxes.map(b => [b.checked, b.disabled])).toEqual([[true, true], [false, true]])
  expect(root.querySelector('li strong')?.textContent).toBe('done')
  expect(root.querySelectorAll('.table-scroll table td')).toHaveLength(2)
})

it.each([
  ['bash', 'echo "hi"'], ['python', 'def fun(): pass'], ['go', 'package main'],
  ['js', 'let n = 2'], ['ts', 'const n: number = 2'], ['yaml', 'name: demo'],
  ['json', '{"n":1}'], ['sql', 'SELECT 1'], ['conf', 'listen 80;'],
  ['nginx', 'server { listen 80; }'], ['logs', '2026-01-01 ERROR test'],
])('highlights %s without changing the code', (language, source) => {
  const code = note(markdownLines('```' + language, source, '```')).querySelector('pre code')!
  expect(code.querySelector('span')).not.toBeNull()
  expect(code.textContent).toBe(source)
})

it('numbers shell sessions, copies prompts without output, and resets feedback', async () => {
  vi.useFakeTimers()
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.spyOn(window, 'navigator', 'get').mockReturnValue({ clipboard: { writeText } } as unknown as Navigator)
  const root = note(markdownLines('```shell', '$ echo one', 'one', '# echo two', '```'))
  expect(root.querySelector('.terminal .line-numbers')?.textContent).toBe(markdownLines('1', '2', '3'))
  expect(root.querySelectorAll('.hljs-meta')).toHaveLength(2)
  const copy = root.querySelector<HTMLButtonElement>('.code-bar button:last-child')!
  copy.click()
  await Promise.resolve()
  expect(writeText).toHaveBeenCalledWith(markdownLines('echo one', 'echo two'))
  expect(notify).toHaveBeenCalledWith('已复制')
  expect(copy.textContent).toBe('已复制')
  vi.advanceTimersByTime(1600)
  expect(copy.disabled).toBe(false)
  expect(copy.textContent).toBe('复制命令')
})

it('distinguishes exception stacks and toggles line numbers', () => {
  const root = note(markdownLines('```traceback', 'Traceback (most recent call last):', 'ValueError: empty', '```'))
  const toggle = root.querySelector<HTMLButtonElement>('.stack button[aria-pressed]')!
  const numbers = root.querySelector<HTMLElement>('.line-numbers')!
  toggle.click()
  expect(numbers.hidden).toBe(true)
  toggle.click()
  expect(numbers.hidden).toBe(false)
})

it('folds long unknown languages without losing content', () => {
  const source = markdownLines(...Array.from({ length: 32 }, (_, n) => `<line ${n}>`))
  const root = note(markdownLines('```unknown', source, '```'))
  const toggle = root.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  toggle.click()
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(root.querySelector('code')?.textContent).toBe(source)
  toggle.click()
  expect(root.querySelector('pre')?.classList.contains('folded')).toBe(true)
})

it('shows walkthrough steps, captions and a keyboard and swipe navigable gallery', () => {
  // jsdom does not implement modal dialog methods.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')) },
  })
  const root = renderMarkdown(markdownLines(
    '## 开始', '', '![第一张](../assets/2025/demo/a.png "图一")',
    '', '## 完成', '', '![第二张](../assets/2025/demo/b.png)'
  ), 'walkthrough', image, notify)
  document.body.append(root)
  expect(root.querySelector('h2')?.dataset.step).toBe('01')
  expect([...root.querySelectorAll('h2 .heading-number')].map(number => number.textContent)).toEqual(['1. ', '2. '])
  expect([...root.querySelectorAll('figcaption')].map(c => c.textContent)).toEqual(['图一', '第二张'])
  root.querySelector<HTMLButtonElement>('figure button')!.click()
  const dialog = root.querySelector('dialog')!
  const photo = dialog.querySelector('img')!
  expect(photo.alt).toBe('第一张')
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
  expect(photo.alt).toBe('第二张')
  dialog.dispatchEvent(Object.assign(new Event('touchstart'), { touches: [{ clientX: 10, clientY: 10 }] }))
  dialog.dispatchEvent(Object.assign(new Event('touchend'), { changedTouches: [{ clientX: 100, clientY: 15 }] }))
  expect(photo.alt).toBe('第一张')
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(root.querySelector('dialog')).toBeNull()
})
