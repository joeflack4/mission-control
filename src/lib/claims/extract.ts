/**
 * Finds statements like "I merged PR #12" in an agent's final messages.
 *
 * This is plain pattern matching, on purpose: it's cheap, repeatable and can be
 * tested. It would rather miss a claim than invent one, so a sentence only counts
 * when it names the exact thing (a pull request, issue, commit, page or file) and
 * says it happened, with no "not", "once", "will" or question around it.
 */

export type ClaimKind =
  | 'pr_merged'
  | 'pr_opened'
  | 'checks_passed'
  | 'issue_closed'
  | 'issue_opened'
  | 'commit_pushed'
  | 'page_live'
  | 'file_written'

export interface ClaimTarget {
  /** owner/name, or null when the sentence doesn't say which repo. */
  repo?: string | null
  number?: number
  sha?: string
  url?: string
  path?: string
}

export interface ExtractedClaim {
  kind: ClaimKind
  target: ClaimTarget
  /** The sentence the claim came from. */
  sentence: string
}

const REPO = '[A-Za-z0-9][A-Za-z0-9-]*\\/[A-Za-z0-9._-]+'

/** Words that make a statement a plan, a condition, a denial or a quote of a rule. */
const UNSURE = /\b(?:not|never|no|nothing|none|neither|nor|without|cannot|once|when|whenever|if|unless|until|before|will|would|should|could|can|may|might|must|shall|want|let me|ready to|needs?|waiting|pending|still|next|plan(?:s|ned)?|please|tell me|says?|said|expects?|supposed|trying|tried|failed|fails|almost|except)\b|n['’]t\b|['’]ll\b/i

const MAX_SENTENCE = 240

function toSentences(markdown: string): string[] {
  const plain = markdown
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    // Keep the address of web links, and the file name of local ones.
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)[^)]*\)/g, '$1 <$2>')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__/g, '')
  return plain
    .split('\n')
    .map(line => line.replace(/^\s*(?:[-*+]|\d+[.)]|#+|>)\s+/, '').trim())
    .flatMap(line => line.split(/(?<=[.!?])\s+(?=["'`<(\[#]?[A-Z0-9])/))
    .map(sentence => sentence.trim())
    .filter(Boolean)
}

/** The sentence as people should see it, without code marks and link addresses. */
function readable(sentence: string): string {
  const text = sentence.replace(/(\S)\s*<https?:\/\/[^>\s]+>/g, '$1').replace(/`/g, '')
  return text.length > MAX_SENTENCE ? `${text.slice(0, MAX_SENTENCE - 1)}…` : text
}

function toClauses(sentence: string): string[] {
  return sentence.split(/;\s+|\s+[—–]\s+|,?\s+but\s+|,\s+(?:and|so|then|which|while)\s+|:\s+(?=[A-Za-z])/i).filter(Boolean)
}

/** "#64, #65 and 66" -> [64, 65, 66] */
function numbersAfter(clause: string, label: RegExp): number[] {
  const numbers: number[] = []
  const list = new RegExp(`${label.source}\\s+((?:#?\\d{1,6})(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*&\\s*)#?\\d{1,6}\\b)*)`, 'gi')
  for (const match of clause.matchAll(list)) {
    for (const n of match[1].matchAll(/\d+/g)) numbers.push(Number(n[0]))
  }
  return numbers
}

function githubRefs(clause: string, type: 'pull' | 'issues'): ClaimTarget[] {
  const refs = new Map<string, ClaimTarget>()
  const add = (repo: string | null, number: number) => {
    // A number that also appears with its repo is the same thing said twice.
    if (repo === null && [...refs.values()].some(ref => ref.number === number)) return
    refs.set(`${repo}#${number}`, { repo, number })
  }
  for (const m of clause.matchAll(new RegExp(`https://github\\.com/(${REPO})/(pull|issues)/(\\d+)`, 'g'))) {
    if (m[2] === type) add(m[1], Number(m[3]))
  }
  const says = type === 'pull' ? /\b(?:PRs?|pull requests?|merged)\b/i : /\bissues?\b/i
  const otherType = type === 'pull' ? 'issues' : 'pull'
  if (says.test(clause)) {
    for (const m of clause.matchAll(new RegExp(`(?<![\\w/])(${REPO})#(\\d+)`, 'g'))) {
      if (!clause.includes(`${m[1]}/${otherType}/${m[2]}`)) add(m[1], Number(m[2]))
    }
  }
  const label = type === 'pull' ? /\b(?:PRs?|pull requests?)/ : /\bissues?/
  for (const n of numbersAfter(clause, label)) add(null, n)
  return [...refs.values()]
}

function commitRefs(clause: string): ClaimTarget[] {
  const refs = new Map<string, ClaimTarget>()
  for (const m of clause.matchAll(new RegExp(`https://github\\.com/(${REPO})/commit/([0-9a-f]{7,40})`, 'g'))) {
    refs.set(m[2].slice(0, 7), { repo: m[1], sha: m[2] })
  }
  for (const m of clause.matchAll(/(?:`|\bcommits?\s+`?|\bas\s+`?|\()([0-9a-f]{7,40})\b(?![-.\w])/g)) {
    // Real hashes nearly always mix letters and digits; plain numbers and words don't.
    if (!/\d/.test(m[1]) || !/[a-f]/.test(m[1])) continue
    const key = m[1].slice(0, 7)
    if (!refs.has(key)) refs.set(key, { repo: null, sha: m[1] })
  }
  return [...refs.values()]
}

function pageRefs(clause: string): ClaimTarget[] {
  const urls = new Set<string>()
  for (const m of clause.matchAll(/https:\/\/[^\s<>()"'`\]]+/g)) {
    const text = m[0].replace(/[.,;:!?*]+$/, '')
    try {
      const url = new URL(text)
      // Addresses with a query or sign-in part can carry secrets or trigger actions.
      if (url.search || url.username || url.password) continue
      if (/(?:^|\.)(?:github\.com|githubusercontent\.com)$/.test(url.hostname)) continue
      url.hash = ''
      urls.add(url.toString())
    } catch {
      continue
    }
  }
  return [...urls].map(url => ({ url }))
}

function fileRefs(clause: string): ClaimTarget[] {
  const paths = new Set<string>()
  for (const m of clause.matchAll(/`([^`\n]+)`/g)) {
    const path = m[1].trim()
    if (/[*?<>|{}$\\]|\s{2}|:\/\//.test(path) || path.startsWith('-') || path.startsWith('/api/')) continue
    const absolute = /^(?:~\/|\/(?:Users|home|private|tmp|var|opt)\/)[^:]+$/.test(path)
    const relative = /^[\w.@-]+(?:\/[\w.@ -]+)+\.[a-z0-9]{1,5}$/i.test(path)
    if (absolute || relative) paths.add(path)
  }
  return [...paths].map(path => ({ path }))
}

interface Rule {
  kind: ClaimKind
  says: RegExp
  refs: (clause: string) => ClaimTarget[]
}

const pulls = (clause: string) => githubRefs(clause, 'pull')
const issues = (clause: string) => githubRefs(clause, 'issues')

const RULES: Rule[] = [
  // "has main merged in" is about updating a branch, not merging the pull request.
  { kind: 'pr_merged', says: /\bmerged\b(?!\s+(?:in\b(?!to)|main\b|`main`|from\b))/i, refs: pulls },
  { kind: 'pr_opened', says: /\b(?:opened|raised)\b|\bcreated\s+(?:an?\s+|the\s+)?(?:new\s+|draft\s+)?(?:PR|pull request)\b|\bis\s+(?:open|up)\b/i, refs: pulls },
  { kind: 'checks_passed', says: /\b(?:checks|CI)\b[^,]*\b(?:pass|passed|passing|green)\b/i, refs: pulls },
  { kind: 'issue_closed', says: /\bclosed\b/i, refs: issues },
  { kind: 'issue_opened', says: /\b(?:opened|filed|created)\b/i, refs: issues },
  { kind: 'commit_pushed', says: /\bpushed\b/i, refs: commitRefs },
  { kind: 'page_live', says: /\b(?:live|deployed|published)\b/i, refs: pageRefs },
  { kind: 'file_written', says: /\b(?:wrote|written\s+to|saved|created)\b/i, refs: fileRefs },
]

export function targetKey(kind: ClaimKind, target: ClaimTarget): string {
  const what = target.sha?.slice(0, 7) ?? target.number ?? target.url ?? target.path
  return `${kind}|${(target.repo ?? '').toLowerCase()}|${what}`
}

/** Claims in one message, at most one per kind and target. */
export function extractClaims(message: string): ExtractedClaim[] {
  const claims = new Map<string, ExtractedClaim>()
  for (const sentence of toSentences(message)) {
    if (sentence.endsWith('?')) continue
    for (const clause of toClauses(sentence)) {
      if (UNSURE.test(clause.replace(/https?:\/\/\S+|`[^`]*`/g, ' '))) continue
      for (const rule of RULES) {
        if (!rule.says.test(clause.replace(/https?:\/\/\S+|`[^`]*`/g, ' ')) && !rule.says.test(clause.replace(/https?:\/\/\S+/g, ' '))) continue
        for (const target of rule.refs(clause)) {
          const key = targetKey(rule.kind, target)
          if (!claims.has(key)) {
            claims.set(key, {
              kind: rule.kind,
              target,
              sentence: readable(sentence),
            })
          }
        }
      }
    }
  }
  return [...claims.values()]
}
