// The same broker is often saved more than once in `brokers` ("AXLE LOGISTICS,
// LLC" twice, "TQL" and "TOTAL QUALITY LOGISTICS"), so counting orders per
// broker_id splits one customer into several. MC# can't be trusted to join them
// (rows carry the wrong MC, even the company's own), so they are grouped by
// name: same name ignoring punctuation and LLC/Inc/Co..., and an acronym
// ("TQL") joins the full name it abbreviates ("Total Quality Logistics").

const SUFFIXES = new Set(['llc', 'inc', 'co', 'corp', 'corporation', 'company', 'ltd', 'lp', 'the', 'dba'])

function words(name) {
  return String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/).filter(w => w && !SUFFIXES.has(w))
}

/**
 * Orders per broker, duplicates merged. Returns, most orders first:
 * [{ key, ids: [broker ids], name, count, revenue }]
 */
export function groupBrokerOrders(orders, brokers) {
  const byKey = new Map()
  for (const o of orders) {
    const b = o.broker_id && brokers[o.broker_id]
    if (!b) continue
    const key = words(b.name).join(' ') || b.id
    if (!byKey.has(key)) byKey.set(key, { key, ids: new Set(), countById: {}, count: 0, revenue: 0 })
    const g = byKey.get(key)
    g.ids.add(b.id)
    g.countById[b.id] = (g.countById[b.id] || 0) + 1
    g.count++
    g.revenue += Number(o.rate) || 0
  }

  // An acronym group ("tql") goes into the group whose words it abbreviates
  const groups = [...byKey.values()]
  const byAcronym = new Map()
  for (const g of groups) {
    const w = g.key.split(' ')
    if (w.length >= 2) {
      const acr = w.map(x => x[0]).join('')
      const prev = byAcronym.get(acr)
      if (!prev || g.count > prev.count) byAcronym.set(acr, g)
    }
  }
  const merged = []
  for (const g of groups) {
    const target = !g.key.includes(' ') && byAcronym.get(g.key)
    if (target && target !== g) {
      g.ids.forEach(id => target.ids.add(id))
      Object.assign(target.countById, g.countById)
      target.count += g.count
      target.revenue += g.revenue
    } else {
      merged.push(g)
    }
  }

  return merged
    .map(g => {
      // Shown with the name of the copy that has the most orders
      const mainId = Object.entries(g.countById).sort((a, b) => b[1] - a[1])[0][0]
      return { key: g.key, ids: [...g.ids], name: brokers[mainId]?.name || '', count: g.count, revenue: g.revenue }
    })
    .sort((a, b) => b.count - a.count || b.revenue - a.revenue)
}
