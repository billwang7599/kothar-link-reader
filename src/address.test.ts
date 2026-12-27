import { networkInterfaces } from 'node:os'
import { describe, expect, it } from 'vitest'
import { isPrivateHost, isPublicAddress } from './address.ts'
import { parseLink } from './sites.ts'

describe('addresses', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '224.0.0.251', '255.255.255.255', '::1', '::', 'fe80::1', 'fe80::1%en0', 'fd00::1', 'ff02::fb', '2002:7f00:1::', '2001:0:1::1'])(
    '%s is not public',
    (address) => expect(isPublicAddress(address)).toBe(false),
  )

  it.each(['::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:192.168.1.1', '::ffff:0:127.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1'])(
    '%s, a private IPv4 address inside IPv6, is not public',
    (address) => expect(isPublicAddress(address)).toBe(false),
  )

  // 198.18.x: what a VPN app such as Clash or Surge answers for every public name.
  it.each(['93.184.215.14', '172.32.0.1', '100.63.0.1', '198.18.0.7', '2606:4700::6810:1', '::ffff:93.184.215.14', '64:ff9b::5db8:d70e'])('%s is public', (address) =>
    expect(isPublicAddress(address)).toBe(true),
  )

  it("this computer's own addresses are never public", () => {
    for (const { address } of Object.values(networkInterfaces()).flatMap((list) => list ?? [])) expect(isPublicAddress(address)).toBe(false)
  })

  it.each(['localhost', 'localhost.', 'printer', 'nas.local', 'nas.local.', 'router.lan', 'db.internal'])('%s only means something here', (name) => expect(isPrivateHost(name)).toBe(true))
  it('an ordinary name passes', () => expect(isPrivateHost('example.com')).toBe(false))
})

describe('links to this computer or its network', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:192.168.1.1]:8080/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0x7f.1/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://127.0.0.1./',
    'http://localhost./',
  ])('%s is refused', (link) => expect(() => parseLink(link)).toThrow(/isn't a public address/))
})
