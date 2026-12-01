import { useState, useEffect, useRef, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { analyzeReceipt, isScannerBusy } from '../lib/gemini'
import { useToast, friendlyError } from './Toast'
import { STATUS_CONFIG, advanceStatuses, saveAdvancedStatuses } from '../lib/orders'
import { readPageCache, usePageCacheSave } from '../lib/pageCache'
import { getActiveCycleId } from '../lib/cycles'
import { useAuth } from '../context/AuthContext'
import { auditedBalanceWrite } from '../lib/balance'
import { askLumpersOnOrderPaid } from '../lib/lumperActions'
import { computeDeadhead, refreshFollowingDeadheads } from '../lib/deadhead'
import { canAccess, isSuperAdmin, canDelete } from '../lib/permissions'
import OrderDetail from './OrderDetail'
import DatePicker from './DatePicker'
import InfoTip from './InfoTip'
import { byDateAsc } from '../lib/sortRows'

export default function OrdersTable({ truckId, truckName, period, cycle, onDataChange, readOnly, discountPct, isLease, carriedOverOnly }) {
  const toast = useToast()
  const { session } = useAuth()
  const viewKey = `${truckId}|${cycle?.id}|${period.start}|${period.end}`
  const [rows, setRows] = useState(() => readPageCache('truck-orders', session, viewKey)?.rows || [])
  // Which view the rows belong to, so a half-loaded switch is never saved
  const [rowsKey, setRowsKey] = useState(null)
  const [showModal, setShowModal] = useState(false)
  const [editRow, setEditRow] = useState(null)
  const [search, setSearch] = useState('')
  const [showSearch, setShowSearch] = useState(false)
  const [orderDrawerOpen, setOrderDrawerOpen] = useState(false)
  const [orderDrawerVisible, setOrderDrawerVisible] = useState(false)
  const [animatingId, setAnimatingId] = useState(null)

  // Form state
  const [fOrderNumber, setFOrderNumber] = useState('')
  const [fPuDate, setFPuDate] = useState('')
  const [fPuCity, setFPuCity] = useState('')
  const [fDoDate, setFDoDate] = useState('')
  const [fDoCity, setFDoCity] = useState('')
  const [fMiles, setFMiles] = useState('')
  const [fRate, setFRate] = useState('')
  const [fApplyDiscount, setFApplyDiscount] = useState(true)
  const [scanning, setScanning] = useState(false)
  const [scanned, setScanned] = useState(false)
  const scanFileRef = useRef()
  const fetchSeqRef = useRef(0)

  useEffect(() => { fetchRows() }, [truckId, cycle?.id, period.start, period.end])
  usePageCacheSave('truck-orders', session, { rows }, rowsKey === viewKey, viewKey)

  async function fetchRows() {
    if (!cycle?.id) return
    const key = viewKey
    const seq = ++fetchSeqRef.current
    const { data } = await supabase.from('orders').select('*')
      .eq('truck_id', truckId)
      .eq('cycle_id', cycle.id)
      .order('created_at')
    if (seq !== fetchSeqRef.current) return // discard stale response
    // Sub-filter by week if a week is selected (period narrower than full cycle)
    let filtered = data || []
    if (period.start !== cycle.start_date) {
      filtered = filtered.filter(r => r.pu_date >= period.start && r.pu_date <= period.end)
    }
    // Moved statuses show right away; saving them doesn't hold the table
    const advanced = advanceStatuses(filtered)
    saveAdvancedStatuses(advanced.updates, supabase).catch(err => console.warn('[orders] auto status', err))
    setRows(advanced.orders)
    setRowsKey(key)
  }

  function openOrderDrawer() {
    setOrderDrawerOpen(true)
    requestAnimationFrame(() => setOrderDrawerVisible(true))
  }

  function closeOrderDrawer() {
    setOrderDrawerVisible(false)
    setTimeout(() => setOrderDrawerOpen(false), 300)
  }

  function openModal(row = null) {
    setEditRow(row)
    setFOrderNumber(row?.order_number || '')
    setFPuDate(row?.pu_date || '')
    setFPuCity(row?.pu_city || '')
    setFDoDate(row?.do_date || '')
    setFDoCity(row?.do_city || '')
    setFMiles(row?.miles ?? '')
    setFRate(row?.rate ?? '')
    setFApplyDiscount(row ? (row.apply_discount !== false) : true)
    setScanned(false)
    setShowModal(true)
  }

  async function handleScanFile(file) {
    if (!file || (!file.type.startsWith('image/') && file.type !== 'application/pdf')) return
    if (isScannerBusy()) return
    setScanning(true)
    try {
      const res = await analyzeReceipt(file)
      if (res.data) {
        if (res.data.order_number) setFOrderNumber(res.data.order_number)
        if (res.data.pu_date) setFPuDate(res.data.pu_date)
        if (res.data.pu_city) setFPuCity(res.data.pu_city)
        if (res.data.do_date) setFDoDate(res.data.do_date)
        if (res.data.do_city) setFDoCity(res.data.do_city)
        if (res.data.miles) setFMiles(String(res.data.miles))
        if (res.data.rate) setFRate(String(res.data.rate))
      }
      setScanned(true)
    } catch (err) {
      toast.error(friendlyError(err.message))
    } finally {
      setScanning(false)
      if (scanFileRef.current) scanFileRef.current.value = ''
    }
  }

  function closeModal() {
    setShowModal(false)
    setEditRow(null)
  }

  async function handleTogglePaid(row) {
    if (readOnly) return
    const wasPaid = row.paid
    const newPaid = !wasPaid
    const newStatus = newPaid ? 'paid' : 'invoiced'
    setRows(prev => prev.map(r => r.id === row.id ? { ...r, paid: newPaid, status: newStatus } : r))
    const { error } = await auditedBalanceWrite(session, {
      action: 'update_order', entityType: 'order', entityId: row.id, entityName: row.order_number,
      truckId, cycleId: row.cycle_id || cycle?.id,
      extraInfo: { truck: truckName || null, rate: row.rate, status: newStatus, changes: { paid: { from: wasPaid, to: newPaid } } },
    }, () => supabase.from('orders').update({ paid: newPaid, status: newStatus }).eq('id', row.id))
    if (error) {
      setRows(prev => prev.map(r => r.id === row.id ? { ...r, paid: wasPaid, status: row.status } : r))
      toast.error(friendlyError(error.message))
      return
    }
    if (onDataChange) onDataChange()
    // Order just became paid: if it has unpaid lumpers, ask whether they were paid too
    if (newPaid) {
      askLumpersOnOrderPaid(session, toast, {
        orderId: row.id, orderNumber: row.order_number, truckId, cycleId: row.cycle_id || cycle?.id, truckName,
      })
    }
  }

  async function handleToggleDispatcherPaid(row) {
    if (readOnly) return
    const newVal = !row.dispatcher_paid
    setRows(prev => prev.map(r => r.id === row.id ? { ...r, dispatcher_paid: newVal } : r))
    setAnimatingId(row.id)
    setTimeout(() => setAnimatingId(null), 400)
    const { error } = await auditedBalanceWrite(session, {
      action: 'update_order', entityType: 'order', entityId: row.id, entityName: row.order_number,
      truckId, cycleId: row.cycle_id || cycle?.id,
      extraInfo: { truck: truckName || null, rate: row.rate, status: row.status, changes: { dispatcher_paid: { from: !!row.dispatcher_paid, to: newVal } } },
    }, () => supabase.from('orders').update({ dispatcher_paid: newVal }).eq('id', row.id))
    if (error) {
      setRows(prev => prev.map(r => r.id === row.id ? { ...r, dispatcher_paid: row.dispatcher_paid } : r))
      toast.error(friendlyError(error.message))
      return
    }
    if (onDataChange) onDataChange()
  }

  async function handleSave(e) {
    e.preventDefault()
    if (!fOrderNumber.trim()) { toast.warning('Completa el campo "Orden #"'); return }
    if (!fPuDate) { toast.warning('Completa el campo "Fecha Pickup"'); return }
    if (!fPuCity.trim()) { toast.warning('Completa el campo "Ciudad Pickup"'); return }
    if (!fDoDate) { toast.warning('Completa el campo "Fecha Delivery"'); return }
    if (!fDoCity.trim()) { toast.warning('Completa el campo "Ciudad Delivery"'); return }
    if (!fRate && fRate !== 0) { toast.warning('Completa el campo "Rate"'); return }
    try {
      // For new orders, always use the active cycle (not the viewed cycle)
      const activeCycleId = editRow ? (cycle?.id || null) : await getActiveCycleId(truckId)
      const record = {
        order_number: fOrderNumber.trim(),
        pu_date: fPuDate,
        pu_city: fPuCity.trim(),
        do_date: fDoDate,
        do_city: fDoCity.trim(),
        miles: fMiles !== '' ? Number(fMiles) : null,
        rate: fRate !== '' ? Number(fRate) : null,
        apply_discount: fApplyDiscount,
        truck_id: truckId,
        cycle_id: activeCycleId,
        period_start: period.start,
        period_end: period.end,
      }
      // Deadhead from the truck's previous delivery (quick-add never had one)
      const pickupChanged = !editRow || editRow.pu_city !== record.pu_city || editRow.pu_date !== record.pu_date
      if (pickupChanged || !(Number(editRow?.dead_miles) > 0)) {
        try {
          const dh = await computeDeadhead({ truckId, pickupDate: record.pu_date, pickupPlace: record.pu_city, excludeOrderId: editRow?.id })
          record.dead_miles = dh ? dh.miles : 0
        } catch { /* DH is secondary — never block the order */ }
      }

      let result
      if (editRow) {
        const changes = {}
        for (const f of ['order_number', 'rate', 'apply_discount', 'pu_date', 'do_date', 'pu_city', 'do_city', 'miles']) {
          if ((editRow[f] ?? null) !== (record[f] ?? null)) changes[f] = { from: editRow[f] ?? null, to: record[f] ?? null }
        }
        result = await auditedBalanceWrite(session, {
          action: 'update_order', entityType: 'order', entityId: editRow.id, entityName: record.order_number,
          truckId, cycleId: record.cycle_id,
          extraInfo: { truck: truckName || null, rate: record.rate, status: editRow.status, changes },
        }, () => supabase.from('orders').update(record).eq('id', editRow.id))
      } else {
        // Duplicate check by order_number
        const { data: existing } = await supabase.from('orders').select('id')
          .eq('truck_id', truckId).eq('order_number', record.order_number).limit(1)
        if (existing && existing.length > 0) {
          const ok = await toast.confirm(`Ya existe una orden con el numero "${record.order_number}". ¿Agregar de todas formas?`, { confirmText: 'Agregar igual', confirmClass: 'bg-orange-600 hover:bg-orange-500' })
          if (!ok) return
        }
        record.discount_percent = discountPct || 13
        record.created_by_email = session?.user?.email || null
        record.created_by_name = session?.user?.user_metadata?.name || null
        result = await auditedBalanceWrite(session, {
          action: 'create_order', entityType: 'order', entityName: record.order_number,
          truckId, cycleId: record.cycle_id,
          extraInfo: { truck: truckName || null, rate: record.rate },
        }, () => supabase.from('orders').insert(record))
      }
      if (result.error) throw result.error
      refreshFollowingDeadheads({ truckId, fromDate: editRow && editRow.pu_date < record.pu_date ? editRow.pu_date : record.pu_date, excludeOrderId: editRow?.id, session })
      closeModal()
      fetchRows()
      if (onDataChange) onDataChange()
      toast.success(editRow ? 'Orden actualizada' : 'Orden agregada')
    } catch (err) {
      toast.error(friendlyError(err.message || err))
    }
  }

  async function handleDelete(id) {
    const ok = await toast.confirm('Eliminar esta orden?')
    if (!ok) return
    const row = rows.find(r => r.id === id)
    const { error } = await auditedBalanceWrite(session, {
      action: 'delete_order', entityType: 'order', entityId: id, entityName: row?.order_number,
      truckId, cycleId: row?.cycle_id || cycle?.id,
      extraInfo: { truck: truckName || null, rate: row?.rate, status: row?.status, paid: !!row?.paid },
    }, () => supabase.from('orders').delete().eq('id', id))
    if (error) { toast.error(friendlyError(error.message)); return }
    if (row?.pu_date) refreshFollowingDeadheads({ truckId, fromDate: row.pu_date, excludeOrderId: id, session })
    fetchRows()
    if (onDataChange) onDataChange()
    toast.success('Orden eliminada')
  }

  const q = search.toLowerCase()
  const filtered = q
    ? rows.filter(r =>
        String(r.order_number).toLowerCase().includes(q) ||
        (r.pu_date || '').includes(q) ||
        (r.pu_city || '').toLowerCase().includes(q) ||
        (r.do_date || '').includes(q) ||
        (r.do_city || '').toLowerCase().includes(q) ||
        String(r.rate).includes(q)
      )
    : rows

  // Oldest pickup date first; same date = the one added first on top
  const visible = (carriedOverOnly ? filtered.filter(r => r.carried_over) : filtered).slice().sort(byDateAsc('pu_date'))

  const paidRows = rows.filter(r => r.paid)
  const total = paidRows.reduce((s, r) => {
    const rate = Number(r.rate) || 0
    const rowPct = Number(r.discount_percent) || discountPct || 13
    return s + (r.apply_discount !== false ? rate * (1 - rowPct / 100) : rate)
  }, 0)
  const totalMiles = paidRows.reduce((s, r) => s + (Number(r.miles) || 0), 0)
  const pendingCount = rows.filter(r => !r.paid).length
  const fmt = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)

  const pct = editRow ? (Number(editRow.discount_percent) || discountPct || 13) : (discountPct || 13)
  const rateNum = Number(fRate) || 0
  const netoPreview = fApplyDiscount ? rateNum * (1 - pct / 100) : rateNum

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div className="text-xs sm:text-sm text-gray-400 flex flex-wrap gap-2 sm:gap-4">
          <span>{rows.length} ordenes</span>
          {pendingCount > 0 && (
            <span className="text-yellow-500">
              {pendingCount} pendiente{pendingCount > 1 ? 's' : ''}
            </span>
          )}
          <span>{totalMiles.toLocaleString()} mi</span>
          <span>Total: <span className="text-green-400 font-semibold">{fmt(total)}</span></span>
        </div>
        <div className="flex gap-2 items-center">
          {showSearch && (
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar orden, ciudad, fecha..."
              className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-gray-100 text-xs focus:outline-none focus:border-orange-500 w-48 sm:w-56"
              autoFocus
            />
          )}
          <button
            onClick={() => { setShowSearch(!showSearch); if (showSearch) setSearch('') }}
            className={`p-1.5 rounded-lg transition-colors ${showSearch ? 'bg-orange-600/20 text-orange-400' : 'text-gray-500 hover:text-gray-300'}`}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
            </svg>
          </button>
          {!readOnly && canAccess(session, 'orders', 'crear_ordenes') && (
            <div className="flex items-center gap-1.5"><InfoTip id="truck.addOrder" /><button
              onClick={() => openOrderDrawer()}
              className="px-3 py-1.5 bg-orange-600 text-white rounded-lg text-xs font-medium hover:bg-orange-500 transition-colors"
            >
              + Agregar Orden
            </button></div>
          )}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-gray-500 border-b border-gray-800">
              <th className="pb-2 pr-2 w-8"><span className="sr-only">Pagado</span><InfoTip id="truck.paid" size={12} /></th>
              {isLease && <th className="pb-2 pr-3 w-16 text-center text-violet-500"><span className="inline-flex items-center gap-0.5">Cond.<InfoTip id="truck.leaseDriver" size={12} /></span></th>}
              <th className="pb-2 pr-4">Orden #</th>
              <th className="pb-2 pr-4">PU Date</th>
              <th className="pb-2 pr-4">PU City</th>
              <th className="pb-2 pr-4">DO Date</th>
              <th className="pb-2 pr-4">DO City</th>
              <th className="pb-2 pr-4 text-right">Miles</th>
              <th className="pb-2 pr-4 text-center">Desc.</th>
              <th className="pb-2 pr-4">Agregado por</th>
              {!readOnly && <th className="pb-2 pr-3 w-16"></th>}
              {/* Rate last, after Agregado por and the edit buttons */}
              <th className="pb-2 pr-1 text-right">Rate</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(row => {
              const hasDiscount = row.apply_discount !== false
              return (
                <tr
                  key={row.id}
                  className={`border-b transition-colors ${
                    isLease && row.dispatcher_paid
                      ? 'border-gray-800/50 bg-violet-950/30 hover:bg-violet-950/50'
                      : row.paid
                        ? 'border-gray-800/50 hover:bg-gray-800/30'
                        : 'border-gray-800/50 opacity-50 hover:opacity-70 hover:bg-gray-800/20'
                  }`}
                >
                  <td className="py-2.5 pr-2">
                    <button
                      onClick={() => handleTogglePaid(row)}
                      disabled={readOnly}
                      title={row.paid ? 'Marcar como pendiente' : 'Marcar como pagado'}
                      className={`w-4 h-4 rounded border flex items-center justify-center transition-colors ${
                        row.paid
                          ? 'bg-green-600 border-green-600 text-white'
                          : 'border-gray-600 hover:border-yellow-500 bg-transparent'
                      } ${readOnly ? 'cursor-default' : 'cursor-pointer'}`}
                    >
                      {row.paid && (
                        <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                        </svg>
                      )}
                    </button>
                  </td>
                  {isLease && (
                    <td className="py-2.5 pr-3">
                      <button
                        onClick={() => handleToggleDispatcherPaid(row)}
                        disabled={readOnly}
                        title={row.dispatcher_paid ? 'Pago al conductor registrado' : 'Marcar pago al conductor'}
                        className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${
                          row.dispatcher_paid
                            ? 'bg-violet-600 border-violet-500 text-white'
                            : 'border-violet-700 hover:border-violet-400 bg-transparent'
                        } ${readOnly ? 'cursor-default' : 'cursor-pointer'} ${
                          animatingId === row.id ? 'animate-dispatcher-pop' : ''
                        }`}
                      >
                        {row.dispatcher_paid ? (
                          <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v12m-3-2.818.879.659c1.171.879 3.07.879 4.242 0 1.172-.879 1.172-2.303 0-3.182C13.536 12.219 12.768 12 12 12c-.725 0-1.45-.22-2.003-.659-1.106-.879-1.106-2.303 0-3.182s2.9-.879 4.006 0l.415.33M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
                          </svg>
                        ) : (
                          <span className="text-[7px] text-violet-600 font-bold leading-none">$</span>
                        )}
                      </button>
                    </td>
                  )}
                  <td className={`py-2.5 pr-4 font-medium ${row.paid ? 'text-white' : 'text-gray-500'}`}>
                    <Link to={`/orders/${row.id}`} className="hover:text-orange-400 transition-colors">
                      {row.order_number}
                    </Link>
                    {row.status === 'tonu' ? (
                      <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded bg-red-900/40 text-red-400 font-semibold">
                        TONU +{fmt(Number(row.rate) || 150)}
                      </span>
                    ) : row.status && row.status !== 'delivered' ? (
                      <span className={`ml-2 text-[9px] px-1.5 py-0.5 rounded ${STATUS_CONFIG[row.status]?.bg || ''} ${STATUS_CONFIG[row.status]?.text || 'text-gray-500'}`}>
                        {STATUS_CONFIG[row.status]?.label || row.status}
                      </span>
                    ) : null}
                    {!row.paid && !row.status && (
                      <span className="ml-2 text-[9px] bg-yellow-900/40 text-yellow-500 px-1.5 py-0.5 rounded">
                        Pendiente
                      </span>
                    )}
                    {row.carried_over && (
                      <span className="ml-2 text-[9px] bg-blue-900/40 text-blue-400 px-1.5 py-0.5 rounded">
                        Ciclo ant.
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 pr-4 whitespace-nowrap tabular-nums">{row.pu_date}</td>
                  {/* Long cities are cut with … (full text on hover) */}
                  <td className="py-2.5 pr-4 max-w-[160px] truncate" title={row.pu_city || ''}>{row.pu_city}</td>
                  <td className="py-2.5 pr-4 whitespace-nowrap tabular-nums">{row.do_date}</td>
                  <td className="py-2.5 pr-4 max-w-[160px] truncate" title={row.do_city || ''}>{row.do_city}</td>
                  <td className="py-2.5 pr-4 text-right">{Number(row.miles || 0).toLocaleString()}</td>
                  <td className="py-2.5 pr-4 text-center">
                    {hasDiscount ? (
                      <span className="text-[9px] bg-orange-900/40 text-orange-400 px-1.5 py-0.5 rounded">-{Number(row.discount_percent) || discountPct || 13}%</span>
                    ) : (
                      <span className="text-[9px] bg-gray-800 text-gray-600 px-1.5 py-0.5 rounded">sin desc.</span>
                    )}
                  </td>
                  <td className="py-2.5 pr-4 text-gray-500 text-xs max-w-[140px] truncate" title={row.created_by_name || row.created_by_email || ''}>
                    {row.created_by_name || row.created_by_email || '—'}
                  </td>
                  {!readOnly && (
                    <td className="py-2.5 pr-3">
                      <div className="flex gap-1 justify-end">
                        <button onClick={() => openModal(row)} className="p-1 text-gray-500 hover:text-orange-400">
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Z" />
                          </svg>
                        </button>
                        {canDelete(session) && (
                        <button onClick={() => handleDelete(row.id)} className="p-1 text-gray-500 hover:text-red-400">
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                          </svg>
                        </button>
                        )}
                      </div>
                    </td>
                  )}
                  <td className="py-2.5 pr-1 text-right whitespace-nowrap tabular-nums">
                    <div className={row.paid ? 'text-green-400' : 'text-gray-500'}>{fmt(row.rate)}</div>
                    {hasDiscount && row.paid && (
                      <div className="text-[9px] text-gray-500">neto {fmt(Number(row.rate) * (1 - (Number(row.discount_percent) || discountPct || 13) / 100))}</div>
                    )}
                  </td>
                </tr>
              )
            })}
            {visible.length === 0 && (
              <tr>
                <td colSpan={readOnly ? 10 : 11} className="py-8 text-center text-gray-600">
                  {q ? 'Sin resultados' : 'Sin ordenes en este periodo'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-4 border-b border-gray-800">
              <h3 className="text-lg font-semibold text-white">{editRow ? 'Editar Orden' : 'Agregar Orden'}</h3>
              <button onClick={closeModal} className="text-gray-500 hover:text-gray-300">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <form onSubmit={handleSave} className="p-4 space-y-4">
              {/* Scan button */}
              <div>
                <button
                  type="button"
                  onClick={() => scanFileRef.current?.click()}
                  disabled={scanning}
                  className="w-full px-4 py-3 bg-purple-600/20 border border-purple-600/50 text-purple-300 rounded-lg text-sm font-medium hover:bg-purple-600/30 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {scanning ? (
                    <>
                      <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                      Analizando imagen...
                    </>
                  ) : (
                    <>
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 0 1 5.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 0 0-1.134-.175 2.31 2.31 0 0 1-1.64-1.055l-.822-1.316a2.192 2.192 0 0 0-1.736-1.039 48.774 48.774 0 0 0-5.232 0 2.192 2.192 0 0 0-1.736 1.039l-.821 1.316Z" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z" />
                      </svg>
                      Escanear recibo / PDF
                    </>
                  )}
                </button>
                <input
                  ref={scanFileRef}
                  type="file"
                  accept="image/*,application/pdf"
                  className="hidden"
                  onChange={(e) => handleScanFile(e.target.files[0])}
                />
              </div>

              {scanned && (
                <div className="bg-emerald-900/30 border border-emerald-700/50 rounded-lg p-3 flex items-center gap-2">
                  <svg className="w-4 h-4 text-emerald-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
                  </svg>
                  <p className="text-xs text-emerald-400">Datos escaneados. Revisa que todo este correcto antes de guardar.</p>
                </div>
              )}

              {[
                { label: 'Orden #', value: fOrderNumber, set: setFOrderNumber, required: true },
                { label: 'Fecha Pickup', value: fPuDate, set: setFPuDate, type: 'date', required: true },
                { label: 'Ciudad Pickup', value: fPuCity, set: setFPuCity, required: true },
                { label: 'Fecha Delivery', value: fDoDate, set: setFDoDate, type: 'date', required: true },
                { label: 'Ciudad Delivery', value: fDoCity, set: setFDoCity, required: true },
                { label: 'Millas', value: fMiles, set: setFMiles, type: 'number', step: '0.01' },
                { label: 'Rate ($)', value: fRate, set: setFRate, type: 'number', step: '0.01', required: true },
              ].map(f => (
                <div key={f.label}>
                  <label className="block text-sm font-medium text-gray-400 mb-1">{f.label}</label>
                  {f.type === 'date' ? (
                    <DatePicker
                      value={f.value}
                      onChange={f.set}
                      className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm hover:border-gray-500"
                    />
                  ) : (
                    <input
                      type={f.type || 'text'}
                      step={f.step}
                      value={f.value}
                      onChange={(e) => f.set(e.target.value)}
                      required={f.required}
                      className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-gray-100 text-sm focus:outline-none focus:border-orange-500"
                    />
                  )}
                </div>
              ))}

              {/* Toggle descuento */}
              <div className={`rounded-lg p-3 border transition-colors ${
                fApplyDiscount ? 'bg-orange-900/20 border-orange-800/40' : 'bg-gray-800/40 border-gray-700'
              }`}>
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-gray-300">Aplicar descuento ({pct}%)</p>
                    {rateNum > 0 && (
                      <p className="text-xs text-gray-500 mt-0.5">
                        {fmt(rateNum)} → neto {fmt(netoPreview)}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setFApplyDiscount(v => !v)}
                    className={`relative w-11 h-6 rounded-full transition-colors ${
                      fApplyDiscount ? 'bg-orange-500' : 'bg-gray-600'
                    }`}
                  >
                    <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${
                      fApplyDiscount ? 'translate-x-5' : 'translate-x-0'
                    }`} />
                  </button>
                </div>
              </div>

              <div className="flex gap-3 pt-2">
                <button type="button" onClick={closeModal}
                  className="flex-1 px-4 py-2 bg-gray-800 text-gray-300 rounded-lg text-sm hover:bg-gray-700 transition-colors">
                  Cancelar
                </button>
                <button type="submit" disabled={scanning}
                  className={`flex-1 px-4 py-2 text-white rounded-lg text-sm transition-colors disabled:opacity-50 ${
                    scanned ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-orange-600 hover:bg-orange-500'
                  }`}>
                  {scanned ? 'Confirmar Datos' : 'Guardar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* New Order Drawer */}
      {orderDrawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div
            className={`absolute inset-0 transition-opacity duration-300 ${orderDrawerVisible ? 'opacity-100' : 'opacity-0'}`}
            onClick={closeOrderDrawer}
          />
          <div
            className={`relative w-full max-w-4xl bg-gray-950 border-l border-gray-800 shadow-2xl overflow-y-auto transform transition-transform duration-300 ease-out ${
              orderDrawerVisible ? 'translate-x-0' : 'translate-x-full'
            }`}
          >
            <div className="p-4 sm:p-6">
              <OrderDetail
                key="new-order-truck"
                orderId="new"
                defaultTruckId={truckId}
                onClose={closeOrderDrawer}
                onSaved={() => { fetchRows(); closeOrderDrawer() }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}