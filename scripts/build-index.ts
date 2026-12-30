import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeEntry } from '../site/shared/documents'
import { orderedCategories, parseCategoryManifest, parseCategoryOrder } from '../site/shared/categories'
import type { Snapshot } from '../site/types'

const output = process.argv.includes('--dev') ? '.dev-public' : 'dist'
const { aboutPath } = JSON.parse(readFileSync('site.config.json', 'utf8'))
const snapshot: Snapshot = {
  version: 1,
  sourceCommit: process.env.BUILD_SOURCE_COMMIT || process.env.GITHUB_SHA || '',
  generatedAt: new Date().toISOString(),
  documents: [], trash: []
}

function indexDirectory(directory: string) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directory}/${item.name}`
    if (item.isDirectory()) indexDirectory(path)
    if (!item.isFile() || !item.name.endsWith('.md')) continue
    const bytes = readFileSync(path)
    // Hash the original bytes, including any BOM or CRLF, exactly as Git does.
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    const entry = makeEntry(path, bytes.toString('utf8'), sha)
    if (!Number.isFinite(Date.parse(entry.created))) entry.created = statSync(path).mtime.toISOString()
    if (!Number.isFinite(Date.parse(entry.updated))) entry.updated = entry.created
    if (path === aboutPath) snapshot.about = entry
    else if (path.startsWith('trash/')) snapshot.trash!.push(entry)
    else snapshot.documents.push(entry)
  }
}

if (existsSync('docs')) indexDirectory('docs')
if (existsSync('trash')) indexDirectory('trash')
const manifest = existsSync('categories.json') ? JSON.parse(readFileSync('categories.json', 'utf8')) : { categories: [] }
const explicit = parseCategoryManifest(manifest)
snapshot.categories = orderedCategories(parseCategoryOrder(manifest), explicit,
  snapshot.documents.filter(entry => !entry.deleted).map(entry => entry.category))
snapshot.documents.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated) || a.path.localeCompare(b.path))
snapshot.trash!.sort((a, b) => a.path.localeCompare(b.path))
mkdirSync(output, { recursive: true })
for (const dir of ['docs', 'trash', 'assets']) {
  if (existsSync(dir)) cpSync(dir, join(output, dir), { recursive: true })
}
writeFileSync(join(output, 'index.json'), JSON.stringify(snapshot) + '\n')
