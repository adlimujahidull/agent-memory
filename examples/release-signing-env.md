---
name: release-signing-env
description: "How the release keystore and signing env vars are wired for acme-mobile-android; what must never be committed."
tags:
  - type/reference
  - area/android
metadata:
  node_type: memory
  type: reference
  modified: 2026-10-05
---

# Release signing env

Signing is configured in `app/build.gradle` via env vars read from
`~/.acme/secrets.properties` (git-ignored; template at
`scripts/secrets.properties.example`). CI injects the same vars from the
CI secrets `ACME_KEYSTORE_BASE64` / `ACME_KEY_PASSWORD` —
names only are recorded here, never values.

Gotchas:

- `secrets.properties` is loaded in a `gradle.properties`-style loop; a
  trailing newline after the last var is required or the last var silently
  drops.
- Debug builds sign with the shared debug key; a release build without the
  env vars fails at `validateSigningRelease` with a message that does not
  mention the missing var — check `secrets.properties` first.
- Never commit the keystore or the passwords; the repo has a pre-commit hook
  that blocks `.jks` files, but not pasted passwords in patches.

Keystore rotation is scheduled for November; when it lands, update this file
and NOW.md.
