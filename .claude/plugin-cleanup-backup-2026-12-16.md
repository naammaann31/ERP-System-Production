# Plugin cleanup — original configuration backup (2026-12-16)

This file records the exact plugin-enablement state **before** the 2026-12-16 plugin cleanup, so the change below can be reversed exactly.

## Original state (before this change)

- No project-scope plugin override existed anywhere in this repository. Neither `.claude/settings.json` (checked in) nor `.claude/settings.local.json` (did not exist) contained an `enabledPlugins` key.
- All of the plugins below were enabled purely via **user-scope** sync (recorded in `~/.claude.json`'s `pluginUsage`, outside this repo, unaffected by this change), each with `usageCount: 0` and an identical seed timestamp (`lastUsedAt: 1790108359580`), confirming they were synced/enabled in a batch and never actually invoked since:

  - `brand-voice@synced`
  - `canva@synced`
  - `adobe-for-creativity@synced`
  - `searchfit-seo@synced`
  - `engineering@synced`
  - `human-resources@synced`
  - `brightdata-plugin@synced`
  - `apollo@synced`
  - `design@synced`
  - `slack-by-salesforce@synced`
  - `productivity@synced`
  - `marketing@synced`
  - `figma@synced`
  - `cowork-plugin-management@synced`
  - `postiz@synced`

- **Not included in this cleanup** (left enabled, exactly as before): `sales@synced` (usageCount 1 — genuinely used once), `ui-ux-pro-max@synced` (usageCount 0 but a different, non-batch-seeded timestamp — usage cannot be established confidently either way, so left enabled per the "if in doubt, leave enabled" rule), and all `@builtin` plugins (`agents-md`, `telemetry`, `cc-plugin-plugin-authoring`, `cc-plugin-privacy`, `cc-plugin-verbs`) — built-ins are never touched by this kind of cleanup.

## Change applied

A new file, `.claude/settings.local.json` (project-local scope, not checked into git, not global/user scope), sets `enabledPlugins` to `false` for exactly the 15 plugins listed above. This is scoped to this project only and does not touch `~/.claude/settings.json` or any global/user-level setting.

## How to revert

Delete `.claude/settings.local.json`, or remove the specific `"<name>@synced": false` entries from its `enabledPlugins` object. Either restores the original state described above exactly — the plugins remain installed/synced at the user level the whole time; this change only turned off their *use in this project*.
