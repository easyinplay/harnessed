// src/cli/lib/extract-user-overrides.ts — v3.6.0 Phase 3 Wave 2
// (P0b 上半 CLI integration).
//
// Loads workflows/judgments/user-overrides.yaml (sister Wave 1 schema) and
// extracts matched trigger gate refs from the user task description.
// Consumed by src/cli/run.ts:
//   const overrides = await loadUserOverrides(packageRoot)
//   const matched = extractMatchedTriggers(task, overrides)
//   if (matched.length > 0) gateContext.user_overrides = matched
//
// Strategic commands require a direct request; other overrides retain their
// case-insensitive substring match. Matching entries contribute a deduped
// union of their trigger refs.
//
// Fail-soft per ADR 0029: missing yaml / parse error / schema invalid → empty
// array (extract returns []). CLI emits no stderr — silent no-op preserves
// existing behavior for users who don't use override keywords.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Value } from '@sinclair/typebox/value'
import { parse as parseYaml } from 'yaml'
import { UserOverridesFile, type UserOverridesFileT } from '../../workflow/schema/judgment.js'

export interface UserOverrideEntry {
  id: string
  keywords: string[]
  triggers: string[]
}

/** Load + validate workflows/judgments/user-overrides.yaml. Fail-soft per
 *  ADR 0029: any error (missing file / parse fail / schema reject) → []. */
export async function loadUserOverrides(packageRoot: string): Promise<UserOverrideEntry[]> {
  const yamlPath = resolve(packageRoot, 'workflows', 'judgments', 'user-overrides.yaml')
  let raw: string
  try {
    raw = await readFile(yamlPath, 'utf8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch {
    return []
  }
  if (!Value.Check(UserOverridesFile, parsed)) {
    return []
  }
  const valid = parsed as UserOverridesFileT
  return valid.overrides.map((o) => ({
    id: o.id,
    keywords: [...o.keywords],
    triggers: [...o.triggers],
  }))
}

const STRATEGIC_OVERRIDE_IDS = new Set(['strategic-office-hours', 'strategic-plan-ceo-review'])
const REQUEST_VERB =
  /^(?:(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:first\s+)?(?:run|invoke|use|call)\s+|请?\s*先?\s*(?:运行|调用|执行|跑)\s*)/u
const COMMAND_TARGET = /^`?\/?([a-z][a-z0-9-]*)`?(?=$|[\s,，、]|和|及|然后|再)/u
const NEXT_TARGET = /^\s*[,，]?\s*(?:and\s+(?:then\s+)?|then\s+|以及|和|及|、|然后|再)\s*/u

/** Recognize a direct slash invocation or an imperative at the start of a
 *  sentence, plus command targets joined to that request. Do not search prose
 *  for command names (links, examples, or references are not consent). */
function requestedStrategyCommands(text: string): Set<string> {
  const commands = new Set<string>()
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/^[ \t]*>[^\r\n]*/gm, '')
  for (const sentence of prose.split(/[。！？；!?;\r\n]|\.(?=\s|$)/u)) {
    let target = sentence.trimStart()
    const verb = REQUEST_VERB.exec(target)
    if (verb) target = target.slice(verb[0].length)
    else if (!target.startsWith('/')) continue

    let command = COMMAND_TARGET.exec(target)
    while (command) {
      if (command[1]) commands.add(command[1])
      const rest = target.slice(command[0].length)
      const next = NEXT_TARGET.exec(rest)
      if (next) {
        target = rest.slice(next[0].length).replace(REQUEST_VERB, '')
      } else {
        const comma = /^\s*[,，]\s*/u.exec(rest)
        if (!comma) break
        const clause = rest.slice(comma[0].length)
        const nextVerb = REQUEST_VERB.exec(clause)
        if (!nextVerb) break
        target = clause.slice(nextVerb[0].length)
      }
      command = COMMAND_TARGET.exec(target)
    }
  }
  return commands
}

/** Return the deduped union of trigger refs from matching override entries. */
export function extractMatchedTriggers(userText: string, overrides: UserOverrideEntry[]): string[] {
  if (!userText || overrides.length === 0) return []
  const haystack = userText.toLowerCase()
  const requestedCommands = requestedStrategyCommands(haystack)
  const matched = new Set<string>()
  for (const entry of overrides) {
    const matches = STRATEGIC_OVERRIDE_IDS.has(entry.id)
      ? entry.keywords.some((keyword) => requestedCommands.has(keyword.toLowerCase()))
      : entry.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))
    if (matches) {
      for (const trigger of entry.triggers) matched.add(trigger)
    }
  }
  return [...matched]
}
