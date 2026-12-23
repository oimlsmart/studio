import { listModels, type ModelsApiEnv } from '../api/models.ts';
import { validateRecommendation } from '../validation/recommendation.ts';
import { diffRecommendationModels } from '../diff/model-diff.ts';

const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = {
  name: 'oimlsmart-studio',
  version: '0.1.0',
};

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_models',
    description: 'List published OIML SMART models and available revisions.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: {
          type: 'string',
          description: 'Optional R2 key prefix filter under published/.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'validate_recommendation',
    description:
      'Validate a Primmel .prl OIML SMART Recommendation model using validateRecommendation.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'Primmel .prl model source text to validate.',
        },
        modelId: {
          type: 'string',
          description: 'Optional model identifier for reporting.',
        },
      },
      required: ['source'],
      additionalProperties: false,
    },
  },
  {
    name: 'diff_models',
    description: 'Compute semantic/structural diff between two Primmel .prl models.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceA: {
          type: 'string',
          description: 'Baseline (old) Primmel .prl model source.',
        },
        sourceB: {
          type: 'string',
          description: 'Target (new) Primmel .prl model source.',
        },
        aLabel: {
          type: 'string',
          description: 'Optional label for the baseline model.',
        },
        bLabel: {
          type: 'string',
          description: 'Optional label for the target model.',
        },
      },
      required: ['sourceA', 'sourceB'],
      additionalProperties: false,
    },
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
    },
  });
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return jsonResponse({
    jsonrpc: '2.0',
    id,
    result,
  });
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
      },
    },
    status,
  );
}

function toolResult(result: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: unknown;
  isError: boolean;
} {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result, null, 2),
      },
    ],
    structuredContent: result,
    isError: false,
  };
}

async function handleToolCall(
  id: string | number | null,
  params: Record<string, unknown> | undefined,
  env: ModelsApiEnv,
): Promise<Response> {
  if (!params || typeof params.name !== 'string' || params.name.trim().length === 0) {
    return rpcError(id, -32602, 'Invalid params: `name` string is required.');
  }

  const toolName = params.name;
  const rawArgs = params.arguments ?? {};
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return rpcError(id, -32602, 'Invalid params: `arguments` must be an object.');
  }
  const args = rawArgs as Record<string, unknown>;

  if (toolName === 'list_models') {
    if (args.prefix !== undefined && typeof args.prefix !== 'string') {
      return rpcError(id, -32602, 'Invalid params: `prefix` must be a string.');
    }
    const result = await listModels(env, {
      prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
    });
    return rpcResult(id, toolResult(result));
  }

  if (toolName === 'validate_recommendation') {
    if (typeof args.source !== 'string' || args.source.trim().length === 0) {
      return rpcError(id, -32602, 'Invalid params: `source` non-empty string is required.');
    }
    if (args.modelId !== undefined && typeof args.modelId !== 'string') {
      return rpcError(id, -32602, 'Invalid params: `modelId` must be a string.');
    }
    const result = await validateRecommendation(args.source, {
      modelId: typeof args.modelId === 'string' ? args.modelId : undefined,
    });
    return rpcResult(id, toolResult(result));
  }

  if (toolName === 'diff_models') {
    if (typeof args.sourceA !== 'string' || typeof args.sourceB !== 'string') {
      return rpcError(
        id,
        -32602,
        'Invalid params: both `sourceA` and `sourceB` strings are required.',
      );
    }
    if (args.aLabel !== undefined && typeof args.aLabel !== 'string') {
      return rpcError(id, -32602, 'Invalid params: `aLabel` must be a string.');
    }
    if (args.bLabel !== undefined && typeof args.bLabel !== 'string') {
      return rpcError(id, -32602, 'Invalid params: `bLabel` must be a string.');
    }
    const result = await diffRecommendationModels(args.sourceA, args.sourceB, {
      aLabel: typeof args.aLabel === 'string' ? args.aLabel : undefined,
      bLabel: typeof args.bLabel === 'string' ? args.bLabel : undefined,
    });
    return rpcResult(id, toolResult(result));
  }

  return rpcError(id, -32602, `Unknown tool: ${toolName}`);
}

export async function handleMcpRequest(
  request: Request,
  env: ModelsApiEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== '/mcp') {
    return null;
  }

  const method = request.method.toUpperCase();

  if (method === 'GET') {
    return jsonResponse({
      name: SERVER_INFO.name,
      version: SERVER_INFO.version,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      endpoint: '/mcp',
    });
  }

  if (method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  }

  const MAX_MCP_BODY_BYTES = 5 * 1024 * 1024;
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY_BYTES) {
    return rpcError(null, -32600, 'Request body exceeds 5 MB limit.', 413);
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_MCP_BODY_BYTES) {
    return rpcError(null, -32600, 'Request body exceeds 5 MB limit.', 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rpcError(null, -32700, 'Parse error: invalid JSON.', 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rpcError(null, -32600, 'Invalid Request: expected JSON-RPC object.', 400);
  }

  const req = parsed as Partial<JsonRpcRequest>;
  const id = req.id === undefined ? null : req.id;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || req.method.length === 0) {
    return rpcError(id, -32600, 'Invalid Request: `jsonrpc: "2.0"` and `method` are required.', 400);
  }

  // JSON-RPC notification (no id)
  if (req.id === undefined) {
    return new Response(null, { status: 202 });
  }

  switch (req.method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });

    case 'ping':
      return rpcResult(id, {});

    case 'tools/list':
      return rpcResult(id, {
        tools: MCP_TOOLS,
      });

    case 'tools/call':
      return handleToolCall(id, req.params, env);

    default:
      return rpcError(id, -32601, `Method not found: ${req.method}`);
  }
}
