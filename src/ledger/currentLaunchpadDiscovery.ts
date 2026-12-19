import type { ShardAccount } from '@ton/core';
import { activeOrderAccount } from '../orders/evidence';
import { decodeLaunchFactory, decodeLaunchLp, decodeLaunchSale, decodeLaunchVesting, launchChildAddress } from './currentLaunchpadState';
import { launchpadChildState, need, raw, type CurrentLaunchpadBinding } from './currentLaunchpadProof';

/** A message target is a Launchpad dependency only when its own current account
 * proves it: pinned template code and the address derived from this factory's
 * identity. `roles` narrows the proof to configured children of those roles
 * (empty-forward project-token supplies carry no product opcode, so only a sale
 * or vesting vault can receive one). A target that proves nothing is ignored:
 * what a message names is no product authority. A failed read propagates, so an
 * outage never passes for "not a child".
 *
 * `limit` bounds the reads of one pass, not the owner's lifetime: an account
 * whose active code is no template can never become a child (a child's address
 * commits to its template code), so it is recorded in `never` and costs nothing
 * on later passes. `limited` reports targets left for the next pass. */
export async function currentLaunchpadChildren(candidates: readonly string[], binding: CurrentLaunchpadBinding,
  read: (account: string) => Promise<ShardAccount | null>, limit: number, options: { roles?: readonly number[]; never?: Set<string> } = {}) {
  const { roles, never } = options, t = binding.manifest.templates;
  const pins = new Set([t.SaleFixed, t.SaleBonding, t.SaleAuction, t.LpVault, t.VestingVault]);
  const targets = [...new Set(candidates)].filter(account => !never?.has(account)), pass = targets.slice(0, Math.max(0, limit));
  const proved = await Promise.all(pass.map(async account => {
    const shard = await read(account), state = shard?.account?.storage.state;
    if (!shard || state?.type !== 'active' || !state.state.code) return false;
    if (!pins.has(state.state.code.hash().toString('hex'))) { never?.add(account); return false; }
    try {
      const child = launchpadChildState(account, shard, binding);
      return !roles || !!child.config && roles.includes(child.identity.role);
    } catch { return false; /* Template code at an address this factory did not derive. */ }
  }));
  return { children: pass.filter((_, index) => proved[index]), limited: targets.length > pass.length };
}

/** Current discovery determines bounded dependencies only. Business acceptance
 * and physical cash still require original transaction boundaries. */
export async function discoverCurrentLaunchpad(owner: string, candidates: readonly string[], binding: CurrentLaunchpadBinding,
  read: (account: string) => Promise<ShardAccount>, limit: number) {
  need(candidates.length <= limit);
  const m = binding.manifest, factory = m.contracts.SaleFactory!;
  const f = decodeLaunchFactory(activeOrderAccount(await read(factory.address), factory.codeHash).data);
  const pins = [m.templates.SaleFixed, m.templates.SaleBonding, m.templates.SaleAuction, m.templates.LpVault, m.templates.VestingVault];
  need(raw(f.governance) === m.contracts.Governance!.address && raw(f.t3Master) === m.contracts.T3Hub!.address
    && raw(f.feeSink) === m.contracts.FeeRouter!.address && raw(f.dlmmFactory) === m.contracts.DlmmPoolFactory!.address
    && f.codes.size === 5 && pins.every((pin, i) => f.codes.get(i)?.code.hash().toString('hex') === pin));
  const accounts = new Set<string>([factory.address, m.contracts.T3Hub!.address]);
  const children = new Set<string>(), walletOwners = new Map<string, { root: string; owner: string }>();
  const queue = [...new Set(candidates)];
  while (queue.length) {
    const account = queue.shift()!; if (children.has(account)) continue;
    need(children.size < limit);
    const c = launchpadChildState(account, await read(account), binding); need(c.config);
    const id = c.identity, sale = raw(launchChildAddress({ ...id, role: 0 }, f.codes.get(id.kind)!.code, c.debtJournal !== null))!;
    const lp = raw(launchChildAddress({ ...id, role: 1 }, f.codes.get(3)!.code, c.debtJournal !== null))!;
    const vest = raw(launchChildAddress({ ...id, role: 2 }, f.codes.get(4)!.code, c.debtJournal !== null))!;
    const peers = new Set<string>([sale, lp]), beneficiaries = new Set<string>([owner, account, raw(id.creator)!, raw(f.feeSink)!]);
    if (id.role === 0) {
      const s = decodeLaunchSale(c); need(raw(s.lpVault) === lp && (!s.vestingVault || raw(s.vestingVault) === vest));
      beneficiaries.add(raw(s.terms.lpRecipient)!); if (s.vestingVault) { peers.add(vest); beneficiaries.add(raw(s.terms.vesting?.beneficiary)!); }
    } else if (id.role === 1) {
      const s = decodeLaunchLp(c); need(raw(s.sale) === sale && raw(s.dlmmFactory) === m.contracts.DlmmPoolFactory!.address);
      beneficiaries.add(raw(s.lpRecipient)!); if (s.pool) { accounts.add(raw(s.pool)!); accounts.add(raw(s.dlmmFactory)!); beneficiaries.add(raw(s.pool)!); }
    } else { const s = decodeLaunchVesting(c); need(raw(s.sale) === sale); beneficiaries.add(raw(s.terms.beneficiary)!); }
    children.add(account); accounts.add(account);
    for (const peer of peers) if (!children.has(peer)) queue.push(peer);
    for (const slot of c.slots.values()) {
      const root = raw(slot.master)!; accounts.add(root); if (slot.wallet) accounts.add(raw(slot.wallet)!);
      for (const recipient of beneficiaries) { need(recipient); walletOwners.set(`${root}:${recipient}`, { root, owner: recipient }); }
    }
    need(accounts.size <= limit && walletOwners.size <= limit);
  }
  return { accounts: [...accounts], children: [...children], walletOwners: [...walletOwners.values()] };
}
