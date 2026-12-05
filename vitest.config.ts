import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// Coverage-enforced: `npm run test:coverage` (wired into CI) fails the build
// on any regression below 100%. Genuinely-unreachable defensive branches are
// excluded inline with `/* v8 ignore next */`. The fleet preset already
// excludes `**/.claude/**` (agent worktrees); `**/worktrees/**` also covers a
// manual `git worktree add` into the tree.
export default defineFleetConfig({
  coverage100: true,
  exclude: ['**/worktrees/**'],
});
