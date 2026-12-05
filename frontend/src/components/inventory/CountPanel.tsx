import { useEffect, useMemo, useState } from 'react'
import { Loader2, CheckCircle2, RotateCcw, Plus } from 'lucide-react'
import { InvClosing, InvItem } from '../../api/client'
import { Card, InvCtx, Msg, Stepper, errText, fmt, hm, md } from './common'

// 残りを数える画面。会場（閉店時・バイトも）と会社（火・金・担当者）の両方で使う。
// 数が変わっていない品目は「前回と同じ」で埋められる。
// 入れかけの数はこの端末に下書きとして残す（別のタブ・別のアプリに行っても、戻れば続きから。保存したら消す）。
// 会場では、リストに出ていない品目（メニューで使わないレジ袋など）を「品目を足す」で数えられる。

const draftKey = (loc: number, date: string) => `invCountDraft:${loc}:${date}`
const readDraft = (key: string): Record<number, number | ''> | null => {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : null } catch { return null }
}
const writeDraft = (key: string, v: Record<number, number | ''> | null) => {
  try { if (v) localStorage.setItem(key, JSON.stringify(v)); else localStorage.removeItem(key) } catch { /* 保存できない端末は下書きなし */ }
}

export default function CountPanel({ ctx, loc }: { ctx: InvCtx; loc: number }) {
  const { api, date, me } = ctx
  const isCompany = loc === 0
  const countDate = isCompany ? new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10) : date
  const [list, setList] = useState<InvItem[]>([])
  const [vals, setVals] = useState<Record<number, number | ''>>({})
  const [prev, setPrev] = useState<{ date: string | null; map: Map<number, number> }>({ date: null, map: new Map() })
  const [book, setBook] = useState<Map<number, number> | null>(null)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [status, setStatus] = useState<InvClosing | null>(null)
  const [restored, setRestored] = useState(false)
  const key = draftKey(loc, countDate)
  // 入力が変わるたびに下書きへ（読み込み中は書かない）
  const setValsDraft = (f: (v: Record<number, number | ''>) => Record<number, number | ''>) =>
    setVals(v => { const n = f(v); writeDraft(key, n); return n })
  const [blind, setBlind] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const r = await api.getCount(loc, countDate)
      const server: Record<number, number | ''> = Object.fromEntries(r.data.lines.map(l => [l.item_id, l.counted]))
      const draft = readDraft(key)
      // 下書きにある「足した品目」もリストに戻す
      const ids = new Set(r.data.items.map(i => i.id))
      const added = isCompany || !draft ? [] : me.items.filter(i => !ids.has(i.id) && i.id in draft)
      setList([...r.data.items, ...added])
      for (const i of added) ids.add(i.id)
      const kept = draft ? Object.fromEntries(Object.entries(draft).filter(([id, v]) => ids.has(Number(id)) && v !== '')) : {}
      setVals({ ...server, ...kept })
      setRestored(Object.keys(kept).length > 0)
      setPrev({ date: r.data.previous.date, map: new Map(r.data.previous.lines.map(l => [l.item_id, l.counted])) })
      setBook(r.data.book ? new Map(r.data.book.map(b => [b.item_id, b.qty])) : null)
      setSavedAt(r.data.saved_at)
      setBlind(!!r.data.blind)
      setMsg(null)
      if (!isCompany && r.data.saved_at) api.status(countDate).then(x => setStatus(x.data.stores.find(s => s.store_id === loc) || null)).catch(() => {})
    } catch (e) { setMsg({ kind: 'err', text: errText(e, '読み込めませんでした') }) }
    setLoading(false)
  }
  useEffect(() => { load() }, [loc, countDate]) // eslint-disable-line react-hooks/exhaustive-deps

  const groups = useMemo(() => [
    { title: '食材', rows: list.filter(i => i.category === 'food') },
    { title: '容器', rows: list.filter(i => i.category !== 'food') },
  ].filter(g => g.rows.length), [list])

  const empty = list.filter(i => vals[i.id] === undefined || vals[i.id] === '')
  const addable = isCompany ? [] : me.items.filter(i => i.active && !list.some(x => x.id === i.id))
  const addItem = (id: number) => {
    const it = addable.find(i => i.id === id)
    if (!it) return
    setList(l => [...l, it])
    setValsDraft(v => ({ ...v, [id]: '' }))
  }
  const fillPrev = () => setValsDraft(v => {
    const n = { ...v }
    for (const i of empty) if (prev.map.has(i.id)) n[i.id] = prev.map.get(i.id)!
    return n
  })

  const save = async () => {
    if (empty.length) {
      setMsg({ kind: 'err', text: `まだ入っていない品目があります：${empty.map(i => i.name).join('、')}（無いときは 0 を入れてください）` })
      return
    }
    setBusy(true)
    try {
      const r = await api.saveCount(loc, countDate, list.map(i => ({ item_id: i.id, counted: Number(vals[i.id]) })))
      setStatus(r.data.status)
      setMsg({ kind: 'ok', text: '保存しました。おつかれさまでした' })
      setSavedAt(new Date().toISOString())
      writeDraft(key, null); setRestored(false)
      ctx.onSaved()
      if (isCompany) load()
    } catch (e) { setMsg({ kind: 'err', text: errText(e, '保存できませんでした。電波の良い所でもう一度押してください') }) }
    setBusy(false)
  }

  if (loading) return <div className="flex justify-center py-10"><Loader2 className="w-7 h-7 animate-spin text-gray-400" /></div>

  return (
    <div className="space-y-4">
      <Msg kind="info">
        {isCompany
          ? <>会社（工房）に置いてある数を数えて入れてください。「記録上」は、入庫と積み込みから計算した数です。</>
          : <>{md(countDate)}の閉店後に、ヒュッテに<b>残っている数</b>を入れてください。開けた袋は 0.5 と数えます。{blind && <span className="block mt-1">前の数は見えないようにしています。見たままの数を入れてください。</span>}</>}
        {savedAt && <span className="block mt-1 font-bold">保存済み（{hm(savedAt)}）。直して保存し直せます。</span>}
        {restored && <span className="block mt-1 font-bold">入れかけの数を戻しました。まだ保存していないので、最後に「保存する」を押してください。</span>}
      </Msg>

      {empty.length > 0 && prev.date && (
        <button onClick={fillPrev} className="w-full py-3 rounded-xl border-2 border-dashed border-gray-300 text-gray-700 font-bold flex items-center justify-center gap-2">
          <RotateCcw className="w-4 h-4" />入っていない品目を前回（{md(prev.date)}）の数で埋める
        </button>
      )}

      {groups.map(g => (
        <Card key={g.title} title={g.title}>
          <ul className="divide-y divide-gray-100">
            {g.rows.map(i => (
              <li key={i.id} className="py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-bold text-gray-900 leading-tight">{i.name}</p>
                  <p className="text-xs text-gray-500">
                    {i.count_unit === 'kg' ? 'kgで量る（1.2 のように小数で入れられます）' : `${i.count_unit}で数える${i.half_ok ? '（開封済み＝0.5）' : ''}`}
                    {prev.map.has(i.id) && <button type="button" onClick={() => setValsDraft(v => ({ ...v, [i.id]: prev.map.get(i.id)! }))} className="ml-2 underline text-blue-600">前回 {fmt(prev.map.get(i.id))}</button>}
                    {book && <span className="ml-2">記録上 {fmt(book.get(i.id) || 0)}</span>}
                  </p>
                </div>
                <Stepper value={vals[i.id] ?? ''} onChange={v => setValsDraft(s => ({ ...s, [i.id]: v }))} step={i.half_ok ? 0.5 : 1} />
              </li>
            ))}
          </ul>
        </Card>
      ))}

      {addable.length > 0 && (
        <label className="w-full py-3 px-3 rounded-xl border-2 border-dashed border-gray-300 text-gray-700 font-bold flex items-center justify-center gap-2 relative">
          <Plus className="w-4 h-4" />リストに無い品目を足す（レジ袋など）
          <select value="" onChange={e => addItem(Number(e.target.value))} className="absolute inset-0 opacity-0 w-full" aria-label="リストに無い品目を足す">
            <option value="">選んでください</option>
            {addable.map(i => <option key={i.id} value={i.id}>{i.name}（{i.count_unit}）</option>)}
          </select>
        </label>
      )}

      {msg && <Msg kind={msg.kind}>{msg.text}</Msg>}

      {status && !isCompany && (
        <Card title="今日の締め">
          <p className="text-sm">残りの数え {status.counted ? <CheckCircle2 className="inline w-4 h-4 text-green-600" /> : 'まだ'}　レジ締め {status.sales_done ? <CheckCircle2 className="inline w-4 h-4 text-green-600" /> : 'まだ'}</p>
          {status.counted_by && <p className="text-xs text-gray-500">数えた人 {status.counted_by}さん{status.sales_by ? `／レジ締め ${status.sales_by}さん` : ''}</p>}
          {me.role !== 'part' && status.complete && (status.diffs.length
            ? <DiffList ctx={ctx} status={status} onChange={setStatus} />
            : <p className="text-sm text-green-700 font-bold">計算どおりでした</p>)}
        </Card>
      )}

      <div className="sticky bottom-0 -mx-4 px-4 py-3 bg-gray-50/95 border-t border-gray-200 z-10">
        <button onClick={save} disabled={busy} className="w-full max-w-md mx-auto block py-4 rounded-2xl bg-gray-900 text-white text-lg font-bold disabled:opacity-60">
          {busy ? <Loader2 className="w-6 h-6 animate-spin mx-auto" /> : savedAt ? '直して保存する' : '保存する'}
        </button>
      </div>
    </div>
  )
}

/** 記録との差。大きい差（確認待ち）は担当者が「この数で確定」か「記録の数のまま」を選ぶまで在庫に反映しない */
function DiffList({ ctx, status, onChange }: { ctx: InvCtx; status: InvClosing; onChange: (s: InvClosing) => void }) {
  const [err, setErr] = useState('')
  const admin = ctx.me.role === 'admin'
  const review = async (action: 'approve' | 'keep', itemId: number) => {
    try { const r = await ctx.api.reviewCount(status.count_id!, action, itemId); onChange(r.data.status); ctx.onSaved(); setErr('') } catch (e) { setErr(errText(e, 'できませんでした')) }
  }
  const holds = status.diffs.filter(d => d.review === 'hold')
  const rest = status.diffs.filter(d => d.review !== 'hold')
  return (
    <div className="space-y-2">
      {holds.length > 0 && (
        <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 space-y-2">
          <p className="text-sm font-bold text-amber-900">差が大きいので確認待ち（まだ在庫に反映していません）</p>
          {holds.map(d => (
            <div key={d.item_id} className="text-sm">
              <p><b>{d.name}</b>　数えた {fmt(d.counted)}{d.count_unit}／あるはず {fmt(d.expected)}（{d.diff > 0 ? '+' : ''}{fmt(d.diff)}）</p>
              {admin
                ? <div className="flex gap-2 mt-1"><button onClick={() => review('approve', d.item_id)} className="flex-1 py-2 rounded-lg bg-gray-900 text-white text-xs font-bold">この数で確定</button><button onClick={() => review('keep', d.item_id)} className="flex-1 py-2 rounded-lg border border-gray-400 text-xs font-bold">記録の数のまま</button></div>
                : null}
            </div>
          ))}
          <p className="text-xs text-amber-900">{admin ? '本当に減っていたら「この数で確定」、打ち間違いなら「記録の数のまま」。' : '担当の人が確かめます。'}数え直したときは、直して保存し直せばもう一度比べます。</p>
        </div>
      )}
      {rest.length > 0 && <Msg kind="warn">記録との差：{rest.map(d => `${d.name} ${d.diff > 0 ? '+' : ''}${fmt(d.diff)}${d.count_unit}${d.review === 'kept' ? '（記録の数のまま）' : d.review === 'approved' ? '（確定済み）' : ''}`).join('、')}</Msg>}
      {err && <Msg kind="err">{err}</Msg>}
    </div>
  )
}
