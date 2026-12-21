import changelog from '../CHANGELOG.md?raw'
import { newer } from '../shared/versions.ts'

/**
 * What's new in each release (CHANGELOG.md, built into the page): for Settings, and to pick out an update's notes,
 * which come as the whole changelog of the version it's to (.github/workflows/release.yml).
 */
export interface Release {
  /** Undefined for what's not released yet. */
  version?: string
  date?: string
  /** Its notes, as Markdown. */
  notes: string
}

/** The releases in a changelog, newest first, each from its `## 1.2.3 — 2026-12-21` (or `## Unreleased`) on. */
export function releases(text = changelog): Release[] {
  return text
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [heading, ...rest] = section.split('\n')
      const m = heading.match(/^(\d+\.\d+\.\d+)(?:\s+—\s+(\S+))?/)
      return { version: m?.[1], date: m?.[2], notes: rest.join('\n').trim() }
    })
    .filter((r) => r.notes)
}

/** The releases in `text` later than `version`, for what an update to the newest brings. */
export function since(text: string, version: string): Release[] {
  return releases(text).filter((r) => r.version && newer(r.version, version))
}
