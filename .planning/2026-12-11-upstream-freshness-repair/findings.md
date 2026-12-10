# Findings

## Freshness gate contract

`node scripts/check-upstream-freshness.mjs` fails when a third-party manifest's `spec.upstream_health.last_check` is more than 90 days old. The gate is not asking for the newest version by default; it asks for a human to re-verify the row and record what was actually observed. Its own remediation text says:

- cc-plugin-marketplace: the marketplace manifest's published plugin version, not the repository git tag.
- npm: `npm view <pkg> version` / official registry metadata.
- git: `gh api repos/<r>/tags` or the HEAD sha.

## Rows failing in CI 48586258975

13 rows were 91 days old on 2026-12-10 UTC:

- manifests/optional/chrome-devtools-mcp.yaml — record `1.9.0`
- manifests/optional/codegraph.yaml — record `1.6.0`
- manifests/optional/ecc.yaml — record `2.2.1`
- manifests/skill-packs/design-taste-frontend.yaml — record `main-ccbc1563`
- manifests/skill-packs/gsd.yaml — record `1.13.0`
- manifests/skill-packs/mattpocock-skills.yaml — record `main-3cca18b3`
- manifests/skill-packs/planning-with-files.yaml — record `3.17.2`
- manifests/skill-packs/ui-ux-pro-max.yaml — record `2.13.0`
- manifests/tools/ctx7.yaml — record `0.5.11`
- manifests/tools/exa-mcp.yaml — record `3.4.1`
- manifests/tools/playwright-test.yaml — record `1.5.25`
- manifests/tools/superpowers.yaml — record `6.3.0`
- manifests/tools/tavily-mcp.yaml — record `0.2.22`

## Evidence: npm registry (verified 2026-12-10T16:43:43Z / 16:43:57Z UTC)

Verified by two independent methods: `npm view <pkg> version` and direct registry `dist-tags` lookup. No UNKNOWNs.

| pkg | Current latest | Previous record | Match? |
|---|---|---|---|
| chrome-devtools-mcp | 1.16.0 | 1.9.0 | record stale (publish 2026-12-09) |
| @colbymchenry/codegraph | 1.6.7 | 1.6.0 | record stale (2026-11-30) |
| @opengsd/gsd-core | 1.24.0 | 1.13.0 | record stale (2026-11-29) |
| ctx7 | 0.13.3 | 0.5.11 | record stale (2026-12-09) |
| exa-mcp-server | 3.5.1 | 3.4.1 | record stale (2026-11-19) |
| tavily-mcp | 0.2.22 | 0.2.22 | match (publish 2026-08-05) |

Commands: `npm view <pkg> version` per package, and `curl https://registry.npmjs.org/<encoded> | jq '."dist-tags".latest + " " + .time[latest]'` as authoritative cross-check.

Note: `chrome-devtools-mcp` install range `^1.6.0`, `exa-mcp-server` `^3.2.0`, and `tavily-mcp` `^0.2.0` all cover the current latest — so an install per the current manifest would pull the latest version, not the recorded one.

## Evidence: plugin marketplaces (verified 2026-12-10T16:43:39Z – 16:43:57Z UTC)

Verified by fetching the raw `.claude-plugin/marketplace.json` from GitHub (`gh api repos/<owner>/<repo>/contents/.claude-plugin/marketplace.json`). No UNKNOWNs.

| Marketplace | Plugin | Marketplace manifest version | Previous record | Match? |
|---|---|---|---|---|
| affaan-m/ECC | ecc | 2.2.3 | 2.2.1 | record stale |
| OthmanAdi/planning-with-files | planning-with-files | 3.31.0 | 3.17.2 | record stale |
| nextlevelbuilder/ui-ux-pro-max-skill | ui-ux-pro-max | 2.15.0 | 2.13.0 | record stale |
| obra/superpowers-marketplace | superpowers | 7.0.2 | 6.3.0 | record stale |

Per-item evidence:

1. **ecc** — `plugins[0].version: "2.2.3"` in the marketplace manifest at `https://github.com/affaan-m/ECC/blob/main/.claude-plugin/marketplace.json`.
2. **planning-with-files** — `plugins[0].version: "3.31.0"` in the manifest at `https://github.com/OthmanAdi/planning-with-files/blob/main/.claude-plugin/marketplace.json`.
3. **ui-ux-pro-max** — `plugins[0].version: "2.15.0"` in the manifest at `https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude-plugin/marketplace.json`; the top-level `metadata.version` is also `2.15.0`.
4. **superpowers** — `plugins[].version: "7.0.2"` in the manifest at `https://github.com/obra/superpowers-marketplace/blob/main/.claude-plugin/marketplace.json` (top-level `metadata.version` is `1.0.13`, which is the marketplace itself, not the plugin).

## Evidence: git/npx skill rows

Pending — the third worker failed early (hook interception) and has not reported. Re-verify manually:

- Leonxlnx/taste-skill — record `main-ccbc1563`
- mattpocock/skills — record `main-3cca18b3`
- microsoft/playwright-cli — record `1.5.25` (possibly a release tag)

## Decision inputs

- All npm and marketplace rows have verified current versions above.
- For rows where install ranges are satisfied by latest (npm `^` ranges), the question is whether `last_known_good_version` should record the observed latest version. Per the gate contract, we record "what you actually observed" — i.e., the current upstream version at check time. This means updating `last_known_good_version` to the verified value when it has drifted, or keeping it when it still matches.
- Git rows still need evidence before any edit.
