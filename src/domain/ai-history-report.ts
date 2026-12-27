import {
  addUsage,
  exposureOrigins,
  historyAgentNames,
  noUsage,
  slotMilliseconds,
  type ExposureOrigin,
  type ExposureRow,
  type HistoryAgent,
  type UsageAmounts,
  type UsageRow,
} from './ai-history.js';
import { describeContentRule } from './local-protection.js';
import { calendarDays, dayStart, localDay, shiftDay } from './time.js';

export interface MeasuredUsage extends UsageAmounts {
  conversations: number;
}
export interface NamedUsage extends MeasuredUsage {
  name: string;
  agents: HistoryAgent[];
  lastAt: string;
}
export interface ConversationUsage extends UsageAmounts {
  session: string;
  agent: HistoryAgent;
  projects: string[];
  models: string[];
  firstAt: string;
  lastAt: string;
}
export interface UsageReport {
  firstDay: string;
  lastDay: string;
  timezone: string;
  totals: MeasuredUsage;
  // Null when the files do not show all of the earlier period.
  previous: MeasuredUsage | null;
  days: { day: string; agents: Partial<Record<HistoryAgent, MeasuredUsage>> }[];
  agents: (MeasuredUsage & { agent: HistoryAgent; label: string; lastAt: string })[];
  models: NamedUsage[];
  projects: NamedUsage[];
  conversations: ConversationUsage[];
}

const tokens = (usage: UsageAmounts) => usage.input + usage.cached + usage.output;
const instantOf = (slot: number) => new Date(slot * slotMilliseconds).toISOString();

// Adds rows and counts each conversation once, however many files and slots it has.
class Tally {
  private readonly amounts = noUsage();
  private readonly sessions = new Set<string>();
  readonly agents = new Set<HistoryAgent>();
  last = 0;

  add(row: UsageRow) {
    addUsage(this.amounts, row);
    if (row.session) this.sessions.add(row.session);
    this.agents.add(row.agent);
    this.last = Math.max(this.last, row.slot);
  }
  result(): MeasuredUsage {
    return { ...this.amounts, conversations: this.sessions.size };
  }
}
function tally<K>(groups: Map<K, Tally>, key: K, row: UsageRow) {
  let group = groups.get(key);
  if (!group) groups.set(key, (group = new Tally()));
  group.add(row);
}
const named = (groups: Map<string, Tally>): NamedUsage[] =>
  [...groups]
    .map(([name, group]) => ({
      name,
      agents: [...group.agents].sort(),
      lastAt: instantOf(group.last),
      ...group.result(),
    }))
    .sort((a, b) => tokens(b) - tokens(a) || b.responses - a.responses);

export function usageRange(lastDay: string, days: number, timezone: string) {
  const firstDay = shiftDay(lastDay, 1 - days);
  const slot = (day: string) => Math.floor(dayStart(day, timezone) / slotMilliseconds);
  return {
    firstDay,
    lastDay,
    timezone,
    previousSlot: slot(shiftDay(firstDay, -days)),
    firstSlot: slot(firstDay),
    endSlot: slot(shiftDay(lastDay, 1)),
  };
}

// Agents delete old conversations, so the use before the first known one is unknown, not zero.
// An agent with a small share of the use does not decide this.
const minorShare = 0.05;
export function usageReport(
  rows: readonly UsageRow[],
  { firstDay, lastDay, timezone, firstSlot, previousSlot }: ReturnType<typeof usageRange>,
  firstUse: ReadonlyMap<HistoryAgent, number>,
): UsageReport {
  const days = new Map(
    calendarDays(firstDay, lastDay).map((day) => [day, new Map<HistoryAgent, Tally>()]),
  );
  const dayOfSlot = new Map<number, string>();
  const totals = new Tally();
  const previous = new Tally();
  const agents = new Map<HistoryAgent, Tally>();
  const models = new Map<string, Tally>();
  const projects = new Map<string, Tally>();
  const current: UsageRow[] = [];
  for (const row of rows) {
    if (row.slot < firstSlot) {
      previous.add(row);
      continue;
    }
    current.push(row);
    let day = dayOfSlot.get(row.slot);
    if (!day) dayOfSlot.set(row.slot, (day = localDay(row.slot * slotMilliseconds, timezone)));
    totals.add(row);
    tally(days.get(day)!, row.agent, row);
    tally(agents, row.agent, row);
    if (row.model) tally(models, row.model, row);
    tally(projects, row.project, row);
  }
  const known = (agent: HistoryAgent) =>
    (firstUse.get(agent) ?? Infinity) <= previousSlot + 86_400_000 / slotMilliseconds;
  const total = totals.result();
  const comparable =
    agents.size > 0 &&
    [...agents].every(
      ([agent, group]) => known(agent) || group.result().responses < total.responses * minorShare,
    );
  return {
    firstDay,
    lastDay,
    timezone,
    totals: total,
    previous: comparable ? previous.result() : null,
    days: [...days].map(([day, byAgent]) => ({
      day,
      agents: Object.fromEntries([...byAgent].map(([agent, group]) => [agent, group.result()])),
    })),
    agents: [...agents]
      .map(([agent, group]) => ({
        agent,
        label: historyAgentNames[agent],
        lastAt: instantOf(group.last),
        ...group.result(),
      }))
      .sort((a, b) => tokens(b) - tokens(a)),
    models: named(models),
    projects: named(projects),
    conversations: conversationUsage(current),
  };
}

export function conversationUsage(rows: readonly UsageRow[]): ConversationUsage[] {
  const conversations = new Map<
    string,
    UsageAmounts & {
      agent: HistoryAgent;
      projects: Set<string>;
      models: Set<string>;
      first: number;
      last: number;
    }
  >();
  for (const row of rows) {
    if (!row.session) continue;
    let conversation = conversations.get(row.session);
    if (!conversation)
      conversations.set(
        row.session,
        (conversation = {
          ...noUsage(),
          agent: row.agent,
          projects: new Set(),
          models: new Set(),
          first: row.slot,
          last: row.slot,
        }),
      );
    addUsage(conversation, row);
    if (row.project) conversation.projects.add(row.project);
    if (row.model) conversation.models.add(row.model);
    conversation.first = Math.min(conversation.first, row.slot);
    conversation.last = Math.max(conversation.last, row.slot);
  }
  return [...conversations]
    .map(([session, { projects, models, first, last, ...rest }]) => ({
      session,
      ...rest,
      projects: [...projects],
      models: [...models],
      firstAt: instantOf(first),
      lastAt: instantOf(last),
    }))
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt) || tokens(b) - tokens(a));
}

export type ReviewState = 'resolved' | 'dismissed';
export type ExposureReviews = Record<string, { state: ReviewState; reviewedAt: string }>;
export interface Exposure {
  key: string;
  ruleId: string;
  label: string;
  kind: 'credential' | 'personal';
  origins: ExposureOrigin[];
  agents: HistoryAgent[];
  projects: string[];
  conversations: { session: string; agent: HistoryAgent; project: string; lastAt: string }[];
  conversationCount: number;
  matches: number;
  firstAt: string;
  lastAt: string;
  state: 'open' | ReviewState;
  // The same credential appeared again after it was marked as replaced.
  reopened: boolean;
}

const personalLabels: Record<string, string> = {
  'br-cpf-checksum-v1': 'CPF numbers',
  'payment-card-luhn-v1': 'Payment card numbers',
};
const conversationLimit = 8;

// One entry for each distinct credential, and one for each kind of personal data in a project.
export function groupExposures(rows: readonly ExposureRow[], reviews: ExposureReviews): Exposure[] {
  const groups = new Map<string, ExposureRow[]>();
  for (const row of rows) {
    const key = row.fingerprint
      ? `credential:${row.fingerprint}`
      : `personal:${row.rule}:${row.project}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups]
    .map(([key, group]): Exposure => {
      // A connection string can match two rules. The most specific one has its own label.
      const rule = group.reduce((best, row) => (row.matches > best.matches ? row : best)).rule;
      const lastAt = Math.max(...group.map((row) => row.lastAt));
      const conversations = new Map<string, Exposure['conversations'][number] & { at: number }>();
      for (const row of group) {
        if (!row.session) continue;
        const known = conversations.get(row.session);
        if (known && known.at >= row.lastAt) continue;
        conversations.set(row.session, {
          session: row.session,
          agent: row.agent,
          project: row.project,
          lastAt: new Date(row.lastAt).toISOString(),
          at: row.lastAt,
        });
      }
      const review = reviews[key];
      const reopened = review?.state === 'resolved' && lastAt > Date.parse(review.reviewedAt);
      return {
        key,
        ruleId: rule,
        label: describeContentRule(rule)?.ruleLabel ?? personalLabels[rule] ?? rule,
        kind: key.startsWith('credential:') ? 'credential' : 'personal',
        origins: exposureOrigins.filter((origin) => group.some((row) => row.origin === origin)),
        agents: [...new Set(group.map((row) => row.agent))].sort(),
        projects: [...new Set(group.map((row) => row.project))].filter(Boolean).sort(),
        conversations: [...conversations.values()]
          .sort((a, b) => b.at - a.at)
          .slice(0, conversationLimit)
          .map(({ at: _at, ...conversation }) => conversation),
        conversationCount: conversations.size,
        matches: group.reduce((total, row) => total + row.matches, 0),
        firstAt: new Date(Math.min(...group.map((row) => row.firstAt))).toISOString(),
        lastAt: new Date(lastAt).toISOString(),
        state: review && !reopened ? review.state : 'open',
        reopened,
      };
    })
    .sort(
      (a, b) =>
        Number(b.kind === 'credential') - Number(a.kind === 'credential') ||
        b.lastAt.localeCompare(a.lastAt) ||
        a.label.localeCompare(b.label) ||
        a.key.localeCompare(b.key),
    );
}
