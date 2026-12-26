# NOW — current state

- v2.4.1 (Android 15 cold-start crash fix) is merged but NOT shipped to Play; check rollout state before touching the cold-start path. See android15-cold-start-crash.md.
- PR #483 (currency rounding) open — reviewer asked for a changelog entry; blocked on product sign-off.
- Keystore rotation scheduled for November; release-signing-env.md is current as of 2026-10-05 and must be updated when the rotation lands.
- Test suite: 214 passing, 2 skipped (known flaky emulator — see emulator-flakiness.md).
