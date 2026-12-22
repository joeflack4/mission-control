import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CLAUDE_PRICING, calculateClaudeUsageCost, calculateTokenCost, findClaudePricing, getModelPricing, type ClaudeUsage } from '@/lib/token-pricing'
import { getProviderFromModel } from '@/lib/provider-subscriptions'

describe('token pricing', () => {
  it('uses separate input/output rates for Claude Sonnet 4.5', () => {
    const cost = calculateTokenCost('anthropic/claude-sonnet-4-5', 10, 185)
    expect(cost).toBeCloseTo(0.002805, 9)
  })

  it('matches model aliases by short model name', () => {
    const pricing = getModelPricing('gateway::claude-opus-4-6')
    expect(pricing.inputPerMTok).toBe(5.0)
    expect(pricing.outputPerMTok).toBe(25.0)
  })

  it('uses current Anthropic pricing for Opus 4.5/4.6 and Haiku 4.5 (verified 2026-05)', () => {
    // Opus 4.5/4.6 are $5/$25 per MTok (not the old $15/$75 4.1-era pricing).
    expect(getModelPricing('claude-opus-4-5')).toMatchObject({ inputPerMTok: 5.0, outputPerMTok: 25.0 })
    expect(getModelPricing('claude-opus-4-6')).toMatchObject({ inputPerMTok: 5.0, outputPerMTok: 25.0 })
    // Haiku 4.5 is $1/$5 (Haiku 3.5 retired stays $0.80/$4).
    expect(getModelPricing('claude-haiku-4-5')).toMatchObject({ inputPerMTok: 1.0, outputPerMTok: 5.0 })
    expect(getModelPricing('claude-3-5-haiku')).toMatchObject({ inputPerMTok: 0.8, outputPerMTok: 4.0 })
    // Sonnet 4.6 unchanged at $3/$15.
    expect(getModelPricing('claude-sonnet-4-6')).toMatchObject({ inputPerMTok: 3.0, outputPerMTok: 15.0 })
  })

  it('falls back to conservative default pricing for unknown models', () => {
    const cost = calculateTokenCost('unknown/model', 1_000_000, 1_000_000)
    expect(cost).toBe(18)
  })

  it('treats every Ollama-served model as free, not only the catalog ones', () => {
    // Ollama runs on the user's own hardware, so an uncatalogued local model must not
    // fall through to the $3/$15 default and show a cloud-sized bill.
    expect(getModelPricing('ollama/qwen3:4b-instruct-2507-q4_K_M')).toMatchObject({ inputPerMTok: 0, outputPerMTok: 0 })
    expect(calculateTokenCost('ollama/llama3.2:3b', 1_000_000, 1_000_000)).toBe(0)
    expect(calculateTokenCost('Ollama/Gemma4:E4B', 500_000, 500_000)).toBe(0)
  })

  it('uses current Groq pricing for Llama 8B and 70B (verified 2026-06)', () => {
    expect(getModelPricing('groq/llama-3.1-8b-instant')).toMatchObject({ inputPerMTok: 0.05, outputPerMTok: 0.08 })
    expect(getModelPricing('groq/llama-3.3-70b-versatile')).toMatchObject({ inputPerMTok: 0.59, outputPerMTok: 0.79 })
  })

  it('uses current Moonshot and MiniMax pricing (verified 2026-07)', () => {
    // Kimi K2.5 is $0.60/$3.00 and MiniMax M2.1 is $0.30/$1.20 per MTok —
    // the old single "blended" rates undercounted output cost.
    expect(getModelPricing('moonshot/kimi-k2.5')).toMatchObject({ inputPerMTok: 0.6, outputPerMTok: 3.0 })
    expect(getModelPricing('minimax/minimax-m2.1')).toMatchObject({ inputPerMTok: 0.3, outputPerMTok: 1.2 })
  })

  it('uses current MiniMax pricing, including cache rates', () => {
    expect(getModelPricing('minimax/MiniMax-M3')).toMatchObject({
      inputPerMTok: 0.6,
      outputPerMTok: 2.4,
      cacheReadPerMTok: 0.12,
      cacheWritePerMTok: null,
    })
    expect(getModelPricing('minimax/MiniMax-M2.7')).toMatchObject({
      inputPerMTok: 0.3,
      outputPerMTok: 1.2,
      cacheReadPerMTok: 0.06,
      cacheWritePerMTok: 0.375,
    })
  })

  it('maps bare MiniMax model IDs to the provider', () => {
    expect(getProviderFromModel('MiniMax-M3')).toBe('minimax')
    expect(getProviderFromModel('MiniMax-M2.7')).toBe('minimax')
  })

  it('keeps local models at zero cost', () => {
    const cost = calculateTokenCost('ollama/qwen2.5-coder:14b', 50_000, 50_000)
    expect(cost).toBe(0)
  })

  it('returns zero cost for subscribed providers', () => {
    const cost = calculateTokenCost('anthropic/claude-sonnet-4-5', 2000, 2000, {
      providerSubscriptions: { anthropic: true },
    })
    expect(cost).toBe(0)
  })

  it('maps providers from model prefixes and names', () => {
    expect(getProviderFromModel('openai/gpt-4.1')).toBe('openai')
    expect(getProviderFromModel('anthropic/claude-sonnet-4-5')).toBe('anthropic')
    expect(getProviderFromModel('venice/llama-3.3-70b')).toBe('venice')
    expect(getProviderFromModel('gateway::codex-mini')).toBe('openai')
  })
})

describe('Claude usage cost', () => {
  const usage = (over: Partial<ClaudeUsage> = {}): ClaudeUsage => ({
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false, ...over,
  })
  const M = 1_000_000

  it('prices each token type at its own rate (Opus 5.6)', () => {
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ input: M }))).toBeCloseTo(4)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ output: M }))).toBeCloseTo(20)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ cacheRead: M }))).toBeCloseTo(0.2)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ cacheWrite: M }))).toBeCloseTo(5)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ cacheWrite: M, cacheWrite1h: M }))).toBeCloseTo(8)
  })

  it('uses the standard 0.1x cache read rate where the model has no special one', () => {
    expect(calculateClaudeUsageCost('claude-sonnet-4-6', usage({ cacheRead: M }))).toBeCloseTo(0.3)
  })

  it('switches Haiku 5.5 to long-prompt prices above 100,000 prompt tokens, cache included', () => {
    expect(calculateClaudeUsageCost('claude-haiku-5-5', usage({ cacheRead: 100_000 }))).toBeCloseTo(0.001)
    expect(calculateClaudeUsageCost('claude-haiku-5-5', usage({ input: 1, cacheRead: 100_000 }))).toBeCloseTo(0.0050005)
  })

  it('applies fast mode, US-only and web search charges', () => {
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ output: M, fast: true }))).toBeCloseTo(40)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ output: M, usOnly: true }))).toBeCloseTo(22)
    expect(calculateClaudeUsageCost('claude-opus-5-6', usage({ webSearches: 100 }))).toBeCloseTo(1)
  })

  it('accepts prefixes, snapshot dates and context markers', () => {
    for (const name of ['anthropic/claude-sonnet-5-6', 'gateway::claude-sonnet-5-6', 'claude-sonnet-5-6-20261001', 'claude-sonnet-5-6[1m]']) {
      expect(findClaudePricing(name)?.outputPerMTok, name).toBe(10)
    }
    expect(findClaudePricing('claude-opus-4-20250514')?.outputPerMTok).toBe(75)
  })

  it('does not price a new point release as its older sibling', () => {
    expect(findClaudePricing('claude-opus-5-9')).toBeNull()
    expect(calculateClaudeUsageCost('claude-opus-5-9', usage({ output: M }))).toBeNull()
  })
})

describe('prices with start dates', () => {
  const usage: ClaudeUsage = {
    input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false,
  }
  // A made-up model: no real price change is recorded yet.
  const model = 'claude-made-up-1'
  const day = (text: string) => Date.parse(text)

  beforeAll(() => {
    CLAUDE_PRICING[model] = [
      { inputPerMTok: 2, outputPerMTok: 8, validFrom: '2030-03-01' },
      { inputPerMTok: 1, outputPerMTok: 4 },
      { inputPerMTok: 3, outputPerMTok: 12, validFrom: '2030-06-01' },
    ]
  })
  afterAll(() => { delete CLAUDE_PRICING[model] })

  it('uses the price in force when the response was made', () => {
    expect(calculateClaudeUsageCost(model, usage, day('2030-02-28T23:59:59Z'))).toBe(4)
    expect(calculateClaudeUsageCost(model, usage, day('2030-03-01T00:00:00Z'))).toBe(8)
    expect(calculateClaudeUsageCost(model, usage, day('2030-05-31T12:00:00Z'))).toBe(8)
    expect(calculateClaudeUsageCost(model, usage, day('2030-07-01T00:00:00Z'))).toBe(12)
  })

  it('uses the newest price when there is no time', () => {
    expect(calculateClaudeUsageCost(model, usage)).toBe(12)
    expect(calculateClaudeUsageCost(model, usage, 0)).toBe(12)
  })

  it('gives models with one price the same cost at any date', () => {
    expect(calculateClaudeUsageCost('claude-opus-5-5', usage, day('2020-01-01T00:00:00Z'))).toBe(20)
  })
})
