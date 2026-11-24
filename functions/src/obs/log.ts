import { logger } from 'firebase-functions';

/**
 * 구조화 로그. Cloud Logging에서 jsonPayload가 되고, 로그 싱크로 BigQuery에 그대로 적재할 수 있다.
 * 사용자 메시지와 답의 본문은 남기지 않는다(길이·토큰 수만).
 */
export function logEvent(event: string, fields: Record<string, unknown>, severity: 'info' | 'warn' | 'error' = 'info'): void {
  logger[severity](event, { event, ...fields });
}
