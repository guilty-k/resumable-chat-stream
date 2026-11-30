import { config } from '../config';
import { db } from '../firebase';
import { FakeLlm } from './fake';
import { createGeminiLlm } from './gemini';
import type { LlmProvider } from './types';

export const FAKE_CALLS_COLLECTION = '_fakeLlmCalls';

let cached: LlmProvider | undefined;

export function llm(): LlmProvider {
  if (cached) return cached;
  switch (config.llmProvider) {
    case 'fake':
      cached = new FakeLlm({
        chunkDelayMs: config.fakeChunkDelayMs,
        recordCall: async (call) => {
          await db().collection(FAKE_CALLS_COLLECTION).add({ ...call, at: new Date() });
        },
      });
      return cached;
    case 'gemini':
      cached = createGeminiLlm();
      return cached;
    default:
      throw new Error(`지원하지 않는 LLM_PROVIDER: ${config.llmProvider}`);
  }
}
