import { afterEach, expect, test } from 'bun:test';
import type {
  ExtensionAPI,
  ExtensionToolContext,
  MessageRenderer,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import extension from '../extensions/index.ts';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

function load() {
  const tools = new Map<string, ToolDefinition>();
  const renderers = new Map<string, MessageRenderer>();
  const listeners = new Map<string, (data: unknown) => void>();
  extension({
    exec: async () => {
      throw new Error('Unexpected CLI call');
    },
    events: { on: (name: string, fn: (data: unknown) => void) => listeners.set(name, fn) },
    getFlag: () => undefined,
    on: () => undefined,
    registerFlag: () => undefined,
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerMessageRenderer: (type: string, renderer: MessageRenderer) =>
      renderers.set(type, renderer),
  } as unknown as ExtensionAPI);
  return { tools, listeners, renderers };
}

test('the extension stays out of pi-subagents children that inherit the hc terminal', () => {
  process.env.HC_TERMINAL_ID = 't2';
  process.env.PI_SUBAGENT_DEPTH = '1';
  expect(load().tools.size).toBe(0);
  process.env.PI_SUBAGENT_DEPTH = '0';
  const extension = load();
  expect(extension.tools.has('hc_subagent')).toBe(true);
  expect(extension.renderers.has('hc-message')).toBe(true);
});

test('allowedAgents from pi --agent restrict hc_subagent', async () => {
  process.env.HC_TERMINAL_ID = 't2';
  delete process.env.PI_SUBAGENT_DEPTH;
  const { tools, listeners } = load();
  const invoke = (agent: unknown) =>
    tools
      .get('hc_subagent')!
      .execute('test', { name: 'a', agent, task: 'Work' }, undefined, undefined, {
        cwd: process.cwd(),
      } as ExtensionToolContext);

  listeners.get('pi-subagents:configure')!({ allowedAgents: ['scout'] });
  await expect(invoke('worker')).rejects.toThrow('Choose an allowed HC agent: scout.');
  await expect(invoke({ name: 'scout', prompt: 'Use a different profile.' })).rejects.toThrow(
    'Choose an allowed HC agent: scout.',
  );
  listeners.get('pi-subagents:configure')!({ allowedAgents: undefined });
  await expect(invoke('hc-test-missing')).rejects.toThrow('Unknown HC agent: hc-test-missing');
});

test('maxDepth from pi --agent limits hc_subagent', async () => {
  process.env.HC_TERMINAL_ID = 't2';
  delete process.env.PI_SUBAGENT_DEPTH;
  const { tools, listeners } = load();
  const invoke = () =>
    tools
      .get('hc_subagent')!
      .execute(
        'test',
        { name: 'a', agent: 'hc-test-missing', task: 'Work' },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
        } as ExtensionToolContext,
      );

  listeners.get('pi-subagents:configure')!({ maxDepth: 0 });
  await expect(invoke()).rejects.toThrow('reached its delegation depth limit');
  // With maxDepth: 1 the lead passes the depth check and fails on the unknown agent instead.
  listeners.get('pi-subagents:configure')!({ maxDepth: 1 });
  await expect(invoke()).rejects.toThrow('Unknown HC agent: hc-test-missing');
});

test.each([
  { depth: 3, maxDepth: 4, allowedAgents: ['scout', 'worker'], limit: '1' },
  { depth: 2, maxDepth: 1, allowedAgents: [], limit: '-1' },
])(
  'HC children pass remaining limits to isolated subagents at depth $depth',
  async ({ limit, ...launch }) => {
    process.env.HC_TERMINAL_ID = 't2';
    delete process.env.PI_SUBAGENT_DEPTH;
    let start: (() => Promise<void>) | undefined;
    let configure: (scope: unknown) => void;
    const emissions: unknown[] = [];
    extension({
      exec: async () => {
        throw new Error('Unexpected CLI call');
      },
      events: {
        on: (name: string, fn: typeof configure) => {
          if (name === 'pi-subagents:configure') configure = fn;
        },
        emit: (name: string, scope: unknown) =>
          emissions.push([
            name,
            scope,
            process.env.PI_SUBAGENT_ALLOWED,
            process.env.PI_SUBAGENT_MAX_DEPTH,
          ]),
      },
      getFlag: () => JSON.stringify(launch),
      on: (name: string, handler: () => Promise<void>) => {
        if (name === 'session_start') start ??= handler;
      },
      registerTool() {},
      registerFlag() {},
      registerMessageRenderer() {},
    } as unknown as ExtensionAPI);
    const configured = { allowedAgents: ['scout'], maxDepth: 1 };
    configure!(configured);
    await start!();
    expect(emissions).toEqual([
      ['pi-subagents:configure', configured, launch.allowedAgents.join(','), limit],
    ]);
  },
);

test('every Pi, a root included, publishes its peer label and session on session start', async () => {
  process.env.HC_TERMINAL_ID = 't2';
  delete process.env.PI_SUBAGENT_DEPTH;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const calls: string[][] = [];
  extension({
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      return { stdout: '{}', stderr: '', code: 0, killed: false };
    },
    events: { on: () => undefined },
    getFlag: () => undefined,
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
      if (name === 'session_start') handlers.set(name, fn);
    },
    registerFlag: () => undefined,
    registerTool: () => undefined,
    registerMessageRenderer: () => undefined,
  } as unknown as ExtensionAPI);

  const start = (file: string | undefined) =>
    handlers.get('session_start')!(
      {},
      { sessionManager: { getSessionId: () => 's1', getSessionFile: () => file } },
    );
  await start('/sessions/s1.jsonl');
  // An ephemeral session removes the file label.
  await start(undefined);
  expect(calls).toEqual(
    ['/sessions/s1.jsonl', ''].map((file) => [
      'label',
      '--json',
      '--',
      't2',
      'pi-herdr-agents.peer=1',
      'pi-herdr-agents.session=s1',
      `pi-herdr-agents.session-file=${file}`,
    ]),
  );
});
