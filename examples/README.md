# Examples — a healthy memory home

This is what your memory home looks like after a few sessions on a real
project. In practice it lives at
`~/.agent-memory/projects/<slug>/memory/` (slug of the project cwd), not in
this repo.

- `MEMORY.md` — the index: one line per topic, with "Read when:" triggers.
- `NOW.md` — the current-state digest (max ~35 lines, no changelog entries).
- `release-signing-env.md` — one topic file, following the frontmatter
  standard (the other topics referenced by the index look the same).

A healthy home: every index line points at a file that exists on disk, every
topic file has valid frontmatter with a fresh `metadata.modified` date, and
NOW.md reflects what is active *right now*.
