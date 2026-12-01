// Order of the truck's Órdenes and Gastos tabs: oldest date at the top, newest
// at the bottom, and within the same date the one added first on top
// (created_at). Rows without a date go to the bottom. Dates are YYYY-MM-DD
// strings, so text order = date order.
export function byDateAsc(dateField) {
  return (a, b) => {
    const da = a[dateField] || '', db = b[dateField] || ''
    if (da !== db) return !da ? 1 : !db ? -1 : da.localeCompare(db)
    return (a.created_at || '').localeCompare(b.created_at || '')
  }
}
