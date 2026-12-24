#!/usr/bin/env node
/**
 * Write a made-up Claude Code home for demos, screenshots and manual testing.
 *
 * It has invented skills for the cost-per-skill view (one under an old and a new name)
 * and one scheduled task.
 *
 *   node scripts/demo/make-claude-home.mjs <outDir> [--variant b] [--projects] [--bulk <responses>]
 *   MC_CLAUDE_HOME=<outDir> pnpm dev
 *
 * Everything in it is invented, including the `demo-lab` repos that some replies claim
 * work on (for the Claims page): some of those claims are meant to be false, and checking
 * them needs a fake `gh` command, since none of the repos exist. Timestamps and file mtimes are relative to now, so
 * "running" sessions turn idle a few minutes after generating: run it again to refresh.
 * <outDir> must be new, empty, or an earlier output of this script.
 *
 * --variant b writes a second made-up computer: other IDs, projects, titles and sizes,
 * so that two demo homes can be added together (for testing sync).
 * --projects adds stand-ins for the project-needs skill and for Claude, whose answers are invented
 * too (for the Agent Tasks page): start the app with MC_CLAUDE_BIN=<outDir>/demo-claude.mjs.
 * --bulk adds one long session with that many small responses, to fill several batches.
 */

import fs from 'node:fs'
import path from 'node:path'

const MARKER = '.mc-demo-home'
const OPUS = 'claude-opus-5-6'
const SONNET = 'claude-sonnet-5-6'
const HAIKU = 'claude-haiku-5-5'
const MINUTE = 60_000
const NOW = Date.now()

const args = process.argv.slice(2)
const option = (name) => {
  const at = args.indexOf(name)
  return at < 0 ? null : args.splice(at, 2)[1]
}
const variant = option('--variant')
const bulk = Number(option('--bulk') ?? 0)
const SECOND = variant === 'b'
const projectsAt = args.indexOf('--projects')
if (projectsAt >= 0) args.splice(projectsAt, 1)
const out = args[0]
if (!out) {
  console.error('usage: node scripts/demo/make-claude-home.mjs <outDir> [--variant b] [--projects] [--bulk <responses>]')
  process.exit(1)
}
const home = path.resolve(out)
if (fs.existsSync(home) && fs.readdirSync(home).length > 0 && !fs.existsSync(path.join(home, MARKER))) {
  console.error(`refusing to write into ${home}: it is not empty and not a demo home`)
  process.exit(1)
}
fs.mkdirSync(home, { recursive: true })
fs.writeFileSync(path.join(home, MARKER), 'Made-up Claude home written by scripts/demo/make-claude-home.mjs\n')
fs.rmSync(path.join(home, 'projects'), { recursive: true, force: true })

const PREFIXES = ['3f9a1c2e', '7b04d8aa', 'c51e9f30', '9d27b6c4', 'e8a3015f', '52cc7d19', 'a6f0e482', '1b8d3c76']
const uuid = (n) => `${PREFIXES[n - 1]}-0000-4000-${SECOND ? 'b' : '8'}000-${String(n).padStart(12, '0')}`
/** The second computer works on other things, with a bit more context each time. */
const OTHER_NAMES = {
  'recipe-box': 'garden-planner',
  'trail-notes': 'tide-tables',
  'plant-pal': 'choir-book',
  'budget-garden': 'seed-ledger',
  'chess-club': 'quiz-night',
  'bike-log': 'swim-log',
  'Weekly meal planner': 'Planting calendar',
  'Offline map tiles': 'Tide chart cache',
  'CSV import cleanup': 'Ledger import cleanup',
  'Recipe search plurals': 'Plant search spelling',
  'Recipe search: full-text spike': 'Plant search: ranking spike',
  'Swiss pairings': 'Quiz round order',
  'Distance units bug': 'Pool length bug',
}
const renamed = (value) => (SECOND ? OTHER_NAMES[value] ?? value : value)
const scale = SECOND ? 1.4 : 1
let counter = 0
const nextId = (prefix) => `${prefix}_demo${SECOND ? 'b' : ''}${String(++counter).padStart(6, '0')}`

/** One transcript being written. `at` arguments are minutes before now. */
function transcript({ sessionId, project, branch, agentId }) {
  const cwd = `/Users/demo/projects/${renamed(project)}`
  const lines = []
  let lastAt = 0
  let skill = null
  const push = (at, entry) => {
    lastAt = at
    lines.push({
      parentUuid: lines.at(-1)?.uuid ?? null,
      isSidechain: Boolean(agentId),
      ...(agentId ? { agentId } : {}),
      userType: 'external',
      cwd,
      sessionId,
      gitBranch: branch,
      uuid: nextId('line'),
      timestamp: new Date(NOW - at * MINUTE).toISOString(),
      ...entry,
    })
  }

  /** One API response: a line per content block, each repeating the response's id and usage. */
  const respond = (at, { model, blocks, context, output, stop = 'end_turn' }) => {
    const id = nextId('msg')
    context = Math.round(context * scale)
    const written = Math.round(context * 0.06)
    const usage = {
      input_tokens: 40 + (counter % 30),
      output_tokens: output,
      cache_read_input_tokens: context - written,
      cache_creation_input_tokens: written,
      cache_creation: { ephemeral_5m_input_tokens: written, ephemeral_1h_input_tokens: 0 },
    }
    for (const block of blocks) {
      push(at, { type: 'assistant', ...(skill ? { attributionSkill: skill } : {}), message: { id, type: 'message', role: 'assistant', model, content: [block], stop_reason: stop, usage } })
    }
  }
  const thinking = { type: 'thinking', thinking: '' }
  const text = (t) => ({ type: 'text', text: t })
  const tool = (name, input) => ({ type: 'tool_use', id: nextId('toolu'), name, input })

  return {
    lines,
    lastAt: () => lastAt,
    /** The skill Claude Code records on the responses that follow. Null for none. */
    skill(name) {
      skill = name
    },
    /** A sub-agent loads a skill itself; its later responses count toward it. */
    loadSkill(at, model, context, name) {
      const call = tool('Skill', { skill: name })
      respond(at, { model, context, output: 200, stop: 'tool_use', blocks: [call] })
      push(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'ok' }] } })
    },
    user(at, content) {
      push(at, { type: 'user', message: { role: 'user', content } })
    },
    /** The assistant runs a tool and gets its result. */
    work(at, model, context, output, say = 'Looking at the code.') {
      const call = tool('Bash', { command: 'pnpm test' })
      respond(at, { model, context, output, stop: 'tool_use', blocks: [thinking, text(say), call] })
      push(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'ok' }] } })
    },
    reply(at, model, context, output, say) {
      respond(at, { model, context, output, blocks: [thinking, text(say)] })
    },
    ask(at, model, context, output, question, options) {
      const call = tool('AskUserQuestion', { questions: [{ question, options: options.map((label) => ({ label })) }] })
      respond(at, { model, context, output, stop: 'tool_use', blocks: [thinking, call] })
    },
    spawn(at, model, context, child, description, agentType) {
      const call = tool('Agent', { description, subagent_type: agentType })
      respond(at, { model, context, output: 600, stop: 'tool_use', blocks: [text(`Delegating: ${description}.`), call] })
      push(at, {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'started' }] },
        toolUseResult: { status: 'async_launched', agentId: child, description },
      })
    },
  }
}

function writeFile(file, body, at) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  const time = new Date(NOW - at * MINUTE)
  fs.utimesSync(file, time, time)
}

const jsonl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
const projectDir = (project) => path.join(home, 'projects', `-Users-demo-projects-${renamed(project)}`)

function save({ n, project, branch = 'main', title, main, agents = [] }) {
  const sessionId = uuid(n)
  const dir = projectDir(project)
  writeFile(path.join(dir, `${sessionId}.jsonl`), jsonl(main.lines), main.lastAt())
  if (title) writeFile(path.join(dir, sessionId, 'custom-title.json'), JSON.stringify({ customTitle: renamed(title) }), main.lastAt())
  for (const a of agents) {
    const base = path.join(dir, sessionId, 'subagents', `agent-${a.id}`)
    writeFile(`${base}.jsonl`, jsonl(a.t.lines), a.t.lastAt())
    const meta = { agentType: a.type, description: a.description, spawnDepth: a.depth ?? 1, model: a.model, ...(a.finished ? { finished: true } : {}) }
    writeFile(`${base}.meta.json`, JSON.stringify(meta), a.t.lastAt())
  }
}

const agent = (n, project, id, branch = 'main') => transcript({ sessionId: uuid(n), project, branch, agentId: id })

// 1. Running orchestrator with sub-agents, one of them nested two deep.
{
  const project = 'recipe-box'
  const branch = 'feat/meal-planner'
  const main = transcript({ sessionId: uuid(1), project, branch })
  main.user(95, 'Add a weekly meal planner to Recipe Box. Priya wants to drag recipes onto days.')
  main.work(93, OPUS, 48_000, 1_400, 'Reading the recipe model and routes.')
  main.skill('feature-plan')
  main.spawn(88, OPUS, 92_000, 'a4d1e07b9c2f', 'Design the meal plan data model', 'Plan')
  main.skill('ui-build')
  main.spawn(70, OPUS, 160_000, 'b72c9a15e0d4', 'Build the drag and drop week view', 'general-purpose')
  main.work(40, OPUS, 240_000, 2_200, 'Wiring the planner into the navigation.')
  main.skill(null)
  main.spawn(18, OPUS, 310_000, 'd5e8210fc3b9', 'Write end-to-end tests for the planner', 'general-purpose')
  main.work(0.4, OPUS, 388_000, 1_800, 'Checking how the sub-agents are doing.')

  const design = agent(1, project, 'a4d1e07b9c2f', branch)
  design.user(88, 'Design the meal plan data model.')
  design.work(84, SONNET, 52_000, 2_600)
  design.reply(80, SONNET, 64_000, 3_100, 'The model is ready: one row per day and meal slot.')

  const view = agent(1, project, 'b72c9a15e0d4', branch)
  view.user(70, 'Build the drag and drop week view.')
  view.work(64, SONNET, 58_000, 4_200)
  view.spawn(55, SONNET, 110_000, 'c09f4b3d7a68', 'Find where recipe cards are rendered', 'Explore')
  view.work(20, SONNET, 182_000, 5_600)
  view.work(0.6, SONNET, 236_000, 3_900, 'Adjusting keyboard dragging.')

  const explore = agent(1, project, 'c09f4b3d7a68', branch)
  explore.user(55, 'Find where recipe cards are rendered.')
  explore.work(54, HAIKU, 36_000, 900)
  explore.reply(52, HAIKU, 61_000, 700, 'Recipe cards are rendered in RecipeCard and RecipeGrid.')

  const tests = agent(1, project, 'd5e8210fc3b9', branch)
  tests.user(18, 'Write end-to-end tests for the planner.')
  tests.loadSkill(14, SONNET, 40_000, 'test-writer')
  tests.work(9, SONNET, 47_000, 2_400)
  tests.work(0.3, SONNET, 88_000, 1_900, 'Running the new tests.')

  save({
    n: 1, project, branch, title: 'Weekly meal planner', main,
    agents: [
      { id: 'a4d1e07b9c2f', t: design, type: 'Plan', description: 'Design the meal plan data model', model: SONNET, finished: true },
      { id: 'b72c9a15e0d4', t: view, type: 'general-purpose', description: 'Build the drag and drop week view', model: SONNET },
      { id: 'c09f4b3d7a68', t: explore, type: 'Explore', description: 'Find where recipe cards are rendered', model: HAIKU, depth: 2, finished: true },
      { id: 'd5e8210fc3b9', t: tests, type: 'general-purpose', description: 'Write end-to-end tests for the planner', model: SONNET },
    ],
  })
}

// 2. Waiting on a question.
{
  const project = 'trail-notes'
  const main = transcript({ sessionId: uuid(2), project, branch: 'feat/offline-maps' })
  main.user(46, '<scheduled-task name="nightly-map-check">Make the map work offline. Marco loses signal on most of his hikes.</scheduled-task>')
  main.work(42, OPUS, 66_000, 1_900)
  main.skill('tile-compare')
  main.spawn(36, OPUS, 98_000, 'e13a7c94b5f0', 'Compare offline tile formats', 'Explore')
  main.skill(null)
  main.ask(8, OPUS, 142_000, 900, 'Should offline maps cover only saved trails, or the whole region?', ['Saved trails', 'Whole region'])

  const tiles = agent(2, project, 'e13a7c94b5f0', 'feat/offline-maps')
  tiles.user(36, 'Compare offline tile formats.')
  tiles.work(33, HAIKU, 41_000, 1_100)
  tiles.reply(30, HAIKU, 72_000, 1_300, 'Vector tiles are about a fifth of the size of raster tiles.')

  save({
    n: 2, project, branch: 'feat/offline-maps', title: 'Offline map tiles', main,
    agents: [{ id: 'e13a7c94b5f0', t: tiles, type: 'Explore', description: 'Compare offline tile formats', model: HAIKU, finished: true }],
  })
}

// 3. Replied and not read yet. No custom title: the first prompt names it.
{
  const project = 'plant-pal'
  const main = transcript({ sessionId: uuid(3), project, branch: 'main' })
  main.user(58, 'Why do watering reminders fire twice for Aiko?')
  main.work(52, SONNET, 38_000, 1_200)
  main.skill('bug-hunt')
  main.work(40, SONNET, 71_000, 1_600)
  main.reply(26, SONNET, 84_000, 2_100, 'Fixed: the reminder was scheduled both on save and on app start. I merged demo-lab/plant-pal#31. All checks passed on [PR #31](https://github.com/demo-lab/plant-pal/pull/31).')
  save({ n: 3, project, main })
}

// 4. Idle, already read.
{
  const project = 'budget-garden'
  const main = transcript({ sessionId: uuid(4), project, branch: 'chore/tidy' })
  main.user(75, 'Tidy up the CSV import for Sam.')
  main.work(68, SONNET, 29_000, 1_000)
  main.skill('csv-cleanup')
  main.reply(50, SONNET, 44_000, 1_500, 'The import now skips blank rows and reports bad dates. I pushed the fix as https://github.com/demo-lab/budget-garden/commit/4f2c9ab. I wrote the list of bad rows to `reports/bad-rows.csv`.')
  main.user(42, 'Thanks, that is all for now.')
  save({ n: 4, project, branch: 'chore/tidy', title: 'CSV import cleanup', main })
}

// 5 and 6. A session and a fork of it. The fork starts with copied lines that keep
// the original sessionId, and a copy of the sub-agent file.
{
  const project = 'recipe-box'
  const main = transcript({ sessionId: uuid(5), project, branch: 'feat/search' })
  main.user(3 * 1440 + 200, 'Recipe search misses plurals. Make "tomatoes" find "tomato".')
  main.work(3 * 1440 + 190, OPUS, 54_000, 1_700)
  main.skill('search-tuning')
  main.spawn(3 * 1440 + 180, OPUS, 96_000, 'f68b0d2a41ce', 'Measure search quality on sample queries', 'general-purpose')
  main.reply(3 * 1440 + 120, OPUS, 130_000, 2_400, 'Stemming fixes plurals. I opened demo-lab/recipe-box#12 as a pull request. SQLite full-text search would rank better.')
  const shared = main.lines.length

  const measure = agent(5, project, 'f68b0d2a41ce', 'feat/search')
  measure.user(3 * 1440 + 180, 'Measure search quality on sample queries.')
  measure.work(3 * 1440 + 170, SONNET, 63_000, 2_800)
  measure.reply(3 * 1440 + 160, SONNET, 90_000, 1_900, '17 of 20 sample queries now find the right recipe.')
  const agents = [{ id: 'f68b0d2a41ce', t: measure, type: 'general-purpose', description: 'Measure search quality on sample queries', model: SONNET, finished: true }]

  main.skill(null)
  main.user(3 * 1440 + 100, 'Keep stemming for now. Ship it.')
  main.skill('release-notes')
  main.reply(3 * 1440 + 60, OPUS, 150_000, 1_100, 'Shipped on the search branch. I merged demo-lab/recipe-box#12. Issue [9](https://github.com/demo-lab/recipe-box/issues/9) is closed.')
  main.user(3 * 1440 + 50, 'Great, thank you.')
  save({ n: 5, project, branch: 'feat/search', title: 'Recipe search plurals', main, agents })

  const fork = transcript({ sessionId: uuid(6), project, branch: 'spike/fts' })
  fork.lines.push(...main.lines.slice(0, shared))
  fork.user(2 * 1440 + 90, 'Try SQLite full-text search instead and compare.')
  // The old name of search-tuning, to be joined on the page.
  fork.skill('recipe-search')
  fork.work(2 * 1440 + 80, OPUS, 176_000, 2_600)
  fork.reply(2 * 1440 + 30, OPUS, 214_000, 2_900, 'Full-text search finds 19 of 20 queries. It is worth switching. The comparison page is live at https://example.com/.')
  fork.user(2 * 1440 + 20, 'Agreed. We will do that next week.')
  save({ n: 6, project, branch: 'spike/fts', title: 'Recipe search: full-text spike', main: fork, agents })
}

// 7. A week old, mostly Haiku, with prompts over its 100k price step.
{
  const project = 'chess-club'
  const main = transcript({ sessionId: uuid(7), project, branch: 'main' })
  main.user(6 * 1440 + 80, 'Generate Swiss pairings for the club night. Lena runs it on Thursdays.')
  main.work(6 * 1440 + 74, HAIKU, 58_000, 1_800)
  main.skill('swiss-pairings')
  main.work(6 * 1440 + 60, HAIKU, 126_000, 2_300)
  main.spawn(6 * 1440 + 50, HAIKU, 148_000, '8c27f5e9d1a3', 'Check pairing rules against past rounds', 'general-purpose')
  main.reply(6 * 1440 + 20, HAIKU, 171_000, 1_400, 'Pairings are ready and nobody repeats an opponent. I saved them in `pairings/round-4.md`. PR #8 is merged.')
  main.user(6 * 1440 + 10, 'Perfect, Lena will use these.')

  const rules = agent(7, project, '8c27f5e9d1a3')
  rules.user(6 * 1440 + 50, 'Check pairing rules against past rounds.')
  rules.work(6 * 1440 + 45, HAIKU, 67_000, 900)
  rules.reply(6 * 1440 + 30, HAIKU, 104_000, 800, 'All past rounds follow the rules.')

  save({
    n: 7, project, title: 'Swiss pairings', main,
    agents: [{ id: '8c27f5e9d1a3', t: rules, type: 'general-purpose', description: 'Check pairing rules against past rounds', model: HAIKU, finished: true }],
  })
}

// 8. Nine days old.
{
  const project = 'bike-log'
  const main = transcript({ sessionId: uuid(8), project, branch: 'fix/units' })
  main.user(9 * 1440 + 130, 'Distances show in miles for Tomas even with kilometres selected.')
  main.work(9 * 1440 + 120, SONNET, 33_000, 1_100)
  main.skill('unit-check')
  main.work(9 * 1440 + 100, SONNET, 57_000, 1_700)
  main.reply(9 * 1440 + 90, SONNET, 69_000, 900, 'The chart ignored the unit setting. It reads it now. I merged demo-lab/bike-log#4.')
  main.user(9 * 1440 + 85, 'Checked, it works.')
  save({ n: 8, project, branch: 'fix/units', title: 'Distance units bug', main })
}

if (bulk > 0) {
  const sessionId = `00000000-0000-4000-${SECOND ? 'b' : '8'}000-0000000000bb`
  const main = transcript({ sessionId, project: 'chess-club', branch: 'main' })
  main.user(5 * 1440, 'Check every past result.')
  for (let i = bulk; i > 0; i--) main.reply(4 * 1440 + i / 10, HAIKU, 2_000, 50, 'Checked one more.')
  writeFile(path.join(projectDir('chess-club'), `${sessionId}.jsonl`), jsonl(main.lines), main.lastAt())
}

if (projectsAt >= 0) {
  const board = 'https://github.com/orgs/demo-lab/projects/1'
  const issue = (repo, number, title, priority) => ({
    repo: `demo-lab/${repo}`, ref: `#${number}`, number, title, url: `https://github.com/demo-lab/${repo}/issues/${number}`, priority, body: 'What to do, in a sentence or two, as it is written in the issue.',
  })
  let agents = 0
  const at = title => ({ id: `local_${++agents}`, title, machine: 'laptop', status: '', running: 1 })
  const project = (name, main, parts) => ({ slug: name.toLowerCase(), name, main, repo: null, board, needs: [], agents: [], issues_joe: [], issues_agents: [], ...parts })
  const report = {
    projects: [
      project('Tide Tables', true, {
        needs: [
          { id: 1, title: 'Choose a map provider', detail: 'Provider A is free up to 10,000 views a month. Provider B has better offline maps, but costs about $30 a month from the first view. The agent suggests A for now, because the app can switch later without changing how saved harbours work.', sessions: ['local_1'], link: 'https://github.com/demo-lab/tide-tables/issues/14' },
          { id: 2, title: 'Approve the new icon', detail: 'It is on the design page.', sessions: ['local_2'], link: 'https://example.com/tide-tables/icon' },
        ],
        issues_joe: [issue('tide-tables', 14, 'Pick a map provider', 'high'), issue('tide-tables', 21, 'Record a voice-over for the tour', 'low')],
        issues_agents: [issue('tide-tables', 17, 'Cache tide charts for a week', 'high'), issue('tide-tables', 19, 'Show times in the harbour\u2019s own time zone', 'mid'), issue('tide-tables', 23, 'Tests for leap days', 'low')],
        agents: [at('Tide chart cache'), at('Harbour time zones'), { ...at('Old spike'), running: 0 }],
      }),
      project('Recipe Box', true, {
        issues_joe: [issue('recipe-box', 9, 'Decide whether recipes can be shared', 'mid')],
        issues_agents: [issue('recipe-box', 12, 'Find plurals in search', 'mid')],
        agents: [at('Recipe search: full-text spike')],
      }),
      project('Chess Club', true, { issues_agents: [issue('chess-club', 8, 'Print the pairings on one page', 'low')] }),
      project('Bike Log', false, {}),
    ],
    unmapped: [at('Weekend reading list')],
    scanned: { laptop: Math.floor(NOW / 1000), desktop: Math.floor(NOW / 1000) - 5400 },
    to_review: 2,
  }
  const python = value => JSON.stringify(JSON.stringify(value))
  const review = [{ id: 'local_1', machine: 'laptop', title: 'Tide chart cache', project: 'tide tables', status: 'blocked', needs: 'Pick a provider', detail: '', ask: 'Which map provider should I use?' }]
  // `apply` remembers that the review was read. It doesn't change the invented list.
  writeFile(path.join(home, 'skills/project-needs/needs.py'), `
import json, os, sys
read = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'read')
done = os.path.exists(read)
if sys.argv[1] == "report":
    report = json.loads(${python(report)})
    report["to_review"] = 0 if done else ${review.length}
    print(json.dumps(report))
elif sys.argv[1] == "review":
    print("[]" if done else ${python(review)})
elif sys.argv[1] == "apply":
    json.loads(sys.stdin.read())
    open(read, "w").close()
`, NOW)
  // Answers like \`claude -p --output-format json\`, after a moment. Use it with MC_CLAUDE_BIN.
  const doing = {
    local_1: ['Keeps tide charts for a week so the app works without a connection.', 'The cache works in tests. It still has to handle a harbour that changes its data source. Then it opens a pull request.'],
    local_2: ['Shows tide times in the harbour\u2019s own time zone instead of the phone\u2019s.', 'Twelve harbours are checked. The two that change their clocks this month come next.'],
    local_4: ['Compares SQLite full-text search with the current recipe search.', 'Full-text search finds 19 of 20 test queries. It is writing up the comparison.'],
    local_5: ['Sorts saved articles into a reading list for the weekend.', ''],
  }
  const claude = path.join(home, 'demo-claude.mjs')
  writeFile(claude, `#!/usr/bin/env node
const doing = ${JSON.stringify(doing)}
let text = ''
for await (const part of process.stdin) text += part
const running = JSON.parse(text).running.filter(({ id }) => doing[id]).map(({ id }) => ({ id, summary: doing[id][0], detail: doing[id][1] }))
await new Promise(resolve => setTimeout(resolve, 2500))
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.05, structured_output: { needs: [], done: [], issues: [], running } }))
`, NOW)
  fs.chmodSync(claude, 0o755)
}

console.log(`Demo Claude home written to ${home}`)
