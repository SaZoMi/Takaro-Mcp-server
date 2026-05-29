import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { registerDiscoveryTools } from './tools/discovery.js';
import { registerFilesystemTools } from './tools/filesystem.js';
import { registerDeploymentTools } from './tools/deployment.js';
import { registerTestingTools } from './tools/testing.js';
import { registerPlayerActionTools } from './tools/player-actions.js';
import { registerEventsExtendedTools } from './tools/events-extended.js';
import { registerModuleComponentTools } from './tools/module-components.js';
import { registerShopTools } from './tools/shop.js';
import { registerMonitoringTools } from './tools/monitoring.js';
import { registerIntegrationTools } from './tools/integrations.js';
import { registerResources } from './resources/index.js';
import { registerAFKCheckerPrompt } from './prompts/AFKChecker.js';
import { registerBannedItemsPrompt } from './prompts/BannedItems.js';
import { registerServerMessagesPrompt } from './prompts/serverMessages.js';
import { registerHighPingKickerPrompt } from './prompts/highPingKicker.js';
import { registerChatBridgePrompt } from './prompts/chatBridge.js';
import { registerEconomyUtilsPrompt } from './prompts/economyUtils.js';
import { registerMiniGamesPrompt } from './prompts/miniGames.js';
import { registerLobbyAndBackPrompt } from './prompts/lobbyandback.js';
import { registerWhitelistingPrompt } from './prompts/Whitelisting.js';
import { registerBuffManagerPrompt } from './prompts/BuffManager.js';
import { registerGeneralStockMarketPrompt } from './prompts/GeneralstockMarket.js';
import { getLangfuse } from './utils/langfuse.js';
import { deriveScores } from './utils/eval-metrics.js';
import type { ToolCallRecord } from './utils/stream-parser.js';

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

// ---------------------------------------------------------------------------
// Per-request async context — set before every transport.handleRequest() call
// so tool handlers can look up the current sessionId.
// ---------------------------------------------------------------------------
const requestContext = new AsyncLocalStorage<{ sessionId: string }>();

// ---------------------------------------------------------------------------
// Session accumulator — persists across HTTP requests for the same session
// ---------------------------------------------------------------------------

interface SessionRecord {
  /** Langfuse parent trace for the whole module-build session */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  trace: any;
  traceId: string;
  toolCalls: ToolCallRecord[];
  startTime: number;
  lastActivity: number;
  scored: boolean;
  /**
   * Timer armed after bot_action(action:"delete") completes. The trace is kept
   * open until either (a) the timer fires, (b) the transport closes, or
   * (c) a DELETE /mcp arrives — whichever comes first. New tool activity
   * cancels the timer so we don't close mid-workflow if the bot is deleted
   * and recreated.
   */
  pendingFinalize?: NodeJS.Timeout;
}

/** How long (ms) a session can be idle before auto-finalization. */
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Grace period after bot_action(delete) before the trace is finalized.
 * Long enough for: (a) the client's final assistant message to flush, and
 * (b) the eval-runner to post tokens/usage to the same Langfuse session.
 * Short enough that abandoned sessions don't hang around for the full TTL.
 */
const FINALIZE_GRACE_MS = 90 * 1000;

/** Accumulated tool-call data per session — keyed by MCP sessionId. */
const sessionData = new Map<string, SessionRecord>();

/** MCP server+transport pairs kept alive for stateful session routing. */
const mcpTransports = new Map<string, {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  created: number;
  /**
   * Langfuse session ID for this MCP session. Normally equals the MCP
   * sessionId (UUID), but is overridden when an eval-hint is registered
   * before the session starts so the eval-runner trace and the MCP tool-call
   * trace land in the same Langfuse session.
   */
  langfuseSessionId: string;
  /** Short model name from the eval-hint (e.g. "opus", "haiku", "sonnet"). */
  model?: string;
  /** Module directory name from the eval-hint (e.g. "build-banned-items-opus-2605281500"). */
  moduleName?: string;
}>();

// ---------------------------------------------------------------------------
// Eval-hint queue — links headless eval runs to MCP session traces
// ---------------------------------------------------------------------------

interface EvalHint {
  langfuseSessionId: string;
  model?: string;
  promptName?: string;
  moduleName?: string;
  registeredAt: number;
}

/**
 * FIFO queue of hints registered by the eval-runner before spawning Claude.
 * Each new MCP session pops the front of the queue (if the hint is still
 * fresh) and uses its langfuseSessionId instead of the random MCP UUID.
 *
 * Sequential eval runs are safe because Claude is spawned immediately after
 * each hint is registered and the loop waits for the process to exit before
 * registering the next hint — so there is at most one pending hint at a time.
 */
const pendingHints: EvalHint[] = [];

/** How long (ms) a hint remains valid. Claude almost always connects within
 *  a few seconds; 30 s is generous while still preventing stale hints from
 *  being consumed by unrelated interactive sessions. */
const HINT_TTL_MS = 30_000;

function popFreshHint(): EvalHint | undefined {
  const now = Date.now();
  // Discard hints that have sat in the queue past their TTL.
  while (pendingHints.length > 0 && now - pendingHints[0]!.registeredAt > HINT_TTL_MS) {
    pendingHints.shift();
  }
  return pendingHints.shift();
}

// ---------------------------------------------------------------------------
// Langfuse session helpers
// ---------------------------------------------------------------------------

function getOrCreateSessionRecord(
  lf: NonNullable<ReturnType<typeof getLangfuse>>,
  sessionId: string,
): SessionRecord {
  let record = sessionData.get(sessionId);
  if (!record) {
    // Use the Langfuse session ID stored on the transport entry — this may
    // differ from the MCP sessionId when an eval-hint was registered.
    const entry = mcpTransports.get(sessionId);
    const langfuseSessionId = entry?.langfuseSessionId ?? sessionId;
    // When linked to an eval run the sessionId is "runName:promptName" — use
    // the promptName part (plus model shortname) as the trace name so it is
    // identifiable in Langfuse. Falls back to 'module-build-session' for
    // plain interactive sessions.
    const isEvalSession = langfuseSessionId !== sessionId;
    const promptPart = isEvalSession ? langfuseSessionId.split(':').slice(1).join(':') : '';
    const modelPart = entry?.model ?? '';
    const traceName = isEvalSession
      ? `eval:${promptPart}${modelPart ? `:${modelPart}` : ''}`
      : 'module-build-session';
    const trace = lf.trace({
      name: traceName,
      sessionId: langfuseSessionId,
      tags: isEvalSession ? ['eval-session', 'takaro-mcp'] : ['interactive-session', 'takaro-mcp'],
      metadata: { source: 'mcp-server', mcpSessionId: sessionId },
    });
    record = {
      trace,
      traceId: trace.id,
      toolCalls: [],
      startTime: Date.now(),
      lastActivity: Date.now(),
      scored: false,
    };
    sessionData.set(sessionId, record);
  } else {
    record.lastActivity = Date.now();
    // Any new activity cancels a pending finalize — e.g., bot was deleted
    // then recreated, or the agent is still working after cleanup.
    if (record.pendingFinalize) {
      clearTimeout(record.pendingFinalize);
      record.pendingFinalize = undefined;
    }
  }
  return record;
}

/**
 * Arm (or re-arm) the deferred-finalize timer for a session.
 * Called after the canonical end-of-workflow signal (bot_action delete) so
 * the trace stays open long enough for the client's last assistant message
 * to flush and for the eval-runner to attach token usage.
 */
function schedulePendingFinalize(
  lf: NonNullable<ReturnType<typeof getLangfuse>>,
  sessionId: string,
): void {
  const record = sessionData.get(sessionId);
  if (!record || record.scored) return;
  if (record.pendingFinalize) clearTimeout(record.pendingFinalize);
  record.pendingFinalize = setTimeout(() => {
    finalizeSession(lf, sessionId, 'delete');
  }, FINALIZE_GRACE_MS);
  record.pendingFinalize.unref?.();
}

function finalizeSession(
  lf: NonNullable<ReturnType<typeof getLangfuse>>,
  sessionId: string,
  reason: 'cleanup' | 'ttl' | 'delete',
): void {
  const record = sessionData.get(sessionId);
  if (!record || record.scored) return;
  record.scored = true;
  if (record.pendingFinalize) {
    clearTimeout(record.pendingFinalize);
    record.pendingFinalize = undefined;
  }

  const durationMs = Date.now() - record.startTime;

  // Build a RunResult-compatible object (zero out fields unavailable from MCP)
  const fakeRunResult = {
    toolCalls: record.toolCalls,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    finalResult: {
      subtype: 'success',
      isError: false,
      numTurns: 0,
      durationMs,
      totalCostUsd: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
    startTime: new Date(record.startTime).toISOString(),
    reasoningTokens: 0,
  };

  const scores = deriveScores(fakeRunResult);

  // Scores the MCP server cannot compute — always 0 because the server has no
  // visibility into token usage, cost, or LLM turn counts. These are posted
  // with real values by the eval-runner's postToLangfuse; omitting them here
  // prevents duplicate entries with incorrect zero values in Langfuse.
  const TOKEN_COST_SCORES = new Set([
    'total_tokens',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'cost_usd',
    'num_turns',
  ]);

  // Post each numeric score to the parent trace
  for (const [key, value] of Object.entries(scores)) {
    if (TOKEN_COST_SCORES.has(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      lf.score({
        traceId: record.traceId,
        name: key,
        value,
        comment: `source=mcp-server reason=${reason}`,
      });
    }
  }

  // Update parent trace with output summary
  record.trace.update({
    output: {
      success: scores.success,
      functional_test_passed: scores.functional_test_passed,
      install_success: scores.install_success,
      tool_call_count: scores.tool_call_count,
      error_count: scores.error_count,
    },
    metadata: {
      durationMs,
      toolCallCount: record.toolCalls.length,
      finalizedReason: reason,
      tool_distribution: scores.tool_distribution,
    },
  });

  sessionData.delete(sessionId);
  lf.flushAsync().catch(() => {});
}

// TTL cleanup: check every 5 minutes and finalize stale sessions.
setInterval(() => {
  const lf = getLangfuse();
  if (!lf) return;
  const now = Date.now();
  for (const [id, record] of sessionData) {
    if (!record.scored && now - record.lastActivity > SESSION_TTL_MS) {
      finalizeSession(lf, id, 'ttl');
    }
  }
  // Also evict stale transports. Closing the transport fires its onclose
  // hook, which finalizes any still-open session trace and removes the
  // entry from mcpTransports — so do NOT pre-delete here.
  for (const [, entry] of mcpTransports) {
    if (now - entry.created > SESSION_TTL_MS) {
      entry.transport.close().catch(() => {});
    }
  }
}, 5 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Tracing patch — wraps every registered tool with Langfuse instrumentation
// ---------------------------------------------------------------------------

/**
 * Patches server.tool() so every tool call is recorded as a span under the
 * session's parent trace. When the final cleanup tool (bot_action delete) fires,
 * the session is finalized: scores are computed via deriveScores() and posted
 * to the parent trace.
 *
 * No-ops when Langfuse keys are absent.
 */
function patchWithTracing(server: McpServer): void {
  const lf = getLangfuse();
  if (!lf) return;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const original = (server as any).tool.bind(server);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = (toolName: string, description: string, schema: unknown, handler: ToolHandler) => {
    const traced: ToolHandler = async (args) => {
      const sessionId = requestContext.getStore()?.sessionId;
      const session = sessionId ? getOrCreateSessionRecord(lf, sessionId) : null;

      // Attach span to the session parent trace (or create a standalone trace if no session)
      const span = session
        ? session.trace.span({ name: toolName, input: args })
        : lf.trace({ name: `mcp:${toolName}`, input: args, sessionId, tags: [toolName] }).span({ name: toolName, input: args });

      const timestamp = new Date().toISOString();

      try {
        const result = await handler(args);
        span.end({ output: result });

        if (session) {
          session.toolCalls.push({
            id: randomUUID(),
            name: toolName,
            input: args,
            output: (() => { try { return JSON.stringify(result); } catch { return String(result); } })(),
            isError: false,
            timestamp,
          });

          // bot_action(action:"delete") is the canonical end-of-workflow signal,
          // but we DEFER the actual finalize: the client still has to flush its
          // last assistant message (with token usage) and the eval-runner posts
          // its own generation to the same Langfuse session after Claude exits.
          // The trace also closes earlier if transport.onclose fires or DELETE
          // /mcp arrives.
          if (toolName === 'bot_action' && (args as Record<string, unknown>)['action'] === 'delete') {
            schedulePendingFinalize(lf, sessionId!);
          }
        }

        lf.flushAsync().catch(() => {});
        return result;
      } catch (err) {
        span.end({ level: 'ERROR', statusMessage: String(err) });

        if (session) {
          session.toolCalls.push({
            id: randomUUID(),
            name: toolName,
            input: args,
            output: String(err),
            isError: true,
            timestamp,
          });
        }

        lf.flushAsync().catch(() => {});
        throw err;
      }
    };
    return original(toolName, description, schema, traced);
  };
}

// ---------------------------------------------------------------------------
// McpServer factory — one instance per session (stateful mode)
// ---------------------------------------------------------------------------

function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'takaro', version: '1.0.0' });
  patchWithTracing(server);

  // Ping — used to verify the server is reachable
  server.tool('ping', 'Health check. Returns { ok: true } if the MCP server is running.', {}, async () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, server: 'takaro-mcp', version: '1.0.0' }) }],
  }));

  registerDiscoveryTools(server);
  registerFilesystemTools(server);
  registerDeploymentTools(server);
  registerTestingTools(server);
  registerPlayerActionTools(server);
  registerEventsExtendedTools(server);
  registerModuleComponentTools(server);
  registerShopTools(server);
  registerMonitoringTools(server);
  registerIntegrationTools(server);
  registerResources(server);
  registerAFKCheckerPrompt(server);
  registerBannedItemsPrompt(server);
  registerServerMessagesPrompt(server);
  registerHighPingKickerPrompt(server);
  registerChatBridgePrompt(server);
  registerEconomyUtilsPrompt(server);
  registerMiniGamesPrompt(server);
  registerLobbyAndBackPrompt(server);
  registerWhitelistingPrompt(server);
  registerBuffManagerPrompt(server);
  registerGeneralStockMarketPrompt(server);

  return server;
}

// ---------------------------------------------------------------------------
// HTTP server — stateful session routing
// ---------------------------------------------------------------------------

export function startHttpServer(port = 3000): void {
  const app = express();
  app.use(express.json());

  /**
   * Returns the session ID for a request.
   * - If the client sends `mcp-session-id`, reuse it (existing session).
   * - Otherwise generate a new one (first request of a new session).
   */
  function resolveSessionId(req: Request): string {
    return (req.headers['mcp-session-id'] as string | undefined)
      ?? (req.headers['x-session-id'] as string | undefined)
      ?? randomUUID();
  }

  /**
   * Get or create the server+transport pair for a session.
   * On first call (new sessionId) a fresh McpServer is created and connected;
   * subsequent calls with the same sessionId reuse the existing pair so the MCP
   * session state (and Langfuse session trace) remains consistent.
   */
  async function getOrCreateTransport(sessionId: string): Promise<{
    server: McpServer;
    transport: StreamableHTTPServerTransport;
    isNew: boolean;
  }> {
    const existing = mcpTransports.get(sessionId);
    if (existing) {
      return { server: existing.server, transport: existing.transport, isNew: false };
    }

    const server = createMcpServer();
    // sessionIdGenerator returns the already-decided sessionId so the transport
    // sends it back to the client in the mcp-session-id response header.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
    });
    // SDK-level "session is done" signal — fires when the transport is closed
    // for any reason (DELETE /mcp, client disconnect, server shutdown). This is
    // the right hook to finalize tracing on, not the per-response 'close'.
    transport.onclose = () => {
      const lf2 = getLangfuse();
      if (lf2 && sessionData.has(sessionId)) {
        finalizeSession(lf2, sessionId, 'cleanup');
      }
      mcpTransports.delete(sessionId);
    };
    await server.connect(transport);

    // Pop a fresh hint registered by the eval-runner (if any). Use its
    // langfuseSessionId so this session's tool-call trace lands in the same
    // Langfuse session as the eval-runner's token generation trace.
    // Falls back to the MCP sessionId (UUID) when no hint is present, which
    // is the normal behaviour for interactive Claude Code sessions.
    const hint = popFreshHint();
    const langfuseSessionId = hint?.langfuseSessionId ?? sessionId;
    if (hint) {
      console.log(`[langfuse] session ${sessionId} linked to eval session "${langfuseSessionId}" (prompt: ${hint.promptName ?? 'unknown'}, model: ${hint.model ?? 'unknown'})`);
    }

    mcpTransports.set(sessionId, { server, transport, created: Date.now(), langfuseSessionId, model: hint?.model, moduleName: hint?.moduleName });
    return { server, transport, isNew: true };
  }

  // POST /eval-hint — called by the eval-runner before spawning each Claude
  // subprocess so the resulting MCP session uses a deterministic Langfuse
  // session ID instead of the random mcp-session-id UUID.
  app.post('/eval-hint', (req: Request, res: Response) => {
    const { langfuseSessionId, model, promptName, moduleName } = req.body as {
      langfuseSessionId?: string;
      model?: string;
      promptName?: string;
      moduleName?: string;
    };
    if (!langfuseSessionId || typeof langfuseSessionId !== 'string') {
      res.status(400).json({ error: 'langfuseSessionId is required' });
      return;
    }
    pendingHints.push({ langfuseSessionId, model, promptName, moduleName, registeredAt: Date.now() });
    console.log(`[langfuse] eval-hint queued: "${langfuseSessionId}" (queue length: ${pendingHints.length})`);
    res.status(200).json({ queued: true, queueLength: pendingHints.length });
  });

  // POST: client → server messages (tool calls, initialize, etc.)
  app.post('/mcp', async (req: Request, res: Response) => {
    // Disable socket timeout so long-polling tools (poll_events ~30 s) don't drop.
    req.socket.setTimeout(0);

    const sessionId = resolveSessionId(req);
    await requestContext.run({ sessionId }, async () => {
      try {
        const { transport } = await getOrCreateTransport(sessionId);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ERR_HTTP_HEADERS_SENT') return;
        if (!res.headersSent) res.status(500).json({ error: String(err) });
      }
    });
  });

  // GET: server → client SSE channel (server-initiated messages / streaming).
  // Do NOT close the transport when this single SSE response ends — in stateful
  // Streamable HTTP the client can disconnect and reopen the GET stream during a
  // session, and the transport must outlive any individual response. The
  // transport is closed by DELETE /mcp, TTL eviction, or transport.onclose.
  app.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = resolveSessionId(req);
    await requestContext.run({ sessionId }, async () => {
      try {
        const { transport } = await getOrCreateTransport(sessionId);
        await transport.handleRequest(req, res);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ERR_HTTP_HEADERS_SENT') return;
        if (!res.headersSent) res.status(500).json({ error: String(err) });
      }
    });
  });

  // DELETE: session teardown — let the transport handle the protocol-level
  // close (which fires transport.onclose, which finalizes the trace and
  // evicts from mcpTransports). We do NOT call finalizeSession directly here
  // because the onclose hook is the single source of truth for both
  // client-initiated DELETEs and disconnect-triggered closes.
  app.delete('/mcp', async (req: Request, res: Response) => {
    const sessionId = resolveSessionId(req);
    const entry = mcpTransports.get(sessionId);
    if (!entry) {
      // Unknown session — nothing to tear down. Still respond 200 so clients
      // that DELETE after a session has already been TTL-evicted don't error.
      res.status(200).end();
      return;
    }
    try {
      await entry.transport.handleRequest(req, res);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ERR_HTTP_HEADERS_SENT') return;
      if (!res.headersSent) res.status(500).json({ error: String(err) });
    }
  });

  app.listen(port, () => {
    console.log(`Takaro MCP server listening on http://localhost:${port}/mcp`);
    console.log('Connect with: npx @modelcontextprotocol/inspector http://localhost:3000/mcp');
  });
}
