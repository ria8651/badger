---
name: release-notes
description: Write CHANGELOG.md's notes for the next release from the commits since the last one, and name the section for its version, ready for the Release workflow. Use when asked to prepare a release, write release notes, or update the changelog.
---

# Release notes

CHANGELOG.md is what users read: the GitHub release's notes, the page's "What's new" in Settings, and what an update
shows before Badger restarts into it. The Release workflow (.github/workflows/release.yml) releases the version its
top section is named for, so this is the step before running it.

## Steps

1. Find what's changed: `git describe --tags --abbrev=0` for the last release, then
   `git log --reverse --no-merges --format='%h %s%n%b' <tag>..HEAD`. Read a commit's diff when its message doesn't
   make clear what a user would notice.
2. Keep what's already under `## Unreleased` (written as changes were made), and add what's missing. Leave out what
   users never see: CI, refactors, tests, dev scripts, docs only for contributors. Fold a feature and its follow-up
   fixes into one line.
3. Sort the lines under `### New`, `### Improved` and `### Fixed`, leaving out any that are empty. The biggest goes
   first in each.
4. Pick the version. A release with something new is a minor (0.5.0 → 0.6.0). Fixes and small improvements alone are a
   patch (0.5.0 → 0.5.1). Then rename `## Unreleased` to `## <version> — <today, YYYY-MM-DD>`.
5. Show the user the section, and change it as they say. Commit it as "Write the notes for <version>" once they're
   happy, then tell them to run the Release workflow (`gh workflow run release.yml`).

## Style

Match the sections already in CHANGELOG.md:

- Write for someone using Badger, not working on it. Say what they can do now, or what's better, not how the code
  changed: "Long chats open quickly", not "Render transcript per compaction".
- One line per change, in plain sentences. Put a feature's name in bold first when it's something new to find
  (`- **Find in a chat** with ⌘F, …`). Don't bold improvements or fixes.
- Say "you". Name the place it shows up (Settings, the sidebar, the app's menu) and the platform if it's only one
  (macOS, Linux, Safari).
- Don't wrap a line partway: GitHub shows a release's line breaks as written.

## As you go

Notes can also be added under `## Unreleased` with a change, when it's one users will notice. Create that section
at the top if it isn't there. Then this skill only has to check what's there, and name it.
