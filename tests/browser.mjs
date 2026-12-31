import { chromium } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'

// Serve only mocked responses, including the Pages subpath; never contact GitHub.
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined})
const page=await browser.newPage({viewport:{width:1280,height:850}})
page.setDefaultTimeout(6500)
const base='https://reader-fixture.github.io/notes/'
const authorBase=base+'mxy/'
const tokenKey='notes:reader-fixture/notes:main:pat'
const otherTokenKey='notes:other/notes:main:pat'
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
const pathOf=url=>new URL(url).pathname
const hash=data=>createHash('sha1').update(data).digest('hex')
const lakeImageURL='https://cdn.nlark.com/yuque/0/2026/png/sample.png'
const externalLakeImageURL='https://images.example.org/pic.png?token=sample'
const lakeImage=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAA1JREFUGFdjYGBg+A8AAQQBAHAgZQsAAAAASUVORK5CYII=','base64')
const lakeCard=`<card type="inline" name="image" value="data:${encodeURIComponent(JSON.stringify({src:lakeImageURL,name:'image.png',status:'done'}))}"></card>`
const lakeDocument=`<!doctype lake><title>湖泊测试笔记</title><meta name="doc-version" content="1" /><p data-lake-id="sample"><span>测试图片</span></p><p>${lakeCard}</p>`
const externalLakeCard=`<card type="inline" name="image" value="data:${encodeURIComponent(JSON.stringify({src:externalLakeImageURL+'#preview',name:'pic.png',status:'done'}))}"></card>`
const externalLakeDocument=`<!doctype lake><title>外站图片导入</title><p>第一张</p><p>${externalLakeCard}</p><p>第二张</p><p><img src="${externalLakeImageURL}" alt="截图"></p><p>结束</p>`
const lakeCodeCard=(code,mode)=>`<card type="inline" name="codeblock" value="data:${encodeURIComponent(JSON.stringify({mode,code,name:'',search:'',autoWrap:false}))}"></card>`
const lakeCodeDocument=`<!doctype lake><title>代码目录</title><h1>代码目录</h1><p>开头</p>${Array.from({length:20},(_,i)=>`<p>${lakeCodeCard(`第 ${i+1} 段\n`,i%2?'plain':'shell')}</p>`).join('')}<p>结尾</p>`
let lakeImageStatus=200, lakeFetches=0, externalLakeFetches=0
const docx=zipSync({
  '[Content_Types].xml':strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels':strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml':strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Word 导入成功</w:t></w:r></w:p></w:body></w:document>')
})
let commit=hash('before'), uploads=0, rejectCategoryWrite=false, rejectPinWrite=false, conflictPinWrite=false
const initialTree=hash('initial tree')
const blobs=new Map(), trees=new Map([[initialTree,new Map()]]), commits=new Map([[commit,{tree:initialTree,parents:[]}]])
const stageRefs=new Map()
const pagesDocs=new Map(), categoryWrites=[], treeWrites=[], commitWrites=[], refWrites=[]
const blobSha=bytes=>hash(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`),bytes]))
const currentFiles=()=>trees.get(commits.get(commit).tree)
const writeFixture=(file,text)=>{
  const bytes=Buffer.from(text),blob=blobSha(bytes)
  blobs.set(blob,bytes)
  const files=new Map(currentFiles());files.set(file,blob)
  const tree=hash(JSON.stringify([...files]));trees.set(tree,files)
  const next=hash(`${commit}:${tree}:fixture:${randomUUID()}`)
  commits.set(next,{tree,parents:[commit]});commit=next
  pagesDocs.set(file,text)
  return blob
}
const index=JSON.parse(await readFile('dist/index.json','utf8'))
assert.equal(index.documents.length,0,'Run on the initial empty collection')
assert.equal(index.trash?.length,0,'Run with an empty deployed trash index')
const types={js:'text/javascript',css:'text/css',html:'text/html',json:'application/json',svg:'image/svg+xml',md:'text/markdown'}
const serve=async r=>{
  const req=r.request(),url=req.url(),path=pathOf(url)
  if(url.startsWith(base)) {
    const relative=path.slice('/notes/'.length)
    const file=relative ? relative.endsWith('/') ? relative+'index.html' : relative : 'index.html'
    if(file==='index.json')return r.fulfill({json:index})
    // Pages stays at its last simulated deployment; GitHub writes alone do not update its snapshot or category manifest.
    if(pagesDocs.has(file))return r.fulfill({body:pagesDocs.get(file),contentType:types[file.split('.').at(-1)]})
    if(file.startsWith('trash/'))return r.fulfill({status:404})
    return r.fulfill({path:'dist/'+file,contentType:types[file.split('.').at(-1)]})
  }
  if(url.startsWith('https://github.com/reader-fixture.png'))return r.fulfill({status:404})
  if(url===lakeImageURL||url===externalLakeImageURL) {
    if(url===lakeImageURL) lakeFetches++
    else externalLakeFetches++
    assert.equal(req.method(),'GET')
    assert.equal(req.headers().authorization,undefined,'Image hosts must never receive the author token')
    assert.equal(req.headers().cookie,undefined)
    assert.equal(req.headers().referer,undefined)
    const status=url===lakeImageURL?lakeImageStatus:200
    return status===200 ? r.fulfill({body:lakeImage,contentType:'image/png',headers:{'access-control-allow-origin':'*'}}) :
      r.fulfill({status,headers:{'access-control-allow-origin':'*'}})
  }
  if(!url.startsWith('https://api.github.com/repos/reader-fixture/notes'))return r.abort()
  if(path.endsWith('/notes'))return r.fulfill({json:{permissions:{push:true}}})
  if(path.endsWith('/git/ref/heads/main'))return r.fulfill({json:{object:{sha:commit}}})
  if(path.includes('/git/ref/heads/notes-')) {
    const tip=stageRefs.get(path.split('/').at(-1))
    return tip ? r.fulfill({json:{object:{sha:tip}}}) : r.fulfill({status:404})
  }
  if(path.endsWith('/git/refs')&&req.method()==='POST') {
    const {ref,sha}=req.postDataJSON(),branch=ref.slice('refs/heads/'.length)
    assert.match(branch,/^notes-[\w-]+$/);assert.ok(commits.has(sha))
    stageRefs.set(branch,sha)
    return r.fulfill({json:{ref,object:{sha}}})
  }
  if(path.includes('/git/refs/heads/notes-')&&req.method()==='DELETE') {
    stageRefs.delete(path.split('/').at(-1));return r.fulfill({status:204})
  }
  const contents='/repos/reader-fixture/notes/contents/'
  if(path.startsWith(contents)) {
    const file=path.slice(contents.length)
    if(req.method()==='GET') {
      const ref=new URL(url).searchParams.get('ref')
      const at=ref==='main'?commit:ref
      const sha=trees.get(commits.get(at)?.tree)?.get(file)
      return sha ? r.fulfill({json:{sha,type:'file',encoding:'base64',content:blobs.get(sha).toString('base64')}}) : r.fulfill({status:404})
    }
    assert.equal(req.method(),'PUT','Markdown writes must use Contents PUT')
    if(file==='categories.json'&&rejectCategoryWrite) {
      rejectCategoryWrite=false
      return r.fulfill({status:503,contentType:'application/json',body:'{"message":"Temporary failure"}'})
    }
    if(file==='docs/pin-03.md'&&rejectPinWrite) {
      rejectPinWrite=false
      return r.fulfill({status:503,contentType:'application/json',body:'{"message":"Temporary failure"}'})
    }
    if(file==='docs/pin-04.md'&&conflictPinWrite) {
      conflictPinWrite=false
      writeFixture(file,pagesDocs.get(file).replace('正文','远端同时修改的正文'))
      return r.fulfill({status:409,contentType:'application/json',body:'{"message":"Conflict"}'})
    }
    const {content,sha,branch,message}=req.postDataJSON()
    assert.ok(branch==='main'||stageRefs.has(branch))
    const parent=branch==='main'?commit:stageRefs.get(branch)
    const files=new Map(trees.get(commits.get(parent).tree))
    assert.equal(sha,files.get(file))
    const bytes=Buffer.from(content,'base64'), blob=blobSha(bytes)
    if(file==='categories.json') categoryWrites.push({branch,sha,message,body:bytes.toString()})
    blobs.set(blob,bytes);files.set(file,blob)
    const tree=hash(JSON.stringify([...files]));trees.set(tree,files)
    const next=hash(`${parent}:${tree}:${uploads++}`)
    commits.set(next,{tree,parents:[parent]})
    if(branch==='main') {
      commit=next
      if(file!=='categories.json') pagesDocs.set(file,bytes.toString()) // A category PUT is not a Pages deployment.
    } else stageRefs.set(branch,next)
    return r.fulfill({json:{commit:{sha:next},content:{sha:blob}}})
  }
  const gitCommit='/repos/reader-fixture/notes/git/commits/'
  if(path.startsWith(gitCommit)&&req.method()==='GET') {
    const baseCommit=commits.get(path.slice(gitCommit.length))
    return baseCommit ? r.fulfill({json:{tree:{sha:baseCommit.tree}}}) : r.fulfill({status:404})
  }
  const gitTree='/repos/reader-fixture/notes/git/trees/'
  if(path.startsWith(gitTree)&&req.method()==='GET') {
    const files=trees.get(path.slice(gitTree.length))
    return files ? r.fulfill({json:{truncated:false,tree:[...files].map(([file,sha])=>({path:file,mode:'100644',type:'blob',sha}))}}) : r.fulfill({status:404})
  }
  const gitBlob='/repos/reader-fixture/notes/git/blobs/'
  if(path.startsWith(gitBlob)&&req.method()==='GET') {
    const sha=path.slice(gitBlob.length),bytes=blobs.get(sha)
    return bytes ? r.fulfill({json:{sha,encoding:'base64',content:bytes.toString('base64'),size:bytes.length}}) : r.fulfill({status:404})
  }
  if(path.endsWith('/git/trees')&&req.method()==='POST') {
    const {base_tree,tree}=req.postDataJSON()
    assert.ok(trees.has(base_tree),'Git tree writes must start from an existing tree')
    const files=new Map(trees.get(base_tree))
    if(tree.length===1) {
      const [entry]=tree
      assert.equal(entry.path,'categories.json');assert.equal(entry.mode,'100644');assert.equal(entry.type,'blob')
      assert.equal(typeof entry.content,'string','Category deletion must write the manifest in the Git tree')
      assert.ok(files.has(entry.path),'Category deletion must replace the existing manifest')
      const bytes=Buffer.from(entry.content),sha=blobSha(bytes)
      blobs.set(sha,bytes);files.set(entry.path,sha)
    } else {
      assert.equal(tree.length,2,'Move must delete one path and add one path')
      for(const {path,mode,type,sha} of tree) {
        assert.equal(mode,'100644');assert.equal(type,'blob')
        if(sha===null) {assert.ok(files.delete(path),`Missing move source: ${path}`)}
        else {assert.ok(blobs.has(sha),`Missing moved blob: ${sha}`);assert.ok(!files.has(path),`Occupied move destination: ${path}`);files.set(path,sha)}
      }
    }
    const next=hash(JSON.stringify([...files]));trees.set(next,files)
    treeWrites.push({base_tree,tree})
    return r.fulfill({json:{sha:next}})
  }
  if(path.endsWith('/git/commits')&&req.method()==='POST') {
    const data=req.postDataJSON()
    assert.ok(trees.has(data.tree));assert.deepEqual(data.parents,[commit])
    const next=hash(`${commit}:${data.tree}:${data.message}`)
    commits.set(next,{tree:data.tree,parents:data.parents})
    commitWrites.push(data)
    return r.fulfill({json:{sha:next}})
  }
  if(path.endsWith('/git/refs/heads/main')&&req.method()==='PATCH') {
    const data=req.postDataJSON()
    assert.equal(data.force,false,'Ref update must never force-push')
    let ancestor=data.sha
    while(ancestor&&ancestor!==commit)ancestor=commits.get(ancestor)?.parents[0]
    assert.equal(ancestor,commit,'Ref update must fast-forward from current HEAD')
    commit=data.sha;refWrites.push(data)
    return r.fulfill({json:{object:{sha:commit}}})
  }
  if(path.includes('/compare/')) {
    const match=/\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(path)
    let tip=match?.[2]
    while(tip&&tip!==match[1])tip=commits.get(tip)?.parents[0]
    const before=trees.get(commits.get(match?.[1])?.tree),after=trees.get(commits.get(match?.[2])?.tree)
    const files=before&&after ? [...after].filter(([file,sha])=>before.get(file)!==sha)
      .map(([filename,sha])=>({filename,sha,status:before.has(filename)?'modified':'added'})) : []
    return r.fulfill({json:{status:tip?'ahead':'diverged',files}})
  }
  return r.fulfill({status:404})
}
await page.route('**/*',serve)
const go=async hash=>{await page.goto(authorBase+hash)}
const readGo=async hash=>{await page.goto(base+hash)}
const fit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),page.url())
const noNativeAutocomplete=async target=>assert.deepEqual(await target.locator('input,textarea,form').evaluateAll(
  controls=>controls.filter(control=>control.getAttribute('autocomplete')!=='off').map(control=>control.outerHTML)
),[],'All fields and forms must disable browser history suggestions')
try {
  await readGo('#/');await page.waitForSelector('.home')
  assert.equal(await page.locator('link[rel="icon"]').evaluate(icon=>icon.href),base+'notebook.svg')
  assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await page.locator('a[href="#/settings"], input[type=password]').count(),0)
  assert.doesNotMatch(await page.locator('.home .empty').innerText(),/令牌|设置|写作/)
  assert.match(await page.locator('.archive-panel').innerText(),/还没有已发布文档/)
  assert.equal(await page.locator('.archive-panel h2, .archive-year, .archive-month').count(),0)
  assert.doesNotMatch(await page.locator('.archive-panel').innerText(),/年度文档|月度文档/)
  await readGo('#/categories');await page.locator('.categories-page .empty').waitFor()
  assert.match(await page.locator('.categories-page .empty').innerText(),/还没有分类/)
  assert.equal(await page.locator('.categories-page input[aria-label="请输入分类名称，点击右侧创建"]').count(),0)
  assert.equal(await page.locator('#bar nav a[href="#/categories"]').getAttribute('aria-current'),'page')
  await readGo('#/about');await page.locator('.reading .prose').waitFor()
  await page.waitForFunction(()=>document.title==='关于 · 闲散笔记')
  await readGo('#/');await page.locator('.home').waitFor()
  const themeColors=()=>page.evaluate(()=>{
    const style=getComputedStyle(document.documentElement)
    const color=name=>style.getPropertyValue(name).trim()
    const rgb=name=>`rgb(${[1,3,5].map(i=>parseInt(color(name).slice(i,i+2),16)).join(', ')})`
    const luminance=value=>{
      const channels=[1,3,5].map(i=>parseInt(value.slice(i,i+2),16)/255)
      return channels.map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
        .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0)
    }
    const contrast=(a,b)=>{
      const [low,high]=[luminance(color(a)),luminance(color(b))].sort((x,y)=>x-y)
      return (high+.05)/(low+.05)
    }
    return {
      mode:document.documentElement.dataset.theme,background:color('--bg'),
      actualBackground:getComputedStyle(document.body).backgroundColor,expectedBackground:rgb('--bg'),
      actualInk:getComputedStyle(document.body).color,expectedInk:rgb('--ink'),
      surface:getComputedStyle(document.querySelector('.sheet')).backgroundColor,expectedSurface:rgb('--paper'),
      header:getComputedStyle(document.querySelector('#bar')).backgroundColor,
      cardRadius:getComputedStyle(document.querySelector('.sheet:not(.ruled)')).borderRadius,
      buttonRadius:document.querySelector('.btn') ? getComputedStyle(document.querySelector('.btn')).borderRadius : null,
      toolRadius:getComputedStyle(document.querySelector('#bar .tool')).borderRadius,
      text:contrast('--ink','--bg'),muted:contrast('--muted','--bg'),link:contrast('--green','--bg'),
      textOnPaper:contrast('--ink','--paper'),mutedOnPaper:contrast('--muted','--paper'),linkOnPaper:contrast('--green','--paper'),
      button:contrast('--on-strong','--strong'),control:contrast('--control-line','--paper'),
      bodyImage:getComputedStyle(document.body).backgroundImage,
      headerImage:getComputedStyle(document.querySelector('#bar')).backgroundImage,
      surfaceImage:getComputedStyle(document.querySelector('.sheet')).backgroundImage,
      gridImage:getComputedStyle(document.body,'::before').backgroundImage,
      ruled:document.querySelector('.ruled') ? {
        lines:getComputedStyle(document.querySelector('.ruled'),'::before').backgroundImage,
        clip:getComputedStyle(document.querySelector('.ruled'),'::after').backgroundImage
      } : null,
      tape:document.querySelector('.profile') ? getComputedStyle(document.querySelector('.profile'),'::before').backgroundImage : null
    }
  })
  const assertTheme=async(mode,background)=>{
    await page.waitForFunction(bg=>getComputedStyle(document.body).backgroundColor===`rgb(${[1,3,5].map(i=>parseInt(bg.slice(i,i+2),16)).join(', ')})`,background)
    const theme=await themeColors()
    assert.equal(theme.mode,mode);assert.equal(theme.background,background)
    assert.equal(await page.locator('.brand img').getAttribute('src'),base+(mode==='dark'?'notebook-dark.svg':'notebook.svg'))
    assert.equal(await page.locator('link[rel="icon"]').evaluate(icon=>icon.href),base+(mode==='dark'?'notebook-dark.svg':'notebook.svg'))
    assert.ok(await page.locator('.brand img').evaluate(image=>image.complete&&image.naturalWidth>0))
    assert.equal(theme.actualBackground,theme.expectedBackground)
    assert.equal(theme.actualInk,theme.expectedInk)
    assert.equal(theme.surface,theme.expectedSurface)
    assert.equal(theme.header,theme.expectedBackground)
    assert.equal(theme.cardRadius,'16px 11px 17px 10px / 10px 18px 12px 16px')
    assert.equal(theme.toolRadius,'50%')
    if(theme.buttonRadius!==null)assert.equal(theme.buttonRadius,'13px 9px 14px / 9px 14px 8px 13px')
    assert.ok([theme.text,theme.muted,theme.link,theme.textOnPaper,theme.mutedOnPaper,theme.linkOnPaper,theme.button].every(value=>value>=4.5),JSON.stringify(theme))
    assert.ok(theme.control>=3,JSON.stringify(theme))
    assert.equal(theme.bodyImage,'none')
    assert.equal(theme.headerImage,'none')
    assert.equal(theme.gridImage,'none')
    assert.match(theme.surfaceImage,/(?:\/notes\/paper\.svg|data:image\/svg\+xml)/)
    if(theme.ruled){assert.match(theme.ruled.lines,/repeating-linear-gradient\(/);assert.match(theme.ruled.clip,/linear-gradient\(/)}
    if(theme.tape)assert.match(theme.tape,/repeating-linear-gradient\(/)
  }
  await page.emulateMedia({colorScheme:'light'})
  await page.evaluate(()=>localStorage.setItem('paper-theme','light'))
  await page.reload();await page.locator('.home').waitFor()
  await assertTheme('light','#f8f6ee')
  assert.equal(await page.locator('.ruled .btn').evaluate(button=>getComputedStyle(button).borderRadius),'13px 9px 14px / 9px 14px 8px 13px')
  assert.match(await page.evaluate(async()=>{
    const image=getComputedStyle(document.querySelector('.sheet')).backgroundImage
    const url=image.slice(5,-2)
    if(url.startsWith('data:'))return decodeURIComponent(url)
    const response=await fetch(url)
    return response.ok ? response.text() : ''
  }),/opacity=['"]\.09['"]/)
  await page.getByRole('button',{name:'切换深色'}).click()
  await assertTheme('dark','#232520')
  await page.reload();await page.locator('.home').waitFor()
  await assertTheme('dark','#232520')
  await page.emulateMedia({colorScheme:'dark'})
  await readGo('#/settings');await page.locator('.manage').waitFor()
  await page.getByRole('button',{name:'跟随系统'}).click()
  assert.equal(await page.evaluate(()=>localStorage.getItem('paper-theme')),'system')
  await page.reload();await page.locator('.manage').waitFor()
  assert.equal(await page.evaluate(()=>localStorage.getItem('paper-theme')),'system')
  await assertTheme('dark','#232520')
  await page.emulateMedia({colorScheme:'light'})
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='light')
  await assertTheme('light','#f8f6ee')
  const privateContext=await browser.newContext({colorScheme:'dark'})
  const privatePage=await privateContext.newPage()
  await privatePage.route('**/*',serve)
  await privatePage.goto(base+'#/')
  await privatePage.locator('.home').waitFor()
  assert.equal(await privatePage.evaluate(()=>document.documentElement.dataset.theme),'dark')
  assert.equal(await privatePage.locator('link[rel="icon"]').evaluate(icon=>icon.href),base+'notebook-dark.svg',
    'A fresh private-style browser context uses the white tab icon in dark mode')
  await privateContext.close()
  for(const width of [320,390,768,1280]) {
    await page.setViewportSize({width,height:850});await fit()
    await readGo('#/docs');await page.waitForSelector('.documents');await fit()
    assert.equal(await page.locator('.documents input[type=search]').getAttribute('autocomplete'),'off')
    await noNativeAutocomplete(page)
    await readGo('#/categories');await page.waitForSelector('.categories-page');await fit()
  }
  await go('#/');await page.waitForSelector('.home');await page.waitForFunction(()=>document.querySelector('.avatar')?.textContent==='R')
  assert.equal(await page.locator('.avatar').textContent(),'R')
  assert.equal(await page.locator('.address').innerText(),'github.com/reader-fixture')
  assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await page.locator('.brand img').getAttribute('src'),base+'notebook.svg')
  assert.equal(await page.locator('link[rel="icon"]').evaluate(icon=>icon.href),base+'notebook.svg')
  const faviconPage=await browser.newPage()
  await faviconPage.route('**/*',serve)
  await faviconPage.emulateMedia({colorScheme:'light'})
  await faviconPage.goto(base+'favicon.svg')
  assert.equal(await faviconPage.evaluate(()=>getComputedStyle(document.documentElement).fill),'rgb(0, 0, 0)')
  const featherPath=await faviconPage.locator('path').getAttribute('d')
  assert.match(featherPath,/^M103\.616,221\.205/)
  await faviconPage.emulateMedia({colorScheme:'dark'})
  await faviconPage.waitForFunction(()=>getComputedStyle(document.documentElement).fill==='rgb(255, 255, 255)')
  await faviconPage.goto(base+'notebook.svg')
  assert.equal(await faviconPage.evaluate(()=>getComputedStyle(document.documentElement).fill),'rgb(0, 0, 0)',
    'The light header logo stays dark even with a dark browser preference')
  assert.equal(await faviconPage.locator('path').getAttribute('d'),featherPath)
  await faviconPage.goto(base+'notebook-dark.svg')
  assert.equal(await faviconPage.evaluate(()=>getComputedStyle(document.documentElement).fill),'rgb(255, 255, 255)',
    'The dark header logo is white')
  assert.equal(await faviconPage.locator('path').getAttribute('d'),featherPath)
  await faviconPage.close()
  assert.deepEqual(await page.locator('#bar nav').locator('a,button').allTextContents(),['搜索','首页','文档','分类','关于'])
  for(const width of [320,390,768,900,1150,1151,1280]) {
    await page.setViewportSize({width,height:850})
    for(const [hash,selector] of [['#/','.home'],['#/about','.prose'],['#/docs','.documents'],['#/categories','.categories-page'],['#/settings','.manage']]) {
      await go(hash);await page.waitForSelector(selector);await fit()
      if(hash==='#/about')await page.waitForFunction(()=>document.title==='关于 · 闲散笔记')
      assert.equal(await page.locator('[href="#/new"]').count(),0)
      assert.equal(await page.locator('#import-toggle').count(),0)
      assert.equal(await page.locator('#bar input[type=search]').count(),0)
      assert.equal(await page.locator('.search-dialog').count(),0)
    }
    await page.locator('#search-toggle').click()
    const searchInput=page.locator('#modal-search')
    assert.ok(await searchInput.isVisible())
    assert.deepEqual(await page.evaluate(()=>[
      getComputedStyle(document.querySelector('.search-dialog')).borderRadius,
      getComputedStyle(document.querySelector('#modal-search')).borderRadius,
      getComputedStyle(document.querySelector('.search-line')).borderTopRightRadius,
      getComputedStyle(document.querySelector('.search-line')).borderBottomRightRadius,
      getComputedStyle(document.querySelector('.search-line')).marginLeft
    ]),['16px','8px 11px 7px 9px','12px','8px','2px'])
    assert.match(await page.locator('.search-line').evaluate(line=>getComputedStyle(line).boxShadow),/2px inset/)
    assert.equal(await searchInput.getAttribute('placeholder'),'请输入关键字')
    assert.equal(await searchInput.getAttribute('autocomplete'),'off')
    await noNativeAutocomplete(page)
    assert.equal(await page.locator('#search-toggle').getAttribute('aria-expanded'),'true')
    assert.match(await page.locator('.search-results').innerText(),/输入关键字/)
    await searchInput.fill('Git')
    assert.ok(await searchInput.evaluate(()=>[...document.styleSheets].some(sheet=>[...sheet.cssRules].some(rule=>
      rule.selectorText?.includes('::-webkit-search-cancel-button') && rule.style.display==='none'
    ))),'Keep search semantics while hiding the native clear button')
    assert.equal(await page.getByRole('button',{name:'关闭搜索'}).count(),1)
    assert.equal(new URL(page.url()).hash,'#/settings','Search must not open a separate page')
    assert.equal(await page.locator('#bar input[type=search]').count(),0)
    await fit()
    await page.keyboard.press('Escape')
    await page.locator('.search-dialog').waitFor({state:'detached'})
    assert.equal(await page.locator('#search-toggle').getAttribute('aria-expanded'),'false')
    if(width===320) {
      await page.locator('#search-toggle').click()
      await page.mouse.click(3,830)
      await page.locator('.search-dialog').waitFor({state:'detached'})
    }
  }
  await page.setViewportSize({width:1400,height:850})
  await go('#/');await page.waitForSelector('.home')
  await page.locator('#search-toggle').click()
  assert.equal(await page.locator('input[type=search]').count(),1)
  assert.equal(await page.locator('#bar input[type=search]').count(),0)
  assert.equal(await page.locator('.search-results .search-hit').count(),0)
  const positions=await page.evaluate(()=>{
    const nav=document.querySelector('#bar nav').getBoundingClientRect()
    const last=document.querySelector('#bar nav a:last-child').getBoundingClientRect()
    const mode=document.querySelector('#bar .mode').getBoundingClientRect()
    const modal=document.querySelector('.search-dialog').getBoundingClientRect()
    const backdrop=getComputedStyle(document.querySelector('.search-dialog'),'::backdrop')
    return {navRight:nav.right,lastRight:last.right,modeLeft:mode.left,modalLeft:modal.left,modalTop:modal.top,modalWidth:modal.width,modalHeight:modal.height,blur:backdrop.backdropFilter||backdrop.webkitBackdropFilter}
  })
  assert.ok(positions.lastRight>=positions.navRight-8,'Navigation tabs must align to the right')
  assert.ok(positions.navRight<positions.modeLeft,'Author mode must stay to the right of navigation')
  assert.ok(positions.modalLeft>0&&positions.modalTop>0&&positions.modalWidth<1400&&positions.modalHeight<850,'Search dialog must be floating, not full-screen')
  assert.match(positions.blur,/blur\(/,'The rest of the page must be blurred')
  await page.getByRole('button',{name:'关闭搜索'}).click()
  await page.locator('.search-dialog').waitFor({state:'detached'})
  await go('#/settings');await page.waitForSelector('.manage')
  // A prior release stored the PAT in localStorage. Only this repository's old key is removed.
  await page.evaluate(([current,other])=>{
    localStorage.setItem(current,'github_pat_old')
    localStorage.setItem(other,'github_pat_unrelated')
  },[tokenKey,otherTokenKey])
  await page.reload();await page.waitForSelector('.manage')
  assert.deepEqual(await page.evaluate(([current,other])=>({
    current:localStorage.getItem(current),other:localStorage.getItem(other),session:sessionStorage.getItem(current)
  }),[tokenKey,otherTokenKey]),{current:null,other:'github_pat_unrelated',session:null})
  assert.equal(await page.locator('[href="#/new"]').count(),0)
  await page.evaluate(other=>localStorage.removeItem(other),otherTokenKey)
  // fill() bypasses clipboard events and would miss a blocked paste.
  const pat=page.locator('input[type=password]')
  assert.equal(await pat.getAttribute('autocomplete'),'off')
  await noNativeAutocomplete(page)
  await page.context().grantPermissions(['clipboard-write'],{origin:new URL(base).origin})
  let submitted
  for(const width of [320,1280]) {
    await page.setViewportSize({width,height:850})
    const sample='github_pat_'+randomUUID()
    submitted=sample
    await page.evaluate(text=>navigator.clipboard.writeText(text),sample)
    await pat.click()
    await pat.press('ControlOrMeta+a')
    await pat.press('ControlOrMeta+v')
    assert.ok(await pat.evaluate((field,text)=>field.value===text,sample),`Native paste failed at ${width}px`)
    assert.match(await page.locator('#pat-hint').innerText(),/已输入 · 尚未验证/)
    assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
    assert.deepEqual(await page.evaluate(key=>({local:localStorage.getItem(key),session:sessionStorage.getItem(key)}),tokenKey),{local:null,session:null})
  }
  await page.evaluate(()=>navigator.clipboard.writeText(''))
  console.log('OK: native paste and replace in masked PAT input, 320px and 1280px')
  await page.getByRole('button',{name:'验证并保存',exact:true}).click()
  await page.waitForSelector('a[href="#/drafts"]')
  assert.equal(await page.locator('.mode').innerText(),'当前为作者模式')
  assert.deepEqual(await page.evaluate(key=>({local:localStorage.getItem(key),session:sessionStorage.getItem(key)}),tokenKey),{local:null,session:submitted})
  await page.reload();await page.waitForSelector('a[href="#/drafts"]')
  assert.equal(await page.locator('.mode').innerText(),'当前为作者模式')
  assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),tokenKey),submitted)
  await readGo('#/docs');await page.waitForSelector('.documents')
  assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await page.locator('a[href="#/settings"], #import-toggle, input[type=password]').count(),0)
  assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),tokenKey),submitted,'Both paths share sessionStorage')
  await readGo('#/settings');await page.waitForSelector('.manage')
  assert.equal(await page.locator('input[type=password], a[href="#/drafts"], a[href="#/trash"]').count(),0)
  assert.doesNotMatch(await page.locator('.manage').innerText(),/令牌|写入权限|草稿/)
  for(const hash of ['#/new','#/edit/about','#/edit-about','#/drafts','#/drafts/unknown','#/trash']) {
    await readGo(hash);await page.locator('main .empty h1').waitFor()
    assert.equal(await page.locator('.editor, input[type=password]').count(),0)
  }
  for(const width of [320,1280]) {
    await page.setViewportSize({width,height:850});await go('#/docs');await page.waitForSelector('#import-toggle')
    assert.deepEqual(await page.locator('.documents .heading .btn').allTextContents(),['导入','记一篇'])
    const toggle=page.locator('#import-toggle')
    await toggle.click()
    const modal=page.locator('.import-dialog')
    assert.ok(await modal.isVisible());await fit()
    assert.equal(await toggle.getAttribute('aria-expanded'),'true')
    assert.deepEqual(await modal.locator('.import-option').allTextContents(),[
      'Markdown · .md保留文档正文和元信息。',
      '纯文本 · .txt按 UTF-8 读取，保存为 Markdown 草稿。',
      'Word · .docx转换文字和基础排版；图片需重新添加。',
      '语雀 · .lake转换正文并下载可读取的图片链接；失败则不创建草稿。'
    ])
    const placement=await modal.evaluate(dialog=>({rect:dialog.getBoundingClientRect().toJSON(),blur:getComputedStyle(dialog,'::backdrop').backdropFilter}))
    assert.ok(placement.rect.width<width&&placement.rect.height<850)
    assert.match(placement.blur,/blur\(/)
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'})
    assert.equal(await toggle.getAttribute('aria-expanded'),'false')
    assert.ok(await toggle.evaluate(button=>document.activeElement===button))
    await toggle.click();await page.mouse.click(3,830);await modal.waitFor({state:'detached'})
    await fit()
  }
  await page.setViewportSize({width:1280,height:850})
  const imports=[
    {index:0,extension:'md',name:'导入 Markdown.md',contents:Buffer.from('---\ntitle: 导入的笔记\ndeleted: true\ndeletedAt: 2020-01-01T00:00:00.000Z\n---\n# 正文一级标题\nMD 正文'),body:'MD 正文',title:'导入的笔记'},
    {index:0,extension:'md',name:'正文标题.md',contents:Buffer.from('# 普通一级标题\n\n正文'),body:'# 普通一级标题',title:'普通一级标题'},
    {index:1,extension:'txt',name:'纯文本.txt',contents:Buffer.from('TXT 正文'),body:'TXT 正文',title:'纯文本'},
    {index:2,extension:'docx',name:'Word 文档.docx',contents:Buffer.from(docx),body:'Word 导入成功',title:'Word 文档'},
    {index:3,extension:'lake',name:'一级标题.lake',contents:Buffer.from('<!doctype lake><h1>Lake一级标题</h1><p>正文</p>'),body:'# Lake一级标题',title:'Lake一级标题'}
  ]
  for(const item of imports) {
    await go('#/docs');await page.locator('#import-toggle').click()
    await page.locator('.import-option').nth(item.index).click()
    assert.equal(await page.locator('.import-dialog input[type=file]').getAttribute('accept'),'.'+item.extension)
    await noNativeAutocomplete(page)
    await page.locator('.import-dialog input[type=file]').setInputFiles({name:item.name,mimeType:'application/octet-stream',buffer:item.contents})
    const queued=page.locator('.draft-queue .panel').filter({hasText:item.title}).last()
    await queued.waitFor()
    assert.equal(new URL(page.url()).hash,'#/drafts','Importing must open the local pending queue')
    await page.locator('.import-dialog').waitFor({state:'detached'})
    await queued.getByRole('link',{name:'继续写'}).click();await page.waitForSelector('.editor')
    await noNativeAutocomplete(page)
    assert.match(await page.locator('.work textarea').inputValue(),new RegExp(item.body))
    assert.equal(await page.locator('.title').inputValue(),item.title)
    await page.locator('.import-dialog').waitFor({state:'detached'})
    assert.equal(uploads,0,'Importing must not publish automatically')
    const category=page.locator('.editor .category-field select[aria-label="分类"]')
    assert.equal(await category.inputValue(),'','Imported files may stay uncategorized in local drafts')
    await page.reload();await page.locator('.editor').waitFor()
    assert.equal(await category.inputValue(),'')
    assert.equal(await page.locator('.title').inputValue(),item.title)
    assert.match(await page.locator('.work textarea').inputValue(),new RegExp(item.body))
    await page.locator('.editor-head .primary').click()
    await page.locator('.editor .danger').getByText('请先选择分类',{exact:true}).waitFor()
    assert.equal(uploads,0,`Uncategorized .${item.extension} must not publish`)
  }
  await go('#/docs');await page.waitForSelector('#import-toggle')
  await page.evaluate(()=>{
    const transfer=new DataTransfer()
    transfer.items.add(new File(['---\ntitle: 拖入的 Markdown\n---\n拖入的正文'],'拖入.md',{type:'text/markdown'}))
    document.body.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}))
  })
  const dropped=page.locator('.draft-queue .panel').filter({hasText:'拖入的 Markdown'})
  await dropped.waitFor();await dropped.getByRole('link',{name:'继续写'}).click();await page.locator('.editor').waitFor()
  assert.equal(await page.locator('.title').inputValue(),'拖入的 Markdown')
  assert.match(await page.locator('.work textarea').inputValue(),/拖入的正文/)
  await page.reload();await page.locator('.editor').waitFor()
  assert.equal(await page.locator('.editor .category-field select[aria-label="分类"]').inputValue(),'')
  assert.match(await page.locator('.work textarea').inputValue(),/拖入的正文/)
  await page.locator('.editor-head .primary').click()
  await page.locator('.editor .danger').getByText('请先选择分类',{exact:true}).waitFor()
  assert.equal(uploads,0,'Dropped uncategorized Markdown must remain local')
  await go('#/drafts');await page.waitForSelector('.manage')
  const beforeCancel=await page.locator('.manage .panel').count()
  await go('#/docs');await page.locator('#import-toggle').click()
  await page.evaluate(()=>{
    const original=File.prototype.arrayBuffer
    File.prototype.arrayBuffer=function(){
      return new Promise((resolve,reject)=>{
        window.resumeImport=()=>original.call(this).then(resolve,reject)
      })
    }
    window.restoreFileRead=()=>{File.prototype.arrayBuffer=original}
  })
  await page.locator('.import-option').first().click()
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'取消.md',mimeType:'text/markdown',buffer:Buffer.from('取消导入的正文')})
  await page.waitForFunction(()=>typeof window.resumeImport==='function')
  await page.getByRole('button',{name:'关闭导入'}).click()
  await page.locator('.import-dialog').waitFor({state:'detached'})
  await page.evaluate(async()=>{await window.resumeImport();window.restoreFileRead()})
  await page.waitForTimeout(250)
  assert.equal(new URL(page.url()).hash,'#/docs','Closed import must not navigate to a draft')
  await go('#/drafts');await page.waitForSelector('.manage')
  assert.equal(await page.locator('.manage .panel').count(),beforeCancel,'Closed import must not create a draft')
  index.categories=['写作']
  await go('#/new');await page.waitForSelector('.editor')
  assert.equal(await page.locator('.option').count(),0,'New notes must open directly without a document-type chooser')
  assert.match(await page.locator('.editor-head .sticker').innerText(),/技术笔记/)
  assert.equal(await page.getByRole('button',{name:'放弃本次修改'}).count(),0,'New drafts must not offer published-edit discard')
  await page.locator('.title').fill('终端笔记')
  await page.locator('.work textarea').fill('# <font style="color:rgb(24, 24, 24);">预览标题</font>\n\n## 预览章节')
  await page.locator('.preview .prose h1 .heading-number').waitFor()
  assert.equal(await page.locator('.preview .prose h1').innerText(),'1. 预览标题')
  assert.equal(await page.locator('.preview .prose h2').innerText(),'1.1 预览章节')
  await page.locator('.work textarea').fill('命令说明\n\n```bash\n$ git status --short\n```')
  await page.waitForSelector('.terminal');await page.reload();await page.waitForSelector('.terminal')
  assert.equal(await page.locator('.title').inputValue(),'终端笔记')
  const publishCategory=page.locator('.editor .category-field select[aria-label="分类"]')
  assert.equal(await publishCategory.inputValue(),'','New notes stay locally editable before a category is selected')
  assert.equal(await publishCategory.locator('option[value=""]').textContent(),'请选择分类（发布前必选）')
  const beforeUncategorizedPublish=commit
  await page.locator('.editor-head .primary').click()
  await page.locator('.editor .danger').getByText('请先选择分类',{exact:true}).waitFor()
  assert.equal(commit,beforeUncategorizedPublish,'A missing category must not start a remote publish')
  assert.equal(uploads,0)
  assert.equal(await page.locator('.title').inputValue(),'终端笔记','The blocked draft stays editable')
  await publishCategory.selectOption('写作')
  await page.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await page.reload();await page.waitForSelector('.editor')
  assert.equal(await publishCategory.inputValue(),'写作','Choosing a category must persist locally')
  await page.locator('.editor-head .primary').click();await page.waitForSelector('.reader')
  const article=page.url();await page.reload();await page.waitForSelector('.reader .terminal')
  const created=/^created: ['"]?(\d{4})-(\d{2})-\d{2}/m.exec([...pagesDocs.values()][0]||'')
  assert.ok(created,'Published Markdown must contain a creation date')
  const [,publishedYear,publishedMonth]=created
  await go('#/new');await page.waitForSelector('.editor')
  const tagInput=page.getByRole('textbox',{name:/^标签，用空格/})
  const draftBody=page.getByRole('textbox',{name:'Markdown 正文'})
  await tagInput.fill('')
  await draftBody.fill('```text\nGit 命令行\n```')
  await page.waitForTimeout(250)
  assert.equal(await page.locator('.tag-suggestion:visible').count(),0,'Code blocks must not suggest tags')
  await draftBody.fill('## Git 实战\n\n命令行写作与 Git。')
  const addGit=page.getByRole('button',{name:'添加推荐标签 Git'})
  const addTerminal=page.getByRole('button',{name:'添加推荐标签 命令行'})
  await addGit.waitFor();await addTerminal.waitFor()
  assert.equal(await tagInput.inputValue(),'','Matching must not automatically edit labels')
  await page.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await page.reload();await page.waitForSelector('.editor')
  assert.equal(await tagInput.inputValue(),'','Suggestions alone must not persist a label')
  await addGit.waitFor();await addGit.click()
  assert.equal(await tagInput.inputValue(),'Git')
  await page.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await page.reload();await page.waitForSelector('.editor')
  assert.equal(await tagInput.inputValue(),'Git','Selected tag must survive an IndexedDB reload')
  assert.equal(await addGit.count(),0,'Selected tag must not be suggested twice')
  await addTerminal.waitFor()
  await page.setViewportSize({width:320,height:850});await fit()
  assert.ok(await addTerminal.isVisible(),'Suggested tags must work on narrow screens')
  await page.setViewportSize({width:1280,height:850})
  await readGo('#/docs');await page.waitForSelector('.documents .empty')
  assert.equal(await page.locator('.documents .card').count(),0,'Reader must not merge unpublished IndexedDB updates')
  const selectedHash=`#/?year=${publishedYear}&month=${publishedMonth}`
  await readGo(selectedHash);await page.waitForSelector('.home')
  assert.equal(await page.locator('.home .card').count(),0)
  assert.equal(await page.locator('.archive-month').count(),0,'Public archive must not include unpublished Pages articles')
  assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await page.locator('[href="#/settings"]').count(),0)
  await go('#/');await page.waitForSelector('.home .card')
  const yearLink=page.getByRole('link',{name:`查看 ${publishedYear} 年各月文档，共 1 篇`})
  await yearLink.waitFor()
  assert.deepEqual(await page.locator('.archive-year').allTextContents(),[`${publishedYear} 年1 篇`])
  assert.equal(await page.locator('.archive-month, .archive-panel h2').count(),0,'The default archive must only show years and counts')
  assert.ok(await page.evaluate(()=>document.querySelector('.archive-panel').getBoundingClientRect().top>=document.querySelector('.profile').getBoundingClientRect().bottom),'Archive must appear below the profile')
  await yearLink.focus();await page.keyboard.press('Enter')
  await page.waitForFunction(year=>location.hash===`#/?year=${year}`&&document.querySelectorAll('.archive-month').length===12,publishedYear)
  assert.equal(await page.locator('.archive-current-year').innerText(),`${publishedYear} 年`)
  assert.ok(await page.getByRole('link',{name:'返回年份'}).isVisible())
  await page.waitForFunction(()=>document.activeElement?.classList.contains('archive-back'))
  assert.doesNotMatch(await page.locator('.archive-panel').innerText(),/年度文档|月度文档/)
  const months=page.locator('.archive-month')
  assert.deepEqual(await months.allTextContents(),Array.from({length:12},(_,index)=>`${String(index+1).padStart(2,'0')} 月${index+1===Number(publishedMonth)?1:0} 篇`))
  assert.equal(await page.locator('.archive-month.is-empty').count(),11)
  const publishedTile=page.getByRole('link',{name:`${publishedYear} 年 ${publishedMonth} 月，1 篇文档`})
  await publishedTile.focus();await page.keyboard.press('Enter')
  await page.waitForFunction(hash=>location.hash===hash&&document.querySelector('.feed h1')?.textContent.includes('月文档'),selectedHash)
  assert.equal(await page.locator('.feed h1').innerText(),`${publishedYear} 年 ${publishedMonth} 月文档`)
  assert.equal(await page.locator('.feed .count').innerText(),'共 1 篇')
  assert.deepEqual(await page.locator('.feed .card h2').allTextContents(),['终端笔记'])
  assert.equal(await page.locator('.archive-month.is-selected').getAttribute('aria-current'),'page')
  await page.reload();await page.locator('.feed .card').waitFor()
  assert.equal(new URL(page.url()).hash,selectedHash,'A month selection must survive refresh')
  await page.goBack();await page.waitForFunction(year=>location.hash===`#/?year=${year}`&&document.querySelector('.feed h1')?.textContent==='最近写的',publishedYear)
  assert.equal(await page.locator('.archive-month.is-selected').count(),0,'Back must restore the recent feed while keeping the year open')
  const emptyMonth=publishedMonth==='01'?'02':'01'
  const emptyHash=`#/?year=${publishedYear}&month=${emptyMonth}`
  await page.setViewportSize({width:320,height:850});await fit()
  assert.ok(await page.evaluate(()=>document.querySelector('.archive-panel').getBoundingClientRect().top>=document.querySelector('.profile').getBoundingClientRect().bottom),'Archive must follow the profile on phones')
  await page.getByRole('link',{name:`${publishedYear} 年 ${emptyMonth} 月，0 篇文档`}).click()
  await page.waitForFunction(hash=>location.hash===hash&&document.querySelector('.feed h1')?.textContent.includes('月文档'),emptyHash)
  assert.equal(await page.locator('.feed .count').innerText(),'共 0 篇')
  assert.equal(await page.locator('.feed .card').count(),0)
  assert.match(await page.locator('.feed .empty').innerText(),/本月还没有已发布文档/)
  assert.equal(await page.locator('.archive-month.is-selected').getAttribute('aria-current'),'page')
  await page.waitForFunction(()=>document.activeElement===document.querySelector('.feed h1'))
  assert.ok(await page.locator('.feed h1').evaluate(node=>{const top=node.getBoundingClientRect().top;return top>=0&&top<innerHeight}),'Filtered feed must be visible on narrow screens')
  await fit()
  await page.getByRole('link',{name:'返回最近写的'}).click()
  await page.waitForFunction(year=>location.hash===`#/?year=${year}`&&document.querySelector('.feed h1')?.textContent==='最近写的',publishedYear)
  assert.equal(await page.locator('.feed .card').count(),1)
  assert.equal(await page.locator('.archive-month').count(),12,'Resetting the feed must keep the selected year open')
  await page.getByRole('link',{name:'返回年份'}).click()
  await page.waitForFunction(()=>location.hash==='#/'&&document.querySelectorAll('.archive-year').length===1)
  assert.equal(await page.locator('.archive-month').count(),0)
  assert.ok(await yearLink.isVisible(),'Returning must restore the year list')
  await page.setViewportSize({width:1280,height:850});await fit()
  await go('#/');await page.waitForSelector('.home .card')
  await page.locator('#search-toggle').click()
  const searchInput=page.locator('#modal-search')
  await searchInput.fill('--short')
  assert.equal(new URL(page.url()).hash,'#/','Searching must keep the current page')
  await page.waitForSelector('.search-dialog .search-hit mark')
  assert.match(await page.locator('.search-dialog .search-hit').innerText(),/终端笔记/)
  assert.match(await page.locator('.search-dialog .search-results').innerText(),/找到 1 篇/)
  await searchInput.focus()
  await searchInput.evaluate(field=>field.setSelectionRange(2,4))
  await page.evaluate(()=>window.dispatchEvent(new Event('theme')))
  assert.ok(await searchInput.evaluate(field=>document.activeElement===field),'Header redraw must not disturb modal search focus')
  assert.deepEqual(await searchInput.evaluate(field=>[field.selectionStart,field.selectionEnd]),[2,4])
  await searchInput.fill('Git');await page.waitForSelector('.search-dialog .search-hit mark')
  assert.equal(new URL(page.url()).hash,'#/')
  await page.keyboard.press('Escape')
  await page.locator('.search-dialog').waitFor({state:'detached'})
  await page.locator('#bar .tools .tool').first().click()
  await page.locator('#search-toggle').click()
  await searchInput.fill('绝不存在的关键词')
  assert.equal(await page.locator('.search-dialog .search-hit').count(),0)
  assert.match(await page.locator('.search-dialog .search-results').innerText(),/没有找到/)
  await searchInput.fill('   ')
  assert.match(await page.locator('.search-dialog .search-results').innerText(),/输入关键字/)
  await searchInput.fill('--short')
  await page.waitForSelector('.search-dialog .search-hit mark')
  assert.equal(new URL(page.url()).hash,'#/')
  await page.getByRole('button',{name:'关闭搜索'}).click()
  await page.locator('.search-dialog').waitFor({state:'detached'})
  await go('#/');await page.locator('#search-toggle').click()
  await searchInput.fill('终端');await page.waitForSelector('.search-dialog .search-hit mark')
  await page.locator('.search-dialog .search-hit').click();await page.waitForSelector('.reader')
  assert.equal(page.url(),article)
  await page.locator('.search-dialog').waitFor({state:'detached'})
  await go('#/search?q=--short');await page.waitForSelector('.documents .card mark')
  assert.equal(new URL(page.url()).hash,'#/docs?q=--short','Old search links must open existing document results')
  await go('#/docs?q=--short&type=note');await page.waitForSelector('.card mark')
  await page.reload();await page.waitForSelector('.card mark');await page.locator('.card').click()
  await page.waitForSelector('.reader');assert.equal(page.url(),article)
  const beforeDiscardCommit=commit, beforeDiscardUploads=uploads, beforeDiscardFiles=new Map(currentFiles())
  await go('#/drafts');await page.waitForSelector('.manage')
  const otherDraftTitles=await page.locator('.manage .panel h2').allTextContents()
  await page.goto(article);await page.waitForSelector('.reader')
  await page.getByText('编辑',{exact:true}).click();await page.waitForSelector('.editor')
  const editRoute=new URL(page.url()).hash, discard=page.getByRole('button',{name:'放弃本次修改'})
  await discard.waitFor()
  await page.locator('.title').fill('未发布的修改')
  await page.locator('.work textarea').fill('这段话不应该进入 GitHub。')
  await page.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await page.reload();await page.waitForSelector('.editor')
  assert.equal(await page.locator('.title').inputValue(),'未发布的修改','Auto-save must persist until explicitly discarded')
  page.once('dialog',dialog=>dialog.dismiss())
  await discard.click()
  assert.equal(new URL(page.url()).hash,editRoute,'Canceling the confirmation must keep the edit draft')
  assert.equal(await page.locator('.title').inputValue(),'未发布的修改')
  await page.setViewportSize({width:320,height:850});await fit()
  assert.ok(await discard.isVisible(),'Discard must be usable on narrow screens')
  await page.locator('.title').fill('立即放弃的修改')
  page.once('dialog',dialog=>dialog.accept())
  await discard.click();await page.waitForSelector('.reader')
  assert.equal(page.url(),article,'Discard must return to the published article')
  assert.equal(await page.locator('.reading h1').innerText(),'终端笔记')
  assert.match(await page.locator('.reading .prose').innerText(),/命令说明/)
  assert.equal(commit,beforeDiscardCommit,'Discard must never commit a GitHub edit')
  assert.equal(uploads,beforeDiscardUploads,'Discard must never upload a GitHub edit')
  assert.deepEqual(currentFiles(),beforeDiscardFiles,'Discard must leave the published Markdown untouched')
  await page.reload();await page.waitForSelector('.reader .terminal')
  await go('#/drafts');await page.waitForSelector('.manage')
  assert.deepEqual(await page.locator('.manage .panel h2').allTextContents(),otherDraftTitles,'Discard must delete only the current edit draft')
  assert.equal(await page.locator(`a[href="${editRoute}"]`).count(),0,'Discarded draft must not reappear')
  await go(editRoute);await page.locator('main .empty h1').waitFor()
  await page.setViewportSize({width:1280,height:850})
  await page.goto(article);await page.waitForSelector('.reader')
  await page.getByText('编辑',{exact:true}).click();await page.waitForSelector('.editor')
  await page.locator('.title').fill('更新的标题');await page.locator('.editor-head .primary').click()
  await page.waitForSelector('.reader');assert.equal(uploads,2)
  const docPath=[...currentFiles().keys()].find(path=>path.startsWith('docs/'))
  assert.ok(docPath,'Publishing must create a real docs/ blob')
  const originalSha=currentFiles().get(docPath), originalMarkdown=blobs.get(originalSha).toString()
  assert.match(originalMarkdown,/更新的标题/)
  assert.doesNotMatch(originalMarkdown,/^deleted: true$/m,'Deleting must not rewrite frontmatter')
  const beforeDelete=commit
  page.on('dialog',dialog=>dialog.accept());await page.getByText('移入回收站').click()
  await page.waitForSelector('.documents .empty')
  const archived=[...currentFiles().keys()].filter(path=>path.startsWith('trash/'))
  assert.equal(archived.length,1,'Delete must physically add one archive')
  const archive=archived[0]
  assert.match(archive,new RegExp(`^trash/${docPath.slice(5,-3)}--[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\\.md$`))
  assert.equal(currentFiles().has(docPath),false,'Delete must remove the docs/ path')
  assert.equal(currentFiles().get(archive),originalSha,'Delete must reuse the original Git blob')
  assert.equal(blobs.get(originalSha).toString(),originalMarkdown)
  assert.equal(uploads,2,'Moving to trash must not PUT rewritten Markdown')
  assert.deepEqual(treeWrites,[{base_tree:commits.get(beforeDelete).tree,tree:[
    {path:docPath,mode:'100644',type:'blob',sha:null},
    {path:archive,mode:'100644',type:'blob',sha:originalSha}
  ]}])
  assert.deepEqual(commitWrites,[{message:`Move ${docPath} to ${archive}`,tree:commits.get(commit).tree,parents:[beforeDelete]}])
  assert.deepEqual(refWrites,[{sha:commit,force:false}])
  await page.reload();await page.waitForSelector('.documents .empty')
  await go('#/trash');await page.locator('.manage .panel').waitFor()
  assert.equal(await page.locator('.manage .panel').count(),1)
  assert.match(await page.locator('.manage .panel').innerText(),new RegExp(archive))
  await page.reload();await page.locator('.manage .panel').waitFor()
  assert.match(await page.locator('.manage .panel').innerText(),new RegExp(archive),'The archive must survive reload before Pages redeploys')
  const beforeRestore=commit
  await page.getByText('恢复',{exact:true}).click();await page.waitForSelector('.reader')
  assert.equal(currentFiles().get(docPath),originalSha,'Restore must reuse the archived Git blob')
  assert.equal(currentFiles().has(archive),false,'Restore must remove the trash/ path')
  assert.equal(blobs.get(originalSha).toString(),originalMarkdown,'Restore must preserve Markdown byte-for-byte')
  assert.equal(uploads,2,'Restoring must not PUT Markdown')
  assert.deepEqual(treeWrites[1],{base_tree:commits.get(beforeRestore).tree,tree:[
    {path:archive,mode:'100644',type:'blob',sha:null},
    {path:docPath,mode:'100644',type:'blob',sha:originalSha}
  ]})
  assert.deepEqual(commitWrites[1],{message:`Move ${archive} to ${docPath}`,tree:commits.get(commit).tree,parents:[beforeRestore]})
  assert.deepEqual(refWrites[1],{sha:commit,force:false})
  assert.equal(treeWrites.length,2);assert.equal(commitWrites.length,2);assert.equal(refWrites.length,2)
  await page.reload();await page.waitForSelector('.reader')
  await go('#/trash');await page.locator('.manage .empty').waitFor()
  await go('#/docs');await page.locator('.documents .card').waitFor()
  assert.equal(await page.locator('.documents .card').count(),1)
  await go('#/new');await page.waitForSelector('.editor')
  await page.locator('.work textarea').fill('## 截图\n\n')
  await page.locator('.work textarea').evaluate(async body=>{
    const canvas=document.createElement('canvas'); canvas.width=1600;canvas.height=800
    const ctx=canvas.getContext('2d'), image=ctx.createImageData(1600,800)
    for(let i=0;i<image.data.length;i++) image.data[i]=Math.random()*256
    ctx.putImageData(image,0,0)
    const file=await new Promise(resolve=>canvas.toBlob(resolve))
    const data=new DataTransfer(); data.items.add(new File([file],'screenshot.png',{type:file.type}))
    body.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true}))
  })
  await page.waitForSelector('.preview img[src^="blob:"]');await page.reload();await page.waitForSelector('.preview img[src^="blob:"]')
  assert.match(await page.locator('.work textarea').inputValue(),/\.\.\/assets\/\d{4}\//)
  assert.equal(await page.locator('.preview img').evaluate(i=>i.naturalWidth),1400)
  const checkCenteredImage=async()=>{
    const offset=await page.locator('dialog.article-lightbox').evaluate(dialog=>{
      const box=dialog.getBoundingClientRect()
      return Math.abs((box.top+box.bottom)/2-innerHeight/2)
    })
    assert.ok(offset<3,`Image viewer should be vertically centered, not ${offset}px off-center`)
  }
  await page.locator('.zoom-image').click();await page.locator('dialog.article-lightbox').waitFor()
  await checkCenteredImage();await page.keyboard.press('Escape')
  await page.setViewportSize({width:320,height:840});await fit()
  await page.locator('.zoom-image').click();await checkCenteredImage();await page.keyboard.press('Escape')
  await go('#/settings')
  await page.evaluate(key=>localStorage.setItem(key,'github_pat_old'),tokenKey)
  await page.getByRole('button',{name:'清除本地令牌'}).click()
  await page.locator('.mode').getByText('当前为阅读模式').waitFor()
  assert.deepEqual(await page.evaluate(key=>({local:localStorage.getItem(key),session:sessionStorage.getItem(key)}),tokenKey),{local:null,session:null})
  assert.equal(await page.locator('[href="#/new"]').count(),0)
  await go('#/');await page.waitForSelector('.home')
  await page.locator('#search-toggle').click()
  await page.locator('#modal-search').fill('--short')
  await page.waitForSelector('.search-dialog .search-hit mark');await fit()
  assert.equal(await page.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await page.locator('[href="#/new"]').count(),0)
  await go('#/drafts');await page.waitForSelector('.manage .panel')
  assert.equal(await page.getByText('重新提交').count(),0)
  assert.ok(await page.getByRole('button',{name:'下载 .md'}).count(),'Clearing the PAT must retain the IndexedDB draft')
  await readGo('#/drafts');await page.locator('main .empty h1').waitFor()
  assert.equal(await page.getByRole('button',{name:'下载 .md'}).count(),0)
  await go('#/drafts');await page.getByRole('button',{name:'下载 .md'}).first().waitFor()
  const [backup]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'下载 .md'}).first().click()])
  assert.match(backup.suggestedFilename(),/\.md$/)

  const root=await browser.newPage()
  root.on('pageerror',e=>errors.push(e.message))
  await root.route('**/*',async r=>{
    const url=r.request().url(), path=pathOf(url)
    if(!url.startsWith('https://root-fixture.github.io/'))return r.abort()
    const file=path==='/'?'index.html':path.endsWith('/')?path.slice(1)+'index.html':path.slice(1)
    if(file==='index.json')return r.fulfill({json:index})
    return r.fulfill({path:'dist/'+file,contentType:types[file.split('.').at(-1)]})
  })
  await root.goto('https://root-fixture.github.io/#/settings');await root.locator('.manage').waitFor()
  assert.equal(await root.locator('input[type=password]').count(),0)
  await root.goto('https://root-fixture.github.io/mxy/#/');await root.locator('.home').waitFor()
  await root.goto('https://root-fixture.github.io/mxy/index.html#/settings');await root.locator('input[type=password]').waitFor()
  assert.equal(await root.locator('.brand img').getAttribute('src'),'https://root-fixture.github.io/notebook.svg')
  assert.match(await root.locator('.manage').innerText(),/root-fixture\/root-fixture\.github\.io/)
  await root.evaluate(()=>sessionStorage.setItem('notes:root-fixture/root-fixture.github.io:main:pat','github_pat_fixture'))
  await root.reload();await root.locator('.mode').getByText('当前为作者模式').waitFor()
  await root.goto('https://root-fixture.github.io/#/settings');await root.locator('.manage').waitFor()
  assert.equal(await root.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await root.locator('input[type=password]').count(),0,'Username root stays read-only with a shared PAT')
  await root.close()

  const named=await browser.newPage()
  named.on('pageerror',e=>errors.push(e.message))
  await named.route('**/*',async r=>{
    const url=r.request().url(),path=pathOf(url)
    if(!url.startsWith('https://repo-fixture.github.io/mxy/'))return r.abort()
    const relative=path.slice('/mxy/'.length)
    const file=relative ? relative.endsWith('/') ? relative+'index.html' : relative : 'index.html'
    if(file==='index.json')return r.fulfill({json:index})
    return r.fulfill({path:'dist/'+file,contentType:types[file.split('.').at(-1)]})
  })
  await named.goto('https://repo-fixture.github.io/mxy/index.html#/settings');await named.locator('.manage').waitFor()
  assert.equal(await named.locator('input[type=password]').count(),0,'A repository named mxy is not the author entrance')
  await named.evaluate(()=>sessionStorage.setItem('notes:repo-fixture/mxy:main:pat','github_pat_fixture'))
  await named.goto('https://repo-fixture.github.io/mxy/#/docs');await named.locator('.documents').waitFor()
  assert.equal(await named.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await named.locator('#import-toggle').count(),0)
  await named.goto('https://repo-fixture.github.io/mxy/mxy/#/settings');await named.locator('.manage').waitFor()
  assert.match(await named.locator('.manage').innerText(),/repo-fixture\/mxy · main/)
  assert.equal(await named.locator('.mode').innerText(),'当前为作者模式')
  await named.close()

  const fixture=(slug,created,updated=created)=>({
    path:`docs/${slug}.md`,contentSha:hash(slug),slug,type:'note',tags:[],title:slug,summary:slug,
    category:'',created,updated,deleted:false,searchText:slug,language:'',cover:'',imageCount:0,wordCount:1
  })
  const sourceUrl='https://developer.aliyun.com/mirror/centos'
  const longTitle='终点'+'详细说明'.repeat(18)
  const legacySummary='目录 <!-- 这是一个链接，标题为：《容器学习》 --> 《容器学习》'
  const legacyEntry={...fixture('legacy-preview','2026-06-01'),title:'链接目录',summary:legacySummary,
    preview:'目录 《容器学习》',searchText:legacySummary}
  pagesDocs.set(legacyEntry.path,[
    '# Centos7 更换yum源','',`<!-- 这是一个链接，标题为：${sourceUrl} --> ${sourceUrl}`,'',
    '## 下一步','正文','### 细节',
    '#### <font style="color:rgb(24, 24, 24);">Cannot allocate memory</font>',
    '##### 更多',`###### ${longTitle}`,
    ...Array.from({length:8},()=>['','正文尾段 '+'内容'.repeat(100)]).flat()
  ].join(String.fromCharCode(10)))
  index.documents=[legacyEntry]
  await page.setViewportSize({width:1280,height:850})
  await readGo('#/');await page.locator('.feed .card').waitFor()
  assert.equal(await page.locator('.feed .card p').innerText(),'目录 《容器学习》')
  await readGo('#/docs/legacy-preview?section=centos7-更换yum源');await page.locator('.reader .toc').waitFor()
  assert.equal(await page.locator('.reading > h1').innerText(),'链接目录')
  assert.deepEqual(await page.locator('.toc a').allTextContents(),[
    '1. Centos7 更换yum源','1.1 下一步','1.1.1 细节',
    '1.1.1.1 Cannot allocate memory','1.1.1.1.1 更多',`1.1.1.1.1.1 ${longTitle}`
  ])
  assert.equal(await page.locator('.reader .prose h4').innerText(),'1.1.1.1 Cannot allocate memory')
  assert.equal(await page.locator('.reader .prose h4').getAttribute('id'),'cannot-allocate-memory')
  assert.equal(await page.locator('.toc a').nth(3).getAttribute('href'),'#/docs/legacy-preview?section=cannot-allocate-memory')
  assert.equal(await page.locator('.reader .prose h1').getAttribute('id'),'centos7-更换yum源')
  assert.equal(decodeURIComponent(await page.locator('.reader .prose h1 a.heading-anchor').getAttribute('href')),
    '#/docs/legacy-preview?section=centos7-更换yum源')
  assert.equal(await page.locator('.reader .prose p a').innerText(),sourceUrl)
  await page.locator('.toc a').first().click()
  assert.equal(decodeURIComponent(new URL(page.url()).hash),'#/docs/legacy-preview?section=centos7-更换yum源')
  await readGo('#/docs/legacy-preview?section=cannot-allocate-memory')
  await page.locator('.reader .prose h4').waitFor()
  await page.waitForFunction(()=>Math.abs(document.querySelector('.reader .prose h4').getBoundingClientRect().top)<180)
  assert.ok(await page.locator('.toc a').nth(3).evaluate(a=>a.classList.contains('active')))
  const outline=page.locator('.reader .toc')
  const fold=page.getByRole('button',{name:'折叠多级标题'})
  assert.equal(await page.getByRole('button',{name:'隐藏大纲'}).count(),1)
  assert.equal(await fold.count(),1)
  assert.equal(await outline.locator('.toc-disclosure').count(),5)
  assert.equal(await fold.getAttribute('aria-pressed'),'false')
  await fold.click()
  assert.equal(await outline.locator('.toc-item:visible').count(),1)
  assert.equal(await fold.getAttribute('aria-pressed'),'true')
  assert.equal((await outline.locator('.toc-link.active').textContent()).trim(),'1. Centos7 更换yum源')
  assert.ok(await page.locator('.reader .prose h4').isVisible(),'Folding the outline must not hide article headings')
  await outline.locator('.toc-disclosure').first().press('Enter')
  assert.equal(await outline.locator('.toc-item:visible').count(),2)
  assert.equal(await outline.locator('.toc-disclosure').first().getAttribute('aria-expanded'),'true')
  assert.equal((await outline.locator('.toc-link.active').textContent()).trim(),'1.1 下一步')
  await outline.locator('.toc-disclosure').first().click()
  assert.equal(await fold.getAttribute('aria-pressed'),'true')
  await fold.click()
  assert.equal(await outline.locator('.toc-item:visible').count(),6)
  const visibleSection=await page.evaluate(()=>{
    const headings=[...document.querySelectorAll('.reader .prose h1,.reader .prose h2,.reader .prose h3,.reader .prose h4,.reader .prose h5,.reader .prose h6')]
    const current=Math.max(0,headings.findLastIndex(h=>h.getBoundingClientRect().top<155))
    return document.querySelectorAll('.toc-link')[current].textContent.trim()
  })
  assert.equal((await outline.locator('.toc-link.active').textContent()).trim(),visibleSection)
  await fold.click()
  await page.getByRole('button',{name:'隐藏大纲'}).click()
  assert.equal(await outline.isVisible(),false)
  assert.equal(await page.locator('.reader.solo').count(),0)
  assert.equal(await page.getByRole('button',{name:'显示大纲'}).getAttribute('aria-expanded'),'false')
  assert.ok(await page.locator('.reading').evaluate(el=>Math.abs((el.getBoundingClientRect().left+el.getBoundingClientRect().right)/2-document.documentElement.clientWidth/2)<1))
  await page.getByRole('button',{name:'显示大纲'}).press('Enter')
  assert.ok(await outline.isVisible())
  assert.equal(await outline.locator('.toc-item:visible').count(),1,'Restoring the outline preserves its fold state')
  assert.equal(await page.locator('.toc-trigger').getAttribute('aria-expanded'),'true')
  assert.equal(await page.locator('.toc-trigger').isVisible(),false)
  await fold.click()
  await page.waitForFunction(()=>{
    const wash=getComputedStyle(document.documentElement).getPropertyValue('--wash').trim()
    return getComputedStyle(document.querySelector('.toc .toc-link.active')).backgroundColor===
      `rgb(${[1,3,5].map(i=>parseInt(wash.slice(i,i+2),16)).join(', ')})`
  })
  const readerLayout=()=>page.evaluate(()=>{
    const toc=document.querySelector('.reader .toc')
    const reading=document.querySelector('.reading').getBoundingClientRect()
    const tocRect=toc.getBoundingClientRect()
    const link=toc.querySelector('.toc-item:last-child .toc-link')
    const label=link.querySelector('.toc-label')
    return {
      reading:reading.width,
      readingLeft:reading.left,
      centerOffset:Math.abs((reading.left+reading.right)/2-document.documentElement.clientWidth/2),
      gap:tocRect.left-reading.right,
      tocLeft:tocRect.left,
      tocWidth:tocRect.width,
      tocRight:tocRect.right,
      linkRight:link.getBoundingClientRect().right,
      pageRight:document.documentElement.clientWidth,
      pageWidth:document.documentElement.scrollWidth,
      direction:getComputedStyle(toc).direction,
      labelDirection:getComputedStyle(label).direction,
      scrollbar:getComputedStyle(toc).scrollbarWidth,
      labelHeight:label.getBoundingClientRect().height,
      labelLineHeight:parseFloat(getComputedStyle(label).lineHeight),
      labelWidth:label.clientWidth,
      labelScrollWidth:label.scrollWidth,
      overflow:getComputedStyle(label).textOverflow,
      whiteSpace:getComputedStyle(label).whiteSpace,
      shortHeight:toc.querySelector('.toc-item .toc-label').getBoundingClientRect().height,
      activeBackground:getComputedStyle(toc.querySelector('.toc-link.active')).backgroundColor,
      expectedActiveBackground:`rgb(${[1,3,5].map(i=>parseInt(getComputedStyle(document.documentElement).getPropertyValue('--wash').trim().slice(i,i+2),16)).join(', ')})`,
      activeRadius:getComputedStyle(toc.querySelector('.toc-link.active')).borderRadius
    }
  })
  const roomy=await readerLayout()
  assert.ok(roomy.reading>600 && roomy.tocWidth>=190 && roomy.centerOffset<=1,JSON.stringify(roomy))
  assert.equal(roomy.direction,'ltr','The TOC scrollbar belongs on the right edge')
  assert.equal(roomy.labelDirection,'ltr','Headings and numbers must read left to right')
  assert.equal(roomy.scrollbar,'thin')
  assert.equal(roomy.activeBackground,roomy.expectedActiveBackground)
  assert.equal(roomy.activeRadius,'5px 8px 6px 7px')
  assert.ok(roomy.shortHeight<=roomy.labelLineHeight*1.2,'Ordinary titles should fit without wrapping')
  assert.ok(roomy.labelHeight<=roomy.labelLineHeight*1.2,'Long TOC titles must stay on one line')
  assert.ok(roomy.labelScrollWidth>roomy.labelWidth,'Long TOC titles must be clipped: '+JSON.stringify(roomy))
  assert.equal(roomy.overflow,'ellipsis')
  assert.equal(roomy.whiteSpace,'nowrap')
  assert.equal(await page.locator('.toc a').last().getAttribute('title'),`1.1.1.1.1.1 ${longTitle}`)
  assert.equal(await page.locator('.toc .toc-label').last().textContent(),longTitle)
  await page.setViewportSize({width:1280,height:320});await fit()
  assert.ok(await page.locator('.toc').evaluate(toc=>toc.scrollHeight>toc.clientHeight),'The TOC should scroll independently')
  await page.locator('.toc').focus();await page.keyboard.press('End')
  await page.waitForFunction(()=>document.querySelector('.toc').scrollTop>0)
  for(const width of [320,390,899,900,980,981,1150,1280,1434,1680]) {
    await page.setViewportSize({width,height:850});await fit()
    if(width<=899) {
      await page.locator('.toc-trigger').click()
      assert.ok(await page.locator('.toc').isVisible())
      const layout=await readerLayout()
      assert.equal(layout.direction,'ltr')
      assert.ok(layout.tocRight<=layout.pageRight-18 && layout.tocWidth<=Math.min(320,width*.85)+1,JSON.stringify(layout))
      assert.ok(layout.labelHeight<=layout.labelLineHeight*1.2,JSON.stringify(layout))
      assert.ok(layout.pageWidth<=layout.pageRight+1,JSON.stringify(layout))
      await page.locator('.toc a').nth(3).click()
      assert.equal(await page.locator('.toc.open').count(),0)
      assert.equal(await page.locator('.toc-trigger').getAttribute('aria-expanded'),'false')
      if(width===390) {
        await page.locator('.toc-trigger').click()
        assert.equal(await page.locator('.toc-trigger').getAttribute('aria-expanded'),'true')
        await page.getByRole('button',{name:'隐藏大纲'}).click()
        assert.equal(await page.locator('.toc').isVisible(),false)
        assert.equal(await page.locator('.toc-trigger').getAttribute('aria-expanded'),'false')
        await page.locator('.toc-trigger').click()
        assert.ok(await page.locator('.toc.open').isVisible())
        assert.equal(await page.locator('.toc-trigger').getAttribute('aria-expanded'),'true')
        await page.locator('.toc-trigger').click()
      }
    } else {
      assert.ok(await page.locator('.toc').isVisible())
      const layout=await readerLayout()
      assert.ok(layout.reading>540 && layout.tocWidth>=190,JSON.stringify(layout))
      assert.ok(width>=1280 ? layout.centerOffset<=1 : layout.centerOffset<85,
        'Center the article when space permits and retain its width otherwise: '+JSON.stringify(layout))
      assert.ok(Math.abs(layout.tocRight-layout.pageRight)<=1,'The TOC scrollbar must sit beside the page scrollbar: '+JSON.stringify(layout))
      assert.ok(Math.abs(layout.gap-(width<=980?24:28))<=1,JSON.stringify(layout))
      assert.ok(layout.linkRight<=layout.tocRight-8 && layout.linkRight<=layout.tocLeft+Math.min(290,Math.max(190,width*.23))+1,
        'TOC text must stay in its narrow column: '+JSON.stringify(layout))
      assert.ok(layout.labelHeight<=layout.labelLineHeight*1.2 && layout.labelScrollWidth>layout.labelWidth,JSON.stringify(layout))
      assert.ok(layout.pageWidth<=layout.pageRight+1,'No horizontal page overflow: '+JSON.stringify(layout))
    }
  }
  index.documents=[{...legacyEntry,type:'essay'}]
  await page.setViewportSize({width:1680,height:850})
  await readGo('#/docs/legacy-preview');await page.reload();await page.locator('.reader .toc').waitFor()
  const normalEssay=await readerLayout()
  await page.getByRole('button',{name:'加宽'}).click()
  const wideEssay=await readerLayout()
  assert.ok(wideEssay.reading>normalEssay.reading && wideEssay.centerOffset<=1 &&
    Math.abs(wideEssay.tocRight-wideEssay.pageRight)<=1,JSON.stringify(wideEssay))
  assert.equal(await page.locator('.progress').evaluate(p=>getComputedStyle(p).top),'0px')
  await page.getByRole('button',{name:'标准宽度'}).click()
  const flatEntry=fixture('flat-outline','2026-06-02')
  const plainEntry=fixture('plain-document','2026-06-03')
  pagesDocs.set(flatEntry.path,['## 第一步','正文','## 第二步','正文'].join(String.fromCharCode(10)))
  pagesDocs.set(plainEntry.path,'只有正文，没有 Markdown 标题。')
  index.documents=[flatEntry,plainEntry]
  await readGo('#/docs/flat-outline');await page.reload();await page.locator('.reader .toc').waitFor()
  assert.equal(await page.getByRole('button',{name:'隐藏大纲'}).count(),1)
  assert.equal(await page.getByRole('button',{name:'折叠多级标题'}).count(),0)
  assert.equal(await page.locator('.toc-disclosure').count(),0)
  await page.getByRole('button',{name:'隐藏大纲'}).click()
  await page.getByRole('button',{name:'显示大纲'}).click()
  assert.ok(await page.locator('.toc').isVisible())
  await readGo('#/docs/plain-document');await page.locator('.reader.solo').waitFor()
  assert.equal(await page.locator('.reader .toc, .reader .toc-trigger').count(),0)
  pagesDocs.delete(flatEntry.path);pagesDocs.delete(plainEntry.path)
  index.documents=[{...legacyEntry,preview:undefined}]
  await readGo('#/');await page.reload();await page.locator('.feed .card').waitFor()
  assert.equal(await page.locator('.feed .card p').innerText(),'目录 《容器学习》','Old indexes must display safely')
  index.documents=[{...legacyEntry,preview:undefined,summary:('目录 '.repeat(36)+'<!-- 这是一个链接，标题为：').slice(0,120)}]
  await page.reload();await page.locator('.feed .card').waitFor()
  assert.equal(await page.locator('.feed .card p').innerText(),'目录 '.repeat(36).trimEnd()+'…')
  pagesDocs.delete(legacyEntry.path)

  // A deployed multi-year fixture also proves month results are not capped by homeRecentCount.
  index.documents=[
    ...Array.from({length:8},(_,i)=>fixture(`feb-${i}`,`2026-02-${String(i+1).padStart(2,'0')}`)),
    fixture('march','2026-03-01'),
    fixture('edited-old','2025-12-31T23:30:00-08:00','2027-01-01')
  ]
  await page.setViewportSize({width:1280,height:850})
  await page.reload();await page.locator('.feed .card').first().waitFor()
  assert.equal(await page.locator('.feed .card').count(),6,'Recent articles remain capped on the default home page')
  assert.equal(await page.locator('.feed .count').innerText(),'共 10 篇')
  assert.deepEqual(await page.locator('.archive-year').allTextContents(),['2026 年9 篇','2025 年1 篇'])
  assert.equal(await page.locator('.archive-month, .archive-panel h2').count(),0)
  await page.getByRole('link',{name:'查看 2026 年各月文档，共 9 篇'}).click()
  await page.waitForFunction(()=>location.hash==='#/?year=2026'&&document.querySelectorAll('.archive-month').length===12)
  assert.equal(await page.locator('.feed h1').innerText(),'最近写的')
  await page.getByRole('link',{name:'2026 年 02 月，8 篇文档'}).click()
  await page.waitForFunction(()=>location.hash==='#/?year=2026&month=02'&&document.querySelectorAll('.feed .card').length===8)
  assert.deepEqual(await page.locator('.feed .card h2').allTextContents(),Array.from({length:8},(_,i)=>`feb-${7-i}`))
  assert.equal(await page.locator('.feed .count').innerText(),'共 8 篇')
  await page.getByRole('link',{name:'返回年份'}).click()
  await page.waitForFunction(()=>location.hash==='#/'&&document.querySelectorAll('.archive-year').length===2)
  assert.equal(await page.locator('.feed h1').innerText(),'最近写的','Returning to years must also clear the month filter')
  await page.getByRole('link',{name:'查看 2025 年各月文档，共 1 篇'}).click()
  await page.waitForFunction(()=>location.hash==='#/?year=2025'&&document.querySelectorAll('.archive-month').length===12)
  await page.getByRole('link',{name:'2025 年 12 月，1 篇文档'}).click()
  await page.waitForFunction(()=>location.hash==='#/?year=2025&month=12'&&document.querySelectorAll('.feed .card').length===1)
  assert.deepEqual(await page.locator('.feed .card h2').allTextContents(),['edited-old'],'A later update must not move the creation-month archive')
  await page.setViewportSize({width:320,height:850});await fit()
  await readGo('#/?year=2025&month=12');await page.waitForSelector('.feed .card');await fit()
  assert.equal(await page.locator('.archive-month.is-selected').getAttribute('aria-current'),'page')
  await readGo('#/?year=1900&month=13');await page.waitForSelector('.feed .card')
  assert.equal(await page.locator('.feed h1').innerText(),'最近写的','Invalid archive links must show the normal home feed')
  assert.deepEqual(await page.locator('.archive-year').allTextContents(),['2026 年9 篇','2025 年1 篇'])

  const yearLabels=['2027','2026','2025','2023','2022','2021','2019']
  index.documents=[...yearLabels.map(year=>fixture(`archive-${year}`,`${year}-05-01`)),
    {...fixture('archive-removed','2028-01-01'),deleted:true}]
  for(const width of [1280,320]) {
    await page.setViewportSize({width,height:850})
    await readGo('#/');await page.reload();await page.locator('.archive-years').waitFor()
    assert.deepEqual(await page.locator('.archive-year span').allTextContents(),yearLabels.map(year=>`${year} 年`),
      'The newest nonempty year is first; missing and deleted years stay absent')
    const bounds=await page.locator('.archive-years').evaluate(list=>{
      const rows=[...list.querySelectorAll('.archive-year')],rect=list.getBoundingClientRect()
      return {height:list.clientHeight,scrollHeight:list.scrollHeight,first:rows[0].getBoundingClientRect().top,
        fifth:rows[4].getBoundingClientRect().bottom,sixth:rows[5].getBoundingClientRect().top,
        top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right}
    })
    assert.ok(bounds.scrollHeight>bounds.height,`Archive must scroll at ${width}px`)
    assert.ok(bounds.first>=bounds.top-.5&&bounds.fifth<=bounds.bottom+1&&bounds.sixth>=bounds.bottom-.5,
      `Exactly five complete year rows are visible at ${width}px: ${JSON.stringify(bounds)}`)
    await page.mouse.move((bounds.left+bounds.right)/2,(bounds.top+bounds.bottom)/2)
    await page.mouse.wheel(0,600)
    await page.waitForFunction(()=>document.querySelector('.archive-years')?.scrollTop>0)
    assert.ok(await page.locator('.archive-year').last().evaluate(row=>{
      const list=row.closest('.archive-years').getBoundingClientRect(),box=row.getBoundingClientRect()
      return box.top>=list.top-1&&box.bottom<=list.bottom+1
    }),`Scrolling must reach the oldest year at ${width}px`)
    await fit()
  }
  await page.getByRole('link',{name:'查看 2027 年各月文档，共 1 篇'}).click()
  await page.waitForFunction(()=>location.hash==='#/?year=2027'&&document.querySelectorAll('.archive-month').length===12)
  assert.equal(await page.locator('.archive-year').count(),0,'The selected-year view remains separate from the scrolling list')

  // A fresh context keeps the older publish/archive assertions independent of the deployed category fixture.
  const toolCategory='开发工具', writingCategory='写作', emptyCategory='空分类', newCategory='新建分类', queuedCategory='待办分类'
  const toolHash=`#/categories/${encodeURIComponent(toolCategory)}`
  const emptyCategoryHash=`#/categories/${encodeURIComponent(emptyCategory)}`
  const newCategoryHash=`#/categories/${encodeURIComponent(newCategory)}`
  const queuedCategoryHash=`#/categories/${encodeURIComponent(queuedCategory)}`
  const categoryDocs=[
    {...fixture('tool-category','2026-08-01'),title:'Git 分类示例',summary:'Git 分类正文',category:toolCategory,tags:['Git'],searchText:'Git 分类正文 git status'},
    {...fixture('writing-category','2026-08-02'),title:'写作清单',category:writingCategory,searchText:'写作清单'},
    {...fixture('uncategorized','2026-08-03'),title:'Git 未分类示例',searchText:'Git 未分类正文'},
    {...fixture('deleted-category','2026-08-04'),title:'已删除文档',category:'仅已删除',deleted:true}
  ]
  index.categories=[toolCategory,emptyCategory]
  index.documents=categoryDocs
  pagesDocs.set(categoryDocs[0].path,'## Git 分类正文\n\ngit status')
  pagesDocs.set(categoryDocs[1].path,'## 写作清单\n\n分类文档。')
  pagesDocs.set(categoryDocs[2].path,'## Git 未分类正文\n\n没有分类。')
  const categoryPage=await browser.newPage({viewport:{width:1280,height:850}})
  categoryPage.setDefaultTimeout(6500)
  categoryPage.on('pageerror',e=>errors.push(e.message))
  await categoryPage.route('**/*',serve)
  const categoryFit=async()=>assert.ok(await categoryPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),categoryPage.url())
  await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-tile').first().waitFor()
  assert.equal(await categoryPage.locator('.category-tile').first().evaluate(tile=>getComputedStyle(tile).borderRadius),'16px 11px 17px 10px / 10px 18px 12px 16px')
  assert.equal(await categoryPage.locator('.mode').innerText(),'当前为阅读模式')
  assert.equal(await categoryPage.locator('#bar nav a[href="#/categories"]').getAttribute('aria-current'),'page')
  assert.deepEqual(new Set(await categoryPage.locator('.category-entry strong').allTextContents()),new Set([toolCategory,writingCategory,emptyCategory]))
  assert.equal((await categoryPage.locator('.category-entry strong').allTextContents()).includes('仅已删除'),false,'Deleted-only categories must stay hidden')
  assert.equal(await categoryPage.locator('.category-entry[href="'+toolHash+'"] small').innerText(),'1 篇文档')
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"] small').innerText(),'0 篇文档')
  assert.equal(await categoryPage.locator('.category-form, .category-status, .category-delete, input[aria-label="请输入分类名称，点击右侧创建"]').count(),0,'Public categories are read-only')
  await categoryPage.locator('.category-entry[href="'+toolHash+'"]').click()
  await categoryPage.locator('.category-detail h1').waitFor()
  assert.equal(await categoryPage.locator('.category-detail h1').innerText(),toolCategory)
  assert.equal(await categoryPage.locator('#bar nav a[href="#/categories"]').getAttribute('aria-current'),'page')
  assert.deepEqual(await categoryPage.locator('.category-breadcrumb a').allTextContents(),['全部文档','分类'])
  assert.deepEqual(await categoryPage.locator('.category-breadcrumb a').evaluateAll(links=>links.map(a=>a.getAttribute('href'))),['#/docs','#/categories'])
  assert.equal(await categoryPage.locator('.category-detail .count').innerText(),'共 1 篇')
  assert.deepEqual(await categoryPage.locator('.category-detail .card h2').allTextContents(),['Git 分类示例'])
  assert.equal(await categoryPage.locator('.category-detail .card').getAttribute('href'),'#/docs/tool-category?category='+encodeURIComponent(toolCategory))
  assert.equal(await categoryPage.locator('.category-detail [href^="#/new"]').count(),0)
  await categoryPage.locator('.category-detail .card').click();await categoryPage.locator('.reader .byline a').waitFor()
  assert.equal(await categoryPage.getByRole('link',{name:'返回分类'}).getAttribute('href'),toolHash)
  assert.equal(await categoryPage.locator('.reading .byline a').getAttribute('href'),toolHash)
  await categoryPage.getByRole('link',{name:'返回分类'}).click()
  await categoryPage.locator('.category-detail h1').waitFor()
  await categoryPage.goto(base+emptyCategoryHash);await categoryPage.locator('.category-detail .empty').waitFor()
  assert.equal(await categoryPage.locator('.category-detail .count').innerText(),'共 0 篇')
  assert.match(await categoryPage.locator('.category-detail .empty').innerText(),/这个分类还没有文档/)
  await categoryPage.goto(base+'#/categories/不存在');await categoryPage.locator('main .empty h1').waitFor()
  assert.equal(await categoryPage.locator('.category-detail').count(),0)

  await categoryPage.goto(base+'#/docs?q=Git');await categoryPage.locator('.results .card').first().waitFor()
  assert.equal(await categoryPage.locator('.results .card').count(),2)
  assert.equal(await categoryPage.locator('.results .card').filter({hasText:'Git 分类示例'}).locator('.doc-path').innerText(),`全部文档 > ${toolCategory}`)
  assert.equal(await categoryPage.locator('.results .card').filter({hasText:'Git 未分类示例'}).locator('.doc-path').innerText(),'全部文档 > 未分类')
  assert.equal(await categoryPage.locator('.results .card[href*="?category="]').count(),0,'Search results must not invent category return context')
  await categoryPage.locator('select[aria-label="全部分类"]').selectOption(toolCategory)
  assert.equal(new URL(categoryPage.url()).hash,`#/docs?q=Git&category=${encodeURIComponent(toolCategory)}`)
  assert.deepEqual(await categoryPage.locator('.results .card h2').allTextContents(),['Git 分类示例'])
  await categoryPage.reload();await categoryPage.locator('.results .card').waitFor()
  assert.equal(await categoryPage.locator('select[aria-label="全部分类"]').inputValue(),toolCategory,'Category selection must survive a reload')
  await categoryPage.locator('select[aria-label="全部分类"]').selectOption(emptyCategory)
  await categoryPage.locator('.results .empty').waitFor()
  assert.equal(await categoryPage.locator('.results .card').count(),0,'An empty category must return no documents')
  await categoryPage.getByRole('button',{name:'清空筛选'}).click()
  assert.equal(new URL(categoryPage.url()).hash,'#/docs')
  await categoryPage.locator('select[aria-label="全部分类"]').selectOption(toolCategory)
  assert.equal(await categoryPage.locator('.results .card').count(),1)
  assert.equal(await categoryPage.locator('.results .card .doc-path').count(),0,'Unsearched cards keep their normal category label')

  await categoryPage.goto(base+'#/categories')
  await categoryPage.locator('#search-toggle').click()
  await categoryPage.locator('#modal-search').fill('Git')
  await categoryPage.locator('.search-dialog .search-hit').first().waitFor()
  assert.equal(await categoryPage.locator('.search-dialog .search-hit').count(),2)
  assert.equal(await categoryPage.locator('.search-hit').filter({hasText:'Git 分类示例'}).locator('.doc-path').innerText(),`全部文档 > ${toolCategory}`)
  assert.equal(await categoryPage.locator('.search-hit').filter({hasText:'Git 未分类示例'}).locator('.doc-path').innerText(),'全部文档 > 未分类')
  await categoryPage.locator('.search-hit').filter({hasText:'Git 分类示例'}).click()
  await categoryPage.locator('.reader').waitFor()
  assert.equal(await categoryPage.getByRole('link',{name:'返回文档'}).getAttribute('href'),'#/docs','Dialog hits must not carry category context')
  await categoryPage.locator('.search-dialog').waitFor({state:'detached'})

  for(const width of [320,390,767,768,1280]) {
    await categoryPage.setViewportSize({width,height:850})
    await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-tile').first().waitFor();await categoryFit()
    const tiles=await categoryPage.locator('.category-tile').evaluateAll(nodes=>nodes.slice(0,2).map(node=>node.getBoundingClientRect().toJSON()))
    assert.ok(width<=767?tiles[1].top>=tiles[0].bottom:Math.abs(tiles[1].top-tiles[0].top)<2,`Category grid must reflow at ${width}px: ${JSON.stringify(tiles)}`)
    assert.ok(await categoryPage.locator('#bar nav a[href="#/categories"]').isVisible())
    await categoryPage.goto(base+toolHash);await categoryPage.locator('.category-detail .card').waitFor();await categoryFit()
    assert.ok(await categoryPage.locator('.category-detail .card').isVisible())
  }

  await categoryPage.goto(authorBase+'#/settings');await categoryPage.locator('input[type=password]').waitFor()
  await categoryPage.locator('input[type=password]').fill(submitted)
  await categoryPage.getByRole('button',{name:'验证并保存',exact:true}).click()
  await categoryPage.locator('a[href="#/drafts"]').waitFor()
  await categoryPage.goto(authorBase+'#/categories');await categoryPage.locator('.category-form').waitFor()
  assert.equal(await categoryPage.locator('.category-form').getAttribute('autocomplete'),'off')
  await noNativeAutocomplete(categoryPage)
  assert.equal(await categoryPage.locator('.mode').innerText(),'当前为作者模式')
  await categoryPage.setViewportSize({width:320,height:850});await categoryFit()
  const categoryField=categoryPage.locator('input[aria-label="请输入分类名称，点击右侧创建"]')
  assert.ok(await categoryField.isVisible(),'Authors must be able to create categories on phones')
  assert.equal(await categoryField.getAttribute('placeholder'),'请输入分类名称，点击右侧创建')
  assert.equal(await categoryField.evaluate(input=>getComputedStyle(input).borderRadius),'8px 11px 7px 9px')
  for(const name of [toolCategory,writingCategory,emptyCategory]) {
    const remove=categoryPage.getByRole('button',{name:`删除分类：${name}`})
    assert.equal(await remove.count(),1,'Every author category card must offer deletion')
    assert.ok(await remove.evaluate(button=>button.closest('a')===null),'Delete must not navigate into the category')
  }
  const beforeUsedDelete=commit, beforeUsedTreeWrites=treeWrites.length
  await categoryPage.getByRole('button',{name:`删除分类：${toolCategory}`}).click()
  await categoryPage.locator('#notice').getByText('该分类下还有文档，无法删除该分类',{exact:true}).waitFor()
  assert.equal(commit,beforeUsedDelete,'Deleting a nonempty category must not contact GitHub')
  assert.equal(treeWrites.length,beforeUsedTreeWrites)
  assert.equal(await categoryPage.locator('.category-entry[href="'+toolHash+'"]').count(),1)
  await categoryField.fill(' / ');await categoryPage.getByRole('button',{name:'创建分类'}).click()
  assert.match(await categoryPage.locator('.categories-page [role="alert"]').innerText(),/不能包含/)
  await categoryField.fill(toolCategory);await categoryPage.getByRole('button',{name:'创建分类'}).click()
  assert.match(await categoryPage.locator('.categories-page [role="alert"]').innerText(),/分类已存在/)
  const beforeCategoryUploads=uploads
  await categoryField.fill(newCategory);await categoryPage.getByRole('button',{name:'创建分类'}).click()
  await categoryPage.locator('.category-tile:has(.category-entry[href="'+newCategoryHash+'"]) .category-status').waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+newCategoryHash+'"] small').innerText(),'0 篇文档')
  assert.match(await categoryPage.locator('.category-tile:has(.category-entry[href="'+newCategoryHash+'"]) .category-status').innerText(),/已写入 GitHub · 等待部署/)
  assert.equal(uploads,beforeCategoryUploads+1)
  assert.deepEqual(JSON.parse(blobs.get(currentFiles().get('categories.json')).toString()).categories,[newCategory])
  assert.equal(index.categories.includes(newCategory),false,'Creating a category must not change the deployed snapshot')
  rejectCategoryWrite=true
  await categoryField.fill(queuedCategory);await categoryPage.getByRole('button',{name:'创建分类'}).click()
  await categoryPage.locator('.category-tile:has(.category-entry[href="'+queuedCategoryHash+'"]) .category-status').waitFor()
  assert.match(await categoryPage.locator('.category-tile:has(.category-entry[href="'+queuedCategoryHash+'"]) .category-status').innerText(),/待提交 · 仅本机可见/)
  await categoryPage.reload();await categoryPage.locator('.category-tile:has(.category-entry[href="'+queuedCategoryHash+'"]) .category-status').waitFor()
  await categoryPage.locator('.category-tile:has(.category-entry[href="'+queuedCategoryHash+'"]) .category-status button').click()
  await categoryPage.waitForFunction(hash=>document.querySelector(`.category-tile:has(.category-entry[href="${hash}"]) .category-status`)?.textContent.includes('等待部署'),queuedCategoryHash)
  assert.deepEqual(new Set(JSON.parse(blobs.get(currentFiles().get('categories.json')).toString()).categories),new Set([newCategory,queuedCategory]))
  await categoryPage.goto(authorBase+newCategoryHash);await categoryPage.locator('.category-detail .empty').waitFor()
  assert.match(await categoryPage.locator('.category-notice').innerText(),/等待 Pages 部署/)
  const newFromCategory=`#/new?category=${encodeURIComponent(newCategory)}`
  assert.equal(await categoryPage.getByRole('link',{name:'记一篇'}).getAttribute('href'),newFromCategory)
  await categoryPage.getByRole('link',{name:'记一篇'}).click();await categoryPage.locator('.editor').waitFor()
  assert.match(new URL(categoryPage.url()).hash,/^#\/drafts\//,'Creating a note in a category must open a draft')
  assert.equal(await categoryPage.locator('.editor .category-field select[aria-label="分类"]').inputValue(),newCategory)
  await categoryPage.reload();await categoryPage.locator('.editor').waitFor()
  assert.equal(await categoryPage.locator('.editor .category-field select[aria-label="分类"]').inputValue(),newCategory,'Draft category selection must survive refresh')
  assert.equal(await categoryPage.locator('.editor .category-field a[href="#/categories"]').innerText(),'新建分类')
  await categoryPage.locator('.title').fill('本地分类笔记')
  await categoryPage.locator('.work textarea').fill('## 分类正文\n\n分类测试。')
  await categoryPage.locator('.editor-head .primary').click();await categoryPage.locator('.reader .byline a').waitFor()
  assert.equal(await categoryPage.locator('.reading .byline a').getAttribute('href'),newCategoryHash)
  const categoryDocPath=[...currentFiles().keys()].find(path=>path.startsWith('docs/')&&path!==docPath)
  assert.ok(categoryDocPath,'Publishing a categorized note must create a Markdown blob')
  assert.match(blobs.get(currentFiles().get(categoryDocPath)).toString(),new RegExp(`^category: ${newCategory}$`,'m'))
  await categoryPage.locator('.reading .byline a').click();await categoryPage.locator('.category-detail .card').waitFor()
  assert.equal(await categoryPage.locator('.category-detail .count').innerText(),'共 1 篇')
  await categoryPage.locator('.category-detail .card').click();await categoryPage.locator('.reader').waitFor()
  assert.equal(await categoryPage.getByRole('link',{name:'返回分类'}).getAttribute('href'),newCategoryHash)
  await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-tile').first().waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+newCategoryHash+'"]').count(),0,'Public readers must not see undeployed author-only categories')
  assert.equal(await categoryPage.locator('.category-entry[href="'+queuedCategoryHash+'"]').count(),0,'Public readers must not see undeployed queued categories')
  assert.equal(await categoryPage.locator('.category-form, .category-status').count(),0)
  index.categories=[...index.categories,newCategory,queuedCategory]
  index.documents.push({...fixture(categoryDocPath.slice(5,-3),'2026-12-28'),contentSha:currentFiles().get(categoryDocPath),title:'本地分类笔记',category:newCategory,searchText:'分类正文'})
  index.sourceCommit=commit
  await categoryPage.goto(authorBase+'#/categories');await categoryPage.locator('.category-entry[href="'+newCategoryHash+'"]').waitFor()
  assert.equal(await categoryPage.locator('.category-status').count(),0,'Deployed categories must leave the local queue')
  await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-entry[href="'+newCategoryHash+'"]').waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+queuedCategoryHash+'"]').count(),1)
  assert.equal(await categoryPage.locator('.category-entry[href="'+newCategoryHash+'"] small').innerText(),'1 篇文档')
  assert.equal(await categoryPage.locator('.category-form, .category-status, .category-delete').count(),0)

  // The deployed empty category remains public until the remote deletion is deployed.
  const remoteOnly='docs/remote-only-category.md'
  writeFixture('categories.json',JSON.stringify({categories:[toolCategory,emptyCategory,newCategory,queuedCategory]})+'\n')
  writeFixture(remoteOnly,`---\ntitle: 未部署的文档\ncategory: ${emptyCategory}\n---\n远端仍在使用此分类。`)
  await categoryPage.goto(authorBase+'#/categories');await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').waitFor()
  const emptyDelete=categoryPage.getByRole('button',{name:`删除分类：${emptyCategory}`})
  const beforeCancelDelete=commit
  let confirmation=''
  categoryPage.once('dialog',async dialog=>{confirmation=dialog.message();await dialog.dismiss()})
  await emptyDelete.click()
  assert.match(confirmation,/确定删除空分类/,'Empty-category deletion must use a native confirmation')
  assert.equal(commit,beforeCancelDelete,'Cancel must not delete the category remotely')
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),1)
  assert.equal(await categoryPage.locator('.category-removal').count(),0)
  const beforeRemoteGuard=treeWrites.length
  categoryPage.once('dialog',dialog=>dialog.accept())
  await emptyDelete.click()
  await categoryPage.locator('#notice').getByText('该分类下还有文档，无法删除该分类',{exact:true}).waitFor()
  await categoryPage.waitForFunction(name=>!document.querySelector(`[aria-label="删除分类：${name}"]`)?.disabled,emptyCategory)
  assert.equal(treeWrites.length,beforeRemoteGuard,'An undeployed remote document must block category deletion')
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),1)
  assert.equal(await categoryPage.locator('.category-removal').count(),0)
  writeFixture(remoteOnly,'---\ntitle: 未部署的文档\n---\n现在不属于任何分类。')
  const beforeEmptyDelete=commit, beforeEmptyTree=commits.get(commit).tree, beforeEmptyUploads=uploads
  categoryPage.once('dialog',dialog=>dialog.accept())
  await emptyDelete.click()
  await categoryPage.locator('.category-removal').filter({hasText:emptyCategory}).waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),0,'Authors hide a category pending removal')
  assert.match(await categoryPage.locator('.category-removal').innerText(),/已从 GitHub 删除 · 等待部署/)
  assert.equal(uploads,beforeEmptyUploads,'Deletion must commit a Git tree, not PUT Markdown')
  assert.notEqual(commit,beforeEmptyDelete)
  assert.deepEqual(JSON.parse(blobs.get(currentFiles().get('categories.json')).toString()).categories,[toolCategory,newCategory,queuedCategory])
  assert.deepEqual(treeWrites.at(-1),{base_tree:beforeEmptyTree,tree:[{path:'categories.json',mode:'100644',type:'blob',
    content:JSON.stringify({categories:[toolCategory,newCategory,queuedCategory]})+'\n'}]})
  assert.deepEqual(commitWrites.at(-1),{message:`Remove category ${emptyCategory}`,tree:commits.get(commit).tree,parents:[beforeEmptyDelete]})
  assert.deepEqual(refWrites.at(-1),{sha:commit,force:false})
  await categoryPage.reload();await categoryPage.locator('.category-removal').filter({hasText:emptyCategory}).waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),0)
  await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').waitFor()
  assert.equal(await categoryPage.locator('.category-delete, .category-removal').count(),0,'Readers cannot delete or see pending author removals')
  index.categories=index.categories.filter(name=>name!==emptyCategory)
  index.sourceCommit=commit
  await categoryPage.goto(authorBase+'#/categories');await categoryPage.locator('.category-entry[href="'+toolHash+'"]').waitFor()
  assert.equal(await categoryPage.locator('.category-removal').count(),0,'A deployed removal clears the pending UI')
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),0)
  await categoryPage.goto(base+'#/categories');await categoryPage.locator('.category-entry[href="'+toolHash+'"]').waitFor()
  assert.equal(await categoryPage.locator('.category-entry[href="'+emptyCategoryHash+'"]').count(),0)
  assert.equal(await categoryPage.locator('.category-delete').count(),0)

  // Existing uncategorized documents and the about page remain editable without choosing a category.
  const uncategorizedPath=categoryDocs[2].path
  categoryDocs[2].contentSha=writeFixture(uncategorizedPath,'---\ntitle: Git 未分类示例\ncreated: 2026-08-03\nupdated: 2026-08-03\n---\n## Git 未分类正文\n\n没有分类。')
  index.sourceCommit=commit
  await categoryPage.goto(authorBase+'#/docs/uncategorized');await categoryPage.locator('.reader').waitFor()
  await categoryPage.getByText('编辑',{exact:true}).click();await categoryPage.locator('.editor').waitFor()
  assert.equal(await categoryPage.locator('.editor .category-field select[aria-label="分类"]').inputValue(),'')
  await categoryPage.locator('.title').fill('修改旧的未分类文档')
  await categoryPage.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await categoryPage.reload();await categoryPage.locator('.editor').waitFor()
  assert.equal(await categoryPage.locator('.editor .category-field select[aria-label="分类"]').inputValue(),'')
  await categoryPage.locator('.editor-head .primary').click();await categoryPage.locator('.reader').waitFor()
  assert.equal(await categoryPage.locator('.reading h1').innerText(),'修改旧的未分类文档')
  assert.match(blobs.get(currentFiles().get(uncategorizedPath)).toString(),/修改旧的未分类文档/)
  const aboutPath='docs/about.md'
  const aboutMarkdown=(await readFile('dist/docs/about.md','utf8')).replace(/^category: 站务\n/m,'')
  assert.doesNotMatch(aboutMarkdown,/^category:/m)
  index.about={...index.about,contentSha:writeFixture(aboutPath,aboutMarkdown),category:''}
  index.sourceCommit=commit
  await categoryPage.goto(authorBase+'#/about');await categoryPage.reload();await categoryPage.locator('.reader').waitFor()
  await categoryPage.getByText('编辑此页',{exact:true}).click();await categoryPage.locator('.editor').waitFor()
  assert.equal(await categoryPage.locator('.category-field').count(),0,'About edits do not require a category')
  await categoryPage.locator('.title').fill('更新的关于页')
  await categoryPage.locator('.editor-head .primary').click();await categoryPage.locator('.reading h1').waitFor()
  assert.equal(await categoryPage.locator('.reading h1').innerText(),'更新的关于页')
  assert.match(blobs.get(currentFiles().get(aboutPath)).toString(),/更新的关于页/)
  await categoryPage.close()

  // GitHub receives an ordered manifest immediately; the public Pages index and manifest stay unchanged until deployment.
  const originalOrder=[toolCategory,writingCategory,queuedCategory]
  const previewOrder=[toolCategory,queuedCategory,writingCategory]
  const savedOrder=[queuedCategory,toolCategory,writingCategory]
  const originalManifest={categories:originalOrder,order:originalOrder,extra:{keep:'unchanged'}}
  const manifestSha=writeFixture('categories.json',JSON.stringify(originalManifest)+'\n')
  index.documents=categoryDocs.slice(0,2)
  index.categories=[...originalOrder]
  index.sourceCommit=commit
  const authorOrder=await browser.newPage({viewport:{width:1280,height:850}})
  const readerOrder=await browser.newPage({viewport:{width:1280,height:850}})
  for(const target of [authorOrder,readerOrder]) {
    target.setDefaultTimeout(6500);target.on('pageerror',e=>errors.push(e.message))
    await target.route('**/*',serve)
  }
  const assertCategoryOrder=async(target,expected)=>{
    await target.waitForFunction(names=>JSON.stringify([...document.querySelectorAll('.category-entry strong')]
      .map(node=>node.textContent))===JSON.stringify(names),expected)
    assert.deepEqual(await target.locator('.category-entry strong').allTextContents(),expected)
  }
  const filterOptions=target=>target.locator('select[aria-label="全部分类"]').evaluate(select=>
    [...select.options].slice(1).map(option=>option.value))
  await authorOrder.goto(authorBase+'#/categories');await assertCategoryOrder(authorOrder,originalOrder)
  assert.equal(await authorOrder.locator('link[rel="icon"]').evaluate(icon=>icon.href),base+'notebook.svg')
  assert.equal(await authorOrder.locator('.category-drag, .category-move, .category-order button').count(),0,
    'Unverified authors must not see reorder controls')
  await authorOrder.evaluate(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await authorOrder.reload();await authorOrder.locator('.category-move').first().waitFor()
  await assertCategoryOrder(authorOrder,originalOrder)
  assert.equal(await authorOrder.locator('.category-move').count(),6)
  assert.equal(await authorOrder.locator('.category-drag').count(),3)
  assert.equal(await authorOrder.getByRole('button',{name:`上移分类：${toolCategory}`}).isDisabled(),true)
  assert.equal(await authorOrder.getByRole('button',{name:`下移分类：${queuedCategory}`}).isDisabled(),true)
  assert.ok(await authorOrder.locator('.category-move').first().evaluate(button=>!button.closest('a')),
    'Moving a category must not follow its card link')
  // A public entry remains read-only even when a PAT is present in the same-origin session storage.
  await readerOrder.addInitScript(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await readerOrder.goto(base+'#/categories');await assertCategoryOrder(readerOrder,originalOrder)
  assert.equal(await readerOrder.locator('.category-drag, .category-move, .category-controls, .category-order button, .category-form, .category-delete').count(),0)
  assert.deepEqual(await readerOrder.evaluate(async()=> (await fetch('/notes/categories.json')).json()),originalManifest)

  const beforeOrderCommit=commit, beforeOrderUploads=uploads, beforeOrderWrites=categoryWrites.length
  const dragHandle=name=>authorOrder.getByRole('button',{name:`拖动分类：${name}；键盘可使用上移和下移`})
  const startDrag=async(name)=>{
    const box=await dragHandle(name).boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await authorOrder.mouse.move(x,y);await authorOrder.mouse.down()
    await authorOrder.mouse.move(x+12,y,{steps:3})
    assert.ok(await authorOrder.locator('.category-drop-end').isVisible())
  }
  await startDrag(queuedCategory)
  const firstTile=authorOrder.locator('.category-tile').first(),firstBox=await firstTile.boundingBox()
  await authorOrder.mouse.move(firstBox.x+firstBox.width/2,firstBox.y+firstBox.height/2,{steps:8})
  assert.ok(await firstTile.evaluate(tile=>tile.classList.contains('drop-before')),'The target shows its insertion point')
  await authorOrder.mouse.up();await assertCategoryOrder(authorOrder,savedOrder)
  assert.match(await authorOrder.locator('.category-order').innerText(),/排序待保存 · 仅本机预览/)
  assert.ok(await dragHandle(queuedCategory).evaluate(handle=>handle===document.activeElement),'Focus returns to the dragged handle')
  assert.equal(categoryWrites.length,beforeOrderWrites,'Dragging only updates the local draft')
  await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  await startDrag(queuedCategory)
  const endBox=await authorOrder.locator('.category-drop-end').boundingBox()
  await authorOrder.mouse.move(endBox.x+endBox.width/2,endBox.y+endBox.height/2,{steps:8})
  assert.ok(await authorOrder.locator('.category-drop-end').evaluate(end=>end.classList.contains('is-target')))
  await authorOrder.mouse.up();await assertCategoryOrder(authorOrder,originalOrder)
  assert.equal(await authorOrder.locator('.category-order').innerText(),'','Dropping back to baseline cancels the draft')
  await startDrag(queuedCategory)
  const cancelBox=await authorOrder.locator('.category-tile').first().boundingBox()
  await authorOrder.mouse.move(cancelBox.x+cancelBox.width/2,cancelBox.y+cancelBox.height/2,{steps:8})
  await authorOrder.keyboard.press('Escape');await authorOrder.mouse.up()
  await assertCategoryOrder(authorOrder,originalOrder)
  assert.equal(await authorOrder.locator('.category-order').innerText(),'','Escape cancels drag')
  assert.equal(commit,beforeOrderCommit)

  const touchOrder=await browser.newPage({viewport:{width:390,height:850},hasTouch:true,isMobile:true})
  touchOrder.setDefaultTimeout(6500);touchOrder.on('pageerror',e=>errors.push(e.message))
  await touchOrder.route('**/*',serve)
  await touchOrder.addInitScript(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await touchOrder.goto(authorBase+'#/categories');await assertCategoryOrder(touchOrder,originalOrder)
  const touchSource=await touchOrder.getByRole('button',{name:`拖动分类：${queuedCategory}；键盘可使用上移和下移`}).boundingBox()
  const touchTarget=await touchOrder.locator('.category-tile').first().boundingBox()
  const touch=await touchOrder.context().newCDPSession(touchOrder)
  const touchPoint=(box)=>({x:box.x+box.width/2,y:box.y+box.height/2})
  await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[touchPoint(touchSource)]})
  await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...touchPoint(touchSource),x:touchPoint(touchSource).x+12}]})
  await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[touchPoint(touchTarget)]})
  assert.ok(await touchOrder.locator('.category-tile').first().evaluate(tile=>tile.classList.contains('drop-before')))
  await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  await assertCategoryOrder(touchOrder,savedOrder)
  assert.match(await touchOrder.locator('.category-order').innerText(),/排序待保存 · 仅本机预览/)
  assert.ok(await touchOrder.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Touch drag remains within 390px')
  await touch.detach();await touchOrder.close()
  assert.equal(uploads,beforeOrderUploads,'Category pointer gestures never import Markdown')

  const moveUp=authorOrder.getByRole('button',{name:`上移分类：${queuedCategory}`})
  await moveUp.click();await assertCategoryOrder(authorOrder,previewOrder)
  assert.match(await authorOrder.locator('.category-order').innerText(),/排序待保存 · 仅本机预览/)
  assert.equal(await authorOrder.getByRole('button',{name:'保存排序'}).count(),1)
  assert.ok(await authorOrder.getByRole('button',{name:`上移分类：${queuedCategory}`}).evaluate(button=>button===document.activeElement),
    'Focus follows the moved category')
  assert.equal(await authorOrder.getByRole('button',{name:`删除分类：${toolCategory}`}).isDisabled(),true)
  assert.equal(commit,beforeOrderCommit,'Preview must not write to GitHub')
  assert.equal(categoryWrites.length,beforeOrderWrites)
  await authorOrder.reload();await assertCategoryOrder(authorOrder,previewOrder)
  assert.match(await authorOrder.locator('.category-order').innerText(),/仅本机预览/)
  await authorOrder.getByRole('button',{name:`下移分类：${queuedCategory}`}).click()
  await assertCategoryOrder(authorOrder,originalOrder)
  assert.equal(await authorOrder.locator('.category-order').innerText(),'','Returning to the original order cancels the unsaved draft')
  assert.equal(categoryWrites.length,beforeOrderWrites)
  await authorOrder.getByRole('button',{name:`上移分类：${queuedCategory}`}).click()
  await assertCategoryOrder(authorOrder,previewOrder)
  await authorOrder.getByRole('button',{name:`下移分类：${toolCategory}`}).click()
  await assertCategoryOrder(authorOrder,savedOrder)
  assert.ok(await authorOrder.getByRole('button',{name:`下移分类：${toolCategory}`}).evaluate(button=>button===document.activeElement))
  await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  await readerOrder.reload();await assertCategoryOrder(readerOrder,originalOrder)
  for(const width of [320,390]) {
    await authorOrder.setViewportSize({width,height:850})
    assert.ok(await authorOrder.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Author reorder preview overflows at ${width}px`)
    assert.ok(await authorOrder.locator('.category-controls').first().evaluate(controls=>{
      const tile=controls.closest('.category-tile').getBoundingClientRect(),box=controls.getBoundingClientRect()
      const buttons=[...controls.querySelectorAll('button')].map(button=>button.getBoundingClientRect())
      return box.left>=tile.left&&box.right<=tile.right&&buttons.every(item=>item.left>=tile.left&&item.right<=tile.right)
    }),`Author drag handle or reorder buttons escape their tile at ${width}px`)
    await readerOrder.setViewportSize({width,height:850})
    assert.ok(await readerOrder.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Public categories overflow at ${width}px`)
    assert.equal(await readerOrder.locator('.category-drag, .category-move, .category-controls').count(),0)
  }
  await authorOrder.goto(authorBase+'#/docs');await authorOrder.locator('select[aria-label="全部分类"]').waitFor()
  assert.deepEqual(await filterOptions(authorOrder),savedOrder,'Author filter follows the local preview')
  await authorOrder.locator('select[aria-label="全部分类"]').selectOption(toolCategory)
  assert.deepEqual(await authorOrder.locator('.results .card h2').allTextContents(),['Git 分类示例'])
  await authorOrder.goto(authorBase+`#/new?category=${encodeURIComponent(queuedCategory)}`)
  await authorOrder.locator('.editor .category-field select').waitFor()
  assert.deepEqual(await authorOrder.locator('.editor .category-field select').evaluate(select=>
    [...select.options].slice(1).map(option=>option.value)),savedOrder,'Editor options follow the local preview')
  assert.equal(await authorOrder.locator('.editor .category-field select').inputValue(),queuedCategory)

  await authorOrder.goto(authorBase+'#/categories');await assertCategoryOrder(authorOrder,savedOrder)
  await authorOrder.getByRole('button',{name:'保存排序'}).click()
  await authorOrder.waitForFunction(()=>document.querySelector('.category-order')?.textContent.includes('等待 Pages 部署并刷新'))
  assert.equal(categoryWrites.length,beforeOrderWrites+1,'Saving the preview must issue exactly one categories.json PUT')
  assert.equal(uploads,beforeOrderUploads+1)
  assert.notEqual(commit,beforeOrderCommit)
  assert.deepEqual(categoryWrites.at(-1),{branch:'main',sha:manifestSha,message:'Reorder categories',
    body:JSON.stringify({...originalManifest,order:savedOrder})+'\n'},
  'The single Contents PUT must condition on the previous blob SHA and preserve unrelated manifest fields')
  assert.deepEqual(JSON.parse(blobs.get(currentFiles().get('categories.json')).toString()),
    {...originalManifest,order:savedOrder})
  assert.equal(await authorOrder.locator('.category-order button').count(),0,'Saved order waits for deployment; Save cannot repeat')
  assert.equal(await authorOrder.locator('.category-move:enabled, .category-drag:enabled').count(),0,'Saved order cannot be moved again')
  await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  assert.match(await authorOrder.locator('.category-order').innerText(),/排序已写入 GitHub · 等待 Pages 部署并刷新/)
  assert.equal(await authorOrder.locator('.category-move:enabled, .category-drag:enabled, .category-order button').count(),0)
  await readerOrder.reload();await assertCategoryOrder(readerOrder,originalOrder)
  assert.deepEqual(await readerOrder.evaluate(async()=> (await fetch('/notes/categories.json')).json()),originalManifest,
    'GitHub PUT does not deploy the public Pages manifest')
  await readerOrder.goto(base+'#/docs');await readerOrder.locator('select[aria-label="全部分类"]').waitFor()
  assert.deepEqual(await filterOptions(readerOrder),originalOrder,'Public filters retain the deployed order')
  assert.equal(await readerOrder.locator('.category-drag, .category-move, .category-order button').count(),0)

  // Simulate Pages publishing the new index and manifest at the commit produced by Save.
  index.categories=[...savedOrder]
  index.sourceCommit=commit
  pagesDocs.set('categories.json',blobs.get(currentFiles().get('categories.json')).toString())
  await readerOrder.goto(base+'#/categories');await readerOrder.reload();await assertCategoryOrder(readerOrder,savedOrder)
  assert.deepEqual(await readerOrder.evaluate(async()=> (await fetch('/notes/categories.json')).json()),
    {...originalManifest,order:savedOrder})
  assert.equal(await readerOrder.locator('.category-drag, .category-move, .category-controls, .category-order button, .category-delete').count(),0)
  await readerOrder.goto(base+'#/docs');await readerOrder.locator('select[aria-label="全部分类"]').waitFor()
  assert.deepEqual(await filterOptions(readerOrder),savedOrder,'Public filter follows the deployed order')
  await readerOrder.locator('select[aria-label="全部分类"]').selectOption(writingCategory)
  assert.deepEqual(await readerOrder.locator('.results .card h2').allTextContents(),['写作清单'])
  await authorOrder.goto(authorBase+'#/categories');await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  assert.equal(await authorOrder.locator('.category-order').innerText(),'','Deployed order clears the local waiting state')
  assert.equal(await authorOrder.getByRole('button',{name:`上移分类：${toolCategory}`}).isEnabled(),true)
  assert.equal(categoryWrites.length,beforeOrderWrites+1,'Reload and deployment must not retry Save')

  // A lost tab while saving leaves a lease, not a permanent lock on the author controls.
  await authorOrder.evaluate(async ([scope,names])=>new Promise((resolve,reject)=>{
    const request=indexedDB.open(scope)
    request.onerror=()=>reject(request.error)
    request.onsuccess=()=>{
      const db=request.result,tx=db.transaction('categoryOrder','readwrite')
      tx.objectStore('categoryOrder').put({id:crypto.randomUUID(),base:names,names,
        status:'saving',started:Date.now()-46000,attempted:true},'current')
      tx.oncomplete=()=>{db.close();resolve()}
      tx.onerror=()=>reject(tx.error)
    }
  }),[tokenKey.slice(0,-4),savedOrder])
  await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  assert.match(await authorOrder.locator('.category-order').innerText(),/排序正在提交/)
  await authorOrder.getByRole('button',{name:'核对／重试'}).click()
  await authorOrder.waitForFunction(()=>document.querySelector('.category-order')?.textContent.includes('等待 Pages 部署并刷新'))
  assert.equal(categoryWrites.length,beforeOrderWrites+1,'Checking an already saved order does not issue a second PUT')
  await authorOrder.reload();await assertCategoryOrder(authorOrder,savedOrder)
  assert.equal(await authorOrder.locator('.category-order').innerText(),'','A verified saved order clears on reload')
  await authorOrder.close();await readerOrder.close()

  const pagedEntries=Array.from({length:52},(_,index)=>{
    const number=String(index+1).padStart(2,'0'), title=`分页笔记 ${number}`
    return {...fixture(`paged-${number}`,new Date(Date.UTC(2026,0,index+1)).toISOString()),title,summary:title,
      searchText:title,category:index%2===0?'甲':'乙',wordCount:index===0?999:index+1}
  })
  index.documents=pagedEntries;index.categories=['甲','乙']
  for(const entry of pagedEntries)pagesDocs.set(entry.path,`## ${entry.title}\n\n正文`)
  const listPage=await browser.newPage({viewport:{width:1280,height:850}})
  listPage.setDefaultTimeout(6500);listPage.on('pageerror',e=>errors.push(e.message))
  await listPage.route('**/*',serve)
  await listPage.goto(base+'#/docs');await listPage.locator('.results .card').first().waitFor()
  assert.equal(await listPage.locator('.documents .count').innerText(),'共 52 篇')
  assert.equal(await listPage.locator('.results .card').count(),10)
  assert.equal(await listPage.locator('.results .card h2').first().innerText(),'分页笔记 52')
  assert.match(await listPage.locator('.page-status').innerText(),/显示 1–10 篇 · 共 52 篇 · 第 1\/6 页/)
  const pagerStyle=await listPage.locator('.document-pagination').evaluate(pager=>({
    background:getComputedStyle(pager).backgroundColor,border:getComputedStyle(pager).borderTopWidth,
    padding:getComputedStyle(pager).paddingTop,first:pager.querySelector('.page-info')?.firstElementChild?.className
  }))
  assert.equal(pagerStyle.background,'rgba(0, 0, 0, 0)','Pagination has no surrounding card')
  assert.equal(pagerStyle.border,'0px');assert.equal(pagerStyle.padding,'0px')
  assert.match(pagerStyle.first,/page-status/)
  assert.equal(await listPage.locator('.page-number[aria-current=page]').innerText(),'1')
  assert.ok(await listPage.getByRole('button',{name:'上一页'}).isDisabled())
  await noNativeAutocomplete(listPage)
  for(const size of [20,30,40,50,10]) {
    await listPage.locator('.page-size select').selectOption(String(size))
    await listPage.waitForFunction(value=>document.querySelector('.page-size select')?.value===String(value),size)
    assert.equal(await listPage.locator('.results .card').count(),Math.min(size,52))
    assert.equal(await listPage.locator('.page-number[aria-current=page]').innerText(),'1')
    assert.equal(new URLSearchParams(new URL(listPage.url()).hash.split('?')[1]).get('size'),size===10?null:String(size))
  }
  await listPage.locator('.page-size select').selectOption('50')
  await listPage.waitForFunction(()=>document.querySelectorAll('.results .card').length===50)
  await listPage.getByRole('button',{name:'下一页'}).click()
  await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 2/2 页'))
  assert.deepEqual(await listPage.locator('.results .card h2').allTextContents(),['分页笔记 02','分页笔记 01'])
  assert.ok(await listPage.getByRole('button',{name:'下一页'}).isDisabled())
  await listPage.goBack();await listPage.waitForFunction(()=>document.querySelectorAll('.results .card').length===50)
  await listPage.goForward();await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 2/2 页'))
  await listPage.reload();await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 2/2 页'))
  await listPage.locator('.page-size select').selectOption('10')
  await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 1/6 页'))
  await listPage.locator('.page-jump input').fill('4');await listPage.getByRole('button',{name:'跳转'}).click()
  await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 4/6 页'))
  assert.equal(await listPage.locator('.results .card h2').first().innerText(),'分页笔记 22')
  await listPage.locator('.page-jump input').fill('99');await listPage.getByRole('button',{name:'跳转'}).click()
  assert.ok(await listPage.locator('.page-jump input').evaluate(field=>field.validity.rangeOverflow))
  assert.match(await listPage.locator('.page-status').innerText(),/第 4\/6 页/)
  await listPage.getByRole('button',{name:'第 2 页'}).click()
  await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 2/6 页'))
  assert.equal(await listPage.locator('.results .card h2').first().innerText(),'分页笔记 42')
  await listPage.goto(base+'#/docs?page=999&size=20');await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 3/3 页'))
  assert.equal(new URL(listPage.url()).hash,'#/docs?page=3&size=20')
  assert.equal(await listPage.locator('.results .card').count(),12)
  await listPage.goto(base+'#/docs?page=-5&size=13');await listPage.waitForFunction(()=>document.querySelectorAll('.results .card').length===10)
  assert.equal(new URL(listPage.url()).hash,'#/docs')
  await listPage.goto(base+'#/docs?page=3&size=20');await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 3/3 页'))
  await listPage.locator('select[aria-label="全部分类"]').selectOption('甲')
  assert.equal(await listPage.locator('.results .card').count(),20)
  assert.equal(new URLSearchParams(new URL(listPage.url()).hash.split('?')[1]).get('page'),null)
  assert.equal(new URLSearchParams(new URL(listPage.url()).hash.split('?')[1]).get('size'),'20')
  await listPage.locator('.lookup input').fill('分页笔记 01')
  assert.equal(await listPage.locator('.results .card').count(),1)
  assert.equal(await listPage.locator('.page-controls').count(),0)
  assert.equal(await listPage.locator('.page-size select').inputValue(),'20')
  await listPage.locator('.lookup input').fill('找不到')
  assert.equal(await listPage.locator('.results .card').count(),0)
  assert.equal(await listPage.locator('.page-controls').count(),0)
  assert.match(await listPage.locator('.page-status').innerText(),/共 0 篇/)
  await listPage.getByRole('button',{name:'清空筛选'}).click()
  assert.equal(new URL(listPage.url()).hash,'#/docs?size=20')
  assert.equal(await listPage.locator('.results .card').count(),20)
  await listPage.goto(base+'#/docs?page=3&size=20');await listPage.waitForFunction(()=>document.querySelector('.page-status')?.textContent.includes('第 3/3 页'))
  await listPage.locator('select[aria-label="全部分类"]').selectOption('乙')
  await listPage.locator('select[aria-label="最近更新"]').selectOption('words')
  assert.equal(await listPage.locator('.results .card h2').first().innerText(),'分页笔记 52')
  assert.equal(new URLSearchParams(new URL(listPage.url()).hash.split('?')[1]).get('page'),null)
  await listPage.locator('select[aria-label="全部分类"]').selectOption('甲')
  assert.equal(await listPage.locator('.results .card h2').first().innerText(),'分页笔记 01','Word-count sort must precede pagination')
  for(const width of [320,390,768,1280]) {
    await listPage.setViewportSize({width,height:850})
    assert.ok(await listPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Pager overflows at ${width}px`)
    const alignment=await listPage.locator('.page-info').evaluate(info=>({
      right:info.getBoundingClientRect().right,sizeRight:info.querySelector('.page-size').getBoundingClientRect().right
    }))
    assert.ok(Math.abs(alignment.right-alignment.sizeRight)<1,`Page-size setting is not right-aligned at ${width}px`)
  }
  await listPage.goto(base+'#/docs/paged-52');await listPage.locator('.article-neighbors').waitFor()
  for(const width of [320,390,768,1280]) {
    await listPage.setViewportSize({width,height:850})
    assert.ok(await listPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Article neighbors overflow at ${width}px`)
  }
  assert.equal(await listPage.locator('.article-previous').count(),0)
  assert.equal(await listPage.locator('.article-next').getAttribute('href'),'#/docs/paged-51')
  await listPage.locator('.article-next').click();await listPage.locator('.article-previous').waitFor()
  assert.equal(await listPage.locator('.article-previous strong').innerText(),'分页笔记 52')
  assert.equal(await listPage.locator('.article-next strong').innerText(),'分页笔记 50')
  const neighborStyle=await listPage.locator('.article-neighbors').evaluate(nav=>{
    const previous=nav.querySelector('.article-previous'),next=nav.querySelector('.article-next')
    return {background:getComputedStyle(previous).backgroundColor,border:getComputedStyle(next).borderTopWidth,
      icons:[previous.querySelectorAll('svg').length,next.querySelectorAll('svg').length],
      arrows:[previous,next].map(a=>({width:a.querySelector('svg').getBoundingClientRect().width,
        longShaft:Boolean(a.querySelector('svg path[d="M2 12H22"]'))})),
      gap:next.getBoundingClientRect().left-previous.getBoundingClientRect().right}
  })
  assert.equal(neighborStyle.background,'rgba(0, 0, 0, 0)','Adjacent links should be unboxed like 全部文档')
  assert.equal(neighborStyle.border,'0px')
  assert.deepEqual(neighborStyle.icons,[1,1]);assert.ok(neighborStyle.gap>0)
  assert.deepEqual(neighborStyle.arrows,[{width:24,longShaft:true},{width:24,longShaft:true}])
  for(const side of ['previous','next']) {
    const hierarchy=await listPage.locator(`.article-${side}`).evaluate(a=>{
      const label=a.querySelector('.neighbor-label'),title=a.querySelector('.neighbor-title')
      return {label:label.textContent,title:title.textContent,above:label.getBoundingClientRect().bottom<=title.getBoundingClientRect().top,
        smaller:parseFloat(getComputedStyle(label).fontSize)<parseFloat(getComputedStyle(title).fontSize),
        font:getComputedStyle(title).fontFamily,slant:getComputedStyle(title).fontStyle,fullTitle:a.title}
    })
    assert.equal(hierarchy.label,side==='previous'?'上一篇':'下一篇')
    assert.ok(hierarchy.above&&hierarchy.smaller,'Direction label sits above the larger title')
    assert.ok(hierarchy.font.includes('Kaiti SC')&&hierarchy.slant.startsWith('oblique'),'Neighbor title uses a subtly slanted serif font')
    assert.equal(hierarchy.fullTitle,hierarchy.title)
  }
  await listPage.goto(base+'#/docs/paged-01');await listPage.waitForFunction(()=>document.querySelector('.reading h1')?.textContent==='分页笔记 01')
  assert.equal(await listPage.locator('.article-next').count(),0)
  await listPage.goto(base+'#/docs/paged-51?category=%E7%94%B2');await listPage.waitForFunction(()=>document.querySelector('.reading h1')?.textContent==='分页笔记 51')
  assert.equal(await listPage.getByRole('link',{name:'返回分类'}).count(),1)
  assert.equal(await listPage.locator('.article-previous').count(),0)
  assert.equal(await listPage.locator('.article-next').getAttribute('href'),'#/docs/paged-49?category=%E7%94%B2')
  await listPage.locator('.article-next').click();await listPage.waitForFunction(()=>document.querySelector('.reading h1')?.textContent==='分页笔记 49')
  assert.equal(await listPage.getByRole('link',{name:'返回分类'}).count(),1)
  assert.equal(await listPage.locator('.article-previous').getAttribute('href'),'#/docs/paged-51?category=%E7%94%B2')
  await listPage.goto(base+'#/about');await listPage.waitForFunction(()=>document.title==='关于 · 闲散笔记')
  assert.equal(await listPage.locator('.article-neighbors').count(),0)
  await listPage.goto(authorBase+'#/docs?page=2&size=50');await listPage.waitForFunction(()=>document.querySelectorAll('.results .card').length===2)
  assert.equal(await listPage.locator('.mode').innerText(),'当前为阅读模式')
  await listPage.goto(authorBase+'#/docs/paged-52');await listPage.locator('.article-next').waitFor()
  assert.equal(await listPage.locator('.article-next').getAttribute('href'),'#/docs/paged-51')
  await listPage.close()

  const rootPaged=await browser.newPage()
  rootPaged.on('pageerror',e=>errors.push(e.message))
  await rootPaged.route('**/*',async r=>{
    const url=r.request().url(),path=pathOf(url)
    if(!url.startsWith('https://root-fixture.github.io/'))return r.abort()
    const file=path==='/'?'index.html':path.endsWith('/')?path.slice(1)+'index.html':path.slice(1)
    if(file==='index.json')return r.fulfill({json:index})
    if(pagesDocs.has(file))return r.fulfill({body:pagesDocs.get(file),contentType:types[file.split('.').at(-1)]})
    return r.fulfill({path:'dist/'+file,contentType:types[file.split('.').at(-1)]})
  })
  await rootPaged.goto('https://root-fixture.github.io/#/docs?page=2&size=50')
  await rootPaged.waitForFunction(()=>document.querySelectorAll('.results .card').length===2)
  await rootPaged.locator('.results .card').last().click();await rootPaged.locator('.article-previous').waitFor()
  assert.equal(await rootPaged.locator('.article-previous').getAttribute('href'),'#/docs/paged-02')
  assert.equal(await rootPaged.locator('.article-next').count(),0)
  const longNeighborTitle='这是一篇需要在相邻文档导航里截断显示的很长很长的笔记标题'.repeat(3)
  index.documents=[pagedEntries[1],{...pagedEntries[0],title:longNeighborTitle}]
  await rootPaged.goto('https://root-fixture.github.io/#/docs/paged-02');await rootPaged.reload();await rootPaged.locator('.article-next').waitFor()
  for(const width of [320,1280]) {
    await rootPaged.setViewportSize({width,height:850})
    const truncated=await rootPaged.locator('.article-next').evaluate(a=>{
      const title=a.querySelector('.neighbor-title'),style=getComputedStyle(title)
      return {fullTitle:a.title,text:title.textContent,ellipsis:style.textOverflow,nowrap:style.whiteSpace,
        clipped:title.scrollWidth>title.clientWidth,overflows:document.documentElement.scrollWidth>innerWidth}
    })
    assert.equal(truncated.fullTitle,longNeighborTitle);assert.equal(truncated.text,longNeighborTitle)
    assert.equal(truncated.ellipsis,'ellipsis');assert.equal(truncated.nowrap,'nowrap')
    assert.ok(truncated.clipped,`Long adjacent title is not truncated at ${width}px`)
    assert.ok(!truncated.overflows,`Long adjacent title overflows at ${width}px`)
  }
  index.documents=[pagedEntries[0]]
  await rootPaged.goto('https://root-fixture.github.io/#/docs/paged-01');await rootPaged.reload();await rootPaged.locator('.reader').waitFor()
  assert.equal(await rootPaged.locator('.article-neighbors').count(),0,'A single article has no adjacent links')
  index.documents=[]
  await rootPaged.goto('https://root-fixture.github.io/#/docs?page=7&size=20');await rootPaged.reload();await rootPaged.locator('.documents').waitFor()
  assert.equal(await rootPaged.locator('.results .card').count(),0)
  assert.equal(await rootPaged.locator('.page-controls').count(),0)
  assert.equal(await rootPaged.locator('.page-size select').inputValue(),'20')
  assert.equal(new URL(rootPaged.url()).hash,'#/docs?size=20')
  await rootPaged.close()

  const pinSource=new Map()
  const pinEntries=Array.from({length:12},(_,i)=>{
    const number=String(i+1).padStart(2,'0'),slug=`pin-${number}`,title=`置顶笔记 ${number}`
    const markdown=`---\ntitle: ${title}\ncategory: ${i%2===0?'甲':'乙'}\ntags: [置顶测试]\ncreated: 2026-01-${number}\nupdated: 2026-01-${number}\nextra: keep-${number}\n---\n正文 ${title}\n`
    const entry={...fixture(slug,`2026-01-${number}`),title,category:i%2===0?'甲':'乙',tags:['置顶测试'],
      summary:title,searchText:`正文 ${title}`,wordCount:i===11?999:i+1,contentSha:writeFixture(`docs/${slug}.md`,markdown)}
    pinSource.set(entry.path,markdown)
    return entry
  })
  const coverPath='assets/2026/pin-12/cover.svg'
  pagesDocs.set(coverPath,'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#a4b9a1"/></svg>')
  pinEntries[11].cover=coverPath;pinEntries[11].imageCount=1
  index.documents=pinEntries;index.categories=['甲','乙'];index.sourceCommit=commit
  const pinPage=await browser.newPage({viewport:{width:1280,height:850}})
  pinPage.setDefaultTimeout(6500);pinPage.on('pageerror',e=>errors.push(e.message))
  await pinPage.route('**/*',serve)
  await pinPage.goto(authorBase+'#/docs?page=2');await pinPage.locator('.documents').waitFor()
  assert.equal(await pinPage.locator('.pin-action').count(),0,'An unverified author has no pin actions')
  await pinPage.evaluate(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await pinPage.reload();await pinPage.locator('.pin-card').first().waitFor()
  assert.deepEqual(await pinPage.locator('.results .card h2').allTextContents(),['置顶笔记 02','置顶笔记 01'])
  const firstPin=pinPage.locator('.pin-card').filter({hasText:'置顶笔记 01'}).locator('.pin-action')
  assert.equal(await firstPin.getAttribute('aria-pressed'),'false')
  assert.equal(await firstPin.evaluate(button=>button.parentElement.querySelector(':scope > .card')?.tagName==='A' && !button.closest('a')),true,
    'Pin controls must sit next to, not inside, the document link')
  assert.equal(await firstPin.evaluate(button=>getComputedStyle(button).opacity),'0','Mouse actions are hidden before hover')
  await firstPin.locator('..').hover()
  await pinPage.waitForFunction(()=>getComputedStyle(document.querySelector('.pin-card:last-child .pin-action')).opacity==='1')
  const beforePinUploads=uploads
  await firstPin.click();await pinPage.waitForFunction(()=>document.querySelector('.pin-action[aria-pressed=true]'))
  assert.equal(new URL(pinPage.url()).hash,'#/docs','Pinning from page two must show the pinned result on page one')
  assert.equal(await pinPage.locator('.results .card h2').first().innerText(),'置顶笔记 01')
  assert.equal(await pinPage.locator('.pinned-note').first().innerText(),'置顶')
  assert.equal(await pinPage.locator('.pin-action[aria-pressed=true]').innerText(),'取消置顶')
  assert.ok(await pinPage.locator('.pin-action[aria-pressed=true]').evaluate(button=>button===document.activeElement),
    'Keyboard focus follows the reordered card')
  assert.equal(uploads,beforePinUploads+1)
  assert.equal(blobs.get(currentFiles().get('docs/pin-01.md')).toString().replace('pinned: true\n',''),pinSource.get('docs/pin-01.md'),
    'Pinning must preserve unknown frontmatter, original dates, and the body')
  await pinPage.reload();await pinPage.locator('.pin-action[aria-pressed=true]').waitFor()
  await pinPage.goto(authorBase+'#/docs?page=2');await pinPage.locator('.pin-card').first().waitFor()
  const secondPin=pinPage.locator('.pin-card').filter({hasText:'置顶笔记 02'}).locator('.pin-action')
  await secondPin.focus()
  await pinPage.waitForFunction(()=>getComputedStyle(document.activeElement).opacity==='1')
  await pinPage.keyboard.press('Enter')
  await pinPage.waitForFunction(()=>document.querySelector('.results .card h2')?.textContent==='置顶笔记 02')
  assert.deepEqual((await pinPage.locator('.results .card h2').allTextContents()).slice(0,2),['置顶笔记 02','置顶笔记 01'],
    'Pinned notes remain ordered by updated date')
  const removePin=pinPage.locator('.pin-card').filter({hasText:'置顶笔记 02'}).locator('.pin-action')
  await removePin.click()
  await pinPage.waitForFunction(()=>document.querySelector('.results .card h2')?.textContent==='置顶笔记 01')
  assert.ok(await pinPage.locator('.page-status').evaluate(status=>status===document.activeElement),
    'If the unpinned card leaves the current page, focus moves to the result status')
  assert.equal(blobs.get(currentFiles().get('docs/pin-02.md')).toString().replace('pinned: false\n',''),pinSource.get('docs/pin-02.md'))

  await pinPage.goto(authorBase+'#/docs?page=2');await pinPage.locator('.pin-card').first().waitFor()
  rejectPinWrite=true
  await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 03'}).locator('.pin-action').click()
  await pinPage.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('503'))
  assert.equal(await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 03'}).locator('.pin-action').getAttribute('aria-pressed'),'false')
  assert.equal(blobs.get(currentFiles().get('docs/pin-03.md')).toString(),pinSource.get('docs/pin-03.md'))
  await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 03'}).locator('.pin-action').click()
  await pinPage.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('未发布的本地草稿'))
  await pinPage.goto(authorBase+'#/drafts');await pinPage.locator('.manage .panel').waitFor()
  const pendingPin=pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 03'})
  assert.match(await pendingPin.innerText(),/等待重试/)
  await pinPage.reload();await pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 03'}).waitFor()
  await pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 03'}).getByRole('button',{name:'重新提交'}).click()
  await pinPage.waitForURL(authorBase+'#/docs/pin-03')
  assert.equal(blobs.get(currentFiles().get('docs/pin-03.md')).toString().replace('pinned: true\n',''),pinSource.get('docs/pin-03.md'),
    'Retry must use the original precise patch after reloading its draft')

  await pinPage.goto(authorBase+'#/docs?page=2');await pinPage.locator('.pin-card').first().waitFor()
  conflictPinWrite=true
  await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 04'}).locator('.pin-action').click()
  await pinPage.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('冲突'))
  assert.match(blobs.get(currentFiles().get('docs/pin-04.md')).toString(),/远端同时修改的正文/)
  assert.doesNotMatch(blobs.get(currentFiles().get('docs/pin-04.md')).toString(),/pinned: true/)
  assert.equal(await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 04'}).locator('.pin-action').getAttribute('aria-pressed'),'false')
  await pinPage.goto(authorBase+'#/drafts');await pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 04'}).waitFor()
  await pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 04'}).getByRole('link',{name:'查看进度'}).click()
  await pinPage.getByRole('button',{name:'放弃本次置顶'}).waitFor()
  assert.equal(await pinPage.getByRole('button',{name:'取消本次提交，继续写'}).count(),0,
    'A failed pin must not become an ordinary edit that discards custom YAML')
  assert.equal(await pinPage.locator('.editor fieldset').evaluate(fieldset=>fieldset.disabled),true)
  pinPage.once('dialog',dialog=>dialog.accept())
  await pinPage.getByRole('button',{name:'放弃本次置顶'}).click()
  await pinPage.waitForURL(authorBase+'#/docs')
  assert.match(blobs.get(currentFiles().get('docs/pin-04.md')).toString(),/远端同时修改的正文/)
  await pinPage.goto(authorBase+'#/drafts');await pinPage.locator('.manage').waitFor()
  assert.equal(await pinPage.locator('.manage .panel').filter({hasText:'置顶笔记 04'}).count(),0)

  const publicPins=await browser.newPage({viewport:{width:1280,height:850}})
  publicPins.setDefaultTimeout(6500);publicPins.on('pageerror',e=>errors.push(e.message))
  await publicPins.route('**/*',serve)
  await publicPins.goto(base+'#/docs');await publicPins.locator('.results .card').first().waitFor()
  assert.equal(await publicPins.locator('.results .card h2').first().innerText(),'置顶笔记 12','Readers wait for deployment')
  assert.equal(await publicPins.locator('.pin-action').count(),0)
  index.documents=pinEntries.map(entry=>({
    ...entry,contentSha:currentFiles().get(entry.path),pinned:['pin-01','pin-03'].includes(entry.slug)
  }))
  index.sourceCommit=commit
  await publicPins.reload();await publicPins.locator('.results .card').first().waitFor()
  assert.deepEqual((await publicPins.locator('.results .card h2').allTextContents()).slice(0,3),
    ['置顶笔记 03','置顶笔记 01','置顶笔记 12'])
  assert.equal(await publicPins.locator('.results .pinned-note').count(),2)
  assert.equal(await publicPins.locator('.pin-action').count(),0,'Public cards never expose a pin control')
  await publicPins.goto(base+'#/docs?category=%E7%94%B2&tag=%E7%BD%AE%E9%A1%B6%E6%B5%8B%E8%AF%95&sort=words')
  await publicPins.locator('.results .card').first().waitFor()
  assert.deepEqual((await publicPins.locator('.results .card h2').allTextContents()).slice(0,3),
    ['置顶笔记 03','置顶笔记 01','置顶笔记 11'],'Filtering and word-count sorting keep pinned results first')
  await publicPins.goto(base+'#/docs?q=%E7%BD%AE%E9%A1%B6%E7%AC%94%E8%AE%B0&page=2')
  await publicPins.locator('.results .card').first().waitFor()
  assert.deepEqual(await publicPins.locator('.results .card h2').allTextContents(),['置顶笔记 04','置顶笔记 02'],
    'Query matches are sorted before dividing results into pages')
  await publicPins.goto(base+'#/');await publicPins.locator('.feed .card').first().waitFor()
  assert.equal(await publicPins.locator('.feed .card h2').first().innerText(),'置顶笔记 03')
  await publicPins.goto(base+'#/?year=2026&month=01');await publicPins.locator('.feed .card').first().waitFor()
  assert.equal(await publicPins.locator('.feed .card h2').first().innerText(),'置顶笔记 03','Pinning does not move an archive month')
  await publicPins.goto(base+'#/docs/pin-03');await publicPins.locator('.article-next').waitFor()
  assert.equal(await publicPins.locator('.article-next').getAttribute('href'),'#/docs/pin-01')
  await publicPins.close()

  await pinPage.goto(authorBase+'#/docs');await pinPage.locator('.pin-card').first().waitFor()
  for(const width of [320,390,768,1280]) {
    await pinPage.setViewportSize({width,height:850})
    assert.ok(await pinPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Pinned cards overflow at ${width}px`)
    assert.ok(await pinPage.locator('.pin-action').first().evaluate(button=>{
      const action=button.getBoundingClientRect(),card=button.closest('.pin-card').getBoundingClientRect()
      return action.left>=card.left&&action.right<=card.right&&action.top>=card.top&&action.bottom<=card.bottom
    }),`Pin action is outside its card at ${width}px`)
  }
  assert.equal(await pinPage.locator('.pin-card').filter({hasText:'置顶笔记 12'}).locator('.cover').count(),1,
    'The card cover and pin control coexist')
  const touchPins=await browser.newPage({viewport:{width:320,height:850},hasTouch:true,isMobile:true})
  touchPins.setDefaultTimeout(6500);touchPins.on('pageerror',e=>errors.push(e.message))
  await touchPins.route('**/*',serve)
  await touchPins.goto(authorBase+'#/docs');await touchPins.locator('.documents').waitFor()
  await touchPins.evaluate(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await touchPins.reload();await touchPins.locator('.pin-action').first().waitFor()
  assert.ok(await touchPins.evaluate(()=>matchMedia('(hover:none)').matches))
  assert.equal(await touchPins.locator('.pin-action').first().evaluate(button=>getComputedStyle(button).opacity),'1')
  assert.ok(await touchPins.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Touch pin control must not overflow at 320px')
  await touchPins.locator('.pin-card').filter({hasText:'置顶笔记 01'}).locator('.pin-action').tap()
  await touchPins.waitForFunction(()=>document.querySelectorAll('.pin-action[aria-pressed=true]').length===1)
  assert.match(blobs.get(currentFiles().get('docs/pin-01.md')).toString(),/^pinned: false$/m)
  await touchPins.close();await pinPage.close()

  const edgePage=await browser.newPage({viewport:{width:1280,height:850}})
  edgePage.setDefaultTimeout(6500);edgePage.on('pageerror',e=>errors.push(e.message))
  await edgePage.route('**/*',serve)
  await edgePage.addInitScript(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  const stalePath='docs/pin-05.md',stalePages=pagesDocs.get(stalePath)
  const newerRemote=stalePages.replace('正文 置顶笔记 05','远端较新的正文 置顶笔记 05')
  const freshSha=writeFixture(stalePath,newerRemote)
  index.documents=index.documents.map(entry=>entry.path===stalePath?{...entry,contentSha:freshSha}:entry)
  index.sourceCommit=commit
  pagesDocs.set(stalePath,stalePages)
  await edgePage.goto(authorBase+'#/docs');await edgePage.locator('.pin-card').first().waitFor()
  const stalePin=edgePage.locator('.pin-card').filter({hasText:'置顶笔记 05'}).locator('.pin-action')
  await stalePin.focus();await stalePin.click()
  await edgePage.waitForFunction(()=>document.querySelector('.results .card h2')?.textContent==='置顶笔记 05')
  assert.equal(blobs.get(currentFiles().get(stalePath)).toString().replace('pinned: true\n',''),newerRemote,
    'Stale Pages Markdown must never replace the GitHub body described by the index SHA')
  index.documents=index.documents.map(entry=>entry.path===stalePath?
    {...entry,contentSha:currentFiles().get(stalePath),pinned:true}:entry.slug==='pin-01'?
    {...entry,contentSha:currentFiles().get(entry.path),pinned:false}:entry)
  const noDatePath='docs/pin-undated.md',noDateSource='---\ntitle: 没有日期的旧笔记\n---\n正文仍保留\n'
  const noDateSha=writeFixture(noDatePath,noDateSource)
  index.documents.push({...fixture('pin-undated','2026-01-13'),title:'没有日期的旧笔记',contentSha:noDateSha})
  const nestedPath='docs/old/pin-06.md',nestedSource=pinSource.get('docs/pin-06.md')
  const nestedSha=writeFixture(nestedPath,nestedSource)
  index.documents.push({...fixture('pin-06','2026-01-14'),path:nestedPath,title:'旧目录里的笔记',contentSha:nestedSha})
  index.sourceCommit=commit
  await edgePage.reload();await edgePage.locator('.documents').waitFor()
  const undated=edgePage.locator('.results .card').filter({hasText:'没有日期的旧笔记'})
  assert.equal(await undated.count(),1)
  const beforeUndated=uploads
  const undatedPin=edgePage.locator('.pin-card').filter({hasText:'没有日期的旧笔记'}).locator('.pin-action')
  await undatedPin.focus();await undatedPin.click()
  await edgePage.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('缺少有效的创建或更新时间'))
  assert.equal(uploads,beforeUndated,'Missing dates must fail before publishing or creating a retry draft')
  assert.equal(blobs.get(currentFiles().get(noDatePath)).toString(),noDateSource)
  assert.equal(await edgePage.locator('.documents').count(),1,'Missing dates must not break the document list')
  const nested=edgePage.locator('.results .card').filter({hasText:'旧目录里的笔记'})
  assert.equal(await nested.count(),1)
  assert.equal(await nested.evaluate(card=>card.parentElement?.classList.contains('pin-card')),false,
    'Unsupported nested paths must not offer a button that can pin a different flat document')
  await edgePage.goto(authorBase+'#/drafts');await edgePage.locator('.manage').waitFor()
  assert.equal(await edgePage.locator('.manage .panel').filter({hasText:'没有日期的旧笔记'}).count(),0)
  await edgePage.close()

  const openQueued=async title=>{
    const queued=page.locator('.draft-queue .panel').filter({hasText:title}).last()
    await queued.waitFor();await queued.getByRole('link',{name:'继续写'}).click()
    await page.locator('.editor').waitFor()
  }
  await page.setViewportSize({width:1280,height:850})
  await go('#/docs')
  await page.evaluate(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await page.reload();await page.locator('#import-toggle').click()
  await page.locator('.import-option').first().click()
  await page.locator('.import-dialog input[type=file]').setInputFiles({
    name:'openclaw安装指定版本.md',mimeType:'text/markdown',
    buffer:Buffer.from('---\ncategory: H1验收\n---\n<h1 id="TbcMh">安装指定版本的openclaw</h1>\n\n## 安装步骤\n正文')
  })
  await openQueued('安装指定版本的openclaw')
  await page.locator('.editor .preview .prose h1').waitFor()
  const importedBody=await page.locator('.work textarea').inputValue()
  assert.match(importedBody,/^# 安装指定版本的openclaw$/m)
  assert.doesNotMatch(importedBody,/<h1\b/i)
  assert.equal(await page.locator('.title').inputValue(),'安装指定版本的openclaw')
  assert.equal(await page.locator('.editor .category-field select').inputValue(),'H1验收')
  assert.equal(await page.locator('.preview .prose h1').getAttribute('data-outline-label'),'安装指定版本的openclaw')
  await page.reload();await page.locator('.editor .preview .prose h1').waitFor()
  assert.equal(await page.locator('.title').inputValue(),'安装指定版本的openclaw')
  await page.locator('.editor-head .primary').click();await page.locator('.reading .prose h1').waitFor()
  assert.equal(await page.locator('.reading > h1').innerText(),'安装指定版本的openclaw')
  assert.deepEqual(await page.locator('.toc .toc-label').allTextContents(),['安装指定版本的openclaw','安装步骤'])
  assert.match([...pagesDocs.values()].at(-1),/^title: 安装指定版本的openclaw$/m)

  await go('#/drafts');await page.locator('.manage').waitFor()
  const beforeLakeDrafts=await page.locator('.manage .panel').count(),beforeLakeUploads=uploads
  const openLake=async()=>{
    await go('#/docs');await page.locator('#import-toggle').click()
    await page.locator('.import-option').nth(3).click()
    assert.equal(await page.locator('.import-dialog input[type=file]').getAttribute('accept'),'.lake')
  }
  lakeImageStatus=503
  await openLake()
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'失败.lake',mimeType:'application/octet-stream',buffer:Buffer.from(lakeDocument)})
  const firstLakeError=page.locator('.import-dialog [role="alert"]').getByText(/HTTP 503/)
  await firstLakeError.waitFor()
  assert.match(await firstLakeError.innerText(),/Lake 第 1 张图片（共 1 张）导入失败：图片下载失败（HTTP 503）。/)
  assert.equal(new URL(page.url()).hash,'#/docs','Failed Lake download must keep the dialog open')
  await page.getByRole('button',{name:'关闭导入'}).click()
  await go('#/drafts');await page.locator('.manage').waitFor()
  assert.equal(await page.locator('.manage .panel').count(),beforeLakeDrafts,'Failed Lake import must not save a partial draft')
  assert.equal(uploads,beforeLakeUploads)
  lakeImageStatus=200

  const beforeTwoImageFetches=lakeFetches
  await page.route(externalLakeImageURL,r=>r.fulfill({status:503,headers:{'access-control-allow-origin':'*'}}))
  await openLake()
  const twoImageLakeDocument=`<!doctype lake><title>第二张失败</title><p>${lakeCard}</p><p>${externalLakeCard}</p>`
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'第二张失败.lake',mimeType:'application/octet-stream',buffer:Buffer.from(twoImageLakeDocument)})
  const secondLakeError=page.locator('.import-dialog [role="alert"]').getByText(/HTTP 503/)
  await secondLakeError.waitFor()
  assert.match(await secondLakeError.innerText(),/Lake 第 2 张图片（共 2 张）导入失败：图片下载失败（HTTP 503）。/)
  assert.equal(lakeFetches,beforeTwoImageFetches+1,'The first Lake image must download before the second fails')
  await page.getByRole('button',{name:'关闭导入'}).click()
  await go('#/drafts');await page.locator('.manage').waitFor()
  assert.equal(await page.locator('.manage .panel').count(),beforeLakeDrafts,'A failed second Lake image must not save a partial draft')
  assert.equal(uploads,beforeLakeUploads)
  await page.unroute(externalLakeImageURL)

  await openLake()
  await page.evaluate(url=>{
    const original=window.fetch
    window.fetch=(input,init)=>input===url ? new Promise((_resolve,reject)=>{
      window.lakeRequestStarted=true
      init.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')))
    }) : original(input,init)
    window.restoreLakeFetch=()=>{window.fetch=original}
  },lakeImageURL)
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'取消.lake',mimeType:'application/octet-stream',buffer:Buffer.from(lakeDocument)})
  await page.waitForFunction(()=>window.lakeRequestStarted===true)
  await page.getByRole('button',{name:'关闭导入'}).click()
  await page.evaluate(()=>window.restoreLakeFetch())
  await go('#/drafts');await page.locator('.manage').waitFor()
  assert.equal(await page.locator('.manage .panel').count(),beforeLakeDrafts,'Cancelled Lake download must not create a draft')

  await openLake()
  const invalidCodeLakeDocument=`<!doctype lake><title>代码块失败</title><p>${lakeCodeCard('正常代码','shell')}</p><p>${lakeCodeCard('无效代码','invalid mode')}</p>`
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'代码块失败.lake',mimeType:'application/octet-stream',buffer:Buffer.from(invalidCodeLakeDocument)})
  const codeLakeError=page.locator('.import-dialog [role="alert"]').getByText(/第 2 个代码块（共 2 个）/)
  await codeLakeError.waitFor()
  assert.match(await codeLakeError.innerText(),/Lake 第 2 个代码块（共 2 个）导入失败：Lake 代码卡片缺少有效语言或代码。/)
  await page.getByRole('button',{name:'关闭导入'}).click()
  await go('#/drafts');await page.locator('.manage').waitFor()
  assert.equal(await page.locator('.manage .panel').count(),beforeLakeDrafts,'Failed Lake code block must not create a draft')

  await openLake()
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'代码目录.lake',mimeType:'application/octet-stream',buffer:Buffer.from(lakeCodeDocument)})
  await openQueued('代码目录')
  await page.locator('.editor .preview .prose pre code').last().waitFor()
  const codeBody=await page.locator('.work textarea').inputValue()
  assert.equal((codeBody.match(/^```shell$/gm)||[]).length,10)
  assert.equal((codeBody.match(/^```$/gm)||[]).length,30)
  assert.match(codeBody,/^# 代码目录/m)
  assert.match(codeBody,/第 1 段/)
  assert.match(codeBody,/第 20 段/)
  assert.equal(await page.locator('.editor .preview .prose pre code').count(),20)
  assert.equal(await page.locator('.title').inputValue(),'代码目录')
  assert.equal(uploads,beforeLakeUploads,'Importing Lake code blocks must not publish automatically')
  await page.reload();await page.locator('.editor .preview .prose pre code').last().waitFor()
  assert.equal(await page.locator('.work textarea').inputValue(),codeBody)

  await openLake()
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'湖泊测试正文.lake',mimeType:'application/octet-stream',buffer:Buffer.from(lakeDocument)})
  await openQueued('湖泊测试笔记')
  await page.locator('.editor .preview .prose img').waitFor()
  const lakeBody=await page.locator('.work textarea').inputValue()
  assert.match(lakeBody,/^测试图片\s+!\[图片\]\(\.\.\/assets\/\d{4}\/[\w-]+\/img-[\w-]+\.png\)$/)
  assert.equal(await page.locator('.title').inputValue(),'湖泊测试笔记')
  assert.doesNotMatch(lakeBody,/cdn\.nlark\.com|<card|data:/)
  assert.equal(uploads,beforeLakeUploads,'Importing Lake must not publish automatically')
  await page.waitForFunction(()=>document.querySelector('.preview .prose img')?.naturalWidth===1)
  await page.reload();await page.locator('.editor .preview .prose img').waitFor()
  await page.waitForFunction(()=>document.querySelector('.preview .prose img')?.naturalWidth===1)
  assert.equal(await page.locator('.title').inputValue(),'湖泊测试笔记')
  assert.equal(await page.locator('.work textarea').inputValue(),lakeBody)
  await page.locator('.editor-head .primary').click()
  await page.locator('.editor .danger').getByText('请先选择分类',{exact:true}).waitFor()
  assert.equal(uploads,beforeLakeUploads,'An uncategorized Lake draft must not publish')
  await page.locator('.editor .category-field select[aria-label="分类"]').selectOption({label:'H1验收'})
  await page.locator('.editor-head .primary').click()
  await page.locator('.reading .prose img').waitFor()
  await page.waitForFunction(()=>document.querySelector('.reading .prose img')?.naturalWidth===1)
  assert.equal(await page.locator('.reading > h1').innerText(),'湖泊测试笔记')
  const lakeAsset=/!\[图片\]\(\.\.\/(assets\/\d{4}\/[\w-]+\/img-[\w-]+\.png)\)/.exec(lakeBody)?.[1]
  assert.ok(lakeAsset)
  assert.deepEqual(blobs.get(currentFiles().get(lakeAsset)),lakeImage,'Published asset must contain downloaded image bytes')
  assert.match(blobs.get(currentFiles().get('docs/'+lakeAsset.split('/')[2]+'.md')).toString(),/title: 湖泊测试笔记/)
  assert.equal(stageRefs.size,0,'Publishing should remove the temporary upload branch')
  assert.ok(lakeFetches>=2,'Both failed and successful Lake imports should reach the CDN fixture')

  const beforeExternalLakeUploads=uploads
  await openLake()
  await page.locator('.import-dialog input[type=file]').setInputFiles({name:'外站图片.lake',mimeType:'application/octet-stream',buffer:Buffer.from(externalLakeDocument)})
  await openQueued('外站图片导入')
  await page.locator('.preview .prose img').last().waitFor()
  const externalLakeBody=await page.locator('.work textarea').inputValue()
  const externalLakeAssets=[...externalLakeBody.matchAll(/!\[图片\]\(\.\.\/(assets\/\d{4}\/[\w-]+\/img-[\w-]+\.png)\)/g)].map(match=>match[1])
  assert.equal(await page.locator('.title').inputValue(),'外站图片导入')
  assert.equal(externalLakeAssets.length,2,'Card and HTML image must both become local references')
  assert.equal(externalLakeAssets[0],externalLakeAssets[1],'Repeated external URL must reuse one attachment')
  assert.ok(externalLakeBody.indexOf('第一张')<externalLakeBody.indexOf('![图片]') &&
    externalLakeBody.indexOf('![图片]')<externalLakeBody.indexOf('第二张') &&
    externalLakeBody.indexOf('第二张')<externalLakeBody.lastIndexOf('![图片]') &&
    externalLakeBody.lastIndexOf('![图片]')<externalLakeBody.indexOf('结束'))
  assert.doesNotMatch(externalLakeBody,/images\.example\.org|token=sample|<card|<img|data:/)
  assert.equal(uploads,beforeExternalLakeUploads,'Importing an external Lake image must not publish automatically')
  await page.waitForFunction(()=>[...document.querySelectorAll('.preview .prose img')].length===2 &&
    [...document.querySelectorAll('.preview .prose img')].every(img=>img.naturalWidth===1))
  await page.reload();await page.locator('.preview .prose img').last().waitFor()
  assert.equal(await page.locator('.work textarea').inputValue(),externalLakeBody)
  await page.waitForFunction(()=>[...document.querySelectorAll('.preview .prose img')].length===2 &&
    [...document.querySelectorAll('.preview .prose img')].every(img=>img.naturalWidth===1))
  await page.locator('.editor .category-field select[aria-label="分类"]').selectOption({label:'H1验收'})
  await page.locator('.editor-head .primary').click()
  await page.locator('.reading .prose img').last().waitFor()
  await page.waitForFunction(()=>[...document.querySelectorAll('.reading .prose img')].length===2 &&
    [...document.querySelectorAll('.reading .prose img')].every(img=>img.naturalWidth===1))
  assert.equal(await page.locator('.reading > h1').innerText(),'外站图片导入')
  const externalLakeAsset=externalLakeAssets[0]
  assert.deepEqual(blobs.get(currentFiles().get(externalLakeAsset)),lakeImage,'Published attachment must contain downloaded external image bytes')
  const externalLakeMarkdown=blobs.get(currentFiles().get('docs/'+externalLakeAsset.split('/')[2]+'.md')).toString()
  assert.match(externalLakeMarkdown,/^title: 外站图片导入$/m)
  assert.equal(externalLakeMarkdown.split(`![图片](../${externalLakeAsset})`).length-1,2,'Published Markdown must use both local image references')
  assert.doesNotMatch(externalLakeMarkdown,/images\.example\.org|token=sample/)
  assert.equal(externalLakeFetches,1,'Both non-Yuque HTTPS image links must share one CORS download')
  assert.equal(stageRefs.size,0,'Publishing external images should remove the temporary upload branch')

  const batchPage=await browser.newPage({viewport:{width:1280,height:850}})
  batchPage.setDefaultTimeout(6500);batchPage.on('pageerror',e=>errors.push(e.message))
  await batchPage.route('**/*',serve)
  let failBatchWrite=true
  await batchPage.route('https://api.github.com/repos/reader-fixture/notes/contents/docs/*.md',route=>{
    const request=route.request()
    if(failBatchWrite&&request.method()==='PUT'&&
      Buffer.from(request.postDataJSON().content,'base64').toString().includes('title: 批次乙')) {
      failBatchWrite=false
      return route.fulfill({status:503,contentType:'application/json',body:'{"message":"Temporary failure"}'})
    }
    return route.fallback()
  })
  await batchPage.goto(authorBase+'#/drafts');await batchPage.locator('.draft-queue').waitFor()
  assert.equal(await batchPage.getByRole('button',{name:'导入一篇'}).count(),0,'Read-only local backups cannot import')
  await batchPage.evaluate(key=>sessionStorage.setItem(key,'github_pat_fixture'),tokenKey)
  await batchPage.reload();await batchPage.getByRole('button',{name:'导入一篇'}).waitFor()
  const batchCard=name=>batchPage.locator('.draft-queue .panel').filter({hasText:name})
  const importBatch=async(index,name,source,title)=>{
    await batchPage.getByRole('button',{name:'导入一篇'}).click()
    await batchPage.locator('.import-option').nth(index).click()
    await batchPage.locator('.import-dialog input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer:Buffer.from(source)})
    await batchCard(title).waitFor();await batchPage.locator('.import-dialog').waitFor({state:'detached'})
    assert.equal(new URL(batchPage.url()).hash,'#/drafts','Repeated imports must stay in the pending queue')
  }
  await importBatch(0,'批次甲.md','---\ntitle: 批次甲\ncategory: 甲\ntags: [旧标签, "Node.js 开发"]\n---\n第一篇','批次甲')
  await importBatch(1,'批次乙.txt','第二篇','批次乙')
  await importBatch(3,'批次丙.lake','<!doctype lake><title>批次丙</title><p>第三篇</p>','批次丙')
  await batchPage.reload();await batchPage.locator('.draft-queue .panel').first().waitFor()
  assert.equal(await batchPage.locator('.draft-queue .panel').count(),3,'All three imported drafts persist locally')
  assert.equal(await batchCard('批次甲').locator('select').inputValue(),'甲','Markdown category must be retained')
  assert.equal(await batchCard('批次甲').getByRole('textbox',{name:'标签 · 批次甲'}).inputValue(),
    '旧标签，"Node.js 开发"','Imported Markdown tags should be prefilled on its pending card')
  const secondTags=batchCard('批次乙').getByRole('textbox',{name:'标签 · 批次乙'})
  await secondTags.fill('Git "C++ 教程" Git')
  await batchCard('批次乙').getByText('标签尚未保存，请先保存再发布。').waitFor()
  assert.equal(await batchPage.getByRole('button',{name:'提交发布待上传 3 篇'}).isDisabled(),true,
    'Unsaved tag edits must block batch publication')
  assert.equal(await batchPage.getByRole('button',{name:'导入一篇'}).isDisabled(),true,
    'Unsaved tag edits must block another import')
  const beforeTagWrites=uploads
  await batchCard('批次乙').getByRole('button',{name:'发布',exact:true}).click()
  await batchPage.locator('#notice').getByText('请先保存待上传文档的标签。').waitFor()
  assert.equal(uploads,beforeTagWrites,'Unsaved tags must block single publication without remote writes')
  await batchCard('批次乙').getByRole('button',{name:'保存标签 · 批次乙'}).click()
  await batchCard('批次乙').getByText('标签已保存到本地').waitFor()
  assert.equal(await secondTags.inputValue(),'Git，"C++ 教程"','Saved tags must be normalized and deduplicated')
  await batchPage.setViewportSize({width:320,height:720})
  assert.ok(await batchPage.locator('.draft-tags').first().evaluate(node=>node.getBoundingClientRect().right<=innerWidth),
    'Pending tag controls must fit a narrow viewport')
  await batchPage.setViewportSize({width:1280,height:850})
  await batchPage.reload();await batchCard('批次乙').waitFor()
  assert.equal(await batchCard('批次乙').getByRole('textbox',{name:'标签 · 批次乙'}).inputValue(),
    'Git，"C++ 教程"','Saved tags must persist after refresh')
  await batchPage.goto(authorBase+'#/new');await batchPage.locator('.editor').waitFor()
  await batchPage.locator('.title').fill('普通本地草稿')
  await batchPage.locator('.editor-head small.muted').getByText('已保存到本地 · 刚刚').waitFor()
  await batchPage.goto(authorBase+'#/drafts');await batchPage.locator('.draft-queue .panel').first().waitFor()
  assert.equal(await batchPage.locator('.draft-queue .panel').count(),3,'Ordinary drafts must not enter the import queue')
  assert.equal(await batchPage.locator('.draft-others .panel').filter({hasText:'普通本地草稿'}).count(),1)
  const beforeBatchWrites=uploads
  await batchPage.getByRole('button',{name:'提交发布待上传 3 篇'}).click()
  await batchPage.locator('.draft-queue [role="alert"]').getByText(/批次乙：请先选择有效分类/).waitFor()
  assert.equal(uploads,beforeBatchWrites,'A missing category in any imported draft must block the entire batch')
  await batchCard('批次乙').locator('select').selectOption('甲')
  await batchCard('批次乙').getByText('分类已保存到本地').waitFor()
  await batchCard('批次丙').locator('select').selectOption('甲')
  await batchCard('批次丙').getByText('分类已保存到本地').waitFor()
  await batchCard('批次甲').getByRole('textbox',{name:'标签 · 批次甲'}).fill('旧标签 "Node.js 开发" 补充')
  await batchCard('批次甲').getByRole('button',{name:'保存标签 · 批次甲'}).click()
  await batchCard('批次甲').getByText('标签已保存到本地').waitFor()
  batchPage.once('dialog',dialog=>dialog.accept())
  await batchPage.getByRole('button',{name:'提交发布待上传 3 篇'}).click()
  await batchPage.locator('.draft-queue [role="alert"]').getByText(/批次乙 发布失败.*503/).waitFor()
  assert.equal(uploads,beforeBatchWrites+1,'The earliest import publishes first even after its tags were edited last')
  const firstPublished=[...pagesDocs.values()].find(text=>text.includes('title: 批次甲'))
  assert.ok(firstPublished,'First imported article should have been written')
  assert.match(firstPublished.split('---')[1],/旧标签/)
  assert.match(firstPublished.split('---')[1],/Node\.js 开发/)
  assert.match(firstPublished.split('---')[1],/补充/)
  assert.equal(await batchPage.locator('.draft-queue .panel').count(),1,'Unstarted articles remain pending')
  assert.equal(await batchPage.locator('.draft-others .panel').filter({hasText:'批次乙'}).count(),1,
    'Failed publication moves to individual recovery rather than another batch')
  await batchPage.reload();await batchPage.locator('.draft-queue .panel').first().waitFor()
  assert.equal(await batchPage.locator('.draft-queue .panel').count(),1,'Refresh does not retry or duplicate successes')
  await batchPage.locator('.draft-others .panel').filter({hasText:'批次乙'}).getByRole('button',{name:'重新提交'}).click()
  await batchPage.locator('.reader').waitFor()
  const secondPublished=[...pagesDocs.values()].find(text=>text.includes('title: 批次乙'))
  assert.ok(secondPublished,'Retried article should have been written')
  assert.match(secondPublished.split('---')[1],/Git/)
  assert.match(secondPublished.split('---')[1],/C\+\+ 教程/)
  await batchPage.goto(authorBase+'#/drafts');await batchPage.locator('.draft-queue .panel').first().waitFor()
  batchPage.once('dialog',dialog=>dialog.accept())
  await batchPage.getByRole('button',{name:'提交发布待上传 1 篇'}).click()
  await batchPage.locator('.draft-queue [role="status"]').getByText(/本次已发布 1 篇/).waitFor()
  assert.equal(await batchPage.locator('.draft-queue .panel').count(),0)
  assert.equal(uploads,beforeBatchWrites+3,'Each imported article must be written once')
  const thirdPublished=[...pagesDocs.values()].find(text=>text.includes('title: 批次丙'))
  assert.ok(thirdPublished,'Untagged Lake import should also publish')
  assert.match(thirdPublished.split('---')[1],/^tags: \[\]$/m,'Tags remain optional on imported articles')
  assert.equal(await batchPage.locator('.draft-others .panel').filter({hasText:'普通本地草稿'}).count(),1)

  await importBatch(0,'批次版本冲突.md','---\ntitle: 批次版本冲突\ncategory: 甲\n---\n内容','批次版本冲突')
  const stale=await batchCard('批次版本冲突').getByRole('link',{name:'继续写'}).getAttribute('href')
  await batchPage.evaluate(async id=>{
    const db=await new Promise((resolve,reject)=>{
      const request=indexedDB.open('notes:reader-fixture/notes:main')
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
    })
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('drafts','readwrite')
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)
      const request=tx.objectStore('drafts').get(id)
      request.onsuccess=()=>{
        const draft=request.result;draft.saved++
        tx.objectStore('drafts').put(draft,id)
      }
      request.onerror=()=>reject(request.error)
    })
    db.close()
  },stale.split('/').at(-1))
  const beforeStale=uploads
  const staleTags=batchCard('批次版本冲突').getByRole('textbox',{name:'标签 · 批次版本冲突'})
  await staleTags.fill('尚未保存的标签')
  await batchCard('批次版本冲突').getByRole('button',{name:'保存标签 · 批次版本冲突'}).click()
  await batchCard('批次版本冲突').getByRole('status').getByText(/草稿已在别处修改.*请复制输入的标签后刷新核对/).waitFor()
  assert.equal(await staleTags.inputValue(),'尚未保存的标签','Conflicting saves must retain typed tag text')
  assert.equal(uploads,beforeStale,'Tag save conflicts must not write remotely')
  assert.equal(await batchPage.getByRole('button',{name:'提交发布待上传 1 篇'}).isDisabled(),true)
  await staleTags.fill('')
  batchPage.once('dialog',dialog=>dialog.accept())
  await batchPage.getByRole('button',{name:'提交发布待上传 1 篇'}).click()
  await batchPage.locator('.draft-queue [role="alert"]').getByText(/已在别处修改/).waitFor()
  assert.equal(uploads,beforeStale,'A stale queue snapshot must not publish')
  await batchPage.reload();await batchCard('批次版本冲突').waitFor()
  batchPage.once('dialog',dialog=>dialog.accept())
  await batchPage.getByRole('button',{name:'提交发布待上传 1 篇'}).click()
  await batchPage.locator('.draft-queue [role="status"]').getByText(/本次已发布 1 篇/).waitFor()
  assert.equal(uploads,beforeStale+1,'Reloading the current draft permits a safe retry')
  await batchPage.close()

  assert.deepEqual(errors,[])
  console.log('OK: subpath, navigation, 320–1280px, settings, IndexedDB, category-required publishing, local imports including Yuque and external Lake images and H1 normalization, monthly archive, category creation/deletion, search breadcrumbs, pagination, adjacent articles, pin/unpin, retry and conflict, edit, trash/restore, paste/compress, lightbox, previews, heading TOC, read-only fallback')
} catch(error) {
  console.error('Browser test failed:',error)
  if(!page.isClosed()) {
    try {console.error(page.url(),await page.locator('body').textContent(),errors)}
    catch {console.error(page.url(),errors)}
  } else console.error(errors)
  throw error
}
finally {await browser.close()}
