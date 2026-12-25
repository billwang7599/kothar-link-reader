// What a marketplace page (or any page) holds, read from its document: a listing's details, a search page's listings,
// and the page's text. One function for both routes: Link Reader runs it on a fetched page (linkedom), and, through
// Kothar's Browser, inside the page in the user's own Chrome (browser.ts sends its source). So extractPage must stay
// self-contained: it may use only its arguments and the page's own globals, never anything else in this module or an
// import, and it returns plain JSON.

export type Listing = {
  title?: string
  price?: string
  location?: string
  seller?: string
  condition?: string
  description?: string
  photos: string[] // addresses, not downloaded
  posted?: string // ISO, or the site's own words ("2 days ago")
  url?: string
  id?: string
}

export type Extracted = {
  url: string // where the page ended up
  title?: string
  description?: string
  listing?: Listing // a listing page's own listing
  listings: Listing[] // a search or category page's listings
  text: string // the page's readable text, cut at textMax
  login: boolean // the page is a sign-in wall
  descriptionFrame?: string // eBay keeps a listing's description in a frame of its own: its address
}

export type ExtractOptions = {
  site: string // 'facebook' | 'karrot' | 'kijiji' | 'ebay' | anything else for a plain page
  listing: boolean // the link is to one listing, not a search
  textMax: number
  maxListings: number
}

export function extractPage(doc: Document, href: string, opts: ExtractOptions): Extracted {
  const clean = (value: unknown): string | undefined => {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (typeof value !== 'string') return undefined
    const text = value.replace(/\s+/g, ' ').trim()
    return text || undefined
  }
  const absolute = (value: unknown): string | undefined => {
    const text = clean(value)
    if (!text || text.startsWith('data:')) return undefined
    try {
      return new URL(text.replace(/&amp;/g, '&'), href).href
    } catch {
      return undefined
    }
  }
  const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
  const money = (amount: unknown, currency: unknown): string | undefined => {
    const n = typeof amount === 'number' ? amount : typeof amount === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(amount) ? Number(amount) : NaN
    if (!Number.isFinite(n)) return clean(amount)
    if (n === 0) return 'Free'
    const code = clean(currency)
    try {
      if (code) return new Intl.NumberFormat('en-US', { style: 'currency', currency: code, maximumFractionDigits: Number.isInteger(n) ? 0 : 2 }).format(n)
    } catch {}
    return String(n)
  }
  const condition = (value: unknown): string | undefined => {
    const text = clean(isObject(value) ? (value.name ?? value['@id']) : value)
    if (!text) return undefined
    const schema = text.match(/schema\.org\/(\w+?)Condition$/i) ?? text.match(/^(\w+?)Condition$/)
    if (schema) return schema[1]
    const kijiji: Record<string, string> = { new: 'New', usedlikenew: 'Used, like new', usedgood: 'Used, good', usedfair: 'Used, fair', damaged: 'Damaged', refurbished: 'Refurbished' }
    return kijiji[text.toLowerCase()] ?? text
  }
  const iso = (value: unknown): string | undefined => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value < 1e12 ? value * 1000 : value).toISOString()
    const text = clean(value)
    return text && !Number.isNaN(Date.parse(text)) ? text : undefined
  }
  const pageUrl = (() => {
    try {
      return new URL(href)
    } catch {
      return undefined
    }
  })()
  const idOf = (address: string | undefined): string | undefined => {
    if (!address) return undefined
    let url: URL
    try {
      url = new URL(address, href)
    } catch {
      return undefined
    }
    const path = url.pathname
    return (
      path.match(/\/marketplace\/item\/(\d+)/)?.[1] ??
      path.match(/\/itm\/(?:[^/]+\/)?(\d{6,})/)?.[1] ??
      path.match(/\/v-[^?#]*\/(\d{6,})\/?$/)?.[1] ??
      path.match(/\/articles\/(\d+)/)?.[1] ??
      path.match(/\/buy-sell\/(?:[^/]*-)?([a-z0-9]{8,})\/?$/)?.[1] ??
      undefined
    )
  }
  const pageId = idOf(href)
  // Photos without repeats: the same picture at another size (only the query differs) counts once.
  const unique = (photos: (string | undefined)[]) => {
    const seen = new Set<string>()
    return photos.filter((photo): photo is string => {
      if (!photo) return false
      const bare = photo.replace(/[?#].*$/, '')
      if (seen.has(bare)) return false
      seen.add(bare)
      return true
    })
  }

  // Text of an element in lines, as it reads on screen: a block or a <br> starts a new line.
  const BLOCK = /^(P|DIV|LI|UL|OL|H[1-6]|TR|TD|TH|SECTION|ARTICLE|HEADER|FOOTER|MAIN|ASIDE|NAV|BLOCKQUOTE|PRE|FIGURE|FIGCAPTION|DL|DT|DD|TABLE|BR|HR|SPAN)$/
  const linesOf = (root: Element | null | undefined): string[] => {
    if (!root) return []
    const parts: string[] = []
    const walk = (node: Node) => {
      if (node.nodeType === 3) return void parts.push(node.textContent ?? '')
      if (node.nodeType !== 1) return
      const tag = (node as Element).tagName.toUpperCase()
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') return
      const block = BLOCK.test(tag)
      if (block) parts.push('\n')
      for (const child of Array.from(node.childNodes)) walk(child)
      if (block) parts.push('\n')
    }
    walk(root)
    return parts
      .join('')
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
  }
  const textOf = (el: Element | null | undefined) => (el ? clean(linesOf(el).join(' ')) : undefined)
  const pick = (root: ParentNode, ...selectors: string[]) => {
    for (const selector of selectors) {
      const el = root.querySelector(selector)
      const text = textOf(el)
      if (text) return text
    }
    return undefined
  }
  const imageOf = (el: Element | null | undefined) => {
    if (!el) return undefined
    const srcset = el.getAttribute('srcset') ?? el.getAttribute('data-srcset')
    const largest = srcset ? srcset.split(',').map((s) => s.trim().split(/\s+/)[0]).pop() : undefined
    return absolute(el.getAttribute('data-zoom-src') ?? el.getAttribute('data-src') ?? el.getAttribute('data-defer-load') ?? largest ?? el.getAttribute('src'))
  }
  const meta = (...names: string[]) => {
    for (const name of names) {
      const value = clean(doc.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.getAttribute('content'))
      if (value) return value.replace(/&amp;#39;|&#39;/g, "'").replace(/&amp;/g, '&')
    }
    return undefined
  }

  // Listings found in the page's data, by where they came from: structured data first, as the site states it.
  const found: Listing[] = []
  const add = (listing: Listing | undefined) => {
    if (!listing || !listing.title) return
    listing.photos = unique(listing.photos)
    listing.id ??= idOf(listing.url)
    found.push(listing)
  }

  // A schema.org Product (or Vehicle, Offer, …), as JSON-LD gives it.
  const fromProduct = (node: Record<string, any>): Listing | undefined => {
    const types = list(node['@type']).map(String)
    if (!types.some((t) => /^(Product|IndividualProduct|Vehicle|Car|Motorcycle|Offer)$/.test(t))) return undefined
    const offer = list(node.offers).find(isObject) ?? (types.includes('Offer') ? node : {})
    const place = offer.availableAtOrFrom ?? node.availableAtOrFrom
    const address = isObject(place) ? place.address : undefined
    const where = isObject(address)
      ? clean([address.streetAddress, address.addressLocality].filter((part, i, all) => part && !(i === 1 && String(all[0] ?? '').includes(String(part)))).join(', ')) ?? clean(address.addressRegion)
      : clean(address) ?? (isObject(place) ? clean(place.name) : undefined)
    const seller = offer.seller ?? node.seller
    return {
      title: clean(node.name),
      price: money(offer.price ?? offer.lowPrice ?? offer.priceSpecification?.price, offer.priceCurrency ?? offer.priceSpecification?.priceCurrency),
      location: where,
      seller: isObject(seller) ? clean(seller.name) : clean(seller),
      condition: condition(offer.itemCondition ?? node.itemCondition),
      description: clean(node.description),
      photos: list(node.image).map((image) => absolute(isObject(image) ? (image.contentUrl ?? image.url) : image)).filter((u): u is string => !!u),
      posted: iso(node.datePosted ?? node.datePublished ?? offer.validFrom),
      url: absolute(node.url ?? offer.url),
    }
  }

  // Facebook Marketplace's own data (its pages carry it as JSON for their scripts).
  const fromFacebook = (node: Record<string, any>): Listing | undefined => {
    if (typeof node.marketplace_listing_title !== 'string') return undefined
    const id = clean(node.id)
    const geo = node.location?.reverse_geocode ?? node.location?.reverse_geocode_detailed
    const photos = list(node.listing_photos ?? node.photos)
      .map((p: any) => absolute(p?.image?.uri ?? p?.uri))
      .concat([absolute(node.primary_listing_photo?.image?.uri ?? node.primary_listing_photo?.listing_image?.uri)])
      .filter((u): u is string => !!u)
    const attribute = list(node.attribute_data).find((a: any) => /condition/i.test(String(a?.attribute_name ?? a?.label ?? '')))
    return {
      title: clean(node.marketplace_listing_title),
      price: clean(node.listing_price?.formatted_amount) ?? money(node.listing_price?.amount, node.listing_price?.currency),
      location: clean(node.location_text?.text) ?? (geo ? clean([geo.city, geo.state].filter(Boolean).join(', ')) : undefined),
      seller: clean(node.marketplace_listing_seller?.name ?? node.story?.actors?.[0]?.name),
      condition: condition(node.condition ?? (attribute as any)?.label ?? (attribute as any)?.value),
      description: clean(node.redacted_description?.text ?? node.description?.text ?? node.custom_title),
      photos,
      posted: iso(node.creation_time),
      url: id && /^\d+$/.test(id) ? `https://www.facebook.com/marketplace/item/${id}/` : undefined,
      id,
    }
  }

  // Kijiji's listings, as its Apollo cache holds them; seller names live in profiles beside them. Only on Kijiji, and
  // written so the page script built for another site leaves it out (scripts/page-scripts.mjs); so is Karrot's.
  const fromKijiji = opts.site !== 'kijiji' ? undefined : (node: Record<string, any>, state: Record<string, any> | undefined): Listing | undefined => {
    if (!/Listing$/.test(String(node.__typename ?? '')) || typeof node.title !== 'string' || typeof node.url !== 'string') return undefined
    const price = node.price ?? {}
    const words: Record<string, string> = { CONTACT: 'Contact for price', FREE: 'Free', SWAP_TRADE: 'Swap / trade', PLEASE_CONTACT: 'Contact for price' }
    const amount = typeof price.amount === 'number' ? money(price.amount / 100, price.currency ?? 'CAD') : undefined
    const poster = clean(node.posterInfo?.posterId)
    const profile = poster && state ? Object.entries(state).find(([key]) => key.endsWith(`:${poster}`))?.[1] : undefined
    const attribute = list(node.attributes?.all).find((a: any) => a?.canonicalName === 'condition') as any
    return {
      title: clean(node.title),
      price: amount ?? words[String(price.type)] ?? clean(price.type),
      location: clean(node.location?.address) ?? clean(node.location?.name),
      seller: isObject(profile) ? clean(profile.name) : undefined,
      condition: clean(attribute?.values?.[0]) ?? condition(attribute?.canonicalValues?.[0]),
      description: clean(node.description),
      photos: list(node.imageUrls).map(absolute).filter((u): u is string => !!u),
      posted: iso(node.activationDate ?? node.sortingDate),
      url: absolute(node.url),
      id: clean(node.id),
    }
  }

  // Karrot's articles (daangn.com, karrotmarket.com), as its pages' data holds them.
  const fromKarrot = opts.site !== 'karrot' ? undefined : (node: Record<string, any>): Listing | undefined => {
    if (typeof node.title !== 'string' || !('price' in node) || !(node.nodeId || node.priceDescription !== undefined || node.thumbnail || Array.isArray(node.images))) return undefined
    if (node.listingType !== undefined && node.listingType !== 'sell') return undefined
    // Karrot in Korea (daangn.com) has no nodeId: its id is the listing's path, whose end is the id its links carry.
    const nodeId = clean(node.nodeId) ?? idOf(typeof node.id === 'string' ? node.id : undefined)
    const region = node.region?.name ?? node.displayLocationName ?? node.regionName
    const base = pageUrl && /karrotmarket\.com|daangn\.com/.test(pageUrl.hostname) ? `${pageUrl.origin}/${pageUrl.pathname.split('/')[1] || 'kr'}/buy-sell/` : undefined
    return {
      title: clean(node.title),
      price: clean(node.priceDescription) ?? money(node.price, undefined),
      location: clean(region),
      seller: clean(node.user?.nickname ?? node.user?.name ?? node.seller?.nickname ?? node.seller?.name),
      condition: undefined,
      description: clean(node.content),
      photos: list(node.images)
        .map((image: any) => absolute(isObject(image) ? image.url : image))
        .concat([absolute(node.thumbnail)])
        .filter((u): u is string => !!u),
      posted: iso(node.createdAt ?? node.publishedAt),
      url: absolute(node.href ?? node.url ?? (typeof node.id === 'string' && node.id.startsWith('/') ? node.id : undefined)) ?? (base && nodeId ? `${base}${nodeId}/` : undefined),
      id: nodeId ?? clean(node.id),
    }
  }

  // The page's JSON: JSON-LD, script data blocks, and the state frameworks leave on window.
  const ld: unknown[] = []
  const blobs: unknown[] = []
  for (const script of Array.from(doc.querySelectorAll('script'))) {
    const type = (script.getAttribute('type') ?? '').toLowerCase()
    const text = script.textContent ?? ''
    if (text.length > 8_000_000) continue
    try {
      if (type === 'application/ld+json') ld.push(JSON.parse(text))
      else if (type === 'application/json') blobs.push(JSON.parse(text))
      else if (!type || type.includes('javascript')) {
        const start = text.match(/^\s*window\.(?:__remixContext|__NEXT_DATA__|__INITIAL_STATE__|__PRELOADED_STATE__|__APOLLO_STATE__)\s*=\s*/)
        if (start) blobs.push(JSON.parse(text.slice(start[0].length).replace(/;\s*$/, '')))
      }
    } catch {}
  }

  let budget = 3_000_000 // objects visited, so a huge page can't stall the read
  const walk = (value: unknown, visit: (node: Record<string, any>) => boolean | void, depth = 0) => {
    if (budget-- <= 0 || depth > 80 || !value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) walk(item, visit, depth + 1)
      return
    }
    if (visit(value as Record<string, any>) === true) return
    for (const key in value as object) walk((value as Record<string, unknown>)[key], visit, depth + 1)
  }

  const products: Listing[] = []
  for (const block of ld)
    walk(block, (node) => {
      const product = fromProduct(node)
      if (product?.title) return void products.push({ ...product, id: idOf(product.url) })
    })
  // A listing page's one Product without an address of its own is the page's listing.
  if (opts.listing && products.length === 1 && !products[0]!.id) products[0]!.id = pageId
  // Facebook splits a listing's page over pieces with the listing's id: its photos come in one without a title.
  const facebookPhotos = new Map<string, string[]>()
  for (const blob of blobs) {
    const state = isObject(blob) ? (blob.props?.pageProps?.__APOLLO_STATE__ ?? blob.__APOLLO_STATE__) : undefined
    walk(blob, (node) => {
      const listing = fromFacebook(node) ?? fromKijiji?.(node, state) ?? fromKarrot?.(node)
      if (listing) {
        add(listing)
        return true
      }
      if (opts.site === 'facebook' && Array.isArray(node.listing_photos) && typeof node.id === 'string') {
        const photos = node.listing_photos.map((p: any) => absolute(p?.image?.uri ?? p?.uri)).filter((u: string | undefined): u is string => !!u)
        facebookPhotos.set(node.id, [...(facebookPhotos.get(node.id) ?? []), ...photos])
        return true
      }
    })
  }
  for (const l of found) {
    const photos = l.id ? facebookPhotos.get(l.id) : undefined
    // The photos piece has them all, in the page's order, the first one included.
    if (photos?.length) l.photos = unique([...photos, ...l.photos])
  }

  // What the page shows, for sites whose data isn't in the page as JSON (eBay), or a browser page that dropped it.
  const dom: Listing[] = []
  if (opts.site === 'ebay') {
    for (const card of Array.from(doc.querySelectorAll('li.s-item, li.s-card, div.s-item, div.s-card, li.su-item-card'))) {
      const link = card.querySelector('a[href*="/itm/"]')
      const title = pick(card, '.s-item__title', '.s-card__title', '.su-item-card__title', '[role="heading"]')?.replace(/^New Listing\s*/i, '').replace(/\s*Opens in a new window or tab$/i, '')
      if (!link || !title || /^Shop on eBay$/i.test(title)) continue
      const lines = linesOf(card)
      dom.push({
        title,
        price: pick(card, '.s-item__price', '.s-card__price', '.su-item-card__price'),
        location: pick(card, '.s-item__location', '.s-item__itemLocation')?.replace(/^from\s+/i, '') ?? lines.find((l) => /^Located in /i.test(l))?.replace(/^Located in /i, '') ?? lines.find((l) => /^from [A-Z]/.test(l))?.slice(5),
        seller: pick(card, '.s-item__seller-info-text', '.s-card__seller-info', '.su-card-container__attributes__secondary .s-card__attribute-row:last-child', '.su-card-container__attributes__secondary .su-program-badge'),
        condition: pick(card, '.s-item__subtitle .SECONDARY_INFO', '.s-card__subtitle', '.su-item-card__subtitle'),
        photos: [imageOf(card.querySelector('img'))].filter((u): u is string => !!u),
        url: absolute(link.getAttribute('href')),
      })
    }
    if (opts.listing) {
      const located = linesOf(doc.querySelector('.ux-labels-values--itemLocation, [data-testid="ux-labels-values--itemLocation"], .d-shipping-minview')).join(' ')
      dom.push({
        title: pick(doc, 'h1.x-item-title__mainTitle', '[data-testid="x-item-title"] h1', 'h1'),
        price: pick(doc, '.x-price-primary', '[data-testid="x-price-primary"]', '[itemprop="price"]'),
        location: located.match(/(?:Located in|Item location):?\s*([^:]+?)(?:\s+(?:Shipping|Delivery|Returns|See details)|$)/i)?.[1],
        seller: pick(doc, '.x-sellercard-atf__info__about-seller', '[data-testid="x-sellercard-atf"] a', '[data-testid="str-title"] a'),
        condition: pick(doc, '.x-item-condition-text .ux-textspans', '[data-testid="x-item-condition"] .ux-textspans'),
        photos: Array.from(doc.querySelectorAll('.ux-image-carousel-item img, [data-testid="ux-image-carousel"] img')).map(imageOf).filter((u): u is string => !!u),
        url: href,
        id: pageId,
      })
    }
  }
  // Any site's search page in a browser: links to its listings, each card's lines (price, title, place).
  const itemLink = opts.site === 'facebook' ? 'a[href*="/marketplace/item/"]' : opts.site === 'kijiji' ? 'a[href*="/v-"]' : opts.site === 'ebay' ? 'a[href*="/itm/"]' : opts.site === 'karrot' ? 'a[href*="/buy-sell/"], a[href*="/articles/"]' : ''
  if (itemLink && !opts.listing) {
    for (const link of Array.from(doc.querySelectorAll(itemLink))) {
      const url = absolute(link.getAttribute('href'))
      if (!url || !idOf(url)) continue
      const lines = linesOf(link)
      const isPrice = (line: string) => /^(?:free|무료나눔|나눔)$|^[^\w\s]{0,3}\s?(?:[A-Z]{1,3}\s?)?[$€£¥₩]\s?[\d.,]+|^[\d.,]+\s?(?:원|€|\$)|^(?:CA|US|C|A|AU|NZ|HK)?\$\s?[\d.,]+/i.test(line)
      // A card's first price is its price (a second, crossed out, is what it was); its first other line its title.
      const price = lines.find(isPrice)
      const rest = lines.filter((line) => !isPrice(line) && !/^(?:Just listed|Sponsored|Top ad|New listing|Opens in a new window or tab|Shop on eBay)$/i.test(line))
      const title = clean(link.getAttribute('aria-label')) ?? rest[0]
      if (!title || /^Shop on eBay$/i.test(title)) continue
      dom.push({ title, price, location: rest.filter((line) => line !== title)[0], photos: [imageOf(link.querySelector('img'))].filter((u): u is string => !!u), url, id: idOf(url) })
    }
  }

  // One list, without repeats: the same listing from several sources is merged, the earlier source winning a field.
  const key = (l: Listing) => l.id ?? idOf(l.url) ?? l.url?.replace(/[?#].*$/, '').replace(/\/$/, '') ?? l.title
  const merged = new Map<string, Listing>()
  for (const l of [...products, ...found, ...dom]) {
    if (!l.title) continue
    const k = key(l)!
    const had = merged.get(k)
    if (!had) {
      merged.set(k, { ...l, photos: unique(l.photos) })
      continue
    }
    for (const field of ['title', 'price', 'location', 'seller', 'condition', 'description', 'posted', 'url', 'id'] as const) had[field] ??= l[field]
    had.photos = unique([...had.photos, ...l.photos])
  }
  const all = [...merged.values()]

  let listing: Listing | undefined
  if (opts.listing) {
    // The page's own listing: the one whose id is the link's, else the page's only Product.
    listing = (pageId && all.find((l) => l.id === pageId || idOf(l.url) === pageId)) || (products.length === 1 ? all.find((l) => l.title === products[0]!.title) : undefined)
    if (!listing && opts.site === 'ebay') listing = all.find((l) => l.url === href && l.title)
    if (listing) {
      // What the page's own tags add.
      // The page's share picture only when the listing has none: it's the first photo again, cropped.
      if (!listing.photos.length) listing.photos = [absolute(meta('og:image'))].filter((u): u is string => !!u)
      listing.photos = listing.photos.slice(0, 30)
      listing.description ??= meta('og:description', 'description')
      listing.url ??= href
    }
  }

  const location = pageUrl?.pathname ?? ''
  const main = doc.querySelector('main') ?? doc.querySelector('[role="main"]') ?? doc.querySelector('article') ?? doc.body
  // A real browser's innerText follows what's shown; linkedom has none worth using.
  const live = (globalThis as { document?: unknown }).document === doc
  const inner = live ? (main as HTMLElement | null)?.innerText : undefined
  const text = (typeof inner === 'string' ? inner.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean) : linesOf(main)).join('\n')
  const head = `${doc.title}\n${text.slice(0, 1500)}`
  const login =
    !listing &&
    (/\/(?:login|checkpoint|signin|sign-in|ap\/signin)(?:\/|\.php|$)/i.test(location) ||
      ((all.length === 0 || opts.site === 'facebook') && !!doc.querySelector('input[name="pass"], input[type="password"]')) ||
      (all.length === 0 && /log in to (?:facebook|continue|see|view)|you must log in|log into facebook|sign in to (?:continue|see|view)/i.test(head)))

  return {
    url: href,
    title: meta('og:title', 'twitter:title') ?? clean(doc.title),
    description: meta('og:description', 'description'),
    listing,
    listings: opts.listing ? [] : all.filter((l) => l.url || l.price).slice(0, opts.maxListings),
    text: text.slice(0, opts.textMax),
    login,
    descriptionFrame: opts.site === 'ebay' ? absolute(doc.querySelector('iframe#desc_ifr')?.getAttribute('src')) : undefined,
  }
}
