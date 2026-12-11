import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createSchema,
  contextSchema,
  daySchema,
  recordSchema,
  sourceSchema,
  type Source,
} from '../domain/work.js';
import { rules } from '../infrastructure/agent-rules.js';
import { VERSION } from '../version.js';
import {
  networkMcpDays,
  networkMcpReportSchema,
  type NetworkMcpGateway,
  type NetworkMcpKind,
} from './network-mcp.js';

export interface WorkGateway {
  create(input: unknown, source: Source): Promise<unknown>;
  record(input: unknown, source: Source): Promise<unknown>;
  snapshot(context?: string): Promise<unknown>;
  day(day: string, context?: string): Promise<unknown>;
  month(month: string, context?: string): Promise<unknown>;
  contexts(): Promise<unknown>;
}
const identity = { sessionId: sourceSchema.shape.sessionId, chatUrl: sourceSchema.shape.chatUrl };
const estimateSchema = z.object({
  taskId: z.string().uuid(),
  day: daySchema,
  minutes: z.number().min(0).max(1440),
  basis: z.string().trim().min(1).max(4000),
  confidence: z.enum(['low', 'medium', 'high']),
  idempotencyKey: z.string().min(1).max(200),
  ...identity,
});
export function makeMcp(
  gateway: WorkGateway,
  agent: string,
  network?: NetworkMcpGateway,
  protectPrompt?: (prompt: string) => Promise<unknown>,
) {
  const server = new McpServer({ name: 'wid', version: VERSION }, { instructions: rules });
  const result = async (action: () => Promise<unknown>) => {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: (error as Error).message }],
      };
    }
  };
  server.registerTool(
    'wid_create_task',
    {
      description:
        'Register user work intention with a free-form context chosen by the agent. First consult wid_list_contexts and search existing tasks. Always pass context explicitly; no fixed catalog. Optionally attach work with outcome=planned and structured source evidence; do not describe intentions as delivered work. Later checkpoints belong in wid_record_event. Company/project and external references are optional.',
      inputSchema: createSchema.safeExtend(identity).shape,
    },
    (input) =>
      result(() =>
        gateway.create(input, { agent, sessionId: input.sessionId, chatUrl: input.chatUrl }),
      ),
  );
  server.registerTool(
    'wid_record_event',
    {
      description:
        'Record a concise result with structured work={day,summary,outcome,actor,evidence,episode?}. Use kind=work_recorded for a neutral fact on any task, including closed tasks, or attach work to an actual lifecycle event. Evidence requires stable immutable id, kind and a redacted summary; original sourceId/time are optional and must not be invented. episode.window is observed conversation time, NEVER human duration. Same episode id on a task/day revises its COMPLETE summary. Work records never carry effort. Historical_note still requires original occurredAt with UTC offset and preserves status. Use references_added for current task links, context_changed for regrouping, and corrected with correctsEventId plus work to correct a factual summary. Preserve idempotency keys and read current history before updating.',
      inputSchema: { ...recordSchema.shape, ...identity },
    },
    (input) =>
      result(() =>
        gateway.record(input, { agent, sessionId: input.sessionId, chatUrl: input.chatUrl }),
      ),
  );
  server.registerTool(
    'wid_estimate_day',
    {
      description:
        'Estimate TOTAL human minutes on one task and local day from conversation evidence. Cumulative snapshot, never increment. Read report_day first. Provide basis and confidence. Do not count agent/job/wait runtime as human work.',
      inputSchema: estimateSchema.shape,
    },
    (input) =>
      result(() =>
        gateway.record(
          {
            taskId: input.taskId,
            kind: 'effort',
            note: input.basis,
            effort: {
              category: 'human_estimated',
              minutes: input.minutes,
              day: input.day,
              confidence: input.confidence,
            },
            idempotencyKey: input.idempotencyKey,
          },
          { agent, sessionId: input.sessionId, chatUrl: input.chatUrl },
        ),
      ),
  );
  server.registerTool(
    'wid_list_tasks',
    {
      description:
        'List persistent tasks and history, optionally filtered by free-form context; reuse matching tasks.',
      inputSchema: { query: z.string().max(200).optional(), context: contextSchema.optional() },
    },
    (input) =>
      result(async () => {
        const snapshot = (await gateway.snapshot(input.context)) as {
          tasks: { id: string; title: string; company: string; project: string; context: string }[];
          events: { taskId: string }[];
        };
        if (!input.query) return snapshot;
        const query = input.query.toLocaleLowerCase();
        const tasks = snapshot.tasks.filter((task) =>
          `${task.title} ${task.company} ${task.project} ${task.context}`
            .toLocaleLowerCase()
            .includes(query),
        );
        const ids = new Set(tasks.map((task) => task.id));
        return { tasks, events: snapshot.events.filter((event) => ids.has(event.taskId)) };
      }),
  );
  server.registerTool(
    'wid_report_day',
    {
      description:
        'Human time by task on local day; measured and estimated totals separate from agent/wait. Unknown coverage is not zero work.',
      inputSchema: { day: daySchema, context: contextSchema.optional() },
    },
    (input) => result(() => gateway.day(input.day, input.context)),
  );
  server.registerTool(
    'wid_report_month',
    {
      description:
        'Answer how many hours the user worked in a month. Report recorded human total, measured/estimated portions, coverage gaps, and overlap warnings. Never claim complete coverage.',
      inputSchema: {
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        context: contextSchema.optional(),
      },
    },
    (input) => result(() => gateway.month(input.month, input.context)),
  );
  server.registerTool(
    'wid_list_contexts',
    {
      description:
        'List dynamic context names and task counts. There is no fixed catalog: the agent may reuse an existing name or create any new context through wid_create_task or wid_record_event kind=context_changed.',
      inputSchema: {},
    },
    () => result(() => gateway.contexts()),
  );
  if (protectPrompt) {
    server.registerTool(
      'wid_check_local_prompt',
      {
        description: 'Run the configured local UserPromptSubmit check. Returns a decision without including the prompt.',
        inputSchema: { prompt: z.string() },
        annotations: { openWorldHint: false },
      },
      ({ prompt }) => result(() => protectPrompt(prompt)),
    );
  }
  if (network) {
    const reports: Array<{ name: string; kind: NetworkMcpKind; description: string }> = [
      {
        name: 'wid_network_summary',
        kind: 'network',
        description:
          'Read aggregate local TCP and UDP snapshot counts and coverage. Transfer bytes are unavailable.',
      },
      {
        name: 'wid_ai_usage_report',
        kind: 'ai',
        description:
          'Read aggregate catalog matches and unknown classifications from observed sockets. Requests, model usage, tokens and costs are unavailable.',
      },
      {
        name: 'wid_security_summary',
        kind: 'security',
        description:
          'Read aggregate counts of local network risk findings. These counts do not establish sensitive data exposure.',
      },
    ];
    for (const { name, kind, description } of reports) {
      server.registerTool(
        name,
        {
          description: `${description} The owner can revoke access. Agent clients may send these results to an external service. Use only when the user requests aggregate network information.`,
          inputSchema: { days: networkMcpDays.default(1) },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        ({ days }) =>
          result(async () => {
            try {
              const report = networkMcpReportSchema.parse(await network.report(kind, days));
              if (report.kind !== kind || report.days !== days)
                throw new Error('Unexpected report scope.');
              return report;
            } catch {
              throw new Error(
                'Aggregate network report unavailable. Check the local sharing grant.',
              );
            }
          }),
      );
    }
  }
  return server;
}
