import { useState, useEffect, useRef, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { getActiveCompanyId } from '../lib/company'
import { getPerCompanyMeta } from '../lib/permissions'
import { STATUS_CONFIG, STATUS_ORDER, ALL_STATUSES, EQUIPMENT_TYPES, LOAD_TYPES, getNextStatus, isTerminalStatus, fmt, autoAdvanceStatuses } from '../lib/orders'
import { analyzeReceipt, isScannerBusy } from '../lib/gemini'
import { calculateTruckRoute, calculateMultiStopRoute, formatDuration } from '../lib/here'
import { lookupByMc, lookupByDot, searchByName, findBestMatchByName } from '../lib/fmcsa'
import { useToast, friendlyError } from './Toast'
import { getActiveCycle, getActiveCycleId } from '../lib/cycles'
import { logAudit } from '../lib/auditLog'
import { computeTruckBalance, logBalanceChange, auditedBalanceWrite } from '../lib/balance'
import OrderDocuments from './OrderDocuments'
import { useDocScanner } from './DocScanner'
import OrderInvoice from './OrderInvoice'
import OrderLumpers from './OrderLumpers'
import { clearInvoiceCache } from '../lib/invoiceCache'
import { askLumpersOnOrderPaid } from '../lib/lumperActions'
import DatePicker from './DatePicker'
import PdfViewer from './PdfViewer'
import { findBrokerMatch, findStoredMc, lookupStoredMcAnyCompany, loadOwnCarrierNumbers, stripOwnNumbers, isOwnMc } from '../lib/brokers'
import { computeDeadhead, firstPickupPlace, refreshFollowingDeadheads } from '../lib/deadhead'
import { loadAuthUsers } from '../lib/pageCache'
import { dispatchersOfCompany } from '../lib/ordersData'
import InfoTip from './InfoTip'

// ─── Custom Select ─────────────────────────────────────────────────────────
function CustomSelect({ value, onChange, options, placeholder = '-- Seleccionar --', compact = false }) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState(null)
  const btnRef = useRef(null)
  const opts = options.map(o => typeof o === 'string' ? { value: o, label: o } : o)
  const selected = opts.find(o => o.value === value)

  function handleOpen(e) {
    e.stopPropagation()
    setRect(btnRef.current?.getBoundingClientRect())
    setOpen(true)
  }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={handleOpen}
        className={`w-full flex items-center justify-between bg-gray-800 border border-gray-700 rounded-lg hover:border-gray-500 transition-colors focus:outline-none ${
          compact ? 'px-2 py-1 text-xs gap-1' : 'px-3 py-1.5 text-sm gap-2'
        }`}
      >
        <span className={`truncate ${selected?.value ? 'text-gray-100' : 'text-gray-500'}`}>
          {selected?.label || placeholder}
        </span>
        <svg className="w-3.5 h-3.5 text-gray-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
        </svg>
      </button>
      {open && rect && createPortal(
        <>
          <div className="fixed inset-0 z-[9998]" onClick={() => setOpen(false)} />
          <div
            className="fixed z-[9999] bg-gray-900 border border-gray-700 rounded-xl shadow-2xl py-1 overflow-y-auto"
            style={{ top: rect.bottom + 4, left: rect.left, minWidth: Math.max(rect.width, 160), maxHeight: 260 }}
          >
            {opts.map(opt => (
              <button
                key={opt.value}
                type="button"
                onClick={() => { onChange(opt.value); setOpen(false) }}
                className={`w-full flex items-center gap-2 px-3 py-2 text-sm text-left transition-colors ${
                  opt.value === value ? 'bg-gray-800/60 text-orange-400' : 'text-gray-300 hover:bg-gray-800'
                }`}
              >
                <span className="flex-1">{opt.label}</span>
                {opt.value === value && (
                  <svg className="w-3.5 h-3.5 text-orange-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                  </svg>
                )}
              </button>
            ))}
          </div>
        </>,
        document.body
      )}
    </>
  )
}

// ─── Time Picker ────────────────────────────────────────────────────────────
function TimePicker({ value, onChange, title, placeholder = '--:--' }) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState(null)
  const btnRef = useRef(null)

  function parseTime(v) {
    if (!v) return { h12: null, min: null, pm: true }
    const [h, m] = v.split(':').map(Number)
    return { h12: h === 0 ? 12 : h > 12 ? h - 12 : h, min: m, pm: h >= 12 }
  }

  function buildTime(h12, min, pm) {
    const h24 = pm ? (h12 === 12 ? 12 : h12 + 12) : (h12 === 12 ? 0 : h12)
    return `${String(h24).padStart(2, '0')}:${String(min).padStart(2, '0')}`
  }

  const { h12, min, pm } = parseTime(value)
  const display = value ? `${h12}:${String(min).padStart(2, '0')} ${pm ? 'PM' : 'AM'}` : placeholder

  const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  const MINUTES = [0, 15, 30, 45]

  function pickHour(h) { onChange(buildTime(h, min ?? 0, pm)) }
  function pickMin(m) { onChange(buildTime(h12 ?? 8, m, pm)) }
  function toggleAmPm(p) { onChange(buildTime(h12 ?? 8, min ?? 0, p)) }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={title}
        onClick={(e) => { e.stopPropagation(); setRect(btnRef.current?.getBoundingClientRect()); setOpen(true) }}
        className={`w-full flex items-center justify-center bg-gray-800 border border-gray-700 rounded px-1 py-1 text-[11px] hover:border-gray-500 transition-colors focus:outline-none ${value ? 'text-gray-100' : 'text-gray-500'}`}
      >
        {display}
      </button>
      {open && rect && createPortal(
        <>
          <div className="fixed inset-0 z-[9998]" onClick={() => setOpen(false)} />
          <div
            className="fixed z-[9999] bg-gray-900 border border-gray-700 rounded-xl shadow-2xl p-3"
            style={{ top: rect.bottom + 4, left: rect.left }}
          >
            {/* AM / PM */}
            <div className="flex gap-1 mb-2">
              {[false, true].map(isPm => (
                <button key={String(isPm)} type="button"
                  onClick={() => toggleAmPm(isPm)}
                  className={`flex-1 py-1 rounded text-xs font-bold transition-colors ${pm === isPm && value ? 'bg-orange-600 text-white' : 'bg-gray-800 text-gray-400 hover:bg-gray-700'}`}
                >
                  {isPm ? 'PM' : 'AM'}
                </button>
              ))}
            </div>

            <div className="flex gap-2">
              {/* Hours grid */}
              <div className="grid grid-cols-3 gap-1">
                {HOURS.map(h => (
                  <button key={h} type="button"
                    onClick={() => pickHour(h)}
                    className={`w-8 h-8 rounded text-xs font-medium transition-colors ${h12 === h && value ? 'bg-orange-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}
                  >
                    {h}
                  </button>
                ))}
              </div>
              {/* Minutes */}
              <div className="flex flex-col gap-1">
                {MINUTES.map(m => (
                  <button key={m} type="button"
                    onClick={() => pickMin(m)}
                    className={`px-3 h-8 rounded text-xs font-medium transition-colors ${min === m && value ? 'bg-orange-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}
                  >
                    :{String(m).padStart(2, '0')}
                  </button>
                ))}
              </div>
            </div>

            {value && (
              <button type="button"
                onClick={() => { onChange(''); setOpen(false) }}
                className="mt-2 w-full text-xs text-gray-600 hover:text-red-400 transition-colors py-0.5"
              >
                Limpiar
              </button>
            )}
          </div>
        </>,
        document.body
      )}
    </>
  )
}

const emptyStop = () => ({ id: null, type: 'pickup', location_name: '', address: '', city: '', state: '', date: '', time: '', time_end: '', schedule_type: 'range', ref_number: '', notes: '' })
const emptyInvoiceItem = () => ({ id: null, pay_item: 'Flat Rate', units_type: 'Gross', units: 1, rate: '', total: '' })
const emptyCommodity = () => ({ id: null, name: '', qty: 1, type: 'Pail', dimensions: '', weight: '' })
const INVOICE_ITEM_TYPES = ['Flat Rate', 'Linehaul', 'Fuel Surcharge', 'Detention', 'Layover', 'TONU', 'Lumper', 'Stop Off', 'Driver Assist', 'Accessorial', 'Other']
const UNITS_TYPES = ['Flat', 'Gross', 'Per Mile', 'Per Hour', 'Percentage']
const COMMODITY_TYPES = ['Pail', 'Pallet', 'Box', 'Crate', 'Drum', 'Roll', 'Bag', 'Bundle', 'Piece', 'Other']

export default function OrderDetail({ orderId: propId, onClose, onSaved, defaultTruckId }) {
  const params = useParams()
  const id = propId || params.id
  const isDrawer = !!propId
  const isNew = id === 'new'
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const { session } = useAuth()

  const userMeta = session?.user?.user_metadata || {}
  const userRole = userMeta.role || ''
  const userEmail = session?.user?.email || ''
  const userName = userMeta.name || userEmail
  const isDispatcher = userRole === 'dispatcher'
  const isAdminOrAbove = ['admin', 'super_admin'].includes(userRole)
  // truck IDs this dispatcher is allowed to see (null = all)
  const allowedTruckIds = isDispatcher
    ? (() => { const ids = getPerCompanyMeta(session).allowed_trucks; return Array.isArray(ids) ? ids : [] })()
    : null

  const [loading, setLoading] = useState(!isNew)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [rcFullscreen, setRcFullscreen] = useState(false)
  const [showInvoice, setShowInvoice] = useState(false)
  const [showTonuModal, setShowTonuModal] = useState(false)
  const [tonuPrice, setTonuPrice] = useState('150')
  const [trucks, setTrucks] = useState([])
  const [drivers, setDrivers] = useState([])
  const [allBrokers, setAllBrokers] = useState([])
  const [authDispatchers, setAuthDispatchers] = useState([]) // [{email, name}]

  // Order fields
  const [status, setStatus] = useState('booked')
  const [orderNumber, setOrderNumber] = useState('')
  const [truckId, setTruckId] = useState(isNew && defaultTruckId ? defaultTruckId : '')
  const [brokerId, setBrokerId] = useState('')
  const [brokerEmail, setBrokerEmail] = useState('')
  const [brokerType, setBrokerType] = useState('broker')
  const [mcInput, setMcInput] = useState('')
  const [mcSearching, setMcSearching] = useState(false)
  const [equipmentType, setEquipmentType] = useState('')
  const [loadType, setLoadType] = useState('')
  // A new order starts with its creator as dispatcher, except for a super admin (he doesn't dispatch)
  const [dispatcher, setDispatcher] = useState(isNew && userRole !== 'super_admin' ? userEmail : '')
  const [refNumber, setRefNumber] = useState('')
  const [rate, setRate] = useState('')
  const [applyDiscount, setApplyDiscount] = useState(true)
  // No built-in 13%: a new order shows 0% until a truck is chosen, then that truck's own discount
  const [discountPercent, setDiscountPercent] = useState(0)
  // Typed by hand: picking a truck no longer overwrites it with the truck's default %
  const discountManualRef = useRef(false)
  const [miles, setMiles] = useState('')
  const [deadMiles, setDeadMiles] = useState('')
  const [invoiceNotes, setInvoiceNotes] = useState('')
  const [driverName, setDriverName] = useState('')
  const [driverId, setDriverId] = useState(null)
  const [puDate, setPuDate] = useState('')
  const [puCity, setPuCity] = useState('')
  const [doDate, setDoDate] = useState('')
  const [doCity, setDoCity] = useState('')
  const [periodStart, setPeriodStart] = useState('')
  const [periodEnd, setPeriodEnd] = useState('')
  const [cycleId, setCycleId] = useState(null)
  // Last persisted values of the fields that move the balance — so edits can
  // audit what the order WAS (paid → unpaid, moved to another truck/cycle)
  const savedRef = useRef(null)

  const [commodity, setCommodity] = useState('')
  const [weight, setWeight] = useState('')
  const [specialInstructions, setSpecialInstructions] = useState('')

  // Stops
  const [stops, setStops] = useState([
    { ...emptyStop(), type: 'pickup', sequence: 0 },
    { ...emptyStop(), type: 'delivery', sequence: 1 },
  ])

  // Invoice line items
  const [invoiceItems, setInvoiceItems] = useState([])
  // Commodities
  const [commodities, setCommodities] = useState([])

  // Broker form (inline creation)
  const [showNewBroker, setShowNewBroker] = useState(false)
  const [newBroker, setNewBroker] = useState({ name: '', mc_number: '', dot_number: '', ref_number: '', address: '', phone: '', email: '' })
  const [fmcsaSuggestions, setFmcsaSuggestions] = useState([])
  const [fmcsaSearching, setFmcsaSearching] = useState(false)
  const fmcsaTimer = useRef(null)

  // Section collapse
  const [sections, setSections] = useState({ client: true, order: true, stops: true, invoicing: false, commodities: false })
  const toggle = (key) => setSections(p => ({ ...p, [key]: !p[key] }))

  // Scanner
  const [scanning, setScanning] = useState(false)
  const scanRef = useRef()

  // RC file for new orders (held in memory until save)
  const [rcFile, setRcFile] = useState(null)
  const [rcPreviewUrl, setRcPreviewUrl] = useState(null)
  const rcFileRef = useRef()
  const [rcDragging, setRcDragging] = useState(false)
  const rcDragCounter = useRef(0)

  // Order documents tracking
  const [orderDocs, setOrderDocs] = useState([])
  const [showPodUpload, setShowPodUpload] = useState(false)
  const { scannerEl, scanFile } = useDocScanner()
  const podFileRef = useRef()

  // Route calculation
  const [calculatingRoute, setCalculatingRoute] = useState(false)
  const [routeInfo, setRouteInfo] = useState(null) // { totalMiles, totalMinutes, legs }
  const [dhInfo, setDhInfo] = useState(null) // { distanceMiles, durationMinutes, from, prevOrderNumber }
  // DH is recalculated whenever truck / pickup date / pickup place change.
  // dhBasisRef = inputs of the DH currently shown (so a loaded order keeps its
  // saved DH until one of them changes); dhManualRef = the user typed it
  const dhBasisRef = useRef(null)
  const dhManualRef = useRef(false)

  useEffect(() => {
    loadOwnCarrierNumbers(supabase) // our MC#/DOT#, so broker matching can skip them
    Promise.all([
      (() => { const q = supabase.from('trucks').select('id, name, number, discount_percent').order('number'); const cId = getActiveCompanyId(); return cId ? q.eq('company_id', cId) : q })(),
      (() => { const q = supabase.from('brokers').select('*').order('name'); const cId = getActiveCompanyId(); return cId ? q.eq('company_id', cId) : q })(),
      loadAuthUsers().catch(() => ({ users: [] })),
      supabase.from('drivers').select('id, name, truck_id'),
    ]).then(([tRes, bRes, usersRes, dRes]) => {
      const allTrucks = tRes.data || []
      // Dispatchers only see their allowed trucks
      setTrucks(allowedTruckIds !== null ? allTrucks.filter(t => allowedTruckIds.includes(t.id)) : allTrucks)
      setAllBrokers(bRes.data || [])
      setDrivers(dRes.data || [])
      // Solo usuarios con rol de dispatcher/admin/super_admin
      // Only this company's dispatchers (allowed_companies), not every account in the system
      const dispatchers = dispatchersOfCompany(usersRes.users, getActiveCompanyId())
        .sort((a, b) => a.name.localeCompare(b.name))
      setAuthDispatchers(dispatchers)

      // Set discount percent for pre-selected truck (truckId already initialized from defaultTruckId)
      const preSelectId = defaultTruckId || location.state?.truckId
      if (isNew && preSelectId) {
        const preselectedTruck = (allowedTruckIds !== null ? allTrucks.filter(t => allowedTruckIds.includes(t.id)) : allTrucks)
          .find(t => t.id === preSelectId)
        if (preselectedTruck) {
          setDiscountPercent(Number(preselectedTruck.discount_percent) || 0)
          const assignedDriver = (dRes.data || []).find(d => d.truck_id === preSelectId)
          setDriverName(assignedDriver?.name || '')
          setDriverId(assignedDriver?.id || null)
        }
      }
    })

    // Auto-generate ref_number for new orders
    if (isNew) {
      (() => { const q = supabase.from('orders').select('ref_number').not('ref_number', 'is', null).order('created_at', { ascending: false }).limit(500); const cId = getActiveCompanyId(); return cId ? q.eq('company_id', cId) : q })()
        .then(({ data }) => {
          let maxNum = 0
          ;(data || []).forEach(o => {
            const raw = (o.ref_number || '').trim()
            if (!/^\d{1,5}$/.test(raw)) return // only consider 1-5 digit sequential refs
            const n = parseInt(raw, 10)
            if (n > maxNum) maxNum = n
          })
          setRefNumber(String(maxNum + 1).padStart(5, '0'))
        })
    }
  }, [])

  async function fetchDocs() {
    if (isNew || !id || id === 'new') return
    const { data } = await supabase.from('order_documents').select('*').eq('order_id', id)
    setOrderDocs(data || [])
  }

  useEffect(() => {
    if (isNew) return
    setLoading(true)
    fetchDocs()
    Promise.all([
      supabase.from('orders').select('*').eq('id', id).single(),
      supabase.from('order_stops').select('*').eq('order_id', id).order('sequence'),
    ]).then(async ([orderRes, stopsRes]) => {
      if (!orderRes.data) { isDrawer ? onClose?.() : navigate('/orders'); return }
      const [advanced] = await autoAdvanceStatuses([orderRes.data], supabase)
      const o = advanced || orderRes.data
      setStatus(o.status || 'booked')
      setOrderNumber(o.order_number || '')
      setTruckId(o.truck_id || '')
      setBrokerId(o.broker_id || '')
      setBrokerEmail(o.broker_email || '')
      setEquipmentType(o.equipment_type || '')
      setLoadType(o.load_type || '')
      setDispatcher(o.dispatcher || '')
      setRefNumber(o.ref_number || '')
      setRate(o.rate ?? '')
      setApplyDiscount(o.apply_discount !== false)
      setDiscountPercent(o.discount_percent ?? 13)
      setMiles(o.miles ?? '')
      setDeadMiles(o.dead_miles ?? '')
      setInvoiceNotes(o.invoice_notes || '')
      setPuDate(o.pu_date || '')
      setPuCity(o.pu_city || '')
      setDoDate(o.do_date || '')
      setDoCity(o.do_city || '')
      setPeriodStart(o.period_start || '')
      setPeriodEnd(o.period_end || '')
      setCycleId(o.cycle_id || null)
      savedRef.current = { truck_id: o.truck_id || null, cycle_id: o.cycle_id || null, paid: !!o.paid, status: o.status, rate: o.rate, apply_discount: o.apply_discount !== false, discount_percent: o.discount_percent, pu_date: o.pu_date || null }
      setCommodity(o.commodity || '')
      setWeight(o.weight ?? '')
      setSpecialInstructions(o.special_instructions || '')
      setDriverName(o.driver_name || '')
      setDriverId(o.driver_id || null)

      const existingStops = stopsRes.data || []
      if (existingStops.length > 0) {
        setStops(existingStops)
      }
      setLoading(false)
    })
  }, [id])

  // Sincroniza el input de MC# con el broker seleccionado UNA sola vez por seleccion
  // (no en cada mutacion de allBrokers) para que escribir en el campo no compita con
  // el auto-relleno FMCSA de abajo
  const mcSyncedBrokerRef = useRef(null)
  useEffect(() => {
    if (brokerId && brokerId !== mcSyncedBrokerRef.current) {
      const b = allBrokers.find(x => x.id === brokerId)
      if (b) {
        setMcInput(b.mc_number || '')
        mcSyncedBrokerRef.current = brokerId
      }
    } else if (!brokerId) {
      setMcInput('')
      mcSyncedBrokerRef.current = null
    }
  }, [brokerId, allBrokers])

  // Autoguarda el MC# a los 500ms de dejar de escribir — sin toast, es implicito.
  // No compite con el auto-relleno FMCSA: ese solo escribe si mc_number sigue vacio
  // al momento de resolver (re-chequea contra el estado mas reciente)
  useEffect(() => {
    if (!brokerId) return
    const b = allBrokers.find(x => x.id === brokerId)
    const trimmed = mcInput.trim()
    if (trimmed === (b?.mc_number || '')) return
    // One of our own companies' MC# is never a broker's (see lib/brokers.js)
    if (isOwnMc(trimmed)) {
      toast.warning('Ese MC# es de una de nuestras compañías (el carrier), no del broker. Búscalo en el RC donde dice Broker.')
      return
    }
    const t = setTimeout(async () => {
      const { error } = await supabase.from('brokers').update({ mc_number: trimmed || null }).eq('id', brokerId)
      if (!error) {
        setAllBrokers(prev => prev.map(x => x.id === brokerId ? { ...x, mc_number: trimmed || null } : x))
      } else {
        console.warn('[MC# autosave]', error)
      }
    }, 500)
    return () => clearTimeout(t)
  }, [mcInput, brokerId])

  const allBrokersRef = useRef(allBrokers)
  useEffect(() => { allBrokersRef.current = allBrokers }, [allBrokers])
  const mcInputRef = useRef(mcInput)
  useEffect(() => { mcInputRef.current = mcInput }, [mcInput])

  // Un solo intento de auto-relleno FMCSA por broker seleccionado — evita
  // re-disparar la busqueda en cada cambio de allBrokers (spam de llamadas)
  const mcAutoFillAttemptedRef = useRef(null)
  useEffect(() => {
    if (!brokerId) { setMcSearching(false); return }
    const b = allBrokers.find(x => x.id === brokerId)
    if (!b) return
    setBrokerType(b.type || 'broker')
    // The same company is often stored more than once under slightly different
    // names — if another copy already has the MC#, reuse it (the MC# autosave
    // effect then persists it on this broker too) instead of asking again
    if (!b.mc_number && mcAutoFillAttemptedRef.current !== brokerId) {
      const storedMc = findStoredMc(allBrokers, b)
      if (storedMc) {
        mcAutoFillAttemptedRef.current = brokerId
        if (!mcInputRef.current.trim()) setMcInput(storedMc)
        return
      }
    }
    // Auto-fill MC#/DOT# via FMCSA name search if missing
    if ((!b.mc_number || !b.dot_number) && mcAutoFillAttemptedRef.current !== brokerId) {
      mcAutoFillAttemptedRef.current = brokerId
      const searchingForMc = !b.mc_number
      if (searchingForMc) setMcSearching(true)
      ;(async () => {
        try {
          // Then the MC# stored for this broker in another of our companies
          let mcFromOtherCompany = false
          if (searchingForMc) {
            const otherMc = await lookupStoredMcAnyCompany(supabase, b.name)
            const current = allBrokersRef.current.find(x => x.id === b.id) || b
            if (otherMc && !current.mc_number) {
              await supabase.from('brokers').update({ mc_number: otherMc }).eq('id', b.id)
              setAllBrokers(prev => prev.map(x => x.id === b.id ? { ...x, mc_number: otherMc } : x))
              if (!mcInputRef.current.trim()) setMcInput(otherMc)
              mcFromOtherCompany = true
              if (b.dot_number) return
            }
          }
          const match = await findBestMatchByName(b.name)
          if (match) {
            // Re-check against the LATEST broker data, not the closure captured
            // when this search started — the user may have manually saved
            // mc_number/dot_number while this (slow) name search was in flight,
            // and that must win over an unreliable fuzzy name match
            const current = allBrokersRef.current.find(x => x.id === b.id) || b
            const updates = {}
            if (!current.mc_number && !mcFromOtherCompany && match.mc_number) updates.mc_number = match.mc_number
            if (!current.dot_number && match.dot_number) updates.dot_number = match.dot_number
            if (Object.keys(updates).length > 0) {
              await supabase.from('brokers').update(updates).eq('id', b.id)
              setAllBrokers(prev => prev.map(x => x.id === b.id ? { ...x, ...updates } : x))
              // Refleja el MC# encontrado en el campo, solo si el usuario no escribio nada
              if (updates.mc_number && !mcInputRef.current.trim()) setMcInput(updates.mc_number)
            }
          }
        } catch (err) { console.warn('[Broker FMCSA auto-fill]', err) }
        finally { if (searchingForMc) setMcSearching(false) }
      })()
    }
  }, [brokerId, allBrokers])

  function syncStopsToOrder(stopsArr) {
    const pickups = stopsArr.filter(s => s.type === 'pickup').sort((a, b) => a.sequence - b.sequence)
    const deliveries = stopsArr.filter(s => s.type === 'delivery').sort((a, b) => a.sequence - b.sequence)
    if (pickups.length > 0) {
      const first = pickups[0]
      if (first.city) setPuCity(first.state ? `${first.city}, ${first.state}` : first.city)
      if (first.date) setPuDate(first.date)
    }
    if (deliveries.length > 0) {
      const last = deliveries[deliveries.length - 1]
      if (last.city) setDoCity(last.state ? `${last.city}, ${last.state}` : last.city)
      if (last.date) setDoDate(last.date)
    }
  }

  function updateStop(idx, field, value) {
    setStops(prev => {
      const updated = prev.map((s, i) => i === idx ? { ...s, [field]: value } : s)
      syncStopsToOrder(updated)
      return updated
    })
  }

  function addStop() {
    setStops(prev => [...prev, { ...emptyStop(), type: 'stop', sequence: prev.length }])
  }

  function removeStop(idx) {
    if (stops.length <= 2) return
    setStops(prev => prev.filter((_, i) => i !== idx).map((s, i) => ({ ...s, sequence: i })))
  }

  const pickupDate = puDate || stops.find(s => s.type === 'pickup')?.date || ''
  const pickupPlace = firstPickupPlace(stops, puCity)
  const dhBasis = truckId && pickupDate && pickupPlace ? `${truckId}|${pickupDate}|${pickupPlace}` : null

  async function runDH({ force = false } = {}) {
    if (!dhBasis) return null
    if (!force && dhBasisRef.current === dhBasis) return null
    dhBasisRef.current = dhBasis
    try {
      const dh = await computeDeadhead({ truckId, pickupDate, pickupPlace, excludeOrderId: isNew ? null : id })
      if (dhBasisRef.current !== dhBasis) return null // inputs changed meanwhile
      if (dh) {
        setDhInfo({ distanceMiles: dh.miles, durationMinutes: dh.durationMinutes, from: dh.from, prevOrderNumber: dh.prevOrderNumber })
        setDeadMiles(String(dh.miles))
      } else {
        // No previous delivery for this truck before this pickup: no DH
        setDhInfo(null)
        setDeadMiles('')
      }
      if (!isNew) setDirty(true)
      return dh
    } catch {
      return null // DH is secondary — never block the order
    }
  }

  // Recalculate when truck, pickup date or pickup place change (also after an
  // RC scan fills the stops, and for orders created with a preselected truck)
  useEffect(() => {
    if (!dhBasis || dhManualRef.current) return
    // An existing order that already has a DH keeps it until an input changes
    if (!isNew && dhBasisRef.current === null && Number(deadMiles) > 0) {
      dhBasisRef.current = dhBasis
      return
    }
    const t = setTimeout(() => { runDH() }, 700)
    return () => clearTimeout(t)
  }, [dhBasis]) // eslint-disable-line react-hooks/exhaustive-deps

  async function autoCalculateRoute(stopsArr) {
    const locs = (stopsArr || stops)
      .filter(s => s.city || s.address)
      .map(s => s.address || [s.city, s.state].filter(Boolean).join(', '))
    if (locs.length < 2) return
    try {
      const route = await calculateMultiStopRoute(locs)
      if (route) {
        setRouteInfo(route)
        setMiles(String(route.totalMiles))
      }
    } catch (_) { /* silent */ }
  }

  async function calculateRoute() {
    // Build stop locations — use address if city is empty
    const stopLocations = stops
      .filter(s => s.city || s.address)
      .map(s => {
        if (s.address) return s.address
        return [s.city, s.state].filter(Boolean).join(', ')
      })

    if (stopLocations.length < 2) {
      toast.warning('Necesitas al menos 2 paradas con ciudad o direccion para calcular la ruta')
      return
    }

    setCalculatingRoute(true)
    try {
      // Calculate loaded miles (between stops)
      const route = await calculateMultiStopRoute(stopLocations)
      if (route) {
        setRouteInfo(route)
        setMiles(String(route.totalMiles))
        toast.success(`Ruta calculada: ${route.totalMiles.toLocaleString()} mi (${formatDuration(route.totalMinutes)})`)
      } else {
        toast.error('No se pudo calcular la ruta. Verifica las ciudades.')
      }

      // Calculate DH (explicit button: recompute even if inputs didn't change)
      dhManualRef.current = false
      await runDH({ force: true })
    } catch (err) {
      toast.error('Error calculando ruta: ' + (err.message || err))
    } finally {
      setCalculatingRoute(false)
    }
  }

  function handleRcFile(file) {
    if (!file) return
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf') {
      toast.warning('Solo se aceptan imagenes o PDF')
      return
    }
    setRcFile(file)
    if (rcPreviewUrl) URL.revokeObjectURL(rcPreviewUrl)
    setRcPreviewUrl(URL.createObjectURL(file))
    // Auto-scan to extract data
    if (!isScannerBusy()) handleScan(file, true)
  }

  async function handleScan(file, skipRcStore = false) {
    if (!file || (!file.type.startsWith('image/') && file.type !== 'application/pdf')) return
    if (isScannerBusy()) return

    // Store as RC if called from scan button (not from handleRcFile)
    if (!skipRcStore) {
      setRcFile(file)
      if (rcPreviewUrl) URL.revokeObjectURL(rcPreviewUrl)
      setRcPreviewUrl(URL.createObjectURL(file))
    }

    setScanning(true)
    try {
      const res = await analyzeReceipt(file)
      if (res.data) {
        const d = res.data
        if (d.order_number) setOrderNumber(d.order_number)
        if (d.ref_number) setRefNumber(d.ref_number)
        if (d.pu_date) setPuDate(d.pu_date)
        if (d.pu_city) setPuCity(d.pu_city)
        if (d.do_date) setDoDate(d.do_date)
        if (d.do_city) setDoCity(d.do_city)
        if (d.miles) setMiles(String(d.miles))
        if (d.rate) setRate(String(d.rate))
        if (d.equipment_type) setEquipmentType(d.equipment_type)
        if (d.commodity) setCommodity(d.commodity)
        if (d.weight) setWeight(String(d.weight))
        if (d.special_instructions) setSpecialInstructions(d.special_instructions)

        // Auto-fill broker — auto-save if new
        if (d.broker) {
          console.log('[RC Scan] broker extracted:', JSON.stringify(d.broker))
          // Clean MC/DOT: strip prefixes, keep only digits
          if (d.broker.mc_number) d.broker.mc_number = d.broker.mc_number.replace(/[^0-9]/g, '') || null
          if (d.broker.dot_number) d.broker.dot_number = d.broker.dot_number.replace(/[^0-9]/g, '') || null
          // The RC also prints OUR MC#/DOT# (the carrier): if that's what was read, drop it —
          // it made every scan land on the broker that had our numbers saved
          await loadOwnCarrierNumbers(supabase)
          const cleaned = stripOwnNumbers(d.broker)
          if (cleaned.mc_number !== d.broker.mc_number || cleaned.dot_number !== d.broker.dot_number) {
            console.warn('[RC Scan] dropped our own MC/DOT read as the broker\'s', d.broker.mc_number, d.broker.dot_number)
          }
          d.broker = cleaned
        }
        if (d.broker && d.broker.name) {
          // Email del RC va a la orden, no al broker
          if (d.broker.email) setBrokerEmail(d.broker.email)
          // Same MC#/DOT#, or same name ignoring LLC/Inc/punctuation/case — the RC
          // spelling varies load to load and exact matching created duplicates
          const existing = findBrokerMatch(allBrokers, d.broker)
          if (existing) {
            setBrokerId(existing.id)
            // Update MC#/DOT# if missing — from the RC first, then an MC# already
            // stored on a duplicate of this broker, then FMCSA name search
            const updates = {}
            if (!existing.mc_number && d.broker.mc_number) updates.mc_number = d.broker.mc_number
            if (!existing.mc_number && !updates.mc_number) {
              const storedMc = findStoredMc(allBrokers, existing) || await lookupStoredMcAnyCompany(supabase, existing.name)
              if (storedMc) updates.mc_number = storedMc
            }
            if (!existing.dot_number && d.broker.dot_number) updates.dot_number = d.broker.dot_number
            const mcSoFar = updates.mc_number || existing.mc_number
            const dotSoFar = updates.dot_number || existing.dot_number
            if (!mcSoFar || !dotSoFar) {
              try {
                const fmcsaMatch = await findBestMatchByName(existing.name)
                if (fmcsaMatch) {
                  if (!mcSoFar && fmcsaMatch.mc_number) updates.mc_number = fmcsaMatch.mc_number
                  if (!dotSoFar && fmcsaMatch.dot_number) updates.dot_number = fmcsaMatch.dot_number
                }
              } catch (err) { console.warn('[RC scan FMCSA]', err) }
            }
            if (Object.keys(updates).length > 0) {
              await supabase.from('brokers').update(updates).eq('id', existing.id)
              setAllBrokers(prev => prev.map(b => b.id === existing.id ? { ...b, ...updates } : b))
            }
            // The MC# field was synced when the broker got selected (still empty
            // then) — show what was just found, or Save would write it back empty
            const foundMc = updates.mc_number || existing.mc_number
            if (foundMc && !mcInputRef.current.trim()) setMcInput(foundMc)
          } else {
            const brokerRecord = {
              type: 'broker',
              name: d.broker.name,
              mc_number: d.broker.mc_number || null,
              dot_number: d.broker.dot_number || null,
              ref_number: d.broker.ref_number || null,
              address: d.broker.address || null,
              phone: d.broker.phone || null,
              email: d.broker.email || null,
            }
            // MC# this broker already has in another of our companies
            if (!brokerRecord.mc_number) brokerRecord.mc_number = (await lookupStoredMcAnyCompany(supabase, d.broker.name)) || null
            // FMCSA: fill missing MC/DOT via name search
            if (!brokerRecord.mc_number || !brokerRecord.dot_number) {
              try {
                const fmcsaMatch = await findBestMatchByName(d.broker.name)
                if (fmcsaMatch) {
                  if (!brokerRecord.mc_number && fmcsaMatch.mc_number) brokerRecord.mc_number = fmcsaMatch.mc_number
                  if (!brokerRecord.dot_number && fmcsaMatch.dot_number) brokerRecord.dot_number = fmcsaMatch.dot_number
                }
              } catch (err) { console.warn('[RC scan FMCSA new]', err) }
            }
            brokerRecord.company_id = getActiveCompanyId() || null
            Object.assign(brokerRecord, stripOwnNumbers(brokerRecord))
            const { data: saved, error } = await supabase.from('brokers').insert(brokerRecord).select().single()
            if (saved && !error) {
              setBrokerId(saved.id)
              setAllBrokers(prev => [...prev, saved])
              toast.success(`Broker "${saved.name}" guardado automaticamente`)
            } else {
              // Fallback: show form manually
              setNewBroker({ name: d.broker.name, mc_number: d.broker.mc_number || '', dot_number: d.broker.dot_number || '', ref_number: d.broker.ref_number || '', address: d.broker.address || '', phone: d.broker.phone || '', email: d.broker.email || '' })
              setShowNewBroker(true)
            }
          }
        }

        // Auto-fill stops + auto-calculate loaded miles
        if (d.stops && d.stops.length > 0) {
          const newStops = d.stops.map((s, i) => ({
            ...emptyStop(),
            type: s.type === 'delivery' ? 'delivery' : 'pickup',
            location_name: s.location_name || '',
            address: s.address || '',
            city: s.city || '',
            state: s.state || '',
            date: s.date || '',
            time: s.time || '',
            time_end: s.time_end || '',
            schedule_type: s.schedule_type || 'range',
            ref_number: s.ref_number || '',
            notes: s.notes || '',
            sequence: i,
          }))
          setStops(newStops)
          autoCalculateRoute(newStops)
        }

        // Auto-fill invoicing from rate_items
        if (d.rate_items && d.rate_items.length > 0) {
          setInvoiceItems(d.rate_items.filter(r => r.amount > 0).map(r => ({
            ...emptyInvoiceItem(),
            pay_item: r.description || 'Flat Rate',
            units_type: 'Gross',
            units: 1,
            rate: r.amount,
            total: r.amount,
          })))
          // Open the section
          setSections(p => ({ ...p, invoicing: true }))
        }

        // Auto-fill commodities
        if (d.commodity) {
          setCommodities([{
            ...emptyCommodity(),
            name: d.commodity,
            qty: 1,
            weight: d.weight || '',
          }])
          setSections(p => ({ ...p, commodities: true }))
        }

        setDirty(true)
        toast.success('Datos extraidos correctamente. Recuerda presionar Guardar.')
        toast.warning('Los datos no se guardan automaticamente. Presiona Guardar antes de salir.')
      }
    } catch (err) {
      toast.error(friendlyError(err.message))
    } finally {
      setScanning(false)
      if (scanRef.current) scanRef.current.value = ''
    }
  }

  async function uploadRcToStorage(orderId) {
    if (!rcFile) return
    try {
      const ext = rcFile.name.split('.').pop()
      const filePath = `${orderId}/RC_${Date.now()}.${ext}`
      const { error: uploadError } = await supabase.storage.from('order-docs').upload(filePath, rcFile)
      if (uploadError) throw uploadError
      await supabase.from('order_documents').insert({
        order_id: orderId,
        doc_type: 'RC',
        file_name: rcFile.name,
        file_path: filePath,
        file_size: rcFile.size,
        mime_type: rcFile.type,
      })
    } catch (err) {
      console.error('RC upload error:', err)
    }
  }

  async function createBroker() {
    if (!newBroker.name.trim()) { toast.warning('Nombre del broker es requerido'); return }
    // Already stored under another spelling (or same MC#/DOT#) — use that one
    // instead of creating a duplicate that starts without the MC#
    const existing = findBrokerMatch(allBrokers, newBroker)
    if (existing) {
      // Store the typed MC# on the broker itself (not just the input): the MC#
      // field re-syncs from the broker record as soon as it gets selected
      const typedMc = newBroker.mc_number.trim()
      if (typedMc && !existing.mc_number && !isOwnMc(typedMc)) {
        await supabase.from('brokers').update({ mc_number: typedMc }).eq('id', existing.id)
        setAllBrokers(prev => prev.map(b => b.id === existing.id ? { ...b, mc_number: typedMc } : b))
      }
      setBrokerId(existing.id)
      setShowNewBroker(false)
      setNewBroker({ name: '', mc_number: '', dot_number: '', ref_number: '', address: '', phone: '', email: '' })
      toast.success(`Broker ya registrado: ${existing.name}`)
      return
    }
    try {
      const { data, error } = await supabase.from('brokers').insert({
        ...stripOwnNumbers(newBroker),
        type: brokerType,
        name: newBroker.name.trim(),
        company_id: getActiveCompanyId() || null,
      }).select().single()
      if (error) throw error
      setAllBrokers(prev => [...prev, data])
      setBrokerId(data.id)
      setShowNewBroker(false)
      setNewBroker({ name: '', mc_number: '', dot_number: '', ref_number: '', address: '', phone: '', email: '' })
      toast.success('Broker creado')
    } catch (err) {
      toast.error(friendlyError(err.message))
    }
  }

  async function handleSave() {
    if (!orderNumber.trim()) { toast.warning('Orden # es requerido'); return }
    if (isNew && !dispatcher.trim()) { toast.warning('Dispatcher es requerido'); return }
    // MC# del broker es obligatorio: sin el no se crea la orden (ni se sube su RC).
    // Los clientes directos (type 'customer') no tienen MC#
    if (showNewBroker && newBroker.name.trim()) { toast.warning('Termina de agregar el broker (boton Crear) antes de guardar la orden'); return }
    if (isNew && !brokerId) { toast.warning('Selecciona el broker de la orden — su MC# es obligatorio'); return }
    if (brokerId && (selectedBroker?.type || 'broker') !== 'customer' && !mcInput.trim()) {
      toast.warning('El MC# del broker es obligatorio. Escribelo en la seccion Cliente / Broker')
      return
    }
    // truck_id is optional — no truck = booked status
    if (!rate && rate !== 0) { toast.warning('Rate es requerido'); return }

    setSaving(true)
    try {
      // Persiste el MC# del broker seleccionado como parte del mismo guardado —
      // antes se guardaba solo, en background, sin feedback ni garantia real
      if (brokerId) {
        const trimmedMc = mcInput.trim()
        if (trimmedMc !== (selectedBroker?.mc_number || '')) {
          const { error: mcError } = await supabase.from('brokers').update({ mc_number: trimmedMc || null }).eq('id', brokerId)
          if (mcError) {
            toast.error('No se pudo guardar el MC# del broker: ' + mcError.message)
            setSaving(false)
            return
          }
          setAllBrokers(prev => prev.map(x => x.id === brokerId ? { ...x, mc_number: trimmedMc || null } : x))
        }
      }

      const pStart = periodStart || puDate || new Date().toISOString().split('T')[0]
      const pEnd = periodEnd || doDate || pStart

      // DH still empty (e.g. saved before the recalculation finished): compute it now
      let deadMilesToSave = deadMiles !== '' ? Number(deadMiles) : 0
      if (!deadMilesToSave && !dhManualRef.current && dhBasis) {
        const dh = await runDH({ force: true })
        if (dh) deadMilesToSave = dh.miles
      }

      // For new orders with a truck, ensure we use the active cycle
      const finalCycleId = (isNew && truckId) ? await getActiveCycleId(truckId) : (cycleId || null)
      const record = {
        order_number: orderNumber.trim(),
        truck_id: truckId || null,
        broker_id: brokerId || null,
        broker_email: brokerEmail.trim() || null,
        cycle_id: finalCycleId,
        status,
        equipment_type: equipmentType || null,
        load_type: loadType || null,
        dispatcher: dispatcher.trim() || null,
        ref_number: refNumber.trim() || null,
        rate: rate !== '' ? Number(rate) : 0,
        // 0% = no factoring (a 0 in discount_percent would fall back to the truck's % in the balances)
        apply_discount: applyDiscount && Number(discountPercent) > 0,
        discount_percent: Number(discountPercent) || 0,
        miles: miles !== '' ? Number(miles) : 0,
        dead_miles: deadMilesToSave,
        invoice_notes: invoiceNotes.trim() || null,
        commodity: commodity.trim() || null,
        weight: weight !== '' ? Number(weight) : 0,
        special_instructions: specialInstructions.trim() || null,
        driver_name: driverName.trim() || null,
        driver_id: driverId || null,
        pu_date: puDate || null,
        pu_city: puCity.trim() || null,
        do_date: doDate || null,
        do_city: doCity.trim() || null,
        period_start: pStart,
        period_end: pEnd,
        // TONU is terminal and paid (see applyTonu) — saving must not flip it back to unpaid
        paid: status === 'paid' || status === 'tonu',
      }

      // Solo las ordenes pagadas afectan el balance del ciclo (via orderNet en el
      // credito) — el snapshot antes/despues solo tiene sentido para esas
      const affectsBalance = isNew && record.paid && record.truck_id && record.cycle_id
      const balanceBefore = affectsBalance ? await computeTruckBalance(record.truck_id, record.cycle_id) : null

      let orderId = id
      if (isNew) {
        const truck = trucks.find(t => t.id === truckId)

        const { data: existing } = await supabase.from('orders').select('id')
          .eq('truck_id', truckId).eq('order_number', record.order_number).limit(1)
        if (existing && existing.length > 0) {
          const ok = await toast.confirm(`Ya existe una orden "${record.order_number}" para este camion. ¿Crear de todas formas?`, { confirmText: 'Crear igual', confirmClass: 'bg-orange-600 hover:bg-orange-500' })
          if (!ok) { setSaving(false); return }
        }

        record.company_id = getActiveCompanyId() || null
        record.created_by_email = session?.user?.email || null
        record.created_by_name = session?.user?.user_metadata?.name || null
        const { data, error } = await supabase.from('orders').insert(record).select().single()
        if (error) throw error
        orderId = data.id
        const auditInfo = { truck: truck?.name || null, rate: record.rate, status: record.status, dispatcher: record.dispatcher }
        if (affectsBalance) {
          logBalanceChange(session, {
            action: 'create_order', entityType: 'order', entityId: orderId, entityName: record.order_number,
            truckId: record.truck_id, cycleId: record.cycle_id, balanceBefore, extraInfo: auditInfo,
          })
        } else {
          logAudit(session, { action: 'create_order', entityType: 'order', entityId: orderId, entityName: record.order_number, extraInfo: auditInfo })
        }
      } else {
        const saved = savedRef.current || {}
        const changes = {}
        for (const f of ['truck_id', 'cycle_id', 'paid', 'status', 'rate', 'apply_discount', 'discount_percent']) {
          if ((saved[f] ?? null) !== (record[f] ?? null)) changes[f] = { from: saved[f] ?? null, to: record[f] ?? null }
        }
        if (changes.truck_id) changes.truck_id = { from: trucks.find(t => t.id === saved.truck_id)?.name || null, to: trucks.find(t => t.id === record.truck_id)?.name || null }
        delete changes.cycle_id
        // Was paid before OR is paid now: either way the balance can move. Also
        // covers the truck/cycle it was moved out of
        const touchesBalance = saved.paid || record.paid
        const { error } = await auditedBalanceWrite(session, {
          action: 'update_order', entityType: 'order', entityId: id, entityName: record.order_number,
          truckId: touchesBalance ? record.truck_id : null,
          cycleId: touchesBalance ? record.cycle_id : null,
          from: saved.paid ? { truckId: saved.truck_id, cycleId: saved.cycle_id } : undefined,
          extraInfo: { truck: trucks.find(t => t.id === truckId)?.name || null, rate: record.rate, status: record.status, changes },
        }, () => supabase.from('orders').update(record).eq('id', id))
        if (error) throw error
        savedRef.current = { truck_id: record.truck_id, cycle_id: record.cycle_id, paid: record.paid, status: record.status, rate: record.rate, apply_discount: record.apply_discount, discount_percent: record.discount_percent, pu_date: record.pu_date }
        // Where this order was before the edit: the order that used to follow it
        // there gets a new previous delivery too
        if (saved.truck_id && saved.pu_date && (saved.truck_id !== record.truck_id || saved.pu_date !== record.pu_date)) {
          refreshFollowingDeadheads({ truckId: saved.truck_id, fromDate: saved.pu_date, excludeOrderId: id, session })
        }
      }
      // This order is (now) the previous delivery of the truck's next order(s)
      if (record.truck_id && record.pu_date) {
        refreshFollowingDeadheads({ truckId: record.truck_id, fromDate: record.pu_date, excludeOrderId: orderId, session })
      }

      // Save stops
      if (!isNew) {
        await supabase.from('order_stops').delete().eq('order_id', orderId)
      }
      const stopsToSave = stops
        .filter(s => s.city || s.address || s.date || s.location_name)
        .map((s, i) => ({
          order_id: orderId,
          type: s.type,
          location_name: s.location_name || null,
          address: s.address || null,
          city: s.city || null,
          state: s.state || null,
          date: s.date || null,
          time: s.time || null,
          time_end: s.time_end || null,
          schedule_type: s.schedule_type || 'range',
          ref_number: s.ref_number || null,
          sequence: i,
          notes: s.notes || null,
        }))
      if (stopsToSave.length > 0) {
        const { error } = await supabase.from('order_stops').insert(stopsToSave)
        if (error) throw error
      }

      // Upload RC if pending
      if (rcFile) {
        await uploadRcToStorage(orderId)
      }

      setDirty(false)
      toast.success(isNew ? 'Orden creada' : 'Orden actualizada')
      if (isDrawer) {
        // The list animates this order in (new) or flashes it (edited)
        onSaved?.(orderId, { isNew })
      } else {
        navigate(`/orders/${orderId}`, { replace: true })
        if (isNew) window.location.reload()
      }
    } catch (err) {
      toast.error(friendlyError(err.message || err))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    const ok = await toast.confirm('¿Eliminar esta orden? Esta accion no se puede deshacer.')
    if (!ok) return
    // Use the persisted state: TONU orders are paid too, and unsaved edits in
    // the form don't change what the delete actually removes from the balance
    const saved = savedRef.current || {}
    const affectsBalance = saved.paid && saved.truck_id && saved.cycle_id
    const balanceBefore = affectsBalance ? await computeTruckBalance(saved.truck_id, saved.cycle_id) : null
    const { error } = await supabase.from('orders').delete().eq('id', id)
    if (error) { toast.error(friendlyError(error.message)); return }
    // The next order of this truck loses its previous delivery
    if (saved.truck_id && saved.pu_date) refreshFollowingDeadheads({ truckId: saved.truck_id, fromDate: saved.pu_date, excludeOrderId: id, session })
    const auditInfo = { truck: trucks.find(t => t.id === truckId)?.name || null, rate: rate !== '' ? Number(rate) : null }
    if (affectsBalance) {
      logBalanceChange(session, {
        action: 'delete_order', entityType: 'order', entityId: id, entityName: orderNumber.trim() || null,
        truckId: saved.truck_id, cycleId: saved.cycle_id, balanceBefore, extraInfo: auditInfo,
      })
    } else {
      logAudit(session, { action: 'delete_order', entityType: 'order', entityId: id, entityName: orderNumber.trim() || null, extraInfo: auditInfo })
    }
    toast.success('Orden eliminada')
    isDrawer ? onClose?.() : navigate('/orders')
    // The list fades this order out and closes the gap
    if (isDrawer) onSaved?.(id, { deleted: true })
  }

  const hasPod = orderDocs.some(d => d.doc_type === 'POD')

  async function handlePodUpload(file) {
    if (!file) return
    if (!id || isNew) { toast.error('Guarda la orden primero'); return }
    setShowPodUpload(false)
    // Photo -> scanner (crop + clean up) first; canceled = nothing uploaded
    file = await scanFile(file)
    if (!file) return
    toast.info('Subiendo POD...')
    try {
      const ext = file.name.split('.').pop()
      const filePath = `${id}/POD_${Date.now()}.${ext}`
      const { error: upErr } = await supabase.storage.from('order-docs').upload(filePath, file)
      if (upErr) {
        console.error('POD storage upload error:', upErr)
        throw upErr
      }
      const { error: dbErr } = await supabase.from('order_documents').insert({
        order_id: id, doc_type: 'POD', file_name: file.name,
        file_path: filePath, file_size: file.size, mime_type: file.type,
      })
      if (dbErr) {
        console.error('POD db insert error:', dbErr)
        throw dbErr
      }
      await fetchDocs()
      toast.success('POD subido correctamente')
    } catch (err) {
      console.error('POD upload failed:', err)
      toast.error('Error subiendo POD: ' + (err.message || err.statusCode || 'Error desconocido'))
    }
  }

  async function handleStatusChange(newStatus) {
    // invoiced only via email send, not manual status change
    if (newStatus === 'invoiced') {
      if (!hasPod) {
        setShowPodUpload(true)
        toast.warning('Se requiere POD para facturar. Sube el Proof of Delivery.')
      } else {
        setShowInvoice(true)
      }
      return
    }
    // TONU — show price input modal
    if (newStatus === 'tonu') {
      setShowTonuModal(true)
      return
    }
    setStatus(newStatus)
    if (!isNew) {
      const updates = { status: newStatus }
      if (newStatus === 'paid') updates.paid = true
      if (newStatus !== 'paid' && newStatus !== 'tonu') updates.paid = false
      const saved = savedRef.current || {}
      const write = () => supabase.from('orders').update(updates).eq('id', id)
      if ('paid' in updates && !!saved.paid !== updates.paid) {
        await auditedBalanceWrite(session, {
          action: 'update_order', entityType: 'order', entityId: id, entityName: orderNumber.trim() || null,
          truckId: saved.truck_id, cycleId: saved.cycle_id,
          extraInfo: { truck: trucks.find(t => t.id === saved.truck_id)?.name || null, rate: saved.rate, status: newStatus, changes: { paid: { from: !!saved.paid, to: updates.paid }, status: { from: saved.status, to: newStatus } } },
        }, write)
      } else {
        await write()
      }
      savedRef.current = { ...saved, status: newStatus, ...('paid' in updates && { paid: updates.paid }) }
      // Order just became paid: if it has unpaid lumpers, ask whether they were paid too
      if (updates.paid === true && !saved.paid) {
        askLumpersOnOrderPaid(session, toast, {
          orderId: id, orderNumber: orderNumber.trim(), truckId: saved.truck_id, cycleId: saved.cycle_id,
          truckName: trucks.find(t => t.id === saved.truck_id)?.name,
        })
      }
    }
  }

  const rateNum = Number(rate) || 0
  const netoPreview = applyDiscount ? rateNum * (1 - (Number(discountPercent) || 0) / 100) : rateNum
  const selectedBroker = allBrokers.find(b => b.id === brokerId)
  const nextStatus = getNextStatus(status)

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-8 bg-gray-800 rounded w-64 animate-pulse" />
        <div className="h-96 bg-gray-800 rounded animate-pulse" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {scannerEl}
      {/* Header */}
      {/* One row on every screen: back + title (truncates) on the left, actions on
          the right. On phones the actions are equal-size icon buttons (they used to
          wrap under the title, left-aligned, with Eliminar between the others) */}
      <div className="relative flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button onClick={async () => {
            if (dirty) {
              const ok = await toast.confirm('Tienes cambios sin guardar. ¿Salir sin guardar?', { confirmText: 'Salir sin guardar', cancelText: 'Seguir editando', confirmClass: 'bg-orange-600 hover:bg-orange-500' })
              if (!ok) return
            }
            isDrawer ? onClose?.() : navigate('/orders')
          }} className="shrink-0 text-gray-400 hover:text-white transition-colors">
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              {isDrawer
                ? <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                : <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
              }
            </svg>
          </button>
          <h1 className="text-lg sm:text-xl font-bold text-white truncate min-w-0">
            {isNew ? 'Nueva Orden' : `Orden ${orderNumber}`}
          </h1>
        </div>
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Destructive action kept apart from the rest */}
          {!isNew && (
            <>
              <><InfoTip id="order.delete" /><button onClick={handleDelete} title="Eliminar orden" aria-label="Eliminar orden" className="h-8 w-8 sm:w-auto sm:px-3 inline-flex items-center justify-center gap-1.5 bg-red-600/15 text-red-400 rounded-lg text-xs font-medium hover:bg-red-600/30 transition-colors">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                </svg>
                <span className="hidden sm:inline">Eliminar</span>
              </button></>
              <span className="w-px h-5 bg-gray-700/70 mx-0.5" aria-hidden="true" />
            </>
          )}
          <><InfoTip id="order.scan" /><button
            type="button"
            onClick={() => scanRef.current?.click()}
            disabled={scanning}
            title="Escanear RC"
            aria-label="Escanear RC"
            className="h-8 w-8 sm:w-auto sm:px-3 inline-flex items-center justify-center gap-1.5 bg-purple-600/20 border border-purple-600/50 text-purple-300 rounded-lg text-xs font-medium hover:bg-purple-600/30 transition-colors disabled:opacity-50"
          >
            {scanning ? (
              <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            ) : (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 0 1 5.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 0 0-1.134-.175 2.31 2.31 0 0 1-1.64-1.055l-.822-1.316a2.192 2.192 0 0 0-1.736-1.039 48.774 48.774 0 0 0-5.232 0 2.192 2.192 0 0 0-1.736 1.039l-.821 1.316Z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z" />
              </svg>
            )}
            <span className="hidden sm:inline">{scanning ? 'Analizando...' : 'Escanear'}</span>
          </button></>
          <input ref={scanRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => handleScan(e.target.files[0])} />
          {!isNew && (status === 'invoiced' || status === 'paid' || status === 'tonu' || (status === 'delivered' && hasPod)) && (
            <><InfoTip id="order.invoice" /><button
              onClick={() => setShowInvoice(true)}
              title={status === 'delivered' ? 'Generar factura' : 'Ver invoice'}
              aria-label={status === 'delivered' ? 'Generar factura' : 'Ver invoice'}
              className="h-8 w-8 sm:w-auto sm:px-3 inline-flex items-center justify-center gap-1.5 bg-emerald-600/20 border border-emerald-600/50 text-emerald-400 rounded-lg text-xs font-medium hover:bg-emerald-600/30 transition-colors"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z" />
              </svg>
              <span className="hidden sm:inline">{status === 'delivered' ? 'Generar Factura' : 'Invoice'}</span>
            </button></>
          )}
          <><InfoTip id="order.save" /><button
            onClick={handleSave}
            disabled={saving}
            className="h-8 px-3 sm:px-4 inline-flex items-center bg-orange-600 text-white rounded-lg text-xs sm:text-sm font-medium hover:bg-orange-500 transition-colors disabled:opacity-50"
          >
            {saving ? (
              <>
                <span className="w-3 h-3 mr-1.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                Guardando...
              </>
            ) : 'Guardar'}
          </button></>
        </div>
      </div>

      {scanning && <RcScanProgress />}

      {/* Status bar — always visible at top */}
      <div className={`relative bg-gray-900 border rounded-xl p-3 ${isTerminalStatus(status) ? STATUS_CONFIG[status].border : 'border-gray-800'}`}>
        <span className="absolute -top-2 -right-2 z-10 rounded-full bg-gray-900"><InfoTip id="order.statusBar" /></span>
        {isTerminalStatus(status) ? (
          /* Terminal status display */
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className={`w-3 h-3 rounded-full ${status === 'tonu' ? 'bg-red-500' : 'bg-gray-500'}`} />
              <span className={`text-sm font-semibold ${STATUS_CONFIG[status].text}`}>{STATUS_CONFIG[status].label}</span>
              {status === 'tonu' && (
                <span className="text-xs bg-red-900/30 text-red-400 px-2 py-0.5 rounded-lg font-medium">
                  +{fmt(Number(rate) || 150)}
                </span>
              )}
            </div>
            <button
              onClick={() => handleStatusChange('booked')}
              className="px-3 py-1 bg-gray-800 text-gray-400 rounded-lg text-[11px] font-medium hover:text-white transition-colors"
            >
              Reactivar
            </button>
          </div>
        ) : (
          /* Normal flow progress bar */
          <div className="space-y-2">
            <div className="flex items-center gap-1">
              {STATUS_ORDER.map((s, i) => {
                const reached = STATUS_ORDER.indexOf(status) >= i
                const isCurrent = status === s
                const cfg = STATUS_CONFIG[s]
                const dotColors = { blue: 'bg-orange-500', yellow: 'bg-yellow-500', orange: 'bg-orange-500', cyan: 'bg-cyan-500', green: 'bg-emerald-500', violet: 'bg-violet-500' }
                const lineColors = { blue: 'bg-orange-500/50', yellow: 'bg-yellow-500/50', orange: 'bg-orange-500/50', cyan: 'bg-cyan-500/50', green: 'bg-emerald-500/50', violet: 'bg-violet-500/50' }
                return (
                  <div key={s} className="flex items-center flex-1">
                    <button
                      onClick={() => handleStatusChange(s)}
                      className="flex items-center gap-1 sm:gap-1.5 group"
                      title={cfg.label}
                    >
                      <div className={`w-2.5 sm:w-3 h-2.5 sm:h-3 rounded-full transition-all ${reached ? dotColors[cfg.color] : 'bg-gray-700'} ${isCurrent ? 'ring-2 ring-offset-1 ring-offset-gray-900 ring-' + cfg.color + '-500/50 scale-110' : ''}`} />
                      <span className={`text-[9px] sm:text-[11px] font-medium hidden sm:inline ${isCurrent ? cfg.text : reached ? 'text-gray-400' : 'text-gray-600'} group-hover:text-gray-300 transition-colors`}>
                        {cfg.label}
                      </span>
                    </button>
                    {i < STATUS_ORDER.length - 1 && (
                      <div className={`flex-1 h-0.5 mx-0.5 sm:mx-1 rounded ${reached && STATUS_ORDER.indexOf(status) > i ? lineColors[cfg.color] : 'bg-gray-800'}`} />
                    )}
                  </div>
                )
              })}
            </div>

            <div className="flex items-center justify-between gap-2">
              {/* Advance button */}
              {nextStatus ? (
                <button
                  onClick={() => handleStatusChange(nextStatus)}
                  className={`px-3 py-1 ${STATUS_CONFIG[nextStatus].bg} ${STATUS_CONFIG[nextStatus].text} border ${STATUS_CONFIG[nextStatus].border} rounded-lg text-[11px] font-medium hover:brightness-125 transition-all flex items-center gap-1`}
                >
                  {nextStatus === 'invoiced' ? 'Generar Factura' : STATUS_CONFIG[nextStatus].label}
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3" />
                  </svg>
                </button>
              ) : <div />}

              {/* Terminal status buttons */}
              <div className="flex gap-1">
                <button
                  onClick={() => handleStatusChange('tonu')}
                  className="px-2 py-1 bg-red-900/30 text-red-400 border border-red-800/40 rounded-lg text-[10px] font-medium hover:bg-red-900/50 transition-colors"
                  title="Truck Order Not Used"
                >
                  TONU
                </button>
                <button
                  onClick={() => handleStatusChange('canceled')}
                  className="px-2 py-1 bg-gray-800/60 text-gray-500 border border-gray-700/50 rounded-lg text-[10px] font-medium hover:text-gray-300 transition-colors"
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* POD Upload prompt */}
      {showPodUpload && (
        <div className="bg-orange-900/20 border border-orange-700/50 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2">
            <svg className="w-5 h-5 text-orange-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z" />
            </svg>
            <span className="text-sm font-medium text-orange-300">Se requiere POD para facturar</span>
          </div>
          <p className="text-xs text-gray-400">Sube el Proof of Delivery para poder marcar esta orden como facturada.</p>
          <div className="flex gap-2">
            <label className="px-3 py-1.5 bg-orange-600 text-white rounded-lg text-xs font-medium hover:bg-orange-500 transition-colors flex items-center gap-1.5 cursor-pointer">
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
              </svg>
              Subir POD
              <input type="file" accept="image/*,application/pdf" className="sr-only" onChange={(e) => { if (e.target.files[0]) handlePodUpload(e.target.files[0]) }} />
            </label>
            <button onClick={() => setShowPodUpload(false)} className="px-3 py-1.5 bg-gray-800 text-gray-400 rounded-lg text-xs hover:text-white transition-colors">
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* 2-column layout */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Left column — main content (2/3) */}
        <div className="lg:col-span-2 space-y-4">
          {/* Orden details */}
          <Section help="order.details" title="Detalles de Orden" open={sections.order} onToggle={() => toggle('order')}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Orden #" value={orderNumber} onChange={setOrderNumber} required />
              <Field label="Ref #" value={refNumber} onChange={setRefNumber} />

              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1">Camion</label>
                <CustomSelect
                  value={truckId}
                  onChange={async (val) => {
                    if (val) {
                      const activeCycle = await getActiveCycle(val)
                      if (!activeCycle) {
                        const t = trucks.find(x => x.id === val)
                        toast.warning(`El truck ${t?.number || ''} no tiene un ciclo activo. Abre un ciclo primero.`)
                        return
                      }
                      setCycleId(activeCycle.id)
                    } else {
                      setCycleId(null)
                    }
                    setTruckId(val)
                    const t = trucks.find(x => x.id === val)
                    if (t && !discountManualRef.current) setDiscountPercent(Number(t.discount_percent) || 0)
                    const assignedDriver = drivers.find(d => d.truck_id === val)
                    setDriverName(assignedDriver?.name || '')
                    setDriverId(assignedDriver?.id || null)
                    if (val && status === 'booked') setStatus('assigned')
                    if (!val && status === 'assigned') setStatus('booked')
                    if (val) autoCalculateRoute()
                  }}
                  options={[{ value: '', label: '-- Seleccionar --' }, ...trucks.map(t => ({ value: t.id, label: `${t.number} - ${t.name}` }))]}
                />
              </div>

              <DispatcherAutocomplete
                label="Dispatcher"
                value={dispatcher}
                onChange={setDispatcher}
                authDispatchers={authDispatchers}
                required={isNew}
                locked={isDispatcher}
              />

              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1">Tipo Equipo</label>
                <CustomSelect
                  value={equipmentType}
                  onChange={setEquipmentType}
                  options={[{ value: '', label: '-- Seleccionar --' }, ...EQUIPMENT_TYPES]}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1">Tipo Carga</label>
                <CustomSelect
                  value={loadType}
                  onChange={setLoadType}
                  options={[{ value: '', label: '-- Seleccionar --' }, ...LOAD_TYPES]}
                />
              </div>

              <Field label="Rate ($)" value={rate} onChange={setRate} type="number" step="0.01" required />
              <Field label="Miles" value={miles} onChange={setMiles} type="number" step="0.01" />
              <Field label="Dead Head" value={deadMiles} onChange={v => { dhManualRef.current = true; setDeadMiles(v) }} type="number" step="0.01" />

              {/* Discount toggle compact */}
              <div className={`sm:col-span-2 rounded-lg p-2.5 border transition-colors ${
                applyDiscount ? 'bg-orange-900/20 border-orange-800/40' : 'bg-gray-800/40 border-gray-700'
              }`}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <p className="text-xs font-medium text-gray-300 flex items-center gap-1">
                      Factoring
                      <span className={`inline-flex items-center rounded-md border px-1.5 ${applyDiscount ? 'border-orange-700/60 bg-gray-900/60' : 'border-gray-700 bg-gray-900/40 opacity-60'}`}>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          value={discountPercent}
                          disabled={!applyDiscount}
                          onChange={e => {
                            discountManualRef.current = true
                            const v = e.target.value
                            setDiscountPercent(v === '' ? '' : Math.max(0, Math.min(100, Number(v))))
                            if (!isNew) setDirty(true)
                          }}
                          aria-label="Porcentaje de descuento de factoring"
                          className="w-12 bg-transparent text-xs font-semibold text-orange-300 text-right py-0.5 focus:outline-none disabled:cursor-not-allowed"
                        />
                        <span className="text-orange-300/80">%</span>
                      </span>
                      <InfoTip id="order.discount" size={14} />
                    </p>
                    {rateNum > 0 && (
                      <p className="text-[11px] text-gray-500">
                        {fmt(rateNum)} → <span className="text-gray-400">{fmt(netoPreview)}</span>
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => { setApplyDiscount(v => !v); if (!isNew) setDirty(true) }}
                    className={`relative w-9 h-5 rounded-full transition-colors ${
                      applyDiscount ? 'bg-orange-500' : 'bg-gray-600'
                    }`}
                  >
                    <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                      applyDiscount ? 'translate-x-4' : 'translate-x-0'
                    }`} />
                  </button>
                </div>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-gray-400 mb-1">Notas</label>
                <textarea
                  value={invoiceNotes}
                  onChange={(e) => setInvoiceNotes(e.target.value)}
                  rows={2}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-gray-100 text-sm focus:outline-none focus:border-orange-500 resize-none"
                />
              </div>
            </div>
          </Section>

          {/* Stops */}
          <Section help="order.stops" title="Paradas" open={sections.stops} onToggle={() => toggle('stops')}>
            <div className="space-y-2">
              {stops.map((stop, idx) => (
                <div key={idx} className={`rounded-lg border p-2.5 ${
                  stop.type === 'pickup' ? 'border-blue-800/40 bg-blue-900/10' :
                  stop.type === 'delivery' ? 'border-green-800/40 bg-green-900/10' :
                  'border-gray-700 bg-gray-800/30'
                }`}>
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      {[
                        { value: 'pickup', label: 'Pickup', active: 'bg-blue-600/30 text-blue-300 border-blue-700/50' },
                        { value: 'delivery', label: 'Delivery', active: 'bg-green-600/30 text-green-300 border-green-700/50' },
                        { value: 'stop', label: 'Parada', active: 'bg-gray-700 text-gray-200 border-gray-600' },
                      ].map(opt => (
                        <button key={opt.value} type="button"
                          onClick={() => updateStop(idx, 'type', opt.value)}
                          className={`text-[11px] px-2 py-0.5 rounded font-medium border transition-colors ${stop.type === opt.value ? opt.active : 'border-transparent text-gray-500 hover:text-gray-300'}`}
                        >
                          {opt.label}
                        </button>
                      ))}
                      <span className="text-[10px] text-gray-600">#{idx + 1}</span>
                    </div>
                    {stops.length > 2 && (
                      <button onClick={() => removeStop(idx)} className="text-gray-600 hover:text-red-400 transition-colors">
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                        </svg>
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-6 gap-1.5">
                    {/* Row 1: Address + Location Name */}
                    <input placeholder="Direccion" value={stop.address || ''} onChange={(e) => updateStop(idx, 'address', e.target.value)} autoComplete="one-time-code"
                      className="col-span-3 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                    <input placeholder="Location Name" value={stop.location_name || ''} onChange={(e) => updateStop(idx, 'location_name', e.target.value)} autoComplete="one-time-code"
                      className="col-span-3 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                    {/* Row 2: City, State, Date, Time From, Time To, Schedule */}
                    <input placeholder="Ciudad" value={stop.city || ''} onChange={(e) => updateStop(idx, 'city', e.target.value)} autoComplete="one-time-code"
                      className="sel bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                    <input placeholder="ST" value={stop.state || ''} onChange={(e) => updateStop(idx, 'state', e.target.value)} autoComplete="one-time-code"
                      className="sel bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                    <DatePicker value={stop.date || ''} onChange={(v) => updateStop(idx, 'date', v)} placeholder="Fecha" />
                    <TimePicker title="Hora inicio" value={stop.time || ''}
                      onChange={(v) => {
                        updateStop(idx, 'time', v)
                        if (v && v === stop.time_end) updateStop(idx, 'schedule_type', 'appointment')
                        else if (v && stop.time_end && v !== stop.time_end) updateStop(idx, 'schedule_type', 'range')
                      }}
                    />
                    <TimePicker title="Hora fin" value={stop.time_end || ''}
                      onChange={(v) => {
                        updateStop(idx, 'time_end', v)
                        if (v && v === stop.time) updateStop(idx, 'schedule_type', 'appointment')
                        else if (v && stop.time && v !== stop.time) updateStop(idx, 'schedule_type', 'range')
                      }}
                    />
                    <button type="button" onClick={() => updateStop(idx, 'schedule_type', stop.schedule_type === 'appointment' ? 'range' : 'appointment')}
                      className={`px-1.5 py-1 rounded text-[10px] font-medium border transition-colors ${
                        stop.schedule_type === 'appointment'
                          ? 'bg-purple-900/40 text-purple-400 border-purple-700/50'
                          : 'bg-cyan-900/40 text-cyan-400 border-cyan-700/50'
                      }`}
                    >{stop.schedule_type === 'appointment' ? 'Cita' : 'Rango'}</button>
                    {/* Row 3: Ref + Notes */}
                    <input placeholder="Ref #" value={stop.ref_number || ''} onChange={(e) => updateStop(idx, 'ref_number', e.target.value)}
                      className="col-span-2 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                    <input placeholder="Notas" value={stop.notes || ''} onChange={(e) => updateStop(idx, 'notes', e.target.value)}
                      className="col-span-4 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 focus:outline-none focus:border-orange-500" />
                  </div>
                </div>
              ))}

              <div className="flex gap-2">
                <button
                  onClick={addStop}
                  className="flex-1 px-3 py-1.5 border border-dashed border-gray-700 rounded-lg text-xs text-gray-500 hover:text-gray-300 hover:border-gray-500 transition-colors"
                >
                  + Agregar Parada
                </button>
                <button
                  onClick={calculateRoute}
                  disabled={calculatingRoute}
                  className="px-4 py-1.5 bg-cyan-600/20 border border-cyan-600/50 text-cyan-300 rounded-lg text-xs font-medium hover:bg-cyan-600/30 transition-colors disabled:opacity-50 flex items-center gap-1.5"
                >
                  {calculatingRoute ? (
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 6.75V15m6-6v8.25m.503 3.498 4.875-2.437c.381-.19.622-.58.622-1.006V4.82c0-.836-.88-1.38-1.628-1.006l-3.869 1.934c-.317.159-.69.159-1.006 0L9.503 3.252a1.125 1.125 0 0 0-1.006 0L3.622 5.689C3.24 5.88 3 6.27 3 6.695V19.18c0 .836.88 1.38 1.628 1.006l3.869-1.934c.317-.159.69-.159 1.006 0l4.994 2.497c.317.158.69.158 1.006 0Z" />
                    </svg>
                  )}
                  {calculatingRoute ? 'Calculando...' : 'Calcular Ruta'}
                </button>
              </div>

              {/* Route result */}
              {routeInfo && (
                <div className="bg-cyan-900/20 border border-cyan-800/40 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <svg className="w-4 h-4 text-cyan-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
                    </svg>
                    <span className="text-xs text-cyan-400 font-medium">Ruta truck calculada</span>
                  </div>
                  <div className="flex gap-4 text-xs">
                    <div>
                      <span className="text-gray-500">Loaded:</span>
                      <span className="text-white font-semibold ml-1">{routeInfo.totalMiles.toLocaleString()} mi</span>
                    </div>
                    <div>
                      <span className="text-gray-500">Tiempo:</span>
                      <span className="text-gray-300 ml-1">{formatDuration(routeInfo.totalMinutes)}</span>
                    </div>
                    {routeInfo.legs && routeInfo.legs.length > 1 && (
                      <div>
                        <span className="text-gray-500">Tramos:</span>
                        <span className="text-gray-300 ml-1">{routeInfo.legs.length}</span>
                      </div>
                    )}
                  </div>
                  {dhInfo && (
                    <div className="flex gap-4 text-xs border-t border-cyan-800/30 pt-2 mt-1">
                      <div>
                        <span className="text-gray-500">Dead Head:</span>
                        <span className="text-orange-400 font-semibold ml-1">{dhInfo.distanceMiles.toLocaleString()} mi</span>
                      </div>
                      <div>
                        <span className="text-gray-500">Tiempo DH:</span>
                        <span className="text-gray-300 ml-1">{formatDuration(dhInfo.durationMinutes)}</span>
                      </div>
                      {dhInfo.from && (
                        <div className="min-w-0 truncate">
                          <span className="text-gray-500">Desde:</span>
                          <span className="text-gray-300 ml-1">{dhInfo.from}{dhInfo.prevOrderNumber ? ` (orden #${dhInfo.prevOrderNumber})` : ''}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Miles fields */}
              <div className="grid grid-cols-2 gap-3 pt-1">
                <Field label="Loaded Miles" value={miles} onChange={setMiles} type="number" step="0.01" />
                <Field label="Dead Head Miles" value={deadMiles} onChange={v => { dhManualRef.current = true; setDeadMiles(v) }} type="number" step="0.01" />
              </div>
            </div>
          </Section>

          {/* Lumper — receipts we paid on this load; never changes the load's value */}
          {isNew ? (
            <div className="bg-gray-900 border border-gray-800 rounded-xl px-4 py-2.5 flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white">Lumper</h2>
              <InfoTip id="order.lumper" />
              <span className="text-[11px] text-gray-600">Guarda la orden para poder agregar lumpers con su recibo</span>
            </div>
          ) : (
            <OrderLumpers
              orderId={id}
              orderNumber={orderNumber}
              truckId={savedRef.current?.truck_id ?? (truckId || null)}
              cycleId={savedRef.current?.cycle_id ?? cycleId}
              truckName={trucks.find(t => t.id === (savedRef.current?.truck_id ?? truckId))?.name}
              // Same % the balances use: the order's saved one, else the truck's
              discountPct={Number(savedRef.current?.discount_percent) || Number(trucks.find(t => t.id === (savedRef.current?.truck_id ?? truckId))?.discount_percent) || 13}
              onChange={() => clearInvoiceCache(id)}
            />
          )}

          {/* Invoicing */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5">
              <div className="flex items-center gap-1.5"><InfoTip id="order.invoicing" /><button onClick={() => toggle('invoicing')} className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-white">Invoicing</h2>
              </button></div>
              <div className="flex items-center gap-2">
                <button onClick={() => setInvoiceItems(prev => [...prev, emptyInvoiceItem()])}
                  className="text-blue-400 text-xs font-medium hover:text-orange-300 transition-colors flex items-center gap-1">
                  + Add Line Item
                </button>
                <button onClick={() => toggle('invoicing')} className="text-gray-500">
                  <svg className={`w-4 h-4 transition-transform ${sections.invoicing ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
                  </svg>
                </button>
              </div>
            </div>
            {sections.invoicing && (
              <div className="px-4 pb-4 space-y-3">
                <div className="text-xs text-gray-500 cursor-pointer" onClick={() => { if (!specialInstructions) setSpecialInstructions(' ') }}>
                  <p className="font-medium text-gray-400">Invoice Note</p>
                  {specialInstructions ? (
                    <textarea value={specialInstructions} onChange={(e) => setSpecialInstructions(e.target.value)}
                      rows={2} className="w-full mt-1 bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 resize-none" />
                  ) : (
                    <p className="text-gray-600 text-[11px]">Click to add special instructions or notes related to the invoice</p>
                  )}
                </div>

                {invoiceItems.length > 0 && (
                  <div className="border border-gray-700 rounded-lg overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-gray-500 bg-gray-800/50">
                          <th className="px-3 py-2">PAY ITEM</th>
                          <th className="px-3 py-2" colSpan={2}>UNITS</th>
                          <th className="px-3 py-2">RATE</th>
                          <th className="px-3 py-2 text-right">TOTAL</th>
                          <th className="py-2 w-8"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {invoiceItems.map((item, idx) => (
                          <tr key={idx} className="border-t border-gray-700">
                            <td className="px-3 py-2">
                              <CustomSelect compact value={item.pay_item}
                                onChange={(v) => { const u = [...invoiceItems]; u[idx] = { ...u[idx], pay_item: v }; setInvoiceItems(u) }}
                                options={INVOICE_ITEM_TYPES}
                              />
                            </td>
                            <td className="py-2 pl-3">
                              <CustomSelect compact value={item.units_type}
                                onChange={(v) => { const u = [...invoiceItems]; u[idx] = { ...u[idx], units_type: v }; setInvoiceItems(u) }}
                                options={UNITS_TYPES}
                              />
                            </td>
                            <td className="py-2 px-1">
                              <input type="number" value={item.units} onChange={(e) => {
                                const u = [...invoiceItems]; const units = Number(e.target.value) || 0
                                u[idx] = { ...u[idx], units, total: units * (Number(u[idx].rate) || 0) }; setInvoiceItems(u)
                              }} className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 text-right w-12 focus:outline-none focus:border-orange-500" />
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex items-center">
                                <span className="text-gray-600 text-xs mr-1">$</span>
                                <input type="number" step="0.01" value={item.rate} onChange={(e) => {
                                  const u = [...invoiceItems]; const rate = Number(e.target.value) || 0
                                  u[idx] = { ...u[idx], rate, total: (Number(u[idx].units) || 1) * rate }; setInvoiceItems(u)
                                }} className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 text-right w-20 focus:outline-none focus:border-orange-500" />
                              </div>
                            </td>
                            <td className="px-3 py-2 text-right text-white font-medium">
                              {fmt(Number(item.total) || 0)}
                            </td>
                            <td className="py-2 pr-2">
                              <button onClick={() => setInvoiceItems(prev => prev.filter((_, i) => i !== idx))}
                                className="text-gray-600 hover:text-red-400 transition-colors p-1">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                                </svg>
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="flex justify-end px-3 py-2 bg-gray-800/30 border-t border-gray-700">
                      <span className="text-xs text-gray-500">Total:</span>
                      <span className="text-sm text-green-400 font-semibold ml-2">
                        {fmt(invoiceItems.reduce((s, p) => s + (Number(p.total) || 0), 0))}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Commodities */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5">
              <div className="flex items-center gap-1.5"><InfoTip id="order.commodities" /><button onClick={() => toggle('commodities')} className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-white">Commodities</h2>
              </button></div>
              <div className="flex items-center gap-2">
                <button onClick={() => setCommodities(prev => [...prev, emptyCommodity()])}
                  className="text-blue-400 text-xs font-medium hover:text-orange-300 transition-colors flex items-center gap-1">
                  + Add Commodity
                </button>
                <button onClick={() => toggle('commodities')} className="text-gray-500">
                  <svg className={`w-4 h-4 transition-transform ${sections.commodities ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
                  </svg>
                </button>
              </div>
            </div>
            {sections.commodities && (
              <div className="px-4 pb-4">
                {commodities.length > 0 ? (
                  <div className="border border-gray-700 rounded-lg overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-gray-500 bg-gray-800/50">
                          <th className="px-3 py-2">NAME</th>
                          <th className="px-3 py-2">QTY</th>
                          <th className="px-3 py-2">TYPE</th>
                          <th className="px-3 py-2">DIMENSIONS</th>
                          <th className="px-3 py-2">WEIGHT</th>
                          <th className="py-2 w-8"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {commodities.map((item, idx) => (
                          <tr key={idx} className="border-t border-gray-700">
                            <td className="px-3 py-2">
                              <input value={item.name} onChange={(e) => {
                                const u = [...commodities]; u[idx] = { ...u[idx], name: e.target.value }; setCommodities(u)
                              }} className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 w-full focus:outline-none focus:border-orange-500" />
                            </td>
                            <td className="px-3 py-2">
                              <input type="number" value={item.qty} onChange={(e) => {
                                const u = [...commodities]; u[idx] = { ...u[idx], qty: e.target.value }; setCommodities(u)
                              }} className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 text-right w-12 focus:outline-none focus:border-orange-500" />
                            </td>
                            <td className="px-3 py-2">
                              <CustomSelect compact value={item.type}
                                onChange={(v) => { const u = [...commodities]; u[idx] = { ...u[idx], type: v }; setCommodities(u) }}
                                options={COMMODITY_TYPES}
                              />
                            </td>
                            <td className="px-3 py-2">
                              <input value={item.dimensions} onChange={(e) => {
                                const u = [...commodities]; u[idx] = { ...u[idx], dimensions: e.target.value }; setCommodities(u)
                              }} placeholder="- x - x -"
                                className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 w-24 focus:outline-none focus:border-orange-500" />
                            </td>
                            <td className="px-3 py-2">
                              <input type="number" step="0.1" value={item.weight} onChange={(e) => {
                                const u = [...commodities]; u[idx] = { ...u[idx], weight: e.target.value }; setCommodities(u)
                              }} placeholder="lbs"
                                className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-100 text-right w-24 focus:outline-none focus:border-orange-500" />
                            </td>
                            <td className="py-2 pr-2">
                              <button onClick={() => setCommodities(prev => prev.filter((_, i) => i !== idx))}
                                className="text-gray-600 hover:text-red-400 transition-colors p-1">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                                </svg>
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="flex justify-end px-3 py-2 bg-gray-800/30 border-t border-gray-700">
                      <span className="text-xs text-gray-500">Total:</span>
                      <span className="text-sm text-gray-300 font-semibold ml-2">
                        {commodities.reduce((s, c) => s + (Number(c.weight) || 0), 0).toLocaleString()} Lb
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-gray-600 text-center py-3">Sin commodities.</p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right column — sidebar (1/3) */}
        <div className="space-y-4">
          {/* Quick info card */}
          <div className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-1.5">Resumen<InfoTip id="order.summary" size={14} /></h3>
            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Rate</span>
                <span className="text-green-400 font-semibold">{fmt(rateNum)}</span>
              </div>
              {applyDiscount && rateNum > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500">Neto</span>
                  <span className="text-gray-300 font-medium">{fmt(netoPreview)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Miles</span>
                <span className="text-gray-300">{Number(miles || 0).toLocaleString()}</span>
              </div>
              {Number(deadMiles || 0) > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500">Dead Head</span>
                  <span className="text-gray-500">{Number(deadMiles).toLocaleString()}</span>
                </div>
              )}
              {rateNum > 0 && Number(miles) > 0 && (
                <>
                  <div className="border-t border-gray-800 pt-2 flex justify-between text-sm">
                    <span className="text-gray-500">RPM</span>
                    <span className="text-blue-400 font-medium">${(netoPreview / Number(miles)).toFixed(2)}</span>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Broker section */}
          <Section help="order.client" title="Cliente / Broker" open={sections.client} onToggle={() => toggle('client')}>
            <div className="space-y-3">
              {/* Selected broker display */}
              {selectedBroker && !showNewBroker ? (
                <div className="bg-gray-800/50 border border-gray-700 rounded-lg p-3">
                  <div className="flex items-start justify-between">
                    <div>
                      <p className="text-sm font-medium text-white">{selectedBroker.name}</p>
                      <div className="mt-1 space-y-0.5 text-[11px] text-gray-400">
                        <div className="flex items-center gap-1 min-w-0">
                          <span className="shrink-0">MC#</span>
                          <input
                            type="text"
                            value={mcInput}
                            onChange={(e) => { setMcInput(e.target.value); setDirty(true) }}
                            placeholder={mcSearching ? 'Buscando...' : 'Obligatorio'}
                            title="Requerido para subir RC. Se guarda automaticamente."
                            className={`bg-transparent border-b outline-none px-0.5 text-[11px] flex-1 min-w-0 ${mcInput ? 'border-gray-700 text-gray-300 focus:border-orange-500' : 'border-red-800 text-red-400 placeholder-red-800/70 focus:border-red-500'}`}
                          />
                          {mcSearching && !mcInput && (
                            <span className="shrink-0 flex items-center gap-1 text-[10px] text-orange-400" title="Buscando MC# automaticamente (FMCSA)">
                              <svg className="w-2.5 h-2.5 animate-spin" viewBox="0 0 24 24" fill="none">
                                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                              </svg>
                              Buscando
                            </span>
                          )}
                        </div>
                        {selectedBroker.dot_number && <div>DOT# <span className="text-gray-300">{selectedBroker.dot_number}</span></div>}
                        {selectedBroker.phone && <div>Tel: <span className="text-gray-300">{selectedBroker.phone}</span></div>}
                      </div>
                    </div>
                    <button onClick={() => { setBrokerId(''); setBrokerEmail(''); setShowNewBroker(true) }} className="text-gray-600 hover:text-red-400 transition-colors p-0.5" title="Cambiar broker">
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                  {/* Email de contacto para esta orden */}
                  <div className="mt-2 pt-2 border-t border-gray-700/50">
                    <label className="text-[10px] text-gray-500 uppercase font-semibold">Email contacto (esta orden)</label>
                    <input
                      type="email"
                      value={brokerEmail}
                      onChange={e => { setBrokerEmail(e.target.value); setDirty(true) }}
                      placeholder={selectedBroker.email || 'Email del broker para esta orden'}
                      className="w-full mt-1 bg-gray-800 border border-gray-700 rounded px-2.5 py-1.5 text-xs text-gray-200 focus:border-orange-500 focus:outline-none placeholder-gray-600"
                    />
                  </div>
                </div>
              ) : !showNewBroker ? (
                <button
                  onClick={() => setShowNewBroker(true)}
                  className="w-full py-2 border border-dashed border-gray-700 rounded-lg text-xs text-gray-500 hover:text-gray-300 hover:border-gray-600 transition-colors"
                >
                  + Asignar Broker
                </button>
              ) : null}

              {showNewBroker && (
                <div className="bg-gray-900 border border-gray-800 rounded-lg p-3 space-y-2">
                  {/* FMCSA autocomplete search */}
                  <div className="relative">
                    <div className="flex items-center gap-1.5 bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5">
                      <svg className="w-3.5 h-3.5 text-gray-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
                      </svg>
                      <input
                        placeholder="Buscar broker..."
                        autoComplete="one-time-code"
                        value={newBroker.name}
                        onChange={(e) => {
                          const val = e.target.value
                          setNewBroker(p => ({ ...p, name: val }))
                          clearTimeout(fmcsaTimer.current)
                          if (val.length >= 2) {
                            // Instant: search local brokers first
                            const q = val.toLowerCase()
                            const localResults = allBrokers
                              .filter(b => b.name.toLowerCase().includes(q) || (b.mc_number || '').includes(q) || (b.dot_number || '').includes(q))
                              .slice(0, 5)
                              .map(b => ({ ...b, _local: true, status: 'Local' }))
                            setFmcsaSuggestions(localResults)

                            // Then FMCSA in background (debounced)
                            if (val.length >= 3) {
                              setFmcsaSearching(true)
                              fmcsaTimer.current = setTimeout(async () => {
                                try {
                                  const num = val.replace(/[^\d]/g, '')
                                  let fmcsaResults = []
                                  if (num.length >= 5) {
                                    const [mcResult, dotResult] = await Promise.all([
                                      lookupByMc(num),
                                      lookupByDot(num),
                                    ])
                                    fmcsaResults = [mcResult, dotResult].filter(Boolean)
                                  }
                                  if (fmcsaResults.length === 0) {
                                    fmcsaResults = await searchByName(val)
                                  }
                                  // Merge: local first, then FMCSA (skip duplicates)
                                  const localNames = new Set(localResults.map(l => l.name.toLowerCase()))
                                  const merged = [...localResults, ...fmcsaResults.filter(f => !localNames.has(f.name.toLowerCase()))]
                                  setFmcsaSuggestions(merged)
                                } catch { /* silent */ }
                                setFmcsaSearching(false)
                              }, 600)
                            }
                          } else {
                            setFmcsaSuggestions([])
                            setFmcsaSearching(false)
                          }
                        }}
                        className="flex-1 bg-transparent text-gray-100 text-xs focus:outline-none placeholder-gray-600"
                      />
                      {fmcsaSearching && (
                        <svg className="w-3 h-3 text-cyan-400 animate-spin shrink-0" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                      )}
                    </div>

                    {/* Suggestions dropdown */}
                    {fmcsaSuggestions.length > 0 && (
                      <div className="absolute z-50 left-0 right-0 mt-1 bg-gray-800 border border-gray-600 rounded-lg shadow-xl max-h-48 overflow-y-auto">
                        {fmcsaSuggestions.map((s, i) => (
                          <button
                            key={i}
                            onClick={() => {
                              if (s._local && s.id) {
                                // Local broker — select directly
                                setBrokerId(s.id)
                                setShowNewBroker(false)
                                setFmcsaSuggestions([])
                                toast.success(`Broker seleccionado: ${s.name}`)
                              } else {
                                setNewBroker(p => ({
                                  ...p,
                                  name: s.name,
                                  mc_number: s.mc_number || p.mc_number,
                                  dot_number: s.dot_number || p.dot_number,
                                  phone: s.phone || p.phone,
                                  address: s.address || p.address,
                                }))
                                setFmcsaSuggestions([])
                                toast.success(`${s.name} — ${s.status}`)
                              }
                            }}
                            className="w-full text-left px-3 py-2 hover:bg-gray-700/50 transition-colors border-b border-gray-700/50 last:border-0"
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-xs text-white font-medium">{s.name}</span>
                              <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                                s._local ? 'bg-orange-900/40 text-orange-400'
                                : s.status === 'Authorized' ? 'bg-emerald-900/40 text-emerald-400'
                                : 'bg-red-900/40 text-red-400'
                              }`}>
                                {s._local ? 'Guardado' : s.status}
                              </span>
                            </div>
                            <div className="flex gap-3 mt-0.5 text-[10px] text-gray-500">
                              {s.mc_number && <span>MC# {s.mc_number}</span>}
                              {s.dot_number && <span>DOT# {s.dot_number}</span>}
                              {s.city && <span>{s.city}, {s.state}</span>}
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Detail fields */}
                  <div className="grid grid-cols-2 gap-1.5">
                    <input placeholder="MC #" value={newBroker.mc_number} autoComplete="one-time-code"
                      onChange={(e) => setNewBroker(p => ({ ...p, mc_number: e.target.value }))}
                      className="bg-gray-800 border border-gray-700/50 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 placeholder-gray-600" />
                    <input placeholder="DOT #" value={newBroker.dot_number} autoComplete="one-time-code"
                      onChange={(e) => setNewBroker(p => ({ ...p, dot_number: e.target.value }))}
                      className="bg-gray-800 border border-gray-700/50 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 placeholder-gray-600" />
                  </div>
                  <input placeholder="Telefono" value={newBroker.phone} autoComplete="one-time-code"
                    onChange={(e) => setNewBroker(p => ({ ...p, phone: e.target.value }))}
                    className="w-full bg-gray-800 border border-gray-700/50 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 placeholder-gray-600" />
                  <input placeholder="Email" value={newBroker.email} autoComplete="one-time-code"
                    onChange={(e) => setNewBroker(p => ({ ...p, email: e.target.value }))}
                    className="w-full bg-gray-800 border border-gray-700/50 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 placeholder-gray-600" />
                  <input placeholder="Direccion" value={newBroker.address} autoComplete="one-time-code"
                    onChange={(e) => setNewBroker(p => ({ ...p, address: e.target.value }))}
                    className="w-full bg-gray-800 border border-gray-700/50 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 placeholder-gray-600" />

                  <div className="flex gap-2 justify-end pt-1">
                    <button onClick={() => { setShowNewBroker(false); setFmcsaSuggestions([]) }} className="px-3 py-1.5 text-xs text-gray-500 hover:text-white transition-colors">Cancelar</button>
                    <button onClick={createBroker} className="px-3 py-1.5 bg-orange-600 text-white rounded-lg text-xs font-medium hover:bg-orange-500 transition-colors">Crear</button>
                  </div>
                </div>
              )}
            </div>
          </Section>

          {/* Route preview: every stop in order (pickup orange, delivery green, extra stop blue) */}
          {(() => {
            const STOP_STYLE = {
              pickup: { dot: 'bg-orange-500', text: 'text-orange-400', label: 'Pickup' },
              delivery: { dot: 'bg-emerald-500', text: 'text-emerald-400', label: 'Delivery' },
              stop: { dot: 'bg-sky-500', text: 'text-sky-400', label: 'Parada' },
            }
            let route = stops
              .filter(st => st.city?.trim())
              .map(st => ({
                type: st.type,
                place: st.state?.trim() ? `${st.city.trim()}, ${st.state.trim()}` : st.city.trim(),
                date: st.date,
              }))
            // No stop has a city yet: fall back to the order's origin and destination
            if (route.length === 0 && (puCity || doCity)) {
              route = [
                { type: 'pickup', place: puCity || '-', date: puDate },
                { type: 'delivery', place: doCity || '-', date: doDate },
              ]
            }
            if (route.length === 0) return null
            return (
              <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3 flex items-center gap-1.5">Ruta<InfoTip id="order.route" size={14} /></h3>
                <div>
                  {route.map((st, i) => {
                    const style = STOP_STYLE[st.type] || STOP_STYLE.stop
                    return (
                      <div key={i} className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <span className={`w-2.5 h-2.5 rounded-full mt-1.5 shrink-0 ${style.dot}`} />
                          {i < route.length - 1 && <span className="w-0.5 flex-1 bg-gray-700 my-1" />}
                        </div>
                        <div className={i < route.length - 1 ? 'pb-3' : ''}>
                          <p className="text-sm text-gray-200">
                            {st.place}
                            <span className={`ml-2 text-[10px] font-semibold uppercase tracking-wide ${style.text}`}>{style.label}</span>
                          </p>
                          <p className="text-[11px] text-gray-600">{st.date || 'Sin fecha'}</p>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })()}

          {/* Documents panel — existing orders */}
          {!isNew && <OrderDocuments orderId={id} onDocsChange={fetchDocs} mcNumber={(mcInput || newBroker.mc_number || '').trim()} />}

          {/* RC upload + preview — new orders */}
          {isNew && (
            <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-800">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-1.5">Rate Confirmation<InfoTip id="order.rc" size={14} /></h3>
              </div>

              {!rcPreviewUrl ? (
                <div
                  className="p-4"
                  onDragEnter={(e) => { e.preventDefault(); e.stopPropagation(); rcDragCounter.current++; setRcDragging(true) }}
                  onDragOver={(e) => { e.preventDefault(); e.stopPropagation() }}
                  onDragLeave={(e) => { e.preventDefault(); e.stopPropagation(); rcDragCounter.current--; if (rcDragCounter.current === 0) setRcDragging(false) }}
                  onDrop={(e) => { e.preventDefault(); e.stopPropagation(); rcDragCounter.current = 0; setRcDragging(false); const f = e.dataTransfer.files[0]; if (f) handleRcFile(f) }}
                >
                  <button
                    onClick={() => rcFileRef.current?.click()}
                    className={`w-full py-8 border-2 border-dashed rounded-lg flex flex-col items-center gap-2 transition-colors ${
                      rcDragging
                        ? 'border-orange-500 bg-orange-600/10 text-blue-300'
                        : 'border-gray-700 text-gray-500 hover:text-gray-300 hover:border-gray-500'
                    }`}
                  >
                    <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
                    </svg>
                    <span className="text-xs font-medium">{rcDragging ? 'Soltar archivo aqui' : 'Subir Rate Confirmation'}</span>
                    <span className="text-[10px] text-gray-600">Arrastra o haz click — Imagen o PDF</span>
                  </button>
                  <input
                    ref={rcFileRef}
                    type="file"
                    accept="image/*,application/pdf"
                    className="hidden"
                    onChange={(e) => handleRcFile(e.target.files[0])}
                  />
                </div>
              ) : (
                <div>
                  <div className="px-4 py-2 flex items-center justify-between bg-gray-800/30">
                    <div className="flex items-center gap-2">
                      <span className="w-1.5 h-1.5 rounded-full bg-blue-400" />
                      <span className="text-[11px] text-blue-400 font-semibold">RC</span>
                      <span className="text-[10px] text-gray-500 truncate max-w-[120px]">{rcFile?.name}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => setRcFullscreen(true)}
                        className="p-1 text-gray-600 hover:text-cyan-400 transition-colors"
                        title="Ver grande"
                      >
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178Z" />
                          <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                        </svg>
                      </button>
                      <button
                        onClick={() => { rcFileRef.current?.click() }}
                        className="p-1 text-gray-600 hover:text-orange-400 transition-colors"
                        title="Cambiar archivo"
                      >
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182" />
                        </svg>
                      </button>
                      <button
                        onClick={() => { setRcFile(null); setRcPreviewUrl(null) }}
                        className="p-1 text-gray-600 hover:text-red-400 transition-colors"
                        title="Quitar"
                      >
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>
                    <input
                      ref={rcFileRef}
                      type="file"
                      accept="image/*,application/pdf"
                      className="hidden"
                      onChange={(e) => { if (e.target.files[0]) handleRcFile(e.target.files[0]) }}
                    />
                  </div>
                  <div className="relative p-2 bg-gray-950">
                    {scanning && <RcScanProgress overlay />}
                    {rcFile?.type?.startsWith('image/') ? (
                      <img src={rcPreviewUrl} alt="Rate Confirmation" className="w-full rounded border border-gray-800" />
                    ) : (
                      <PdfViewer url={rcPreviewUrl} className="w-full h-[400px] border border-gray-800" />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Company info for invoice */}
          <CompanyInfoSidebar />
        </div>
      </div>

      {/* RC Fullscreen viewer */}
      {rcFullscreen && rcPreviewUrl && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={() => setRcFullscreen(false)}>
          <div className="relative w-full max-w-5xl h-[90vh]" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={() => setRcFullscreen(false)}
              className="absolute -top-10 right-0 text-gray-400 hover:text-white transition-colors flex items-center gap-1.5"
            >
              <span className="text-xs">Cerrar</span>
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
              </svg>
            </button>
            {rcFile?.type?.startsWith('image/') ? (
              <img src={rcPreviewUrl} alt="Rate Confirmation" className="w-full h-full object-contain rounded-lg" />
            ) : (
              <PdfViewer url={rcPreviewUrl} className="w-full h-full rounded-lg border border-gray-700" />
            )}
          </div>
        </div>
      )}

      {/* TONU price modal */}
      {showTonuModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-gray-900 border border-gray-700 rounded-xl p-5 w-full max-w-sm space-y-4">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded-full bg-red-500" />
              <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">TONU — Truck Order Not Used<InfoTip id="order.tonu" size={14} /></h3>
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
              <button
                onClick={() => { setShowTonuModal(false); setTonuPrice('150') }}
                className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancelar
              </button>
              <button
                onClick={async () => {
                  const price = Number(tonuPrice) || 150
                  setStatus('tonu')
                  setRate(String(price))
                  setApplyDiscount(false)
                  if (!isNew) {
                    const saved = savedRef.current || {}
                    await auditedBalanceWrite(session, {
                      action: 'update_order', entityType: 'order', entityId: id, entityName: orderNumber.trim() || null,
                      truckId: saved.truck_id, cycleId: saved.cycle_id,
                      extraInfo: {
                        truck: trucks.find(t => t.id === saved.truck_id)?.name || null, rate: price, status: 'tonu',
                        changes: { status: { from: saved.status, to: 'tonu' }, rate: { from: saved.rate, to: price }, paid: { from: !!saved.paid, to: true }, apply_discount: { from: saved.apply_discount, to: false } },
                      },
                    }, () => supabase.from('orders').update({ status: 'tonu', rate: price, apply_discount: false, paid: true }).eq('id', id))
                    savedRef.current = { ...saved, status: 'tonu', rate: price, paid: true, apply_discount: false }
                  }
                  setShowTonuModal(false)
                  toast.success(`TONU aplicado — ${fmt(price)}`)
                }}
                className="px-4 py-2 bg-red-600 text-white text-sm rounded-lg font-medium hover:bg-red-500 transition-colors"
              >
                Aplicar TONU
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Invoice modal */}
      {showInvoice && <OrderInvoice orderId={id} onClose={() => setShowInvoice(false)} onEmailSent={async () => {
        if (status === 'delivered') {
          setStatus('invoiced')
          await supabase.from('orders').update({ status: 'invoiced' }).eq('id', id)
        }
      }} />}
    </div>
  )
}

// What the scanner is doing while it reads the RC (it takes 5-20s and the screen
// used to look frozen). The steps are paced by time, not real progress.
const RC_SCAN_STEPS = ['Leyendo el documento...', 'Buscando número de orden y broker...', 'Leyendo paradas y fechas...', 'Revisando rate y millas...', 'Casi listo...']

function RcScanProgress({ overlay = false }) {
  const [step, setStep] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setStep(s => Math.min(s + 1, RC_SCAN_STEPS.length - 1)), 3500)
    return () => clearInterval(t)
  }, [])
  const card = (
    <div className="flex items-center gap-3">
      <div className="relative w-9 h-9 shrink-0 rounded-lg bg-purple-600/15 border border-purple-500/40 flex items-center justify-center">
        <svg className="w-4.5 h-4.5 text-purple-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m5.231 13.481L15 17.25m-4.5-15H5.625c-.621 0-1.125.504-1.125 1.125v16.5c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Zm3.75 11.625a2.625 2.625 0 1 1-5.25 0 2.625 2.625 0 0 1 5.25 0Z" />
        </svg>
        <span className="absolute inset-0 rounded-lg border border-purple-400/60 animate-ping" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-purple-200">Escaneando el Rate Confirmation</p>
        <p key={step} className="text-xs text-gray-400 animate-tab-in truncate">{RC_SCAN_STEPS[step]} Los campos se llenan solos.</p>
        <div className="mt-2 h-1 rounded-full bg-gray-800 overflow-hidden">
          <div className="h-full w-1/3 rounded-full bg-purple-500 rc-scan-bar" />
        </div>
      </div>
    </div>
  )
  if (!overlay) {
    return <div role="status" aria-live="polite" className="bg-gray-900 border border-purple-700/40 rounded-xl p-3 animate-tab-in">{card}</div>
  }
  // Over the RC preview: dimmed document with a line sweeping down it
  return (
    <div role="status" className="absolute inset-0 z-10 rounded overflow-hidden" style={{ background: 'color-mix(in srgb, var(--color-gray-950) 55%, transparent)' }}>
      <div className="rc-scan-line absolute left-0 right-0 h-16" />
      <div className="absolute left-3 right-3 bottom-3 bg-gray-900/95 border border-purple-700/40 rounded-lg p-3 shadow-xl">{card}</div>
    </div>
  )
}

function Section({ title, open, onToggle, children, help }) {
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-gray-800/50 transition-colors cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          <h2 className="text-sm font-semibold text-white">{title}</h2>
          {help && <InfoTip id={help} />}
        </span>
        <svg className={`w-4 h-4 text-gray-500 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
        </svg>
      </div>
      {open && <div className="px-4 pb-4">{children}</div>}
    </div>
  )
}

function Field({ label, value, onChange, type = 'text', step, required }) {
  return (
    <div>
      <label className="block text-xs font-medium text-gray-400 mb-1">{label}{required ? ' *' : ''}</label>
      <input
        type={type}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="sel w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-gray-100 text-sm focus:outline-none focus:border-orange-500"
      />
    </div>
  )
}

function DispatcherAutocomplete({ label, value, onChange, authDispatchers, required, locked }) {
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef(null)

  // value is an email; display the name if found
  const displayName = useMemo(() => {
    if (!value) return ''
    const found = authDispatchers.find(d => d.email === value)
    return found ? found.name : value
  }, [value, authDispatchers])

  const [inputText, setInputText] = useState('')

  useEffect(() => {
    setInputText(displayName)
  }, [displayName])

  const suggestions = useMemo(() => {
    const term = inputText.trim().toLowerCase()
    // authDispatchers also resolves the name of an order already assigned to a super admin; he is just not offered
    const options = authDispatchers.filter(d => d.role !== 'super_admin')
    if (!term) return options.slice(0, 10)
    return options.filter(d =>
      d.name.toLowerCase().includes(term) || d.email.toLowerCase().includes(term)
    ).slice(0, 10)
  }, [inputText, authDispatchers])

  useEffect(() => {
    function handleClickOutside(e) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target)) {
        setOpen(false)
        setInputText(displayName)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [displayName])

  // Locked: dispatcher sees only their own name, can't change
  if (locked) {
    return (
      <div>
        <label className="block text-xs font-medium text-gray-400 mb-1">{label}</label>
        <div className="w-full bg-gray-800/50 border border-gray-700/50 rounded-lg px-3 py-1.5 text-sm text-gray-400 flex items-center gap-2">
          <svg className="w-3.5 h-3.5 text-gray-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z" />
          </svg>
          {displayName || value}
        </div>
      </div>
    )
  }

  return (
    <div ref={wrapperRef} className="relative">
      <label className="block text-xs font-medium text-gray-400 mb-1">{label}{required ? ' *' : ''}</label>
      <input
        type="text"
        value={inputText}
        onChange={(e) => { setInputText(e.target.value); setOpen(true) }}
        onFocus={() => { setInputText(''); setOpen(true) }}
        onClick={() => setOpen(true)}
        onBlur={() => { setOpen(false); setInputText(displayName) }}
        className="sel w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-gray-100 text-sm focus:outline-none focus:border-orange-500"
        required={required && !value}
        placeholder="Buscar dispatcher..."
      />
      {open && suggestions.length > 0 && (
        // mousedown is cancelled so picking an option never blurs the input: the old
        // blur handler ran 150ms later with the PREVIOUS name and put it back in the
        // box, so the first pick looked ignored and had to be repeated
        <div onMouseDown={e => e.preventDefault()} className="absolute z-20 mt-1 w-full bg-gray-800 border border-gray-700 rounded-lg shadow-lg max-h-48 overflow-y-auto">
          {suggestions.map(d => (
            <button
              key={d.email}
              type="button"
              onClick={() => { onChange(d.email); setInputText(d.name); setOpen(false) }}
              className="w-full text-left px-3 py-2 text-sm hover:bg-gray-700 first:rounded-t-lg last:rounded-b-lg"
            >
              <div className="text-gray-100 font-medium">{d.name}</div>
              <div className="text-gray-500 text-xs">{d.email}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function CompanyInfoSidebar() {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [dba, setDba] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    import('../lib/company').then(({ getCompanySettings }) => {
      getCompanySettings().then(s => {
        const info = s?.company_info || {}
        setName(info.company_name || '')
        setDba(info.dba || '')
      })
    })
  }, [])

  async function handleSave() {
    const { getCompanySettings, updateCompanyInfo } = await import('../lib/company')
    const s = await getCompanySettings()
    const info = { ...(s?.company_info || {}), company_name: name, dba }
    await updateCompanyInfo(info)
    setSaved(true)
    setTimeout(() => setSaved(false), 1500)
  }

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-gray-800/50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Invoice - Company</h3>
        </div>
        <svg className={`w-4 h-4 text-gray-500 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
        </svg>
      </button>
      {!open && (name || dba) && (
        <div className="px-4 pb-3">
          <p className="text-[11px] text-gray-400">{name}{dba ? ` — ${dba}` : ''}</p>
        </div>
      )}
      {open && (
        <div className="px-4 pb-4 space-y-2">
          <div>
            <label className="block text-[10px] text-gray-500 mb-1">Company Name</label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="ETG Moving Services"
              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500" />
          </div>
          <div>
            <label className="block text-[10px] text-gray-500 mb-1">DBA</label>
            <input value={dba} onChange={e => setDba(e.target.value)} placeholder="Driving Is Work LLC"
              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500" />
          </div>
          <div className="flex justify-end pt-1">
            {saved ? (
              <span className="text-[11px] text-green-400 flex items-center gap-1">
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
                Guardado
              </span>
            ) : (
              <button onClick={handleSave} className="px-3 py-1 bg-orange-600 text-white rounded-lg text-[11px] font-medium hover:bg-orange-500 transition-colors">
                Guardar
              </button>
            )}
          </div>
          <p className="text-[9px] text-gray-600">Aparece en el invoice como: {name || '...'} — {dba || '...'}</p>
        </div>
      )}
    </div>
  )
}

