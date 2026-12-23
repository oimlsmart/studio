import { handleModelsApi } from './api/models.ts';
import type { ModelsApiEnv } from './api/models.ts';
import { handleMcpRequest } from './mcp/server.ts';
import { createCoreRouter } from './router.ts';
import type { CoreRouterOptions } from './router.ts';
import type { ExtraRouteHandler, WorkerEnv } from './types.ts';

function stripStudioPrefix(request: Request): Request {
  const url = new URL(request.url);
  if (url.pathname === '/studio' || url.pathname.startsWith('/studio/')) {
    url.pathname = url.pathname === '/studio' ? '/' : url.pathname.slice('/studio'.length);
    return new Request(url.toString(), request);
  }
  return request;
}

const modelsAndMcpHandlers: ExtraRouteHandler[] = [
  async (request: Request, env: WorkerEnv): Promise<Response | null> => {
    const normalized = stripStudioPrefix(request);
    return handleModelsApi(normalized, env as unknown as ModelsApiEnv);
  },
  async (request: Request, env: WorkerEnv): Promise<Response | null> => {
    const normalized = stripStudioPrefix(request);
    return handleMcpRequest(normalized, env as unknown as ModelsApiEnv);
  },
];

export function createStudioWorker(options?: Omit<CoreRouterOptions, 'extraHandlers'>) {
  const handler = createCoreRouter({
    ...options,
    extraHandlers: modelsAndMcpHandlers,
  });

  return {
    fetch(request: Request, env: WorkerEnv): Promise<Response> {
      return handler(request, env);
    },
  };
}

const worker = createStudioWorker();

export default worker;
