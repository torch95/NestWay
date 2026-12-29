import { createInterface } from 'node:readline';
import { executeTool, listToolDefinitions } from '@nestway/agent';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'nestway-skill-mcp',
  version: '1.2.26',
};

const KNOWN_TOOL_NAMES = new Set(listToolDefinitions().map((t) => t.name));

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function sendJsonRpc(payload: Record<string, unknown>): void {
  // STRICT RULE: stdout MUST contain ONLY single-line JSON-RPC 2.0 messages terminated by '\n'.
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendError(id: string | number | null, code: number, message: string): void {
  sendJsonRpc({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function handleLine(rawLine: string): void {
  const trimmed = rawLine.trim();
  if (!trimmed) return;

  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }

  if (!isPlainObject(msg)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const req = msg as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const hasValidId =
    hasId &&
    (typeof req.id === 'string' || (typeof req.id === 'number' && Number.isFinite(req.id)));

  if (hasId && !hasValidId) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  const id = hasValidId ? (req.id as string | number) : null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    if (hasId) {
      sendError(id, -32600, 'Invalid Request');
    }
    return;
  }

  const method = req.method;

  // Notifications (no 'id' field) MUST NEVER emit a response.
  if (!hasId) {
    if (method === 'notifications/initialized') {
      return;
    }
    // Ignore all other notifications silently.
    return;
  }

  switch (method) {
    case 'initialize':
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;

    case 'ping':
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {},
      });
      return;

    case 'tools/list':
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          tools: listToolDefinitions(),
        },
      });
      return;

    case 'tools/call': {
      if (!isPlainObject(req.params)) {
        sendError(id, -32602, 'Invalid params: expected object with name');
        return;
      }
      const toolName = req.params.name;
      if (typeof toolName !== 'string' || !KNOWN_TOOL_NAMES.has(toolName as never)) {
        sendError(
          id,
          -32602,
          typeof toolName === 'string'
            ? `Unknown tool: ${toolName}`
            : 'Invalid params: missing or non-string tool name'
        );
        return;
      }

      const toolArgs = req.params.arguments === undefined ? {} : req.params.arguments;
      const result = executeTool(toolName, toolArgs);

      if (result.ok) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result.data) }],
            isError: false,
          },
        });
      } else {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: result.error.message,
                  code: result.error.code,
                }),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    default:
      sendError(id, -32601, `Method not found: ${method}`);
      return;
  }
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});

rl.on('line', (line) => {
  try {
    handleLine(line);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[nestway-mcp] unhandled error: ${message}\n`);
  }
});

rl.on('close', () => {
  process.exit(0);
});
