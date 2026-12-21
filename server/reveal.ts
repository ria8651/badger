import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import { BadRequest, badRequest } from './errors.ts'

/** How long a file manager's launcher has to fail before it counts as having opened: some stay until it's closed. */
const SETTLE_MS = 3000

/** How this OS shows a folder, or a file picked out in its folder. */
function command(path: string, folder: boolean): [string, string[]] {
  // A folder with an extension may be a bundle, like Foo.app, which `open` would launch, so it's picked out instead.
  if (process.platform === 'darwin') return ['open', folder && !extname(path) ? [path] : ['-R', path]]
  // Apart, so a path with a space is quoted on its own: Explorer misreads `"/select,C:\a b"` and opens Documents.
  if (process.platform === 'win32') return ['explorer.exe', folder ? [path] : ['/select,', path]]
  // There's no common way to pick a file out elsewhere, so its folder opens.
  return ['xdg-open', [folder ? path : dirname(path)]]
}

/** Shows a folder or file in this machine's file manager: Finder, Explorer, or whatever opens folders. */
export async function reveal(path: string): Promise<void> {
  const info = await stat(path).catch(badRequest)
  const [cmd, args] = command(path, info.isDirectory())
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    const settled = setTimeout(resolve, SETTLE_MS)
    child.once('error', (err) => (clearTimeout(settled), reject(new BadRequest(`Couldn't run ${cmd}: ${err.message}`))))
    child.once('exit', (code) => {
      clearTimeout(settled)
      // Explorer exits 1 even when it's opened.
      if (code && process.platform !== 'win32') reject(new BadRequest(`${cmd} couldn't open it (exit code ${code})`))
      else resolve()
    })
    child.unref()
  })
}
