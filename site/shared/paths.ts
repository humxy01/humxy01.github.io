const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
export const documentPath = /^docs\/[a-z0-9_-]+\.md$/
export const archivePath = new RegExp(`^trash/([a-z0-9_-]+)--(${uuid})\\.md$`)

export function originalPath(path: string): string | null {
  const slug = archivePath.exec(path)?.[1]
  return slug ? `docs/${slug}.md` : null
}

export function archiveFor(path: string, id: string): string {
  if (!documentPath.test(path) || !new RegExp(`^${uuid}$`).test(id)) throw new Error('无效的回收站路径')
  return `trash/${path.slice(5, -3)}--${id}.md`
}

export function movePaths(source: string, target: string, aboutPath: string): boolean {
  return source !== aboutPath && target !== aboutPath && (
    (documentPath.test(source) && originalPath(target) === source) ||
    (archivePath.test(source) && originalPath(source) === target)
  )
}
