import { getProviderFromModel } from '@/lib/provider-subscriptions'

export interface ModelPricing {
  inputPerMTok: number
  outputPerMTok: number
  cacheReadPerMTok?: number
  /** 5-minute cache writes. Defaults to 1.25x input. */
  cacheWritePerMTok?: number | null
  /** 1-hour cache writes. Defaults to 2x input. */
  cacheWrite1hPerMTok?: number
  /** Fast mode multiplies every rate by this. Absent when the model has no fast mode. */
  fastMultiplier?: number
  /**
   * First day (UTC, YYYY-MM-DD) this price applies, when a model's price has changed.
   * Absent means from the start.
   */
  validFrom?: string
  /** Prices for requests whose whole prompt (including cache) is over `overPromptTokens`. */
  longPrompt?: { overPromptTokens: number; pricing: ModelPricing }
}

const DEFAULT_MODEL_PRICING: ModelPricing = {
  inputPerMTok: 3.0,
  outputPerMTok: 15.0,
}

// Ollama serves models on the user's own hardware, so any model it runs is free --
// not only the few listed in MODEL_PRICING below.
const LOCAL_MODEL_PRICING: ModelPricing = { inputPerMTok: 0, outputPerMTok: 0 }

/**
 * Claude models, by model ID without a provider prefix.
 * Verified 2026-12-21 against https://platform.claude.com/docs/en/about-claude/pricing.
 * Cache reads are 0.1x input unless the model lists its own rate.
 *
 * When a price changes, don't overwrite the row: make the model's entry a list, keep
 * the old row, and add the new one with `validFrom`. Older use keeps its old price.
 * No change is recorded yet, so every model has one row.
 */
export const CLAUDE_PRICING: Record<string, ModelPricing | ModelPricing[]> = {
  'claude-fable-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2, fastMultiplier: 2 },
  'claude-mythos-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2, fastMultiplier: 2 },
  'claude-fable-5-1': { inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25 },
  'claude-mythos-5-1': { inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25 },
  'claude-fable-5': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-mythos-5': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-opus-5-6': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, fastMultiplier: 2 },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, fastMultiplier: 2 },
  'claude-opus-5': { inputPerMTok: 5, outputPerMTok: 25, fastMultiplier: 2 },
  'claude-opus-4-8': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-7': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-6': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-5': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-1': { inputPerMTok: 15, outputPerMTok: 75 },
  'claude-opus-4': { inputPerMTok: 15, outputPerMTok: 75 },
  'claude-sonnet-5-6': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  'claude-sonnet-5': { inputPerMTok: 2, outputPerMTok: 10 },
  'claude-sonnet-4-6': { inputPerMTok: 3, outputPerMTok: 15 },
  'claude-sonnet-4-5': { inputPerMTok: 3, outputPerMTok: 15 },
  'claude-sonnet-4': { inputPerMTok: 3, outputPerMTok: 15 },
  'claude-haiku-5-5': {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    longPrompt: { overPromptTokens: 100_000, pricing: { inputPerMTok: 0.5, outputPerMTok: 2.5 } },
  },
  'claude-haiku-4-5': { inputPerMTok: 1, outputPerMTok: 5 },
  'claude-3-5-haiku': { inputPerMTok: 0.8, outputPerMTok: 4 },
}

const MODEL_PRICING: Record<string, ModelPricing> = {
  // Non-Anthropic providers — verified 2026-07-04:
  // Groq https://groq.com/pricing; Moonshot Kimi K2.5 $0.60/$3.00
  // (https://openrouter.ai/moonshotai/kimi-k2.5, Moonshot list price);
  // MiniMax M2.1 $0.30/$1.20 (https://platform.minimax.io/docs/guides/pricing-paygo);
  // Venice https://docs.venice.ai/overview/pricing.
  'groq/llama-3.1-8b-instant': { inputPerMTok: 0.05, outputPerMTok: 0.08 },
  'groq/llama-3.3-70b-versatile': { inputPerMTok: 0.59, outputPerMTok: 0.79 },
  'minimax/minimax-m2.1': { inputPerMTok: 0.3, outputPerMTok: 1.2 },
  'minimax/minimax-m3': { inputPerMTok: 0.6, outputPerMTok: 2.4, cacheReadPerMTok: 0.12, cacheWritePerMTok: null },
  'minimax/minimax-m2.7': { inputPerMTok: 0.3, outputPerMTok: 1.2, cacheReadPerMTok: 0.06, cacheWritePerMTok: 0.375 },
  'moonshot/kimi-k2.5': { inputPerMTok: 0.6, outputPerMTok: 3.0 },
  'ollama/deepseek-r1:14b': { inputPerMTok: 0.0, outputPerMTok: 0.0 },
  'ollama/qwen2.5-coder:14b': { inputPerMTok: 0.0, outputPerMTok: 0.0 },
  'ollama/qwen2.5-coder:7b': { inputPerMTok: 0.0, outputPerMTok: 0.0 },
  'venice/llama-3.3-70b': { inputPerMTok: 0.7, outputPerMTok: 2.8 },
}

// What may follow a model ID and still mean the same model: a snapshot date,
// "-latest", a Bedrock/Vertex revision, or the "[1m]" context marker.
const CLAUDE_SUFFIX = /^(?:[-@]\d{8})?(?:-latest)?(?:-v\d+(?::\d+)?)?(?:\[1m\])?$/

/** The row in force at `at` (epoch ms). Without a time, the newest one. */
function priceAt(entry: ModelPricing | ModelPricing[], at?: number): ModelPricing {
  if (!Array.isArray(entry)) return entry
  const rows = [...entry].sort((a, b) => (a.validFrom ?? '').localeCompare(b.validFrom ?? ''))
  if (!at) return rows[rows.length - 1]
  const day = new Date(at).toISOString().slice(0, 10)
  // Use from before the first dated row takes the earliest price there is.
  return rows.findLast(row => (row.validFrom ?? '') <= day) ?? rows[0]
}

/**
 * Price of a Claude model, or null when it isn't in the table. A model that is
 * merely similar (say, a new point release) returns null rather than a guess.
 */
export function findClaudePricing(modelName: string, at?: number): ModelPricing | null {
  const normalized = modelName.trim().toLowerCase()
  const start = normalized.indexOf('claude-')
  if (start < 0) return null
  const id = normalized.slice(start)
  for (const [model, entry] of Object.entries(CLAUDE_PRICING)) {
    if (id.startsWith(model) && CLAUDE_SUFFIX.test(id.slice(model.length))) return priceAt(entry, at)
  }
  return null
}

function normalizedModelName(modelName: string): string {
  return modelName.trim().toLowerCase()
}

export function getModelPricing(modelName: string): ModelPricing {
  const normalized = normalizedModelName(modelName)
  if (MODEL_PRICING[normalized] !== undefined) return MODEL_PRICING[normalized]
  if (getProviderFromModel(normalized) === 'ollama') return LOCAL_MODEL_PRICING

  const claude = findClaudePricing(normalized)
  if (claude) return claude

  for (const [model, pricing] of Object.entries(MODEL_PRICING)) {
    const shortName = model.split('/').pop() || model
    if (normalized.includes(shortName)) return pricing
  }

  return DEFAULT_MODEL_PRICING
}

interface CostOptions {
  providerSubscriptions?: Record<string, boolean>
}

export function calculateTokenCost(
  modelName: string,
  inputTokens: number,
  outputTokens: number,
  options?: CostOptions,
): number {
  const provider = getProviderFromModel(modelName)
  if (provider !== 'unknown' && options?.providerSubscriptions?.[provider]) {
    return 0
  }

  const pricing = getModelPricing(modelName)
  return ((inputTokens * pricing.inputPerMTok) + (outputTokens * pricing.outputPerMTok)) / 1_000_000
}

/** Token counts of one API response, as Claude Code records them. */
export interface ClaudeUsage {
  input: number
  output: number
  cacheRead: number
  /** All cache writes, including the 1-hour ones. */
  cacheWrite: number
  cacheWrite1h: number
  webSearches: number
  fast: boolean
  usOnly: boolean
}

const WEB_SEARCH_USD = 10 / 1000
const US_ONLY_MULTIPLIER = 1.1

/**
 * API list price of one response in USD, or null when the model has no known price.
 * Price each response separately: Haiku 5.5 rates depend on that request's prompt size.
 * `at` is when the response was made (epoch ms), for models whose price has changed.
 */
export function calculateClaudeUsageCost(modelName: string, usage: ClaudeUsage, at?: number): number | null {
  const base = findClaudePricing(modelName, at)
  if (!base) return null

  const prompt = usage.input + usage.cacheRead + usage.cacheWrite
  const p = base.longPrompt && prompt > base.longPrompt.overPromptTokens ? base.longPrompt.pricing : base
  const write1h = Math.min(usage.cacheWrite1h, usage.cacheWrite)

  const tokens = (
    usage.input * p.inputPerMTok
    + usage.output * p.outputPerMTok
    + usage.cacheRead * (p.cacheReadPerMTok ?? p.inputPerMTok * 0.1)
    + (usage.cacheWrite - write1h) * (p.cacheWritePerMTok ?? p.inputPerMTok * 1.25)
    + write1h * (p.cacheWrite1hPerMTok ?? p.inputPerMTok * 2)
  ) / 1_000_000

  return tokens
    * (usage.fast ? base.fastMultiplier ?? 1 : 1)
    * (usage.usOnly ? US_ONLY_MULTIPLIER : 1)
    + usage.webSearches * WEB_SEARCH_USD
}
