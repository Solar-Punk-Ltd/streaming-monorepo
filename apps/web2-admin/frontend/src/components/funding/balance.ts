import {
  FUNDING_KIND_DECIMALS,
  NODE_GAS_FUND_WEI,
  sumBaseUnits,
  type AdminFundingNode,
  type FundingTransferKind,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { formatUnits, readAmount, roundUpUnits } from './amounts';

/** Gnosis Chain's block explorer, where a transfer is looked up by its hash. The one place the page names it. */
export const EXPLORER_TX_URL = 'https://gnosis.blockscout.com/tx/';

export function txUrl(hash: string): string {
  return `${EXPLORER_TX_URL}${hash}`;
}

export interface NodeGroup {
  key: string;
  title: string;
  catalogue: boolean;
  nodes: AdminFundingNode[];
}

type Inventory = Pick<FundingView, 'stages' | 'catalogue'>;

/** The catalogue node in a group of its own on top, then each stage's nodes under its name, in the admin's order. */
export function nodeGroups(view: Inventory): NodeGroup[] {
  const groups: NodeGroup[] = view.catalogue
    ? [{ key: 'catalogue', title: 'Catalogue node', catalogue: true, nodes: [view.catalogue] }]
    : [];
  for (const stage of view.stages) {
    groups.push({ key: `stage:${stage.stageId}`, title: stage.name, catalogue: false, nodes: stage.nodes });
  }
  return groups;
}

/**
 * A node's name on one line: its label without the stage name the manager starts it with, such as `360p rung,
 * dev-stage-1-360p` out of `dev-stage-1-uploader 360p rung, dev-stage-1-360p`, since the line under it names the
 * stage. A label that does not start with it, the catalogue node's among them, is the name as it is.
 */
export function nodeName(node: AdminFundingNode, group: NodeGroup): string {
  const prefix = `${group.title} `;
  return !group.catalogue && node.label.startsWith(prefix) && node.label.length > prefix.length
    ? node.label.slice(prefix.length)
    : node.label;
}

/** The line under a node's name: its stage and its role, or its role alone for the catalogue node. */
export function nodeCaption(node: AdminFundingNode, group: NodeGroup): string {
  return group.catalogue ? node.role : `${group.title} · ${node.role}`;
}

/**
 * Every node once, in the order the page lists them. A node pool shared by two stages is listed under both with one
 * nodeId, so it is ticked, confirmed, counted and sent once.
 */
export function allNodes(view: Inventory): AdminFundingNode[] {
  const byId = new Map<string, AdminFundingNode>();
  for (const node of nodeGroups(view).flatMap((group) => group.nodes)) {
    if (!byId.has(node.nodeId)) byId.set(node.nodeId, node);
  }
  return [...byId.values()];
}

/** The nodes whose wallet address the operator has yet to confirm: new ones and changed ones the manager could read. */
export function unconfirmedNodes(view: Inventory): AdminFundingNode[] {
  return allNodes(view).filter((node) => node.walletAddress !== null && node.pin !== 'pinned');
}

/** What the operator entered for one node: whether it is ticked, and the two amounts as typed. */
export interface NodeDraft {
  ticked: boolean;
  xdai: string;
  xbzz: string;
}

export type Drafts = Readonly<Record<string, NodeDraft>>;

/** A node nothing is entered for: not ticked, and both amounts empty. */
export const NO_DRAFT: NodeDraft = { ticked: false, xdai: '', xbzz: '' };

/** Whether any node the page lists is ticked or has an amount typed: what Clear all would clear. */
export function hasDrafts(view: Inventory, drafts: Drafts): boolean {
  return allNodes(view).some((node) => {
    const draft = drafts[node.nodeId];
    return draft !== undefined && (draft.ticked || draft.xdai !== '' || draft.xbzz !== '');
  });
}

/**
 * The least xDAI Fund all leaves in the xDAI field of a node that holds none, in wei: 0.01 xDAI, for the gas of its
 * operations. The tabs count a node as having no xDAI only when it holds 0.
 */
export const GAS_WEI = NODE_GAS_FUND_WEI;

/** {@link GAS_WEI} as the xDAI field takes it: `0.01`. */
export const GAS_XDAI = formatUnits(GAS_WEI, FUNDING_KIND_DECIMALS.xdai);

/**
 * What a node needs for what is ticked on the Stamps or the Chequebooks tab, or for a stamp a buy dialog buys: the xBZZ
 * Fund all enters or the funding wizard sends, in PLUR, or null when it lacks none, and whether it holds no xDAI for
 * the gas. For a stamp operation the xBZZ carries the price margin ({@link fundWithMargin}); for a chequebook deposit
 * it is what the node lacks, exactly. Either is rounded up to three decimals.
 */
export interface FundNeed {
  readonly fundPlur: string | null;
  readonly noGas: boolean;
}

/**
 * The nodes Fund all funds, by id, in the order the ledgers list them: each one short of xBZZ or with no xDAI, the
 * nodes the tab's bar names. Fund all stands beside the tab's button while there is any.
 */
export function fundNeeds(ledgers: ReadonlyMap<string, FundNeed>): ReadonlyMap<string, FundNeed> {
  return new Map([...ledgers].filter(([, need]) => need.fundPlur !== null || need.noGas));
}

/**
 * The margin Fund all and the funding wizard add for a stamp operation, in percent of the operation's cost: the price
 * of postage may rise while the xBZZ is on its way, and the node still holds enough. A chequebook deposit takes none.
 */
export const FUND_PRICE_MARGIN_PERCENT = 10;

/**
 * The xBZZ Fund all enters, or the funding wizard sends, for a node short of it for a stamp operation: enough to bring
 * the node to the operation's cost plus {@link FUND_PRICE_MARGIN_PERCENT} of that cost, `cost × 1.10 − what it holds`,
 * rounded up to three decimals, in PLUR. `shortPlur` is what the node lacks for the cost itself, exactly, or null when
 * it lacks none, and then it needs nothing: the margin changes the amount, not when funding is asked for.
 */
export function fundWithMargin(costPlur: string, shortPlur: string | null): string | null {
  if (shortPlur === null) return null;
  const margin = (BigInt(costPlur) * BigInt(FUND_PRICE_MARGIN_PERCENT) + 99n) / 100n;
  return roundUpUnits(BigInt(shortPlur) + margin, FUNDING_KIND_DECIMALS.xbzz).toString();
}

/**
 * Whether every reason an operation cannot be asked for is a funding one: a node short of xBZZ or holding no xDAI. The
 * Stamps and the Chequebooks tabs' checks say one sentence for each, which `ledgers` count, among `problems`. Then the
 * operation's button opens the funding wizard rather than standing disabled; any other reason still disables it.
 */
export function fundingOnly(problems: readonly string[], ledgers: ReadonlyMap<string, FundNeed>): boolean {
  let funding = 0;
  for (const need of ledgers.values()) funding += (need.fundPlur === null ? 0 : 1) + (need.noGas ? 1 : 0);
  return funding > 0 && problems.length === funding;
}

/**
 * The xBZZ fields Fund all filled in with the price margin, by node id, each with the amount as it entered
 * it. `margin` says whether `needs` carry it, as a stamp operation's do; a fill without it, a chequebook deposit's,
 * takes its nodes off.
 */
export function marginFills(
  current: ReadonlyMap<string, string>,
  needs: ReadonlyMap<string, FundNeed>,
  margin: boolean,
): ReadonlyMap<string, string> {
  const next = new Map(current);
  for (const [nodeId, need] of needs) {
    if (need.fundPlur === null) continue;
    if (margin) next.set(nodeId, formatUnits(need.fundPlur, FUNDING_KIND_DECIMALS.xbzz));
    else next.delete(nodeId);
  }
  return next;
}

/** The nodes whose xBZZ field still holds the amount Fund all entered with the price margin, by id. */
export function marginNodes(drafts: Drafts, fills: ReadonlyMap<string, string>): string[] {
  return [...fills].filter(([nodeId, amount]) => drafts[nodeId]?.xbzz === amount).map(([nodeId]) => nodeId);
}

/** The Balance tab's line for the nodes whose xBZZ field holds the price margin, named by their labels. */
export function marginLine(labels: readonly string[]): string {
  const names =
    labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : (labels[0] ?? '');
  return `The xBZZ filled in for ${names} includes a ${FUND_PRICE_MARGIN_PERCENT}% margin for price moves.`;
}

/**
 * An amount field raised to `least`, in base units: what was typed, kept as typed, when it reads as that much or more;
 * otherwise `least`, every digit of it, in place of a smaller amount, an empty field or one that cannot be read.
 */
function raisedTo(typed: string, least: string, kind: FundingTransferKind): string {
  const decimals = FUNDING_KIND_DECIMALS[kind];
  const read = readAmount(typed, decimals);
  return read.kind === 'ok' && BigInt(read.value) >= BigInt(least) ? typed : formatUnits(least, decimals);
}

/**
 * The Balance tab's drafts once Fund all has entered what each node needs: the node ticked, its xBZZ field raised to
 * the xBZZ it lacks, and its xDAI field to {@link GAS_XDAI} when it holds no xDAI. A field never goes lower than
 * what was typed in it, and every other field, and every other node, keeps what was typed.
 */
export function fundAll(drafts: Drafts, needs: ReadonlyMap<string, FundNeed>): Drafts {
  const next: Record<string, NodeDraft> = { ...drafts };
  for (const [nodeId, need] of needs) {
    const draft = drafts[nodeId] ?? NO_DRAFT;
    next[nodeId] = {
      ticked: true,
      xdai: need.noGas ? raisedTo(draft.xdai, GAS_WEI, 'xdai') : draft.xdai,
      xbzz: need.fundPlur === null ? draft.xbzz : raisedTo(draft.xbzz, need.fundPlur, 'xbzz'),
    };
  }
  return next;
}

/** The amount field that takes the focus as the Balance tab is drawn: one node's field of one token. */
export interface NodeFocus {
  nodeId: string;
  kind: FundingTransferKind;
}

/**
 * Where the Balance tab puts the focus when Fund all opens it, which scrolls the field into view: in the first node's
 * xBZZ field when it lacks xBZZ, and in its xDAI field when the gas is all it lacks. None without a node.
 */
export function fundFocus(needs: ReadonlyMap<string, FundNeed>): NodeFocus | null {
  const [entry] = needs;
  if (!entry) return null;
  const [nodeId, need] = entry;
  return { nodeId, kind: need.fundPlur === null ? 'xdai' : 'xbzz' };
}

/** One transfer Send would ask for: an amount of one kind, in base units, to one node. */
export interface TransferLine {
  nodeId: string;
  label: string;
  kind: FundingTransferKind;
  amount: string;
}

export interface SendCheck {
  lines: TransferLine[];
  /** What the lines add up to, per kind, in base units. */
  totals: Record<FundingTransferKind, string>;
  over: Record<FundingTransferKind, boolean>;
  /** Why Send cannot send, in the order the page says them; empty when it can. */
  problems: string[];
}

export const TOKENS: Readonly<Record<FundingTransferKind, { name: string; decimals: number }>> = {
  xdai: { name: 'xDAI', decimals: FUNDING_KIND_DECIMALS.xdai },
  xbzz: { name: 'xBZZ', decimals: FUNDING_KIND_DECIMALS.xbzz },
};

const KINDS: readonly FundingTransferKind[] = ['xdai', 'xbzz'];

/**
 * The transfers the ticked nodes ask for, their totals against the brand wallet's balances, and every reason Send
 * cannot send them: an amount it cannot read, a node whose address is not confirmed, nothing to send, no wallet, a
 * balance it could not read, or a total over the balance. A zero or empty amount sends nothing.
 */
export function checkSend(view: Pick<FundingView, 'wallet' | 'stages' | 'catalogue'>, drafts: Drafts): SendCheck {
  const lines: TransferLine[] = [];
  const problems: string[] = [];
  for (const node of allNodes(view)) {
    const draft = drafts[node.nodeId];
    if (!draft?.ticked) continue;
    let sends = false;
    for (const kind of KINDS) {
      const read = readAmount(draft[kind], TOKENS[kind].decimals);
      if (read.kind === 'invalid') {
        problems.push(`The ${TOKENS[kind].name} amount for ${node.label}: ${read.problem}`);
      } else if (read.kind === 'ok' && read.value !== '0') {
        lines.push({ nodeId: node.nodeId, label: node.label, kind, amount: read.value });
        sends = true;
      }
    }
    if (sends && (node.walletAddress === null || node.pin !== 'pinned')) {
      problems.push(`Confirm the address of ${node.label} before sending to it.`);
    }
  }

  const sum = (kind: FundingTransferKind) =>
    sumBaseUnits(lines.filter((line) => line.kind === kind).map((line) => line.amount));
  const totals = { xdai: sum('xdai'), xbzz: sum('xbzz') };
  const over = { xdai: false, xbzz: false };

  if (lines.length === 0 && problems.length === 0) problems.push('Enter an amount beside a node to send it.');
  if (lines.length > 0) {
    const wallet = view.wallet;
    if (!wallet) {
      problems.push('There is no brand wallet to send from.');
    } else {
      for (const kind of KINDS) {
        if (totals[kind] === '0') continue;
        const balance = kind === 'xdai' ? wallet.xdaiWei : wallet.xbzzPlur;
        if (balance === null || !/^\d+$/.test(balance)) {
          problems.push(`The brand wallet's ${TOKENS[kind].name} balance could not be read.`);
        } else if (BigInt(totals[kind]) > BigInt(balance)) {
          over[kind] = true;
          problems.push(`That is more ${TOKENS[kind].name} than the brand wallet holds.`);
        }
      }
    }
  }

  return { lines, totals, over, problems };
}
