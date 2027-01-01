import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerKtxContextTools } from './context-tools.js';
import type { KtxMcpServerDeps, KtxMcpServerLike } from './types.js';

/** @internal */
export function createKtxMcpServer(deps: KtxMcpServerDeps): KtxMcpServerDeps['server'] {
  if (deps.contextTools) {
    registerKtxContextTools({
      server: deps.server,
      ports: deps.contextTools,
      userContext: deps.userContext,
      projectDir: deps.projectDir,
      io: deps.io,
      logger: deps.logger,
      getClientInfo: deps.getClientInfo,
    });
  }

  return deps.server;
}

// Reaches every MCP client, including agents without the installed ktx-analytics skill.
const SERVER_INSTRUCTIONS = [
  'ktx holds the context for the databases configured in this project: table and column descriptions, semantic-layer sources with joins and measures, and wiki pages with business rules.',
  'For a question about this data, call discover_data first; it searches all of these at once. Then read the hits with entity_details (tables and columns), sl_read_source (semantic layer), or wiki_read (wiki pages) before you write a query.',
].join(' ');

export function createDefaultKtxMcpServer(
  deps: Omit<KtxMcpServerDeps, 'server'> & { name?: string; version: string },
): McpServer {
  const server = new McpServer(
    { name: deps.name ?? 'ktx', version: deps.version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  createKtxMcpServer({
    server: server as KtxMcpServerLike,
    userContext: deps.userContext,
    contextTools: deps.contextTools,
    projectDir: deps.projectDir,
    io: deps.io,
    logger: deps.logger,
    // The SDK populates the client identity after the initialize handshake, so
    // read it lazily at emit time rather than at registration (undefined here).
    getClientInfo: () => server.server.getClientVersion(),
  });
  return server;
}
