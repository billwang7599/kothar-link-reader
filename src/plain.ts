// Numbers, sizes and dates as Link Reader writes them, for the agent and in Settings. (extract.ts has its own: it runs
// inside a page in Chrome, where nothing else can be imported.)

export const digits = (n: number) => n.toLocaleString('en-US')
export const plural = (n: number, one: string, many: string) => `${digits(n)} ${n === 1 ? one : many}`

export const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`

// An ISO date without an empty time or its milliseconds: 2026-12-20, or 2026-12-20T14:03:09Z.
export const dateOf = (iso: string) => iso.replace(/T00:00:00(?:\.000)?Z$/, '').replace(/\.\d{3}Z$/, 'Z')
// To the minute: 2026-12-20 14:03 UTC.
export const minuteOf = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`
