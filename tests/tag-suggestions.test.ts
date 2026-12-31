import { describe, expect, it } from 'vitest'
import { makeEntry } from '../site/shared/documents'
import { collectTags, formatTagInput, parseTagInput, recommendTags } from '../site/services/tag-suggestions'

const archived='trash/old--12345678-1234-1234-1234-123456789abc.md'
function entry(path:string,tags:string[],deleted=false) {
  return makeEntry(path,`---\ntags: ${JSON.stringify(tags)}\ndeleted: ${deleted}\n---\n正文`, 'blob')
}

describe('local tag recommendations',()=>{
  it('collects each existing tag once per active document, including case variants',()=>{
    const known=collectTags([
      entry('docs/a.md',['Git','git','数据库']),
      entry('docs/b.md',['gIT','Node.js']),
      entry('docs/about.md',['关于']),
      entry('docs/legacy.md',['旧标签'],true),
      entry(archived,['回收站'])
    ],'docs/about.md')
    expect(known).toEqual([{label:'Git',count:2},{label:'数据库',count:1},{label:'Node.js',count:1}])
  })

  it('matches visible headings and prose without matching code, image text or URLs',()=>{
    const known=['数据库','TypeScript','React','Git','Docker','C++'].map(label=>({label,count:1}))
    const body=`## 数据库与 TypeScript\n\n在正文介绍 [React](https://example.test/Git)；这里写的是 GitHub。\n\n\`Git\` 与 ![Docker](../assets/2026/example/img-Docker.svg) 不应推荐。\n\n\`\`\`cpp\nC++ 和 Docker 只出现在代码块\n\`\`\`\n\nhttps://example.test/Git`
    expect(recommendTags(known,body)).toEqual(['TypeScript','数据库','React'])
    expect(recommendTags(known,'Git 在正文；C++也在正文。')).toEqual(['C++','Git'])
  })

  it('requires English word boundaries, handles unspaced Chinese and avoids short lowercase Go',()=>{
    const known=['Git','Go','数据分析','C++'].map(label=>({label,count:1}))
    expect(recommendTags(known,'GitHub gitignore Gopher go to C++17 数据分析报告')).toEqual(['数据分析'])
    expect(recommendTags(known,'git、Go语言与 C++ 共同出现')).toEqual(['C++','Git','Go'])
  })

  it('ranks body evidence before tag popularity and does not suggest selected labels',()=>{
    const known=[{label:'React',count:100},{label:'数据库',count:2},{label:'Git',count:1}]
    const body='## 数据库实践\n\nReact 与 Git。\n\n数据库的读写。'
    expect(recommendTags(known,body)).toEqual(['数据库','React','Git'])
    expect(recommendTags(known,body,['数据库','react'],2)).toEqual(['Git'])
    expect(recommendTags(known,'',[])).toEqual([])
    expect(recommendTags([],body)).toEqual([])
  })

  it('preserves multiword, comma and quoted existing tags while keeping whitespace separators',()=>{
    const labels=['Node.js 开发','Git','C++','a,b','数据库','path\\docs','say "hi"']
    expect(parseTagInput(formatTagInput(labels))).toEqual(labels)
    expect(parseTagInput('Git React，数据库 C++ Git')).toEqual(['Git','React','数据库','C++'])
    expect(recommendTags([{label:'Node.js 开发',count:1}],'Node.js 开发指南')).toEqual(['Node.js 开发'])
  })

  it('round-trips escaped control characters from imported tags',()=>{
    const labels=['换\n行','制\t表','回\r车','退\b格','控制\u0001符','斜\\杠']
    expect(parseTagInput(formatTagInput(labels))).toEqual(labels)
  })
})
