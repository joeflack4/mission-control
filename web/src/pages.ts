/** The signed-in pages, made from what the store holds. */

import type { ServerResponse } from 'node:http'
import { USAGE_PERIODS, summarizeClaudeUsage, type ClaudeUsageReport, type RunMode, type UsagePeriod } from '@/lib/claude-usage-report'
import type { ChargedResponse } from '@/lib/claude-usage'
import { redirect, sendHtml } from './http.ts'
import type { Content, Store } from './store.ts'
import { CLAIM_PERIODS, claimsPage } from './views/claims.ts'
import { computerTotals, computersPage, type ComputersView } from './views/computers.ts'
import { costPage, skillsPage } from './views/cost.ts'
import { LIVE_MS, page, type ComputerState } from './views/layout.ts'
import { nowPage } from './views/now.ts'
import { tasksPage } from './views/tasks.ts'
import type { Html } from './views/html.ts'

/** The responses as the main app's grouping code takes them. */
export function chargedResponses(content: Content): Array<ChargedResponse & { computerId: number }> {
  return Array.from(content.responses.values(), r => {
    // A response takes its project only from a session of the computer that sent both.
    const session = content.sessions.get(r.sessionId)
    return {
      computerId: r.computerId,
      sessionId: r.sessionId,
      // Each computer's runs are its own, so that one can't move another's cost to a different skill.
      run: `${r.computerId} ${r.sessionId}`,
      subagent: r.subagent,
      project: (session?.computerId === r.computerId && session.project) || '',
      task: r.task,
      record: { id: r.id, sessionId: r.sessionId, model: r.model, at: r.at, usage: r.usage, skill: r.skill },
    }
  })
}

export function createPages(store: Store, now: () => number) {
  const reports = new Map<string, ClaudeUsageReport>()

  function report(content: Content, days: UsagePeriod, runs: RunMode): ClaudeUsageReport {
    const time = now()
    // The period moves at midnight.
    const key = `${store.version()}|${days}|${runs}|${new Date(time).toDateString()}`
    let made = reports.get(key)
    if (!made) {
      made = summarizeClaudeUsage(chargedResponses(content), days, new Date(time), { runs, splitBy: r => r.computerId })
      if (reports.size >= 16) reports.clear()
      reports.set(key, made)
    }
    return made
  }

  async function computerStates(): Promise<Array<ComputerState & { items: number; bytes: number }>> {
    const time = now()
    return (await store.computers()).map(computer => {
      const lastSync = store.lastSync(computer)
      const cancelled = computer.revokedAt !== null
      return {
        id: computer.id,
        name: computer.name,
        cancelled,
        lastSync,
        live: !cancelled && lastSync !== null && time - lastSync <= LIVE_MS,
        items: computer.items,
        bytes: computer.bytes,
      }
    })
  }

  async function computersView(address: string, extra: Partial<ComputersView> = {}): Promise<string> {
    const computers = await computerStates()
    // Only what is in memory already: keys must stay cancellable even if the content can't be loaded.
    const content = store.loadedContent()
    const view: ComputersView = {
      computers,
      totals: content && computerTotals(content, computers.map(c => c.id)),
      maxRows: store.maxRows,
      maxBytes: store.maxBytes,
      address,
      ...extra,
    }
    return page('/computers', 'Computers', computers, computersPage(view))
  }

  async function show(res: ServerResponse, path: string, query: URLSearchParams, address: string): Promise<boolean> {
    const period = <T extends number>(allowed: readonly T[], fallback: T): T | null => {
      const raw = query.get('days')
      if (raw === null) return fallback
      return allowed.find(days => String(days) === raw) ?? null
    }

    if (path === '/computers') {
      const id = Number(query.get('id'))
      const action = query.get('confirm')
      sendHtml(res, 200, await computersView(address,
        (action === 'new_key' || action === 'cancel') && Number.isInteger(id) ? { confirm: { action, id } } : {}))
      return true
    }

    if (!['/', '/tasks', '/cost', '/skills', '/claims'].includes(path)) return false
    const computers = await computerStates()
    const content = await store.content()
    let title: string
    let body: Html
    if (path === '/') {
      title = 'Now'
      body = nowPage([...content.sessions.values()], computers, now())
    } else if (path === '/tasks') {
      title = 'Agent Tasks'
      body = tasksPage(content.projects, computers, query)
    } else if (path === '/claims') {
      const days = period(CLAIM_PERIODS, 7)
      if (days === null) return redirect(res, path), true
      title = 'Claims'
      body = claimsPage([...content.claims.values()], content.sessions, computers, days, now())
    } else {
      const days = period(USAGE_PERIODS, 30)
      if (days === null) return redirect(res, path), true
      const runs: RunMode = query.get('runs') === 'label' ? 'label' : 'whole'
      title = path === '/cost' ? 'Cost' : 'Skills'
      body = path === '/cost' ? costPage(report(content, days, runs)) : skillsPage(report(content, days, runs), computers)
    }
    sendHtml(res, 200, page(path, title, computers, body))
    return true
  }

  /** The buttons on the Computers page. A new key is shown in the answer, this once. */
  async function change(res: ServerResponse, form: URLSearchParams, address: string): Promise<void> {
    const action = form.get('action')
    const id = Number(form.get('id'))
    const fail = async (status: number, error: string) => sendHtml(res, status, await computersView(address, { error }))

    if (action === 'add') {
      const name = (form.get('name') ?? '').trim().toWellFormed()
      if (!name || name.length > 60 || /[\p{Cc}]/u.test(name)) return fail(400, 'Give the computer a name of up to 60 characters.')
      const added = await store.addComputer(name)
      if (added === 'taken') return fail(409, 'A computer with this name is already listed. Use New key on it instead.')
      if (added === 'too_many') return fail(409, 'No more computers can be added.')
      return sendHtml(res, 200, await computersView(address, { newKey: { name, key: added.key } }))
    }
    if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) return fail(400, 'That did not work. Try again.')
    if (action === 'new_key') {
      const key = await store.replaceKey(id)
      const computer = (await store.computers()).find(c => c.id === id)
      if (!key || !computer) return fail(404, 'No such computer.')
      return sendHtml(res, 200, await computersView(address, { newKey: { name: computer.name, key } }))
    }
    if (action === 'cancel') {
      if (!await store.cancelKey(id)) return fail(404, 'That key is already cancelled.')
      return redirect(res, '/computers')
    }
    return fail(400, 'That did not work. Try again.')
  }

  return { show, change }
}
