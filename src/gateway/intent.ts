import type { PromptIntent } from './types';

export interface SimpleChatMessage {
  role: string;
  content: string;
}

export function parseContextWindowTokens(contextWindow: string): number {
  const cleaned = (contextWindow || '').trim().toUpperCase();
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!match) return 64_000;
  const num = Number(match[1]);
  const unit = match[2];
  if (unit === 'M') return Math.round(num * 1_000_000);
  if (unit === 'K') return Math.round(num * 1_000);
  return Math.max(4_096, Math.round(num));
}

/**
 * Deterministically classifies prompt intent to power smart multi-provider routing.
 */
export function classifyPromptIntent(
  messages: SimpleChatMessage[] | undefined,
  estimatedInputTokens = 0,
): PromptIntent {
  if (estimatedInputTokens >= 24_000) {
    return 'long-context';
  }
  const combined = (messages ?? []).map((m) => m.content || '').join('\n');
  if (combined.length >= 96_000) {
    return 'long-context';
  }
  const lower = combined.toLowerCase();
  const codingSignals =
    /```|\bfunction\b|\bconst\b|\bimport\b|\bclass\b|\btypescript\b|\bpython\b|\brust\b|\bdockerfile\b|\bsql\b|\brefactor\b|\bstack trace\b|\bregex\b|\bapi endpoint\b|\bunit test\b|\bgit diff\b/;
  if (codingSignals.test(lower)) {
    return 'coding';
  }
  const reasoningSignals =
    /\bstep[- ]by[- ]step\b|\broot cause\b|\bprove\b|\bderive\b|\btrade[- ]?offs?\b|\barchitecture\b|\bcompare\b|\bdebug\b|\banalyze\b|\btheorem\b|\bmath\b|\balgorithm\b/;
  if (reasoningSignals.test(lower)) {
    return 'reasoning';
  }
  return 'fast-chat';
}
