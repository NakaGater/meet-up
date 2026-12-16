import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['src/core/{board,wire,view,nudges,replay,auth}.test.ts'], restoreMocks: true },
});
