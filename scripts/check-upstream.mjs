#!/usr/bin/env node
/**
 * Looks for new releases and security advisories of the original project, and opens one
 * issue in this repo when there are any that this fork doesn't have and no issue names yet.
 * It only reads the original project. Run weekly by .github/workflows/upstream-check.yml.
 *
 *   node scripts/check-upstream.mjs            needs GITHUB_REPOSITORY and GITHUB_TOKEN
 *   node scripts/check-upstream.mjs --dry-run  prints the issue and opens nothing
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ORIGINAL = 'builderz-labs/mission-control'
const LABEL = 'upstream'

const parts = (version) => /(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number) ?? null

/** Whether version `a` is newer than `b`. One that can't be read counts as newer, so nothing is missed. */
export function isNewer(a, b) {
  const [x, y] = [parts(a), parts(b)]
  if (!x || !y) return true
  const at = x.findIndex((number, i) => number !== y[i])
  return at >= 0 && x[at] > y[at]
}

/** The issue to open, or null. `known` is the text of the issues opened before. */
export function plan({ version, releases, advisories, known }) {
  const open = (id) => !known.some((text) => text.includes(`\`${id}\``))
  const newReleases = releases.filter((r) => !r.draft && !r.prerelease && isNewer(r.tag_name, version) && open(r.tag_name))
  const newAdvisories = advisories.filter((advisory) => {
    const fixes = (advisory.vulnerabilities ?? []).map((v) => v.patched_versions)
    // Without a fixed version, someone has to look.
    return open(advisory.ghsa_id) && (fixes.length === 0 || fixes.some((fix) => isNewer(fix, version)))
  })
  if (newReleases.length + newAdvisories.length === 0) return null

  const urgent = newAdvisories.length > 0
  const list = (title, items) => (items.length === 0 ? [] : [`**${title}**`, ...items, ''])
  return {
    title: urgent
      ? `Original project: ${newAdvisories.length} new security ${newAdvisories.length === 1 ? 'advisory' : 'advisories'} to merge`
      : `Original project: merge ${newReleases[0].tag_name}`,
    labels: [LABEL, urgent ? 'priority:high' : 'priority:mid', 'effort:mid', 'area:infra', ...(urgent ? ['area:security'] : [])],
    body: [
      `This fork is on ${version}. The original project has something newer.`,
      '',
      ...list('Security advisories', newAdvisories.map((a) => {
        const fixed = (a.vulnerabilities ?? []).map((v) => v.patched_versions).filter(Boolean).join(', ')
        return `- \`${a.ghsa_id}\` (${a.severity ?? 'severity not given'}), ${fixed ? `fixed in ${fixed}` : 'no fixed version named'}: https://github.com/${ORIGINAL}/security/advisories/${a.ghsa_id}`
      })),
      ...list('Releases', newReleases.map((r) => `- \`${r.tag_name}\`: https://github.com/${ORIGINAL}/releases/tag/${r.tag_name}`)),
      '**To do**',
      `- [ ] Merge it${urgent ? ' now: security fixes come first' : ' within a week'}`,
      '- [ ] Run the full checks',
      '- [ ] Update the dashboard on each computer',
    ].join('\n'),
  }
}

async function github(path, init = {}) {
  const token = process.env.GITHUB_TOKEN
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`)
  return response.json()
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
  const [releases, advisories, issues] = await Promise.all([
    github(`/repos/${ORIGINAL}/releases?per_page=30`),
    github(`/repos/${ORIGINAL}/security-advisories?per_page=100`),
    github(`/repos/${repo}/issues?labels=${LABEL}&state=all&per_page=100`),
  ])
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const issue = plan({ version, releases, advisories, known: issues.map((i) => i.body ?? '') })
  if (!issue) return console.log(`Nothing new. This fork is on ${version}.`)
  if (process.argv.includes('--dry-run')) return console.log(`${issue.title}\n${issue.labels.join(', ')}\n\n${issue.body}`)
  const made = await github(`/repos/${repo}/issues`, { method: 'POST', body: JSON.stringify(issue) })
  console.log(`Opened ${made.html_url}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
