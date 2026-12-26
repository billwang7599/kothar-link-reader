// Which addresses count as public. Link Reader reads the public web only: a link must not reach this computer or the
// network it's on, however its address is written.
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

const bare = (hostname: string) => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')

const PRIVATE = new BlockList()
// This computer, private and link-local networks, carrier and Tailscale addresses, multicast and reserved ranges.
// 198.18.0.0/15 stays out: VPN apps such as Clash and Surge give every public site an address there.
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 96], // ::, ::1 and the old way of writing IPv4 inside IPv6 (::127.0.0.1)
  ['64:ff9b:1::', 48], // a local network's own IPv4 translation
  ['2001::', 32], // Teredo and 6to4, which carry any IPv4 address inside
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv6')

const NAT64 = new BlockList()
NAT64.addSubnet('64:ff9b::', 96, 'ipv6')

// The IPv4 address an IPv6 one carries in its last 32 bits: ::ffff:7f00:1 is 127.0.0.1. Any way of writing the IPv6
// address works, since URL writes it out in one form first.
function lastFour(address: string): string {
  const groups = new URL(`http://[${address}]`).hostname.slice(1, -1).split(':')
  const [high = 0, low = 0] = groups.slice(-2).map((group) => Number.parseInt(group || '0', 16))
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

const MAPPED = /^(?:0{0,4}:)*:?ffff:/

const isThisComputers = (address: string) =>
  Object.values(networkInterfaces()).some((list) => list?.some((own) => own.address === address))

// An IP address on the public internet, and not one of this computer's own.
export function isPublicAddress(address: string): boolean {
  const ip = bare(address).replace(/%.*$/, '')
  const version = isIP(ip)
  if (!version) return false
  if (version === 6 && (MAPPED.test(ip) || NAT64.check(ip, 'ipv6'))) return isPublicAddress(lastFour(ip))
  return !PRIVATE.check(ip, version === 6 ? 'ipv6' : 'ipv4') && !isThisComputers(ip)
}

// A host as a link names it: a private address, or a name that only means something on this computer or its network.
// A name that passes can still lead to a private address, so what it resolves to is checked too (public-fetch.ts).
export function isPrivateHost(hostname: string): boolean {
  const name = bare(hostname)
  if (isIP(name)) return !isPublicAddress(name)
  return !name.includes('.') || /\.(?:localhost|local|internal|lan|home|home\.arpa)$/.test(name)
}
