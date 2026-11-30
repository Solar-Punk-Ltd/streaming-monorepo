import {
  FUNDING_KIND_DECIMALS,
  type FundingTransferKind,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { roundUpUnits } from './amounts';
import { allNodes, type FundNeed, type SendCheck } from './balance';

type Inventory = Pick<FundingView, 'stages' | 'catalogue'>;

/** A balance as the view gives it, or null when the manager could not read it. */
function units(value: string | null | undefined): bigint | null {
  return value !== null && value !== undefined && /^\d+$/.test(value) ? BigInt(value) : null;
}

/**
 * What one node of the wizard is to hold once its send has arrived: at least `xbzzPlur`, or no xBZZ asked for, and
 * some xDAI when it held none.
 */
export interface NodeTarget {
  xbzzPlur: string | null;
  gas: boolean;
}

/**
 * Each node's target from the view the wizard read as it opened: the xBZZ it held then plus what it needs, and xDAI
 * when it held none. A node whose balance could not be read counts from none.
 */
export function wizardTargets(view: Inventory, needs: ReadonlyMap<string, FundNeed>): ReadonlyMap<string, NodeTarget> {
  const nodes = new Map(allNodes(view).map((node) => [node.nodeId, node]));
  return new Map(
    [...needs].map(([nodeId, need]): [string, NodeTarget] => {
      const held = units(nodes.get(nodeId)?.xbzzPlur) ?? 0n;
      return [
        nodeId,
        { xbzzPlur: need.fundPlur === null ? null : (held + BigInt(need.fundPlur)).toString(), gas: need.noGas },
      ];
    }),
  );
}

/** Where the nodes stand against their targets. */
export interface Arrival {
  /** What each node still lacks, as `fundNeeds` gives it: the xBZZ rounded up to three decimals, and the gas. */
  missing: ReadonlyMap<string, FundNeed>;
  /** Whether a node's balance could not be read, so whether it arrived cannot be told yet. */
  unread: boolean;
}

/** What the nodes still lack of their targets in `view`. Every node holds its target once `missing` is empty. */
export function arrivalOf(view: Inventory, targets: ReadonlyMap<string, NodeTarget>): Arrival {
  const nodes = new Map(allNodes(view).map((node) => [node.nodeId, node]));
  const missing = new Map<string, FundNeed>();
  let unread = false;
  for (const [nodeId, target] of targets) {
    const node = nodes.get(nodeId);
    const xbzz = units(node?.xbzzPlur);
    const xdai = units(node?.xdaiWei);
    let fundPlur: string | null = null;
    if (target.xbzzPlur !== null) {
      if (xbzz === null) {
        unread = true;
        fundPlur = target.xbzzPlur;
      } else if (xbzz < BigInt(target.xbzzPlur)) {
        fundPlur = roundUpUnits(BigInt(target.xbzzPlur) - xbzz, FUNDING_KIND_DECIMALS.xbzz).toString();
      }
    }
    if (target.gas && xdai === null) unread = true;
    const noGas = target.gas && (xdai === null || xdai === 0n);
    if (fundPlur !== null || noGas) missing.set(nodeId, { fundPlur, noGas });
  }
  return { missing, unread };
}

/** How much more of each kind the brand wallet needs for a send, in base units: only the kinds it is short of. */
export function walletShortfall(
  check: SendCheck,
  wallet: FundingView['wallet'],
): Partial<Record<FundingTransferKind, string>> {
  const short: Partial<Record<FundingTransferKind, string>> = {};
  for (const kind of ['xdai', 'xbzz'] as const) {
    const balance = units(kind === 'xdai' ? wallet?.xdaiWei : wallet?.xbzzPlur);
    if (!check.over[kind] || balance === null) continue;
    short[kind] = (BigInt(check.totals[kind]) - balance).toString();
  }
  return short;
}
