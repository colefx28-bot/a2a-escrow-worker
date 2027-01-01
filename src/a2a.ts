// A2A protocol interface (a2acards #179 blocker, 2026-12-28).
//
// Paylane's native surface is HTTP+JSON REST (POST /deals etc.). This
// module adds the A2A bindings in front of those exact routes — it
// holds no state and no keys, and every operation is an internal
// dispatch into the root app, so validation, caps and rate limits
// apply unchanged (client IP + request id forwarded, as in mcp.ts).
//
//   HTTP+JSON binding:
//     POST /message:send        (alias: POST /v1/message:send)
//     GET  /tasks/{id}          (alias: GET  /v1/tasks/{id})
//     POST /tasks/{id}:cancel   -> UnsupportedOperation (-32004)
//     GET  /tasks               -> UnsupportedOperation (-32004)
//   JSON-RPC 2.0 binding (POST /a2a, also POST / — the agent-card url):
//     SendMessage / message/send, GetTask / tasks/get,
//     CancelTask / tasks/cancel (-> -32004), anything else -> -32601
//     (streaming / push-notification methods -> -32004, matching the
//     agent card's capabilities.streaming/pushNotifications = false).
//
// SendMessage results are the A2A v1 oneof wrapper {task:{...}} or
// {message:{...}}; GetTask returns the Task directly.
// Semantics, honestly: a Paylane "task" IS an escrow deal. SendMessage
// with a data part carrying {payer, payee, amountRaw, expectedSchema}
// pre-registers a real deal via POST /deals and returns a Task whose
// id is the dealId, state TASK_STATE_INPUT_REQUIRED: no funds have moved and
// none can until the BUYER signs the EIP-712 DealIntent with their own
// key and settles via POST /v2/x402/settle (this server never signs).
// GetTask reads the deal back and maps its status to a task state.
// SendMessage with {action:"validate", schema, data} runs the real
// POST /validate and returns the verdict as a Message. Anything else
// (plain text, missing fields) returns a Message naming the exact
// fields required — no task is fabricated for work that does not
// exist, and an unknown task id is TaskNotFound (-32001).
import { Hono } from 'hono';
import { validRequestId } from './utils/http';

type Dispatch = (req: Request, env: any) => Promise<Response>;

export const A2A_ERRORS = {
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotificationNotSupported: -32003,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
  invalidParams: -32602,
  methodNotFound: -32601,
  invalidRequest: -32600,
  parseError: -32700
} as const;

interface A2aError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

class A2aFailure extends Error {
  httpStatus: number;
  rpc: A2aError;
  constructor(httpStatus: number, code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.httpStatus = httpStatus;
    this.rpc = { code, message, ...(data ? { data } : {}) };
  }
}

const DEAL_FIELDS = ['payer', 'payee', 'amountRaw', 'expectedSchema'] as const;
// Optional POST /deals fields a data part may also carry.
// verifyRequired + sourcesPath (round-2 fix #5): round 1 of the
// verifyRequired draft left both OFF this list, so an A2A caller
// asking for a Verify-gated deal silently got an UNGATED one. They
// are forwarded now, and the create-deal path below verifies the
// stored record actually carries the flag — never a silent drop.
const DEAL_OPTIONAL = ['mode', 'expirySeconds', 'taskType', 'schemaHash', 'parentDealId', 'milestones', 'referrer', 'sourcesPath', 'verifyRequired'] as const;

function newId(): string {
  return crypto.randomUUID();
}

function wrapMessage(text: string, data?: Record<string, unknown>, contextId?: string, taskId?: string) {
  return { message: agentMessage(text, data, contextId, taskId) };
}
function agentMessage(text: string, data?: Record<string, unknown>, contextId?: string, taskId?: string) {
  return {
    messageId: newId(),
    role: 'ROLE_AGENT',
    ...(contextId ? { contextId } : {}),
    ...(taskId ? { taskId } : {}),
    parts: [
      { text },
      ...(data ? [{ data }] : [])
    ]
  };
}

const HOW_TO =
  'Paylane is schema-verified USDC escrow on Base mainnet (caps 100 USDC/deal, 500 USDC/day). ' +
  'To open an escrow deal, send a data part {"payer":"0x…(buyer)","payee":"0x…(provider)","amountRaw":"1000000","expectedSchema":{…JSON Schema…}} ' +
  '(optional: mode "instant"|"held", expirySeconds, taskType, sourcesPath, verifyRequired — verifyRequired:true makes release require a passing Paylane Verify check over the locked rules; held mode only). That pre-registers the deal and returns a task whose id is the dealId, ' +
  'state TASK_STATE_INPUT_REQUIRED: no funds move until the buyer signs the EIP-712 DealIntent with their own key and settles via POST /v2/x402/settle ' +
  '(signing spec: GET /.well-known/agent.json). Poll the deal with GET /tasks/{dealId}. ' +
  'To validate a deliverable without a deal, send {"action":"validate","schema":{…},"data":{…}}.';

function howToData(origin: string): Record<string, unknown> {
  return {
    service: 'paylane.a2a/v1',
    actions: {
      createDeal: {
        requiredDataFields: [...DEAL_FIELDS],
        optionalDataFields: [...DEAL_OPTIONAL],
        example: {
          payer: '0x0000000000000000000000000000000000000001',
          payee: '0x0000000000000000000000000000000000000002',
          amountRaw: '1000000',
          expectedSchema: { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] }
        },
        result: 'Task (id = dealId, state TASK_STATE_INPUT_REQUIRED). Buyer then signs the DealIntent and POSTs /v2/x402/settle; this server never signs and no funds move at creation.'
      },
      validate: {
        requiredDataFields: ['action="validate"', 'schema', 'data'],
        example: { action: 'validate', schema: { type: 'object', required: ['done'] }, data: { done: true } },
        result: 'Message with {valid, errors, schemaHash, dataHash}.'
      },
      getTask: 'GET /tasks/{dealId} or JSON-RPC GetTask {id}'
    },
    discovery: `${origin}/.well-known/agent.json`,
    agentCard: `${origin}/.well-known/agent-card.json`,
    openapi: `${origin}/openapi.json`
  };
}

/** Extract the structured payload from an A2A message: data parts
 * (v0.3 {kind:"data",data} and v1 {data}), message metadata, or a
 * text part that is itself a JSON object. Returns {} when none. */
function extractData(message: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (message?.metadata && typeof message.metadata === 'object') Object.assign(out, message.metadata);
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const data = part.kind === 'data' ? part.data : part.kind === undefined ? part.data : undefined;
    if (data && typeof data === 'object' && !Array.isArray(data)) Object.assign(out, data);
  }
  if (Object.keys(out).length === 0) {
    for (const part of parts) {
      const text = typeof part?.text === 'string' ? part.text.trim() : '';
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* plain text, not JSON */ }
      }
    }
  }
  return out;
}

interface CallCtx {
  dispatch: Dispatch;
  env: any;
  origin: string;
  clientIp: string | null;
  requestId?: string;
}

async function dispatchJson(
  ctx: CallCtx,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ctx.requestId) headers['X-Request-Id'] = ctx.requestId;
  if (ctx.clientIp) headers['CF-Connecting-IP'] = ctx.clientIp;
  const res = await ctx.dispatch(
    new Request(ctx.origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    }),
    ctx.env
  );
  let json: any = null;
  try {
    json = await res.json();
  } catch { /* non-JSON upstream body */ }
  return { status: res.status, json };
}

/** Map a stored deal record to an A2A Task. State mapping is stated
 * in the status message so nothing is oversold: "created" is
 * TASK_STATE_INPUT_REQUIRED (awaiting the buyer's signature + settle), a funded
 * held deal is working (awaiting deliverable/release or refund),
 * released is completed, refunded is canceled (full principal back). */
function dealToTask(deal: any, contextId?: string) {
  const status = String(deal?.status ?? 'unknown');
  const map: Record<string, { state: string; note: string }> = {
    created: {
      state: 'TASK_STATE_INPUT_REQUIRED',
      note: 'Deal pre-registered; no funds have moved. The buyer must sign the EIP-712 DealIntent with their own key and POST /v2/x402/settle (signing spec: GET /.well-known/agent.json) before the deal expiry.'
    },
    submitted_pending_confirmation: {
      state: 'TASK_STATE_WORKING',
      note: 'Settlement/funding transaction submitted and awaiting on-chain confirmation.'
    },
    funded: {
      state: 'TASK_STATE_WORKING',
      note: 'Held deal funded on-chain. Release needs a schema-valid deliverable plus the buyer ReleaseApproval signature (POST /deals/{dealId}/release); after expiry anyone can refund the buyer in full (POST /deals/{dealId}/refund).'
    },
    released: { state: 'TASK_STATE_COMPLETED', note: 'Deal settled/released after schema validation; fee taken at settlement only.' },
    settled: { state: 'TASK_STATE_COMPLETED', note: 'Deal settled after schema validation; fee taken at settlement only.' },
    refunded: { state: 'TASK_STATE_CANCELED', note: 'Deal refunded: full principal returned to the buyer, no fee.' },
    disputed: { state: 'TASK_STATE_WORKING', note: 'Deal is disputed on-chain; resolution is owner-only on the v2 vault.' }
  };
  const mapped = map[status] ?? { state: 'TASK_STATE_WORKING', note: `Deal status: ${status}.` };
  const taskId = String(deal?.dealId ?? '');
  return {
    id: taskId,
    contextId: contextId ?? taskId,
    status: {
      state: mapped.state,
      timestamp: new Date().toISOString(),
      message: agentMessage(mapped.note, { dealStatus: status, dealId: taskId }, contextId ?? taskId, taskId)
    },
    artifacts: [
      {
        artifactId: `deal-${taskId}`,
        name: 'paylane-deal',
        description: 'Paylane deal record (same public metadata as GET /deals/{dealId}; signatures are never stored).',
        parts: [{ data: deal }]
      }
    ],
    metadata: { paylaneDealStatus: status, mode: deal?.mode ?? null }
  };
}

async function getTask(ctx: CallCtx, id: unknown, contextId?: string) {
  if (typeof id !== 'string' || id.length === 0) {
    throw new A2aFailure(400, A2A_ERRORS.invalidParams, 'GetTask requires a task id (the Paylane dealId).', {
      type: 'InvalidParamsError'
    });
  }
  // Only dealIds are tasks here; anything else cannot exist.
  if (/^0x[0-9a-fA-F]{64}$/.test(id)) {
    const { status, json } = await dispatchJson(ctx, 'GET', `/deals/${id}`);
    if (status === 200 && json?.deal) return dealToTask(json.deal, contextId);
  }
  throw new A2aFailure(404, A2A_ERRORS.taskNotFound, `Task not found: ${id}. Paylane task ids are dealIds returned by SendMessage/create-deal; no such deal exists on this worker.`, {
    type: 'TaskNotFoundError',
    taskId: id
  });
}

async function sendMessage(ctx: CallCtx, params: any) {
  const message = params?.message ?? params?.request?.message ?? (params?.parts ? params : undefined);
  if (!message || typeof message !== 'object' || !Array.isArray(message.parts)) {
    throw new A2aFailure(
      400,
      A2A_ERRORS.invalidParams,
      'SendMessage requires {message:{messageId, role:"ROLE_USER", parts:[…]}} with at least one text or data part.',
      { type: 'InvalidParamsError' }
    );
  }
  const contextId = typeof message.contextId === 'string' && message.contextId ? message.contextId : newId();
  const data = extractData(message);

  // A message addressed at an existing task reports that deal's state
  // (there is no chat thread to append to — the deal record is the task).
  if (typeof message.taskId === 'string' && message.taskId && Object.keys(data).length === 0) {
    return { task: await getTask(ctx, message.taskId, contextId) };
  }

  // Validate action: {action:"validate", schema, data} (or schema+data
  // with no deal fields) -> the real POST /validate.
  const looksLikeValidate =
    data.action === 'validate' ||
    ((data.schema ?? data.expectedSchema) !== undefined &&
      ('data' in data || 'deliverable' in data) &&
      !DEAL_FIELDS.some((f) => f in data && f !== 'expectedSchema'));
  if (looksLikeValidate) {
    const schema = data.schema ?? data.expectedSchema;
    const payload = 'data' in data ? data.data : data.deliverable;
    if (schema === undefined || payload === undefined) {
      return wrapMessage(
        'Validate needs both fields: {"action":"validate","schema":{…JSON Schema…},"data":{…value to check…}}.',
        howToData(ctx.origin),
        contextId
      );
    }
    const { status, json } = await dispatchJson(ctx, 'POST', '/validate', { schema, data: payload });
    if (status !== 200) {
      throw new A2aFailure(status, A2A_ERRORS.invalidParams, `Validation request rejected: ${json?.error ?? status}${json?.detail ? ` — ${json.detail}` : ''}`, {
        type: 'InvalidParamsError',
        upstream: json
      });
    }
    return wrapMessage(
      json.valid
        ? 'Deliverable validates against the schema.'
        : `Deliverable does NOT validate against the schema (${(json.errors ?? []).length} error(s)).`,
      { action: 'validate', ...json },
      contextId
    );
  }

  // Create-deal action: any deal field present means intent to open a
  // deal; missing fields are named, never guessed.
  const present = DEAL_FIELDS.filter((f) => data[f] !== undefined);
  if (present.length > 0 || data.action === 'create-deal' || data.action === 'createDeal') {
    const missing = DEAL_FIELDS.filter((f) => data[f] === undefined);
    if (missing.length > 0) {
      return wrapMessage(
        `Cannot open an escrow deal yet — missing required field(s): ${missing.join(', ')}. ${HOW_TO}`,
        { missingFields: missing, ...howToData(ctx.origin) },
        contextId
      );
    }
    const dealBody: Record<string, unknown> = {};
    for (const f of [...DEAL_FIELDS, ...DEAL_OPTIONAL]) {
      if (data[f] !== undefined) dealBody[f] = data[f];
    }
    const { status, json } = await dispatchJson(ctx, 'POST', '/deals', dealBody);
    if (status !== 200 || !json?.dealId) {
      throw new A2aFailure(
        status === 429 ? 429 : 400,
        A2A_ERRORS.invalidParams,
        `Deal creation rejected: ${json?.error ?? status}${json?.detail ? ` — ${json.detail}` : ''}. No deal was created and no funds moved.`,
        { type: 'InvalidParamsError', upstream: json }
      );
    }
    // Read the stored record back so the task artifact is the deal as
    // persisted, then attach the exact next step (buyer signature).
    const read = await dispatchJson(ctx, 'GET', `/deals/${json.dealId}`);
    const deal = read.json?.deal ?? { dealId: json.dealId, status: 'created', ...json };
    // verifyRequired must never be silently dropped (round-2 fix #5):
    // if the caller asked for the gate and the persisted deal does
    // not carry it, fail loudly instead of returning an ungated deal
    // dressed as a gated one. Asking for verifyRequired:true is the
    // only gated request; false (or absent) IS the ordinary deal —
    // POST /deals stores the flag only when true, so an absent stored
    // flag satisfies a false request exactly (round-3 fix #5, probe
    // K: round 2 compared raw values and errored on a clean create).
    if (data.verifyRequired === true && deal.verifyRequired !== true) {
      throw new A2aFailure(
        400,
        A2A_ERRORS.invalidParams,
        `Deal ${json.dealId} was created but does NOT carry verifyRequired=true (stored: ${String(deal.verifyRequired)}). Refusing to present an ungated deal as Verify-gated; the deal record stands as created — treat it as ungated or let it expire unfunded.`,
        { type: 'InvalidParamsError', upstream: json }
      );
    }
    const task: any = dealToTask(deal, contextId);
    task.history = [{ messageId: message.messageId ?? newId(), role: 'ROLE_USER', contextId, parts: (message.parts||[]).map((part:any)=> part?.data!==undefined?{data:part.data}:part?.text!==undefined?{text:part.text}:part) }, task.status.message];
    task.artifacts[0].parts.push({
      data: {
        createDealResponse: json,
        nextSteps: [
          'Buyer verifies payer/payee/amountRaw/mode/fee quote against what was asked for.',
          'Buyer signs the EIP-712 DealIntent with their OWN key (domain/types: GET /.well-known/agent.json "signing"; this server never signs).',
          'POST /v2/x402/settle {dealId, intent, signature, deliverablePayload} — instant deals schema-validate the deliverable before funds move; held deals fund the vault.',
          `Poll GET /tasks/${json.dealId} (or GetTask) for state.`
        ]
      }
    });
    return { task };
  }

  // Plain text / unknown intent: explain the interface, create nothing.
  return wrapMessage(HOW_TO, howToData(ctx.origin), contextId);
}

function unsupported(what: string): A2aFailure {
  return new A2aFailure(400, A2A_ERRORS.unsupportedOperation, `${what} is not supported by this agent. ${HOW_TO}`, {
    type: 'UnsupportedOperationError'
  });
}

const STREAMING_METHODS = new Set(['SendStreamingMessage', 'message/stream', 'SubscribeToTask', 'tasks/resubscribe']);
const PUSH_METHODS = new Set([
  'CreateTaskPushNotificationConfig',
  'GetTaskPushNotificationConfig',
  'ListTaskPushNotificationConfigs',
  'DeleteTaskPushNotificationConfig',
  'tasks/pushNotificationConfig/set',
  'tasks/pushNotificationConfig/get',
  'tasks/pushNotificationConfig/list',
  'tasks/pushNotificationConfig/delete'
]);

async function rpcDispatch(ctx: CallCtx, msg: any): Promise<unknown> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: A2A_ERRORS.invalidRequest, message: 'Invalid Request: expected JSON-RPC 2.0 {jsonrpc, id, method, params}.' } };
  }
  const id = msg.id ?? null;
  try {
    let result: unknown;
    switch (msg.method) {
      case 'SendMessage':
      case 'message/send':
        result = await sendMessage(ctx, msg.params ?? {});
        break;
      case 'GetTask':
      case 'tasks/get':
        result = await getTask(ctx, msg.params?.id ?? msg.params?.taskId, msg.params?.contextId);
        break;
      case 'CancelTask':
      case 'tasks/cancel':
        throw unsupported(
          'CancelTask (a pre-registered deal simply expires unfunded; a funded held deal exits by release or the permissionless post-expiry refund, POST /deals/{dealId}/refund)'
        );
      case 'ListTasks':
      case 'tasks/list':
        throw unsupported('ListTasks (tasks are deals; fetch one by dealId with GetTask)');
      case 'GetExtendedAgentCard':
      case 'agent/getAuthenticatedExtendedCard':
        throw unsupported('GetExtendedAgentCard (capabilities.extendedAgentCard is false; the public card at /.well-known/agent-card.json is complete)');
      default:
        if (STREAMING_METHODS.has(msg.method)) {
          throw unsupported(`${msg.method} (capabilities.streaming is false; SendMessage is synchronous and GetTask polls state)`);
        }
        if (PUSH_METHODS.has(msg.method)) {
          throw new A2aFailure(400, A2A_ERRORS.pushNotificationNotSupported, 'Push notifications are not supported (capabilities.pushNotifications is false); poll GetTask.', {
            type: 'PushNotificationNotSupportedError'
          });
        }
        return { jsonrpc: '2.0', id, error: { code: A2A_ERRORS.methodNotFound, message: `Method not found: ${msg.method}. Supported: SendMessage, GetTask (aliases message/send, tasks/get).` } };
    }
    return { jsonrpc: '2.0', id, result };
  } catch (err) {
    if (err instanceof A2aFailure) return { jsonrpc: '2.0', id, error: err.rpc };
    throw err;
  }
}

/** HTTP+JSON error envelope: google.rpc.Status-shaped, with the A2A
 * numeric code carried verbatim so clients can match -32001 etc. */
function httpError(c: any, err: A2aFailure) {
  const statusName =
    err.httpStatus === 404 ? 'NOT_FOUND' : err.httpStatus === 429 ? 'RESOURCE_EXHAUSTED' : 'INVALID_ARGUMENT';
  return c.json(
    { error: { code: err.rpc.code, message: err.rpc.message, status: statusName, ...(err.rpc.data ? { data: err.rpc.data } : {}) } },
    err.httpStatus
  );
}

export function createA2aApp(dispatch: Dispatch): Hono {
  const app = new Hono();

  const ctxFor = (c: any): CallCtx => ({
    dispatch,
    env: c.env,
    origin: new URL(c.req.url).origin,
    clientIp: c.req.header('CF-Connecting-IP') ?? null,
    requestId: (c.get?.('requestId') as string | undefined) ?? validRequestId(c.req.header('X-Request-Id')) ?? undefined
  });

  const messageSend = async (c: any) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return httpError(c, new A2aFailure(400, A2A_ERRORS.parseError, 'Request body is not valid JSON.', { type: 'ParseError' }));
    }
    try {
      return c.json(await sendMessage(ctxFor(c), body ?? {}));
    } catch (err) {
      if (err instanceof A2aFailure) return httpError(c, err);
      throw err;
    }
  };
  app.post('/message:send', messageSend);
  app.post('/v1/message:send', messageSend);

  const streamUnsupported = (c: any) =>
    httpError(c, unsupported('Streaming (capabilities.streaming is false; SendMessage is synchronous and GetTask polls state)'));
  app.post('/message:stream', streamUnsupported);
  app.post('/v1/message:stream', streamUnsupported);

  const taskGet = async (c: any) => {
    try {
      const historyLength = Number(new URL(c.req.url).searchParams.get('historyLength') ?? NaN);
      const task: any = await getTask(ctxFor(c), c.req.param('id'));
      if (Number.isFinite(historyLength) && historyLength <= 0) delete task.history;
      return c.json(task);
    } catch (err) {
      if (err instanceof A2aFailure) return httpError(c, err);
      throw err;
    }
  };
  app.get('/tasks/:id', taskGet);
  app.get('/v1/tasks/:id', taskGet);

  const cancel = (c: any) =>
    httpError(
      c,
      unsupported(
        'Task cancellation (a pre-registered deal simply expires unfunded; a funded held deal exits by release or the permissionless post-expiry refund, POST /deals/{dealId}/refund)'
      )
    );
  app.post('/tasks/:id\\:cancel', cancel);
  app.post('/v1/tasks/:id\\:cancel', cancel);

  const listUnsupported = (c: any) =>
    httpError(c, unsupported('Listing tasks (tasks are deals; fetch one by dealId: GET /tasks/{dealId})'));
  app.get('/tasks', listUnsupported);
  app.get('/v1/tasks', listUnsupported);

  // JSON-RPC binding at /a2a and at the root (the agent-card `url`),
  // where A2A clients POST by default.
  const rpc = async (c: any) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: A2A_ERRORS.parseError, message: 'Parse error: body is not valid JSON.' } }, 400);
    }
    if (Array.isArray(body)) {
      if (body.length > 50) {
        return c.json({ jsonrpc: '2.0', id: null, error: { code: A2A_ERRORS.invalidRequest, message: 'Batch too large: at most 50 messages per request.' } }, 400);
      }
      const ctx = ctxFor(c);
      return c.json(await Promise.all(body.map((m) => rpcDispatch(ctx, m))));
    }
    return c.json(await rpcDispatch(ctxFor(c), body));
  };
  app.post('/a2a', rpc);
  app.post('/', rpc);

  return app;
}
