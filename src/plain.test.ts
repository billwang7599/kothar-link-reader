import { expect, it } from 'vitest'
import { formatPost } from './format.ts'
import { dateOf, megabytes, plural } from './plain.ts'
import type { Post } from './reader.ts'

it('writes numbers, sizes and dates one way', () => {
  expect(plural(1, 'view', 'views')).toBe('1 view')
  expect(plural(1234567, 'view', 'views')).toBe('1,234,567 views')
  expect(megabytes(1)).toBe('1 MB')
  expect(megabytes(8 * 1024 * 1024)).toBe('8 MB')
  expect(dateOf('2026-12-20T00:00:00Z')).toBe('2026-12-20')
  expect(dateOf('2026-12-20T14:03:09.000Z')).toBe('2026-12-20T14:03:09Z')
})

it("a page's date and a listing's drop an empty time alike", () => {
  const posted = '2026-12-20T00:00:00Z'
  const post: Post = { site: 'kijiji', url: 'https://www.kijiji.ca/x', id: 'x', kind: 'listing', date: posted, listing: { photos: [], posted }, counts: {}, pictures: [], notes: [] }
  expect(formatPost(post, '/x').reply).toMatch(/Date: 2026-12-20\n[\s\S]*Posted: 2026-12-20\n/)
})
