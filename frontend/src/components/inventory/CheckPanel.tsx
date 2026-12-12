import { useEffect, useRef, useState } from 'react'
import { Check, Loader2, Plus, X } from 'lucide-react'
import { InvCheckRow } from '../../api/client'
import { InvCtx, Msg, errText, hm, md } from './common'

// 積み込みチェック（担当者）。数とチェックは1行ずつすぐサーバーに保存する。
// 送れなかった変更は端末に残しておき、つながったら送り直す（タブを移ったり LINE と行き来しても消えない）。
// チェックした行は積み込み済みとして固定し、その数を在庫にも記録する。外すのは「直す」→「チェックを外す」だけ。

type Patch = { qty?: number | null; checked?: boolean; uncheck?: boolean }
const PENDING_KEY = 'inv-check-pending'

function readPending(): Record<number, Patch> {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY) || '{}') || {} } catch { return {} }
}
function writePending(p: Record<number, Patch>) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(p)) } catch { /* 保存できない端末はそのまま */ }
}

/** 夕方以降に開いたら次の日の分、それ以外は今日の分 */
function defaultDate() {
  const now = new Date(Date.now() + 9 * 3600 * 1000)
  if (now.getUTCHours() >= 17) now.setUTCDate(now.getUTCDate() + 1)
  return now.toISOString().slice(0, 10)
}

const num = (s: string): number | null => (s.trim() === '' ? null : Number.isFinite(Number(s)) ? Number(s) : null)

function Row({ row, onPatch, onDelete }: { row: InvCheckRow; onPatch: (p: Patch) => void; onDelete: () => void }) {
  const done = !!row.checked_at
  const [text, setText] = useState(row.qty == null ? '' : String(row.qty))
  const [armed, setArmed] = useState(false)
  const armedAt = useRef(0)
  const arm = () => { armedAt.current = Date.now(); setArmed(true) }
  // 「直す」「×」を続けて2回触れただけで外れたり消えたりしないように、少し間を置いてから効かせる
  const confirm = (fn: () => void) => { if (Date.now() - armedAt.current < 500) return; setArmed(false); fn() }
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(row.qty == null ? '' : String(row.qty)) }, [row.qty])
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 3000); return () => clearTimeout(t) }, [armed])
  const check = () => { if (!done) onPatch({ qty: num(text), checked: true }) }
  const commit = () => { const q = num(text); if (q !== row.qty) onPatch({ qty: q }) }

  return (
    <li className={`flex items-center gap-3 rounded-xl border px-2 py-2 ${done ? 'bg-gray-50 border-gray-200' : 'bg-white border-gray-300'}`}>
      <button onClick={check} disabled={done} aria-label={done ? `${row.name}は積み込み済み` : `${row.name}を積んだ`}
        className={`shrink-0 w-11 h-11 rounded-full border-2 flex items-center justify-center ${done ? 'bg-green-600 border-green-600 text-white' : 'border-gray-300 text-transparent'}`}>
        <Check className="w-6 h-6" strokeWidth={3} />
      </button>
      <div className="flex-1 min-w-0">
        <button onClick={check} disabled={done} className={`block w-full text-left font-bold leading-tight ${done ? 'text-gray-500' : 'text-gray-900'}`}>{row.name}</button>
        <div className="flex items-center gap-2 pt-1">
          <input type="text" inputMode="decimal" value={text} readOnly={done} aria-label={`${row.name}の数`}
            onFocus={() => { focused.current = true }}
            onChange={e => setText(e.target.value)}
            onBlur={() => { focused.current = false; if (!done) commit() }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
            className={`w-20 h-11 text-right pr-2 text-lg font-bold tabular-nums rounded-lg border ${done ? 'text-gray-500 border-transparent bg-gray-50' : 'border-gray-300'}`} />
          <span className={`text-xs ${done ? 'text-gray-400' : 'text-gray-600'}`}>{row.unit || ''}</span>
          {done && <span className="text-[11px] leading-tight text-green-700">積み込み済み<br />{hm(row.checked_at)} {row.checked_by_name || ''}</span>}
        </div>
      </div>
      {done ? (armed
        ? <button onClick={() => confirm(() => onPatch({ checked: false, uncheck: true }))} className="shrink-0 h-11 px-2 rounded-lg bg-red-600 text-white text-xs font-bold leading-tight">チェックを<br />外す</button>
        : <button onClick={arm} aria-label={`${row.name}を直す`} className="shrink-0 h-11 px-2 text-xs font-bold text-gray-500">直す</button>)
        : armed
          ? <button onClick={() => confirm(onDelete)} className="shrink-0 h-11 px-2 rounded-lg bg-red-600 text-white text-xs font-bold">消す</button>
          : <button onClick={arm} aria-label={`${row.name}を消す`} className="shrink-0 w-9 h-11 flex items-center justify-center text-gray-400"><X className="w-4 h-4" /></button>}
    </li>
  )
}

function AddForm({ onAdd }: { onAdd: (name: string, qty: number | null, unit: string) => Promise<boolean> }) {
  const [name, setName] = useState('')
  const [qty, setQty] = useState('')
  const [unit, setUnit] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <form className="flex gap-2" onSubmit={async e => {
      e.preventDefault(); if (!name.trim()) return
      setBusy(true)
      if (await onAdd(name.trim(), num(qty), unit.trim())) { setName(''); setQty(''); setUnit('') }
      setBusy(false)
    }}>
      <input value={name} onChange={e => setName(e.target.value)} placeholder="品目を足す" className="flex-1 min-w-0 h-11 rounded-lg border border-gray-300 px-3" />
      <input value={qty} onChange={e => setQty(e.target.value)} inputMode="decimal" placeholder="数" className="w-16 h-11 rounded-lg border border-gray-300 px-2 text-right" />
      <input value={unit} onChange={e => setUnit(e.target.value)} placeholder="単位" className="w-14 h-11 rounded-lg border border-gray-300 px-2" />
      <button disabled={busy} className="shrink-0 w-11 h-11 rounded-lg bg-gray-900 text-white flex items-center justify-center disabled:opacity-60" aria-label="足す"><Plus className="w-5 h-5" /></button>
    </form>
  )
}

export default function CheckPanel({ ctx }: { ctx: InvCtx }) {
  const [date, setDate] = useState(defaultDate)
  const [stores, setStores] = useState<{ id: number; name: string }[]>([])
  const [rows, setRows] = useState<InvCheckRow[] | null>(null)
  const [pending, setPending] = useState<Record<number, Patch>>(readPending)
  const [net, setNet] = useState<'ok' | 'err'>('ok')
  const [savedAt, setSavedAt] = useState<Date | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const pendingRef = useRef(pending)
  const flushing = useRef(false)
  const dateRef = useRef(date)
  dateRef.current = date
  const version = useRef(0)  // 保存するたびに進める。読み直しの途中で保存が入ったら、その読み直しの結果は古いので使わない
  const lastCheck = useRef(0)

  const setPend = (p: Record<number, Patch>) => { pendingRef.current = p; writePending(p); setPending(p) }

  const load = async (d = date) => {
    const v = version.current
    try {
      const r = await ctx.api.checks(d)
      if (d !== dateRef.current) return
      setStores(r.data.stores); setNet('ok')
      if (v !== version.current) return
      setRows(r.data.rows); setErr('')
    }
    catch (e) { if (!rows) setErr(errText(e, '読み込めませんでした')); setNet('err') }
  }

  // 送れていない変更を順に送る
  const flush = async () => {
    if (flushing.current) return
    flushing.current = true
    try {
      // 送っている間に増えた分も続けて送る
      for (let next = Object.entries(pendingRef.current)[0]; next; next = Object.entries(pendingRef.current)[0]) {
        const [id, p] = next
        try {
          const r = await ctx.api.patchCheck(Number(id), p)
          version.current++
          setRows(rs => rs && rs.map(x => (x.id === r.data.id ? r.data : x)))
          const rest = { ...pendingRef.current }
          if (JSON.stringify(rest[Number(id)]) === JSON.stringify(p)) delete rest[Number(id)]
          setPend(rest); setSavedAt(new Date()); setNet('ok')
        } catch (e: any) {
          if (e?.response?.status === 404) { const rest = { ...pendingRef.current }; delete rest[Number(id)]; setPend(rest); continue }
          setNet('err'); break
        }
      }
    } finally { flushing.current = false }
  }

  useEffect(() => { setRows(null); load(date) }, [date]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    flush()
    const tick = () => { if (document.visibilityState === 'visible') { flush(); load() } }
    const t = setInterval(tick, 10000)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('online', tick)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); window.removeEventListener('online', tick) }
  }, [date]) // eslint-disable-line react-hooks/exhaustive-deps

  const patch = (row: InvCheckRow, p: Patch) => {
    // 続けて2回触れたときに、繰り上がった次の行までチェックしない
    if (p.checked) { if (Date.now() - lastCheck.current < 400) return; lastCheck.current = Date.now() }
    version.current++
    // 画面にはすぐ出して、送るのは後ろで
    setRows(rs => rs && rs.map(x => x.id !== row.id ? x : {
      ...x, ...('qty' in p ? { qty: p.qty ?? null } : {}),
      ...('checked' in p ? { checked_at: p.checked ? new Date().toISOString() : null, checked_by_name: p.checked ? ctx.me.name : null } : {}),
    }))
    const merged: Patch = { ...pendingRef.current[row.id], ...p }
    if (p.checked) delete merged.uncheck
    setPend({ ...pendingRef.current, [row.id]: merged })
    flush()
  }

  const remove = async (row: InvCheckRow) => {
    try { await ctx.api.deleteCheck(row.id); version.current++; setRows(rs => rs && rs.filter(x => x.id !== row.id)); const rest = { ...pendingRef.current }; delete rest[row.id]; setPend(rest) }
    catch (e) { setErr(errText(e, '消せませんでした')) }
  }

  const add = async (storeId: number, name: string, qty: number | null, unit: string) => {
    try { const r = await ctx.api.addCheck({ date, store_id: storeId, name, unit, qty }); version.current++; setRows(rs => [...(rs || []), r.data]); setSavedAt(new Date()); return true }
    catch (e) { setErr(errText(e, '足せませんでした')); return false }
  }

  const fromPlan = async () => {
    setBusy(true)
    try { await ctx.api.checksFromPlan(date); await load() } catch (e) { setErr(errText(e, '作れませんでした')) }
    setBusy(false)
  }

  const nPending = Object.keys(pending).length
  // 読み直しで送る前の変更が巻き戻らないように、まだ送れていない分を上に重ねる
  const shown = (rows || []).map(r => {
    const p = pending[r.id]
    if (!p) return r
    return {
      ...r, ...('qty' in p ? { qty: p.qty ?? null } : {}),
      ...('checked' in p ? { checked_at: p.checked ? (r.checked_at || new Date().toISOString()) : null, checked_by_name: p.checked ? (r.checked_by_name || ctx.me.name) : null } : {}),
    }
  })

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="font-bold">{md(date)}に積む分</p>
        <input type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} className="h-9 rounded-lg border border-gray-300 px-2 text-sm" />
      </div>
      <p className="text-xs text-gray-500">
        {nPending ? <span className="text-amber-700 font-bold">まだ送れていない変更 {nPending}件（つながったら送ります）</span>
          : net === 'err' ? <span className="text-amber-700 font-bold">通信できません。つながったら読み直します</span>
          : savedAt ? `保存しました ${savedAt.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}` : '数を直してから丸をタップ　チェックした数で積み込み済みになります'}
      </p>
      {err && <Msg kind="err">{err}</Msg>}
      {!rows ? <div className="flex justify-center py-10"><Loader2 className="w-7 h-7 animate-spin text-gray-400" /></div> : (
        <>
          {!rows.length && (
            <Msg kind="info">
              <p>{md(date)}の積み込みはまだありません。下の会場ごとに品目を足すか、積み込みの案から作れます</p>
              <button onClick={fromPlan} disabled={busy} className="mt-2 px-4 py-2 rounded-lg bg-blue-600 text-white font-bold text-sm disabled:opacity-60">積み込みの案から作る</button>
            </Msg>
          )}
          {stores.map(s => {
            const list = shown.filter(r => r.store_id === s.id)
            const done = list.filter(r => r.checked_at).length
            const order = [...list.filter(r => !r.checked_at), ...list.filter(r => r.checked_at)]
            if (!list.length && rows.length) {
              return (
                <details key={s.id} className="rounded-xl border border-dashed border-gray-300 px-3 py-2">
                  <summary className="text-sm text-gray-500">{s.name}（なし）　品目を足す</summary>
                  <div className="pt-2"><AddForm onAdd={(n, q, u) => add(s.id, n, q, u)} /></div>
                </details>
              )
            }
            return (
              <section key={s.id} className="space-y-2">
                <div className="flex items-baseline justify-between border-b-2 border-gray-900 pb-1">
                  <h3 className="text-lg font-bold">{s.name}</h3>
                  <span className={`text-sm tabular-nums ${list.length && done === list.length ? 'text-green-700 font-bold' : 'text-gray-500'}`}>{done} / {list.length}</span>
                </div>
                {list.length > 0 && done === list.length && (
                  <p className="rounded-xl bg-green-600 text-white font-bold text-center py-3">{s.name}の積み込み完成</p>
                )}
                <ul className="space-y-2">
                  {order.map(r => <Row key={r.id} row={r} onPatch={p => patch(r, p)} onDelete={() => remove(r)} />)}
                </ul>
                <AddForm onAdd={(n, q, u) => add(s.id, n, q, u)} />
              </section>
            )
          })}
        </>
      )}
    </div>
  )
}
