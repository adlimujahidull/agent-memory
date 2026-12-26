# Memory index

- [Release signing env](release-signing-env.md) — how the keystore and signing env vars are wired; what must never be committed. Read when: touching `build.gradle` signing config or CI release builds.
- [Android 15 cold-start crash](android15-cold-start-crash.md) — root cause and fix for the v2.4.1 crash; keep this file current while the patch is unshipped. Read when: working on the cold-start path or triaging crash reports.
- [PR conventions](pr-conventions.md) — team rules: small PRs, changelog entry required, no Friday merges. Read when: opening or reviewing a PR.
- [Emulator flakiness](emulator-flakiness.md) — the 2 skipped tests are a known flaky emulator, not product bugs. Read when: test counts look off.
