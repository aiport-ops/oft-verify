// OFT solvency rail — one-shot READ-ONLY verify (phase 1).
//
// Run: node --env-file=.env.local --experimental-strip-types scripts/oft-verify.ts <target|adapter> [--chain <id>] [--deploy-block <n>]
//
//   <target|adapter>  a configured target name ('clawbank', 'stargate-usdg') or an adapter address
//   --chain           source chainId for an ad-hoc adapter not in the target set (8453|1|4663)
//   --deploy-block    PeerSet scan floor for an ad-hoc adapter (default 0 — slow on wide chains)
//
// Recomputes locked(adapter, source) >= Σ minted(all peers) at finalized blocks and prints the
// verdict + surplus + DVN quorum + privileges. No attester key needed — this is the public
// "re-run the backing proof yourself" tool. Attestation is a separate, gated step.
import {
  recomputeOftSolvency,
  digestPrivileges,
  type OftTarget,
} from './recompute.ts'
import {
  makeLiveOftReader,
  findTarget,
  EID_BASE,
  EID_ETHEREUM,
  EID_ROBINHOOD,
  robinhoodChain,
} from './config.ts'

const CHAIN_TO_EID: Record<number, number> = { 8453: EID_BASE, 1: EID_ETHEREUM, 4663: EID_ROBINHOOD }
const ALL_EIDS: Record<number, number> = { [EID_BASE]: 8453, [EID_ETHEREUM]: 1, [EID_ROBINHOOD]: robinhoodChain.id }

function fmtShared(v: bigint, dec: number | null): string {
  if (dec === null) return v.toString()
  const neg = v < 0n
  const a = neg ? -v : v
  const unit = 10n ** BigInt(dec)
  const frac = (a % unit).toString().padStart(dec, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${a / unit}${frac ? '.' + frac : ''}`
}

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const query = args.find((a) => !a.startsWith('--') && a !== argValue(args, '--chain') && a !== argValue(args, '--deploy-block'))
  if (!query) {
    console.error('usage: oft-verify.ts <target-name|adapter-address> [--chain <id>] [--deploy-block <n>]')
    process.exit(1)
  }

  let target: OftTarget | undefined = findTarget(query)
  if (!target) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(query)) {
      console.error(`unknown target '${query}' — configured: clawbank, stargate-usdg (or pass an adapter address with --chain)`)
      process.exit(1)
    }
    const chainId = Number(argValue(args, '--chain'))
    const sourceEid = CHAIN_TO_EID[chainId]
    if (!sourceEid) {
      console.error('ad-hoc adapter needs --chain 8453|1|4663')
      process.exit(1)
    }
    target = {
      name: `adhoc:${query}`,
      sourceChainId: chainId,
      sourceEid,
      adapter: query as `0x${string}`,
      deployBlock: BigInt(argValue(args, '--deploy-block') ?? 0),
      eidToChainId: ALL_EIDS,
    }
  }

  console.log(`oft-verify · ${target.name} · adapter ${target.adapter} · source chain ${target.sourceChainId}`)
  const started = Date.now()
  const res = await recomputeOftSolvency(target, makeLiveOftReader())

  console.log(`\nVERDICT: ${res.verdict.toUpperCase()}`)
  console.log(`detail:  ${res.detail}`)
  console.log(`\ninvariant: locked >= Σ minted (shared-decimal units, sharedDecimals=${res.shared_decimals ?? '?'})`)
  console.log(`  locked     ${fmtShared(res.locked, res.shared_decimals)}`)
  console.log(`  minted_sum ${fmtShared(res.minted_sum, res.shared_decimals)}`)
  console.log(`  surplus    ${fmtShared(res.surplus, res.shared_decimals)}`)

  console.log(`\npeers (${res.peers.length}):`)
  for (const p of res.peers) {
    console.log(
      `  eid ${p.eid} → chain ${p.chainId ?? 'NON-EVM/UNSUPPORTED'} · ${p.address} · supply ${p.supply_shared === null ? 'unread' : fmtShared(p.supply_shared, res.shared_decimals)}`,
    )
  }

  console.log(`\ndvn quorum per direction (${res.dvn.length}):`)
  for (const d of res.dvn) {
    const flags = d.flags.length ? ` ⚠ ${d.flags.join(',')}` : ''
    console.log(
      `  ${d.direction} · confirmations ${d.confirmations} · required ${d.required_count}-of-${d.required_count} [${d.required_dvns.join(', ')}] · optional ${d.optional_threshold}/${d.optional_count}${flags}`,
    )
  }

  console.log(`\nprivileges (digest ${digestPrivileges(res.privileges)}):`)
  for (const p of res.privileges) {
    console.log(`  chain ${p.chainId} · ${p.contract} · ${p.kind} = ${p.value}`)
  }

  console.log(`\nsampled finalized blocks:`)
  for (const s of res.sampled) {
    console.log(`  chain ${s.chainId} · block ${s.block} · ts ${s.timestamp} (${new Date(Number(s.timestamp) * 1000).toISOString()})`)
  }
  console.log(`\ndone in ${((Date.now() - started) / 1000).toFixed(1)}s (read-only, no attestation)`)

  process.exit(res.verdict === 'fail' ? 2 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
