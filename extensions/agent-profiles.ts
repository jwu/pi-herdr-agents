import {
  delegationDepthLimit,
  herdrAgentTools,
  herdrDelegationTools,
  narrowAllowedAgents,
  parseAgentProfile,
  resolveInlineAgent,
  type AgentProfile,
  type ThinkingLevel,
} from '@johnnywu/pi-agent-profiles';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export const agentFlag = 'hc-agent-profile';

export interface AgentScope {
  depth: number;
  /** Deepest level that may still delegate. An agent at `depth` delegates while depth <= maxDepth. */
  maxDepth?: number;
  allowedAgents?: string[];
}

export interface AgentLaunch extends AgentScope {
  filePath?: string;
  digest?: string;
  inline?: boolean;
}

export async function readLaunchedAgent({ filePath, digest, inline }: AgentLaunch) {
  if (!filePath) {
    if (inline) throw new Error('Missing inline agent snapshot.');
    return undefined;
  }
  const source = await readFile(filePath, 'utf8');
  if (profileDigest(source) !== digest) {
    throw new Error(
      'The agent definition changed after launch. Start a new child with the updated definition.',
    );
  }
  return inline ? resolveInlineAgent(JSON.parse(source)) : parseAgentProfile(source, filePath);
}

export async function removeSnapshot(filePath?: string) {
  if (filePath && /^pi-hc-agent-[a-f0-9-]{36}\.json$/.test(basename(filePath))) {
    await rm(filePath, { force: true });
  }
}

async function launchProfile(agent: AgentProfile) {
  if (agent.source !== 'inline') {
    return { filePath: agent.filePath, digest: await launchDigest(agent) };
  }
  // Keep the resolved name and defaults across /new and /reload.
  const { source: _source, filePath: _path, ...profile } = agent;
  const source = JSON.stringify(profile);
  const filePath = join(tmpdir(), `pi-hc-agent-${randomUUID()}.json`);
  await writeFile(filePath, source, { flag: 'wx', mode: 0o600 });
  return { filePath, digest: profileDigest(source), inline: true };
}

function profileDigest(source: string) {
  return createHash('sha256').update(source).digest('hex');
}

async function launchDigest(agent: AgentProfile) {
  const source = await readFile(agent.filePath, 'utf8');
  if (
    JSON.stringify(parseAgentProfile(source, agent.filePath, agent.source)) !==
    JSON.stringify(agent)
  ) {
    throw new Error(
      'The agent definition changed during launch. Retry with the updated definition.',
    );
  }
  return profileDigest(source);
}

// An HC child is depth zero for the isolated subagent tool.
export function isolatedAgentEnv(launch: AgentScope) {
  const env: Record<string, string> = {};
  if (launch.allowedAgents) env.PI_SUBAGENT_ALLOWED = launch.allowedAgents.join(',');
  if (launch.maxDepth !== undefined) {
    env.PI_SUBAGENT_MAX_DEPTH = String(launch.maxDepth - launch.depth);
  }
  return env;
}

export async function childPiArgs(
  agent: AgentProfile | undefined,
  scope?: AgentScope,
  model?: string,
  thinking?: ThinkingLevel,
) {
  // Every child gets the launch flag, which also marks it as started by hc_subagent.
  const allowed = agent?.allowedAgents?.length ? agent.allowedAgents : undefined;
  const depth = (scope?.depth ?? 0) + 1;
  const launch: AgentLaunch = {
    ...(agent && (await launchProfile(agent))),
    depth,
    maxDepth: delegationDepthLimit(depth, agent?.maxDepth, scope?.maxDepth),
    allowedAgents: narrowAllowedAgents(allowed, scope?.allowedAgents),
  };
  const tools = agent?.tools.length ? herdrAgentTools(agent.tools, { keepSubagent: true }) : [];
  const atLimit =
    (launch.maxDepth !== undefined && launch.depth > launch.maxDepth) ||
    launch.allowedAgents?.length === 0;
  // Delegation is opt-in. An allowlist names the tools it wants. Otherwise the child keeps only
  // the delegation tools its profile adds with `+`.
  const listed = tools.length > 0 && !/^[+-]/.test(tools[0]!);
  const withheld = herdrDelegationTools.filter(
    (tool) => atLimit || (!listed && !tools.includes(`+${tool}`)),
  );
  const args = [`--${agentFlag}`, JSON.stringify(launch)];
  if (withheld.length) args.push('--exclude-tools', withheld.join(','));
  if (agent?.systemPromptMode === 'replace-all') args.push('--no-context-files');
  if (model) args.push('--model', model);
  const level = thinking ?? agent?.thinking;
  if (level) args.push('--thinking', level);
  if (tools.length) args.push('--tools', tools.join(','));
  return { args, snapshot: launch.inline ? launch.filePath : undefined };
}
