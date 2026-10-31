import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { askLumpersOnOrderPaid } from '../lib/lumperActions'
import { createPortal } from 'react-dom'
import { supabase } from '../lib/supabase'
import { STATUS_CONFIG, ALL_STATUSES, fmt, orderNet } from '../lib/orders'
import { groupBrokerOrders } from '../lib/brokerGroups'
import { getOrdersCache, refreshOrders, patchOrdersCache, loadDispatcherDirectory, migrateDispatcherNames } from '../lib/ordersData'
import OrderDetail from './OrderDetail'
import DateRangePicker from './DateRangePicker'
import MultiSelect from './MultiSelect'
import { useToast, friendlyError } from './Toast'
import { useAuth } from '../context/AuthContext'
import { isSuperAdmin, canAccess, getPerCompanyMeta } from '../lib/permissions'
import { getActiveCompanyId } from '../lib/company'
import { auditedBalanceWrite } from '../lib/balance'
import { refreshFollowingDeadheads } from '../lib/deadhead'
import { useTheme } from '../lib/theme'
import InfoTip from './InfoTip'

function useCountUp(target, duration = 700) {
  const [value, setValue] = useState(target)
  const prevRef = useRef(target)
  const rafRef = useRef(null)
  useEffect(() => {
    const from = prevRef.current
    if (from === target) return
    const start = performance.now()
    function tick(now) {
      const t = Math.min((now - start) / duration, 1)
      const eased = 1 - Math.pow(1 - t, 3)
      setValue(from + (target - from) * eased)
      if (t < 1) rafRef.current = requestAnimationFrame(tick)
      else { prevRef.current = target; setValue(target) }
    }
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [target, duration])
  return value
}

// Wraps useCountUp so it can be used inside maps/IIFEs as a component
function AnimatedNum({ value, decimals = 0, prefix = '', fmt: fmtFn = null }) {
  const animated = useCountUp(Number(value) || 0)
  if (fmtFn) return <>{fmtFn(animated)}</>
  if (decimals > 0) return <>{prefix}{animated.toFixed(decimals)}</>
  return <>{prefix}{Math.round(animated).toLocaleString()}</>
}

const PAGE_SIZE = 30
const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const STATUS_ABBREV = {
  booked: 'R',
  assigned: 'A',
  in_transit: 'ET',
  delivered: 'E',
  invoiced: 'F',
  paid: 'P',
  tonu: 'T',
  canceled: 'C',
}

// Cache orders data per user to avoid cross-user contamination
// Shown again right away on the next visit, then refreshed in the background
// (lib/ordersData.js). Younger than this, the last load isn't repeated.
const FRESH_MS = 5000

const TABS = [
  { key: 'all', label: 'Todas' },
  { key: 'booked', label: 'Reservadas' },
  { key: 'assigned', label: 'Asignadas' },
  { key: 'in_transit', label: 'En Transito' },
  { key: 'delivered', label: 'Entregadas' },
  { key: 'invoiced', label: 'Facturadas' },
  { key: 'paid', label: 'Pagadas' },
  { key: 'tonu', label: 'TONU' },
  { key: 'canceled', label: 'Canceladas' },
]

function StatusSelect({ row, onChange, disabled }) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState(null)
  const [pos, setPos] = useState(null) // {left, top?, bottom?} — null until measured
  const btnRef = useRef(null)
  const panelRef = useRef(null)
  const st = STATUS_CONFIG[row.status] || STATUS_CONFIG.booked

  function handleOpen(e) {
    e.stopPropagation()
    if (disabled) return
    setRect(btnRef.current?.getBoundingClientRect())
    setPos(null)
    setOpen(true)
  }

  // Mide el panel ya renderizado (oculto) y decide si abrir hacia abajo o hacia
  // arriba, y si hay que recortar por la izquierda/derecha — antes de mostrarlo,
  // para que nunca se corte con el borde de la pantalla
  useLayoutEffect(() => {
    if (!open || !rect || !panelRef.current) return
    const margin = 8
    const panelH = panelRef.current.offsetHeight
    const panelW = panelRef.current.offsetWidth
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < panelH + margin && rect.top > panelH + margin
    const left = Math.min(Math.max(rect.left, margin), window.innerWidth - panelW - margin)
    setPos({
      left,
      ...(openUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
    })
  }, [open, rect])

  function handleSelect(status) {
    onChange(row.id, status)
    setOpen(false)
  }

  return (
    <>
      <button
        ref={btnRef}
        onClick={handleOpen}
        disabled={disabled}
        title={st.label}
        className={`text-[11px] font-bold px-2 py-1 rounded-lg ${st.text} bg-gray-800 border border-gray-700 min-w-[28px] text-center cursor-pointer hover:border-gray-500 transition-colors`}
      >
        {STATUS_ABBREV[row.status] || '?'}
      </button>
      {open && rect && createPortal(
        <>
          <div className="fixed inset-0 z-[9998]" onClick={() => setOpen(false)} />
          <div
            ref={panelRef}
            className="fixed z-[9999] bg-gray-900 border border-gray-700 rounded-xl shadow-2xl py-1 min-w-[170px] max-h-[80vh] overflow-y-auto"
            style={{
              left: pos?.left ?? rect.left,
              ...(pos ? (pos.top != null ? { top: pos.top } : { bottom: pos.bottom }) : { top: rect.bottom + 4 }),
              visibility: pos ? 'visible' : 'hidden',
            }}
          >
            {ALL_STATUSES.map(s => {
              const sc = STATUS_CONFIG[s]
              const isActive = s === row.status
              return (
                <button
                  key={s}
                  onClick={() => handleSelect(s)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left transition-colors ${isActive ? 'bg-gray-800/60' : 'hover:bg-gray-800'}`}
                >
                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${sc.text} bg-gray-900 border border-gray-700 min-w-[22px] text-center`}>
                    {STATUS_ABBREV[s]}
                  </span>
                  <span className={`${sc.text} flex-1`}>{sc.label}</span>
                  {isActive && (
                    <svg className="w-3.5 h-3.5 text-orange-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                    </svg>
                  )}
                </button>
              )
            })}
          </div>
        </>,
        document.body
      )}
    </>
  )
}

// Whether this load was already paid out, for phones/tablets (lg:hidden): a
// dispatcher sees his own commission, a driver his own pay, admins both
function PayoutTags({ pm, role }) {
  const isDrv = role === 'driver' || role === 'driver_lease'
  const isDisp = role === 'dispatcher'
  const tag = (paid, num, label) => paid
    ? <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-green-400 bg-green-900/20 border border-green-800/40 rounded-full px-1.5 py-px whitespace-nowrap">
        <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
        {label} #{num}
      </span>
    : <span className="text-[10px] text-gray-500 whitespace-nowrap">{label === 'Pagada' ? 'Sin pagar' : `${label} sin pagar`}</span>
  return (
    <div className="lg:hidden mt-1 flex flex-col items-end gap-0.5">
      {isDrv ? tag(pm?.drvPaid, pm?.drvNum, 'Pagada')
        : isDisp ? tag(pm?.dispPaid, pm?.dispNum, 'Pagada')
        : <>{tag(pm?.dispPaid, pm?.dispNum, 'Disp.')}{tag(pm?.drvPaid, pm?.drvNum, 'Cond.')}</>}
    </div>
  )
}

export default function OrdersView() {
  const navigate = useNavigate()
  const { session } = useAuth()
  const { isLight } = useTheme()
  const userRole = session?.user?.user_metadata?.role
  const isDriver = userRole === 'driver' || userRole === 'driver_lease'
  // A dispatcher without "ver todas las órdenes" only ever sees his own: no Dispatcher filter
  const onlyOwnOrders = userRole === 'dispatcher' && getPerCompanyMeta(session).permissions?.orders?.ver_todas_ordenes !== true
  const [orders, setOrders] = useState([])
  const [trucks, setTrucks] = useState([])
  const [brokers, setBrokers] = useState({})
  const [paymentMap, setPaymentMap] = useState({})
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [tab, setTab] = useState('all')
  const [search, setSearch] = useState('')
  const [showSearch, setShowSearch] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [filterTrucks, setFilterTrucks] = useState([])
  const [filterDispatchers, setFilterDispatchers] = useState([])
  const [filterBrokers, setFilterBrokers] = useState([])
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [authDispatchers, setAuthDispatchers] = useState([]) // [{email, name}]
  const [page, setPage] = useState(0)
  const [listKey, setListKey] = useState(0)
  const searchDebounceRef = useRef(null)
  const [drawerId, setDrawerId] = useState(null)
  const [drawerVisible, setDrawerVisible] = useState(false)
  const [tonuTarget, setTonuTarget] = useState(null)
  const [tonuPrice, setTonuPrice] = useState('150')
  const toast = useToast()

  useEffect(() => {
    // Last data first (instant), then a refresh in the background
    const cId = getActiveCompanyId()
    const cached = getOrdersCache(session, cId)
    if (cached?.data) {
      applyOrders(cached.data)
      setLoading(false)
    }
    if (!cached?.data || Date.now() - cached.ts > FRESH_MS) fetchData()
    // Auth users for dispatcher names (once per session), then the legacy
    // name -> email migration (once per session and company)
    loadDispatcherDirectory()
      .then(async dispatchers => {
        setAuthDispatchers(dispatchers)
        if (await migrateDispatcherNames(dispatchers, cId)) fetchData()
      })
      .catch(() => {})
  }, [])

  // Local edits (paid, status, TONU...) go into the cache too, so coming back
  // right away doesn't show the old values
  useEffect(() => {
    if (!loading) patchOrdersCache(session, getActiveCompanyId(), { orders })
  }, [orders, loading, session])
  useEffect(() => { setPage(0) }, [tab, search, filterTrucks, filterDispatchers, filterBrokers, filterDateFrom, filterDateTo])
  // Smooth list animation on tab/filter changes (immediate) or search (debounced).
  // Not on the first render: bumping listKey then remounted the list (and replayed its
  // entrance animation) right after it appeared, and again 300ms later from the search
  // timer, so the list seemed to load two or three times
  const listMountedRef = useRef(false)
  useEffect(() => { if (listMountedRef.current) setListKey(k => k + 1) }, [tab, filterTrucks, filterDispatchers, filterBrokers, filterDateFrom, filterDateTo])
  useEffect(() => {
    if (!listMountedRef.current) return
    clearTimeout(searchDebounceRef.current)
    searchDebounceRef.current = setTimeout(() => setListKey(k => k + 1), 300)
    return () => clearTimeout(searchDebounceRef.current)
  }, [search])
  useEffect(() => { listMountedRef.current = true }, [])

  const openDrawer = useCallback((id) => {
    setDrawerId(id)
    requestAnimationFrame(() => setDrawerVisible(true))
  }, [])

  // ── Saved order: slides into the list instead of the list jumping ──
  // Before new data lands, every visible row's position is noted; after it
  // renders, rows that moved glide from their old spot (FLIP) and the saved
  // order slides in with an orange glow.
  const rowRefs = useRef(new Map())
  const flipRef = useRef(null) // { tops: Map(id -> top), highlightId, isNew }
  const rowRef = id => el => { if (el) rowRefs.current.set(id, el); else rowRefs.current.delete(id) }

  async function handleSaved(savedId, { isNew, deleted } = {}) {
    closeDrawer()
    // Let the drawer slide out first, then bring the order in (or take it out)
    const [, data] = await Promise.all([
      new Promise(r => setTimeout(r, 320)),
      refreshOrders(session, getActiveCompanyId()).catch(() => null),
    ])
    if (!data) { fetchData(); return }
    const gone = deleted ? rowRefs.current.get(savedId) : null
    if (gone?.isConnected && !reducedMotion() && !document.hidden) {
      // Deleted: it fades out in its place first, then the gap closes. Never
      // waits more than that: a hidden tab keeps animations paused
      const fade = gone.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 280, easing: 'ease-out', fill: 'forwards' })
      await Promise.race([fade.finished.catch(() => {}), new Promise(r => setTimeout(r, 320))])
    }
    const tops = new Map()
    rowRefs.current.forEach((el, id) => { if (el.isConnected) tops.set(id, el.getBoundingClientRect().top) })
    flipRef.current = deleted
      ? { tops, deletedTop: gone?.isConnected ? tops.get(savedId) : null }
      : { tops, highlightId: savedId, isNew }
    applyOrders(data)
  }

  const closeDrawer = useCallback(() => {
    setDrawerVisible(false)
    setTimeout(() => setDrawerId(null), 300)
  }, [])

  function applyOrders(d) {
    setOrders(d.orders)
    setTrucks(d.trucks)
    setBrokers(d.brokers)
    setPaymentMap(d.paymentMap)
  }

  async function fetchData() {
    setRefreshing(true)
    try {
      applyOrders(await refreshOrders(session, getActiveCompanyId()))
    } catch (err) {
      toast.error(friendlyError(err.message))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  // Every write here that flips `paid` (or rewrites the rate, for TONU) moves the
  // truck's balance, so it goes through auditedBalanceWrite to land in Auditoria
  function orderAudit(order, extra) {
    return {
      action: 'update_order', entityType: 'order', entityId: order.id, entityName: order.order_number,
      truckId: order.truck_id, cycleId: order.cycle_id,
      extraInfo: { truck: truckMap[order.truck_id]?.name || null, rate: order.rate, dispatcher: order.dispatcher, ...extra },
    }
  }

  // Order just became paid: if it has unpaid lumpers, ask whether they were paid too
  function askLumpers(order) {
    askLumpersOnOrderPaid(session, toast, {
      orderId: order.id, orderNumber: order.order_number, truckId: order.truck_id, cycleId: order.cycle_id,
      truckName: truckMap[order.truck_id]?.name,
    })
  }

  async function handleTogglePaid(row) {
    const wasPaid = row.paid
    const newPaid = !wasPaid
    const newStatus = newPaid ? 'paid' : 'invoiced'
    const updates = { paid: newPaid, status: newStatus }
    setOrders(prev => prev.map(o => o.id === row.id ? { ...o, ...updates } : o))
    const { error } = await auditedBalanceWrite(session,
      orderAudit(row, { status: newStatus, changes: { paid: { from: !!wasPaid, to: newPaid }, status: { from: row.status, to: newStatus } } }),
      () => supabase.from('orders').update(updates).eq('id', row.id))
    if (error) {
      setOrders(prev => prev.map(o => o.id === row.id ? { ...o, paid: wasPaid, status: row.status } : o))
      return
    }
    if (newPaid) askLumpers(row)
  }

  async function handleStatusChange(orderId, newStatus) {
    if (newStatus === 'tonu') {
      setTonuTarget(orderId)
      setTonuPrice('150')
      return
    }
    const updates = { status: newStatus }
    if (newStatus === 'paid') updates.paid = true
    if (newStatus !== 'paid' && newStatus !== 'tonu') updates.paid = false
    const order = orders.find(o => o.id === orderId)
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, ...updates } : o))
    const write = () => supabase.from('orders').update(updates).eq('id', orderId)
    // Canceled/TONU loads don't move the truck: the next order's DH changes
    const runsChanged = order && ['canceled', 'tonu'].includes(order.status) !== ['canceled', 'tonu'].includes(newStatus)
    if (order && !!order.paid !== updates.paid) {
      await auditedBalanceWrite(session,
        orderAudit(order, { status: newStatus, changes: { paid: { from: !!order.paid, to: updates.paid }, status: { from: order.status, to: newStatus } } }),
        write)
    } else {
      await write()
    }
    if (order && updates.paid === true && !order.paid) askLumpers(order)
    // After the status is saved, so the recalculation sees it
    if (runsChanged && order.truck_id && order.pu_date) {
      refreshFollowingDeadheads({ truckId: order.truck_id, fromDate: order.pu_date, excludeOrderId: order.id, session })
    }
  }

  async function applyTonu() {
    if (!tonuTarget) return
    const price = Number(tonuPrice) || 150
    const updates = { status: 'tonu', rate: price, apply_discount: false, paid: true }
    const order = orders.find(o => o.id === tonuTarget)
    setOrders(prev => prev.map(o => o.id === tonuTarget ? { ...o, ...updates } : o))
    const write = () => supabase.from('orders').update(updates).eq('id', tonuTarget)
    if (order) {
      await auditedBalanceWrite(session, orderAudit(order, {
        rate: price, status: 'tonu',
        changes: { status: { from: order.status, to: 'tonu' }, rate: { from: order.rate, to: price }, paid: { from: !!order.paid, to: true }, apply_discount: { from: order.apply_discount !== false, to: false } },
      }), write)
    } else {
      await write()
    }
    toast.success(`TONU aplicado — ${fmt(price)}`)
    setTonuTarget(null)
  }

  const truckMap = {}
  trucks.forEach(t => { truckMap[t.id] = t })

  // Helper: resolve dispatcher display name (email → name, or raw value)
  function dispatcherName(val) {
    if (!val) return ''
    const found = authDispatchers.find(d => d.email === val)
    return found ? found.name : val
  }

  // Build dispatcher options for filter (from authDispatchers + any legacy name-based values)
  const dispatcherEmails = new Set(authDispatchers.map(d => d.email))
  const authNames = new Set(authDispatchers.map(d => d.name.toLowerCase()))
  const legacyDispatchers = [...new Set(
    orders.map(o => o.dispatcher).filter(d => {
      if (!d) return false
      if (dispatcherEmails.has(d)) return false // ya está como auth user (email)
      if (!d.includes('@') && authNames.has(d.toLowerCase())) return false // nombre coincide con auth user
      return true
    })
  )].sort()
  const dispatcherOptions = [
    // Super admins don't dispatch: they are not offered as a filter
    ...authDispatchers.filter(d => d.role !== 'super_admin').map(d => ({ value: d.email, label: d.name })),
    ...legacyDispatchers.map(d => ({ value: d, label: d })),
  ]
  const brokerList = Object.values(brokers).sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  const hasActiveFilters = filterTrucks.length || filterDispatchers.length || filterBrokers.length || filterDateFrom || filterDateTo

  function clearFilters() {
    setFilterTrucks([])
    setFilterDispatchers([])
    setFilterBrokers([])
    setFilterDateFrom('')
    setFilterDateTo('')
  }

  // Base filtered (for donut/counts) — applies all non-status filters so panel is reactive
  let baseFiltered = orders
  if (filterTrucks.length) baseFiltered = baseFiltered.filter(o => filterTrucks.includes(o.truck_id))
  if (filterDispatchers.length) baseFiltered = baseFiltered.filter(o => filterDispatchers.includes(o.dispatcher))
  if (filterBrokers.length) baseFiltered = baseFiltered.filter(o => filterBrokers.includes(o.broker_id))
  if (filterDateFrom) baseFiltered = baseFiltered.filter(o => (o.pu_date || '') >= filterDateFrom)
  if (filterDateTo) baseFiltered = baseFiltered.filter(o => (o.pu_date || '') <= filterDateTo)

  // Counts per status (from base filtered so donut/list react to filters)
  const counts = { all: baseFiltered.length }
  ALL_STATUSES.forEach(s => { counts[s] = baseFiltered.filter(o => o.status === s).length })

  // Filter by tab
  let filtered = tab === 'all' ? orders : orders.filter(o => o.status === tab)

  // Advanced filters
  if (filterTrucks.length) filtered = filtered.filter(o => filterTrucks.includes(o.truck_id))
  if (filterDispatchers.length) filtered = filtered.filter(o => filterDispatchers.includes(o.dispatcher))
  if (filterBrokers.length) filtered = filtered.filter(o => filterBrokers.includes(o.broker_id))
  if (filterDateFrom) filtered = filtered.filter(o => (o.pu_date || '') >= filterDateFrom)
  if (filterDateTo) filtered = filtered.filter(o => (o.pu_date || '') <= filterDateTo)

  // Search
  const q = search.trim().toLowerCase()
  const matchesText = (o, text) => {
    const truck = truckMap[o.truck_id]
    return (
      String(o.order_number || '').toLowerCase().includes(text) ||
      (o.pu_city || '').toLowerCase().includes(text) ||
      (o.do_city || '').toLowerCase().includes(text) ||
      (o.ref_number || '').toLowerCase().includes(text) ||
      (truck?.name || '').toLowerCase().includes(text) ||
      (truck?.number || '').toLowerCase().includes(text) ||
      (brokers[o.broker_id]?.name || '').toLowerCase().includes(text)
    )
  }
  // Several order/reference numbers at once: "123, 456" or "123 | 456".
  // Each code is matched against order # and ref # only — cities carry commas
  // ("MIAMI, FL"), so splitting the free-text search would turn "fl" into a
  // term matching every Florida load. The whole text still matches as before.
  const searchCodes = q ? [...new Set(q.split(/[,|]/).map(t => t.trim()).filter(Boolean))] : []
  const multiCode = searchCodes.length > 1
  // "123, " while typing the next code is still a single-code search
  const searchText = searchCodes.length === 1 ? searchCodes[0] : q
  const matchesCode = (o, code) =>
    String(o.order_number || '').toLowerCase().includes(code) ||
    (o.ref_number || '').toLowerCase().includes(code)
  if (searchText) {
    filtered = filtered.filter(o => matchesText(o, searchText) || (multiCode && searchCodes.some(code => matchesCode(o, code))))
  }
  const codesFound = multiCode ? searchCodes.filter(code => filtered.some(o => matchesCode(o, code))) : []
  // Only a code search if some code is actually an order/ref # — "Miami, FL" is a city
  const codesNotFound = codesFound.length > 0 ? searchCodes.filter(code => !codesFound.includes(code)) : []

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE)
  const visible = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  // Runs the FLIP noted by handleSaved once the new list is on screen
  useLayoutEffect(() => {
    const flip = flipRef.current
    if (!flip) return
    if ('deletedTop' in flip) {
      // Deleted: the rows below slide up into its place; one that comes in
      // from the next page fades in at the bottom. Rows above stay still.
      flipRef.current = null
      if (flip.deletedTop == null || reducedMotion()) return
      rowRefs.current.forEach((el, id) => {
        const before = flip.tops.get(id)
        if (before == null) { el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 450, easing: 'ease-out' }); return }
        if (before <= flip.deletedTop) return
        const dy = before - el.getBoundingClientRect().top
        if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 450, easing: 'cubic-bezier(.25,.8,.25,1)' })
      })
      return
    }
    const target = rowRefs.current.get(flip.highlightId)
    if (!target) {
      // Saved order on another page of this list: go there, animate it then
      const idx = filtered.findIndex(o => o.id === flip.highlightId)
      if (idx >= 0 && Math.floor(idx / PAGE_SIZE) !== page) {
        flipRef.current = { ...flip, tops: new Map() }
        setPage(Math.floor(idx / PAGE_SIZE))
      } else {
        flipRef.current = null // not in this tab/filter: the toast already said it
      }
      return
    }
    flipRef.current = null
    if (reducedMotion()) return
    // Only the rows below the saved order move: down (or up) to their new
    // place. Nothing else moves — no page scroll, rows above stay still.
    const ease = 'cubic-bezier(.25,.8,.25,1)'
    let below = false
    for (const el of target.parentElement.children) {
      if (el === target) { below = true; continue }
      if (!below) continue
      const id = [...rowRefs.current].find(([, r]) => r === el)?.[0]
      const before = id && flip.tops.get(id)
      if (before == null) continue
      const dy = before - el.getBoundingClientRect().top
      if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 450, easing: ease })
    }
    // The saved order fades in in its place (new) or just glows (edited)
    const glow = 'rgba(234, 88, 12, 0.22)'
    const clear = 'rgba(234, 88, 12, 0)'
    target.animate(flip.isNew
      ? [{ opacity: 0, backgroundColor: glow }, { opacity: 1, backgroundColor: glow, offset: 0.25 }, { opacity: 1, backgroundColor: clear }]
      : [{ backgroundColor: glow }, { backgroundColor: clear }],
      { duration: 1600, easing: 'ease-out' })
  }, [orders, page, filtered])

  const activeFilterCount = [filterTrucks.length, filterDispatchers.length, filterBrokers.length, filterDateFrom || filterDateTo].filter(Boolean).length

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-8 bg-gray-800 rounded w-48 animate-pulse" />
        <div className="h-64 bg-gray-800 rounded animate-pulse" />
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            Ordenes / Cargas
            <InfoTip id="orders.page" />
            {refreshing && !loading && <span title="Actualizando" className="w-3.5 h-3.5 border-2 border-gray-600 border-t-orange-500 rounded-full animate-spin" />}
          </h1>
          <p className="text-sm text-gray-500 mt-1">{orders.length} ordenes totales</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        {!isDriver && (
          <button
            onClick={() => openDrawer('new')}
            className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-medium hover:bg-orange-500 transition-colors inline-flex items-center gap-2 w-fit"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            Nueva Orden
          </button>
        )}
        </div>
      </div>

      {/* Filtros */}
      <div className="bg-gray-900/60 border border-gray-800/60 rounded-xl px-3 py-2">
        <div className="flex flex-col sm:flex-row sm:flex-wrap gap-2 sm:items-center">
          {/* Búsqueda — ancho completo en mobile, con el botón Filtros al lado */}
          <div className="flex gap-2 w-full sm:w-[260px]">
          <div className="relative flex-1 min-w-0">
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
            </svg>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar orden, ciudad, broker... (varias: 123, 456 o 123 | 456)"
              title="Para buscar varias ordenes a la vez, separa los numeros de orden o referencia con coma (,) o barra (|)"
              className={`w-full bg-gray-800 border border-gray-700 rounded-lg pl-8 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 ${codesFound.length > 0 ? 'pr-12' : 'pr-3'}`}
            />
            {/* Multi-code count lives inside the box so it never shifts the row */}
            {codesFound.length > 0 && (
              <span
                title={`${codesFound.length} de ${searchCodes.length} encontrados`}
                className={`absolute right-2 top-1/2 -translate-y-1/2 px-1.5 py-0.5 rounded text-[10px] font-semibold tabular-nums pointer-events-none ${
                  codesNotFound.length > 0 ? 'bg-yellow-500/15 text-yellow-400' : 'bg-gray-700/60 text-gray-400'
                }`}
              >
                {codesFound.length}/{searchCodes.length}
              </span>
            )}
          </div>
          {/* Phones: the filters are folded behind this button (desktop always shows them) */}
          <button
            type="button"
            onClick={() => setShowFilters(v => !v)}
            aria-expanded={showFilters}
            className={`sm:hidden shrink-0 inline-flex items-center gap-1.5 px-3 rounded-lg border text-xs font-medium transition-colors ${
              showFilters || activeFilterCount ? 'border-orange-600/50 text-orange-300 bg-orange-600/10' : 'border-gray-700 text-gray-400'
            }`}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 0 1-.659 1.591l-5.432 5.432a2.25 2.25 0 0 0-.659 1.591v2.927a2.25 2.25 0 0 1-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 0 0-.659-1.591L3.659 7.409A2.25 2.25 0 0 1 3 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0 1 12 3Z" /></svg>
            Filtros
            {activeFilterCount > 0 && <span className="min-w-4 h-4 px-1 rounded-full bg-orange-600 text-white text-[10px] leading-4 text-center">{activeFilterCount}</span>}
          </button>
          </div>
          {/* Selects — grid 2 col en mobile (solo con Filtros abierto), inline en desktop.
              Phones: unfolds by animating grid rows 0fr -> 1fr; desktop: the wrappers are
              display:contents so the selects stay inline in the filter row */}
          <div className={`grid sm:contents transition-[grid-template-rows,opacity,margin] duration-300 ease-out ${showFilters ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0 -mt-2 sm:mt-0'}`}>
          <div className="min-h-0 overflow-hidden sm:contents">
          <div className="grid grid-cols-2 gap-2 w-full sm:contents">
            <div className="sm:w-[120px]">
              <MultiSelect value={filterTrucks} onChange={setFilterTrucks} placeholder="Truck" options={trucks.map(t => ({ value: t.id, label: `${t.number} - ${t.name}` }))} />
            </div>
            {!onlyOwnOrders && (
              <div className="sm:w-[120px]">
                <MultiSelect value={filterDispatchers} onChange={setFilterDispatchers} placeholder="Dispatcher" options={dispatcherOptions} />
              </div>
            )}
            <div className="sm:w-[120px]">
              <MultiSelect value={filterBrokers} onChange={setFilterBrokers} placeholder="Broker" options={brokerList.map(b => ({ value: b.id, label: b.name }))} />
            </div>
            {/* Phones: alone on its row when there's no Dispatcher filter */}
            <div className={`sm:w-[180px] ${onlyOwnOrders ? 'col-span-2' : ''}`}>
              <DateRangePicker dateFrom={filterDateFrom} dateTo={filterDateTo} onChange={({ from, to }) => { setFilterDateFrom(from); setFilterDateTo(to) }} />
            </div>
          </div>
          </div>
          </div>
          {hasActiveFilters && (
            <button onClick={clearFilters} className="text-xs text-red-400 hover:text-red-300 hover:bg-red-600/10 rounded-lg transition-colors px-2.5 py-1 w-full sm:w-auto text-center">Limpiar filtros</button>
          )}
        </div>
        {codesNotFound.length > 0 && (
          <p className="mt-2 pt-2 border-t border-gray-800/60 text-[11px] text-yellow-500/90 break-words">
            Sin resultados: {codesNotFound.join(', ')}
          </p>
        )}
      </div>

      {/* Layout: tabla + panel lateral derecho de estados */}
      <div className="flex gap-4 items-start min-h-0">
        {/* Tabla principal */}
        <div className="flex-1 min-w-0">
          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs text-gray-500 mb-2">
              <span>{filtered.length} resultado{filtered.length !== 1 ? 's' : ''}</span>
              <div className="flex gap-1">
                <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0} className="px-2 py-1 bg-gray-800 rounded hover:bg-gray-700 disabled:opacity-30 transition-colors">‹</button>
                <span className="px-2 py-1 text-gray-400">{page + 1} / {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} disabled={page >= totalPages - 1} className="px-2 py-1 bg-gray-800 rounded hover:bg-gray-700 disabled:opacity-30 transition-colors">›</button>
              </div>
            </div>
          )}

          <div key={listKey} className="overflow-x-auto animate-tab-in">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-400 font-semibold border-b border-gray-800 uppercase tracking-wide">
                  <th className="pb-2 pr-3"><span className="inline-flex items-center gap-0.5">St.<InfoTip id="orders.status" size={12} /></span></th>
                  <th className="pb-2 pr-3">Orden #</th>
                  <th className="pb-2 pr-3">Truck</th>
                  <th className="pb-2 pr-3 hidden sm:table-cell">Dispatcher</th>
                  <th className="pb-2 pr-3 hidden sm:table-cell">Origen</th>
                  <th className="pb-2 pr-3">Destino</th>
                  <th className="pb-2 pr-3 text-right hidden sm:table-cell">Miles / DH</th>
                  <th className="pb-2 pr-3 text-right">Rate</th>
                  <th className="pb-2 pr-3 text-center hidden lg:table-cell"><span className="inline-flex items-center gap-0.5">Pago Disp.<InfoTip id="orders.payments" size={12} /></span></th>
                  <th className="pb-2 pr-3 text-center hidden lg:table-cell">Pago Cond.</th>
                  <th className="pb-2 w-8"></th>
                </tr>
              </thead>
              <tbody>
                {visible.map(row => {
                  const st = STATUS_CONFIG[row.status] || STATUS_CONFIG.booked
                  const truck = truckMap[row.truck_id]
                  const rowBorder = {
                    booked: 'border-l-blue-500', assigned: 'border-l-yellow-500', in_transit: 'border-l-orange-500',
                    delivered: 'border-l-cyan-500', invoiced: 'border-l-emerald-500', paid: 'border-l-violet-500',
                    tonu: 'border-l-red-500', canceled: 'border-l-gray-600',
                  }[row.status] || 'border-l-gray-700'
                  const rowBg = {
                    booked: 'bg-blue-600/10', assigned: 'bg-yellow-600/10', in_transit: 'bg-orange-600/10',
                    delivered: 'bg-cyan-600/10', invoiced: 'bg-emerald-600/10', paid: 'bg-violet-600/10',
                    tonu: 'bg-red-600/10', canceled: 'bg-gray-600/5',
                  }[row.status] || ''
                  const canOpen = !isDriver
                  return (
                    <tr key={row.id} ref={rowRef(row.id)} className={`border-b border-gray-800/60 border-l-2 ${rowBorder} ${rowBg} ${canOpen ? 'hover:bg-gray-800/30 group' : ''} transition-colors`}>
                      <td className="py-2 sm:py-3.5 pr-3 pl-2" onClick={(e) => e.stopPropagation()}>
                        <StatusSelect row={row} onChange={handleStatusChange} disabled={isDriver} />
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        <div className="font-semibold text-white text-xs sm:text-sm">{row.order_number}</div>
                        {brokers[row.broker_id] && (
                          <div className="text-[10px] text-gray-500 truncate max-w-[120px]">{brokers[row.broker_id].name}</div>
                        )}
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        {truck ? <span className="text-xs sm:text-sm bg-gray-800 text-gray-200 font-medium px-1.5 sm:px-2 py-0.5 rounded">{truck.number}</span> : '-'}
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 hidden sm:table-cell ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        {row.dispatcher ? <span className="text-xs text-gray-300 font-medium">{dispatcherName(row.dispatcher)}</span> : <span className="text-gray-700">—</span>}
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 hidden sm:table-cell ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        <div className="text-gray-200 text-sm font-medium">{row.pu_city || '-'}</div>
                        <div className="text-[10px] text-gray-500">{row.pu_date}</div>
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        <div className="text-gray-200 text-xs sm:text-sm font-medium">{row.do_city || '-'}</div>
                        <div className="text-[10px] text-gray-500">{row.do_date}</div>
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 text-right hidden sm:table-cell ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        <div className="text-gray-300 text-sm font-medium">{Number(row.miles || 0).toLocaleString()}</div>
                        {Number(row.dead_miles || 0) > 0 && (
                          <div className="text-[10px] text-orange-400">{Number(row.dead_miles).toLocaleString()} DH</div>
                        )}
                      </td>
                      <td className={`py-2 sm:py-3.5 pr-3 text-right ${canOpen ? 'cursor-pointer' : ''}`} onClick={canOpen ? () => openDrawer(row.id) : undefined}>
                        <span className="text-green-400 font-semibold text-xs sm:text-sm">{fmt(row.rate || 0)}</span>
                        {Number(row.rate) > 0 && (Number(row.miles || 0) + Number(row.dead_miles || 0)) > 0 && (
                          <div className="text-[10px] text-gray-500">${(Number(row.rate) / (Number(row.miles || 0) + Number(row.dead_miles || 0))).toFixed(2)}/mi</div>
                        )}
                        {/* Phone/tablet: the Pago Disp./Pago Cond. columns are hidden, so say it here */}
                        <PayoutTags pm={paymentMap[row.id]} role={userRole} />
                      </td>
                      <td className="py-2 sm:py-3.5 pr-3 text-center hidden lg:table-cell" onClick={e => e.stopPropagation()}>
                        {(() => {
                          const pm = paymentMap[row.id]
                          if (!pm?.dispPaid) return <span className="text-[10px] text-gray-700">—</span>
                          return (
                            <button
                              type="button"
                              onClick={() => navigate('/pagos/dispatchers', { state: { dispatcherEmail: row.dispatcher, paymentNumber: pm.dispNum, orderId: row.id } })}
                              className="inline-flex items-center gap-1 text-[10px] font-medium text-green-400 bg-green-900/20 border border-green-800/30 rounded-full px-2 py-0.5 hover:bg-green-900/40 transition-colors cursor-pointer"
                            >
                              <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
                              #{pm.dispNum}
                            </button>
                          )
                        })()}
                      </td>
                      <td className="py-2 sm:py-3.5 pr-3 text-center hidden lg:table-cell" onClick={e => e.stopPropagation()}>
                        {(() => {
                          const pm = paymentMap[row.id]
                          if (!pm?.drvPaid) return <span className="text-[10px] text-gray-700">—</span>
                          return (
                            <button
                              type="button"
                              onClick={() => navigate('/pagos/conductores', { state: { driverId: row.driver_id, paymentNumber: pm.drvNum, orderId: row.id } })}
                              className="inline-flex items-center gap-1 text-[10px] font-medium text-violet-400 bg-violet-900/20 border border-violet-800/30 rounded-full px-2 py-0.5 hover:bg-violet-900/40 transition-colors cursor-pointer"
                            >
                              <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
                              #{pm.drvNum}
                            </button>
                          )
                        })()}
                      </td>
                      <td className="py-2 sm:py-3.5">
                        {canOpen && (
                          <button onClick={() => openDrawer(row.id)} className="text-gray-600 hover:text-orange-400 transition-colors opacity-0 group-hover:opacity-100">
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                            </svg>
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {visible.length === 0 && (
                  <tr><td colSpan={11} className="py-12 text-center text-gray-600">{q ? 'Sin resultados para la busqueda' : 'Sin ordenes'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Panel lateral derecho — donut + filtros (oculto en móvil) */}
        <div className="hidden lg:flex lg:flex-col w-64 shrink-0 sticky top-4 max-h-[calc(100vh-5rem)] overflow-y-auto">
          <div className="bg-gray-900/60 border border-gray-800/60 rounded-xl p-3">
            {/* Todas */}
            <button
              onClick={() => setTab('all')}
              className={`w-full flex items-center justify-between px-2 py-1.5 rounded-lg text-xs font-medium mb-2 transition-colors ${tab === 'all' ? 'bg-orange-600/20 text-orange-400' : 'text-gray-400 hover:bg-gray-800/60'}`}
            >
              <span>Todas las ordenes</span>
              <span className="font-bold tabular-nums"><AnimatedNum value={baseFiltered.length} /></span>
            </button>

            {/* Donut + status list */}
            <div className="flex items-center gap-2">
              {/* SVG Donut */}
              <div className="relative shrink-0">
                <svg width="92" height="92" viewBox="0 0 80 80">
                  <circle cx="40" cy="40" r="28" fill="none" stroke="#1f2937" strokeWidth="9" />
                  {(() => {
                    const r2 = 28
                    const circ2 = 2 * Math.PI * r2
                    const DONUT_COLORS = {
                      booked: '#3b82f6', assigned: '#eab308', in_transit: '#f97316',
                      delivered: '#06b6d4', invoiced: '#10b981', paid: '#8b5cf6',
                      tonu: '#ef4444', canceled: '#6b7280',
                    }
                    let cum = 0
                    return ALL_STATUSES.map(s => {
                      const cnt = counts[s] || 0
                      if (!cnt || !orders.length) return null
                      const dashLen = (cnt / orders.length) * circ2
                      const dashOffset = -cum
                      cum += dashLen
                      return (
                        <circle
                          key={s}
                          cx="40" cy="40" r={r2}
                          fill="none"
                          stroke={DONUT_COLORS[s]}
                          strokeWidth="9"
                          strokeDasharray={`${dashLen} ${circ2}`}
                          strokeDashoffset={dashOffset}
                          transform="rotate(-90 40 40)"
                          className="cursor-pointer hover:opacity-70 transition-opacity"
                          style={{ transition: 'stroke-dasharray 0.5s ease, stroke-dashoffset 0.5s ease, opacity 0.2s' }}
                          onClick={() => setTab(s)}
                        />
                      )
                    })
                  })()}
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                  <span className="text-base font-bold text-white tabular-nums"><AnimatedNum value={baseFiltered.length} /></span>
                  <span className="text-[9px] text-gray-500 leading-tight">Total</span>
                </div>
              </div>

              {/* Status list */}
              <div className="flex-1 space-y-px min-w-0">
                {ALL_STATUSES.map(s => {
                  const sc = STATUS_CONFIG[s]
                  const count = counts[s] || 0
                  const isActive = tab === s
                  const borderColor = {
                    booked: 'border-blue-500', assigned: 'border-yellow-500', in_transit: 'border-orange-500',
                    delivered: 'border-cyan-500', invoiced: 'border-emerald-500', paid: 'border-violet-500',
                    tonu: 'border-red-500', canceled: 'border-gray-500',
                  }[s]
                  return (
                    <button
                      key={s}
                      onClick={() => setTab(s)}
                      className={`w-full flex items-center gap-1.5 pl-2 pr-1 py-1 rounded text-left transition-colors border-l-2 ${borderColor} ${isActive ? 'bg-gray-800/80' : 'hover:bg-gray-800/40'}`}
                    >
                      <span className={`text-[10px] truncate flex-1 ${isActive ? 'text-white font-semibold' : sc.text}`}>{sc.label}</span>
                      <span className={`text-[10px] font-bold tabular-nums shrink-0 ${count > 0 ? (isActive ? 'text-white' : 'text-gray-400') : 'text-gray-700'}`}>{count > 0 ? <AnimatedNum value={count} /> : '–'}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Brokers / Customers treemap */}
          {(() => {
            // Copies of the same broker (same name, or TQL = Total Quality Logistics) count as one
            const sorted = groupBrokerOrders(baseFiltered, brokers).slice(0, 6).map(g => ({ ...g, id: g.key }))
            if (!sorted.length) return null
            const total = sorted.reduce((s, b) => s + b.count, 0)
            const TILE_COLORS = ['#1e3a8a', '#1e40af', '#1d4ed8', '#2563eb', '#3b82f6', '#60a5fa']
            const [first, ...rest] = sorted
            const leftPct = Math.max(42, Math.min(62, Math.round((first.count / total) * 100)))
            // Click = show only that broker's orders; click it again = all brokers
            // A group filters by all its copies
            const isPicked = g => filterBrokers.length === g.ids.length && g.ids.every(id => filterBrokers.includes(id))
            const pickBroker = g => setFilterBrokers(isPicked(g) ? [] : g.ids)
            const tileRing = g => isPicked(g) ? 'ring-2 ring-orange-400 ring-offset-1 ring-offset-gray-900' : ''
            return (
              <div className="bg-gray-900/60 border border-gray-800/60 rounded-xl p-3 mt-2">
                <div className="flex items-center justify-between mb-2">
                  <p className="text-[10px] text-gray-500 uppercase tracking-widest font-semibold">Brokers / Customers</p>
                  {filterBrokers.length > 0 && (
                    <button type="button" onClick={() => setFilterBrokers([])} className="text-[10px] text-orange-400 hover:text-orange-300">Ver todos</button>
                  )}
                </div>
                {/* Treemap tiles */}
                <div className="flex gap-1 h-28 mb-2">
                  <button
                    type="button"
                    onClick={() => pickBroker(first)}
                    title={`${first.name} — ${isPicked(first) ? 'quitar filtro' : 'ver solo sus órdenes'}`}
                    className={`rounded-lg flex items-center justify-center p-1.5 text-center shrink-0 transition hover:brightness-125 active:scale-[0.97] ${tileRing(first)}`}
                    style={{ width: `${leftPct}%`, background: TILE_COLORS[0] }}
                  >
                    <span className="text-white text-[9px] font-bold leading-tight">{first.name.length > 20 ? first.name.slice(0, 18) + '…' : first.name}</span>
                  </button>
                  <div className="flex flex-col gap-1 flex-1">
                    {rest.slice(0, 4).map((b, i) => (
                      <button
                        type="button"
                        key={b.id}
                        onClick={() => pickBroker(b)}
                        title={`${b.name} — ${isPicked(b) ? 'quitar filtro' : 'ver solo sus órdenes'}`}
                        className={`rounded-lg flex items-center justify-center p-1 flex-1 text-center overflow-hidden transition hover:brightness-125 active:scale-[0.97] ${tileRing(b)}`}
                        style={{ background: TILE_COLORS[i + 1] }}
                      >
                        <span className="text-white text-[8px] font-semibold leading-tight">{b.name.length > 12 ? b.name.slice(0, 11) + '…' : b.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {/* List with counts */}
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  {sorted.map((b, i) => (
                    <button
                      type="button"
                      key={b.id}
                      onClick={() => pickBroker(b)}
                      title={`${b.name} — ${isPicked(b) ? 'quitar filtro' : 'ver solo sus órdenes'}`}
                      className={`flex items-center gap-1.5 min-w-0 rounded px-0.5 -mx-0.5 text-left transition-colors ${isPicked(b) ? 'bg-orange-500/15' : 'hover:bg-gray-800/60'}`}
                    >
                      <div className="w-2 h-2 rounded-sm shrink-0" style={{ background: TILE_COLORS[i] || TILE_COLORS[5] }} />
                      <span className={`text-[9px] truncate flex-1 ${isPicked(b) ? 'text-orange-300' : 'text-gray-500'}`}>{b.name.length > 9 ? b.name.slice(0, 8) + '…' : b.name}</span>
                      <span className="text-[9px] font-bold text-gray-300 tabular-nums shrink-0">{b.count}</span>
                    </button>
                  ))}
                </div>
              </div>
            )
          })()}

          {/* Totals — integrado al final del panel */}
          {filtered.length > 0 && (
            <div className="bg-gray-900/60 border border-gray-800/60 rounded-xl p-3 mt-2">
              <p className="text-[10px] text-gray-500 uppercase tracking-widest font-semibold mb-2">Resumen</p>
              {(() => {
                const tMiles = Math.round(filtered.reduce((s, r) => s + (Number(r.miles) || 0), 0))
                const tDH = Math.round(filtered.reduce((s, r) => s + (Number(r.dead_miles) || 0), 0))
                const tRate = filtered.reduce((s, r) => s + (Number(r.rate) || 0), 0)
                // Lo que entra de verdad: cada orden con su propio descuento (mismo fallback que el balance del camion)
                const tNet = filtered.reduce((s, r) => s + orderNet(r, Number(truckMap[r.truck_id]?.discount_percent) || 13), 0)
                const tMi = tMiles + tDH
                const rpm = tMi > 0 ? (tRate / tMi) : 0
                return (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-gray-500">Miles</span>
                      <span className="text-[11px] font-bold text-gray-200 tabular-nums"><AnimatedNum value={tMiles} /></span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-gray-500">DH</span>
                      <span className="text-[11px] font-bold text-orange-400 tabular-nums"><AnimatedNum value={tDH} /></span>
                    </div>
                    <div className="h-px bg-gray-800" />
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-gray-500">Revenue</span>
                      <span className="text-[12px] font-bold text-green-400 tabular-nums"><AnimatedNum value={tRate} fmt={fmt} /></span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-gray-500">Total real</span>
                      <span className="text-[12px] font-bold text-emerald-300 tabular-nums"><AnimatedNum value={tNet} fmt={fmt} /></span>
                    </div>
                    {rpm > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-gray-500">RPM</span>
                        <span className="text-[11px] font-bold text-cyan-400 tabular-nums"><AnimatedNum value={rpm} decimals={2} prefix="$" /></span>
                      </div>
                    )}
                  </div>
                )
              })()}
            </div>
          )}
        </div>
      </div>

      {/* Order Detail Drawer */}
      {drawerId && (
        <div className="fixed inset-0 z-50 flex justify-end">
          {/* Backdrop */}
          <div
            className={`absolute inset-0 transition-opacity duration-300 ${drawerVisible ? 'opacity-100' : 'opacity-0'}`}
            onClick={closeDrawer}
          />
          {/* Panel */}
          <div
            className={`relative w-full max-w-4xl bg-gray-950 border-l border-gray-800 shadow-2xl overflow-y-auto transform transition-transform duration-300 ease-out safe-top safe-bottom ${
              drawerVisible ? 'translate-x-0' : 'translate-x-full'
            }`}
          >
            <div className="p-4 sm:p-6">
              <OrderDetail
                key={drawerId}
                orderId={drawerId}
                onClose={closeDrawer}
                onSaved={handleSaved}
              />
            </div>
          </div>
        </div>
      )}

      {/* TONU price modal */}
      {tonuTarget && (
        <div className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4">
          <div className="bg-gray-900 border border-gray-700 rounded-xl p-5 w-full max-w-sm space-y-4">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded-full bg-red-500" />
              <h3 className="text-sm font-semibold text-white">TONU — Truck Order Not Used</h3>
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Cargo TONU (USD)</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">$</span>
                <input
                  type="number"
                  step="0.01"
                  value={tonuPrice}
                  onChange={e => setTonuPrice(e.target.value)}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg pl-7 pr-3 py-2.5 text-gray-100 text-lg font-semibold focus:outline-none focus:border-red-500"
                  autoFocus
                />
              </div>
              <p className="text-[10px] text-gray-600 mt-1">Por defecto $150.00 — modifica si es diferente</p>
            </div>
            <div className="flex gap-2 justify-end pt-1">
              <button onClick={() => setTonuTarget(null)} className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors">Cancelar</button>
              <button onClick={applyTonu} className="px-4 py-2 bg-red-600 text-white text-sm rounded-lg font-medium hover:bg-red-500 transition-colors">Aplicar TONU</button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile stats — floating pill above bottom nav */}
      {filtered.length > 0 && (
        <MobileStatsBar
          orders={filtered}
          isLight={isLight}
          bottomOffset={isSuperAdmin(session) || canAccess(session, 'dashboard') ? 88 : 66}
        />
      )}
    </div>
  )
}

// Phone-only totals pill (Rate / Millas / DH / RPM). It used to sit fixed over
// the list and always covered the last order. Now: it shows while scrolling and
// hides shortly after the list stops; a tap pins it; a tap anywhere else hides
// it. While hidden, a small "Totales" chip brings it back without scrolling.
const STATS_IDLE_MS = 1600

function MobileStatsBar({ orders, isLight, bottomOffset }) {
  const [mode, setMode] = useState('peek') // 'hidden' | 'peek' (showing while scrolling) | 'pinned'
  const barRef = useRef(null)
  const idleTimer = useRef(null)
  const modeRef = useRef(mode)
  useEffect(() => { modeRef.current = mode }, [mode])

  // Shown for a moment on load, then out of the way
  useEffect(() => {
    idleTimer.current = setTimeout(() => setMode(m => (m === 'peek' ? 'hidden' : m)), 2500)
    return () => clearTimeout(idleTimer.current)
  }, [])

  // Scrolling the page shows it; it hides again once the list stops
  useEffect(() => {
    const scroller = document.querySelector('main.main-scroll') || window
    function onScroll() {
      if (modeRef.current === 'pinned') return
      setMode('peek')
      clearTimeout(idleTimer.current)
      idleTimer.current = setTimeout(() => setMode(m => (m === 'peek' ? 'hidden' : m)), STATS_IDLE_MS)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [])

  // Pinned: any tap outside the pill hides it
  useEffect(() => {
    if (mode !== 'pinned') return
    function onDown(e) {
      if (barRef.current?.contains(e.target)) return
      setMode('hidden')
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [mode])

  function pin() {
    clearTimeout(idleTimer.current)
    setMode('pinned')
  }

  const totalRate = orders.reduce((s, o) => s + (Number(o.rate) || 0), 0)
  const totalMiles = orders.reduce((s, o) => s + (Number(o.miles) || 0), 0)
  const totalDH = orders.reduce((s, o) => s + (Number(o.dead_miles) || 0), 0)
  const totalMilesAll = totalMiles + totalDH
  const rpm = totalMilesAll > 0 ? totalRate / totalMilesAll : 0
  const visible = mode !== 'hidden'
  // Above the bottom nav, which grows by the iPhone home-indicator inset
  const bottom = `calc(${bottomOffset}px + env(safe-area-inset-bottom, 0px))`
  const surface = {
    background: 'color-mix(in srgb, var(--color-gray-900) 94%, transparent)',
    backdropFilter: 'blur(20px)',
    boxShadow: isLight ? '0 8px 32px rgba(0,0,0,0.12)' : '0 8px 32px rgba(0,0,0,0.5)',
  }

  return (
    <>
      <div
        ref={barRef}
        onClick={pin}
        aria-hidden={!visible}
        className={`sm:hidden fixed left-4 right-4 z-40 rounded-2xl border px-4 py-3 transition-all duration-300 ease-out ${
          mode === 'pinned' ? 'border-orange-500/40' : 'border-gray-700/60'
        } ${visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4 pointer-events-none'}`}
        style={{ ...surface, bottom }}
      >
        {mode === 'pinned' && <span className="absolute top-1.5 right-2.5 w-1.5 h-1.5 rounded-full bg-orange-500" title="Fija · toca fuera para ocultar" />}
        <div className="grid grid-cols-4 gap-2">
          <div className="flex flex-col items-center">
            <span className="text-[9px] text-gray-500 uppercase tracking-widest mb-1">Rate</span>
            <span className="text-sm font-bold text-green-400">${Math.round(totalRate).toLocaleString()}</span>
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[9px] text-gray-500 uppercase tracking-widest mb-1">Millas</span>
            <span className="text-sm font-bold text-blue-400">{Math.round(totalMiles).toLocaleString()}</span>
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[9px] text-gray-500 uppercase tracking-widest mb-1">DH</span>
            <span className="text-sm font-bold text-orange-400">{Math.round(totalDH).toLocaleString()}</span>
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[9px] text-gray-500 uppercase tracking-widest mb-1">RPM</span>
            <span className="text-sm font-bold text-cyan-400">${rpm.toFixed(2)}</span>
          </div>
        </div>
      </div>

      {/* Hidden: small chip to bring the totals back (and keep them) */}
      <button
        type="button"
        onClick={pin}
        aria-label="Mostrar totales"
        className={`sm:hidden fixed right-4 z-40 rounded-full border border-gray-700/60 px-3 py-1.5 text-[11px] font-medium text-gray-300 transition-all duration-300 ${
          visible ? 'opacity-0 translate-y-2 pointer-events-none' : 'opacity-100 translate-y-0'
        }`}
        style={{ ...surface, bottom }}
      >
        Totales
      </button>
    </>
  )
}
