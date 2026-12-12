import { AsyncLocalStorage } from 'node:async_hooks';
import type { CapturePolicy } from './redact.js';
import { UsageLedger } from './ledger.js';
import type { PriceRule } from './pricing.js';

/** Per-run state shared by the agent loop, the traced LLM client and tools. */
export interface RunState {
  ledger: UsageLedger;
  capture: CapturePolicy;
  /** Price rules for models Langfuse can't price. Undefined means DEFAULT_PRICES. */
  pricing?: PriceRule[];
  /** Shared by reference so copies made for tool scopes keep counting. */
  counter: { llmStep: number };
  /** Set while a tool executes, so model calls it makes are attributed to it. */
  currentTool?: string;
}

const store = new AsyncLocalStorage<RunState>();

export const runWith = <T>(state: RunState, fn: () => T): T => store.run(state, fn);
export const currentRun = (): RunState | undefined => store.getStore();

/** Runs `fn` with `currentTool` set. */
export function withTool<T>(tool: string, fn: () => T): T {
  const state = store.getStore();
  if (!state) return fn();
  return store.run({ ...state, currentTool: tool }, fn);
}
