/** 스트림을 시작하기 전에 HTTP 상태 코드로 돌려주는 오류. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

/** 임대를 잃었다. 다른 요청이 이 턴의 생성을 넘겨받았으므로 아무것도 더 쓰지 않고 물러난다. */
export class FencedError extends Error {
  constructor(reason: string) {
    super(`임대를 잃음: ${reason}`);
  }
}

/** 가짜 LLM이 "인스턴스가 죽었다"를 흉내 낼 때 던진다. 받은 쪽은 정리 없이 멈춘다. */
export class SimulatedCrash extends Error {
  constructor() {
    super('인스턴스 중단 흉내');
  }
}

/** Firestore ALREADY_EXISTS(gRPC 코드 6). */
export function isAlreadyExists(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 6 || code === 'already-exists';
}
