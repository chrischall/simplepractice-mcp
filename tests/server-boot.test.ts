import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// Boots the bin entry and the .mcpb bundle (from a directory with NO
// node_modules beside it) over a real stdio handshake. No practice is
// configured on purpose: the deferred-config-error pattern means the server
// must still boot and answer tools/list, which is the ordinary first-run
// state — the practice arrives with the sign-in link.
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  // A floor, not the exact count: PR CI runs the branch merged with main.
  minTools: 14,
  mustInclude: ['simplepractice_list_appointments', 'simplepractice_get_account'],
  blankEnv: ['SIMPLEPRACTICE_PRACTICE'],
});
