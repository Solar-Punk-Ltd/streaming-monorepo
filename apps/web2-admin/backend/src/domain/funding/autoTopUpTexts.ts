import {
  AUTO_TOPUP_AMOUNT_PLACES,
  AUTO_TOPUP_MONTH_DAYS,
  SECONDS_PER_DAY,
  XBZZ_DECIMALS,
  XDAI_DECIMALS,
  formatRoundedUnits,
} from '@streaming-monorepo/web2-admin-common';
import type { Notice } from '@streaming-monorepo/web2-admin-common';

/**
 * The words of stamp auto top-up: the warnings as the Auto top-up tab and the notices show them, and the notices
 * themselves, one kind each, as docs/architecture/funding.md's "Notices and warnings" lists them. Each is short: a
 * subject that says what is wrong and where, a line of numbers, and a line of what to do. Every name and amount comes
 * from the funding view. Nothing here holds a secret, a stream key or a password: a notice names stamps, nodes, public
 * wallet addresses and amounts.
 */

/** What every funding notice's title starts with. */
export const AUTO_TOPUP_NOTICE_TITLE_PREFIX = '[Funding]';

/** `1.50`, from PLUR: an amount as {@link xbzzText} writes it, without its unit. */
export function xbzzAmount(plur: string | bigint): string {
  return formatRoundedUnits(plur.toString(), XBZZ_DECIMALS, AUTO_TOPUP_AMOUNT_PLACES);
}

function xdaiAmount(wei: string | bigint): string {
  return formatRoundedUnits(wei.toString(), XDAI_DECIMALS, AUTO_TOPUP_AMOUNT_PLACES);
}

/** `1.50 xBZZ`, from PLUR, rounded half up to two decimals: `<0.01 xBZZ` for less above zero. */
export function xbzzText(plur: string | bigint): string {
  return `${xbzzAmount(plur)} xBZZ`;
}

/** `0.01 xDAI`, from wei, rounded as {@link xbzzText} is. */
export function xdaiText(wei: string | bigint): string {
  return `${xdaiAmount(wei)} xDAI`;
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? '' : 's'}`;
}

/** `7 d 20 h`, `5 h`, `3 d`, `under 1 h`: a time left, to the hour, rounded down. */
export function timeLeftText(seconds: number): string {
  if (seconds <= 0) return '0 h';
  const days = Math.floor(seconds / SECONDS_PER_DAY);
  const hours = Math.floor((seconds % SECONDS_PER_DAY) / 3600);
  if (days === 0) return hours === 0 ? 'under 1 h' : `${hours} h`;
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `05:00 UTC`: the time of day of a moment. */
export function clockText(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`;
}

/** `08 Dec 05:00 UTC`: a moment as every notice writes it. */
export function momentText(at: Date): string {
  return `${String(at.getUTCDate()).padStart(2, '0')} ${MONTHS[at.getUTCMonth()]} ${clockText(at)}`;
}

/** `0xefef…efef`: a batch as the words name it. */
export function shortBatchId(batchId: string): string {
  return `${batchId.slice(0, 6)}…${batchId.slice(-4)}`;
}

/** A marked stamp as the words name it: what it is, its batch, and the node that holds it. */
export interface StampName {
  /** `0x` and 64 hex digits. */
  batchId: string;
  /** What it is: `Catalogue batch`, `Stage "Main stage"`, `Archive stamp "Keynotes"`. */
  title: string;
  /** The label of the node that holds it and pays for its top-ups. */
  nodeLabel: string;
}

// --- The warnings ---------------------------------------------------------------------------------------------------

/**
 * A warning's message as it is kept: its subject on the first line, which a notice puts in its title or its list, then
 * its numbers and what to do.
 */
function warningMessage(subject: string, ...lines: string[]): string {
  return [subject, ...lines].join('\n');
}

/**
 * The brand wallet's xBZZ is under a month of top-ups for the marked stamps: the balance, the month's estimate, how
 * long the balance lasts, and how much to send where.
 */
export function walletXbzzWarningText(input: {
  balancePlur: string;
  monthlyEstimatePlur: string;
  walletAddress: string;
}): string {
  const balance = BigInt(input.balancePlur);
  const estimate = BigInt(input.monthlyEstimatePlur);
  const gap = estimate > balance ? estimate - balance : 0n;
  const days = estimate === 0n ? AUTO_TOPUP_MONTH_DAYS : Number((balance * BigInt(AUTO_TOPUP_MONTH_DAYS)) / estimate);
  const lasts = days === 0 ? 'lasts under a day' : `lasts about ${plural(days, 'day')}`;
  return warningMessage(
    'Brand wallet low on xBZZ',
    `${xbzzText(balance)} left; a month of top-ups needs ${xbzzAmount(estimate)} (${lasts}).`,
    `Send at least ${xbzzText(gap)} to ${input.walletAddress} on Gnosis Chain.`,
  );
}

/** The brand wallet's xDAI is under the xDAI warning: the balance, the warning, and where to send xDAI. */
export function walletXdaiWarningText(input: {
  balanceWei: string;
  thresholdWei: string;
  walletAddress: string;
}): string {
  return warningMessage(
    'Brand wallet low on xDAI',
    `${xdaiText(input.balanceWei)} left (warning at ${xdaiAmount(input.thresholdWei)}). Without it no node can be funded.`,
    `Send xDAI to ${input.walletAddress} on Gnosis Chain.`,
  );
}

/**
 * A node's chequebook is under the chequebook warning: the node, what it can pay out, the warning, and where to
 * deposit. The Chequebooks tab deposits into an uploader's or a rung's; the manager never moves a gateway's.
 */
export function chequebookLowWarningText(input: {
  nodeLabel: string;
  /** Whether the node is a gateway, whose chequebook the brand wallet deposits into by contract. */
  gateway: boolean;
  /** Whether it is a chequebook added by hand, read by its total, which the brand wallet deposits into by contract. */
  added?: boolean;
  /** What it can pay out, or for an added chequebook its total, PLUR. */
  availablePlur: string;
  thresholdPlur: string;
}): string {
  const where =
    input.gateway || input.added
      ? 'Deposit on Funding → Chequebooks; the brand wallet pays by contract.'
      : 'Deposit on Funding → Chequebooks.';
  const left = input.added ? 'in all' : 'left';
  return warningMessage(
    `Chequebook low: ${input.nodeLabel}`,
    `${xbzzText(input.availablePlur)} ${left} (warning at ${xbzzAmount(input.thresholdPlur)}). ${where}`,
  );
}

/** A due marked stamp could not be topped up: the stamp, its time left and why, and what a person can do. */
export function topUpFailedWarningText(input: {
  stamp: StampName;
  /** Null when its node could not be read. */
  ttlSeconds: number | null;
  /** Why, in a short sentence that names the node. */
  reason: string;
  /** What a person can do, in a short sentence. */
  action: string;
}): string {
  const left = input.ttlSeconds === null ? 'Time left unread.' : `${timeLeftText(input.ttlSeconds)} left.`;
  return warningMessage(`Top-up failed: ${input.stamp.title}`, `${left} ${input.reason}`, input.action);
}

/**
 * A marked stamp expired, or its node holds it no more: which one, and that it takes a new batch, marked, with this one
 * unmarked, since the Stamps tab lists it no more once a new batch takes its place.
 */
export function stampExpiredWarningText(stamp: StampName): string {
  return warningMessage(
    `Stamp expired: ${stamp.title}`,
    `On ${stamp.nodeLabel}, batch ${shortBatchId(stamp.batchId)}. It can't be topped up.`,
    'Buy a new one (Funding → Stamps → Buy new), mark it, and unmark this one.',
  );
}

// --- The notices ----------------------------------------------------------------------------------------------------

/** One coming top-up, as the "top-ups coming up" notice lists it. */
export interface ComingTopUpText {
  stamp: StampName;
  ttlSeconds: number;
  /** When it falls due, or fell due. */
  dueAt: Date;
  due: boolean;
  days: number;
  costPlur: string;
}

/** What the brand wallet will send a node for its coming top-ups, and when. */
export interface ComingNodeText {
  nodeLabel: string;
  /** The xBZZ the brand wallet sends it: `0` when it holds enough. */
  sendPlur: string;
  /** The xDAI the brand wallet sends it for gas, or null when it holds enough. */
  gasSendWei: string | null;
  /**
   * When the send goes: `at` the earliest moment, `now` at once because a stamp has under two look-aheads left, or
   * why none goes by itself.
   */
  when:
    | { kind: 'at'; at: Date }
    | { kind: 'now' }
    | { kind: 'paused' }
    | { kind: 'unconfirmed' }
    | { kind: 'not_sendable' };
  /**
   * Whether it is an added batch, which the brand wallet tops up itself by contract: `sendPlur` is then the top-up's
   * cost.
   */
  contract?: boolean;
}

/** `0.36 xBZZ and 0.01 xDAI for gas`: what a node lacks, or null when it holds enough. */
function lackText(node: ComingNodeText): string | null {
  const parts = [
    ...(BigInt(node.sendPlur) > 0n ? [xbzzText(node.sendPlur)] : []),
    ...(node.gasSendWei !== null ? [`${xdaiText(node.gasSendWei)} for gas`] : []),
  ];
  return parts.length === 0 ? null : parts.join(' and ');
}

/**
 * What a short node is sent and when, or why nothing goes to it by itself. With no brand wallet nothing is sent, so a
 * node that would be sent its lack is to be funded by hand.
 */
function nodeSendText(node: ComingNodeText, lack: string, lookAheadDays: number, brandWallet: boolean): string {
  const label = node.nodeLabel;
  if (node.contract) return contractTopUpText(node, lack, lookAheadDays, brandWallet);
  const sent = node.when.kind === 'at' || node.when.kind === 'now';
  if (sent && !brandWallet) return `${label} is short ${lack}: fund it by hand.`;
  switch (node.when.kind) {
    case 'at':
      return `${label} is short: the brand wallet sends it ${lack} from ${momentText(node.when.at)}.`;
    case 'now':
      return `${label} is short: the brand wallet sends it ${lack} without waiting, as a stamp has under ${lookAheadDays * 2} d left.`;
    case 'paused':
      return `${label} is short ${lack}, and the wallet job is paused: fund it on Funding → Balance, or resume the job.`;
    case 'unconfirmed':
      return `${label} is short ${lack}, and its address isn't confirmed: confirm it on Funding → Balance.`;
    case 'not_sendable':
      return `${label} is short ${lack}, and the brand wallet doesn't send to it: fund it by hand.`;
  }
}

/** When the brand wallet tops an added batch up by contract, or why it does not. */
function contractTopUpText(node: ComingNodeText, cost: string, lookAheadDays: number, brandWallet: boolean): string {
  const label = node.nodeLabel;
  if (!brandWallet) return `${label}: there is no brand wallet to top it up by contract; top it up by hand.`;
  switch (node.when.kind) {
    case 'now':
      return `${label}: the brand wallet tops it up by contract for ${cost} without waiting, as it has under ${lookAheadDays * 2} d left.`;
    case 'paused':
      return `${label}: the wallet job is paused, so the brand wallet doesn't top it up: top it up on Funding → Stamps, or resume the job.`;
    case 'at':
      return `${label}: the brand wallet tops it up by contract for ${cost} from ${momentText(node.when.at)}.`;
    default:
      return `${label}: the brand wallet tops it up by contract for ${cost}.`;
  }
}

function brandWalletLine(
  wallet: { address: string; xbzzPlur: string | null; xdaiWei: string | null } | null,
  nodes: readonly ComingNodeText[],
): string {
  if (wallet === null) return 'No brand wallet: fund the nodes by hand.';
  if (wallet.xbzzPlur === null || wallet.xdaiWei === null) return `Brand wallet ${wallet.address}: could not be read.`;
  const sendTotal = nodes.reduce((sum, node) => sum + BigInt(node.sendPlur), 0n);
  const gasTotal = nodes.reduce((sum, node) => sum + BigInt(node.gasSendWei ?? '0'), 0n);
  const holds = `Brand wallet: ${xbzzText(wallet.xbzzPlur)}, ${xdaiText(wallet.xdaiWei)}`;
  if (BigInt(wallet.xbzzPlur) >= sendTotal && BigInt(wallet.xdaiWei) >= gasTotal) return `${holds}. Enough.`;
  const need = gasTotal > 0n ? `${xbzzText(sendTotal)} and ${xdaiText(gasTotal)}` : xbzzText(sendTotal);
  return `${holds}; the sends need ${need}. Not enough: send it the rest, to ${wallet.address} on Gnosis Chain.`;
}

/**
 * "Top-ups coming up": each stamp's node, time left, when it falls due, the days it gets and their cost; under the
 * first stamp of a short node, what the brand wallet sends it and when; the brand wallet's balance, and whether it
 * covers the sends.
 */
export function comingNotice(input: {
  topUps: readonly ComingTopUpText[];
  nodes: readonly ComingNodeText[];
  lookAheadDays: number;
  brandWallet: { address: string; xbzzPlur: string | null; xdaiWei: string | null } | null;
}): Notice {
  const lines: string[] = [];
  const told = new Set<string>();
  for (const topUp of input.topUps) {
    const due = topUp.due ? 'due now' : `due ${momentText(topUp.dueAt)}`;
    const head =
      `- ${topUp.stamp.title} (${topUp.stamp.nodeLabel}): ${timeLeftText(topUp.ttlSeconds)} left, ${due}. ` +
      `+${plural(topUp.days, 'day')} for ${xbzzText(topUp.costPlur)}.`;
    const node = input.nodes.find((candidate) => candidate.nodeLabel === topUp.stamp.nodeLabel);
    const lack = node ? lackText(node) : null;
    if (node && lack === null) {
      lines.push(`${head} Node has enough.`);
      continue;
    }
    lines.push(head);
    if (node && lack !== null && !told.has(node.nodeLabel)) {
      told.add(node.nodeLabel);
      lines.push(`  ${nodeSendText(node, lack, input.lookAheadDays, input.brandWallet !== null)}`);
    }
  }
  for (const node of input.nodes) {
    const lack = lackText(node);
    const listed = input.topUps.some((topUp) => topUp.stamp.nodeLabel === node.nodeLabel);
    if (lack !== null && !listed) {
      lines.push(`- ${nodeSendText(node, lack, input.lookAheadDays, input.brandWallet !== null)}`);
    }
  }
  lines.push(brandWalletLine(input.brandWallet, input.nodes));
  lines.push('To stop a top-up, unmark its stamp on Funding → Auto top-up.');
  return {
    title: `${AUTO_TOPUP_NOTICE_TITLE_PREFIX} ${plural(input.topUps.length, 'stamp top-up')} coming up`,
    text: `${lines.join('\n')}\n`,
  };
}

/** The subject of each warning kind, for a message kept before warnings had their subject on their first line. */
const WARNING_TITLES = {
  wallet_xbzz: 'Brand wallet low on xBZZ',
  wallet_xdai: 'Brand wallet low on xDAI',
  topup_failed: 'Top-up failed',
  stamp_expired: 'Stamp expired',
  chequebook_low: 'Chequebook low',
} as const;

/** A warning as a notice carries it. */
export interface WarningNoticeItem {
  kind: keyof typeof WARNING_TITLES;
  message: string;
  since: Date;
}

/** A warning's subject, its first line, and the lines under it. A one-line message is named by its kind. */
function warningParts(warning: WarningNoticeItem): { subject: string; lines: string[] } {
  const [first, ...rest] = warning.message.split('\n');
  return rest.length > 0 && first
    ? { subject: first, lines: rest }
    : { subject: WARNING_TITLES[warning.kind], lines: [warning.message] };
}

/**
 * The first notice of warnings raised since the last run: one warning's subject as the title and its lines as the
 * text, or a count as the title and each warning's subject and lines when several were raised at once.
 */
export function newWarningsNotice(warnings: readonly WarningNoticeItem[]): Notice {
  if (warnings.length === 1) {
    const { subject, lines } = warningParts(warnings[0]!);
    return { title: `${AUTO_TOPUP_NOTICE_TITLE_PREFIX} ${subject}`, text: `${lines.join('\n')}\n` };
  }
  const lines = warnings.flatMap((warning) => {
    const parts = warningParts(warning);
    return [`- ${parts.subject}`, ...parts.lines.map((line) => `  ${line}`)];
  });
  return {
    title: `${AUTO_TOPUP_NOTICE_TITLE_PREFIX} ${warnings.length} new warnings`,
    text: `${lines.join('\n')}\n`,
  };
}

/** The daily notice of the warnings still open, each by its subject with the moment it was first seen. */
export function standingWarningsNotice(warnings: readonly WarningNoticeItem[]): Notice {
  const lines = warnings.map((warning) => `- ${warningParts(warning).subject}, since ${momentText(warning.since)}`);
  return {
    title: `${AUTO_TOPUP_NOTICE_TITLE_PREFIX} ${plural(warnings.length, 'warning')} still open`,
    text: `${lines.join('\n')}\nDetails on Funding → Auto top-up.\n`,
  };
}
