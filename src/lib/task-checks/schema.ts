/** What a new check may look like. */

import { z } from 'zod'
import { isBlockedWebhookUrl } from '@/lib/webhooks'

const repo = z.string().max(140).regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/, 'Give the repo as owner/name')
  .refine(value => !value.includes('..'), 'Give the repo as owner/name')
const number = z.number().int().positive().max(1_000_000_000)

/** Queries and sign-in parts can carry secrets or make a page do something. */
function plainPage(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !isBlockedWebhookUrl(value)
  } catch {
    return false
  }
}

export const newCheckSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['pr_merged', 'issue_closed', 'checks_passed']), repo, number }),
  z.strictObject({
    kind: z.literal('page_loads'),
    url: z.string().max(2000).refine(plainPage, 'Give a public https address without a query or sign-in part'),
    text: z.string().min(1).max(200).optional(),
  }),
  z.strictObject({
    kind: z.literal('file_exists'),
    path: z.string().max(1000).regex(/^(?:\/|~\/)[^\0]+$/, 'Give a full path, or one that starts with ~/'),
  }),
])

export type NewCheck = z.infer<typeof newCheckSchema>
