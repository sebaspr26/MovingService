import { supabase } from './supabase'
import { getActiveCompanyId } from './company'

// Settlement numbers (#1, #2...) per dispatcher/driver. They used to be "payments
// on screen + 1": two saves close together (two windows, or the list not
// refreshed yet) or a deleted payment gave two payments the same number — MANUELLE
// URBINA has two "#2" from 2026-09-11, 11 seconds apart. Now the number is read
// from the database at save time: highest saved + 1.

/**
 * Next payment_number in `table` for the rows where `column` = `value`, in the
 * active company. `atLeast` (what the screen expected) is respected if higher.
 */
export async function nextPaymentNumber(table, column, value, atLeast = 0) {
  let q = supabase.from(table).select('payment_number').eq(column, value)
    .not('payment_number', 'is', null)
    .order('payment_number', { ascending: false }).limit(1)
  const cId = getActiveCompanyId()
  if (cId) q = q.eq('company_id', cId)
  const { data, error } = await q
  if (error) return Math.max(1, atLeast) // can't read: fall back to what the screen had
  return Math.max((Number(data?.[0]?.payment_number) || 0) + 1, atLeast, 1)
}
