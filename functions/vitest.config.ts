import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 40_000,
    hookTimeout: 40_000,
    // 통합 테스트는 에뮬레이터 하나를 같이 쓰고 임대 시간에 민감하다. 파일을 차례로 돌린다.
    fileParallelism: false,
  },
});
