# Contributing to agent-memory

Contributions are welcome! Please keep changes small, zero-dependency, and cross-platform (Linux, macOS, Windows).

## Development

Prerequisites: **Node.js >= 20** and **git**.

```sh
git clone https://github.com/plaah/agent-memory.git
cd agent-memory
npm ci
npm run build
npm test
```

## Before Opening a Pull Request

1. **Zero runtime dependencies:** Do not add runtime `dependencies` to `package.json`. Use Node built-ins only.
2. **Rebuild `dist/`:** `dist/` is committed so `npx github:plaah/agent-memory#v<ver>` works without a build step. Always verify it is in sync:
   ```sh
   npm run verify-dist
   npm test
   ```
3. **Cross-platform:** Keep paths, hooks, and file locking safe for POSIX and Windows (`ubuntu-latest` and `windows-latest` both run in CI).
4. **Pull Requests:** `main` is protected. Open a PR from a feature branch and ensure both CI matrix checks pass.
