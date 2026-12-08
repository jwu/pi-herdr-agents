import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { HcClient } from './hc-client.ts';
import { sendWithMailbox } from './hc-mailbox.ts';

const maxErrorLength = 2_000;

interface RunMessage {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
}

/** The error that ended a run, or undefined when its last assistant message did not fail. */
export function runError(messages: readonly unknown[]) {
  const last = [...messages]
    .reverse()
    .find((message) => (message as RunMessage | undefined)?.role === 'assistant') as
    RunMessage | undefined;
  if (last?.stopReason !== 'error') return undefined;
  const error = last.errorMessage?.trim() || 'The model request failed without an error message.';
  return error.length > maxErrorLength ? `${error.slice(0, maxErrorLength)}…` : error;
}

/** Forward errors, missing parent reports, and blocking dialogs from a local child. */
export function registerHcHealth(
  pi: Pick<ExtensionAPI, 'exec' | 'on'>,
  address: string,
  inboxRoot?: string,
) {
  const hc = new HcClient(pi.exec.bind(pi));
  let self: Promise<{ name: string; parent: string } | null> | undefined;
  const lookup = () =>
    (self ??= hc
      .get(address)
      .then(({ name, parent }) =>
        parent && !parent.includes('/') ? { name: name ?? address, parent } : null,
      )
      .catch(() => {
        self = undefined;
        return null;
      }));

  async function report(news: string) {
    const me = await lookup();
    if (!me) return;
    const label = me.name === address ? address : `${address} (${me.name})`;
    try {
      await sendWithMailbox(
        hc,
        me.parent,
        address,
        `[Automatic notice from the pi-herdr-agents extension] ${label} ${news}`,
        { root: inboxRoot },
      );
    } catch {
      // hc still shows the child's status if the notice could not be queued.
    }
  }

  let lastRun: readonly unknown[] = [];
  let reportedToParent = false;
  // One silent_done per gap between parent reports, so runs a human starts in the child's pane
  // or replies to siblings do not wake the parent again and again.
  let silentNoticeSent = false;
  pi.on('agent_start', () => {
    lastRun = [];
  });
  pi.on('agent_end', (event) => {
    lastRun = event.messages;
  });
  // Pi can emit multiple agent_start/agent_end pairs before settling one run.
  pi.on('agent_settled', async ({ aborted }) => {
    const error = runError(lastRun);
    const missingReport = lastRun.length > 0 && !reportedToParent;
    lastRun = [];
    reportedToParent = false;
    if (aborted) return;
    if (error) await report(`stopped with an error and cannot report on its own:\n\n${error}`);
    else if (missingReport && !silentNoticeSent) {
      silentNoticeSent = true;
      // Not awaited, so Pi reports the child as done without waiting for hc.
      void report(
        '[silent_done] finished its run without reporting to its parent with hc_send. Read its transcript with hc_read. No further silent_done notice is sent until it reports to its parent.',
      );
    }
  });
  // Not awaited, so the dialog opens without waiting for hc.
  pi.on('ui_prompt_start', (event) => {
    const title = event.title ? `: ${event.title}` : '';
    void report(`is blocked on a ${event.kind} dialog${title}. Read its screen with hc_read.`);
  });

  return () => {
    reportedToParent = true;
    silentNoticeSent = false;
  };
}
