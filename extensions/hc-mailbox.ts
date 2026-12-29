import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  SessionEntry,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { HcClient, HcTimeoutError, type Terminal } from './hc-client.ts';
import {
  globalSenderPattern,
  hcSender,
  isMachineName,
  messagePrefix,
  renderHcMessage,
} from './hc-inbox.ts';

export const inboxLabelKey = 'pi-herdr-agents.inbox';
export const inboxPathLabelKey = 'pi-herdr-agents.inbox-path';
/** Set to 1 while Esc has paused mailbox-triggered runs, so senders can tell. */
export const inboxPausedLabelKey = 'pi-herdr-agents.inbox-paused';
export const hcMessageType = 'hc-message';
const inboxVersion = '2';
const inboxRoot = join(homedir(), '.pi', 'herdr-inbox');
const inboxPathPattern =
  /^(?:[a-zA-Z]:)?\/(?:[^/\\\0\r\n]+\/)*\.pi\/herdr-inbox\/([a-f0-9]{32})\/([a-zA-Z0-9_-]+-\d+)$/;
const addressPattern = /^(?:([a-zA-Z0-9_.-]+)\/)?([a-zA-Z0-9_-]+)$/;
const filePattern =
  /^\d+\.\d{3}-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.(json|steer|message)$/;
const scanInterval = 2_000;
const statusTimeout = 5_000;
const machineRefreshInterval = 60_000;
const maxStatusDelay = 30_000;
const pruneInterval = 10 * 60_000;
const staleTempAge = 10 * 60_000;
// Written by the parent's hc_stop before it presses the stop key. It is not mail.
const interruptMarker = 'parent-interrupt.json';
const interruptMarkerAge = 60_000;
const returnedExcerptLength = 500;

interface PendingMail {
  id: string;
  from: string;
  fromMachine?: string;
  body: string;
}

type Mail = PendingMail & { sentAt: number };
type Boundary = TurnEndEvent | AgentBeforeSettleEvent;
type Scan = Boundary | 'idle' | 'ack' | { type: 'settled'; run: number };
export type RemoteMailboxWriter = (
  args: string[],
  json: string,
  signal?: AbortSignal,
) => Promise<void>;

const writeRemoteFile: RemoteMailboxWriter = (args, json, signal) =>
  new Promise((resolve, reject) => {
    let stdinError: Error | undefined;
    const child = execFile('hc', args, { signal, timeout: 30_000 }, (error, _stdout, stderr) => {
      const failure = error ?? stdinError;
      if (failure) reject(new Error(stderr.trim() || failure.message));
      else resolve();
    });
    child.stdin!.on('error', (error) => {
      stdinError = error;
    });
    child.stdin!.end(json);
  });

let lastTimestampMicros = 0;

function terminalInboxName({ created_ms }: Terminal, localAddress: string) {
  if (created_ms === undefined || !Number.isSafeInteger(created_ms) || created_ms < 0) return;
  return `${localAddress}-${created_ms}`;
}

function labelPath(dir: string) {
  return dir.split(sep).join('/');
}

/** Look up and validate the mailbox that a recipient terminal publishes. */
async function resolveInbox(hc: HcClient, target: string, root: string) {
  const terminal = await hc.get(target);
  const [address, machine, localAddress] = addressPattern.exec(target) ?? [];
  if (address !== target || !localAddress || terminal.address !== target) {
    throw new Error(`Herdr returned a mismatched terminal for ${target}.`);
  }
  if (terminal.state !== 'live' || terminal.status?.app !== 'pi') {
    throw new Error(`${target} is not running Pi. Check its terminal before retrying.`);
  }
  const path = terminal.labels?.[inboxPathLabelKey];
  if (terminal.labels?.[inboxLabelKey] !== inboxVersion || !path) {
    throw new Error(
      `${target} must upgrade pi-herdr-agents and publish its mailbox before it can receive messages.`,
    );
  }
  const [matched, coreId, inboxName] = inboxPathPattern.exec(path) ?? [];
  if (
    matched !== path ||
    !coreId ||
    !inboxName ||
    inboxName !== terminalInboxName(terminal, localAddress) ||
    path.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(
      `${target} reports an invalid or mismatched inbox path. Reload a compatible pi-herdr-agents recipient to publish an absolute path.`,
    );
  }
  const expectedCoreId = machine ? await hc.machineCoreId(machine) : await hc.coreId();
  if (!expectedCoreId) throw new Error(`Herdr Core did not list machine ${machine} for ${target}.`);
  if (coreId !== expectedCoreId) {
    throw new Error(`${target} reports an inbox path with a mismatched Herdr Core ID.`);
  }
  const localDir = join(root, coreId, inboxName);
  if (!machine && path !== labelPath(localDir)) {
    throw new Error(
      `${target} reports an inbox path outside its expected local mailbox directory.`,
    );
  }
  return { terminal, machine, path, localDir };
}

async function writeAtomically(dir: string, name: string, data: string) {
  const temporary = join(dir, `${name}.tmp`);
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(dir, name));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function sendWithMailbox(
  hc: HcClient,
  target: string,
  from: string,
  message: string,
  {
    fromMachine,
    root = inboxRoot,
    signal,
    writeRemote = writeRemoteFile,
  }: {
    fromMachine?: string;
    root?: string;
    signal?: AbortSignal;
    writeRemote?: RemoteMailboxWriter;
  } = {},
) {
  const { terminal, machine, path, localDir } = await resolveInbox(hc, target, root);
  signal?.throwIfAborted();
  lastTimestampMicros = Math.max(
    Math.round((performance.timeOrigin + performance.now()) * 1_000),
    lastTimestampMicros + 1,
  );
  const id = randomUUID();
  const sentAt = lastTimestampMicros / 1_000;
  const mail: Mail = {
    id,
    from,
    fromMachine: machine && isMachineName(fromMachine) ? fromMachine : undefined,
    body: `${messagePrefix} ${from}:\n\n${message}`,
    sentAt,
  };
  // Older version-2 recipients require this field and use it for prompt delivery.
  const json = JSON.stringify({ ...mail, mode: 'steer' });
  const name = `${sentAt.toFixed(3)}-${id}`;
  try {
    if (machine) {
      await writeRemote(['file', 'write', '--on', machine, `${path}/${name}.json`], json, signal);
    } else {
      await writeAtomically(localDir, `${name}.json`, json);
    }
  } catch (error) {
    throw new Error(
      `Could not queue a message for ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (terminal.labels?.[inboxPausedLabelKey] !== '1') return { target, queued: true, id } as const;
  return {
    target,
    queued: true,
    id,
    inbox: 'paused',
    note: 'The recipient’s inbox is paused because its last run was stopped with Esc in its terminal. It delivers queued messages after its user sends input or it starts a new session, not on its own.',
  } as const;
}

/**
 * Tell a local child that its parent is about to press the stop key, so the aborted run does not
 * pause its mailbox as a human Esc would. Returns a function that withdraws the notice.
 */
export async function markParentInterrupt(
  hc: HcClient,
  target: string,
  from: string,
  root = inboxRoot,
) {
  const { machine, localDir } = await resolveInbox(hc, target, root);
  if (machine) throw new Error(`${target} is on another machine.`);
  await writeAtomically(localDir, interruptMarker, JSON.stringify({ from, at: Date.now() }));
  return () => rm(join(localDir, interruptMarker), { force: true });
}

export interface ReturnedMail {
  id: string;
  from: string;
  excerpt: string;
  truncated?: true;
}

/**
 * Remove a local recipient's undelivered mail and return a summary of it. A recipient that does not
 * publish a mailbox has none.
 */
export async function takePendingMail(
  hc: HcClient,
  target: string,
  root = inboxRoot,
): Promise<ReturnedMail[]> {
  const terminal = await hc.get(target);
  if (!terminal.labels?.[inboxPathLabelKey]) return [];
  const { machine, localDir } = await resolveInbox(hc, target, root);
  if (machine) throw new Error(`${target} is on another machine.`);
  const names = (await readdir(localDir).catch(() => [])).filter((name) => filePattern.test(name));
  const returned: ReturnedMail[] = [];
  for (const name of names.sort()) {
    const [, id, format] = filePattern.exec(name)!;
    const file = join(localDir, name);
    const mail = await readMail(file, id!, format!).catch(() => undefined);
    await rm(file, { force: true });
    if (!mail) continue;
    const prefix = `${messagePrefix} ${mail.from}:\n\n`;
    const body = mail.body.startsWith(prefix) ? mail.body.slice(prefix.length) : mail.body;
    returned.push(
      body.length > returnedExcerptLength
        ? {
            id,
            from: mail.from,
            excerpt: `${body.slice(0, returnedExcerptLength)}…`,
            truncated: true,
          }
        : { id, from: mail.from, excerpt: body },
    );
  }
  return returned;
}

async function pruneClosedInboxes(
  hc: HcClient,
  root: string,
  address: string,
  signal: AbortSignal,
) {
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = entries.flatMap((entry) => {
    const { name } = entry;
    const owner = /^([a-zA-Z0-9_-]+)-\d+$/.exec(name)?.[1];
    return entry.isDirectory() && owner && owner !== address ? [{ name, owner }] : [];
  });
  if (!candidates.length || signal.aborted) return;

  // An exclusive marker bounds attempts across processes, even after a crash. Each time
  // window has its own name so a late cleaner cannot release a successor's claim.
  const now = Date.now();
  const currentSlot = Math.floor(now / pruneInterval);
  for (const entry of entries) {
    const match = /^\.prune-(\d+)$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const slot = Number(match[1]);
    if (slot === currentSlot || signal.aborted) return;
    const path = join(root, entry.name);
    if (slot === currentSlot - 1 && (await stat(path)).mtimeMs > now - pruneInterval) return;
    if (slot < currentSlot - 1) await rm(path, { force: true });
  }
  try {
    if (signal.aborted) return;
    await writeFile(join(root, `.prune-${currentSlot}`), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }

  const { terminals } = await hc.command<{ terminals: Terminal[] }>('ls', ['--all'], statusTimeout);
  if (!terminals.some((t) => t.address === address && t.state === 'live')) return;
  const finished = new Set(terminals.filter((t) => t.state === 'finished').map((t) => t.address));
  for (const t of terminals) {
    if (t.state !== 'finished') finished.delete(t.address);
  }
  for (const { name, owner } of candidates) {
    if (signal.aborted) return;
    if (!finished.has(owner)) continue;
    // Never recursively delete queued mail, including a delivery racing the listing.
    await rmdir(join(root, name)).catch((error: NodeJS.ErrnoException) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error;
    });
  }
}

async function pruneTemporaryFiles(dir: string) {
  const cutoff = Date.now() - staleTempAge;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/(?:\.tmp$|^\..+\.hc$)/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true });
  }
}

function formatReport({ from, body }: PendingMail) {
  const escaped = body.replace(/<\/?hc(?=[\s>])/g, (tag) => `&lt;${tag.slice(1)}`);
  return `<hc from="${from}">\n${escaped}\n</hc>`;
}

async function readMail(
  file: string,
  id: string,
  format: string,
): Promise<PendingMail | undefined> {
  const body = await readFile(file, 'utf8');
  if (format !== 'json') {
    // Files already queued by v0.10.0 still have stable IDs in their names.
    const from = hcSender(body);
    if (from && addressPattern.test(from)) {
      return { id, from, body };
    }
    return;
  }
  let mail: Mail | null;
  try {
    mail = JSON.parse(body);
  } catch {
    return;
  }
  if (
    mail?.id === id &&
    typeof mail.from === 'string' &&
    addressPattern.test(mail.from) &&
    typeof mail.body === 'string' &&
    Number.isFinite(mail.sentAt)
  ) {
    return {
      id,
      from: mail.from,
      fromMachine: isMachineName(mail.fromMachine) ? mail.fromMachine : undefined,
      body: mail.body,
    };
  }
}

function messageIds(details: unknown): string[] {
  if (!details || typeof details !== 'object') return [];
  if ('hcMessageId' in details && typeof details.hcMessageId === 'string')
    return [details.hcMessageId];
  if ('hcMessageIds' in details && Array.isArray(details.hcMessageIds)) {
    return details.hcMessageIds.filter((id): id is string => typeof id === 'string');
  }
  return [];
}

/** Receive queued messages in the Pi that owns the terminal, across session replacements. */
export function registerHcMailbox(
  pi: Pick<ExtensionAPI, 'exec' | 'on' | 'sendMessage' | 'registerMessageRenderer'>,
  address: string,
  base = inboxRoot,
  watchInbox: typeof watch | null = watch,
) {
  pi.registerMessageRenderer(hcMessageType, renderHcMessage);
  const hc = new HcClient(pi.exec.bind(pi));
  let prompts = 0;
  let idlePaused = false;
  let publishedPaused = false;
  let pausedLabel: Promise<void> = Promise.resolve();
  let run = 0;
  // Labels are set in order so a quick pause and resume cannot leave the wrong value behind.
  const publishPaused = () => {
    if (publishedPaused === idlePaused) return pausedLabel;
    publishedPaused = idlePaused;
    const value = idlePaused ? '1' : '';
    pausedLabel = pausedLabel
      .then(() => hc.command('label', ['--', address, `${inboxPausedLabelKey}=${value}`]))
      .then(
        () => {},
        () => {},
      );
    return pausedLabel;
  };
  let mailbox:
    | {
        scan: (reason: Scan) => Promise<BoundaryResult | undefined>;
        takeParentInterrupt: () => Promise<boolean>;
        clearParentInterrupt: () => Promise<void>;
        refreshWidget: () => void;
        wake: (resetBackoff?: boolean) => void;
        close: (quit: boolean) => Promise<void>;
      }
    | undefined;

  pi.on('session_start', async (_event, ctx) => {
    if (!ctx.hasUI) return;
    // A replacement session starts unpaused while keeping pending mailbox files.
    idlePaused = false;
    run = 0;
    const coreId = await hc.coreId();
    const terminal = await hc.get(address);
    const inboxName = terminalInboxName(terminal, address);
    if (!/^[a-zA-Z0-9_-]+$/.test(address) || terminal.address !== address || !inboxName) return;
    const root = join(base, coreId);
    const dir = join(root, inboxName);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    let closed = false;
    let tail: Promise<BoundaryResult | undefined> = Promise.resolve(undefined);
    let wakeScheduled = false;
    let reportedScanError = false;
    let statusDelay = scanInterval;
    let checkStatusAfter = 0;
    let lastStatusBlocked = false;
    const inFlight = new Map<string, number>();
    let machineNames = new Map<string, string>();
    let refreshMachinesAfter = 0;

    const refreshMachineNames = async (batch: PendingMail[]) => {
      const now = Date.now();
      if (
        now < refreshMachinesAfter ||
        !batch.some(({ from }) => {
          const id = globalSenderPattern.exec(from)?.[1];
          return id && !machineNames.has(id.toLowerCase());
        })
      )
        return;
      refreshMachinesAfter = now + machineRefreshInterval;
      try {
        const machines = await hc.machines(statusTimeout);
        machineNames = new Map(
          machines
            .filter(({ name }) => isMachineName(name))
            .map(({ id, name }) => [id.toLowerCase(), name]),
        );
      } catch {
        // A name is optional. Keep cached names and fall back for unknown senders.
      }
    };
    const senderDetails = ({ from, fromMachine }: PendingMail) => {
      const remote = globalSenderPattern.exec(from);
      if (!remote) return { from };
      const id = remote[1]!;
      const machineName = machineNames.get(id.toLowerCase()) ?? fromMachine ?? id.slice(0, 8);
      return { from, fromLabel: `${machineName}/${remote[2]}` };
    };

    let pendingCount = 0;
    let shownState: 'paused' | 'blocked' | 'pending' | undefined;
    let requestWidgetRender: (() => void) | undefined;
    const widgetState = () => {
      if (idlePaused) return 'paused';
      if (prompts || (lastStatusBlocked && Date.now() < checkStatusAfter)) return 'blocked';
      return 'pending';
    };
    const updateWidget = (count = pendingCount) => {
      const state = widgetState();
      if (count === pendingCount && state === shownState) return;
      const wasShown = pendingCount > 0;
      pendingCount = count;
      shownState = state;
      if (!count) {
        if (wasShown) ctx.ui.setWidget('hc-inbox', undefined);
        requestWidgetRender = undefined;
      } else if (!wasShown) {
        ctx.ui.setWidget(
          'hc-inbox',
          (tui, theme) => {
            requestWidgetRender = () => tui.requestRender();
            return {
              render(width) {
                const state = widgetState();
                const title = theme.fg('dim', 'Herdr Inbox');
                const count = theme.fg('accent', `(${pendingCount})`);
                const status = theme.fg(state === 'pending' ? 'dim' : 'warning', state);
                return [truncateToWidth(`${title} ${count} | ${status}`, width)];
              },
              invalidate() {},
            };
          },
          { placement: 'aboveEditor' },
        );
      } else {
        requestWidgetRender?.();
      }
    };

    // Pi sessions are append-only. A restored session can reuse IDs with new entry objects.
    let cached:
      | {
          manager: WeakRef<typeof ctx.sessionManager>;
          sessionId: string;
          leafId: string;
          leaf: WeakRef<SessionEntry>;
          ids: Set<string>;
        }
      | undefined;
    const branchKey = (manager: typeof ctx.sessionManager) => {
      try {
        const sessionId = manager.getSessionId?.();
        const leafId = manager.getLeafId?.();
        const leaf = manager.getLeafEntry?.();
        if (sessionId && leafId && leaf?.id === leafId) return { sessionId, leafId, leaf };
      } catch {
        // Without a reliable key, always read the branch.
      }
    };
    const committedIds = () => {
      const manager = ctx.sessionManager;
      const key = branchKey(manager);
      if (
        key &&
        cached &&
        cached.manager.deref() === manager &&
        cached.sessionId === key.sessionId &&
        cached.leafId === key.leafId &&
        cached.leaf.deref() === key.leaf
      ) {
        return cached.ids;
      }
      cached = undefined;
      const branch = manager.getBranch();
      const ids = new Set<string>();
      for (const entry of branch) {
        if (entry.type !== 'custom_message' || entry.customType !== hcMessageType) continue;
        for (const id of messageIds(entry.details)) ids.add(id);
      }
      if (key && branch.at(-1) === key.leaf) {
        const { sessionId, leafId, leaf } = key;
        cached = { manager: new WeakRef(manager), sessionId, leafId, leaf: new WeakRef(leaf), ids };
      }
      return ids;
    };

    const reconcile = async () => {
      const entries = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && filePattern.test(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (!entries.length) return [];
      const committed = committedIds();
      for (const id of inFlight.keys()) {
        if (committed.has(id)) inFlight.delete(id);
      }
      return (
        await Promise.all(
          entries.map(async (name) => {
            const [, id, format] = filePattern.exec(name)!;
            const file = join(dir, name);
            if (committed.has(id!)) {
              await rm(file, { force: true });
              return;
            }
            return readMail(file, id!, format!);
          }),
        )
      ).filter((mail) => mail !== undefined);
    };

    const resetBackoff = () => {
      statusDelay = scanInterval;
      checkStatusAfter = 0;
    };
    const scan = (reason: Scan) => {
      // Serialize scans and boundary decisions so only one of them can claim a message.
      tail = tail
        .then(async (): Promise<BoundaryResult | undefined> => {
          if (closed) return;
          const batch = await reconcile();
          if (closed) return;
          updateWidget(batch.length);
          const event = typeof reason === 'object' ? reason : undefined;
          if (event?.type === 'settled') {
            for (const [id, handoffRun] of inFlight) {
              if (handoffRun <= event.run) inFlight.delete(id);
            }
          }
          // Wait for an earlier handoff to commit before delivering newer messages.
          if (!batch.length || reason === 'ack' || batch.some(({ id }) => inFlight.has(id))) return;
          const boundary = event?.type === 'settled' ? undefined : event;
          const eligible = () =>
            !closed &&
            !prompts &&
            !ctx.hasPendingMessages() &&
            (boundary
              ? boundary.outcome === 'completed' &&
                !ctx.signal?.aborted &&
                boundary.context.pendingMessages.every(
                  (message) => message.role === 'custom' && message.customType === hcMessageType,
                )
              : !idlePaused && ctx.isIdle() && !inFlight.size);
          if (!eligible() || Date.now() < checkStatusAfter) return;
          await refreshMachineNames(batch);
          if (!eligible()) return;
          const current = await hc.get(address, statusTimeout).catch((error: unknown) => {
            if (!(error instanceof HcTimeoutError)) throw error;
            return undefined;
          });
          if (closed) return;
          lastStatusBlocked = !current || current.status?.state === 'blocked';
          if (
            !current ||
            current.address !== address ||
            current.created_ms !== terminal.created_ms ||
            current.state !== 'live' ||
            current.status?.app !== 'pi' ||
            current.status.state === 'blocked'
          ) {
            checkStatusAfter = Date.now() + statusDelay;
            statusDelay = Math.min(statusDelay * 2, maxStatusDelay);
            updateWidget();
            return;
          }
          resetBackoff();
          updateWidget();
          if (!eligible()) return;
          // An idle handoff belongs to the next run even if Pi defers it during settlement.
          const handoffRun = boundary ? run : run + 1;
          for (const mail of batch) inFlight.set(mail.id, handoffRun);
          if (boundary) {
            // The entry is committed after all boundary handlers return. Use the next scan if
            // another extension is still handling the boundary when this check runs.
            setImmediate(() => void scan('ack')).unref();
            return {
              entries: [
                ...boundary.entries,
                ...batch.map((mail) => ({
                  type: 'custom_message' as const,
                  customType: hcMessageType,
                  content: formatReport(mail),
                  display: true,
                  details: { hcMessageId: mail.id, ...senderDetails(mail) },
                })),
              ],
              continue: true,
            };
          }
          pi.sendMessage(
            {
              customType: hcMessageType,
              content: batch.map(formatReport).join('\n\n'),
              display: true,
              details: {
                hcMessageIds: batch.map((mail) => mail.id),
                hcMessages: batch.map((mail) => ({ id: mail.id, ...senderDetails(mail) })),
              },
            },
            { triggerTurn: true },
          );
        })
        .then((result) => {
          reportedScanError = false;
          return result;
        })
        .catch((error: unknown) => {
          if (closed || reportedScanError) return;
          reportedScanError = true;
          ctx.ui.notify(
            `Could not process the HC inbox: ${error instanceof Error ? error.message : String(error)}`,
            'warning',
          );
          return undefined;
        });
      return tail;
    };
    const wake = (reset = false) => {
      if (closed) return;
      if (reset) resetBackoff();
      updateWidget();
      if (wakeScheduled) return;
      wakeScheduled = true;
      void scan('idle').finally(() => {
        wakeScheduled = false;
      });
    };

    const reportCleanupError = (error: unknown) => {
      if (closed) return;
      ctx.ui.notify(
        `Could not clean up HC inboxes: ${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    };
    await scan('ack');
    await pruneTemporaryFiles(dir).catch(reportCleanupError);
    // Pi reloads extensions for a replacement session, so this instance cannot know whether the
    // previous one left the paused label set. Clear it along with publishing the mailbox.
    await pausedLabel;
    publishedPaused = false;
    await hc.command('label', [
      '--',
      address,
      `${inboxLabelKey}=${inboxVersion}`,
      `${inboxPathLabelKey}=${labelPath(dir)}`,
      `${inboxPausedLabelKey}=`,
    ]);

    // Periodic scans also cover native Pi dialogs and missed file notifications.
    let watcher: FSWatcher | undefined;
    try {
      watcher = watchInbox?.(dir, { persistent: false }, (_event, file) => {
        if (!file || filePattern.test(file)) wake();
      });
      watcher?.on('error', () => watcher?.close());
    } catch {
      // The periodic scan also works on file systems without a watcher.
    }
    const timer = setInterval(wake, scanInterval).unref();
    const cleanup = new AbortController();
    mailbox = {
      scan,
      async takeParentInterrupt() {
        const file = join(dir, interruptMarker);
        const data = await readFile(file, 'utf8').catch(() => undefined);
        if (data === undefined) return false;
        await rm(file, { force: true });
        try {
          const { from, at } = JSON.parse(data);
          const age = Date.now() - at;
          return (
            !!terminal.parent && from === terminal.parent && age >= 0 && age < interruptMarkerAge
          );
        } catch {
          return false;
        }
      },
      async clearParentInterrupt() {
        await rm(join(dir, interruptMarker), { force: true });
      },
      refreshWidget: updateWidget,
      wake,
      async close(quit) {
        closed = true;
        cleanup.abort();
        clearInterval(timer);
        watcher?.close();
        updateWidget(0);
        if (quit) {
          try {
            await hc.command('label', [
              '--',
              address,
              `${inboxLabelKey}=`,
              `${inboxPathLabelKey}=`,
              `${inboxPausedLabelKey}=`,
            ]);
          } finally {
            await tail;
            await rm(dir, { recursive: true, force: true });
          }
        } else {
          await tail;
          await reconcile();
        }
      },
    };
    wake();
    const cleaner = new HcClient(pi.exec.bind(pi), cleanup.signal);
    void pruneClosedInboxes(cleaner, root, address, cleanup.signal).catch(reportCleanupError);
  });

  pi.on('ui_prompt_start', () => {
    prompts++;
    mailbox?.refreshWidget();
  });
  pi.on('ui_prompt_end', () => {
    prompts = Math.max(0, prompts - 1);
    mailbox?.wake(true);
  });
  pi.on('agent_start', async () => {
    run++;
    // hc reports an interrupt of an idle Pi as stopped too, and that leaves its notice behind.
    // A notice written during this run comes later, so a human Esc in this run still pauses.
    await mailbox?.clearParentInterrupt().catch(() => {});
  });
  pi.on('turn_start', async () => {
    await mailbox?.scan('ack');
  });
  pi.on('turn_end', (event) => mailbox?.scan(event));
  pi.on('agent_before_settle', (event) => mailbox?.scan(event));
  pi.on('agent_settled', async ({ aborted }) => {
    if (aborted) {
      // Pause first: an idle scan may already be checking Herdr status.
      idlePaused = true;
      mailbox?.refreshWidget();
      // A parent that stops its child with hc_stop goes on to redirect it with hc_send, and the
      // child has no user to resume it. Esc pressed by a human still pauses.
      if (await mailbox?.takeParentInterrupt()) {
        idlePaused = false;
        mailbox?.refreshWidget();
      }
      await publishPaused();
    }
    await mailbox?.scan({ type: 'settled', run });
  });
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'user') return;
    idlePaused = false;
    void publishPaused();
    mailbox?.wake();
  });
  pi.on('session_shutdown', async ({ reason }) => {
    const previous = mailbox;
    mailbox = undefined;
    prompts = 0;
    await previous?.close(reason === 'quit');
  });
}
