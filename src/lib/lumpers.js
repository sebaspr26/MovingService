import { supabase } from './supabase'

// Lumpers hang from an order (supabase/035_order_lumpers.sql). Their truck and
// cycle are the ORDER's, read through the join, so they follow the order when it
// is reassigned or carried over to a new cycle.
//
// An unpaid lumper counts as an expense of the truck's cycle; once reimbursed
// (paid) it stops counting — unless it was reimbursed through FACTORING
// (`factoring`, 043_lumper_factoring.sql): then the factoring keeps the same % as
// the order, and that % stays as an expense. It never touches the order's rate.

export const lumperAmount = l => Number(l?.amount) || 0

/** Factoring % of a lumper: its order's discount_percent (joined), else `fallbackPct` (the truck's). */
export const lumperFactoringPct = (l, fallbackPct = 0) => Number(l?.orders?.discount_percent) || Number(fallbackPct) || 0

/** What a lumper costs its cycle right now (see the header). `pct` = its factoring %. */
export function lumperCost(l, pct) {
  const amt = lumperAmount(l)
  if (!l?.paid) return amt
  return l.factoring ? amt * (Number(pct) || 0) / 100 : 0
}

/** What the lumpers cost the cycle: unpaid in full + the factoring's cut of the factored, paid ones. */
export const sumLumperCost = (rows, fallbackPct) =>
  (rows || []).reduce((s, r) => s + lumperCost(r, lumperFactoringPct(r, fallbackPct)), 0)

/** Date a lumper belongs to (week filters): its receipt date, else the order's pickup. */
export const lumperDate = l => l.date || l.orders?.pu_date || ''

/**
 * Every lumper of the orders in these cycles, each with its order
 * (`orders: { cycle_id, truck_id, order_number, pu_date, discount_percent }`). Never throws: before
 * the migration is run the table doesn't exist, and balances must keep working.
 */
export async function fetchCycleLumpers(cycleIds) {
  if (!cycleIds?.length) return []
  const { data, error } = await supabase.from('order_lumpers')
    .select('*, orders!inner(cycle_id, truck_id, order_number, pu_date, discount_percent)')
    .in('orders.cycle_id', cycleIds)
    .order('created_at')
  if (error) {
    console.warn('[lumpers]', error.message)
    return []
  }
  return data || []
}

/** Lumpers of one order, oldest first. Never throws (see fetchCycleLumpers). */
export async function fetchOrderLumpers(orderId) {
  if (!orderId) return []
  const { data, error } = await supabase.from('order_lumpers').select('*').eq('order_id', orderId).order('created_at')
  if (error) {
    console.warn('[lumpers]', error.message)
    return []
  }
  return data || []
}
