// Broker matching across the many spellings the same company shows up with on
// rate confirmations ("AXL Logistics", "AXL LOGISTICS LLC", "Axl Logistics, Inc.").
// Exact-name matching created a new MC-less duplicate on almost every scan, so
// the MC# someone looked up and pasted for one load was lost on the next one.

const LEGAL_SUFFIXES = /\b(l\s*l\s*c|inc|incorporated|corp|corporation|co|company|ltd|limited|lp|llp|pllc)\b/g

export function normalizeBrokerName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[.,'"()\-/]/g, ' ')
    .replace(LEGAL_SUFFIXES, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const digits = v => String(v || '').replace(/[^0-9]/g, '')

// ── Our own carrier numbers ──
// Every rate confirmation also prints the CARRIER's MC#/DOT# (ours: Dacrisam,
// Dova...). When the scanner read those instead of the broker's, they got saved
// on brokers (CLARK AND ADDISON TRANS ended up with Dacrisam's MC 1728861 + DOT
// 4403456) and every later scan that read them again picked that broker. Our own
// numbers are never a broker's: they are ignored for matching and never stored.
let ownNumbers = { mc: new Set(), dot: new Set() }
// "04403456" and "4403456" are the same DOT#: compare without leading zeros
const bare = v => digits(v).replace(/^0+/, '')
let ownPromise = null

/** Loads the MC#/DOT# of all our companies (company_settings.company_info). Cached; never throws. */
export function loadOwnCarrierNumbers(supabase) {
  if (!ownPromise) {
    ownPromise = supabase.from('company_settings').select('company_info').then(({ data }) => {
      const mc = new Set(), dot = new Set()
      for (const row of data || []) {
        const info = row.company_info || {}
        const m = bare(info.mc_number || info.mc), d = bare(info.dot_number || info.dot)
        if (m.length >= 4) mc.add(m)
        if (d.length >= 4) dot.add(d)
      }
      ownNumbers = { mc, dot }
      return ownNumbers
    }, () => ownNumbers)
  }
  return ownPromise
}

export const isOwnMc = v => !!bare(v) && ownNumbers.mc.has(bare(v))
export const isOwnDot = v => !!bare(v) && ownNumbers.dot.has(bare(v))

/** The broker with our own MC#/DOT# removed (call loadOwnCarrierNumbers first). */
export function stripOwnNumbers(broker) {
  if (!broker) return broker
  const out = { ...broker }
  if (isOwnMc(out.mc_number)) out.mc_number = null
  if (isOwnDot(out.dot_number)) out.dot_number = null
  return out
}

/**
 * Finds the stored broker for a scanned/typed one: same MC#, then same DOT#,
 * then same normalized name. Among name matches (duplicates), prefers one that
 * already has an MC#. Returns null if nothing matches.
 */
export function findBrokerMatch(brokers, { name, mc_number, dot_number }) {
  const list = brokers || []
  // Our own numbers never identify a broker (see loadOwnCarrierNumbers)
  const mc = isOwnMc(mc_number) ? '' : digits(mc_number)
  if (mc) {
    const byMc = list.find(b => digits(b.mc_number) === mc)
    if (byMc) return byMc
  }
  const dot = isOwnDot(dot_number) ? '' : digits(dot_number)
  if (dot) {
    const byDot = list.find(b => digits(b.dot_number) === dot)
    if (byDot) return byDot
  }
  const key = normalizeBrokerName(name)
  if (!key) return null
  const byName = list.filter(b => normalizeBrokerName(b.name) === key)
  return byName.find(b => digits(b.mc_number)) || byName[0] || null
}

/**
 * MC# already stored for this broker — on the broker itself or on a duplicate
 * with the same normalized name. '' if none is known.
 */
export function findStoredMc(brokers, broker) {
  if (!broker) return ''
  if (digits(broker.mc_number) && !isOwnMc(broker.mc_number)) return broker.mc_number
  const key = normalizeBrokerName(broker.name)
  if (!key) return ''
  const sibling = (brokers || []).find(b => b.id !== broker.id && digits(b.mc_number) && !isOwnMc(b.mc_number) && normalizeBrokerName(b.name) === key)
  return sibling?.mc_number || ''
}

/**
 * MC# stored for this broker in ANY company. Brokers are per company, and the
 * same broker (RXO, AXL...) shows up in several of ours — the MC# looked up for
 * one company's load was invisible to the next company's. Only the MC# (public
 * FMCSA data) is reused, never the other company's broker record.
 * Resolves to '' if not found.
 */
export async function lookupStoredMcAnyCompany(supabase, name) {
  const key = normalizeBrokerName(name)
  const firstWord = key.split(' ')[0]
  if (!firstWord || firstWord.length < 2) return ''
  const { data } = await supabase.from('brokers').select('name, mc_number')
    .not('mc_number', 'is', null).neq('mc_number', '')
    .ilike('name', `%${firstWord}%`)
    .limit(200)
  await loadOwnCarrierNumbers(supabase)
  const hit = (data || []).find(b => normalizeBrokerName(b.name) === key && digits(b.mc_number) && !isOwnMc(b.mc_number))
  return hit?.mc_number || ''
}
