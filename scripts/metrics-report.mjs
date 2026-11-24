// 로컬 집계. Firestore 에뮬레이터의 턴 문서에서 docs/observability.md 3절의 수치를 계산한다.
// 배포 환경에서는 같은 질문을 bigquery/queries.sql로 한다.
import { percentile } from './lib.mjs';

const pct = (n, d) => (d === 0 ? '-' : `${((n / d) * 100).toFixed(1)}%`);
const avg = (xs) => (xs.length === 0 ? '-' : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length));

export async function collectTurns(db) {
  const snap = await db.collectionGroup('turns').get();
  return snap.docs.map((d) => d.data()).filter((t) => t.status !== 'streaming');
}

export function summarize(turns) {
  const completed = turns.filter((t) => t.status === 'completed');
  const failed = turns.filter((t) => t.status === 'failed');
  const withMetrics = completed.filter((t) => t.metrics);
  const ttft = withMetrics.map((t) => t.metrics.ttftMs).filter((v) => v !== null && v !== undefined);
  const duration = withMetrics.map((t) => t.metrics.durationMs);
  const noTools = withMetrics.filter((t) => t.metrics.toolCalls === 0).map((t) => t.metrics.ttftMs).filter((v) => v !== null);
  const usedTools = withMetrics.filter((t) => t.metrics.toolCalls > 0).map((t) => t.metrics.ttftMs).filter((v) => v !== null);
  const errors = {};
  for (const t of failed) errors[t.error?.code ?? 'unknown'] = (errors[t.error?.code ?? 'unknown'] ?? 0) + 1;
  const llmCalls = turns.reduce((a, t) => a + (t.metrics?.llmCalls ?? 0), 0);
  const llmRetries = turns.reduce((a, t) => a + (t.metrics?.llmRetries ?? 0), 0);
  const byPlan = {};
  for (const t of turns) {
    const p = (byPlan[t.plan] ??= { turns: 0, tokens: 0 });
    p.turns++;
    p.tokens += (t.usage?.inputTokens ?? 0) + (t.usage?.outputTokens ?? 0);
  }
  return [
    ['끝난 턴', `${turns.length} (완료 ${completed.length}, 실패 ${failed.length})`],
    ['실패율', `${pct(failed.length, turns.length)}  ${Object.entries(errors).map(([k, v]) => `${k} ${v}`).join(', ')}`],
    ['다시 생성한 턴', `${turns.filter((t) => t.attempt >= 2).length} (${pct(turns.filter((t) => t.attempt >= 2).length, turns.length)})`],
    ['첫 글 조각까지', `p50 ${percentile(ttft, 50)}ms / p95 ${percentile(ttft, 95)}ms`],
    ['  도구 안 부른 턴', `p50 ${percentile(noTools, 50)}ms (${noTools.length}턴)`],
    ['  도구 부른 턴', `p50 ${percentile(usedTools, 50)}ms (${usedTools.length}턴)`],
    ['생성 전체 시간', `p50 ${percentile(duration, 50)}ms / p95 ${percentile(duration, 95)}ms`],
    ['LLM 호출', `${llmCalls}회, 그중 재시도 ${llmRetries}회 (${pct(llmRetries, llmCalls)})`],
    ['턴당 저장 이벤트', `평균 ${avg(withMetrics.map((t) => t.metrics.eventCount))}개`],
    ['턴당 토큰', `입력 평균 ${avg(completed.map((t) => t.usage.inputTokens))} / 출력 평균 ${avg(completed.map((t) => t.usage.outputTokens))}`],
    ...Object.entries(byPlan).map(([plan, v]) => [`구독 상태 ${plan}`, `${v.turns}턴, 토큰 ${v.tokens}`]),
  ];
}

export function printReport(rows) {
  console.log('| 항목 | 값 |\n|---|---|');
  for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
}
