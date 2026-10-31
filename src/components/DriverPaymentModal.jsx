import { useState, useEffect, useRef } from 'react'
import Avatar from './Avatar'
import { useNavigate } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { supabase } from '../lib/supabase'
import { fmt } from '../lib/orders'
import { useToast } from './Toast'
import { useAuth } from '../context/AuthContext'
import { getActiveCompanyId } from '../lib/company'
import { canDelete, isSuperAdmin } from '../lib/permissions'
import { downloadBase64Pdf } from '../lib/download'
import { htmlToPdfBase64 } from '../lib/pdf'
import { computeTruckBalance, logBalanceChange } from '../lib/balance'
import InfoTip from './InfoTip'
import { AdjustmentsEditor, AdjustmentsBreakdown } from './PaymentAdjustments'
import { cleanAdjustments, adjustmentsNet } from '../../api/_adjustments.js'
import { nextPaymentNumber } from '../lib/paymentNumbers'

const MODE_COLORS = {
  flat_rate:  { badge: 'bg-blue-900/30 text-blue-400 border-blue-800/40',   payout: 'text-blue-400',   payoutBg: 'bg-blue-600/15 border-blue-600/30' },
  percentage: { badge: 'bg-orange-900/30 text-orange-400 border-orange-800/40', payout: 'text-orange-400', payoutBg: 'bg-orange-600/15 border-orange-600/30' },
  per_mile:   { badge: 'bg-green-900/30 text-green-400 border-green-800/40',  payout: 'text-green-400',  payoutBg: 'bg-green-700/15 border-green-700/30' },
}

const MODE_LABELS = {
  flat_rate: { label: 'Flat Rate', desc: 'Monto fijo' },
  percentage: { label: 'Porcentaje', desc: '% del gross' },
  per_mile: { label: 'Por Milla', desc: '¢ por milla' },
}

function calcPayout(mode, rate, orders, isLease = false) {
  const gross = orders.reduce((s, o) => s + (Number(o.rate) || 0), 0)
  const totalMiles = orders.reduce((s, o) => s + (Number(o.miles) || 0) + (Number(o.dead_miles) || 0), 0)
  const r = Number(rate) || 0
  if (mode === 'flat_rate')  return r
  if (mode === 'percentage') return isLease ? gross - (gross * r / 100) : gross * r / 100
  if (mode === 'per_mile')   return totalMiles * r / 100
  return 0
}

function totalMilesOf(orders) {
  return orders.reduce((s, o) => s + (Number(o.miles) || 0) + (Number(o.dead_miles) || 0), 0)
}
function grossOf(orders) {
  return orders.reduce((s, o) => s + (Number(o.rate) || 0), 0)
}

function fmtDate(d) {
  if (!d) return '—'
  const [y, m, day] = d.split('-')
  return `${m}/${day}/${y}`
}
function fmtShort(d) {
  if (!d) return '—'
  const [, m, day] = d.split('-')
  return `${m}/${day}`
}

function useCountUp(target, duration = 500) {
  const [value, setValue] = useState(target)
  const prevRef = useRef(target)
  const rafRef = useRef(null)
  useEffect(() => {
    const from = prevRef.current
    if (from === target) return
    const start = performance.now()
    const tick = (now) => {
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
function AnimatedMoney({ value }) {
  const v = useCountUp(Number(value) || 0)
  return <>{fmt(v)}</>
}

export default function DriverPaymentModal({ driver, truck, onClose, highlightPaymentNumber, highlightOrderId }) {
  const { session } = useAuth()
  const navigate = useNavigate()
  const [activeHighlight, setActiveHighlight] = useState(highlightPaymentNumber || null)
  const [activeOrderHighlight, setActiveOrderHighlight] = useState(highlightOrderId || null)
  const highlightRef = useRef(null)
  const highlightOrderRef = useRef(null)
  const [payments, setPayments] = useState([])
  const [orders, setOrders] = useState([])       // disponibles (invoiced/paid)
  const [blockedOrders, setBlockedOrders] = useState([]) // no facturadas
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [showNew, setShowNew] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [sendingId, setSendingId] = useState(null)
  const [downloadingId, setDownloadingId] = useState(null)
  const [previewHtml, setPreviewHtml] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(null)
  const [expandedId, setExpandedId] = useState(null)
  const [orderSummaries, setOrderSummaries] = useState({}) // { [paymentId]: orders[] | 'loading' }
  const [activeCycleId, setActiveCycleId] = useState(null)
  const htmlCache = useRef({})
  const toast = useToast()

  const driverName = driver.name || ''
  const driverEmail = driver.email || ''
  const truckName = truck ? `${truck.name} #${truck.number}` : ''
  const isLease = driver.is_lease || truck?.is_lis || false

  useEffect(() => { fetchData() }, [])

  // Resalta el pago indicado (llegada desde el badge "#N" en Ordenes) por 3s, le hace scroll
  // y abre su resumen de ordenes automaticamente
  useEffect(() => {
    if (!activeHighlight || payments.length === 0) return
    highlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const match = payments.find(p => p.payment_number === activeHighlight)
    if (match && expandedId !== match.id) toggleExpand(match)
  }, [activeHighlight, payments])

  useEffect(() => {
    if (!activeHighlight) return
    const t = setTimeout(() => setActiveHighlight(null), 3000)
    return () => clearTimeout(t)
  }, [activeHighlight])

  // Resalta la orden especifica dentro del resumen, una vez que termina de cargar
  useEffect(() => {
    if (!activeOrderHighlight) return
    highlightOrderRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [activeOrderHighlight, orderSummaries])

  useEffect(() => {
    if (!activeOrderHighlight) return
    const t = setTimeout(() => setActiveOrderHighlight(null), 3000)
    return () => clearTimeout(t)
  }, [activeOrderHighlight])

  async function fetchData() {
    setLoading(true)

    // Get active cycle for this driver's truck
    let activeCycleId = null
    if (driver.truck_id) {
      const { data: cycleData } = await supabase
        .from('cycles')
        .select('id')
        .eq('truck_id', driver.truck_id)
        .eq('closed', false)
        .maybeSingle()
      activeCycleId = cycleData?.id || null
    }
    setActiveCycleId(activeCycleId)

    const [paymentsRes, ordersRes] = await Promise.all([
      (() => {
        let q = supabase.from('driver_payments')
          .select('*')
          .eq('driver_id', driver.id)
          .order('created_at', { ascending: false })
        const companyId = getActiveCompanyId()
        if (companyId) q = q.eq('company_id', companyId)
        return q
      })(),
      activeCycleId
        ? supabase.from('orders')
            .select('id, order_number, pu_city, do_city, pu_date, do_date, rate, miles, dead_miles, status, paid')
            // driver_id is the real connection to this driver's profile — it survives
            // a later name edit. driver_name (text) stays as a fallback for older
            // orders that predate driver_id, or that were never linked.
            .or(`driver_id.eq.${driver.id},driver_name.ilike.${driverName}`)
            .eq('cycle_id', activeCycleId)
            .in('status', ['booked', 'assigned', 'in_transit', 'delivered', 'invoiced', 'paid'])
            .order('pu_date', { ascending: false })
        : Promise.resolve({ data: [] }),
    ])

    const existingPayments = paymentsRes.data || []
    const usedIds = new Set(existingPayments.flatMap(p => p.order_ids || []))
    const notUsed = (ordersRes.data || []).filter(o => !usedIds.has(o.id))

    setPayments(existingPayments)
    setOrders(notUsed.filter(o => o.paid === true))
    setBlockedOrders(notUsed.filter(o => o.paid !== true))
    setLoading(false)
  }

  // Pay mode/rate come from driver profile (configured in Perfiles by super_admin)
  const payMode = driver.pay_mode || (isLease ? 'percentage' : '')
  const payRate = driver.pay_rate || 0
  const selectedOrders = orders.filter(o => selectedIds.has(o.id))
  const gross = grossOf(selectedOrders)
  const totalMiles = totalMilesOf(selectedOrders)
  // earned = what the loads pay (also the truck's Pago Chofer expense); payout adds the + / − adjustments
  const earned = payMode ? calcPayout(payMode, payRate, selectedOrders, isLease) : 0
  const [adjustments, setAdjustments] = useState([])
  const payout = earned + adjustmentsNet(cleanAdjustments(adjustments))

  function toggleOrder(id) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }
  function toggleAll() {
    if (selectedIds.size === orders.length) setSelectedIds(new Set())
    else setSelectedIds(new Set(orders.map(o => o.id)))
  }

  async function handleBlockedClick(order) {
    if (!isSuperAdmin(session)) return
    const ok = await toast.confirm(`La orden ${order.order_number || ''} aun no esta marcada como pagada. ¿Incluirla de todas formas en este pago?`, { confirmText: 'Incluir', confirmClass: 'bg-orange-600 hover:bg-orange-500' })
    if (!ok) return
    setBlockedOrders(prev => prev.filter(o => o.id !== order.id))
    setOrders(prev => [...prev, order])
    setSelectedIds(prev => new Set(prev).add(order.id))
  }

  async function savePayment() {
    if (!payMode) return toast.warning('Este conductor no tiene modo de pago configurado. Configúralo en Perfiles.')
    if (payMode !== 'flat_rate' && !selectedIds.size)
      return toast.warning('Selecciona al menos una orden')
    if (adjustments.some(a => Number(a.amount) > 0 && !String(a.description || '').trim())) return toast.warning('Escribe el motivo de cada ajuste (ej: Deuda préstamo)')
    if (payout < 0) return toast.warning('Los descuentos son mayores que el pago. Revisa los ajustes.')
    const adj = cleanAdjustments(adjustments)
    setSaving(true)

    const balanceBefore = (driver.truck_id && activeCycleId) ? await computeTruckBalance(driver.truck_id, activeCycleId) : null

    const today = new Date().toISOString().split('T')[0]
    let periodStart = today
    let periodEnd = today
    if (selectedOrders.length) {
      const sorted = [...selectedOrders].sort((a, b) => (a.pu_date || '') < (b.pu_date || '') ? -1 : 1)
      periodStart = sorted[0]?.pu_date || today
      periodEnd = sorted[sorted.length - 1]?.do_date || sorted[sorted.length - 1]?.pu_date || today
    }

    // From the database, not the screen's count (see lib/paymentNumbers.js)
    const paymentNumber = await nextPaymentNumber('driver_payments', 'driver_id', driver.id, payments.length + 1)

    const { data: newPayment, error } = await supabase.from('driver_payments').insert({
      driver_id: driver.id,
      driver_name: driverName,
      driver_email: driverEmail || null,
      truck_id: driver.truck_id || null,
      pay_mode: payMode,
      pay_rate: Number(payRate),
      gross_revenue: gross,
      total_miles: totalMiles,
      payout,
      pay_date: today,
      period_start: periodStart,
      period_end: periodEnd,
      order_ids: [...selectedIds],
      payment_number: paymentNumber,
      company_id: getActiveCompanyId(),
      // Only sent when there are some, so payments keep saving before 042 is run
      ...(adj.length && { adjustments: adj }),
    }).select().single()

    if (error) {
      toast.error(/adjustments/i.test(error.message || '') ? 'Para guardar ajustes (+/−) falta correr supabase/042_payment_adjustments.sql en Supabase.' : 'Error: ' + error.message)
      setSaving(false)
      return
    }

    // Reflejar el pago como gasto en el camion del conductor (categoria Pago Chofer,
    // ya la reconoce el balance del ciclo como debito separado)
    let newExpense = null
    if (driver.truck_id && activeCycleId) {
      const { data: expData, error: expError } = await supabase.from('expenses').insert({
        truck_id: driver.truck_id,
        cycle_id: activeCycleId,
        category: 'Pago Chofer',
        invoice_number: `#${newPayment.payment_number}`,
        description: `Settlement ${driverName} #${newPayment.payment_number}`,
        amount: earned, // the truck carries what the loads paid; + / − adjustments are only on the settlement
        date: today,
        period_start: periodStart,
        period_end: periodEnd,
        source_payment_type: 'driver',
        source_payment_id: newPayment.id,
        created_by_email: session?.user?.email || null,
        created_by_name: session?.user?.user_metadata?.name || null,
      }).select().single()
      if (expError) toast.error('El pago se guardo pero NO se registro en Gastos: ' + expError.message)
      else newExpense = expData
    } else if (!activeCycleId) {
      toast.warning('El pago se guardo pero no se registro en Gastos: este camion no tiene un ciclo activo.')
    }

    // En trucks lease, marca automaticamente el checkbox "pago al conductor" en cada
    // orden incluida — ya no hace falta marcarlo a mano orden por orden
    if (isLease && selectedIds.size > 0) {
      const { error: dpError } = await supabase.from('orders').update({ dispatcher_paid: true }).in('id', [...selectedIds])
      if (dpError) toast.error('El pago se guardo pero no se pudo marcar "pago al conductor" en las ordenes: ' + dpError.message)
    }

    // Registra en Auditoria el gasto (afecta el balance del camion) con el
    // antes/despues del balance del camion y de la empresa
    if (newExpense && balanceBefore != null) {
      logBalanceChange(session, {
        action: 'create_expense',
        entityType: 'expense',
        entityId: newExpense.id,
        entityName: truckName,
        truckId: driver.truck_id,
        cycleId: activeCycleId,
        balanceBefore,
        extraInfo: { amount: earned, description: newExpense.description, category: 'Pago Chofer' },
      })
    }

    toast.success('Pago registrado')
    setShowNew(false)
    setSelectedIds(new Set())
    setAdjustments([])
    await fetchData()
    setSaving(false)
  }

  async function toggleExpand(payment) {
    if (expandedId === payment.id) { setExpandedId(null); return }
    setExpandedId(payment.id)
    if (!orderSummaries[payment.id]) {
      setOrderSummaries(prev => ({ ...prev, [payment.id]: 'loading' }))
      const { data } = await supabase.from('orders')
        .select('id, order_number, pu_city, do_city, pu_date, rate')
        .in('id', payment.order_ids || [])
        .order('pu_date')
      setOrderSummaries(prev => ({ ...prev, [payment.id]: data || [] }))
    }
  }

  async function fetchPreview(payment, force = false) {
    if (!force && htmlCache.current[payment.id]) {
      setPreviewHtml(htmlCache.current[payment.id])
      return
    }
    setPreviewLoading(payment.id)
    try {
      const { data: pOrders } = await supabase.from('orders')
        .select('id, order_number, pu_city, do_city, pu_date, do_date, rate, miles, dead_miles')
        .in('id', payment.order_ids || [])

      const res = await fetch('/api/send-driver-settlement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'preview',
          paymentNumber: payment.payment_number,
          driverName, driverEmail, truckName,
          payMode: payment.pay_mode,
          payRate: payment.pay_rate,
          gross: payment.gross_revenue,
          totalMiles: payment.total_miles,
          payout: payment.payout,
          adjustments: payment.adjustments || [],
          payDate: payment.pay_date,
          periodStart: payment.period_start,
          periodEnd: payment.period_end,
          orders: pOrders || [],
          companyId: getActiveCompanyId(),
          isLease,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.html) throw new Error(data.error || 'Error')
      htmlCache.current[payment.id] = data.html
      setPreviewHtml(data.html)
    } catch (e) {
      toast.error('Error al generar preview: ' + e.message)
    }
    setPreviewLoading(null)
  }

  function regenerate(payment) {
    delete htmlCache.current[payment.id]
    fetchPreview(payment, true)
  }

  async function generatePDF(html) {
    return htmlToPdfBase64(html, { containerWidth: 900 })
  }

  async function sendSettlement(payment) {
    if (!driverEmail) return toast.warning('Este conductor no tiene email registrado')
    setSendingId(payment.id)
    try {
      const { data: pOrders } = await supabase.from('orders')
        .select('id, order_number, pu_city, do_city, pu_date, do_date, rate, miles, dead_miles')
        .in('id', payment.order_ids || [])

      let html = htmlCache.current[payment.id]
      if (!html) {
        const r = await fetch('/api/send-driver-settlement', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'preview',
            paymentNumber: payment.payment_number,
            driverName, driverEmail, truckName,
            payMode: payment.pay_mode,
            payRate: payment.pay_rate,
            gross: payment.gross_revenue,
            totalMiles: payment.total_miles,
            payout: payment.payout,
          adjustments: payment.adjustments || [],
            payDate: payment.pay_date,
            periodStart: payment.period_start,
            periodEnd: payment.period_end,
            orders: pOrders || [],
            companyId: getActiveCompanyId(),
            isLease,
          }),
        })
        const d = await r.json()
        if (!r.ok || !d.html) throw new Error(d.error || 'Error generando documento')
        html = d.html
        htmlCache.current[payment.id] = html
      }

      toast.info('Generando PDF...')
      const pdfBase64 = await generatePDF(html)

      toast.info('Enviando a ' + driverEmail + '...')
      const res = await fetch('/api/send-driver-settlement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentNumber: payment.payment_number,
          driverName, driverEmail, truckName,
          payMode: payment.pay_mode,
          payRate: payment.pay_rate,
          gross: payment.gross_revenue,
          totalMiles: payment.total_miles,
          payout: payment.payout,
          adjustments: payment.adjustments || [],
          payDate: payment.pay_date,
          periodStart: payment.period_start,
          periodEnd: payment.period_end,
          orders: pOrders || [],
          pdfBase64,
          companyId: getActiveCompanyId(),
          isLease,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Error')

      await supabase.from('driver_payments').update({ email_sent_at: new Date().toISOString() }).eq('id', payment.id)
      toast.success('Settlement enviado a ' + driverEmail)
      await fetchData()
    } catch (e) {
      toast.error('Error al enviar: ' + e.message)
    }
    setSendingId(null)
  }

  async function downloadSettlement(payment) {
    setDownloadingId(payment.id)
    try {
      let html = htmlCache.current[payment.id]
      if (!html) {
        const { data: pOrders } = await supabase.from('orders')
          .select('id, order_number, pu_city, do_city, pu_date, do_date, rate, miles, dead_miles')
          .in('id', payment.order_ids || [])

        const r = await fetch('/api/send-driver-settlement', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'preview',
            paymentNumber: payment.payment_number,
            driverName, driverEmail, truckName,
            payMode: payment.pay_mode,
            payRate: payment.pay_rate,
            gross: payment.gross_revenue,
            totalMiles: payment.total_miles,
            payout: payment.payout,
          adjustments: payment.adjustments || [],
            payDate: payment.pay_date,
            periodStart: payment.period_start,
            periodEnd: payment.period_end,
            orders: pOrders || [],
            companyId: getActiveCompanyId(),
            isLease,
          }),
        })
        const d = await r.json()
        if (!r.ok || !d.html) throw new Error(d.error || 'Error generando documento')
        html = d.html
        htmlCache.current[payment.id] = html
      }

      const pdfBase64 = await generatePDF(html)
      downloadBase64Pdf(pdfBase64, `Settlement-${payment.payment_number}-${(driverName || 'conductor').replace(/\s+/g, '_')}.pdf`)
    } catch (e) {
      toast.error('Error al descargar: ' + e.message)
    }
    setDownloadingId(null)
  }

  const modeInfo = MODE_LABELS[payMode]
  const modeColor = MODE_COLORS[payMode]

  return (
    <>
    <div className="fixed inset-0 bg-black/70 z-[60] flex items-center justify-center p-4 animate-modal-backdrop">
      <div className="bg-gray-950 border border-gray-800 rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden animate-modal-panel">

        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-800 shrink-0 gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Avatar name={driverName} kind={isLease ? 'lease' : 'driver'} size={38} bg="var(--color-gray-950)" />
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-white leading-tight truncate">{driverName}</h2>
              <p className="text-xs text-gray-500 truncate">
                <span className="hidden sm:inline">{driverEmail || 'Sin email'}</span>
                {truckName ? <span className="hidden sm:inline"> · </span> : null}
                {truckName && <span className="text-cyan-400">{truckName}</span>}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => { setShowNew(v => !v); setSelectedIds(new Set()) }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${showNew ? 'bg-gray-700 text-gray-300' : 'bg-cyan-600 text-white hover:bg-cyan-500'}`}
              title={showNew ? 'Ver historial' : 'Nuevo pago'}
            >
              {showNew ? (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" /></svg>
                  <span className="hidden sm:inline">Historial</span>
                </>
              ) : (
                <>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
                  Nuevo
                </>
              )}
            </button>
            <button onClick={onClose} className="w-8 h-8 rounded-lg bg-gray-800 text-gray-400 flex items-center justify-center hover:bg-gray-700 transition-colors shrink-0">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">

          {/* Left: History */}
          <div className={`flex-col overflow-hidden ${showNew ? 'hidden lg:flex lg:flex-1 lg:border-r lg:border-gray-800' : 'flex flex-1'}`}>
            <div className="px-5 py-3 border-b border-gray-800 shrink-0 flex items-center justify-between">
              <p className="text-[10px] text-gray-500 uppercase tracking-widest font-semibold">Historial de Pagos<InfoTip id="payment.history" size={13} className="ml-1.5" /></p>
              <span className="text-[10px] text-gray-600">{payments.length} registro{payments.length !== 1 ? 's' : ''}</span>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              {loading ? (
                <div className="flex items-center justify-center py-20">
                  <div className="w-6 h-6 border-2 border-cyan-500 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : payments.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-24 text-center">
                  <div className="w-14 h-14 rounded-full bg-gray-900 border border-gray-800 flex items-center justify-center mb-4">
                    <svg className="w-7 h-7 text-gray-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.75 3h15a2.25 2.25 0 0 0 2.25-2.25V6.75A2.25 2.25 0 0 0 19.5 4.5h-15a2.25 2.25 0 0 0-2.25 2.25v10.5A2.25 2.25 0 0 0 4.5 19.5Z" /></svg>
                  </div>
                  <p className="text-gray-500 text-sm font-medium">Sin pagos registrados</p>
                  <p className="text-gray-600 text-xs mt-1">Presiona <span className="text-cyan-400 font-bold">+</span> para registrar el primer pago</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {payments.map(p => {
                    const mc = MODE_COLORS[p.pay_mode] || MODE_COLORS.percentage
                    const modeLabel = isLease ? 'Lease' : (MODE_LABELS[p.pay_mode]?.label || p.pay_mode)
                    let rateLabel = ''
                    if (isLease) rateLabel = `${p.pay_rate}% empresa`
                    else if (p.pay_mode === 'flat_rate') rateLabel = fmt(p.pay_rate)
                    else if (p.pay_mode === 'percentage') rateLabel = `${p.pay_rate}%`
                    else if (p.pay_mode === 'per_mile') rateLabel = `${p.pay_rate}¢/mi`
                    return (
                      <div
                        key={p.id}
                        ref={p.payment_number === activeHighlight ? highlightRef : undefined}
                        className={`bg-gray-900 border rounded-xl p-4 transition-all duration-500 ${
                          p.payment_number === activeHighlight
                            ? 'border-orange-500 ring-2 ring-orange-500/60 shadow-[0_0_24px_rgba(234,88,12,0.35)]'
                            : 'border-gray-800 hover:border-gray-700'
                        }`}
                      >
                        <div className="flex items-start gap-3 cursor-pointer" onClick={() => toggleExpand(p)}>
                          <div className="w-9 h-9 rounded-lg bg-cyan-600/15 border border-cyan-600/25 flex items-center justify-center shrink-0">
                            <span className="text-cyan-400 text-[11px] font-bold">#{p.payment_number}</span>
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <p className="text-base font-bold text-green-400">{fmt(p.payout)}</p>
                              <span className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold ${mc.badge}`}>{modeLabel} · {rateLabel}</span>
                              {p.email_sent_at && (
                                <span className="flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-blue-900/30 text-blue-400 border border-blue-800/40 font-semibold">
                                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>
                                  Enviado {fmtDate(p.email_sent_at.split('T')[0])}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-gray-500 mt-0.5">
                              {p.total_miles > 0 && <><span className="text-gray-300">{Number(p.total_miles).toLocaleString()} mi</span><span className="mx-1.5 text-gray-700">·</span></>}
                              Gross: <span className="text-gray-300">{fmt(p.gross_revenue)}</span>
                              <span className="mx-1.5 text-gray-700">·</span>
                              {(p.order_ids || []).length} carga{(p.order_ids || []).length !== 1 ? 's' : ''}
                            </p>
                            {(p.period_start || p.period_end) && (
                              <p className="text-[10px] text-gray-600 mt-1">{fmtDate(p.period_start)} — {fmtDate(p.period_end)}</p>
                            )}
                          </div>
                          <div className="flex flex-col items-end gap-1 shrink-0">
                            <p className="text-xs text-gray-500">{fmtDate(p.pay_date)}</p>
                            <svg className={`w-4 h-4 text-gray-600 transition-transform ${expandedId === p.id ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
                            </svg>
                          </div>
                        </div>

                        {/* Expandable orders summary */}
                        <div className="grid transition-[grid-template-rows] duration-300 ease-out" style={{ gridTemplateRows: expandedId === p.id ? '1fr' : '0fr' }}>
                          <div className="overflow-hidden px-1">
                            <div className="mt-3 pt-3 border-t border-gray-800 space-y-1.5">
                              {orderSummaries[p.id] === 'loading' ? (
                                <div className="flex justify-center py-3">
                                  <div className="w-4 h-4 border-2 border-gray-600 border-t-transparent rounded-full animate-spin" />
                                </div>
                              ) : (orderSummaries[p.id] || []).length === 0 ? (
                                <p className="text-xs text-gray-600 py-1">Sin ordenes</p>
                              ) : (
                                (orderSummaries[p.id] || []).map(o => (
                                  <div
                                    key={o.id}
                                    ref={o.id === activeOrderHighlight ? highlightOrderRef : undefined}
                                    onClick={(e) => { e.stopPropagation(); navigate(`/orders/${o.id}`) }}
                                    className={`flex items-center justify-between gap-2 text-xs rounded-lg px-2.5 py-1.5 cursor-pointer transition-all duration-500 hover:bg-gray-800/70 ${
                                      o.id === activeOrderHighlight
                                        ? 'bg-orange-600/20 ring-2 ring-orange-500/70'
                                        : 'bg-gray-800/40'
                                    }`}
                                  >
                                    <span className="text-gray-200 font-medium shrink-0">{o.order_number}</span>
                                    <span className="text-gray-500 truncate flex-1 text-center">{o.pu_city} → {o.do_city}</span>
                                    <span className="text-gray-600 shrink-0">{fmtShort(o.pu_date)}</span>
                                    <span className="text-gray-300 font-medium shrink-0">{fmt(o.rate)}</span>
                                  </div>
                                ))
                              )}
                              <AdjustmentsBreakdown
                                earned={(Number(p.payout) || 0) - adjustmentsNet(cleanAdjustments(p.adjustments))}
                                adjustments={p.adjustments}
                                className="mt-2 pt-2 border-t border-gray-800/70 px-1"
                              />
                            </div>
                          </div>
                        </div>

                        {/* Action buttons */}
                        <div className="flex items-center flex-wrap gap-1.5 mt-3 pt-3 border-t border-gray-800">
                          <button onClick={() => fetchPreview(p)} disabled={previewLoading === p.id}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 text-gray-300 text-xs font-semibold rounded-lg hover:bg-gray-700 transition-colors disabled:opacity-50">
                            {previewLoading === p.id
                              ? <div className="w-3 h-3 border border-gray-300 border-t-transparent rounded-full animate-spin" />
                              : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.964-7.178Z" /><path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" /></svg>}
                            <span className="hidden sm:inline">Previsualizar</span>
                          </button>
                          <button onClick={() => regenerate(p)} disabled={previewLoading === p.id}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 text-gray-300 text-xs font-semibold rounded-lg hover:bg-gray-700 transition-colors disabled:opacity-50">
                            <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" /></svg>
                            <span className="hidden sm:inline">Regenerar</span>
                          </button>
                          <button onClick={() => sendSettlement(p)} disabled={sendingId === p.id || !driverEmail}
                            title={!driverEmail ? 'Sin email registrado' : ''}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-semibold rounded-lg hover:bg-blue-500 transition-colors disabled:opacity-50">
                            {sendingId === p.id
                              ? <div className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin" />
                              : <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 0 1-2.25 2.25h-15a2.25 2.25 0 0 1-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0 0 19.5 4.5h-15a2.25 2.25 0 0 0-2.25 2.25m19.5 0v.243a2.25 2.25 0 0 1-1.07 1.916l-7.5 4.615a2.25 2.25 0 0 1-2.36 0L3.32 8.91a2.25 2.25 0 0 1-1.07-1.916V6.75" /></svg>}
                            <span className="hidden sm:inline">Enviar</span>
                          </button>
                          <button onClick={() => downloadSettlement(p)} disabled={downloadingId === p.id}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 text-gray-300 text-xs font-semibold rounded-lg hover:bg-gray-700 transition-colors disabled:opacity-50">
                            {downloadingId === p.id
                              ? <div className="w-3 h-3 border border-gray-300 border-t-transparent rounded-full animate-spin" />
                              : <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>}
                            <span className="hidden sm:inline">Descargar</span>
                          </button>
                          {canDelete(session) && <button
                            onClick={async () => {
                              const ok = await toast.confirm('¿Eliminar este pago? Tambien se eliminara el gasto registrado en el camion correspondiente y se desmarcara "pago al conductor" en sus ordenes.')
                              if (!ok) return
                              const balanceBefore = (p.truck_id && activeCycleId) ? await computeTruckBalance(p.truck_id, activeCycleId) : null
                              const { data: deletedExpense } = await supabase.from('expenses').select('id, description, amount').eq('source_payment_id', p.id).maybeSingle()
                              await supabase.from('expenses').delete().eq('source_payment_id', p.id)
                              if (isLease && (p.order_ids || []).length > 0) {
                                await supabase.from('orders').update({ dispatcher_paid: false }).in('id', p.order_ids)
                              }
                              await supabase.from('driver_payments').delete().eq('id', p.id)
                              delete htmlCache.current[p.id]
                              if (deletedExpense && balanceBefore != null) {
                                logBalanceChange(session, {
                                  action: 'delete_expense',
                                  entityType: 'expense',
                                  entityId: deletedExpense.id,
                                  entityName: truckName,
                                  truckId: p.truck_id,
                                  cycleId: activeCycleId,
                                  balanceBefore,
                                  extraInfo: { amount: deletedExpense.amount, description: deletedExpense.description, category: 'Pago Chofer' },
                                })
                              }
                              await fetchData()
                            }}
                            className="ml-auto w-7 h-7 flex items-center justify-center text-gray-600 hover:text-red-400 hover:bg-red-600/10 rounded-lg transition-colors">
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg>
                          </button>}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right: New payment */}
          {showNew && (
            <div className="flex-1 lg:flex-none lg:w-[400px] lg:shrink-0 flex flex-col overflow-hidden bg-gray-900/30 animate-panel-stretch-in">

              {/* Pay mode — read-only from driver profile */}
              <div className="px-5 pt-4 pb-3 border-b border-gray-800 shrink-0">
                <p className="text-[10px] text-gray-500 uppercase tracking-widest font-semibold mb-3">Nuevo Pago<InfoTip id="payment.eligible" size={13} className="ml-1.5" /></p>

                {!payMode ? (
                  <div className="flex items-start gap-2 bg-yellow-900/20 border border-yellow-800/40 rounded-xl px-3 py-2.5 mb-3">
                    <svg className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126Z" />
                    </svg>
                    <div>
                      <p className="text-xs font-semibold text-yellow-400">Modo de pago no configurado</p>
                      <p className="text-[10px] text-yellow-400/70 mt-0.5">Ve a Perfiles → este conductor → configura el modo de pago</p>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Modo de pago badge (solo lectura) */}
                    <div className="flex items-center gap-2 mb-3">
                      <span className={`text-[10px] px-2.5 py-1 rounded-full border font-semibold ${MODE_COLORS[payMode]?.badge}`}>
                        {isLease ? `Lease · ${payRate}% empresa` : `${MODE_LABELS[payMode]?.label} · ${payMode === 'flat_rate' ? fmt(payRate) : payMode === 'percentage' ? `${payRate}%` : `${payRate}¢/mi`}`}
                      </span>
                      <span className="text-[10px] text-gray-600">desde perfil</span>
                    </div>

                    {/* Summary cards */}
                    {isLease ? (
                      <div className="space-y-2 mb-3">
                        <div className="grid grid-cols-3 gap-2">
                          <div className="bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">Gross</p>
                            <p className="text-sm font-bold text-white"><AnimatedMoney value={gross} /></p>
                          </div>
                          <div className="bg-red-900/20 border border-red-800/30 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-red-400 uppercase tracking-wide mb-1">Empresa {payRate}%</p>
                            <p className="text-sm font-bold text-red-400"><AnimatedMoney value={gross * Number(payRate) / 100} /></p>
                          </div>
                          <div className="bg-green-900/20 border border-green-700/30 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-green-400 uppercase tracking-wide mb-1">Driver</p>
                            <p className="text-sm font-bold text-green-400"><AnimatedMoney value={payout} /></p>
                          </div>
                        </div>
                      </div>
                    ) : (
                    <div className="grid grid-cols-3 gap-2 mb-3">
                      {payMode === 'flat_rate' ? (
                        <>
                          <div className="col-span-2 bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">Monto Fijo</p>
                            <p className="text-sm font-bold text-blue-400">{fmt(payRate)}</p>
                          </div>
                          <div className={`${MODE_COLORS.flat_rate.payoutBg} border rounded-xl p-3 text-center`}>
                            <p className="text-[9px] text-blue-400 uppercase tracking-wide mb-1">Pago</p>
                            <p className="text-sm font-bold text-blue-400"><AnimatedMoney value={payout} /></p>
                          </div>
                        </>
                      ) : payMode === 'percentage' ? (
                        <>
                          <div className="bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">Gross</p>
                            <p className="text-sm font-bold text-white"><AnimatedMoney value={gross} /></p>
                          </div>
                          <div className="bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">%</p>
                            <p className="text-sm font-bold text-orange-400">{payRate}%</p>
                          </div>
                          <div className={`${MODE_COLORS.percentage.payoutBg} border rounded-xl p-3 text-center`}>
                            <p className="text-[9px] text-orange-400 uppercase tracking-wide mb-1">Pago</p>
                            <p className="text-sm font-bold text-orange-400"><AnimatedMoney value={payout} /></p>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">Millas</p>
                            <p className="text-sm font-bold text-white">{totalMiles.toLocaleString()}</p>
                          </div>
                          <div className="bg-gray-800/70 rounded-xl p-3 text-center">
                            <p className="text-[9px] text-gray-500 uppercase tracking-wide mb-1">¢/Milla</p>
                            <p className="text-sm font-bold text-green-400">{payRate}¢</p>
                          </div>
                          <div className={`${MODE_COLORS.per_mile.payoutBg} border rounded-xl p-3 text-center`}>
                            <p className="text-[9px] text-green-400 uppercase tracking-wide mb-1">Pago</p>
                            <p className="text-sm font-bold text-green-400"><AnimatedMoney value={payout} /></p>
                          </div>
                        </>
                      )}
                    </div>
                    )}
                    <div className="mb-3">
                      <AdjustmentsEditor value={adjustments} onChange={setAdjustments} />
                      <AdjustmentsBreakdown earned={earned} adjustments={adjustments} className="mt-2 px-1" />
                    </div>
                  </>
                )}

                {orders.length > 0 && payMode !== 'flat_rate' && (
                  <button onClick={toggleAll} className="w-full text-xs text-gray-500 hover:text-gray-300 transition-colors text-left">
                    {selectedIds.size === orders.length ? 'Deseleccionar todas' : `Seleccionar todas (${orders.length})`}
                    <span className="float-right text-cyan-400">{selectedIds.size} seleccionada{selectedIds.size !== 1 ? 's' : ''}</span>
                  </button>
                )}
                {payMode === 'flat_rate' && orders.length > 0 && (
                  <button onClick={toggleAll} className="w-full text-xs text-gray-500 hover:text-gray-300 transition-colors text-left">
                    Asociar cargas del periodo (opcional)
                    <span className="float-right text-blue-400">{selectedIds.size}/{orders.length}</span>
                  </button>
                )}
              </div>

              {/* Orders list */}
              <div className="flex-1 overflow-y-auto px-4 py-3 space-y-1">
                {orders.length === 0 && blockedOrders.length === 0 ? (
                  <div className="text-center py-16 text-gray-600 text-sm">Sin cargas disponibles<br /><span className="text-xs text-gray-700">Todas las cargas ya tienen pago</span></div>
                ) : (
                  <>
                    {/* Cargas disponibles */}
                    {orders.map((o, i) => {
                      const isSelected = selectedIds.has(o.id)
                      const miles = (Number(o.miles) || 0) + (Number(o.dead_miles) || 0)
                      return (
                        <button key={o.id} onClick={() => toggleOrder(o.id)}
                          style={{ animationDelay: `${Math.min(i * 35, 280)}ms` }}
                          className={`animate-order-row-in w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-all border ${isSelected ? 'bg-cyan-600/10 border-cyan-600/35' : 'border-transparent hover:bg-gray-800/60 hover:border-gray-700/50'}`}>
                          <div className={`w-4 h-4 rounded border-2 shrink-0 flex items-center justify-center transition-all ${isSelected ? 'bg-cyan-600 border-cyan-600' : 'border-gray-600'}`}>
                            {isSelected && <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" /></svg>}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-white truncate">{o.order_number || o.id.slice(0, 8)}</span>
                              <span className="text-xs font-bold text-green-400 shrink-0">{fmt(o.rate || 0)}</span>
                            </div>
                            <div className="flex items-center justify-between gap-2 mt-0.5">
                              <span className="text-[10px] text-gray-500 truncate">{o.pu_city || '—'} → {o.do_city || '—'}</span>
                              <span className="text-[10px] text-gray-600 shrink-0">{fmtShort(o.pu_date)}</span>
                            </div>
                            <p className="text-[9px] text-gray-700 mt-0.5">{miles.toLocaleString()} mi total · {Number(o.miles||0).toLocaleString()} loaded + {Number(o.dead_miles||0).toLocaleString()} DH</p>
                          </div>
                        </button>
                      )
                    })}

                    {/* Cargas bloqueadas (no pagadas) */}
                    {blockedOrders.length > 0 && (
                      <>
                        {orders.length > 0 && <div className="h-px bg-gray-800/80 my-2" />}
                        <p className="text-[9px] text-gray-600 uppercase tracking-widest font-semibold px-1 pb-1">Pendientes de pago ({blockedOrders.length})</p>
                        {blockedOrders.map((o, i) => {
                          const STATUS_LABEL = { booked: 'Reservada', assigned: 'Asignada', in_transit: 'En Tránsito', delivered: 'Entregada', invoiced: 'Facturada' }
                          const canOverride = isSuperAdmin(session)
                          const miles = (Number(o.miles) || 0) + (Number(o.dead_miles) || 0)
                          return (
                            <div key={o.id} className="relative group">
                              <div
                                onClick={canOverride ? () => handleBlockedClick(o) : undefined}
                                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl border border-dashed border-gray-800 select-none ${canOverride ? 'opacity-70 cursor-pointer hover:opacity-100 hover:border-amber-700/50' : 'opacity-45 cursor-not-allowed'}`}
                              >
                                {/* Ícono candado */}
                                <div className={`w-4 h-4 shrink-0 flex items-center justify-center ${canOverride ? 'text-amber-500' : 'text-gray-600'}`}>
                                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z" />
                                  </svg>
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-gray-500 truncate">{o.order_number || o.id.slice(0, 8)}</span>
                                    <span className="text-xs font-bold text-gray-600 shrink-0">{fmt(o.rate || 0)}</span>
                                  </div>
                                  <div className="flex items-center justify-between gap-2 mt-0.5">
                                    <span className="text-[10px] text-gray-600 truncate">{o.pu_city || '—'} → {o.do_city || '—'}</span>
                                    <span className="text-[9px] px-1.5 py-0.5 bg-gray-800 text-gray-500 rounded">{STATUS_LABEL[o.status] || o.status}</span>
                                  </div>
                                </div>
                              </div>
                              {/* Tooltip */}
                              <div className="pointer-events-none absolute left-1/2 -translate-x-1/2 -top-8 hidden group-hover:flex items-center gap-1.5 z-20 whitespace-nowrap bg-gray-900 border border-red-900/50 text-gray-300 text-[10px] px-2.5 py-1.5 rounded-lg shadow-2xl">
                                <svg className="w-3 h-3 text-red-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z" />
                                </svg>
                                {canOverride ? 'Carga no pagada — click para incluir de todas formas' : 'Carga aun no ha sido pagada'}
                              </div>
                            </div>
                          )
                        })}
                      </>
                    )}
                  </>
                )}
              </div>

              {/* Save */}
              <div className="px-5 py-4 border-t border-gray-800 shrink-0">
                <button onClick={savePayment} disabled={saving || !payMode}
                  className="w-full py-2.5 bg-cyan-600 text-white text-sm font-bold rounded-xl hover:bg-cyan-500 transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2">
                  {saving && <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
                  {saving ? 'Guardando...' : `Guardar${isLease ? ' Settlement' : ' Pago'}${payout > 0 ? ` (${fmt(payout)})` : ''}`}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>

    {/* Preview overlay */}
    {previewHtml && createPortal(
      <div className="fixed inset-0 z-[80] flex flex-col bg-black/80">
        <div className="flex items-center justify-between px-5 py-3 bg-gray-900 border-b border-gray-800 shrink-0">
          <p className="text-sm font-semibold text-white">
            Vista previa — Settlement #{payments.find(p => htmlCache.current[p.id] === previewHtml)?.payment_number || ''}
          </p>
          <div className="flex items-center gap-2">
            <button onClick={() => { const m = payments.find(p => htmlCache.current[p.id] === previewHtml); if (m) regenerate(m); setPreviewHtml(null) }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-700 text-gray-200 text-xs font-semibold rounded-lg hover:bg-gray-600 transition-colors">
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" /></svg>
              Regenerar
            </button>
            <button onClick={() => setPreviewHtml(null)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 text-gray-300 text-xs font-semibold rounded-lg hover:bg-gray-700 transition-colors">
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
              Cerrar
            </button>
          </div>
        </div>
        <iframe srcDoc={previewHtml} className="flex-1 w-full border-0 bg-white" title="Driver Settlement Preview" sandbox="allow-same-origin allow-scripts" />
      </div>,
      document.body
    )}
    </>
  )
}
