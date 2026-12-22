export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: any;
}

export type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; results: Array<{ id: string; content: string }> };

export interface LlmRequest {
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens: number;
}

export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  /** Provider-specific content that must be sent back unchanged on the next turn. */
  raw?: unknown;
}

export interface LlmProvider {
  complete(request: LlmRequest, signal?: AbortSignal): Promise<LlmResponse>;
}

/** Finds an order id such as "ORD-1001" or the token after "order" / "purchase". */
export function findOrderId(text: string): string | undefined {
  const match =
    /\bORD-\d+\b/i.exec(text) ??
    /\b(?:order|purchase)\s+(?:number\s+)?#?([A-Za-z0-9-]*\d[A-Za-z0-9-]*)/i.exec(text);
  return match?.[1] ?? match?.[0];
}

/**
 * Offline, rule-based stand-in for a language model, used when no API key is
 * set. It does not understand language. It follows three fixed rules:
 *
 * - Classification: "billing" if the ticket mentions a refund, charge, invoice,
 *   payment or reimbursement, otherwise "general".
 * - Drafting: if the ticket contains an order id and tools are offered, it
 *   calls lookupOrder once, then writes a templated reply from the result.
 * - Usage: token counts are estimates of 4 characters per token, not a
 *   tokenizer's count.
 *
 * The output is deterministic, so the workflow runs the same way every time.
 */
export class RuleBasedProvider implements LlmProvider {
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const first = req.messages[0];
    const ticket = first?.role === 'user' ? first.content : '';
    const done = req.messages.flatMap((m) => (m.role === 'tool' ? m.results : []));
    const orderId = findOrderId(ticket);
    let text = '';
    let toolCalls: ToolCall[] = [];

    if (req.system.startsWith('Classify')) {
      text = /refund|charge|invoice|payment|reimburs/i.test(ticket) ? 'billing' : 'general';
    } else if (req.tools?.length && orderId && done.length === 0) {
      toolCalls = [{ id: 'call_1', name: 'lookupOrder', input: { orderId } }];
    } else {
      text = `Hello, thank you for contacting us. ${describeOrder(done.at(-1)?.content)}`;
    }
    const size = (v: unknown) => Math.ceil(JSON.stringify(v).length / 4);
    return {
      text,
      toolCalls,
      inputTokens: size([req.system, req.messages]),
      outputTokens: size([text, toolCalls]),
    };
  }
}

function describeOrder(toolResult: string | undefined): string {
  if (!toolResult) return 'A member of our team will review your request and reply shortly.';
  let order: { orderId?: string; found?: boolean; status?: string } = {};
  try {
    order = JSON.parse(toolResult) as typeof order;
  } catch {
    // Fall through to the generic answer.
  }
  if (order.found && order.status) {
    return `Order ${order.orderId} is currently ${order.status}. We will follow up on your request.`;
  }
  if (order.orderId) {
    return `We could not find order ${order.orderId}. Please check the number and reply to this message.`;
  }
  return 'A member of our team will review your request and reply shortly.';
}

export class AnthropicProvider implements LlmProvider {
  constructor(
    private apiKey: string,
    private model = 'claude-sonnet-5-5',
  ) {}

  async complete(req: LlmRequest, signal?: AbortSignal): Promise<LlmResponse> {
    const messages = req.messages.map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.content };
      if (m.role === 'assistant') return { role: 'assistant', content: m.raw };
      return {
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.content,
        })),
      };
    });
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2026-10-21',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        tools: req.tools?.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        })),
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      usage: { input_tokens: number; output_tokens: number };
    };
    return {
      text: body.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
      toolCalls: body.content
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id!, name: b.name!, input: b.input })),
      inputTokens: body.usage.input_tokens,
      outputTokens: body.usage.output_tokens,
      raw: body.content,
    };
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  return env.ANTHROPIC_API_KEY
    ? new AnthropicProvider(env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL || undefined)
    : new RuleBasedProvider();
}
