// OFT solvency rail — live multi-chain reader + the phase-1 target set.
//
// The recompute reads THREE mainnets (Base, Robinhood, Ethereum) while the attestation anchors
// to OFT_VERIFY_CHAIN (see ./schema.ts) — the reader clients here are wholly separate from the
// anchor client in ./eas.ts. Lazy per-chain clients: importing this module never connects.
// Robinhood (Arbitrum Orbit, chainId 4663) is not in viem/chains — defined inline.
import {
  createPublicClient,
  decodeAbiParameters,
  defineChain,
  http,
  parseAbi,
  type Chain,
  type PublicClient,
  type Hex,
} from 'viem'
import { base, mainnet } from 'viem/chains'
import type { AdapterInfo, OftChainReader, OftPacket, OftTarget, UlnConfig } from './recompute.ts'

export const EID_ETHEREUM = 30101
export const EID_BASE = 30184
export const EID_SOLANA = 30168
export const EID_ROBINHOOD = 30416

export const robinhoodChain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
})

function chainFor(chainId: number): Chain {
  if (chainId === base.id) return base
  if (chainId === mainnet.id) return mainnet
  if (chainId === robinhoodChain.id) return robinhoodChain
  throw new Error(`oftverify: no chain definition for chainId ${chainId}`)
}

function rpcFor(chainId: number): string | undefined {
  if (chainId === base.id) return process.env.BASE_RPC_URL ?? process.env.NEXT_PUBLIC_BASE_RPC_URL
  if (chainId === mainnet.id) return process.env.ETHEREUM_RPC_URL ?? 'https://ethereum-rpc.publicnode.com'
  if (chainId === robinhoodChain.id) return process.env.ROBINHOOD_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com'
  return undefined
}

// IOFT + IOAppCore + Ownable + ERC-20 surface (same iface on OFTAdapter and plain OFT).
const OFT_ABI = parseAbi([
  'function oftVersion() view returns (bytes4 interfaceId, uint64 version)',
  'function token() view returns (address)',
  'function approvalRequired() view returns (bool)',
  'function sharedDecimals() view returns (uint8)',
  'function endpoint() view returns (address)',
  'function owner() view returns (address)',
  'function peers(uint32 eid) view returns (bytes32 peer)',
])

const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
])

const ENDPOINT_ABI = parseAbi([
  'function getReceiveLibrary(address receiver, uint32 eid) view returns (address lib, bool isDefault)',
  'function getConfig(address oapp, address lib, uint32 eid, uint32 configType) view returns (bytes config)',
  'function delegates(address oapp) view returns (address)',
])

const CONFIG_TYPE_ULN = 2

// event PeerSet(uint32 eid, bytes32 peer) — both args NON-indexed
const PEER_SET_TOPIC = '0x238399d427b947898edb290f5ff0f9109849b1c3ba196a42e35f00c50a54b98b' as Hex
// event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)
const OFT_SENT_TOPIC = '0x85496b760a4b7f8d66384b9df21b381f5d1b1e79f229a47aaf4c232edc2fe59a' as Hex
// event OFTReceived(bytes32 indexed guid, uint32 srcEid, address indexed toAddress, uint256 amountReceivedLD)
const OFT_RECEIVED_TOPIC = '0xefed6d3500546b29533b128a29e3a94d70788727f0507505ac12eaf2e578fd9c' as Hex

const EIP1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as Hex

function bytes32ToAddress(b: Hex): Hex {
  return `0x${b.slice(26)}` as Hex
}

type RawLog = { data: Hex; topics: Hex[]; blockNumber: bigint }

// Wide eth_getLogs first (Alchemy-class nodes take it with an address filter); on rejection fall
// back to ~9k-block chunks (public Base RPC caps range width).
async function getLogsChunked(
  client: PublicClient,
  address: Hex,
  topics: (Hex | Hex[] | null)[],
  fromBlock: bigint,
  toBlock: bigint,
): Promise<RawLog[]> {
  const params = { address, topics } as const
  try {
    return (await client.request({
      method: 'eth_getLogs',
      params: [{ ...params, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: `0x${toBlock.toString(16)}` }],
    })) as unknown as RawLog[]
  } catch {
    const out: RawLog[] = []
    const step = 9000n
    for (let from = fromBlock; from <= toBlock; from += step) {
      const to = from + step - 1n > toBlock ? toBlock : from + step - 1n
      const chunk = (await client.request({
        method: 'eth_getLogs',
        params: [{ ...params, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
      })) as unknown as RawLog[]
      out.push(...chunk)
    }
    return out
  }
}

// First block with timestamp >= ts (binary search, ~log2(height) getBlock calls).
async function blockAtTimestamp(client: PublicClient, ts: bigint, hiBlock: bigint): Promise<bigint> {
  let lo = 0n
  let hi = hiBlock
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    const b = await client.getBlock({ blockNumber: mid })
    if (b.timestamp < ts) lo = mid + 1n
    else hi = mid
  }
  return lo
}

export function makeLiveOftReader(): OftChainReader {
  const clients = new Map<number, PublicClient>()
  const get = (chainId: number): PublicClient => {
    let c = clients.get(chainId)
    if (!c) {
      c = createPublicClient({ chain: chainFor(chainId), transport: http(rpcFor(chainId)) })
      clients.set(chainId, c)
    }
    return c
  }

  return {
    async getFinalizedBlock(chainId) {
      try {
        const b = await get(chainId).getBlock({ blockTag: 'finalized' })
        return { number: b.number, timestamp: b.timestamp }
      } catch {
        return null
      }
    },

    async readAdapter(chainId, addr): Promise<AdapterInfo | null> {
      const c = get(chainId)
      const read = <T>(functionName: string) =>
        c.readContract({ address: addr, abi: OFT_ABI, functionName: functionName as never }) as Promise<T>
      try {
        await read('oftVersion')
      } catch {
        return null // not an OFT — the probe, treat all read failures as abstention upstream
      }
      try {
        const token = await read<Hex>('token')
        const endpoint = await read<Hex>('endpoint')
        const approvalRequired = await read<boolean>('approvalRequired').catch(() => null)
        const owner = await read<Hex>('owner').catch(() => null)
        const sharedDecimals = await read<number>('sharedDecimals').catch(() => null)
        return { token, approvalRequired, endpoint, owner, sharedDecimals }
      } catch {
        return null
      }
    },

    async getPeerSetEvents(chainId, oapp, fromBlock) {
      try {
        const head = await get(chainId).getBlockNumber()
        const logs = await getLogsChunked(get(chainId), oapp, [PEER_SET_TOPIC], fromBlock, head)
        return logs.map((l) => {
          const [eid, peer] = decodeAbiParameters([{ type: 'uint32' }, { type: 'bytes32' }], l.data)
          return { eid: Number(eid), peer: bytes32ToAddress(peer) }
        })
      } catch {
        return null
      }
    },

    async getPeer(chainId, oapp, eid, blockNumber) {
      try {
        const b = await get(chainId).readContract({
          address: oapp,
          abi: OFT_ABI,
          functionName: 'peers',
          args: [eid],
          blockNumber,
        })
        return bytes32ToAddress(b)
      } catch {
        return null
      }
    },

    async balanceOf(chainId, token, holder, blockNumber) {
      try {
        return await get(chainId).readContract({
          address: token,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [holder],
          blockNumber,
        })
      } catch {
        return null
      }
    },

    async totalSupply(chainId, token, blockNumber) {
      try {
        return await get(chainId).readContract({ address: token, abi: ERC20_ABI, functionName: 'totalSupply', blockNumber })
      } catch {
        return null
      }
    },

    async decimals(chainId, token) {
      try {
        return await get(chainId).readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' })
      } catch {
        return null
      }
    },

    async getReceiveUlnConfig(chainId, endpoint, oapp, remoteEid): Promise<UlnConfig | null> {
      try {
        const [lib] = await get(chainId).readContract({
          address: endpoint,
          abi: ENDPOINT_ABI,
          functionName: 'getReceiveLibrary',
          args: [oapp, remoteEid],
        })
        const raw = await get(chainId).readContract({
          address: endpoint,
          abi: ENDPOINT_ABI,
          functionName: 'getConfig',
          args: [oapp, lib, remoteEid, CONFIG_TYPE_ULN],
        })
        // decode as ONE tuple param — six flat params fails
        const [cfg] = decodeAbiParameters(
          [
            {
              type: 'tuple',
              components: [
                { name: 'confirmations', type: 'uint64' },
                { name: 'requiredDVNCount', type: 'uint8' },
                { name: 'optionalDVNCount', type: 'uint8' },
                { name: 'optionalDVNThreshold', type: 'uint8' },
                { name: 'requiredDVNs', type: 'address[]' },
                { name: 'optionalDVNs', type: 'address[]' },
              ],
            },
          ],
          raw,
        )
        return {
          confirmations: cfg.confirmations,
          requiredDVNCount: cfg.requiredDVNCount,
          optionalDVNCount: cfg.optionalDVNCount,
          optionalDVNThreshold: cfg.optionalDVNThreshold,
          requiredDVNs: [...cfg.requiredDVNs],
          optionalDVNs: [...cfg.optionalDVNs],
        }
      } catch {
        return null
      }
    },

    async getDelegate(chainId, endpoint, oapp) {
      try {
        return await get(chainId).readContract({ address: endpoint, abi: ENDPOINT_ABI, functionName: 'delegates', args: [oapp] })
      } catch {
        return null
      }
    },

    async getImplementation(chainId, addr) {
      try {
        const slot = await get(chainId).getStorageAt({ address: addr, slot: EIP1967_IMPL_SLOT })
        // EIP-1967 slot is a 32-byte word; the implementation is the low 20 bytes. Normalize to an
        // address so the recorded privilege is a 0x…20-byte value, consistent with owner/delegate.
        return slot ? (`0x${slot.slice(-40)}` as `0x${string}`) : null
      } catch {
        return null
      }
    },

    async getOwner(chainId, addr) {
      try {
        return await get(chainId).readContract({ address: addr, abi: OFT_ABI, functionName: 'owner' })
      } catch {
        return null // legitimately unreadable (e.g. ClawBank underlying has no Ownable owner)
      }
    },

    async getOftEvents(chainId, oapp, fromTimestamp, toBlock) {
      try {
        const c = get(chainId)
        const fromBlock = await blockAtTimestamp(c, fromTimestamp, toBlock)
        const sentLogs = await getLogsChunked(c, oapp, [OFT_SENT_TOPIC], fromBlock, toBlock)
        const receivedLogs = await getLogsChunked(c, oapp, [OFT_RECEIVED_TOPIC], fromBlock, toBlock)
        const sent: OftPacket[] = sentLogs.map((l) => {
          const [dstEid, , amountReceivedLD] = decodeAbiParameters(
            [{ type: 'uint32' }, { type: 'uint256' }, { type: 'uint256' }],
            l.data,
          )
          return { guid: l.topics[1], eid: Number(dstEid), amountLD: amountReceivedLD, blockNumber: BigInt(l.blockNumber) }
        })
        const received: OftPacket[] = receivedLogs.map((l) => {
          const [srcEid, amountReceivedLD] = decodeAbiParameters([{ type: 'uint32' }, { type: 'uint256' }], l.data)
          return { guid: l.topics[1], eid: Number(srcEid), amountLD: amountReceivedLD, blockNumber: BigInt(l.blockNumber) }
        })
        return { sent, received }
      } catch {
        return null
      }
    },
  }
}

// Phase-1 target set (third-party bridges, read-only). Keyed by (chainId, address) semantics —
// the same address can exist on multiple chains (ClawBank's adapter/OFT share one address).
//
// Stargate/canonical wBTC has NO Robinhood peer yet (peers(30416) = 0x0 from both the Ethereum
// lockbox adapter 0x0555e30da8f98308edb960aa94c0db47230d2b9c and Base, checked 2026-07-12); it
// slots in here when its RH peer goes live — do NOT guess an address.
export const OFT_TARGETS: OftTarget[] = [
  {
    // Lockbox OFTAdapter on Base wrapping ClawBank ERC-20 0x16332535E2c27da578bC2e82bEb09Ce9d3C8EB07;
    // sole peer = plain OFT at the same address on Robinhood (eid 30416). Expected PASS.
    name: 'clawbank',
    sourceChainId: base.id,
    sourceEid: EID_BASE,
    adapter: '0x65b445518B1AD0d9C597731494f5bD2991b7EC08',
    deployBlock: 48416944n,
    eidToChainId: { [EID_BASE]: base.id, [EID_ROBINHOOD]: robinhoodChain.id, [EID_ETHEREUM]: mainnet.id },
  },
  {
    // Stargate USDG: Ethereum-side adapter is MINT-BURN (approvalRequired()=false, wraps Paxos
    // USDG 0xe343167631d89B6Ffc58B88d6b7fB0228795491D) — backing is Paxos off-chain reserves,
    // no lockbox to recompute. Expected UNVERIFIABLE (the honest abstention demo). Its RH OFT
    // also peers Solana (eid 30168), which an EVM reader could not sum anyway. deployBlock is
    // unused: the recompute abstains at the adapter-pattern gate before any peer scan.
    name: 'stargate-usdg',
    sourceChainId: mainnet.id,
    sourceEid: EID_ETHEREUM,
    adapter: '0x147bde4f997f0d4c7544ed0c55eacf1e5e6bf9c4',
    deployBlock: 0n,
    eidToChainId: { [EID_ETHEREUM]: mainnet.id, [EID_ROBINHOOD]: robinhoodChain.id },
  },
]

export function findTarget(nameOrAdapter: string): OftTarget | undefined {
  const q = nameOrAdapter.toLowerCase()
  return OFT_TARGETS.find((t) => t.name === q || t.adapter.toLowerCase() === q)
}
