// OFT solvency rail — recompute a LayerZero OFT bridge's "1:1 backed" claim (phase 1).
//
// The invariant is one-sided SOLVENCY, not equality: locked(adapter, source) >= Σ minted(ALL
// peers), both sides read at FINALIZED blocks. Inflight LZ messages transiently skew both
// directions, so raw snapshots are reconciled by netting OFTSent/OFTReceived (guid-matched) in
// the finality-skew window before any verdict:
// - pass  = surplus (locked >= Σ minted after netting) — healthy, surplus reported.
// - fail  = a deficit that SURVIVES the netting — the unbacked-mint alarm (Kelp/StakeDAO mode).
// - unverifiable = honest abstain: mint-burn adapter source (no lockbox), non-plain-OFT peer,
//   non-EVM peer we cannot sum (refusing a partial total), unreadable config/logs. NEVER a
//   fabricated pass, and never a guessed fail.
//
// Two non-negotiables baked in: (1) peers are ENUMERATED from PeerSet logs + confirmed via
// peers(eid) and ALL remote supplies are summed — skipping a peer understates liabilities;
// (2) the DVN quorum (per direction) + owner/delegate/upgrade privileges + adapter pattern ride
// in the same result — a fine lockbox balance is theater if a 1-of-1 DVN can forge the mint.
//
// Pure over an injected OftChainReader (unit-testable with fakes); the live multi-chain reader
// lives in ./config.ts. Mirrors the ACP rail (lib/acp/recompute.ts) reader-injection posture.
import { keccak256, toBytes, type Hex } from 'viem'

export type OftVerdictKind = 'pass' | 'fail' | 'unverifiable'

export type OftTarget = {
  name: string
  sourceChainId: number
  sourceEid: number // LZ eid of the source chain (keys the peers' receive-config reads)
  adapter: Hex // the OFTAdapter (lockbox) on the source chain
  deployBlock: bigint // adapter deploy block — floor for the PeerSet log scan
  // LZ eid → EVM chainId for peers this rail can read. A configured peer whose eid is absent
  // here (e.g. Solana 30168) makes the whole recompute abstain — an EVM-only reader cannot sum
  // that peer's supply, and silently skipping it would understate liabilities.
  eidToChainId: Record<number, number>
}

export type AdapterInfo = {
  token: Hex // token() — the wrapped ERC-20 on an adapter; address(this) on a plain OFT
  approvalRequired: boolean | null // true = lockbox OFTAdapter; false = mint-burn; null = unreadable
  endpoint: Hex // endpoint() — resolved per-oapp, never hardcoded (RH uses a non-classic address)
  owner: Hex | null // Ownable owner() — null if unreadable
  sharedDecimals: number | null
}

export type UlnConfig = {
  confirmations: bigint
  requiredDVNCount: number
  optionalDVNCount: number
  optionalDVNThreshold: number
  requiredDVNs: Hex[]
  optionalDVNs: Hex[]
}

export type OftPacket = {
  guid: Hex // indexed in both OFTSent and OFTReceived — the cross-chain match key
  eid: number // dstEid for sent, srcEid for received
  amountLD: bigint // amountReceivedLD (post dust-truncation) in the EMITTING chain's local decimals
  blockNumber: bigint
}

// All methods return null on unreadable/unknown — they NEVER throw for absence. The recompute
// maps every null to an honest abstention.
export type OftChainReader = {
  getFinalizedBlock(chainId: number): Promise<{ number: bigint; timestamp: bigint } | null>
  // null = not an OFT at all (oftVersion() probe reverted)
  readAdapter(chainId: number, addr: Hex): Promise<AdapterInfo | null>
  // chronological PeerSet(eid, peer) events from fromBlock — peers() is a mapping with no
  // enumerator, the log scan is the only complete method. null = scan failed.
  getPeerSetEvents(chainId: number, oapp: Hex, fromBlock: bigint): Promise<{ eid: number; peer: Hex }[] | null>
  // peers(eid) at a pinned block (confirms log-derived candidates; zero address = unset)
  getPeer(chainId: number, oapp: Hex, eid: number, blockNumber: bigint): Promise<Hex | null>
  balanceOf(chainId: number, token: Hex, holder: Hex, blockNumber: bigint): Promise<bigint | null>
  totalSupply(chainId: number, token: Hex, blockNumber: bigint): Promise<bigint | null>
  decimals(chainId: number, token: Hex): Promise<number | null>
  // receive-side ULN config for messages FROM remoteEid — on a minting chain this is the DVN set
  // that authorizes inbound mints (the Kelp-critical read)
  getReceiveUlnConfig(chainId: number, endpoint: Hex, oapp: Hex, remoteEid: number): Promise<UlnConfig | null>
  // endpoint.delegates(oapp) — can swap DVNs without owning the OFT (separate privilege from owner)
  getDelegate(chainId: number, endpoint: Hex, oapp: Hex): Promise<Hex | null>
  // EIP-1967 implementation slot; zero-word = not a proxy, null = unreadable
  getImplementation(chainId: number, addr: Hex): Promise<Hex | null>
  // Ownable owner() on an arbitrary token — null when it legitimately reverts (record honestly)
  getOwner(chainId: number, addr: Hex): Promise<Hex | null>
  // OFTSent/OFTReceived emitted by oapp from ~fromTimestamp up to toBlock. null = scan failed
  // (an unreadable inflight window must abstain, never guess).
  getOftEvents(
    chainId: number,
    oapp: Hex,
    fromTimestamp: bigint,
    toBlock: bigint,
  ): Promise<{ sent: OftPacket[]; received: OftPacket[] } | null>
}

export type OftPeerView = {
  eid: number
  chainId: number | null // null = non-EVM/unsupported eid
  address: Hex
  supply_shared: bigint | null // minted supply in shared-decimal units, once read
}

export type OftDvnView = {
  direction: string // 'mint@<chainId><-eid<src>' or 'unlock@<chainId><-eid<peer>'
  chainId: number
  remoteEid: number
  confirmations: number
  required_count: number
  required_dvns: Hex[]
  optional_count: number
  optional_threshold: number
  flags: string[] // 'required-dvn-1-of-1' = the Kelp mode, flagged prominently
}

export type OftPrivilegeView = {
  chainId: number
  contract: Hex
  kind: string // 'owner' | 'endpoint_delegate' | 'proxy' | 'token_owner'
  value: string // address, 'none', or 'unreadable' (recorded honestly, never fabricated)
}

export type OftSample = { chainId: number; block: bigint; timestamp: bigint }

export type OftSolvencyVerdict = {
  verdict: OftVerdictKind
  locked: bigint // shared-decimal units, inflight-adjusted
  minted_sum: bigint // shared-decimal units, inflight-adjusted, summed over ALL peers
  surplus: bigint // locked - minted_sum (negative = the deficit)
  shared_decimals: number | null
  peers: OftPeerView[]
  dvn: OftDvnView[]
  privileges: OftPrivilegeView[]
  sampled: OftSample[]
  detail: string // human-readable reason (logs/script output, not on-chain)
}

export type OftRecomputeOpts = {
  // wall-clock margin around the finalized-snapshot skew window (RH Orbit finality lags ~13min+
  // behind Base's L1-anchored finality) — inflight events are netted across this window
  skewMarginSeconds?: number
}

// Deterministic keccak over the canonical privilege set — the bytes32 the attestation carries.
export function digestPrivileges(privs: OftPrivilegeView[]): Hex {
  const canonical = privs
    .map((p) => `${p.chainId}:${p.contract.toLowerCase()}:${p.kind}=${p.value.toLowerCase()}`)
    .sort()
    .join('|')
  return keccak256(toBytes(canonical))
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

// Cross-chain amounts truncate to sharedDecimals on send, so raw-unit equality can differ by
// dust even when quiescent — all comparisons happen in shared-decimal units.
function toShared(v: bigint, localDecimals: number, sharedDecimals: number): bigint {
  return v / 10n ** BigInt(localDecimals - sharedDecimals)
}

function dvnView(direction: string, chainId: number, remoteEid: number, cfg: UlnConfig): OftDvnView {
  const flags: string[] = []
  if (cfg.requiredDVNCount === 1) flags.push('required-dvn-1-of-1')
  return {
    direction,
    chainId,
    remoteEid,
    confirmations: Number(cfg.confirmations),
    required_count: cfg.requiredDVNCount,
    required_dvns: cfg.requiredDVNs,
    optional_count: cfg.optionalDVNCount,
    optional_threshold: cfg.optionalDVNThreshold,
    flags,
  }
}

export async function recomputeOftSolvency(
  target: OftTarget,
  reader: OftChainReader,
  opts: OftRecomputeOpts = {},
): Promise<OftSolvencyVerdict> {
  const margin = BigInt(opts.skewMarginSeconds ?? 1200)
  const src = target.sourceChainId
  const peers: OftPeerView[] = []
  const dvn: OftDvnView[] = []
  const privileges: OftPrivilegeView[] = []
  const sampled: OftSample[] = []
  let sharedDec: number | null = null

  const abstain = (detail: string): OftSolvencyVerdict => ({
    verdict: 'unverifiable',
    locked: 0n,
    minted_sum: 0n,
    surplus: 0n,
    shared_decimals: sharedDec,
    peers,
    dvn,
    privileges,
    sampled,
    detail,
  })
  const priv = (chainId: number, contract: Hex, kind: string, value: string | null) => {
    privileges.push({ chainId, contract, kind, value: value ?? 'unreadable' })
  }

  const srcFin = await reader.getFinalizedBlock(src)
  if (!srcFin) return abstain(`no finalized block readable on source chain ${src}`)
  sampled.push({ chainId: src, block: srcFin.number, timestamp: srcFin.timestamp })

  const adapter = await reader.readAdapter(src, target.adapter)
  if (!adapter) return abstain(`${target.adapter} on chain ${src} is not an OFT (oftVersion probe failed)`)
  sharedDec = adapter.sharedDecimals

  // Privileges land BEFORE any pattern abstain so even an unverifiable verdict carries the
  // security posture (owner can setPeer = add a minting peer; delegate can setConfig = swap DVNs).
  priv(src, target.adapter, 'owner', adapter.owner)
  priv(src, target.adapter, 'endpoint_delegate', await reader.getDelegate(src, adapter.endpoint, target.adapter))
  const adapterImpl = await reader.getImplementation(src, target.adapter)
  priv(src, target.adapter, 'proxy', adapterImpl === null ? null : BigInt(adapterImpl) === 0n ? 'none' : adapterImpl)

  const selfToken = adapter.token.toLowerCase() === target.adapter.toLowerCase()
  if (selfToken) {
    return abstain(`source ${target.adapter} is a plain OFT (token() == self) — no lockbox to read on chain ${src}`)
  }

  const underlyingImpl = await reader.getImplementation(src, adapter.token)
  priv(src, adapter.token, 'proxy', underlyingImpl === null ? null : BigInt(underlyingImpl) === 0n ? 'none' : underlyingImpl)
  priv(src, adapter.token, 'token_owner', await reader.getOwner(src, adapter.token))

  if (adapter.approvalRequired !== true) {
    return abstain(
      `source adapter ${target.adapter} is mint-burn (approvalRequired() != true) — backing is off-chain, no lockbox to recompute`,
    )
  }
  if (sharedDec === null) return abstain(`sharedDecimals() unreadable on source adapter ${target.adapter}`)
  const srcDec = await reader.decimals(src, adapter.token)
  if (srcDec === null || srcDec < sharedDec) {
    return abstain(`underlying decimals unreadable or below sharedDecimals on chain ${src}`)
  }

  // Non-negotiable #1: enumerate peers. PeerSet log scan from the deploy block (last event per
  // eid wins — peers can be reset/zeroed), each candidate re-confirmed via peers(eid) at the
  // finalized block.
  const peerEvents = await reader.getPeerSetEvents(src, target.adapter, target.deployBlock)
  if (!peerEvents) return abstain(`PeerSet log scan failed on chain ${src} — cannot enumerate peers`)
  const lastByEid = new Map<number, Hex>()
  for (const e of peerEvents) lastByEid.set(e.eid, e.peer)
  const confirmed: { eid: number; address: Hex }[] = []
  for (const eid of lastByEid.keys()) {
    const p = await reader.getPeer(src, target.adapter, eid, srcFin.number)
    if (p === null) return abstain(`peers(${eid}) read failed on chain ${src}`)
    if (p.toLowerCase() === ZERO_ADDRESS) continue
    confirmed.push({ eid, address: p })
  }
  if (confirmed.length === 0) {
    return abstain(`no configured peers found for ${target.adapter} — nothing should mint against this lockbox (likely a scan/config error)`)
  }

  for (const c of confirmed) {
    peers.push({ eid: c.eid, chainId: target.eidToChainId[c.eid] ?? null, address: c.address, supply_shared: null })
  }
  const unsupported = peers.filter((p) => p.chainId === null)
  if (unsupported.length > 0) {
    return abstain(
      `peer eid(s) ${unsupported.map((p) => p.eid).join(', ')} are non-EVM/unsupported — cannot sum their minted supply, refusing a partial total`,
    )
  }

  // Per-peer: finalized snapshot, plain-OFT check, supply in shared units, and the DVN quorum for
  // BOTH directions (mint-authorizing receive config on the peer keyed by the source eid; unlock-
  // authorizing receive config on the source keyed by the peer eid).
  let mintedShared = 0n
  const peerMeta: { eid: number; chainId: number; address: Hex; fin: { number: bigint; timestamp: bigint }; localDec: number }[] = []
  for (const p of peers) {
    const chainId = p.chainId as number
    const fin = await reader.getFinalizedBlock(chainId)
    if (!fin) return abstain(`no finalized block readable on peer chain ${chainId}`)
    sampled.push({ chainId, block: fin.number, timestamp: fin.timestamp })

    const info = await reader.readAdapter(chainId, p.address)
    if (!info) return abstain(`peer ${p.address} on chain ${chainId} is not an OFT (oftVersion probe failed)`)
    if (info.token.toLowerCase() !== p.address.toLowerCase()) {
      return abstain(`peer ${p.address} on chain ${chainId} is an adapter (token() != self) — cannot attribute its minted supply to this lockbox`)
    }
    if (info.sharedDecimals !== sharedDec) {
      return abstain(`sharedDecimals mismatch: source ${sharedDec} vs peer chain ${chainId} ${info.sharedDecimals}`)
    }
    const localDec = await reader.decimals(chainId, p.address)
    if (localDec === null || localDec < sharedDec) {
      return abstain(`peer decimals unreadable or below sharedDecimals on chain ${chainId}`)
    }
    const supply = await reader.totalSupply(chainId, p.address, fin.number)
    if (supply === null) return abstain(`totalSupply unreadable for peer ${p.address} on chain ${chainId}`)
    p.supply_shared = toShared(supply, localDec, sharedDec)
    mintedShared += p.supply_shared
    peerMeta.push({ eid: p.eid, chainId, address: p.address, fin, localDec })

    priv(chainId, p.address, 'owner', info.owner)
    priv(chainId, p.address, 'endpoint_delegate', await reader.getDelegate(chainId, info.endpoint, p.address))
    const peerImpl = await reader.getImplementation(chainId, p.address)
    priv(chainId, p.address, 'proxy', peerImpl === null ? null : BigInt(peerImpl) === 0n ? 'none' : peerImpl)

    const mintCfg = await reader.getReceiveUlnConfig(chainId, info.endpoint, p.address, target.sourceEid)
    if (!mintCfg) return abstain(`mint-authorizing ULN receive config unreadable on chain ${chainId} (from eid ${target.sourceEid})`)
    dvn.push(dvnView(`mint@${chainId}<-eid${target.sourceEid}`, chainId, target.sourceEid, mintCfg))
    if (mintCfg.requiredDVNCount === 0 && mintCfg.optionalDVNThreshold === 0) {
      return abstain(`no DVN quorum on peer chain ${chainId} receive path — mint authorization is unverifiable`)
    }

    const unlockCfg = await reader.getReceiveUlnConfig(src, adapter.endpoint, target.adapter, p.eid)
    if (!unlockCfg) return abstain(`unlock-authorizing ULN receive config unreadable on chain ${src} (from eid ${p.eid})`)
    dvn.push(dvnView(`unlock@${src}<-eid${p.eid}`, src, p.eid, unlockCfg))
    if (unlockCfg.requiredDVNCount === 0 && unlockCfg.optionalDVNThreshold === 0) {
      return abstain(`no DVN quorum on source chain ${src} receive path — unlock authorization is unverifiable`)
    }
  }

  const lockedRaw = await reader.balanceOf(src, adapter.token, target.adapter, srcFin.number)
  if (lockedRaw === null) return abstain(`lockbox balance unreadable on chain ${src}`)
  const lockedShared = toShared(lockedRaw, srcDec, sharedDec)

  // Inflight netting across the finality-skew window. The two finalized snapshots sit at
  // different wall-clock times, so a mint counted on a peer whose lock is after the source
  // snapshot would read as a spurious deficit, and a peer burn whose unlock is pending would
  // overstate locked. Both directions are reconciled by guid-matching OFTSent/OFTReceived:
  // - subtract from minted: peer OFTReceived (≤ peer snapshot) whose matching source OFTSent is
  //   absent ≤ source snapshot (the lock isn't counted yet);
  // - subtract from locked: peer OFTSent (≤ peer snapshot) with no matching source OFTReceived
  //   (the unlock is already burned for — pre-subtract so PASS survives the deduction).
  // Assumes delivery latency < the margin window; a send older than the window start would be
  // misclassified, accepted as the margin assumption (default 20min ≫ LZ delivery).
  const allTs = sampled.map((s) => s.timestamp)
  const windowFrom = allTs.reduce((a, b) => (a < b ? a : b)) - margin

  const srcEvents = await reader.getOftEvents(src, target.adapter, windowFrom, srcFin.number)
  if (!srcEvents) return abstain(`inflight OFTSent/OFTReceived scan failed on chain ${src} — refusing to guess`)
  const perPeerEvents: { meta: (typeof peerMeta)[number]; sent: OftPacket[]; received: OftPacket[] }[] = []
  for (const meta of peerMeta) {
    const evs = await reader.getOftEvents(meta.chainId, meta.address, windowFrom, meta.fin.number)
    if (!evs) return abstain(`inflight OFTSent/OFTReceived scan failed on chain ${meta.chainId} — refusing to guess`)
    perPeerEvents.push({ meta, sent: evs.sent, received: evs.received })
  }

  const quiescent =
    srcEvents.sent.length === 0 &&
    srcEvents.received.length === 0 &&
    perPeerEvents.every((e) => e.sent.length === 0 && e.received.length === 0)

  let lockedAdj = lockedShared
  let mintedAdj = mintedShared
  if (!quiescent) {
    const sentOnSource = new Set(srcEvents.sent.map((e) => e.guid.toLowerCase()))
    const receivedOnSource = new Set(srcEvents.received.map((e) => e.guid.toLowerCase()))
    const receivedOnAnyPeer = new Set(
      perPeerEvents.flatMap((e) => e.received.map((r) => r.guid.toLowerCase())),
    )
    for (const { meta, sent, received } of perPeerEvents) {
      for (const r of received) {
        if (!sentOnSource.has(r.guid.toLowerCase())) mintedAdj -= toShared(r.amountLD, meta.localDec, sharedDec)
      }
      for (const s of sent) {
        if (!receivedOnSource.has(s.guid.toLowerCase())) lockedAdj -= toShared(s.amountLD, meta.localDec, sharedDec)
      }
    }
    // Source lock landed but the peer mint is still in flight: `locked` counts it, `minted` does not
    // yet, so leaving it in would overstate the surplus. Treat the pending mint as a liability and
    // pre-subtract it from locked, so PASS survives symmetric netting (never overstated on inbound).
    for (const s of srcEvents.sent) {
      if (!receivedOnAnyPeer.has(s.guid.toLowerCase())) lockedAdj -= toShared(s.amountLD, srcDec, sharedDec)
    }
  }

  const surplus = lockedAdj - mintedAdj
  const windowNote = quiescent
    ? 'quiescent window (zero OFT traffic on all sides) — raw finalized snapshots compared directly'
    : `netted inflight window (${srcEvents.sent.length + srcEvents.received.length} source + ${perPeerEvents.reduce((n, e) => n + e.sent.length + e.received.length, 0)} peer events)`

  return {
    verdict: surplus >= 0n ? 'pass' : 'fail',
    locked: lockedAdj,
    minted_sum: mintedAdj,
    surplus,
    shared_decimals: sharedDec,
    peers,
    dvn,
    privileges,
    sampled,
    detail:
      surplus >= 0n
        ? `locked >= Σ minted across ${peers.length} peer(s), surplus ${surplus} shared units; ${windowNote}`
        : `DEFICIT ${-surplus} shared units survives inflight netting — locked < Σ minted (unbacked-mint alarm); ${windowNote}`,
  }
}
