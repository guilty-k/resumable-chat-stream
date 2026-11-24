export interface EvalCheck { name: string; ok: boolean; detail: string }
export function leaksEpisode(text: string, episode: { episode: number; title: string; summary: string }): string | null;
export function scoreCase(c: Record<string, any>, result: Record<string, any>, episodes: { episode: number; title: string; summary: string }[]): EvalCheck[];
export function summarize(scored: { id: string; checks: EvalCheck[] }[]): Map<string, { pass: number; total: number; failed: string[] }>;
