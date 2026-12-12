import { Router, Request, Response, NextFunction } from 'express';
import { requireEventMode } from '../utils/billing';
import jwt from 'jsonwebtoken';
import db from '../db';
import { JWT_SECRET } from '../middleware/auth';
import { verifyPunchKey } from './liff';
import { installRichMenu } from './line';
import { getJSTDate, getJSTTime } from '../utils/jst';
import {
  COMPANY_LOC, InvRole, setLoadCheck, addDays, addMove, buildLoad, businessDate, closingStatus, confirmLoad, countOf, dayTypeOf,
  DAYTYPE_LABEL, forecastMenus, getSettings, invRole, items, menus, menusForStore, nextOpenDay, openDays, perCountSuggestions,
  reorderAlerts, salesOf, saveCount, saveSales, staleItems, stockAt,
  storeItemIds, reviewCount,
} from '../utils/inventory';
import { seedHibariMarket, hasInventoryRecords } from '../utils/inventory-seed';
import { notifyCounted, notifyHolds } from '../utils/inventory-notify';
import { receivePending } from '../utils/inventory-line';
import { readReceipt, receiptOcrAvailable } from '../utils/receipt-ocr';
import { toMinutes } from '../utils/venueSchedule';

// 催事の在庫・補充の API。
// LINE の中の画面（LIFF）からは打刻と同じ鍵（x-inv-key）で、管理画面からはいつものログイン（JWT）で使う。
// 権限: part（バイト）= 会場の残りの数え・買い足し・足りない連絡 / full（社員）= ＋レジ締め・差の確認 /
//       admin = ＋積み込みの確定・会社在庫・入庫・マスタ

const router = Router();

interface InvReq extends Request { inv?: { userId: number; companyId: number; role: InvRole; name: string } }

function auth(req: InvReq, res: Response, next: NextFunction): void {
  let uid = 0; let cid = 0;
  const key = String(req.headers['x-inv-key'] || '');
  if (key) {
    const k = verifyPunchKey(key);
    if (!k) { res.status(401).json({ error: '時間が経ったので、画面を閉じてもう一度開いてください' }); return; }
    uid = k.uid; cid = k.cid;
  } else {
    const token = String(req.headers['authorization'] || '').split(' ')[1];
    if (!token) { res.status(401).json({ error: '認証が必要です' }); return; }
    try { uid = Number((jwt.verify(token, JWT_SECRET) as any).id); } catch { res.status(401).json({ error: 'ログインし直してください' }); return; }
    cid = Number(req.headers['x-company-id']);
  }
  const role = cid ? invRole(cid, uid) : null;
  if (!role) { res.status(403).json({ error: 'このお店のスタッフではありません' }); return; }
  const u = db.prepare('SELECT name FROM users WHERE id = ?').get(uid) as { name: string };
  req.inv = { userId: uid, companyId: cid, role, name: u?.name || '' };
  next();
}

const need = (...roles: InvRole[]) => (req: InvReq, res: Response, next: NextFunction): void => {
  if (!roles.includes(req.inv!.role)) { res.status(403).json({ error: 'この操作は担当の人だけができます' }); return; }
  next();
};

function enabled(req: InvReq, res: Response, next: NextFunction): void {
  if (!getSettings(req.inv!.companyId)?.enabled) { res.status(404).json({ error: '在庫の機能はまだ使えるようになっていません' }); return; }
  next();
}

router.use(auth);
// 催事の在庫は催事モードの会社だけ（お客様の会社では 403）
router.use(requireEventMode);

const storeName = (companyId: number) => {
  const rows = db.prepare('SELECT id, name FROM stores WHERE company_id = ?').all(companyId) as { id: number; name: string }[];
  const m = new Map(rows.map(r => [r.id, r.name]));
  return (id: number) => (id === COMPANY_LOC ? '会社（工房）' : m.get(id) || `会場${id}`);
};

function checkStore(req: InvReq, res: Response, storeId: number, allowCompany = false): boolean {
  const s = getSettings(req.inv!.companyId);
  if ((allowCompany && storeId === COMPANY_LOC) || s?.store_ids.includes(storeId)) return true;
  res.status(400).json({ error: '会場を選んでください' });
  return false;
}

/** 締め（数え・レジ締め）を入れ直せる日: バイトは今日だけ / 社員は7日前まで / 担当者はいつでも */
function canEditDate(req: InvReq, res: Response, date: string): boolean {
  const { role } = req.inv!;
  const today = businessDate();
  if (role === 'admin') return true;
  if (date > today) { res.status(400).json({ error: '先の日付には入れられません' }); return false; }
  if (role === 'part' && date !== today) { res.status(403).json({ error: '今日の分だけ入れられます。前の日の分は社員さんか担当の人に伝えてください' }); return false; }
  if (role === 'full' && date < addDays(today, -7)) { res.status(403).json({ error: '7日より前の分は担当の人が直します' }); return false; }
  return true;
}

const validDate = (d: unknown) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);

/** 今日の自分の会場（打刻中の会場 → 今日のシフトの会場 → 最初の会場） */
function myStore(companyId: number, userId: number, storeIds: number[]): number | null {
  const today = getJSTDate();
  const tr = db.prepare(`SELECT store_id FROM time_records WHERE company_id = ? AND user_id = ? AND date = ? ORDER BY id DESC LIMIT 1`).get(companyId, userId, today) as any;
  if (tr?.store_id && storeIds.includes(tr.store_id)) return tr.store_id;
  const sh = db.prepare('SELECT store_id FROM shifts WHERE company_id = ? AND user_id = ? AND date = ? ORDER BY start_time LIMIT 1').get(companyId, userId, today) as any;
  if (sh?.store_id && storeIds.includes(sh.store_id)) return sh.store_id;
  return storeIds[0] ?? null;
}

/** 積み込みの対象日: 今日開く会場で、まだ閉店前・未確定なら今日、そうでなければ次に開く日 */
function loadTargetDate(companyId: number, storeId: number): string | null {
  const today = businessDate();
  const close = openDays(companyId, [storeId], today, today).get(storeId)!.get(today);
  const load = db.prepare('SELECT status FROM inv_loads WHERE company_id = ? AND store_id = ? AND date = ?').get(companyId, storeId, today) as any;
  const nowMin = toMinutes(getJSTTime());
  if (close && load?.status !== 'confirmed' && nowMin >= 5 * 60 && nowMin < close) return today;
  return nextOpenDay(companyId, storeId, today);
}

// GET /api/inventory/me - 画面を開いたときに必要なものをまとめて返す
router.get('/me', (req: InvReq, res: Response): void => {
  const { companyId, userId, role, name } = req.inv!;
  const s = getSettings(companyId);
  if (!s?.enabled) { res.json({ enabled: false, role, name }); return; }
  const nameOf = storeName(companyId);
  res.json({
    enabled: true, role, name,
    date: businessDate(),
    stores: s.store_ids.map(id => ({ id, name: nameOf(id) })),
    my_store: myStore(companyId, userId, s.store_ids),
    ocr: receiptOcrAvailable(),
    items: items(companyId),
    menus: menus(companyId),
    store_items: Object.fromEntries(s.store_ids.map(id => [id, storeItemIds(companyId, id)])),
    announcements: db.prepare('SELECT id, store_id, date, text FROM inv_announcements WHERE company_id = ? AND date = ? ORDER BY id').all(companyId, businessDate()),
  });
});

// その日のお知らせ（「ガスを1本持って帰る」など）。store_id が空なら全会場
router.get('/announcements', enabled, need('admin'), (req: InvReq, res: Response): void => {
  res.json(db.prepare('SELECT * FROM inv_announcements WHERE company_id = ? AND date >= ? ORDER BY date, id').all(req.inv!.companyId, businessDate()));
});

router.post('/announcements', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const date = validDate(req.body?.date) || businessDate();
  const storeId = req.body?.store_id ? Number(req.body.store_id) : null;
  const text = String(req.body?.text || '').trim().slice(0, 200);
  if (!text) { res.status(400).json({ error: 'お知らせを入れてください' }); return; }
  const r = db.prepare('INSERT INTO inv_announcements (company_id, store_id, date, text) VALUES (?, ?, ?, ?)').run(companyId, storeId, date, text);
  res.json({ ok: true, id: r.lastInsertRowid });
});

router.delete('/announcements/:id', enabled, need('admin'), (req: InvReq, res: Response): void => {
  db.prepare('DELETE FROM inv_announcements WHERE id = ? AND company_id = ?').run(Number(req.params.id), req.inv!.companyId);
  res.json({ ok: true });
});

// GET /api/inventory/count?loc=&date= - 数える画面（前回の数も返す。「昨日と同じ」用）
router.get('/count', enabled, (req: InvReq, res: Response): void => {
  const { companyId, role } = req.inv!;
  const loc = Number(req.query.loc);
  if (loc === COMPANY_LOC && role !== 'admin') { res.status(403).json({ error: '会社の在庫は担当の人だけが数えます' }); return; }
  if (!checkStore(req, res, loc, true)) return;
  const date = validDate(req.query.date) || businessDate();
  const here = loc === COMPANY_LOC ? null : new Set(storeItemIds(companyId, loc));
  const cur = countOf(companyId, loc, date);
  // その日に数えた品目は出す（「品目を足す」で数えたレジ袋など、記録上0でメニューにも無い物）
  const counted = new Set<number>((cur?.lines || []).map((l: any) => l.item_id));
  const list = items(companyId).filter(i => (loc === COMPANY_LOC ? i.track_company : here!.has(i.id) || counted.has(i.id)));
  const prev = db.prepare(`
    SELECT c.date, l.item_id, l.counted FROM inv_counts c JOIN inv_count_lines l ON l.count_id = c.id
    WHERE c.company_id = ? AND c.loc = ? AND c.date < ? ORDER BY c.date DESC
  `).all(companyId, loc, date) as { date: string; item_id: number; counted: number }[];
  const prevDate = prev[0]?.date || null;
  // 会場の数えは何も見ずに数える（記録上の数・前回の数に合わせて入れてしまわないように）。担当者だけは直すために見える
  const showExpected = role === 'admin';
  const showPrev = role === 'admin' || loc === COMPANY_LOC;
  const stock = showExpected ? stockAt(companyId, loc) : null;
  res.json({
    loc, date, items: list,
    lines: cur?.lines.map((l: any) => ({ item_id: l.item_id, counted: l.counted, ...(showExpected ? { expected: l.expected, review: l.review } : {}) })) || [],
    saved_at: cur?.updated_at || null,
    finalized: !!cur?.finalized,
    blind: !showPrev,
    previous: showPrev ? { date: prevDate, lines: prev.filter(p => p.date === prevDate).map(p => ({ item_id: p.item_id, counted: p.counted })) } : { date: null, lines: [] },
    ...(stock ? { book: list.map(i => ({ item_id: i.id, qty: stock.get(i.id) || 0 })) } : {}),
  });
});

// POST /api/inventory/count { loc, date, lines: [{ item_id, counted }] }
router.post('/count', enabled, (req: InvReq, res: Response): void => {
  const { companyId, userId, role } = req.inv!;
  const loc = Number(req.body?.loc);
  if (loc === COMPANY_LOC && role !== 'admin') { res.status(403).json({ error: '会社の在庫は担当の人だけが数えます' }); return; }
  if (!checkStore(req, res, loc, true)) return;
  const date = validDate(req.body?.date) || businessDate();
  if (!canEditDate(req, res, date)) return;
  const known = new Set(items(companyId).map(i => i.id));
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : [])
    .map((l: any) => ({ item_id: Number(l.item_id), counted: Number(l.counted) }))
    .filter((l: any) => known.has(l.item_id) && Number.isFinite(l.counted) && l.counted >= 0);
  if (!lines.length) { res.status(400).json({ error: '数が1つも入っていません' }); return; }
  saveCount(companyId, loc, date, lines, userId);
  if (loc !== COMPANY_LOC) notifyCounted(companyId, loc, date, req.inv!.name).catch(e => console.error('[inventory-notify] counted', e));
  const st = loc === COMPANY_LOC ? null : closingStatus(companyId, loc, date);
  res.json({ ok: true, status: st && role === 'part' ? { ...st, diffs: [], holds: 0 } : st });
});

// POST /api/inventory/count/review { count_id, action: 'approve' | 'keep', item_id? } - 確認待ちを確定（担当者）
router.post('/count/review', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const action = req.body?.action === 'keep' ? 'keep' : req.body?.action === 'approve' ? 'approve' : null;
  if (!action) { res.status(400).json({ error: 'どうするか選んでください' }); return; }
  const n = reviewCount(companyId, Number(req.body?.count_id), action, userId, req.body?.item_id ? Number(req.body.item_id) : undefined);
  if (!n) { res.status(400).json({ error: '確認待ちはもうありません' }); return; }
  const c = db.prepare('SELECT loc, date FROM inv_counts WHERE id = ?').get(Number(req.body?.count_id)) as any;
  res.json({ ok: true, status: closingStatus(companyId, c.loc, c.date) });
});

// GET /api/inventory/sales?store_id=&date= - レジ締めの画面
router.get('/sales', enabled, need('admin', 'full'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const storeId = Number(req.query.store_id);
  if (!checkStore(req, res, storeId)) return;
  const date = validDate(req.query.date) || businessDate();
  res.json({ store_id: storeId, date, menus: menusForStore(menus(companyId), storeId), sales: salesOf(companyId, storeId, date), ocr: receiptOcrAvailable() });
});

// POST /api/inventory/sales/read { store_id, image, media_type } - 締めレシートの写真を読む（保存はしない）
router.post('/sales/read', enabled, need('admin', 'full'), async (req: InvReq, res: Response): Promise<void> => {
  const { companyId } = req.inv!;
  if (!receiptOcrAvailable()) { res.status(400).json({ error: '写真の読み取りはまだ使えません。数を手で入れてください' }); return; }
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const image = String(req.body?.image || '').replace(/^data:[^,]+,/, '');
  const mt = ['image/jpeg', 'image/png', 'image/webp'].includes(req.body?.media_type) ? req.body.media_type : 'image/jpeg';
  if (image.length < 1000) { res.status(400).json({ error: '写真がありません' }); return; }
  try {
    const result = await readReceipt(image, mt, menusForStore(menus(companyId), storeId));
    res.json(result);
  } catch (e: any) {
    console.error('[inventory] レシート読み取り失敗', e?.status || '', String(e?.message || e).slice(0, 200));
    res.status(502).json({ error: 'レシートを読み取れませんでした。撮り直すか、数を手で入れてください' });
  }
});

// POST /api/inventory/sales { store_id, date, lines: [{ menu_id, qty, amount? }], total_amount?, source?, photo? }
router.post('/sales', enabled, need('admin', 'full'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const date = validDate(req.body?.date) || businessDate();
  if (!canEditDate(req, res, date)) return;
  const known = new Set(menusForStore(menus(companyId), storeId).map(m => m.id));
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : [])
    .map((l: any) => ({ menu_id: Number(l.menu_id), qty: Math.max(0, Number(l.qty) || 0), amount: l.amount == null || l.amount === '' ? null : Number(l.amount) }))
    .filter((l: any) => known.has(l.menu_id));
  const photo = typeof req.body?.photo === 'string' && req.body.photo.length < 3_000_000 ? req.body.photo : null;
  saveSales(companyId, storeId, date, lines, {
    userId, source: req.body?.source === 'photo' ? 'photo' : 'manual',
    total: req.body?.total_amount == null || req.body.total_amount === '' ? null : Number(req.body.total_amount),
    photo, ocrRaw: req.body?.ocr_raw ? JSON.stringify(req.body.ocr_raw).slice(0, 20000) : null,
  });
  notifyHolds(companyId, storeId, date).catch(e => console.error('[inventory-notify] holds', e));
  res.json({ ok: true, status: closingStatus(companyId, storeId, date) });
});

// GET /api/inventory/status?date= - 会場ごとの締めの状況（バイトには差を見せない）
router.get('/status', enabled, (req: InvReq, res: Response): void => {
  const { companyId, role } = req.inv!;
  const s = getSettings(companyId)!;
  const date = validDate(req.query.date) || businessDate();
  const nameOf = storeName(companyId);
  const open = openDays(companyId, s.store_ids, date, date);
  res.json({
    date,
    stores: s.store_ids.map(id => {
      const st = closingStatus(companyId, id, date);
      return { ...st, name: nameOf(id), open_today: open.get(id)!.has(date), ...(role === 'part' ? { diffs: [], holds: 0 } : {}) };
    }),
  });
});

// POST /api/inventory/local-buy { store_id, item_id, qty, note } - 会場の近くで買い足した
router.post('/local-buy', enabled, (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const itemId = Number(req.body?.item_id); const qty = Number(req.body?.qty);
  if (!items(companyId).some(i => i.id === itemId) || !(qty > 0)) { res.status(400).json({ error: '品目と数を入れてください' }); return; }
  addMove(companyId, storeId, businessDate(), itemId, qty, 'local_buy', String(req.body?.note || '').slice(0, 200) || null, userId);
  res.json({ ok: true });
});

// 足りない連絡
router.get('/requests', enabled, (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const nameOf = storeName(companyId);
  const rows = db.prepare(`
    SELECT r.*, i.name AS item_name, i.count_unit, u.name AS user_name FROM inv_requests r
    JOIN inv_items i ON i.id = r.item_id LEFT JOIN users u ON u.id = r.user_id
    WHERE r.company_id = ? AND (r.status = 'open' OR r.created_at >= datetime('now', '-3 days')) ORDER BY r.id DESC
  `).all(companyId) as any[];
  res.json(rows.map(r => ({ ...r, store_name: nameOf(r.store_id) })));
});

router.post('/requests', enabled, (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const itemId = Number(req.body?.item_id); const qty = Number(req.body?.qty);
  if (!items(companyId).some(i => i.id === itemId) || !(qty > 0)) { res.status(400).json({ error: '品目と数を入れてください' }); return; }
  db.prepare('INSERT INTO inv_requests (company_id, store_id, item_id, qty, note, user_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(companyId, storeId, itemId, qty, String(req.body?.note || '').slice(0, 200) || null, userId);
  res.json({ ok: true });
});

router.delete('/requests/:id', enabled, (req: InvReq, res: Response): void => {
  const { companyId, userId, role } = req.inv!;
  const r = db.prepare(`SELECT * FROM inv_requests WHERE id = ? AND company_id = ? AND status = 'open'`).get(Number(req.params.id), companyId) as any;
  if (!r || (role !== 'admin' && r.user_id !== userId)) { res.status(404).json({ error: '取り消せる連絡がありません' }); return; }
  db.prepare('DELETE FROM inv_requests WHERE id = ?').run(r.id);
  res.json({ ok: true });
});

// 積み込みチェック（担当者）。数とチェックは1行ずつすぐ保存するので、タブを移っても別のスマホからでも同じものが見える
const CHECK_COLS = 'c.id, c.store_id, c.date, c.name, c.unit, c.qty, c.sort, c.checked_at, c.updated_at, u.name AS checked_by_name, EXISTS(SELECT 1 FROM inv_moves m WHERE m.company_id = c.company_id AND m.ref = \'check:\' || c.id) AS stocked';
const checkRow = (companyId: number, id: number) => db.prepare(`SELECT ${CHECK_COLS} FROM inv_load_checks c LEFT JOIN users u ON u.id = c.checked_by WHERE c.id = ? AND c.company_id = ?`).get(id, companyId);

// GET /api/inventory/load/check?date=
router.get('/load/check', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const date = validDate(req.query.date) || businessDate();
  const nameOf = storeName(companyId);
  const rows = db.prepare(`SELECT ${CHECK_COLS} FROM inv_load_checks c LEFT JOIN users u ON u.id = c.checked_by WHERE c.company_id = ? AND c.date = ? ORDER BY c.sort, c.id`).all(companyId, date);
  res.json({ date, stores: getSettings(companyId)!.store_ids.map(id => ({ id, name: nameOf(id) })), rows });
});

// POST /api/inventory/load/check { date, store_id, name, unit, qty }
router.post('/load/check', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const date = validDate(req.body?.date);
  const name = String(req.body?.name || '').trim();
  if (!date || !name) { res.status(400).json({ error: '品目の名前を入れてください' }); return; }
  const qty = req.body?.qty === '' || req.body?.qty == null ? null : Number(req.body.qty);
  const sort = (db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM inv_load_checks WHERE company_id = ? AND date = ? AND store_id = ?').get(companyId, date, storeId) as any).n;
  const r = db.prepare('INSERT INTO inv_load_checks (company_id, store_id, date, name, unit, qty, sort, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(companyId, storeId, date, name, String(req.body?.unit || '').trim() || null, Number.isFinite(qty) ? qty : null, sort, userId);
  res.json(checkRow(companyId, Number(r.lastInsertRowid)));
});

// PATCH /api/inventory/load/check/:id { qty?, checked?, uncheck?, name?, unit? }
// チェック済みの行は固定。外すのは uncheck: true を付けたときだけで、それ以外の変更は受けずに今の行を返す
// （別の端末に残っていた古い変更が後から届いても、チェックや積んだ数が変わらないように）
router.patch('/load/check/:id', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const id = Number(req.params.id);
  if (!checkRow(companyId, id)) { res.status(404).json({ error: 'この行は消されています。画面を開き直してください' }); return; }
  const b = req.body || {};
  const before = checkRow(companyId, id) as any;
  if (before.checked_at) {
    if (b.checked !== false || b.uncheck !== true) { res.json({ ...before, locked: true }); return; }
    setLoadCheck(companyId, id, false, userId);
  }
  if ('qty' in b) { const q = b.qty === '' || b.qty == null ? null : Number(b.qty); db.prepare('UPDATE inv_load_checks SET qty = ? WHERE id = ?').run(Number.isFinite(q) ? q : null, id); }
  if ('name' in b && String(b.name).trim()) db.prepare('UPDATE inv_load_checks SET name = ? WHERE id = ?').run(String(b.name).trim(), id);
  if ('unit' in b) db.prepare('UPDATE inv_load_checks SET unit = ? WHERE id = ?').run(String(b.unit || '').trim() || null, id);
  if (b.checked === true) setLoadCheck(companyId, id, true, userId);
  db.prepare('UPDATE inv_load_checks SET updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = ?').run(userId, id);
  res.json(checkRow(companyId, id));
});

router.delete('/load/check/:id', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const row = checkRow(req.inv!.companyId, Number(req.params.id)) as any;
  if (row?.checked_at) { res.status(409).json({ error: '積み込み済みの行です。チェックを外してから消してください' }); return; }
  db.prepare('DELETE FROM inv_load_checks WHERE id = ? AND company_id = ?').run(Number(req.params.id), req.inv!.companyId);
  res.json({ ok: true });
});

// POST /api/inventory/load/check/from-plan { date } - 積み込みの案（積む数が1以上の品目）から行を作る。もうある品目は足さない
router.post('/load/check/from-plan', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const date = validDate(req.body?.date);
  if (!date) { res.status(400).json({ error: '日付がありません' }); return; }
  const ins = db.prepare('INSERT INTO inv_load_checks (company_id, store_id, date, name, unit, qty, sort, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  let added = 0;
  db.transaction(() => {
    for (const storeId of getSettings(companyId)!.store_ids) {
      const have = new Set((db.prepare('SELECT name FROM inv_load_checks WHERE company_id = ? AND date = ? AND store_id = ?').all(companyId, date, storeId) as { name: string }[]).map(r => r.name));
      let sort = (db.prepare('SELECT COALESCE(MAX(sort), 0) AS n FROM inv_load_checks WHERE company_id = ? AND date = ? AND store_id = ?').get(companyId, date, storeId) as any).n;
      for (const l of buildLoad(companyId, storeId, date).lines) {
        if (!(l.qty > 0) || have.has(l.name)) continue;
        ins.run(companyId, storeId, date, l.name, l.count_unit, l.qty, ++sort, userId); added++;
      }
    }
  })();
  res.json({ ok: true, added });
});

// GET /api/inventory/load?store_id=&date= - 積み込みリスト（担当者）
router.get('/load', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const s = getSettings(companyId)!;
  const nameOf = storeName(companyId);
  const companyStock = stockAt(companyId, COMPANY_LOC);
  const its = new Map(items(companyId).map(i => [i.id, i]));
  const storeIds = req.query.store_id ? [Number(req.query.store_id)] : s.store_ids;
  const out = [];
  for (const id of storeIds) {
    if (!s.store_ids.includes(id)) continue;
    const date = validDate(req.query.date) || loadTargetDate(companyId, id);
    if (!date) { out.push({ store_id: id, name: nameOf(id), date: null, lines: [], status: 'none' }); continue; }
    const plan = buildLoad(companyId, id, date);
    const fm = forecastMenus(companyId, id, date, s);
    const ms = new Map(menus(companyId).map(m => [m.id, m.name]));
    out.push({
      ...plan, name: nameOf(id),
      daytype: DAYTYPE_LABEL[dayTypeOf(date, s)],
      forecast: [...fm].map(([mid, f]) => ({ menu_id: mid, name: ms.get(mid), qty: Math.round(f.qty), basis: f.basis })),
      stale: staleItems(companyId, id, businessDate()),
      lines: plan.lines.map(l => ({ ...l, company_stock: its.get(l.item_id)?.track_company ? companyStock.get(l.item_id) || 0 : null })),
    });
  }
  res.json({ margin_pct: s.margin_pct, loads: out, reorder: reorderAlerts(companyId, businessDate()), per_count: perCountSuggestions(companyId, businessDate()) });
});

// POST /api/inventory/load/confirm { store_id, date, lines: [{ item_id, qty }] }
router.post('/load/confirm', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const storeId = Number(req.body?.store_id);
  if (!checkStore(req, res, storeId)) return;
  const date = validDate(req.body?.date);
  if (!date) { res.status(400).json({ error: '届ける日がありません' }); return; }
  const known = new Set(items(companyId).map(i => i.id));
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : [])
    .map((l: any) => ({ item_id: Number(l.item_id), qty: Number(l.qty) }))
    .filter((l: any) => known.has(l.item_id) && Number.isFinite(l.qty) && l.qty >= 0);
  confirmLoad(companyId, storeId, date, lines, userId);
  res.json({ ok: true, load: buildLoad(companyId, storeId, date) });
});

// 入荷待ち（注文済みでまだ届いていない分）。LINE で「シモジマ届いた」と送ると、ここからまとめて入庫の案になる
router.get('/pending', enabled, need('admin'), (req: InvReq, res: Response): void => {
  res.json(db.prepare(`SELECT p.*, i.name, i.count_unit FROM inv_pending p JOIN inv_items i ON i.id = p.item_id WHERE p.company_id = ? ORDER BY p.status, p.id`).all(req.inv!.companyId));
});

// POST /api/inventory/pending { supplier, note?, lines: [{ item_id, qty }] }
router.post('/pending', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const supplier = String(req.body?.supplier || '').trim().slice(0, 40);
  const known = new Set(items(companyId).map(i => i.id));
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : []).map((l: any) => ({ item_id: Number(l.item_id), qty: Number(l.qty) })).filter((l: any) => known.has(l.item_id) && l.qty > 0);
  if (!supplier || !lines.length) { res.status(400).json({ error: '仕入れ先と品目・数を入れてください' }); return; }
  const ins = db.prepare('INSERT INTO inv_pending (company_id, supplier, item_id, qty, note) VALUES (?, ?, ?, ?, ?)');
  const note = req.body?.note ? String(req.body.note).slice(0, 200) : null;
  db.transaction(() => { for (const l of lines) ins.run(companyId, supplier, l.item_id, l.qty, note); })();
  res.json({ ok: true, count: lines.length });
});

// POST /api/inventory/pending/receive { ids } - 届いた（入荷待ちから会社在庫へ）
router.post('/pending/receive', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n: number) => n > 0);
  const done = receivePending(req.inv!.companyId, req.inv!.userId, ids);
  if (!done.length) { res.status(400).json({ error: 'もう入庫済みか、取り消された注文です' }); return; }
  res.json({ ok: true, count: done.length });
});

router.delete('/pending/:id', enabled, need('admin'), (req: InvReq, res: Response): void => {
  db.prepare("UPDATE inv_pending SET status = 'cancelled' WHERE id = ? AND company_id = ? AND status = 'open'").run(Number(req.params.id), req.inv!.companyId);
  res.json({ ok: true });
});

// POST /api/inventory/purchase { item_id, qty, note, date? } - 会社に入庫（仕入れが届いた）
router.post('/purchase', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const { companyId, userId } = req.inv!;
  const itemId = Number(req.body?.item_id); const qty = Number(req.body?.qty);
  if (!items(companyId).some(i => i.id === itemId) || !(qty > 0)) { res.status(400).json({ error: '品目と数を入れてください' }); return; }
  addMove(companyId, COMPANY_LOC, validDate(req.body?.date) || businessDate(), itemId, qty, 'purchase', String(req.body?.note || '').slice(0, 200) || null, userId);
  res.json({ ok: true });
});

// GET /api/inventory/stock - 置き場所ごとの今の在庫（社員以上）
router.get('/stock', enabled, need('admin', 'full'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const s = getSettings(companyId)!;
  const nameOf = storeName(companyId);
  const locs = [COMPANY_LOC, ...s.store_ids];
  res.json({
    locs: locs.map(l => ({ id: l, name: nameOf(l) })),
    items: items(companyId),
    stock: Object.fromEntries(locs.map(l => [l, Object.fromEntries(stockAt(companyId, l))])),
    store_items: Object.fromEntries(s.store_ids.map(id => [id, storeItemIds(companyId, id)])),
    reorder: reorderAlerts(companyId, businessDate()),
  });
});

// GET /api/inventory/history?days=14 - 締めの記録（売上・差）
router.get('/history', enabled, need('admin', 'full'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const s = getSettings(companyId)!;
  const nameOf = storeName(companyId);
  const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
  const to = businessDate(); const from = addDays(to, -days + 1);
  const rows = [];
  for (let d = to; d >= from; d = addDays(d, -1)) {
    for (const id of s.store_ids) {
      const st = closingStatus(companyId, id, d);
      const sale = salesOf(companyId, id, d);
      if (!st.counted && !sale) continue;
      rows.push({ ...st, name: nameOf(id), total_amount: sale?.total_amount ?? null, lines: sale?.lines || [] });
    }
  }
  res.json(rows);
});

// POST /api/inventory/items/:id/per-count { per_count } - 実績から出した「1袋＝◯食」に直す（担当者）
router.post('/items/:id/per-count', enabled, need('admin'), (req: InvReq, res: Response): void => {
  const v = Number(req.body?.per_count);
  if (!(v > 0)) { res.status(400).json({ error: '数が正しくありません' }); return; }
  const r = db.prepare('UPDATE inv_items SET per_count = ? WHERE id = ? AND company_id = ?').run(v, Number(req.params.id), req.inv!.companyId);
  if (!r.changes) { res.status(404).json({ error: '品目がありません' }); return; }
  res.json({ ok: true });
});

// ---------- マスタ・設定（担当者） ----------

router.get('/master', need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const stores = db.prepare('SELECT id, name FROM stores WHERE company_id = ? ORDER BY id').all(companyId);
  const users = db.prepare(`
    SELECT u.id, u.name, CASE WHEN uli.id IS NULL THEN 0 ELSE 1 END AS line_linked FROM users u
    JOIN user_companies uc ON uc.user_id = u.id AND uc.company_id = ?
    LEFT JOIN user_line_ids uli ON uli.user_id = u.id
    WHERE u.is_active = 1 AND (uc.role = 'admin' OR uc.employment_type = 'full_time' OR u.role IN ('admin', 'super_admin'))
    ORDER BY u.name
  `).all(companyId);
  res.json({
    settings: getSettings(companyId),
    stores, users,
    items: items(companyId, true),
    menus: menus(companyId, true),
    baselines: db.prepare('SELECT store_id, menu_id, daytype, qty FROM inv_baselines WHERE company_id = ?').all(companyId),
    has_records: hasInventoryRecords(companyId),
  });
});

router.post('/seed', need('admin'), (req: InvReq, res: Response): void => {
  try { res.json(seedHibariMarket(req.inv!.companyId, !!req.body?.replace)); } catch (e: any) { res.status(400).json({ error: e.message }); }
});

router.put('/settings', need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const b = req.body || {};
  const ids = (v: unknown) => JSON.stringify((Array.isArray(v) ? v : []).map(Number).filter(n => n > 0));
  const special: Record<string, string> = {};
  for (const [k, v] of Object.entries(b.special_days || {})) if (validDate(k) && ['weekday', 'sat', 'sun'].includes(String(v))) special[k] = String(v);
  const before = db.prepare('SELECT enabled FROM inv_settings WHERE company_id = ?').get(companyId) as { enabled: number } | undefined;
  db.prepare(`
    INSERT INTO inv_settings (company_id, enabled, store_ids, notify_user_ids, margin_pct, special_days, active_from, active_to, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(company_id) DO UPDATE SET enabled = excluded.enabled, store_ids = excluded.store_ids, notify_user_ids = excluded.notify_user_ids,
      margin_pct = excluded.margin_pct, special_days = excluded.special_days, active_from = excluded.active_from, active_to = excluded.active_to,
      updated_at = CURRENT_TIMESTAMP
  `).run(companyId, b.enabled ? 1 : 0, ids(b.store_ids), ids(b.notify_user_ids), Math.max(0, Math.min(100, Number(b.margin_pct) || 0)),
    JSON.stringify(special), validDate(b.active_from), validDate(b.active_to));
  // 在庫を使う／やめるで LINE の下のメニューを付け直す（使っている間は「シフトの相談」の枠が「締め・在庫」）
  if (!!before?.enabled !== !!b.enabled) installRichMenu(companyId).catch(e => console.error('[inventory] メニューの付け直しに失敗', e));
  res.json({ ok: true, settings: getSettings(companyId) });
});

const ITEM_FIELDS = ['name', 'category', 'count_unit', 'use_unit', 'per_count', 'half_ok', 'source', 'track_company', 'lead_days', 'cap_per_venue', 'tolerance', 'note', 'sort', 'active', 'keep_at_venue'] as const;

function itemValues(b: any) {
  const num = (v: unknown, d: number | null) => (v === '' || v == null ? d : Number(v));
  return [
    String(b.name || '').trim(), b.category === 'container' ? 'container' : 'food', String(b.count_unit || '個'), String(b.use_unit || b.count_unit || '個'),
    Math.max(0.0001, Number(b.per_count) || 1), b.half_ok ? 1 : 0, b.source === 'purchase' ? 'purchase' : 'kobo', b.track_company ? 1 : 0,
    num(b.lead_days, null), num(b.cap_per_venue, null), Math.max(0, Number(b.tolerance) || 0), b.note ? String(b.note) : null, Number(b.sort) || 0, b.active === 0 || b.active === false ? 0 : 1,
    num(b.keep_at_venue, null),
  ];
}

router.post('/items', need('admin'), (req: InvReq, res: Response): void => {
  const v = itemValues(req.body || {});
  if (!v[0]) { res.status(400).json({ error: '名前を入れてください' }); return; }
  const r = db.prepare(`INSERT INTO inv_items (company_id, ${ITEM_FIELDS.join(', ')}) VALUES (?, ${ITEM_FIELDS.map(() => '?').join(', ')})`).run(req.inv!.companyId, ...v);
  res.json({ id: Number(r.lastInsertRowid) });
});

router.put('/items/:id', need('admin'), (req: InvReq, res: Response): void => {
  const v = itemValues(req.body || {});
  if (!v[0]) { res.status(400).json({ error: '名前を入れてください' }); return; }
  const r = db.prepare(`UPDATE inv_items SET ${ITEM_FIELDS.map(f => `${f} = ?`).join(', ')} WHERE id = ? AND company_id = ?`).run(...v, Number(req.params.id), req.inv!.companyId);
  if (!r.changes) { res.status(404).json({ error: '品目がありません' }); return; }
  res.json({ ok: true });
});

function saveMenu(companyId: number, id: number | null, b: any): number {
  const storeIds = Array.isArray(b.store_ids) && b.store_ids.length ? JSON.stringify(b.store_ids.map(Number)) : null;
  const vals = [String(b.name || '').trim(), b.register_label ? String(b.register_label) : null, storeIds, b.price === '' || b.price == null ? null : Number(b.price), Number(b.sort) || 0, b.active === 0 || b.active === false ? 0 : 1];
  let menuId = id;
  if (id) db.prepare('UPDATE inv_menus SET name = ?, register_label = ?, store_ids = ?, price = ?, sort = ?, active = ? WHERE id = ? AND company_id = ?').run(...vals, id, companyId);
  else menuId = Number(db.prepare('INSERT INTO inv_menus (company_id, name, register_label, store_ids, price, sort, active) VALUES (?, ?, ?, ?, ?, ?, ?)').run(companyId, ...vals).lastInsertRowid);
  const own = new Set(items(companyId, true).map(i => i.id));
  db.prepare('DELETE FROM inv_menu_parts WHERE menu_id = ?').run(menuId);
  const ins = db.prepare('INSERT INTO inv_menu_parts (menu_id, item_id, qty) VALUES (?, ?, ?)');
  for (const p of Array.isArray(b.parts) ? b.parts : []) if (own.has(Number(p.item_id)) && Number(p.qty) > 0) ins.run(menuId, Number(p.item_id), Number(p.qty));
  return menuId!;
}

router.post('/menus', need('admin'), (req: InvReq, res: Response): void => {
  if (!String(req.body?.name || '').trim()) { res.status(400).json({ error: '名前を入れてください' }); return; }
  res.json({ id: db.transaction(() => saveMenu(req.inv!.companyId, null, req.body))() });
});

router.put('/menus/:id', need('admin'), (req: InvReq, res: Response): void => {
  const own = db.prepare('SELECT 1 FROM inv_menus WHERE id = ? AND company_id = ?').get(Number(req.params.id), req.inv!.companyId);
  if (!own) { res.status(404).json({ error: 'メニューがありません' }); return; }
  db.transaction(() => saveMenu(req.inv!.companyId, Number(req.params.id), req.body))();
  res.json({ ok: true });
});

// PUT /api/inventory/baselines { rows: [{ store_id, menu_id, daytype, qty }] }
router.put('/baselines', need('admin'), (req: InvReq, res: Response): void => {
  const { companyId } = req.inv!;
  const own = new Set(menus(companyId, true).map(m => m.id));
  const up = db.prepare(`
    INSERT INTO inv_baselines (company_id, store_id, menu_id, daytype, qty) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(store_id, menu_id, daytype) DO UPDATE SET qty = excluded.qty
  `);
  db.transaction(() => {
    for (const r of Array.isArray(req.body?.rows) ? req.body.rows : []) {
      if (!own.has(Number(r.menu_id)) || !['weekday', 'sat', 'sun'].includes(r.daytype)) continue;
      up.run(companyId, Number(r.store_id), Number(r.menu_id), r.daytype, Math.max(0, Number(r.qty) || 0));
    }
  })();
  res.json({ ok: true });
});

export default router;
