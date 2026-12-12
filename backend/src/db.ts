import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'shiftlog.db');

const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// 流入クリックはアカウントと独立した履歴として保持する。
db.exec(`
  CREATE TABLE IF NOT EXISTS tracking_clicks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    ua TEXT,
    ip_hash TEXT,
    referrer TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_tracking_clicks_code_created_at ON tracking_clicks(code, created_at);
  CREATE TABLE IF NOT EXISTS companies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    company_pin TEXT,
    address TEXT,
    phone TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT,
    password TEXT,
    name TEXT NOT NULL,
    pin TEXT,
    role TEXT NOT NULL DEFAULT 'staff',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_companies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    company_id INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'staff',
    employment_type TEXT NOT NULL DEFAULT 'part_time',
    color TEXT DEFAULT '#4A90E2',
    hourly_wage INTEGER DEFAULT 0,
    phone TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (company_id) REFERENCES companies(id),
    UNIQUE(user_id, company_id)
  );

  CREATE TABLE IF NOT EXISTS stores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    address TEXT,
    phone TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );

  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    break_minutes INTEGER DEFAULT 0,
    notes TEXT,
    status TEXT DEFAULT 'confirmed',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS time_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    clock_in TEXT,
    clock_out TEXT,
    break_start TEXT,
    break_end TEXT,
    break_minutes INTEGER DEFAULT 0,
    notes TEXT,
    status TEXT DEFAULT 'open',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS time_record_edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    time_record_id INTEGER NOT NULL,
    target_user_id INTEGER,
    target_user_name TEXT,
    target_date TEXT,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    edited_by INTEGER,
    edited_by_name TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+9 hours')),
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );
  CREATE INDEX IF NOT EXISTS idx_tre_record ON time_record_edits(time_record_id);
  CREATE INDEX IF NOT EXISTS idx_tre_company ON time_record_edits(company_id, created_at);

  CREATE TABLE IF NOT EXISTS shift_publications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    is_published INTEGER DEFAULT 0,
    published_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    UNIQUE(company_id, year, month)
  );
`);

// ---- New feature tables ----
db.exec(`
  -- 希望シフト収集
  CREATE TABLE IF NOT EXISTS shift_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    availability TEXT NOT NULL DEFAULT 'available',
    preferred_start TEXT,
    preferred_end TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    UNIQUE(company_id, user_id, date)
  );

  -- 希望シフト収集期間
  CREATE TABLE IF NOT EXISTS shift_request_periods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    deadline TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    UNIQUE(company_id, year, month)
  );

  -- 日次売上
  CREATE TABLE IF NOT EXISTS daily_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    UNIQUE(company_id, date)
  );

  -- シフトテンプレート
  CREATE TABLE IF NOT EXISTS shift_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    break_minutes INTEGER DEFAULT 0,
    color TEXT DEFAULT '#4A90E2',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );

  -- 欠勤連絡・ヘルプ募集
  CREATE TABLE IF NOT EXISTS absence_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    shift_id INTEGER,
    date TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    cover_user_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (shift_id) REFERENCES shifts(id),
    FOREIGN KEY (cover_user_id) REFERENCES users(id)
  );

  -- LINE連携
  CREATE TABLE IF NOT EXISTS line_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL UNIQUE,
    channel_access_token TEXT,
    notify_shift_published INTEGER DEFAULT 1,
    notify_shift_changed INTEGER DEFAULT 1,
    notify_help_request INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );

  -- ユーザーのLINE ID
  CREATE TABLE IF NOT EXISTS user_line_ids (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL UNIQUE,
    line_user_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- フィードバック・お問い合わせ
  CREATE TABLE IF NOT EXISTS feedbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    company_id INTEGER,
    category TEXT NOT NULL DEFAULT 'other',
    message TEXT NOT NULL,
    email TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );

  -- 監査ログ（誰がいつ何を変更したか）
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    company_id INTEGER,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id INTEGER,
    summary TEXT,
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );
  CREATE INDEX IF NOT EXISTS idx_audit_logs_company ON audit_logs(company_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at DESC);

  -- スキル/タグ（"閉店できる" "教育担当" などの能力ラベル）
  CREATE TABLE IF NOT EXISTS skills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    color TEXT DEFAULT '#6B7280',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    UNIQUE(company_id, name)
  );
  CREATE TABLE IF NOT EXISTS user_skills (
    user_id INTEGER NOT NULL,
    skill_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, skill_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
  );

  -- シフト交代リクエスト（スタッフ→スタッフ）
  CREATE TABLE IF NOT EXISTS shift_swaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL,
    requester_id INTEGER NOT NULL,
    shift_id INTEGER NOT NULL,
    target_user_id INTEGER,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    responder_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME,
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (requester_id) REFERENCES users(id),
    FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE,
    FOREIGN KEY (target_user_id) REFERENCES users(id),
    FOREIGN KEY (responder_id) REFERENCES users(id)
  );

  -- Web Push 購読（将来有効化）
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- iCal フィードトークン（ユーザーごとのカレンダー購読用）
  CREATE TABLE IF NOT EXISTS ical_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL UNIQUE,
    token TEXT NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// ---- Subscriptions table ----
db.exec(`
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL UNIQUE,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    max_stores INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    current_period_end TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (company_id) REFERENCES companies(id)
  );
`);

// ---- iOS アプリ（App Store 版）用テーブル ----
db.exec(`
  -- オフライン打刻の受領記録。
  -- 圏外で打った打刻は端末のキューに溜まり、復帰後にまとめて送られてくる。
  -- 再送で二重打刻にならないよう client_uuid を主キーにして冪等にする。
  CREATE TABLE IF NOT EXISTS punch_receipts (
    client_uuid TEXT PRIMARY KEY,
    company_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    time_record_id INTEGER,
    recorded_date TEXT,
    recorded_time TEXT,
    device_recorded_at TEXT,
    source TEXT NOT NULL DEFAULT 'app',
    received_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_punch_receipts_user ON punch_receipts(user_id, received_at DESC);

  -- APNs のデバイストークン（iOS ネイティブアプリのプッシュ通知用）
  CREATE TABLE IF NOT EXISTS device_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    platform TEXT NOT NULL DEFAULT 'ios',
    environment TEXT NOT NULL DEFAULT 'production',
    app_version TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id);
`);

// ---- 利用状況・不具合の記録（運営者がどこで詰まっているかを見るため） ----
db.exec(`
  -- 画面遷移・主要操作。ログイン前の動きも入るので user_id / company_id は NULL 可
  CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    company_id INTEGER,
    platform TEXT NOT NULL DEFAULT 'web',
    app_version TEXT,
    event TEXT NOT NULL,
    path TEXT,
    meta TEXT,
    session_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_usage_events_company ON usage_events(company_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at DESC);

  -- クライアント／サーバーの例外
  CREATE TABLE IF NOT EXISTS client_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    company_id INTEGER,
    platform TEXT NOT NULL DEFAULT 'web',
    app_version TEXT,
    path TEXT,
    message TEXT NOT NULL,
    stack TEXT,
    fingerprint TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_client_errors_created ON client_errors(created_at DESC);
`);

// ---- Migrations for existing DBs ----
try {
  const userCols = db.prepare("PRAGMA table_info(users)").all().map((c: any) => c.name);
  // ふりがな（LINE で名前と一緒に送ってもらう。スタッフ一覧に表示）
  if (!userCols.includes('furigana')) db.exec('ALTER TABLE users ADD COLUMN furigana TEXT');
  if (!userCols.includes('pin')) {
    db.exec("ALTER TABLE users ADD COLUMN pin TEXT");
  }
  const compCols = db.prepare("PRAGMA table_info(companies)").all().map((c: any) => c.name);
  // 初回登録の流入元を既存DBにも追加する。
  for (const column of ['acq_source', 'acq_medium', 'acq_campaign', 'acq_content', 'acq_landing_path', 'acq_referrer']) {
    if (!compCols.includes(column)) db.exec(`ALTER TABLE companies ADD COLUMN ${column} TEXT`);
  }

  if (!compCols.includes('company_pin')) {
    db.exec("ALTER TABLE companies ADD COLUMN company_pin TEXT");
  }
  // スタッフのTOP画面設定（timecards | my-shifts | shift-requests）
  if (!compCols.includes('staff_home')) {
    db.exec("ALTER TABLE companies ADD COLUMN staff_home TEXT NOT NULL DEFAULT 'timecards'");
  }
  const ucCols = db.prepare("PRAGMA table_info(user_companies)").all().map((c: any) => c.name);
  // シフト表で使う呼び名（「凜咲」「社長」など。空なら氏名）と、表の並び順（小さいほど上。空ならバイトとして後ろ）
  if (!ucCols.includes('display_name')) db.exec('ALTER TABLE user_companies ADD COLUMN display_name TEXT');
  // 時給・人件費を見られる人（utils/wages.ts。誰かに付けると、その人と運営者だけが見られる）
  if (!ucCols.includes('can_see_wages')) db.exec('ALTER TABLE user_companies ADD COLUMN can_see_wages INTEGER DEFAULT 0');
  // 時給なし（社長・役員など、人件費の見込みに入れない人）
  // この人から公式LINEに来た文は、短い言葉でも毎回そのまま担当者に届ける（新人など）
  if (!ucCols.includes('line_watch')) db.exec('ALTER TABLE user_companies ADD COLUMN line_watch INTEGER DEFAULT 0');
  // 18歳未満（高校生）。シフトの終わりを MINOR_END（21:45）までにする（労基法の深夜業禁止）
  if (!ucCols.includes('is_minor')) db.exec('ALTER TABLE user_companies ADD COLUMN is_minor INTEGER DEFAULT 0');
  if (!ucCols.includes('wage_exempt')) db.exec('ALTER TABLE user_companies ADD COLUMN wage_exempt INTEGER DEFAULT 0');
  if (!ucCols.includes('sort_order')) db.exec('ALTER TABLE user_companies ADD COLUMN sort_order INTEGER');
  if (!ucCols.includes('employment_type')) {
    db.exec("ALTER TABLE user_companies ADD COLUMN employment_type TEXT NOT NULL DEFAULT 'part_time'");
  }
  const subCols = db.prepare("PRAGMA table_info(subscriptions)").all().map((c: any) => c.name);
  if (!subCols.includes('trial_ends_at')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN trial_ends_at TEXT");
  }
  // Apple の App内課金（StoreKit 2）。Web は Stripe、iOS アプリは Apple の二系統になる。
  if (!subCols.includes('platform')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN platform TEXT NOT NULL DEFAULT 'stripe'");
  }
  if (!subCols.includes('apple_original_transaction_id')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN apple_original_transaction_id TEXT");
  }
  if (!subCols.includes('apple_transaction_id')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN apple_transaction_id TEXT");
  }
  if (!subCols.includes('apple_product_id')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN apple_product_id TEXT");
  }
  if (!subCols.includes('apple_environment')) {
    db.exec("ALTER TABLE subscriptions ADD COLUMN apple_environment TEXT");
  }
  // 同じ Apple サブスクリプションが複数会社に紐づくのを防ぐ
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_apple_orig ON subscriptions(apple_original_transaction_id) WHERE apple_original_transaction_id IS NOT NULL");
  // オフライン打刻が含まれる日を管理者が見分けられるようにする
  const trCols = db.prepare("PRAGMA table_info(time_records)").all().map((c: any) => c.name);
  if (!trCols.includes('has_offline_punch')) {
    db.exec("ALTER TABLE time_records ADD COLUMN has_offline_punch INTEGER NOT NULL DEFAULT 0");
  }
  // 希望シフト収集の任意期間指定（null = 従来どおり月全体）
  // シフトの勤務会場（複数会場で回すお店用。未設定=会場なし）
  const shiftCols = db.prepare("PRAGMA table_info(shifts)").all().map((c: any) => c.name);
  if (!shiftCols.includes('store_id')) {
    db.exec("ALTER TABLE shifts ADD COLUMN store_id INTEGER");
  }
  const periodCols = db.prepare("PRAGMA table_info(shift_request_periods)").all().map((c: any) => c.name);
  if (!periodCols.includes('start_date')) {
    db.exec("ALTER TABLE shift_request_periods ADD COLUMN start_date TEXT");
  }
  if (!periodCols.includes('end_date')) {
    db.exec("ALTER TABLE shift_request_periods ADD COLUMN end_date TEXT");
  }
  // 希望シフト収集開始のLINE通知フラグ
  const lineCols = db.prepare("PRAGMA table_info(line_settings)").all().map((c: any) => c.name);
  if (!lineCols.includes('notify_request_open')) {
    db.exec("ALTER TABLE line_settings ADD COLUMN notify_request_open INTEGER DEFAULT 1");
  }
  // LINE公式アカウントとスタッフを「連携コード」で結びつけるための列と表
  // channel_secret は Webhook の署名検証、bot_basic_id は友だち追加リンク（@xxxx）に使う
  // absence_phone_days: 何日前からは休みを電話でしか受けないか（NULL=制限なし、0=当日、1=前日・当日）
  if (!lineCols.includes('absence_phone_days')) db.exec('ALTER TABLE line_settings ADD COLUMN absence_phone_days INTEGER');
  // LIFF（LINE の中の打刻画面）: liff_id・login_channel_id、punch_line_only=1 なら打刻は本人の LINE からだけ
  if (!lineCols.includes('punch_line_only')) db.exec('ALTER TABLE line_settings ADD COLUMN punch_line_only INTEGER DEFAULT 0');
  for (const column of ['channel_secret', 'bot_basic_id', 'bot_name', 'rich_menu_id', 'absence_phone', 'liff_id', 'login_channel_id', 'contact_name']) {
    if (!lineCols.includes(column)) db.exec(`ALTER TABLE line_settings ADD COLUMN ${column} TEXT`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS line_link_codes (
      code TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      company_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Ensure existing companies have a subscription record (free plan)
  const companiesWithoutSub = db.prepare(`
    SELECT c.id FROM companies c
    LEFT JOIN subscriptions s ON s.company_id = c.id
    WHERE s.id IS NULL
  `).all() as { id: number }[];
  for (const comp of companiesWithoutSub) {
    db.prepare("INSERT INTO subscriptions (company_id, plan, max_stores, trial_ends_at) VALUES (?, ?, ?, datetime('now', '+30 days'))").run(comp.id, 'free', 1);
  }
} catch (e) { /* tables may not exist yet */ }

// ---- 会場QR打刻（2026-10。クリスマスマーケットの複数ブース運用から） ----
// 上の移行ブロックは途中で失敗すると以降が黙って飛ぶため、新しい列はここで独立して足す。
//   stores.qr_token        会場ポスターのQR（/q/<token>）。推測できない乱数、再発行で旧QRは無効になる
//   stores.lat/lng         会場の位置。離れた場所からの打刻に印を付けるため（打刻は止めない）
//   stores.geofence_m      会場とみなす半径（m）。未設定は300m扱い
//   time_records.store_id           出勤した会場
//   time_records.clock_out_store_id 退勤した会場（出勤と違う会場で退勤した場合に分かるように）
//   time_breaks            休憩を何回でも記録する。従来の break_start/break_end 列は互換のため残し、
//                          「最初の休憩開始」と「最後の休憩終了」（休憩中は NULL）を書き続ける
//   punch_events           打刻1回ごとのログ。どの経路(qr/app/kiosk)・どの会場・どこから打ったか
try {
  const storeCols = db.prepare("PRAGMA table_info(stores)").all().map((c: any) => c.name);
  if (!storeCols.includes('qr_token')) db.exec("ALTER TABLE stores ADD COLUMN qr_token TEXT");
  if (!storeCols.includes('lat')) db.exec("ALTER TABLE stores ADD COLUMN lat REAL");
  if (!storeCols.includes('lng')) db.exec("ALTER TABLE stores ADD COLUMN lng REAL");
  if (!storeCols.includes('geofence_m')) db.exec("ALTER TABLE stores ADD COLUMN geofence_m INTEGER");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_stores_qr_token ON stores(qr_token) WHERE qr_token IS NOT NULL");

  const trCols = db.prepare("PRAGMA table_info(time_records)").all().map((c: any) => c.name);
  if (!trCols.includes('store_id')) db.exec("ALTER TABLE time_records ADD COLUMN store_id INTEGER");
  if (!trCols.includes('clock_out_store_id')) db.exec("ALTER TABLE time_records ADD COLUMN clock_out_store_id INTEGER");

  db.exec(`
    CREATE TABLE IF NOT EXISTS time_breaks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time_record_id INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT,
      store_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (time_record_id) REFERENCES time_records(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_time_breaks_record ON time_breaks(time_record_id);

    CREATE TABLE IF NOT EXISTS punch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      time_record_id INTEGER,
      action TEXT NOT NULL,
      punched_date TEXT,
      punched_time TEXT,
      store_id INTEGER,
      source TEXT NOT NULL DEFAULT 'app',
      lat REAL,
      lng REAL,
      accuracy REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_punch_events_record ON punch_events(time_record_id);
    CREATE INDEX IF NOT EXISTS idx_punch_events_company ON punch_events(company_id, created_at);
  `);
} catch (e) { console.error('[migration] QR打刻の列追加に失敗', e); }

// ---- 会場ごとの必要人数と、希望からの自動下書き（2026-10。クリスマスマーケット3会場の運用から） ----
//   venue_slot_rules            会場ごとの「枠」。曜日ルール（weekdays）か日付指定（date）のどちらか。
//                               ある会場・ある日に日付指定が1件でもあれば、その日はその会場の曜日ルールを使わない
//                               （needed=0 の日付指定 = その日は会場休み）。valid_from/valid_to は曜日ルールの適用期間
//   schedule_drafts             自動作成した下書き。確定（committed）するまで shifts には入らず、スタッフにも見えない
//   schedule_draft_slots        下書きを作った時点の枠（ルールを後で変えても、作った下書きは崩れない）
//   schedule_draft_assignments  枠に入れた人。source = auto（自動）/ manual（管理者が手で入れた）
//   既存の確定シフトは下書きに写さず、表示・判定のたびに shifts から読む（下書き中に手で入れた分も反映される）
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS venue_slot_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER,
      weekdays TEXT,
      date TEXT,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      needed INTEGER NOT NULL DEFAULT 1,
      break_minutes INTEGER NOT NULL DEFAULT 0,
      valid_from TEXT,
      valid_to TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE INDEX IF NOT EXISTS idx_venue_slot_rules_company ON venue_slot_rules(company_id, store_id);

    CREATE TABLE IF NOT EXISTS schedule_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      include_unsubmitted INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      committed_at DATETIME,
      committed_count INTEGER,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_drafts_company ON schedule_drafts(company_id, status);

    CREATE TABLE IF NOT EXISTS schedule_draft_slots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL,
      store_id INTEGER,
      date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      needed INTEGER NOT NULL,
      break_minutes INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (draft_id) REFERENCES schedule_drafts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_draft_slots_draft ON schedule_draft_slots(draft_id, date);

    CREATE TABLE IF NOT EXISTS schedule_draft_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL,
      slot_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'auto',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (draft_id) REFERENCES schedule_drafts(id) ON DELETE CASCADE,
      FOREIGN KEY (slot_id) REFERENCES schedule_draft_slots(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_draft_assignments_draft ON schedule_draft_assignments(draft_id);
  `);
  // 人ごとに時間をずらす（例：平日は学校で18時から）。NULL なら枠の時間のまま
  const sdaCols = db.prepare('PRAGMA table_info(schedule_draft_assignments)').all().map((c: any) => c.name);
  if (!sdaCols.includes('start_time')) db.exec('ALTER TABLE schedule_draft_assignments ADD COLUMN start_time TEXT');
  if (!sdaCols.includes('end_time')) db.exec('ALTER TABLE schedule_draft_assignments ADD COLUMN end_time TEXT');
  // 同じ会場・同じ時間に一緒に入れない2人（自動作成で組まない）
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_apart_pairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      user_a INTEGER NOT NULL,
      user_b INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(company_id, user_a, user_b)
    );
  `);
} catch (e) { console.error('[migration] 会場の枠・下書きテーブルの作成に失敗', e); }

// ---- 期間をまたぐ希望の募集（2026-10。クリスマスマーケットのように月をまたぐ期間を1回で集める） ----
//   request_campaigns         募集。status = draft（下書き・スタッフには見えない）/ open（受付中）/ closed（締め切り）
//                             候補日は保存せず、venue_slot_rules から毎回出す（どこかの会場が開いている日だけ）
//   request_campaign_answers  最初の質問の答え（入りたい会場・週の日数・入れない曜日・交通手段・掛け持ち・ひとこと）。
//                             日ごとの ◎○× は既存の shift_requests に入れる（自動作成がそのまま読める）
//   shift_requests.part       長い日の「昼 a / 夜 b / 通し full」。時間は preferred_start/end にも入れる
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS request_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      deadline TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      sent_at DATETIME,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE INDEX IF NOT EXISTS idx_request_campaigns_company ON request_campaigns(company_id, status);

    CREATE TABLE IF NOT EXISTS request_campaign_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      company_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      venues TEXT,
      days_per_week TEXT,
      ng_weekdays TEXT,
      transport TEXT,
      transport_note TEXT,
      other_job TEXT,
      other_job_note TEXT,
      comment TEXT,
      submitted_at DATETIME,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (campaign_id) REFERENCES request_campaigns(id) ON DELETE CASCADE,
      UNIQUE(campaign_id, user_id)
    );
  `);
  const srCols = db.prepare('PRAGMA table_info(shift_requests)').all().map((c: any) => c.name);
  if (!srCols.includes('part')) db.exec('ALTER TABLE shift_requests ADD COLUMN part TEXT');
  const rcaCols = db.prepare('PRAGMA table_info(request_campaign_answers)').all().map((c: any) => c.name);
  if (!rcaCols.includes('long_day')) db.exec('ALTER TABLE request_campaign_answers ADD COLUMN long_day TEXT');
  if (!rcaCols.includes('referral')) db.exec('ALTER TABLE request_campaign_answers ADD COLUMN referral TEXT');
  if (!rcaCols.includes('referral_note')) db.exec('ALTER TABLE request_campaign_answers ADD COLUMN referral_note TEXT');
  // 紹介で来た人の「紹介してくれた人」（自動作成で同じ会場・時間に入れる）
  if (!rcaCols.includes('referred_by')) db.exec('ALTER TABLE request_campaign_answers ADD COLUMN referred_by INTEGER');
  // 平日は何時から入れるか（学校帰りなど。'16:30' など。空＝最初から）
  if (!rcaCols.includes('weekday_from')) db.exec('ALTER TABLE request_campaign_answers ADD COLUMN weekday_from TEXT');
  // 催促の予約（JST 'YYYY-MM-DD HH:MM'）。その時刻を過ぎたら、まだ答えていない人へ1回だけ送る
  const rcCols = db.prepare('PRAGMA table_info(request_campaigns)').all().map((c: any) => c.name);
  if (!rcCols.includes('remind_at')) db.exec('ALTER TABLE request_campaigns ADD COLUMN remind_at TEXT');
  if (!rcCols.includes('remind_user_ids')) db.exec('ALTER TABLE request_campaigns ADD COLUMN remind_user_ids TEXT');
  // この日（JST）以降に登録した人は「1日通し」を選べない（募集のあとから入った新人は半日まで）
  if (!rcCols.includes('allday_until')) db.exec('ALTER TABLE request_campaigns ADD COLUMN allday_until TEXT');
} catch (e) { console.error('[migration] 希望の募集テーブルの作成に失敗', e); }

// ---- 催事の在庫・補充（2026-10。クリスマスマーケットの会場在庫と、工房からの毎日の積み込み） ----
//   在庫の置き場所 loc は「0 = 会社（工房）」か、会場の store_id。在庫数はすべて inv_moves の合計で出す。
//   inv_settings      会社ごとの設定。enabled=1 の会社だけ使える（販売用の他社には出さない）
//   inv_items         数える品目。count_unit（袋・本…）で数え、use_unit（食・枚…）で使う。per_count = 1数え単位あたりの使う単位
//   inv_menus         レジの部門（＝メニュー）。inv_menu_parts に「1つ売ると何をいくつ使うか」（use_unit で）
//   inv_baselines     予想の土台（去年の同じ会場・同じ曜日区分の1日平均）。今年の実績が2日分たまると実績を使う
//   inv_moves         在庫の動き。type = purchase（会社に入庫）/ load_out・load_in（積み込み＝会社→会場）/
//                     local_buy（会場で買い足し）/ sale（レジの販売数から換算）/ adjust（数えた数との差）
//   inv_counts        数えた記録。会場は「数え＋レジ締め」がそろったときに差を adjust にする。会社はすぐ adjust
//   inv_sales         レジ締め（部門ごとの数）。締めレシートの写真から読み取るか手入力
//   inv_loads         積み込みリスト（届ける日・会場ごと）。confirmed にすると移動の move を書く
//   inv_requests      「足りない」の連絡。次の積み込みに上乗せし、確定したら done
//   inv_notices       同じ通知を二度送らないための記録
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inv_settings (
      company_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      store_ids TEXT,
      notify_user_ids TEXT,
      margin_pct INTEGER NOT NULL DEFAULT 15,
      special_days TEXT,
      active_from TEXT,
      active_to TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE TABLE IF NOT EXISTS inv_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'food',
      count_unit TEXT NOT NULL DEFAULT '個',
      use_unit TEXT NOT NULL DEFAULT '個',
      per_count REAL NOT NULL DEFAULT 1,
      half_ok INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'kobo',
      track_company INTEGER NOT NULL DEFAULT 0,
      lead_days INTEGER,
      cap_per_venue REAL,
      tolerance REAL NOT NULL DEFAULT 0,
      note TEXT,
      sort INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE TABLE IF NOT EXISTS inv_menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      register_label TEXT,
      store_ids TEXT,
      price INTEGER,
      sort INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (company_id) REFERENCES companies(id)
    );
    CREATE TABLE IF NOT EXISTS inv_menu_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      FOREIGN KEY (menu_id) REFERENCES inv_menus(id) ON DELETE CASCADE,
      FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE,
      UNIQUE(menu_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS inv_baselines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      menu_id INTEGER NOT NULL,
      daytype TEXT NOT NULL,
      qty REAL NOT NULL,
      FOREIGN KEY (menu_id) REFERENCES inv_menus(id) ON DELETE CASCADE,
      UNIQUE(store_id, menu_id, daytype)
    );
    CREATE TABLE IF NOT EXISTS inv_moves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      loc INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      type TEXT NOT NULL,
      ref TEXT,
      note TEXT,
      user_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_inv_moves_loc ON inv_moves(company_id, loc, item_id, date);
    CREATE INDEX IF NOT EXISTS idx_inv_moves_ref ON inv_moves(ref);
    CREATE TABLE IF NOT EXISTS inv_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      loc INTEGER NOT NULL,
      date TEXT NOT NULL,
      user_id INTEGER,
      finalized INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(company_id, loc, date)
    );
    CREATE TABLE IF NOT EXISTS inv_count_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      count_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      counted REAL NOT NULL,
      expected REAL,
      FOREIGN KEY (count_id) REFERENCES inv_counts(id) ON DELETE CASCADE,
      UNIQUE(count_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS inv_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      user_id INTEGER,
      source TEXT NOT NULL DEFAULT 'manual',
      total_amount INTEGER,
      photo TEXT,
      ocr_raw TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(company_id, store_id, date)
    );
    CREATE TABLE IF NOT EXISTS inv_sales_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sales_id INTEGER NOT NULL,
      menu_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      amount INTEGER,
      FOREIGN KEY (sales_id) REFERENCES inv_sales(id) ON DELETE CASCADE,
      UNIQUE(sales_id, menu_id)
    );
    CREATE TABLE IF NOT EXISTS inv_loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      confirmed_by INTEGER,
      confirmed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(company_id, store_id, date)
    );
    CREATE TABLE IF NOT EXISTS inv_load_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      load_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      suggested REAL NOT NULL DEFAULT 0,
      qty REAL NOT NULL DEFAULT 0,
      FOREIGN KEY (load_id) REFERENCES inv_loads(id) ON DELETE CASCADE,
      UNIQUE(load_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS inv_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      note TEXT,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      load_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS inv_announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER,
      date TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS inv_load_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      name TEXT NOT NULL,
      unit TEXT,
      qty REAL,
      sort INTEGER NOT NULL DEFAULT 0,
      checked_at DATETIME,
      checked_by INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_inv_load_checks_day ON inv_load_checks(company_id, date);
    CREATE TABLE IF NOT EXISTS inv_load_check_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      check_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      qty REAL,
      user_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS inv_notices (
      company_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (company_id, key)
    );
    CREATE TABLE IF NOT EXISTS inv_pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      supplier TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      received_at DATETIME
    );
    CREATE TABLE IF NOT EXISTS inv_line_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      done_at DATETIME
    );
    CREATE TABLE IF NOT EXISTS inv_count_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      count_id INTEGER NOT NULL,
      user_id INTEGER,
      action TEXT NOT NULL DEFAULT 'save',
      lines TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
} catch (e) { console.error('[migration] 在庫テーブルの作成に失敗', e); }
// 数えの「確認待ち」（11/7）: review = NULL（そのまま反映）/ 'hold'（大きい差・確認待ち）/ 'approved'（この数で確定）/ 'kept'（記録の数のまま）
try { db.exec('ALTER TABLE inv_count_lines ADD COLUMN review TEXT'); } catch { /* 既にある */ }
// 会場に常に置いておく数（11/16 ケチャップ・マスタード「在庫があればいい」）。これを切ると積み込みに出す
try { db.exec('ALTER TABLE inv_items ADD COLUMN keep_at_venue REAL'); } catch { /* 既にある */ }
try { db.exec('ALTER TABLE inv_count_lines ADD COLUMN reviewed_by INTEGER'); } catch { /* 既にある */ }

export const SUPER_ADMIN_EMAIL = 'shibahara.724@gmail.com';

// 一度だけ実行するマイグレーション管理
try {
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    key TEXT PRIMARY KEY,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
} catch (e) { /* ignore */ }

// 旧seedで作成された shibahara.724@gmail.com を一度だけ削除し、新規登録できるようにする
try {
  const MIG_KEY = 'reset_super_admin_seed_2026_04_14';
  const done = db.prepare('SELECT 1 FROM _migrations WHERE key = ?').get(MIG_KEY);
  if (!done) {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(SUPER_ADMIN_EMAIL) as any;
    if (existing) {
      db.prepare('DELETE FROM user_companies WHERE user_id = ?').run(existing.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(existing.id);
      console.log(`[migration] removed legacy user: ${SUPER_ADMIN_EMAIL}`);
    }
    db.prepare('INSERT INTO _migrations (key) VALUES (?)').run(MIG_KEY);
  }
} catch (e) { /* ignore */ }

// 既存の無料プラン会社に30日Proトライアルを一度だけ付与（課金タイミング再設計 2026-07-03）
try {
  const MIG_KEY = 'grant_pro_trial_existing_2026_07_03';
  const done = db.prepare('SELECT 1 FROM _migrations WHERE key = ?').get(MIG_KEY);
  if (!done) {
    const result = db.prepare(`
      UPDATE subscriptions
      SET trial_ends_at = datetime('now', '+30 days'), updated_at = CURRENT_TIMESTAMP
      WHERE plan = 'free' AND trial_ends_at IS NULL
    `).run();
    db.prepare('INSERT INTO _migrations (key) VALUES (?)').run(MIG_KEY);
    console.log(`[migration] granted 30-day pro trial to ${result.changes} existing companies`);
  }
} catch (e) { console.error('[migration] grant trial failed', e); }

// 既存の休憩（従来の break_start/break_end の1組）を time_breaks に一度だけ写す。
// 公開時点で休憩中の人（break_end が NULL）も、そのまま「進行中の休憩」として引き継がれる。
try {
  const MIG_KEY = 'backfill_time_breaks_2026_10_12';
  const done = db.prepare('SELECT 1 FROM _migrations WHERE key = ?').get(MIG_KEY);
  if (!done) {
    const result = db.prepare(`
      INSERT INTO time_breaks (time_record_id, start_time, end_time, store_id)
      SELECT tr.id, tr.break_start, tr.break_end, tr.store_id FROM time_records tr
      WHERE tr.break_start IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM time_breaks tb WHERE tb.time_record_id = tr.id)
    `).run();
    db.prepare('INSERT INTO _migrations (key) VALUES (?)').run(MIG_KEY);
    console.log(`[migration] copied ${result.changes} breaks into time_breaks`);
  }
} catch (e) { console.error('[migration] backfill time_breaks failed', e); }

// super_admin 自動昇格: 指定メールが登録済みなら role=super_admin に揃える（安全網）
try {
  const existingSuper = db.prepare('SELECT id, role FROM users WHERE email = ?').get(SUPER_ADMIN_EMAIL) as any;
  if (existingSuper && existingSuper.role !== 'super_admin') {
    db.prepare('UPDATE users SET role = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run('super_admin', existingSuper.id);
  }
} catch (e) { /* ignore */ }

// サンプルデータ全削除（本番運用のため）
try {
  const MIG_KEY = 'purge_sample_data_2026_04_14';
  const done = db.prepare('SELECT 1 FROM _migrations WHERE key = ?').get(MIG_KEY);
  if (!done) {
    const sampleCompany = db.prepare("SELECT id FROM companies WHERE name = ?").get('サンプル株式会社') as any;
    const sampleEmails = ['admin@example.com','staff1@example.com','staff2@example.com','staff3@example.com','staff4@example.com','staff5@example.com'];
    const sampleUserIds = db.prepare(
      `SELECT id FROM users WHERE email IN (${sampleEmails.map(() => '?').join(',')})`
    ).all(...sampleEmails) as { id: number }[];

    if (sampleCompany) {
      const cid = sampleCompany.id;
      db.prepare('DELETE FROM shifts WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM time_records WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM shift_requests WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM shift_request_periods WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM shift_publications WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM daily_sales WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM shift_templates WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM absence_reports WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM line_settings WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM stores WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM subscriptions WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM user_companies WHERE company_id = ?').run(cid);
      db.prepare('DELETE FROM companies WHERE id = ?').run(cid);
    }
    for (const u of sampleUserIds) {
      db.prepare('DELETE FROM user_line_ids WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM user_companies WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    }
    db.prepare('INSERT INTO _migrations (key) VALUES (?)').run(MIG_KEY);
    console.log('[migration] purged sample data');
  }
} catch (e) { console.error('[migration] purge sample data failed', e); }

function _seedDataDisabled() {
  // サンプルデータ作成は無効化（本番運用のため）
  const existingAdmin = db.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.com');
  if (existingAdmin) return;

  const adminHash = bcrypt.hashSync('admin123', 10);
  const adminResult = db.prepare(
    'INSERT INTO users (email, password, name, role) VALUES (?, ?, ?, ?)'
  ).run('admin@example.com', adminHash, '管理者', 'admin');
  const adminId = adminResult.lastInsertRowid;

  const companyResult = db.prepare(
    'INSERT INTO companies (name, company_pin, address, phone) VALUES (?, ?, ?, ?)'
  ).run('サンプル株式会社', '1234', '東京都渋谷区1-1-1', '03-1234-5678');
  const companyId = companyResult.lastInsertRowid;

  db.prepare(
    'INSERT INTO user_companies (user_id, company_id, role) VALUES (?, ?, ?)'
  ).run(adminId, companyId, 'admin');

  db.prepare(
    'INSERT INTO stores (company_id, name, address, phone) VALUES (?, ?, ?, ?)'
  ).run(companyId, 'サンプル店舗', '東京都渋谷区1-1-1', '03-1234-5678');

  const staffColors = ['#E74C3C', '#2ECC71', '#F39C12', '#9B59B6', '#1ABC9C'];
  const staffNames = ['田中 太郎', '鈴木 花子', '佐藤 次郎', '高橋 美咲', '伊藤 健太'];
  const staffEmails = ['staff1@example.com', 'staff2@example.com', 'staff3@example.com', 'staff4@example.com', 'staff5@example.com'];

  const employmentTypes = ['full_time', 'part_time', 'part_time', 'part_time', 'full_time'];
  for (let i = 0; i < 5; i++) {
    const hash = bcrypt.hashSync('staff123', 10);
    const pin = String(1001 + i);
    const staffResult = db.prepare(
      'INSERT INTO users (email, password, name, pin, role) VALUES (?, ?, ?, ?, ?)'
    ).run(staffEmails[i], hash, staffNames[i], pin, 'staff');

    db.prepare(
      'INSERT INTO user_companies (user_id, company_id, role, employment_type, color, hourly_wage) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(staffResult.lastInsertRowid, companyId, 'staff', employmentTypes[i], staffColors[i], employmentTypes[i] === 'part_time' ? 1000 + i * 50 : 0);
  }

  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();

  const staffUsers = db.prepare(`
    SELECT u.id FROM users u
    JOIN user_companies uc ON u.id = uc.user_id
    WHERE uc.company_id = ? AND uc.role = 'staff'
  `).all(companyId) as { id: number }[];

  const shiftTemplates = [
    { start: '09:00', end: '17:00' },
    { start: '12:00', end: '20:00' },
    { start: '17:00', end: '22:00' },
    { start: '10:00', end: '15:00' },
  ];

  for (let day = 1; day <= 28; day++) {
    const date = new Date(year, month, day);
    if (date.getDay() === 0 || date.getDay() === 6) continue;
    const numShifts = Math.floor(Math.random() * 3) + 1;
    const usedStaff = new Set<number>();
    for (let s = 0; s < numShifts; s++) {
      const staffUser = staffUsers[Math.floor(Math.random() * staffUsers.length)];
      if (usedStaff.has(staffUser.id)) continue;
      usedStaff.add(staffUser.id);
      const template = shiftTemplates[Math.floor(Math.random() * shiftTemplates.length)];
      const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      db.prepare(
        'INSERT INTO shifts (company_id, user_id, date, start_time, end_time, break_minutes, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(companyId, staffUser.id, dateStr, template.start, template.end, 60, 'confirmed');
    }
  }

  console.log('Database seeded successfully');
}

// seedData() は本番運用のため呼ばない
void _seedDataDisabled;

export default db;
