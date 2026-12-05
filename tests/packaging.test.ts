import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  listRegisteredTools,
} from '@chrischall/mcp-utils/test';
import type { McpServer } from '@modelcontextprotocol/server';
import { registerAuthTools } from '../src/tools/auth.js';
import { registerAccountTools } from '../src/tools/account.js';
import { registerAppointmentTools } from '../src/tools/appointments.js';
import { registerScheduleTools } from '../src/tools/schedule.js';
import { registerBillingTools } from '../src/tools/billing.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerHealthcheckTools } from '../src/tools/health.js';
import { makeClient } from './helpers.js';

const root = join(import.meta.dirname, '..');
const readJson = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));

describe('packaging and release files (mcp-utils /test kit)', () => {
  it('meets the publish-time invariants: repository url, files, .mcp.json, server.json, manifest schema', () => {
    // files must carry skills and mint.yaml: mcp-host reads mint.yaml out of
    // the published tarball, and a 404 there silently falls back to inference.
    expect(checkPackaging({ root })).toEqual([]);
  });

  it('keeps every version-bearing file equal to package.json and registered in release-please', () => {
    expect(checkReleaseFiles({ root, versionFiles: ['src/version.ts'] })).toEqual([]);
  });

  it('lists exactly the registered tools in manifest.json, in both directions', async () => {
    // A tool missing from manifest.json is invisible to an mcpb host even
    // though the server answers it — nothing else reads that file.
    const { client } = makeClient();
    const registered = await listRegisteredTools(
      [
        registerAuthTools,
        registerAccountTools,
        registerAppointmentTools,
        registerScheduleTools,
        registerBillingTools,
        registerDocumentTools,
        registerHealthcheckTools,
      ].map((register) => (server: McpServer) => register(server, client))
    );
    expect(checkManifestRoster({ root, registered })).toEqual([]);
  });
});

describe('repo-specific packaging decisions', () => {
  it('keeps the mcpb runtime floor on an LTS node, not the CI node', () => {
    expect(readJson('manifest.json').compatibility.runtimes.node).toBe('>=22.5');
  });

  it('points the plugin at the skills directory so both skills are discovered', () => {
    expect(readJson('.claude-plugin/plugin.json').skills).toBe('./skills/');
  });

  it('agrees on the registry name', () => {
    expect(readJson('server.json').name).toBe(readJson('package.json').mcpName);
  });
});
