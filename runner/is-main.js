import { existsSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"

// Node resolves symlinks for the main module but not for argv[1]. Older
// Node 22 releases lack import.meta.main; argv[1] can also be data under -e.
export function isMain(meta) {
  if (meta.main !== undefined) return meta.main
  const script = process.argv[1]
  return Boolean(script && existsSync(script) && meta.url === pathToFileURL(realpathSync(script)).href)
}
