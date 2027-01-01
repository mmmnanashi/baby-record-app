// 育児ログ（家族共有版）
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where, orderBy,
  onSnapshot, writeBatch, serverTimestamp, Timestamp, deleteField
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';
import { ICON, BABY } from './icons.js';

/* ---------- Firebase ---------- */
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
// オフラインでも記録できるように端末内にキャッシュ（電波が戻ったら自動で同期）
const fs = initializeFirestore(fbApp, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

/* ---------- 定数・ユーティリティ ---------- */
const $ = id => document.getElementById(id);

/* ---------- 夜間モード ---------- */
const THEME_KEY = 'babylog_theme';   // auto / on / off（端末ごとの設定）
function themePref(){ try{ return localStorage.getItem(THEME_KEY) || 'auto'; }catch(e){ return 'auto'; } }
function isNightHour(){ const h = new Date().getHours(); return h >= 19 || h < 6; }
function applyTheme(){
  const p = themePref();
  const night = p === 'on' || (p === 'auto' && isNightHour());
  const want = night ? 'night' : 'day';
  if(document.documentElement.dataset.theme !== want) document.documentElement.dataset.theme = want;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', night ? '#1d1930' : '#ffeef4');
}
applyTheme();

/* ---------- ミルクのアラーム登録で選べる時間 ---------- */
const ALARM_MINS = [120, 150, 180, 210, 240];
const minLabel = m => `${Math.floor(m / 60)}時間${m % 60 ? '半' : ''}`;

/* ---------- 振動・取り消しボタン付きの通知 ---------- */
const buzz = (ms = 25) => { try{ navigator.vibrate?.(ms); }catch(e){} };
const atoast = document.createElement('div');
atoast.className = 'atoast';
document.body.appendChild(atoast);
let atoastTimer;
function hideAtoast(){ atoast.classList.remove('show'); }
// お知らせには、表示用のタグ（種類のラベルなど）を外した文字だけを出す
function plainText(msg){
  msg = String(msg ?? '');
  if(!/[<&]/.test(msg)) return msg;
  const d = document.createElement('div'); d.innerHTML = msg;
  d.querySelectorAll('.dtag').forEach(x => { x.textContent = `（${x.textContent.trim()}）`; });
  return d.textContent.replace(/\s+/g, ' ').trim();
}
function actionToast(msg, actions){
  document.getElementById('toast')?.classList.remove('show');
  atoast.innerHTML = '<div class="at-msg"></div><div class="at-btns"></div>';
  atoast.querySelector('.at-msg').textContent = plainText(msg);
  const box = atoast.querySelector('.at-btns');
  actions.forEach((a, i) => {
    const b = document.createElement('button');
    b.textContent = a.label;
    if(i === 0) b.className = 'at-undo';
    b.onclick = () => { hideAtoast(); a.fn(); };
    box.appendChild(b);
  });
  atoast.classList.add('show');
  clearTimeout(atoastTimer);
  atoastTimer = setTimeout(hideAtoast, 6000);
}
const pad = n => String(n).padStart(2, '0');
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const LEGACY_KEY = 'babylog_v1';
const TYPES = {
  feed:   {label:'授乳', icon:ICON.feed, color:'var(--g-feed)'},
  sleep:  {label:'睡眠', icon:ICON.sleep, color:'var(--g-sleep)'},
  diaper: {label:'おむつ', icon:ICON.diaper, color:'var(--g-diaper)'},
  temp:   {label:'体温', icon:ICON.temp, color:'var(--g-temp)'},
  memo:   {label:'メモ', icon:ICON.memo, color:'var(--g-memo)'},
  bath:   {label:'沐浴', icon:ICON.bath, color:'var(--g-bath)'},
  paci:   {label:'おしゃぶり', icon:ICON.paci, color:'var(--g-paci)'}
};
// 便色カード（母子健康手帳）に合わせた7段階。画面の色はあくまで目安
const STOOL = [
  [1, '#f3f1e1', '白っぽい'], [2, '#efe7b4', 'うすいクリーム色'], [3, '#e8d98a', 'うすい黄色'],
  [4, '#dcb945', '黄色'], [5, '#c99a2e', '山吹色'], [6, '#97853a', '黄土色〜うすい緑'], [7, '#56602f', '緑']
];
const stoolOf = n => STOOL[Number(n) - 1] || null;
const isPoop = e => e.type === 'diaper' && (e.sub === 'うんち' || e.sub === '両方');
const isMilk = e => e.type === 'feed' && e.sub === 'ミルク';
const isBreast = e => e.type === 'feed' && e.sub !== 'ミルク';
// 母乳とミルクを30分以内に続けてあげたときは「1回の授乳」としてまとめる
function feedSessions(list){
  const out = [];
  list.filter(e => e.type === 'feed').forEach(e => {
    if(out.length && e.t - out[out.length - 1].last <= 30 * MIN) out[out.length - 1].last = e.t;
    else out.push({ t: e.t, last: e.t });
  });
  return out;
}
// 母乳とミルクの割合（回数で比べる。母乳は飲んだ量が分からないため）
const breastMin = e => e.lSec || e.rSec ? ((e.lSec || 0) + (e.rSec || 0)) / 60 : (e.amount || 0);
function ratioBarHTML(b, m, big){
  const n = b + m;
  if(!n) return '<div class="ratio-empty">授乳の記録なし</div>';
  const pb = Math.round(b / n * 100), pm = 100 - pb;
  return `<div class="ratio${big ? ' big' : ''}">
    ${b ? `<i class="rb" style="width:${pb}%">${pb >= 18 ? '母乳 ' + pb + '%' : ''}</i>` : ''}${m ? `<i class="rm" style="width:${pm}%">${pm >= 18 ? 'ミルク ' + pm + '%' : ''}</i>` : ''}
  </div>`;
}
// 今日の画面用の小さい割合バー（数字だけ）
function miniRatioHTML(b, m){
  const n = b + m; if(!n) return '';
  const pb = Math.round(b / n * 100), pm = 100 - pb;
  return `<div class="ratio rsmall" title="母乳${pb}% ミルク${pm}%">${b ? `<i class="rb" style="width:${pb}%">${pb >= 25 ? pb + '%' : ''}</i>` : ''}${m ? `<i class="rm" style="width:${pm}%">${pm >= 25 ? pm + '%' : ''}</i>` : ''}</div>
    <div class="ratio-cap">母乳 ${pb}% ・ ミルク ${pm}%</div>`;
}
const whichMore = (b, m) => !b && !m ? '' : b > m ? '母乳が多め' : m > b ? 'ミルクが多め' : '同じくらい';
function avgGapOf(times){
  const g = [];
  for(let i = 1; i < times.length; i++){ const x = times[i] - times[i-1]; if(x < 8 * HOUR) g.push(x); }
  return g.length ? { avg: g.reduce((a, b) => a + b, 0) / g.length, n: g.length } : null;
}
const startOfDay = t => { const d = new Date(t); d.setHours(0,0,0,0); return d.getTime(); };
const hm = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const toInput = t => { const d = new Date(t); return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes()); };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);
const r1 = x => Math.round(x*10)/10;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sleepDur = e => (e.end ?? Date.now()) - e.t;
function durTxt(ms){
  const m = Math.round(ms / MIN);
  const h = Math.floor(m / 60), mm = m % 60;
  return h ? `${h}時間${pad(mm)}分` : `${mm}分`;
}

/* ---------- 状態 ---------- */
const S = {
  user: null,
  familyId: null,
  baby: {name:'', birth:''},
  milton: null,     // ミルトン（消毒液）を最後に交換した時刻 {t, by}
  diaperBrands: null, diaperBrand: '',   // おむつ比較：ブランドの一覧と、今使っているブランド
  milkBrands: null, milkBrand: '',       // ミルクの種類：一覧と、今使っている種類
  notes: {},        // 家族のメモ（日時に結びつかないメモ） {id: {text, pinned, by, t}}
  todos: {},        // 日程の決まっていないやること {id: {text, memo, by, t, done: {t, by} | null}}
  tasks: {},        // 短期間の予定 {id: {name, freq, every, time, start, end, done:{日付:{t,by}}}}
  members: {},     // uid -> {name, photo}
  events: [],
  ready: false,
  unsubs: []
};
let view = 'today';
let rangeDays = 7;
let statMode = 'range';          // 'range'（7/14/30日）か 'month'（月ごと）
let statMonth = '';              // 'YYYY-MM'
let F = null;

/* ---------- 画面の出し分け ---------- */
function showScreen(name){
  // name: loading / login / onboard / app
  document.body.dataset.screen = name;
  $('v-loading').hidden = name !== 'loading';
  $('v-login').hidden = name !== 'login';
  $('v-onboard').hidden = name !== 'onboard';
  if(name !== 'app') ['today','stats','set'].forEach(v => $('v-' + v).hidden = true);
  if(name === 'app') render();
  else renderHeader();
}

function renderHeader(){
  $('title').textContent = S.baby.name ? S.baby.name + 'の育児ログ' : '育児ログ';
  $('age').textContent = document.body.dataset.screen === 'app' ? ageTxt() : '';
}

function ageTxt(){
  if(!S.baby.birth) return '設定で名前と生年月日を入れると月齢が出ます';
  const b = new Date(S.baby.birth + 'T00:00');
  const now = new Date();
  const days = Math.floor((startOfDay(now) - b.getTime()) / DAY);
  if(days < 0) return '';
  let m = (now.getFullYear()-b.getFullYear())*12 + now.getMonth() - b.getMonth();
  if(now.getDate() < b.getDate()) m--;
  const name = S.baby.name ? S.baby.name + '・' : '';
  return m >= 1 ? `${name}生後${m}か月（${days}日目）` : `${name}生後${days}日目`;
}

/* ---------- ログイン ---------- */
$('loginBtn').onclick = async () => {
  try{
    await signInWithPopup(auth, new GoogleAuthProvider());
  }catch(e){
    console.error(e);
    if(e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return;
    if(e.code === 'auth/popup-blocked') toast('ポップアップがブロックされました。許可してもう一度押してね');
    else if(e.code === 'auth/unauthorized-domain') toast('このURLがFirebaseに登録されていません（READMEの手順4）');
    else toast('ログインできませんでした（' + (e.code || 'エラー') + '）');
  }
};

onAuthStateChanged(auth, async user => {
  stopListeners();
  S.user = user;
  S.familyId = null; S.events = []; S.members = {}; S.baby = {name:'', birth:''}; S.milton = null; S.tasks = {}; S.notes = {}; S.todos = {}; S.diaperBrands = null; S.diaperBrand = ''; S.milkBrands = null; S.milkBrand = ''; S.ready = false;
  if(!user){ showScreen('login'); return; }
  showScreen('loading');
  try{
    const snap = await getDoc(doc(fs, 'users', user.uid));
    const fid = snap.exists() ? snap.data().familyId : null;
    if(fid && await canReadFamily(fid)){
      startFamily(fid);
    } else {
      renderOnboard();
      showScreen('onboard');
    }
  }catch(e){
    console.error(e);
    renderOnboard();
    showScreen('onboard');
  }
});

async function canReadFamily(fid){
  try{
    const f = await getDoc(doc(fs, 'families', fid));
    return f.exists();
  }catch(e){
    return false;   // メンバーから外れている
  }
}


/* ---------- エラー表示 ---------- */
// サーバーから応答がないとき、いつまでも待たないようにする
function withTimeout(promise, ms = 15000){
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej({ code: 'timeout' }), ms))]);
}
function showError(title, e){
  const code = e?.code || 'unknown';
  const hints = {
    'permission-denied': 'Firestoreのルールで拒否されました。Firebaseコンソールの「Firestore Database」→「ルール」に firestore.rules の内容が貼られて「公開」されているか確認してください。',
    'timeout': 'サーバーから応答がありません。Firestoreのデータベースがまだ作成されていない（または「ネイティブモード」以外で作られている）可能性があります。通信状態も確認してください。',
    'unavailable': 'サーバーにつながりません。通信状態か、Firestoreのデータベースが作成されているか確認してください。',
    'not-found': 'Firestoreのデータベースが見つかりません。「Firestore Database」で（default）データベースを作成してください。',
    'failed-precondition': 'Firestoreの準備ができていません。データベースが「ネイティブモード」で作成されているか確認してください。'
  };
  openSheet(`
    <h3>${esc(title)}</h3>
    <p class="note">${esc(hints[code] || '予期しないエラーが起きました。下の内容を教えてもらえれば原因を調べられます。')}</p>
    <div class="err-box">エラーコード: ${esc(code)}${e?.message ? '<br>' + esc(e.message) : ''}</div>
    <div class="btns"><button class="ghost" id="err_close">閉じる</button></div>`);
  $('err_close').onclick = closeSheet;
}

/* ---------- 家族をはじめる・参加する ---------- */
function renderOnboard(){
  const code = new URLSearchParams(location.search).get('join') || '';
  $('v-onboard').innerHTML = `
    <div class="card hello">
      <div class="hello-ic">${BABY}</div>
      <div><b>ようこそ、${esc(S.user?.displayName || '')}さん</b><small>家族の記録をはじめましょう</small></div>
    </div>
    ${code ? '' : `
    <div class="card">
      <h3>はじめて使う</h3>
      <p class="note">赤ちゃんの情報を入れて、家族のノートを作ります。あとから家族を招待できます。</p>
      <div class="set-row"><label>赤ちゃんの名前（ニックネームでOK）</label><input id="ob_name" placeholder="はなちゃん"></div>
      <div class="set-row"><label>生年月日</label><input id="ob_birth" type="date"></div>
      <div class="btns"><button class="primary" id="ob_create">家族のノートを作る</button></div>
    </div>`}
    <div class="card">
      <h3>招待コードで参加</h3>
      <p class="note">家族から届いた招待コードを入れてください。</p>
      <div class="set-row"><label>招待コード</label><input id="ob_code" class="code-in" value="${esc(code)}" placeholder="ABCD2345" autocapitalize="characters" autocomplete="off"></div>
      <div class="btns"><button class="primary" id="ob_join">参加する</button></div>
    </div>
    ${code ? '<button class="linkbtn center" id="ob_new">自分で新しく家族のノートを作る</button>' : ''}
    <button class="linkbtn center" id="ob_logout">ログアウト</button>
  `;
  if($('ob_create')) $('ob_create').onclick = createFamily;
  $('ob_join').onclick = joinFamily;
  $('ob_logout').onclick = () => signOut(auth);
  if($('ob_new')) $('ob_new').onclick = () => { history.replaceState(null, '', location.pathname); renderOnboard(); };
}

function myMember(){
  return { name: S.user.displayName || 'わたし', photo: S.user.photoURL || '' };
}

async function createFamily(){
  const btn = $('ob_create');
  btn.disabled = true;
  try{
    const famRef = doc(collection(fs, 'families'));
    const b = writeBatch(fs);
    b.set(famRef, {
      createdBy: S.user.uid,
      baby: { name: $('ob_name').value.trim(), birth: $('ob_birth').value },
      createdAt: serverTimestamp()
    });
    b.set(doc(fs, 'families', famRef.id, 'members', S.user.uid), { ...myMember(), role: 'owner', joinedAt: serverTimestamp() });
    b.set(doc(fs, 'users', S.user.uid), { familyId: famRef.id });
    await withTimeout(b.commit());
    toast('家族のノートを作りました ✓');
    startFamily(famRef.id);
  }catch(e){
    console.error(e);
    showError('家族のノートを作れませんでした', e);
    btn.disabled = false;
  }
}

async function joinFamily(){
  const code = $('ob_code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if(code.length < 6){ toast('招待コードを入れてね'); return; }
  const btn = $('ob_join');
  btn.disabled = true;
  try{
    let inv;
    try{
      inv = await withTimeout(getDoc(doc(fs, 'invites', code)));
    }catch(e){
      if(e.code !== 'permission-denied'){ showError('招待コードを確認できませんでした', e); btn.disabled = false; return; }
      inv = null;
    }
    if(!inv || !inv.exists()){
      toast('コードが見つからないか、期限切れです');
      btn.disabled = false;
      return;
    }
    const fid = inv.data().familyId;
    const b = writeBatch(fs);
    b.set(doc(fs, 'families', fid, 'members', S.user.uid), { ...myMember(), code, joinedAt: serverTimestamp() });
    b.set(doc(fs, 'users', S.user.uid), { familyId: fid });
    await withTimeout(b.commit());
    history.replaceState(null, '', location.pathname);
    toast('家族に参加しました ✓');
    startFamily(fid);
  }catch(e){
    console.error(e);
    showError('家族に参加できませんでした', e);
    btn.disabled = false;
  }
}

/* ---------- リアルタイム同期 ---------- */
function stopListeners(){
  S.unsubs.forEach(u => u());
  S.unsubs = [];
}

function startFamily(fid){
  stopListeners();
  S.familyId = fid;
  view = 'today';
  showScreen('loading');
  let gotEvents = false, gotFamily = false;
  const ready = () => {
    if(gotEvents && gotFamily && !S.ready){
      S.ready = true;
      showScreen('app');
      offerLegacyImport();
      if(new URLSearchParams(location.search).get('alarm') === 'ng'){
        history.replaceState(null, '', location.pathname);
        const last = S.events.filter(isMilk).pop();
        openAlarmSheet(last ? last.t : null, true);
      }
    } else if(S.ready) render();
  };
  const onErr = e => {
    console.error(e);
    if(e.code === 'permission-denied'){
      toast('この家族のノートを見る権限がありません');
      stopListeners();
      renderOnboard();
      showScreen('onboard');
    }
  };

  S.unsubs.push(onSnapshot(doc(fs, 'families', fid), snap => {
    S.baby = snap.data()?.baby || {name:'', birth:''};
    S.milton = snap.data()?.milton || null;
    S.tasks = snap.data()?.tasks || {};
    S.notes = snap.data()?.notes || {};
    S.todos = snap.data()?.todos || {};
    S.diaperBrands = snap.data()?.diaperBrands || null;
    S.diaperBrand = snap.data()?.diaperBrand || '';
    S.milkBrands = snap.data()?.milkBrands || null;
    S.milkBrand = snap.data()?.milkBrand || '';
    gotFamily = true; ready();
  }, onErr));

  S.unsubs.push(onSnapshot(collection(fs, 'families', fid, 'members'), snap => {
    S.members = {};
    snap.forEach(d => S.members[d.id] = d.data());
    if(S.ready && view === 'set') render();
  }, onErr));

  // 分析で使う直近31日ぶんを購読（それより前は、見るときだけ読み込む）
  const since = startOfDay(Date.now()) - 31 * DAY;
  S.since = since; S.arch = {}; S.archMonths = new Set();
  const q = query(collection(fs, 'families', fid, 'events'), where('t', '>=', since), orderBy('t'));
  S.unsubs.push(onSnapshot(q, snap => {
    S.events = snap.docs.map(d => fromStored({ ...d.data(), id: d.id }));
    gotEvents = true; ready();
  }, onErr));
}

const eventsCol = () => collection(fs, 'families', S.familyId, 'events');

/* ---------- 過去の記録（30日より前）は、見るときだけ月ごとに読み込む ---------- */
const monthKey = t => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1); };
const monthStart = k => new Date(k + '-01T00:00').getTime();
const monthEnd = k => { const d = new Date(k + '-01T00:00'); d.setMonth(d.getMonth() + 1); return d.getTime(); };
async function ensureMonth(k){
  if(!S.arch) { S.arch = {}; S.archMonths = new Set(); }
  const a = monthStart(k), b = Math.min(monthEnd(k), S.since || Date.now());
  if(a >= b || S.archMonths.has(k)) return;
  const snap = await getDocs(query(eventsCol(), where('t', '>=', a), where('t', '<', b), orderBy('t')));
  snap.docs.forEach(d => { S.arch[d.id] = fromStored({ ...d.data(), id: d.id }); });
  S.archMonths.add(k);
}
// 過去の記録も含めて描くときだけ、S.events に一時的に足す（描き終わったら元に戻す）
function withAll(fn){
  const saved = S.events;
  const ids = new Set(saved.map(e => e.id));
  const extra = Object.values(S.arch || {}).filter(e => !ids.has(e.id));
  if(!extra.length) return fn();
  S.events = [...extra, ...saved].sort((a, b) => a.t - b.t);
  try{ return fn(); } finally { S.events = saved; }
}
const findEv = id => S.events.find(x => x.id === id) || (S.arch && S.arch[id]) || null;

// 書き込みは待たずに画面へ反映（オフラインでも記録でき、つながったら同期される）
// 沐浴は、Firebaseのルールを変えなくても保存できるよう「メモ（kind: bath）」として保存し、読むときに沐浴に戻す
const AS_MEMO = ['bath', 'paci'];
const fromStored = e => e.type === 'memo' && AS_MEMO.includes(e.kind) ? { ...e, type: e.kind } : e;
function toStored(data){
  if(AS_MEMO.includes(data.type)){ data.kind = data.type; data.type = 'memo'; }
  return data;
}
function putEvent(ev){
  if(S.arch && (S.arch[ev.id] || (S.since && ev.t < S.since))) S.arch[ev.id] = { ...ev };
  const data = toStored({ ...ev });
  delete data.id;
  delete data.updatedAt;
  data.by = data.by || S.user.uid;
  data.updatedAt = serverTimestamp();
  setDoc(doc(eventsCol(), ev.id), data).catch(e => {
    console.error(e);
    toast('保存に失敗しました（' + (e.code || 'エラー') + '）');
  });
}
function removeEvent(id){
  if(S.arch) delete S.arch[id];
  deleteDoc(doc(eventsCol(), id)).catch(e => { console.error(e); toast('削除に失敗しました'); });
}

/* ---------- メイン画面 ---------- */
function render(){
  if(document.body.dataset.screen !== 'app') return;
  renderHeader();
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  ['today','stats','set'].forEach(v => $('v-' + v).hidden = (v !== view));
  if(view === 'today') renderToday();
  else if(view === 'stats') renderStats();
  else renderSet();
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => { view = b.dataset.view; render(); window.scrollTo(0,0); });
document.querySelectorAll('.nv').forEach(el => el.innerHTML = ICON[el.dataset.ic]);
$('loginArt').innerHTML = BABY;

function describe(e){
  switch(e.type){
    case 'feed':   return e.sub === 'ミルク'
                    ? `ミルク${e.amount ? ' ' + e.amount + 'ml' : ''}${e.formula ? ` <span class="dtag milk">${esc(e.formula)}</span>` : ''}`
                    : `母乳${e.amount ? ' ' + esc(e.amount) + '分' : ''}${breastDetail(e)}`;
    case 'sleep':  return e.end ? `寝た ${durTxt(e.end - e.t)}` : `睡眠中（${durTxt(Date.now() - e.t)}）`;
    case 'diaper': {
      const c = stoolOf(e.color);
      return esc(e.sub || 'おむつ')
        + (c ? ` <span class="sw" style="background:${c[1]}"></span>便色${c[0]}` : '')
        + (e.stool ? `・${esc(e.stool)}` : '')
        + (e.enema && e.sub !== 'おしっこ' ? ` <span class="dtag enema">浣腸</span>` : '')
        + (e.brand ? ` <span class="dtag">${esc(e.brand)}</span>` : '')
        + DFLAGS.filter(([k]) => e[k]).map(([, l]) => ` <span class="dtag warn">${l}</span>`).join('');
    }
    case 'temp':   return `${esc(e.value)}℃`;
    case 'memo':   return esc(e.memo?.slice(0, 30) || 'メモ');
    case 'bath':   return '沐浴';
    case 'paci':   return e.end ? `おしゃぶり ${durTxt(e.end - e.t)}` : `おしゃぶり中（${durTxt(Date.now() - e.t)}）`;
  }
  return '';
}
const whoName = u => S.members[u]?.name || '';

/* ---------- 今日 ---------- */
function renderToday(){
  const s = startOfDay(Date.now());
  const list = S.events.filter(e => e.t >= s && e.t < s + DAY);
  const feeds = list.filter(e => e.type === 'feed');
  const milk = feeds.filter(e => e.sub === 'ミルク').reduce((a,e) => a + (e.amount || 0), 0);
  const sleeps = list.filter(e => e.type === 'sleep');
  const sleepMs = sleeps.reduce((a,e) => a + sleepDur(e), 0);
  const diapers = list.filter(e => e.type === 'diaper');
  const pee = diapers.filter(e => e.sub === 'おしっこ' || e.sub === '両方').length;
  const poop = diapers.filter(e => e.sub === 'うんち' || e.sub === '両方').length;
  const milks = S.events.filter(isMilk), breasts = S.events.filter(isBreast);
  const lastMilk = milks[milks.length - 1], lastBreast = breasts[breasts.length - 1];
  const todayMilk = feeds.filter(isMilk).length, todayBreast = feeds.length - todayMilk;
  const ongoing = S.events.find(e => e.type === 'sleep' && !e.end);

  $('v-today').innerHTML = `
    ${btLoad() ? `<button class="banner bt-banner" id="btBanner">${btBannerInner(btLoad())}</button>` : ''}
    ${paciOn() ? `<button class="banner paci-banner" id="paciBanner">
      <span class="bn-main"><span class="bn-ic">${ICON.paci}<span>おしゃぶり中</span></span><small>${hm(paciOn().t)} から ・ 経過 ${durTxt(Date.now() - paciOn().t)}</small></span>
      <span class="bn-wake"><span>タップで<br>終わり</span></span>
    </button>` : ''}
    ${ongoing ? `<button class="banner" id="wakeBanner">
      <span class="bn-main"><span class="bn-ic">${ICON.sleep}<span>すやすや睡眠中</span></span><small>${hm(ongoing.t)} から ・ 経過 ${durTxt(Date.now() - ongoing.t)}</small></span>
      <span class="bn-wake">${ICON.wake}<span>タップで<br>起きた</span></span>
    </button>` : ''}
    ${sinceBarHTML(lastMilk, lastBreast)}
    ${sleepGuessHTML()}
    <div class="act-grid">
      <button class="act" style="background:var(--g-breast)" data-act="breast"><b>${ICON.breast}</b><span class="al">母乳<small>${btLoad() ? '計測中…' : esc(lastBreast?.side ? '前回' + lastBreast.side : 'タイマー')}</small></span></button>
      <button class="act" style="background:var(--g-feed)" data-act="milk"><b>${ICON.feed}</b><span class="al">ミルク<small>${lastMilk?.amount ? lastMilk.amount + 'ml' : 'すぐ記録'}</small></span></button>
      <button class="act" style="background:var(--g-sleep)" data-act="sleep"><b>${ICON.wake}</b><span class="al">起きた<small>${ongoing ? 'すぐ記録' : '寝た時刻を選ぶ'}</small></span></button>
      <button class="act" style="background:var(--g-diaper)" data-act="diaper"><b>${ICON.diaper}</b><span class="al">おむつ<small>おしっこ</small></span></button>
      <button class="act" style="background:var(--g-temp)" data-act="temp"><b>${ICON.temp}</b><span class="al">体温<small>入力</small></span></button>
      <button class="act" style="background:var(--g-bath)" data-act="bath"><b>${ICON.bath}</b><span class="al">沐浴<small>すぐ記録</small></span></button>
      <button class="act" style="background:var(--g-paci)" data-act="paci"><b>${ICON.paci}</b><span class="al">おしゃぶり<small>${paciOn() ? '使用中…' : 'すぐ記録'}</small></span></button>
      <button class="act" style="background:var(--g-memo)" data-act="memo"><b>${ICON.memo}</b><span class="al">メモ<small>入力</small></span></button>
    </div>
    <p class="act-hint">タップですぐ記録（母乳はタイマー） ・ <b>長押し</b>で詳しく入力<br>睡眠は、起きたときに「起きた」を押して寝た時刻を選ぶだけでOK</p>
    <div class="mini-bar${miniShown ? ' show' : ''}" id="miniBar" aria-hidden="${miniShown ? 'false' : 'true'}">
      ${[['breast', 'var(--g-breast)', ICON.breast, btLoad() ? '計測中' : '母乳'],
         ['milk', 'var(--g-feed)', ICON.feed, 'ミルク'],
         ['sleep', 'var(--g-sleep)', ICON.wake, '起きた'],
         ['diaper', 'var(--g-diaper)', ICON.diaper, 'おむつ'],
         ['paci', 'var(--g-paci)', ICON.paci, paciOn() ? '使用中' : 'おしゃぶり']]
        .map(([k, g, ic, l]) => `<button class="mini" data-act="${k}" style="background:${g}" tabindex="-1">${ic}<span>${l}</span></button>`).join('')}
    </div>
    <button class="brand-pill" id="brandPill">${ICON.diaper}<span>${S.diaperBrand ? `おむつ：<b>${esc(S.diaperBrand)}</b>` : '使っているおむつを選ぶ（比較用）'}</span><i>変更 ›</i></button>
    <button class="brand-pill milk-pill" id="milkPill">${ICON.feed}<span>${S.milkBrand ? `ミルク：<b>${esc(S.milkBrand)}</b>` : '使っているミルクを選ぶ（比較用）'}</span><i>変更 ›</i></button>
    ${tasksHTML()}
    ${todosHTML()}
    ${notesHTML()}
    ${miltonHTML()}
    <div class="stats">
      <div class="stat"><div class="k">今日の授乳</div><div class="v">${feedSessions(list).length}<small>回</small></div><div class="d">ミルク${todayMilk}回 ${milk}ml ・ 母乳${todayBreast}回</div>${miniRatioHTML(todayBreast, todayMilk)}</div>
      <div class="stat"><div class="k">今日の睡眠</div><div class="v">${durTxt(sleepMs)}</div><div class="d">${sleeps.length}回</div>${paciTodayHTML(list)}</div>
      <div class="stat"><div class="k">今日のおむつ</div><div class="v">${diapers.length}<small>回</small></div><div class="d">おしっこ ${pee} ・ うんち ${poop}</div>${lastPoopHTML()}</div>
    </div>
    ${lastMilk ? '<button class="al-reg al-wide" id="al_reg">⏰ ミルクのアラームを登録</button>' : ''}
    <div class="card"><h3>今日のタイムライン</h3>${timelineHTML(list)}</div>
  `;
  $('v-today').querySelectorAll('[data-act]').forEach(bindActButton);
  watchActGrid();
  if($('wakeBanner')) $('wakeBanner').onclick = quickSleep;
  bindSleepGuess($('v-today'));
  watchSinceBar();
  if($('paciBanner')) $('paciBanner').onclick = quickPaci;
  if($('al_reg')) $('al_reg').onclick = () => openAlarmSheet();
  if($('btBanner')){ $('btBanner').onclick = openBreastTimer; btTick(); }
  if($('mt_done')) $('mt_done').onclick = miltonDone;
  bindTasks($('v-today'));
  bindTodos($('v-today'));
  bindNotes($('v-today'));
  if($('brandPill')) $('brandPill').onclick = () => openBrandSheet('diaper');
  if($('milkPill')) $('milkPill').onclick = () => openBrandSheet('milk');
  if($('mt_edit')) $('mt_edit').onclick = miltonEdit;
  $('v-today').querySelectorAll('[data-ev]').forEach(li => li.onclick = () => openForm(null, li.dataset.ev));
}
/* ---------- やることリスト（日程の決まっていないこと） ---------- */
// 例：近所でかかりつけ医を探す、出生届、児童手当の申請。終わったらチェック。家族の情報に保存して共有
let todoDoneOpen = false;
function todoList(){
  return Object.entries(S.todos || {})
    .map(([id, x]) => ({ id, ...x }))
    .filter(x => x && typeof x.text === 'string' && x.text.trim());
}
function whenBy(t, by){
  const d = new Date(t);
  const day = startOfDay(t) === startOfDay(Date.now()) ? '今日' : `${d.getMonth() + 1}/${d.getDate()}`;
  return `${day} ${hm(t)}${whoName(by) ? ' ・ ' + esc(whoName(by)) : ''}`;
}
function todosHTML(){
  const all = todoList();
  if(!all.length) return `<button class="task-add-empty" id="td_add"><span>${ICON.task}</span>やることを追加<small>近所でかかりつけ医を探す、出生届、児童手当の申請など、日程が決まっていないこと</small></button>`;
  const open = all.filter(x => !x.done).sort((a, b) => (a.t || 0) - (b.t || 0));
  const done = all.filter(x => x.done).sort((a, b) => (b.done.t || 0) - (a.done.t || 0));
  const item = x => `
    <li class="task${x.done ? ' done' : ''}">
      <button class="t-check" data-todo-check="${esc(x.id)}" aria-label="${x.done ? '未完了に戻す' : '完了'}">${x.done ? '✓' : ''}</button>
      <div class="t-body" data-todo-edit="${esc(x.id)}"><b>${esc(x.text)}</b>
        <small>${x.done ? `✓ ${whenBy(x.done.t, x.done.by)}` : esc(x.memo ? x.memo.split('\n')[0] : '')}</small></div>
    </li>`;
  return `<div class="card tasks todos">
    <div class="tasks-head"><h3>やること${open.length ? `<span class="badge todo-badge">${open.length}</span>` : ''}</h3><button class="t-add" id="td_add">＋ 追加</button></div>
    ${open.length ? `<ul class="tasklist">${open.map(item).join('')}</ul>` : '<p class="note todo-clear">ぜんぶ終わりました 🎉</p>'}
    ${done.length ? `<button class="note-more" id="td_done">${todoDoneOpen ? '完了したものを閉じる' : `完了したもの（${done.length}件）`}</button>
      ${todoDoneOpen ? `<ul class="tasklist">${done.map(item).join('')}</ul>` : ''}` : ''}
  </div>`;
}
function bindTodos(root){
  if($('td_add')) $('td_add').onclick = () => openTodoForm(null);
  if($('td_done')) $('td_done').onclick = () => { todoDoneOpen = !todoDoneOpen; renderToday(); };
  root.querySelectorAll('[data-todo-check]').forEach(b => b.onclick = () => toggleTodo(b.dataset.todoCheck));
  root.querySelectorAll('[data-todo-edit]').forEach(b => b.onclick = () => openTodoForm(b.dataset.todoEdit));
}
function saveTodoField(path, val){
  updateDoc(doc(fs, 'families', S.familyId), { [path]: val }).catch(e => { console.error(e); toast('保存に失敗しました'); });
}
function toggleTodo(id){
  const x = S.todos[id];
  if(!x) return;
  if(x.done){
    saveTodoField(`todos.${id}.done`, null);
    toast('未完了に戻しました');
  } else {
    saveTodoField(`todos.${id}.done`, { t: Date.now(), by: S.user.uid });
    buzz();
    actionToast(`「${x.text}」完了 🎉`, [{ label: '取り消す', fn: () => { saveTodoField(`todos.${id}.done`, null); toast('未完了に戻しました'); } }]);
  }
}
function openTodoForm(id){
  const x = id ? S.todos[id] : null;
  const tid = id || uid();
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-task)">${ICON.task}</span>やることを${x ? '編集' : '追加'}</h3>
    <label>やること<input id="td_text" maxlength="60" value="${esc(x?.text || '')}" placeholder="例：近所でかかりつけ医を探す"></label>
    <div class="chips pick">${['かかりつけ医を探す', '出生届', '児童手当の申請', '乳幼児医療証の申請', '予防接種の予約', '1か月健診の予約'].map(n => `<button type="button" class="chip" data-td-name="${n}">${n}</button>`).join('')}</div>
    <label>メモ（任意）<textarea id="td_memo" maxlength="1000" placeholder="候補の病院、持ち物、期限など">${esc(x?.memo || '')}</textarea></label>
    ${x?.done ? `<p class="note small">完了：${whenBy(x.done.t, x.done.by)}</p>` : ''}
    ${x ? `<p class="note small">追加：${whenBy(x.t, x.by)}</p>` : ''}
    <div class="btns">${x ? '<button class="danger" id="td_del">削除</button>' : ''}<button class="ghost" id="td_cancel">やめる</button><button class="primary" id="td_save">保存</button></div>`);
  $('sheet').querySelectorAll('[data-td-name]').forEach(b => b.onclick = () => { $('td_text').value = b.dataset.tdName; });
  $('td_cancel').onclick = closeSheet;
  $('td_save').onclick = () => {
    const text = $('td_text').value.trim();
    if(!text){ toast('やることを入れてね'); return; }
    saveTodoField(`todos.${tid}`, {
      text: text.slice(0, 60), memo: $('td_memo').value.trim().slice(0, 1000),
      t: x?.t || Date.now(), by: x?.by || S.user.uid, done: x?.done || null
    });
    closeSheet();
    toast(x ? '更新しました ✓' : 'やることを追加しました ✓');
  };
  if($('td_del')) $('td_del').onclick = () => {
    if(!confirm(`「${x.text}」を削除しますか？（家族全員の画面から消えます）`)) return;
    saveTodoField(`todos.${tid}`, deleteField());
    closeSheet();
    toast('削除しました');
  };
  if(!x) setTimeout(() => $('td_text')?.focus(), 50);
}

/* ---------- 家族のメモ（ずっと残しておくメモ） ---------- */
// 例：ミルクの作り方、病院の電話番号、健診で聞きたいこと。家族の情報に保存して共有
let notesOpen = false;
function noteList(){
  return Object.entries(S.notes || {})
    .map(([id, n]) => ({ id, ...n }))
    .filter(n => n && typeof n.text === 'string' && n.text.trim())
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.t || 0) - (a.t || 0));
}
// 電話番号とURLはタップできるようにする（先にエスケープしてからリンクにする）
function linkify(text){
  return esc(text)
    .replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`)
    .replace(/(#8000|#7119|0\d{1,4}-\d{1,4}-\d{3,4}|0\d{9,10})/g, t => `<a href="tel:${t.replace(/#/g, '%23').replace(/-/g, '')}">${t}</a>`)
    .replace(/\n/g, '<br>');
}
function noteWhen(n){
  if(!n.t) return '';
  const d = new Date(n.t);
  const day = startOfDay(n.t) === startOfDay(Date.now()) ? '今日' : `${d.getMonth() + 1}/${d.getDate()}`;
  return `${day} ${hm(n.t)}${whoName(n.by) ? ' ・ ' + esc(whoName(n.by)) : ''}`;
}
function notesHTML(){
  const list = noteList();
  if(!list.length) return `<button class="task-add-empty" id="n_add"><span>${ICON.memo}</span>家族のメモを追加<small>ミルクの作り方・病院の電話番号・健診で聞きたいことなど、ずっと残しておきたいこと</small></button>`;
  const shown = notesOpen ? list : list.slice(0, 3);
  return `<div class="card notes">
    <div class="tasks-head"><h3>家族のメモ</h3><button class="t-add" id="n_add">＋ 追加</button></div>
    <ul class="notelist">${shown.map(n => `
      <li class="note-item${n.pinned ? ' pinned' : ''}" data-note="${esc(n.id)}">
        <div class="note-text">${n.pinned ? '<span class="pin">📌</span>' : ''}${linkify(n.text)}</div>
        <small>${noteWhen(n)}</small>
      </li>`).join('')}
    </ul>
    ${list.length > 3 ? `<button class="note-more" id="n_more">${notesOpen ? '閉じる' : `すべて見る（${list.length}件）`}</button>` : ''}
  </div>`;
}
function bindNotes(root){
  if($('n_add')) $('n_add').onclick = () => openNoteForm(null);
  if($('n_more')) $('n_more').onclick = () => { notesOpen = !notesOpen; renderToday(); };
  root.querySelectorAll('[data-note]').forEach(li => li.onclick = e => {
    if(e.target.closest('a')) return;   // 電話番号やリンクをタップしたときは編集を開かない
    openNoteForm(li.dataset.note);
  });
}
function openNoteForm(id){
  const n = id ? S.notes[id] : null;
  const nid = id || uid();
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-memo)">${ICON.memo}</span>家族のメモを${n ? '編集' : '追加'}</h3>
    <p class="note">家族みんなの画面に表示されます。電話番号を書くと、タップで電話をかけられます。</p>
    <textarea id="n_text" class="note-ta" maxlength="2000" placeholder="例：ミルク 1回120ml（お湯70℃で作って人肌まで冷ます）&#10;○○小児科 03-1234-5678">${esc(n?.text || '')}</textarea>
    <label class="sw-row"><span>📌 上に固定する<small>固定したメモは、いつも一番上に表示されます</small></span><input type="checkbox" id="n_pin" ${n?.pinned ? 'checked' : ''}></label>
    ${n ? `<p class="note small">最後の更新：${noteWhen(n)}</p>` : ''}
    <div class="btns">${n ? '<button class="danger" id="n_del">削除</button>' : ''}<button class="ghost" id="n_cancel">やめる</button><button class="primary" id="n_save">保存</button></div>`);
  $('n_cancel').onclick = closeSheet;
  $('n_save').onclick = () => {
    const text = $('n_text').value.replace(/\s+$/, '');
    if(!text.trim()){ toast('メモを入れてね'); return; }
    updateDoc(doc(fs, 'families', S.familyId), {
      [`notes.${nid}`]: { text: text.slice(0, 2000), pinned: $('n_pin').checked, by: S.user.uid, t: Date.now() }
    }).catch(e => { console.error(e); toast('保存に失敗しました'); });
    closeSheet();
    toast(n ? 'メモを更新しました ✓' : 'メモを追加しました ✓');
  };
  if($('n_del')) $('n_del').onclick = () => {
    if(!confirm('このメモを削除しますか？（家族全員の画面から消えます）')) return;
    updateDoc(doc(fs, 'families', S.familyId), { [`notes.${nid}`]: deleteField() })
      .catch(e => { console.error(e); toast('削除に失敗しました'); });
    closeSheet();
    toast('メモを削除しました');
  };
  setTimeout(() => $('n_text')?.focus(), 50);
}

/* ---------- 短期間の予定（へその緒のお手入れ・お薬など） ---------- */
const FREQ = { daily: '毎日', weekly: '週1回', interval: '数日おき', once: '1回だけ' };
const FREQ_KEY = Object.fromEntries(Object.entries(FREQ).map(([k, v]) => [v, k]));
const dateKey = t => { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const keyDay = k => new Date(k + 'T00:00').getTime();
const mdw = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`; };
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return startOfDay(d.getTime()); };
const dayDiff = (a, b) => Math.round((startOfDay(a) - startOfDay(b)) / DAY);

function taskDue(t, day){
  if(!t.start) return false;
  const st = keyDay(t.start);
  if(day < st || (t.end && day > keyDay(t.end))) return false;
  const n = dayDiff(day, st);
  if(t.freq === 'daily') return true;
  if(t.freq === 'weekly') return n % 7 === 0;
  if(t.freq === 'interval') return n % Math.max(1, t.every || 2) === 0;
  return n === 0;   // once
}
function taskPrevDue(t, today){
  for(let i = 1; i <= 31; i++){ const d = addDays(today, -i); if(taskDue(t, d)) return d; }
  return null;
}
function taskNextDue(t, today){
  for(let i = 1; i <= 90; i++){ const d = addDays(today, i); if(taskDue(t, d)) return d; }
  return null;
}
function taskRemaining(t, today){
  if(!t.end) return null;
  let n = 0;
  for(let d = today; d <= keyDay(t.end) && n < 400; d = addDays(d, 1)) if(taskDue(t, d)) n++;
  return n;
}
function freqText(t){
  if(t.freq === 'weekly') return `毎週${WD[new Date(keyDay(t.start)).getDay()]}曜`;
  if(t.freq === 'interval') return `${t.every || 2}日ごと`;
  return FREQ[t.freq] || '';
}
function timePassed(t){
  if(!t.time) return false;
  const [h, m] = t.time.split(':').map(Number);
  const d = new Date(); d.setHours(h, m || 0, 0, 0);
  return Date.now() >= d.getTime();
}

function tasksHTML(){
  const today = startOfDay(Date.now()), tk = dateKey(today);
  const all = Object.entries(S.tasks || {}).map(([id, t]) => ({ id, ...t })).filter(t => t && t.start);
  // 期間が終わったもの、1回だけで済んだものは出さない
  const active = all.filter(t => {
    if(t.end && keyDay(t.end) < today){
      const p = taskPrevDue(t, addDays(keyDay(t.end), 1));
      return p && dayDiff(today, p) <= 1 && !t.done?.[dateKey(p)] && t.freq !== 'daily';
    }
    return true;
  });
  if(!active.length) return `<button class="task-add-empty" id="t_add"><span>${ICON.task}</span>予定を追加<small>へその緒のお手入れ・お薬など、しばらく続くこと</small></button>`;

  const items = [];
  active.forEach(t => {
    const due = taskDue(t, today);
    const done = t.done?.[tk];
    const remain = taskRemaining(t, today);
    const meta = [freqText(t), t.time, t.end ? `${mdw(keyDay(t.end))}まで` : ''].filter(Boolean).join(' ・ ');
    if(due){
      const late = !done && timePassed(t);
      items.push({ order: done ? 3 : late ? 0 : 1, sort: t.time || '99', html: `
        <li class="task${done ? ' done' : ''}${late ? ' late' : ''}">
          <button class="t-check" data-check="${esc(t.id)}" data-key="${tk}" aria-label="完了">${done ? '✓' : ''}</button>
          <div class="t-body" data-edit="${esc(t.id)}"><b>${esc(t.name)}</b>
            <small>${esc(meta)}${done ? ` ・ ✓ ${hm(done.t)}${whoName(done.by) ? ' ' + esc(whoName(done.by)) : ''}` : late ? ' ・ <em>時間です</em>' : ''}${!done && remain ? ` ・ あと${remain}回` : ''}</small></div>
        </li>` });
    }
    // 毎日以外は、前回分がまだなら一緒に出す
    if(t.freq !== 'daily'){
      const p = taskPrevDue(t, today);
      if(p && !t.done?.[dateKey(p)] && dayDiff(today, p) <= 7){
        items.push({ order: 0, sort: '00', html: `
          <li class="task late">
            <button class="t-check" data-check="${esc(t.id)}" data-key="${dateKey(p)}" aria-label="完了">${''}</button>
            <div class="t-body" data-edit="${esc(t.id)}"><b>${esc(t.name)}</b><small><em>${mdw(p)}の分がまだです</em> ・ ${esc(freqText(t))}</small></div>
          </li>` });
      }
    }
    if(!due){
      const nx = taskNextDue(t, today);
      if(nx) items.push({ order: 4, sort: String(nx), html: `
        <li class="task later">
          <span class="t-next">次</span>
          <div class="t-body" data-edit="${esc(t.id)}"><b>${esc(t.name)}</b><small>次は ${mdw(nx)}${t.time ? ' ' + esc(t.time) : ''} ・ ${esc(freqText(t))}</small></div>
        </li>` });
    }
  });
  items.sort((a, b) => a.order - b.order || String(a.sort).localeCompare(String(b.sort)));
  const pending = items.filter(i => i.order <= 1).length;
  return `<div class="card tasks">
    <div class="tasks-head"><h3>今日の予定${pending ? `<span class="badge">${pending}</span>` : ''}</h3><button class="t-add" id="t_add">＋ 追加</button></div>
    <ul class="tasklist">${items.map(i => i.html).join('')}</ul>
  </div>`;
}

function bindTasks(root){
  if($('t_add')) $('t_add').onclick = () => openTaskForm(null);
  root.querySelectorAll('[data-check]').forEach(b => b.onclick = () => toggleTask(b.dataset.check, b.dataset.key));
  root.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openTaskForm(b.dataset.edit));
}
function famRef(){ return doc(fs, 'families', S.familyId); }
function toggleTask(id, key){
  const t = S.tasks[id];
  if(!t) return;
  const path = `tasks.${id}.done.${key}`;
  if(t.done?.[key]){
    updateDoc(famRef(), { [path]: deleteField() }).catch(e => { console.error(e); toast('保存に失敗しました'); });
    toast('チェックを外しました');
  } else {
    updateDoc(famRef(), { [path]: { t: Date.now(), by: S.user.uid } }).catch(e => { console.error(e); toast('保存に失敗しました'); });
    buzz();
    toast(`「${t.name}」完了 ✓`);
  }
}

function openTaskForm(id){
  const t = id ? S.tasks[id] : null;
  const today = dateKey(Date.now());
  F = { type: 'task', id: id || uid(), freq: FREQ[t?.freq || 'daily'] };
  const setEnd = days => {
    const st = $('t_start').value || today;
    $('t_end').value = days ? dateKey(addDays(keyDay(st), days - 1)) : '';
  };
  const refresh = () => {
    const f = FREQ_KEY[F.freq];
    $('t_everyBox').hidden = f !== 'interval';
    $('t_endBox').hidden = f === 'once';
    const st = $('t_start').value;
    $('t_weekNote').hidden = f !== 'weekly';
    if(st) $('t_weekNote').textContent = `開始日と同じ曜日（毎週${WD[new Date(keyDay(st)).getDay()]}曜日）にくり返します`;
  };
  F.onSeg = k => { if(k === 'freq') refresh(); };
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-task)">${ICON.task}</span>予定を${t ? '編集' : '追加'}</h3>
    <label>名前<input id="t_name" value="${esc(t?.name || '')}" placeholder="例：へその緒のお手入れ"></label>
    <div class="chips pick">${['へその緒のお手入れ', 'お薬', '目薬', '保湿', '体重をはかる'].map(n => `<button type="button" class="chip" data-name="${n}">${n}</button>`).join('')}</div>
    <div class="lbl">くり返し</div>
    ${seg('freq', Object.values(FREQ), F.freq)}
    <div id="t_everyBox"><label>何日ごと？<input id="t_every" type="number" inputmode="numeric" min="2" max="30" value="${esc(t?.every || 2)}"></label></div>
    <p class="note small" id="t_weekNote"></p>
    <label>時刻（任意）<input id="t_time" type="time" value="${esc(t?.time || '')}"></label>
    <label>開始日<input id="t_start" type="date" value="${esc(t?.start || today)}"></label>
    <div id="t_endBox">
      <label>終了日（任意・空欄ならずっと）<input id="t_end" type="date" value="${esc(t?.end || '')}"></label>
      <div class="chips pick">${[['1週間', 7], ['2週間', 14], ['1か月', 30], ['なし', 0]].map(([l, d]) => `<button type="button" class="chip" data-end="${d}">${l}</button>`).join('')}</div>
      <p class="note small">期間が終わった予定は、自動で表示されなくなります。</p>
    </div>
    <div class="btns">${t ? '<button class="danger" id="t_del">削除</button>' : ''}<button class="ghost" id="t_cancel">やめる</button><button class="primary" id="t_save">保存</button></div>`);
  refresh();
  $('t_start').onchange = refresh;
  $('sheet').querySelectorAll('[data-name]').forEach(b => b.onclick = () => { $('t_name').value = b.dataset.name; });
  $('sheet').querySelectorAll('[data-end]').forEach(b => b.onclick = () => setEnd(+b.dataset.end));
  $('t_cancel').onclick = closeSheet;
  if($('t_del')) $('t_del').onclick = () => {
    if(!confirm(`「${t.name}」の予定を削除しますか？（家族全員の画面から消えます）`)) return;
    updateDoc(famRef(), { [`tasks.${F.id}`]: deleteField() }).catch(e => { console.error(e); toast('削除に失敗しました'); });
    closeSheet(); toast('予定を削除しました');
  };
  $('t_save').onclick = () => {
    const name = $('t_name').value.trim();
    const freq = FREQ_KEY[F.freq] || 'daily';
    const start = $('t_start').value;
    const end = freq === 'once' ? '' : $('t_end').value;
    const every = Math.round(+$('t_every').value || 2);
    if(!name){ toast('名前を入れてね'); return; }
    if(!start){ toast('開始日を入れてね'); return; }
    if(end && end < start){ toast('終了日が開始日より前です'); return; }
    if(freq === 'interval' && (every < 2 || every > 30)){ toast('2〜30日の間で入れてね'); return; }
    const data = { name: name.slice(0, 40), freq, start, time: $('t_time').value || '', end: end || '',
      done: t?.done || {}, createdBy: t?.createdBy || S.user.uid };
    if(freq === 'interval') data.every = every;
    updateDoc(famRef(), { [`tasks.${F.id}`]: data }).catch(e => { console.error(e); toast('保存に失敗しました'); });
    closeSheet();
    toast(t ? '予定を更新しました ✓' : '予定を追加しました ✓');
  };
}

/* ---------- ミルトン（哺乳びんの消毒液） ---------- */
// 薬液は1日1回の交換で24時間有効とされているので、24時間を目安に表示
const MILTON_LIMIT = 24 * HOUR;
function miltonHTML(){
  const m = S.milton;
  const t = m && typeof m.t === 'number' ? m.t : null;
  const ms = t ? Date.now() - t : 0;
  const over = t && ms >= MILTON_LIMIT;
  const soon = t && !over && ms >= MILTON_LIMIT - 3 * HOUR;
  const d = t ? new Date(t) : null;
  const when = t ? (startOfDay(t) === startOfDay(Date.now()) ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + hm(t) : '';
  const who = t && whoName(m.by) ? ` ・ ${esc(whoName(m.by))}` : '';
  const pct = t ? Math.min(100, ms / MILTON_LIMIT * 100) : 0;
  return `<div class="milton ${over ? 'over' : soon ? 'soon' : ''}">
    <span class="mt-ic">${ICON.milton}</span>
    <div class="mt-body">
      <div class="mt-k">ミルトン交換から</div>
      ${t ? `<div class="mt-v">${durTxt(ms)}</div>
        <div class="mt-bar"><i style="width:${pct}%"></i></div>
        <button class="mt-sub" id="mt_edit">${when}に交換${who}${over ? ' ・ <b>交換の目安（24時間）を過ぎています</b>' : soon ? ' ・ そろそろ交換' : ''}</button>`
        : `<div class="mt-v none">まだ記録がありません</div><div class="mt-sub">交換したら右のボタンを押してね</div>`}
    </div>
    <button class="mt-btn" id="mt_done">交換した</button>
  </div>`;
}
function saveMilton(val){
  updateDoc(doc(fs, 'families', S.familyId), { milton: val }).catch(e => { console.error(e); toast('保存に失敗しました'); });
}
function miltonDone(){
  const prev = S.milton || null;
  saveMilton({ t: Date.now(), by: S.user.uid });
  buzz();
  actionToast('ミルトンの交換を記録しました', [
    { label: '取り消す', fn: () => { saveMilton(prev); toast('取り消しました'); } },
    { label: '時刻を直す', fn: miltonEdit }
  ]);
}
function miltonEdit(){
  const t = S.milton?.t || Date.now();
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-milton)">${ICON.milton}</span>ミルトンの交換時刻</h3>
    <p class="note">薬液は24時間を目安に交換します。</p>
    <label>交換した時刻<input id="mt_t" type="datetime-local" value="${toInput(t)}"></label>
    <div class="btns"><button class="ghost" id="mt_cancel">やめる</button><button class="primary" id="mt_save">保存</button></div>`);
  $('mt_cancel').onclick = closeSheet;
  $('mt_save').onclick = () => {
    const v = $('mt_t').value;
    if(!v){ toast('時刻を入れてね'); return; }
    const nt = new Date(v).getTime();
    if(nt > Date.now() + 5 * MIN){ toast('未来の時刻は入れられません'); return; }
    saveMilton({ t: nt, by: S.milton?.by || S.user.uid });
    closeSheet();
    toast('保存しました ✓');
  };
}

/* ---------- 時計アプリにアラームを登録 ---------- */
// 時刻は24時間表記で渡すので、午前・午後の取り違えが起きない。
// ブラウザから時計アプリを呼べない端末では、アプリに戻ってきて案内を出す
function ampm(t){
  const d = new Date(t), h = d.getHours();
  return { ap: h < 12 ? '午前' : '午後', hm: `${h % 12}:${pad(d.getMinutes())}`, h24: `${h}:${pad(d.getMinutes())}` };
}
const ALARM_NG_KEY = 'babylog_alarm_intent_ng';   // この端末では時計アプリに登録できなかった
function openAlarmSheet(baseT, failed = false){
  let ng = false;
  try{ if(failed) localStorage.setItem(ALARM_NG_KEY, '1'); ng = localStorage.getItem(ALARM_NG_KEY) === '1'; }catch(e){}
  const milks = S.events.filter(isMilk);
  const base = baseT || milks[milks.length - 1]?.t || Date.now();
  let min = 180;
  const draw = () => {
    const due = base + min * MIN;
    const a = ampm(due);
    const left = due - Date.now();
    const dayLbl = startOfDay(due) === startOfDay(Date.now()) ? '今日' : startOfDay(due) === addDays(startOfDay(Date.now()), 1) ? '明日' : '';
    $('ar_time').innerHTML = `<span class="ap ${a.ap === '午前' ? 'am' : 'pm'}">${a.ap}</span>${a.hm}`;
    $('ar_sub').textContent = `${dayLbl ? dayLbl + ' ' : ''}${mdw(due)} ・ 24時間表記 ${a.h24}`;
    $('ar_left').textContent = left > 0 ? `今から ${durTxt(left)}後` : 'もう過ぎています';
    $('ar_timer').textContent = left > 0 ? durTxt(left) : '—';
    $('sheet').querySelectorAll('[data-ar-min]').forEach(b => b.classList.toggle('on', +b.dataset.arMin === min));
  };
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-feed)">${ICON.feed}</span>ミルクのアラームを登録</h3>
    ${failed ? '<div class="stool-warn">このスマホでは、アプリから時計アプリに自動で登録できませんでした。下の時刻を見ながら、時計アプリで設定してください。</div>' : ''}
    ${ng && !failed ? '<p class="note">下の時刻を見ながら、時計アプリでアラームかタイマーを設定してください。</p>' : ''}
    <p class="note">ミルク ${hm(base)} から</p>
    <div class="tseg">${ALARM_MINS.map(m => `<button data-ar-min="${m}">${minLabel(m)}</button>`).join('')}</div>
    <div class="ar-big"><div class="ar-time" id="ar_time"></div><div class="ar-sub" id="ar_sub"></div><div class="ar-left" id="ar_left"></div></div>
    ${ng ? '' : `<button class="primary ar-go" id="ar_go">時計アプリに登録する</button>
    <p class="note small">押すと時計アプリが開いて、この時刻のアラームが入った状態になります（スマホによっては開かないことがあります）。</p>`}
    <div class="ar-manual">
      <b>自分で設定するときは</b>
      <span>アラーム：<em id="ar_time2"></em></span>
      <span>タイマーなら：<em id="ar_timer"></em></span>
    </div>
    <div class="btns"><button class="ghost" id="ar_close">閉じる</button></div>`);
  const sync = () => { draw(); const a = ampm(base + min * MIN); $('ar_time2').textContent = `${a.ap} ${a.hm}（${a.h24}）`; };
  $('sheet').querySelectorAll('[data-ar-min]').forEach(b => b.onclick = () => { min = +b.dataset.arMin; sync(); });
  $('ar_close').onclick = closeSheet;
  if($('ar_go')) $('ar_go').onclick = () => {
    const d = new Date(base + min * MIN);
    if(d.getTime() <= Date.now()){ toast('その時刻はもう過ぎています'); return; }
    const fb = location.origin + location.pathname + '?alarm=ng';
    const url = 'intent:#Intent;action=android.intent.action.SET_ALARM;'
      + `i.android.intent.extra.alarm.HOUR=${d.getHours()};`
      + `i.android.intent.extra.alarm.MINUTES=${d.getMinutes()};`
      + `S.android.intent.extra.alarm.MESSAGE=${encodeURIComponent('ミルク（育児ログ）')};`
      + 'B.android.intent.extra.alarm.SKIP_UI=false;'
      + `S.browser_fallback_url=${encodeURIComponent(fb)};end`;
    location.href = url;
  };
  sync();
}

/* ---------- 母乳タイマー（左右それぞれ） ---------- */
// 開始時刻を端末に保存するので、アプリを閉じたり画面が消えても時間はずれない
const BT_KEY = 'babylog_btimer';
function btLoad(){ try{ return JSON.parse(localStorage.getItem(BT_KEY)) || null; }catch(e){ return null; } }
function btSave(st){ try{ st ? localStorage.setItem(BT_KEY, JSON.stringify(st)) : localStorage.removeItem(BT_KEY); }catch(e){} }
function btElapsed(st, side){ return st ? (st.acc[side] || 0) + (st.side === side ? Date.now() - st.since : 0) : 0; }
const mmss = ms => { const x = Math.floor(ms / 1000); return `${Math.floor(x / 60)}:${pad(x % 60)}`; };
const secMin = sec => Math.max(1, Math.round(sec / 60));
function breastDetail(e){
  if(e.lSec > 0 && e.rSec > 0) return `（左${secMin(e.lSec)}分・右${secMin(e.rSec)}分）`;
  return e.side ? '（' + esc(e.side) + '）' : '';
}
function btBannerInner(st){
  const l = btElapsed(st, '左'), r = btElapsed(st, '右');
  return `<span class="bn-main"><span class="bn-ic">${ICON.breast}<span>${st.side ? `授乳中（${st.side}）` : '授乳タイマー 一時停止中'}</span></span>
    <small>左 ${mmss(l)} ・ 右 ${mmss(r)} ・ タップで開く</small></span>
    <span class="bn-wake bt-clock">${mmss(l + r)}</span>`;
}
let btTimer = null;
function btTick(){
  if(btTimer) return;
  btTimer = setInterval(() => {
    const st = btLoad();
    if($('bt_total')) btRender();
    if($('btBanner') && st) $('btBanner').innerHTML = btBannerInner(st);
    if(!$('bt_total') && !$('btBanner')){ clearInterval(btTimer); btTimer = null; }
  }, 1000);
}
function btTap(side){
  let st = btLoad();
  const now = Date.now();
  if(!st) st = { start: now, side: null, since: 0, acc: { '左': 0, '右': 0 }, endSide: null };
  if(st.side) st.acc[st.side] += now - st.since;
  if(st.side === side){ st.side = null; }
  else { st.side = side; st.since = now; st.endSide = side; }
  btSave(st);
  buzz();
  btRender();
}
function btRender(){
  const st = btLoad();
  const l = btElapsed(st, '左'), r = btElapsed(st, '右');
  if(!$('bt_total')) return;
  $('bt_total').textContent = mmss(l + r);
  [['左', 'l', l], ['右', 'r', r]].forEach(([sd, k, ms]) => {
    $('bt_' + k).textContent = mmss(ms);
    const run = st && st.side === sd;
    $('bt_s_' + k).textContent = run ? '計測中（タップで一時停止）' : ms ? '一時停止中' : 'タップで開始';
    document.querySelector(`[data-bt="${sd}"]`).classList.toggle('run', !!run);
  });
  $('bt_done').disabled = !(l + r >= 1000);
  $('bt_quick').hidden = !!st;
  if(st) $('bt_hint').textContent = st.side ? `${st.side}を計測中。反対側をタップすると切り替わります` : (st.resumeId ? '前の記録の続きです。続ける側をタップしてね（測った分が足されます）' : '一時停止中。続ける側をタップしてね');
}
// 記録した母乳の「続き」をタイマーで測る（左右の時間は前の記録に足していく）
function resumeBreastTimer(id){
  const ev = findEv(id);
  if(!ev || !isBreast(ev)) return;
  const cur = btLoad();
  if(cur && cur.resumeId !== id){ toast('いま別の授乳タイマーが動いています'); openBreastTimer(); return; }
  if(!cur){
    let l = ev.lSec || 0, r = ev.rSec || 0;
    if(!l && !r && ev.amount){ if(ev.side === '右') r = ev.amount * 60; else if(ev.side === '左') l = ev.amount * 60; else { l = ev.amount * 30; r = ev.amount * 30; } }
    btSave({ start: ev.startT || ev.t - (l + r) * 1000, side: null, since: 0, acc: { '左': l * 1000, '右': r * 1000 },
             endSide: ev.endSide || (ev.side === '左' || ev.side === '右' ? ev.side : null), resumeId: id, resumeT: ev.t });
  }
  closeSheet();
  setTimeout(openBreastTimer, 60);
}
// さっき記録した母乳（30分以内）
function recentBreast(){
  const bs = S.events.filter(isBreast);
  const e = bs[bs.length - 1];
  return e && Date.now() - e.t < 30 * MIN ? e : null;
}
function openBreastTimer(){
  const breasts = S.events.filter(isBreast);
  const last = breasts[breasts.length - 1];
  const lastEnd = last?.endSide || (last?.side === '左' || last?.side === '右' ? last.side : null);
  const st0 = btLoad();
  const resuming = st0 && st0.resumeId ? findEv(st0.resumeId) : null;
  const suggest = resuming ? null : lastEnd ? (lastEnd === '左' ? '右' : '左') : null;
  const recent = !st0 ? recentBreast() : null;
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-breast)">${ICON.breast}</span>母乳タイマー${resuming ? '<small class="bt-cont">続き</small>' : ''}</h3>
    <div class="bt-total" id="bt_total">0:00</div>
    <p class="note center" id="bt_hint">${resuming ? `${hm(resuming.t)}の記録の続きです。測った分は前の時間に足されます` : suggest ? `前回は${lastEnd}で終わりました。${suggest}からどうぞ` : '始める側をタップしてね'}</p>
    ${recent ? `<button class="bt-resume" id="bt_resume">▶ さっきの母乳の続きにする<small>${hm(recent.t)} ${breastDetail(recent) || ''} に時間を足します</small></button>` : ''}
    <div class="bt-sides">${['左', '右'].map(sd => `
      <button class="bt-side${suggest === sd ? ' sug' : ''}" data-bt="${sd}">
        <span class="bt-l">${sd}</span><span class="bt-t" id="bt_${sd === '左' ? 'l' : 'r'}">0:00</span><small id="bt_s_${sd === '左' ? 'l' : 'r'}">タップで開始</small>
      </button>`).join('')}
    </div>
    <div class="btns"><button class="ghost" id="bt_cancel">やめる</button><button class="primary" id="bt_done">完了して記録</button></div>
    <button class="linkbtn center" id="bt_quick">時間をはからずに記録する</button>`);
  $('sheet').querySelectorAll('[data-bt]').forEach(b => b.onclick = () => btTap(b.dataset.bt));
  $('bt_quick').onclick = () => { closeSheet(); quickFeed('母乳'); };
  if($('bt_resume')) $('bt_resume').onclick = () => resumeBreastTimer(recent.id);
  $('bt_cancel').onclick = () => {
    const cur = btLoad();
    if(cur && !confirm(cur.resumeId ? '続きの計測をやめますか？（前の記録はそのまま残ります）' : 'タイマーを止めて、記録せずに終わりますか？')) return;
    btSave(null); closeSheet(); render();
  };
  $('bt_done').onclick = () => {
    const st = btLoad();
    if(!st) return;
    const l = btElapsed(st, '左'), r = btElapsed(st, '右');
    if(l + r < 1000) return;
    const lSec = Math.round(l / 1000), rSec = Math.round(r / 1000);
    // 記録の時刻は「完了して記録」を押した時刻（終わった時刻）。始めた時刻は startT に残す
    const fields = { t: Date.now(), startT: st.start, sub: '母乳', amount: secMin(lSec + rSec),
      side: lSec && rSec ? '両方' : lSec ? '左' : '右', lSec, rSec, endSide: st.endSide };
    const orig = st.resumeId ? findEv(st.resumeId) : null;
    const ev = orig ? { ...orig, ...fields } : { id: uid(), type: 'feed', ...fields };
    const woke = orig ? null : endSleepAt(st.start);
    putEvent(ev);
    btSave(null);
    closeSheet();
    buzz();
    actionToast(orig ? `続きを足して ${describe(ev)} にしました` : `${describe(ev)}を記録しました${woke ? `（睡眠は${hm(st.start)}で終了）` : ''}`, [
      orig ? { label: '元に戻す', fn: () => { putEvent(orig); toast('元に戻しました'); } }
           : { label: '取り消す', fn: () => { removeEvent(ev.id); toast('取り消しました'); } },
      { label: '▶ 続きを測る', fn: () => resumeBreastTimer(ev.id) },
      { label: '編集する', fn: () => editLater(ev.id) },
      { label: '😴 このまま寝た', fn: startSleepNow }
    ]);
    render();
  };
  btRender();
  btTick();
}

// 最後のうんち（今日でなければ日付も）
function lastPoopHTML(){
  const ps = S.events.filter(isPoop);
  const e = ps[ps.length - 1];
  if(!e) return '<div class="lastpoop">最後のうんち <b>—</b></div>';
  const d = new Date(e.t), ms = Date.now() - e.t;
  const when = (startOfDay(e.t) === startOfDay(Date.now()) ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + hm(e.t);
  const ago = ms < HOUR ? `${Math.max(0, Math.round(ms / MIN))}分前` : ms < DAY ? `${durTxt(ms)}前` : `${Math.floor(ms / DAY)}日前`;
  const c = stoolOf(e.color);
  let self = '';
  if(e.enema){
    const sp = ps.filter(x => !x.enema).pop();
    self = `<span class="lp-self">浣腸で ・ 自力は${sp ? (startOfDay(sp.t) === startOfDay(Date.now()) ? '今日' : `${Math.max(1, dayDiff(Date.now(), sp.t))}日前`) : '記録なし'}</span>`;
  }
  return `<div class="lastpoop">最後のうんち<br><b>${when}</b>${c ? ` <span class="sw" style="background:${c[1]}"></span>` : ''}<small>（${ago}）</small>${self}</div>`;
}
// 最後の沐浴（今日・昨日・n日前）
function lastBathRow(){
  const bs = S.events.filter(e => e.type === 'bath');
  const e = bs[bs.length - 1];
  if(!e) return '<div class="since"><span class="tag tag-bath">沐浴</span><b class="none">—</b></div>';
  const n = dayDiff(Date.now(), e.t);
  return `<div class="since"><span class="tag tag-bath">沐浴</span><b>${n === 0 ? '今日' : n === 1 ? '昨日' : n + '日前'}</b><small>${hm(e.t)}</small></div>`;
}
/* ---------- おしゃぶり（使い始め〜終わり） ---------- */
const paciOn = () => S.events.find(e => e.type === 'paci' && !e.end) || null;
function paciTodayHTML(list){
  const ps = list.filter(e => e.type === 'paci');
  if(!ps.length) return '';
  const ms = ps.reduce((a, e) => a + ((e.end ?? Date.now()) - e.t), 0);
  return `<div class="paci-today"><span class="tag tag-paci">おしゃぶり</span>${ps.length}回 ・ ${durTxt(ms)}</div>`;
}
function quickPaci(){
  const on = paciOn();
  const pressed = Date.now();
  buzz();
  if(on){
    const ev = { ...on, end: pressed };
    putEvent(ev);
    actionToast(`おしゃぶり終わり（${durTxt(pressed - on.t)}）`, [
      { label: '取り消す', fn: () => { putEvent({ ...on, end: null }); toast('取り消しました'); } },
      ...[10, 20, 30].map(m => ({ label: `${m}分前`, fn: () => {
        const end = pressed - m * MIN;
        if(end <= on.t){ toast('使い始めより前になってしまいます'); return; }
        putEvent({ ...ev, end }); toast(`終わりの時刻を${hm(end)}にしました ✓`);
      } }))
    ]);
  } else {
    const ev = { id: uid(), type: 'paci', t: pressed, end: null };
    putEvent(ev);
    actionToast('おしゃぶりを使い始めました（終わったらもう一度タップ）', [
      { label: '取り消す', fn: undo(ev.id) },
      ...[10, 20, 30].map(m => ({ label: `${m}分前`, fn: () => {
        const t = pressed - m * MIN;
        putEvent({ ...ev, t }); toast(`使い始めの時刻を${hm(t)}にしました ✓`);
      } }))
    ]);
  }
}
function quickBath(){
  const ev = { id: uid(), type: 'bath', t: Date.now() };
  putEvent(ev);
  buzz();
  actionToast('沐浴を記録しました 🛁', [
    { label: '取り消す', fn: undo(ev.id) },
    ...[10, 20, 30].map(m => ({ label: `${m}分前`, fn: () => { putEvent({ ...ev, t: ev.t - m * MIN }); toast(`沐浴の時刻を${hm(ev.t - m * MIN)}にしました ✓`); } })),
  ]);
}
// 今日の画面のいちばん上の「前回から」。スクロールしても上に付いてくる
function sinceBarHTML(lastMilk, lastBreast){
  const cell = (label, cls, e, sub) => `<div class="sb-cell"><span class="tag tag-${cls}">${label}</span>`
    + (e ? `<b>${durTxt(Date.now() - e.t)}</b><small>${sub}</small>` : '<b class="none">—</b><small>&nbsp;</small>') + '</div>';
  const bs = S.events.filter(e => e.type === 'bath'), lb = bs[bs.length - 1];
  const bathCell = (() => {
    if(!lb) return cell('沐浴', 'bath', null);
    const n = dayDiff(Date.now(), lb.t);
    return `<div class="sb-cell"><span class="tag tag-bath">沐浴</span><b>${n === 0 ? '今日' : n === 1 ? '昨日' : n + '日前'}</b><small>${hm(lb.t)}</small></div>`;
  })();
  return `<div class="since-bar" id="sinceBar"><div class="sb-k">前回から</div><div class="sb-row">
    ${cell('ミルク', 'milk', lastMilk, lastMilk ? hm(lastMilk.t) + (lastMilk.amount ? ' ・ ' + esc(lastMilk.amount) + 'ml' : '') : '')}
    ${cell('母乳', 'breast', lastBreast, lastBreast ? hm(lastBreast.t) + (lastBreast.side ? ' ・ ' + esc(lastBreast.side) : '') : '')}
    ${bathCell}
  </div></div>`;
}
function sinceRow(label, e, cls, unit, extra = ''){
  return `<div class="since"><span class="tag tag-${cls}">${label}</span>`
    + (e ? `<b>${durTxt(Date.now() - e.t)}</b><small>${hm(e.t)}${e.amount ? ' ・ ' + esc(e.amount) + unit : ''}${e.side ? ' ・ ' + esc(e.side) : ''}${extra}</small>` : '<b class="none">—</b>')
    + '</div>';
}
function timelineHTML(list, asc = false){
  if(!list.length) return '<div class="empty">まだ記録がありません。上のボタンから記録してね</div>';
  return '<ul class="tl">' + (asc ? [...list] : [...list].reverse()).map(e => {
    const who = whoName(e.by);
    const sub = e.memo ? esc(e.memo) : TYPES[e.type].label;
    return `
    <li data-ev="${esc(e.id)}">
      <span class="time">${hm(e.t)}</span>
      <span class="dot" style="background:${isBreast(e) ? 'var(--g-breast)' : TYPES[e.type].color}">${isBreast(e) ? ICON.breast : TYPES[e.type].icon}</span>
      <span class="txt">${describe(e)}<small>${sub}${who ? ` ・ <span class="who">${esc(who)}</span>` : ''}</small></span>
    </li>`;
  }).join('') + '</ul>';
}
let sinceObs = null;
function watchSinceBar(){
  if(sinceObs) sinceObs.disconnect();
  const bar = $('sinceBar');
  if(!bar || !('IntersectionObserver' in window)) return;
  const sentinel = document.createElement('div'); sentinel.className = 'sb-sentinel';
  bar.before(sentinel);
  sinceObs = new IntersectionObserver(([en]) => bar.classList.toggle('stuck', !en.isIntersecting), { threshold: 0 });
  sinceObs.observe(sentinel);
}
// 記録ボタンが画面の外に出たら、上に小さいボタンのバーを出す（スクロールしても付いてくる）
let actObserver = null, miniShown = false;
function watchActGrid(){
  if(actObserver) actObserver.disconnect();
  const grid = document.querySelector('#v-today .act-grid'), bar = $('miniBar');
  if(!grid || !bar || !('IntersectionObserver' in window)) return;
  // 下のメニューの高さに合わせて、そのすぐ上に出す
  const nav = document.querySelector('nav');
  if(nav) document.documentElement.style.setProperty('--navh', nav.offsetHeight + 'px');
  actObserver = new IntersectionObserver(([en]) => {
    const show = !en.isIntersecting && en.boundingClientRect.top < 0;
    miniShown = show;
    document.body.classList.toggle('mini-on', show);
    bar.classList.toggle('show', show);
    bar.setAttribute('aria-hidden', show ? 'false' : 'true');
    bar.querySelectorAll('button').forEach(b => b.tabIndex = show ? 0 : -1);
  }, { threshold: 0 });
  actObserver.observe(grid);
}

// ボタン：タップで即記録、授乳とおむつは長押しで入力画面
function bindActButton(b){
  const t = b.dataset.act;
  const quick = t === 'breast' || t === 'milk' || t === 'diaper' || t === 'sleep' || t === 'bath' || t === 'paci';
  const longOpen = () => t === 'sleep' ? openSleepSheet() : t === 'diaper' ? openForm('diaper') : t === 'bath' ? openForm('bath') : t === 'paci' ? openForm('paci', paciOn()?.id) : openForm('feed', null, { sub: t === 'milk' ? 'ミルク' : '母乳' });
  let timer = null, long = false;
  if(quick){
    const cancel = () => { clearTimeout(timer); timer = null; b.classList.remove('pressing'); };
    b.addEventListener('pointerdown', () => {
      long = false;
      b.classList.add('pressing');
      timer = setTimeout(() => { long = true; cancel(); buzz(40); longOpen(); }, 550);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => b.addEventListener(ev, cancel));
    b.addEventListener('contextmenu', e => e.preventDefault());
  }
  b.onclick = () => {
    if(long){ long = false; return; }
    if(t === 'sleep') quickSleep();
    else if(t === 'milk') quickFeed('ミルク');
    else if(t === 'breast') openBreastTimer();
    else if(t === 'diaper') quickDiaper();
    else if(t === 'bath') quickBath();
    else if(t === 'paci') quickPaci();
    else openForm(t);
  };
}
function editLater(id){
  if(S.events.find(x => x.id === id)) openForm(null, id);
  else toast('少し待ってから、タイムラインで編集してね');
}
const undo = id => () => { removeEvent(id); toast('取り消しました'); };

function quickFeed(sub){
  const same = S.events.filter(sub === 'ミルク' ? isMilk : isBreast);
  const last = same[same.length - 1];
  const ev = { id: uid(), type: 'feed', t: Date.now(), sub };
  // ミルクは前回の量を引き継ぐ（母乳はタイマーで測るので、時間なしで記録）
  if(sub === 'ミルク' && last?.amount) ev.amount = last.amount;
  if(sub === 'ミルク' && S.milkBrand) ev.formula = S.milkBrand;
  const woke = endSleepAt(ev.t);
  putEvent(ev);
  buzz();
  if(sub === 'ミルク'){
    actionToast(`${describe(ev)}を記録しました${woke ? `（睡眠は${hm(ev.t)}で終了）` : ''}`, [
      { label: '取り消す', fn: undo(ev.id) },
      { label: '編集する', fn: () => editLater(ev.id) },
      { label: '😴 寝た', fn: startSleepNow },
      { label: '⏰', fn: () => openAlarmSheet(ev.t) }
    ]);
  } else {
    // 母乳はどちらの胸かをワンタップで残せる
    const setSide = side => { putEvent({ ...ev, side }); toast(`母乳（${side}）で記録しました ✓`); };
    actionToast(`${describe(ev)}を記録しました。どちらであげた？`, [
      { label: '取り消す', fn: undo(ev.id) },
      { label: '左', fn: () => setSide('左') },
      { label: '右', fn: () => setSide('右') },
      { label: '両方', fn: () => setSide('両方') }
    ]);
  }
}
function quickDiaper(){
  const ev = { id: uid(), type: 'diaper', t: Date.now(), sub: 'おしっこ' };
  if(S.diaperBrand) ev.brand = S.diaperBrand;
  putEvent(ev);
  buzz();
  const change = sub => {
    ev.sub = sub;
    putEvent({ ...ev });
    const age = babyAge();
    const enema = { label: '浣腸で出した', fn: () => { ev.enema = true; putEvent({ ...ev }); toast('「浣腸で出した」にしました ✓'); } };
    if(!age || age.days <= 135){
      actionToast(`「${sub}」に変更しました。うんちの色も記録できます`, [
        { label: '色を選ぶ', fn: () => editLater(ev.id) },
        enema,
        { label: '今はしない', fn: () => {} }
      ]);
    } else actionToast(`「${sub}」に変更しました`, [enema, { label: 'OK', fn: () => {} }]);
  };
  actionToast(`おむつ（おしっこ${ev.brand ? '・' + ev.brand : ''}）を記録しました`, [
    { label: '取り消す', fn: undo(ev.id) },
    { label: 'うんち', fn: () => change('うんち') },
    { label: '両方', fn: () => change('両方') },
    { label: '⚠ 気になる', fn: () => openDiaperFlags(ev) }
  ]);
}
// 漏れた・サインが分かりにくい・かぶれ をタップで残す
function openDiaperFlags(ev){
  const f = Object.fromEntries(DFLAGS.map(([k]) => [k, !!ev[k]]));
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-diaper)">${ICON.diaper}</span>おむつで気になったこと</h3>
    <p class="note">${ev.brand ? esc(ev.brand) + 'のおむつ ・ ' : ''}当てはまるものをタップ（いくつでも）</p>
    <div class="flags">${DFLAGS.map(([k, l, d]) => `<button type="button" class="flag${f[k] ? ' on' : ''}" data-flag="${k}"><b>${l}</b><small>${d}</small></button>`).join('')}</div>
    <div class="btns"><button class="ghost" id="df_cancel">やめる</button><button class="primary" id="df_save">保存</button></div>`);
  $('sheet').querySelectorAll('[data-flag]').forEach(b => b.onclick = () => { f[b.dataset.flag] = !f[b.dataset.flag]; b.classList.toggle('on', f[b.dataset.flag]); });
  $('df_cancel').onclick = closeSheet;
  $('df_save').onclick = () => {
    DFLAGS.forEach(([k]) => { if(f[k]) ev[k] = true; else delete ev[k]; });
    putEvent({ ...ev });
    closeSheet();
    toast('保存しました ✓');
  };
}

/* ---------- おむつ比較：ブランドの選択 ---------- */
const DFLAGS = [
  ['leak', '漏れた', 'おしっこ・うんちが外に漏れた'],
  ['signHard', 'サインが分かりにくい', 'おしっこサインで、したか分かりにくかった'],
  ['rash', 'かぶれ・赤み', 'おむつのあたりが赤くなった']
];
const brandList = () => Array.isArray(S.diaperBrands) ? S.diaperBrands : ['パンパース', 'グーン', 'メリーズ'];
const milkList = () => Array.isArray(S.milkBrands) ? S.milkBrands : ['ほほえみ', 'はいはい', 'すこやか', 'E赤ちゃん'];
const BRAND_KIND = {
  diaper: { title: '使っているおむつ', what: 'おむつ', word: 'ブランド', icon: () => ICON.diaper, grad: 'var(--g-diaper)',
            list: brandList, cur: () => S.diaperBrand, setCur: v => { S.diaperBrand = v; }, setList: l => { S.diaperBrands = l; },
            fCur: 'diaperBrand', fList: 'diaperBrands', eg: 'ムーニー',
            note: '選んでおくと、おむつの記録に自動でブランドが付きます。家族みんなに反映されます。' },
  milk:   { title: '使っているミルク', what: 'ミルク', word: '種類', icon: () => ICON.feed, grad: 'var(--g-milk, var(--g-feed))',
            list: milkList, cur: () => S.milkBrand, setCur: v => { S.milkBrand = v; }, setList: l => { S.milkBrands = l; },
            fCur: 'milkBrand', fList: 'milkBrands', eg: 'ぐんぐん',
            note: '選んでおくと、これからのミルクの記録に種類が付きます（今より前の記録は変わりません）。家族みんなに反映されます。' }
};
function openBrandSheet(kind = 'diaper'){
  const K = BRAND_KIND[kind];
  const list = K.list(), cur = K.cur();
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:${K.grad}">${K.icon()}</span>${K.title}</h3>
    <p class="note">${K.note}</p>
    <div class="brand-list">${list.map(b => `
      <div class="brand-row${cur === b ? ' on' : ''}">
        <button class="brand-pick" data-brand="${esc(b)}">${cur === b ? '✓ ' : ''}${esc(b)}</button>
        <button class="brand-del" data-del="${esc(b)}" aria-label="${esc(b)}を一覧から消す">×</button>
      </div>`).join('')}
      <button class="brand-pick none${!cur ? ' on' : ''}" data-brand="">${!cur ? '✓ ' : ''}選ばない（比較しない）</button>
    </div>
    <div class="lbl">${K.word}を追加</div>
    <div class="brand-add"><input id="br_new" maxlength="20" placeholder="例：${K.eg}"><button class="ghost" id="br_add">追加</button></div>
    ${kind === 'milk' ? '<button class="linkbtn" id="br_past">これまでの、種類が入っていないミルクにまとめて種類を付ける</button>' : ''}
    <div class="btns"><button class="ghost" id="br_close">閉じる</button></div>`);
  const save = data => updateDoc(doc(fs, 'families', S.familyId), data).catch(e => { console.error(e); toast('保存に失敗しました'); });
  $('sheet').querySelectorAll('[data-brand]').forEach(b => b.onclick = () => {
    const v = b.dataset.brand;
    K.setCur(v);   // すぐ画面に反映（保存の完了を待たない）
    save({ [K.fCur]: v, [K.fList]: list });
    closeSheet(); render();
    toast(v ? `${K.what}を「${v}」にしました ✓${kind === 'milk' ? '（これからの記録に付きます）' : ''}` : `${K.what}の${K.word}を選ばない設定にしました`);
  });
  $('sheet').querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
    const v = b.dataset.del;
    if(!confirm(`「${v}」を一覧から消しますか？（これまでの記録は残ります）`)) return;
    const nl = list.filter(x => x !== v);
    K.setList(nl);
    if(K.cur() === v) K.setCur('');
    save({ [K.fList]: nl, [K.fCur]: K.cur() });
    openBrandSheet(kind);
  });
  $('br_add').onclick = () => {
    const v = $('br_new').value.trim();
    if(!v){ toast(`${K.word}の名前を入れてね`); return; }
    if(list.includes(v)){ toast('もう一覧にあります'); return; }
    const nl = [...list, v];
    K.setList(nl);
    save({ [K.fList]: nl });
    openBrandSheet(kind);
  };
  if($('br_past')) $('br_past').onclick = openPastMilkSheet;
  $('br_close').onclick = closeSheet;
}
// 種類を付け始める前のミルクに、あとからまとめて種類を付ける
async function openPastMilkSheet(){
  openSheet('<div class="loading" style="padding:40px 0"><span></span><span></span><span></span></div><p class="note center">記録を確認しています…</p>');
  let all;
  try{ all = (await allEventsFromServer()).map(fromStored).filter(isMilk); }
  catch(e){ console.error(e); toast('読み込めませんでした（通信を確認してね）'); closeSheet(); return; }
  const none = all.filter(e => !e.formula);
  // 区切りの時刻：種類が付いた最初のミルク（＝切り替えた時刻）。なければ今
  const firstNamed = all.find(e => e.formula);
  const cutDefault = firstNamed ? firstNamed.t : Date.now();
  let targets = none.filter(e => e.t < cutDefault);
  if(!none.length){ openSheet('<h3 class="fh">まとめて種類を付ける</h3><p class="note">種類が入っていないミルクの記録はありません。</p><div class="btns"><button class="ghost" id="pm_close">閉じる</button></div>'); $('pm_close').onclick = closeSheet; return; }
  const md = t => `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} ${hm(t)}`;
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-milk, var(--g-feed))">${ICON.feed}</span>まとめて種類を付ける</h3>
    <label>この時刻より前のミルクに付ける<input id="pm_cut" type="datetime-local" value="${toInput(cutDefault)}"></label>
    <p class="note" id="pm_info"></p>
    <p class="note">このミルクは何でしたか？</p>
    <div class="brand-list">${milkList().map(b => `<button class="brand-pick" data-past="${esc(b)}">${esc(b)}</button>`).join('')}</div>
    <p class="note small">あとから1件ずつ直すこともできます（記録をタップ → 編集）。</p>
    <div class="btns"><button class="ghost" id="pm_close">やめる</button></div>`);
  $('pm_close').onclick = closeSheet;
  const upd = () => {
    const c = $('pm_cut').value ? new Date($('pm_cut').value).getTime() : Date.now();
    targets = none.filter(e => e.t < c);
    $('pm_info').innerHTML = targets.length
      ? `種類が入っていないミルク <b>${targets.length}件</b>（${md(targets[0].t)} 〜 ${md(targets[targets.length - 1].t)}）に付けます`
      : 'この時刻より前に、種類が入っていないミルクはありません';
  };
  $('pm_cut').oninput = upd; upd();
  $('sheet').querySelectorAll('[data-past]').forEach(b => b.onclick = async () => {
    const v = b.dataset.past;
    if(!targets.length){ toast('付けるミルクがありません'); return; }
    if(!confirm(`${targets.length}件のミルクを「${v}」にします。よろしいですか？`)) return;
    try{
      toast('保存中…');
      await writeEvents(targets.map(e => ({ ...e, formula: v })));
      const ids = new Set(targets.map(e => e.id));
      if(S.arch) Object.values(S.arch).forEach(e => { if(ids.has(e.id)) e.formula = v; });
      closeSheet(); render();
      toast(`${targets.length}件のミルクを「${v}」にしました ✓`);
    }catch(e){ console.error(e); toast('保存に失敗しました'); }
  });
}
const BACK_MINS = [10, 20, 30];
function quickSleep(){
  const on = S.events.find(e => e.type === 'sleep' && !e.end);
  if(!on){ openWakeSheet(); return; }
  buzz();
  const pressed = Date.now();
  if(on){
    const ev = { ...on, end: pressed };
    putEvent(ev);
    actionToast('おはよう ☀️ 睡眠 ' + durTxt(pressed - on.t) + '（押し忘れたら何分前か選んでね）', [
      { label: '取り消す', fn: () => { putEvent({ ...on, end: null }); toast('取り消しました'); } },
      ...BACK_MINS.map(m => ({ label: `${m}分前`, fn: () => {
        const end = pressed - m * MIN;
        if(end <= on.t){ toast('寝た時刻より前になってしまいます'); return; }
        putEvent({ ...ev, end }); toast(`起きた時刻を${hm(end)}にしました ✓`);
      } }))
    ]);
  } else {
    const ev = { id: uid(), type: 'sleep', t: pressed, end: null };
    putEvent(ev);
    actionToast('おやすみ 🌙（押し忘れたら何分前に寝たか選んでね）', [
      { label: '取り消す', fn: undo(ev.id) },
      ...BACK_MINS.map(m => ({ label: `${m}分前`, fn: () => {
        const t = pressed - m * MIN;
        putEvent({ ...ev, t }); toast(`寝た時刻を${hm(t)}にしました ✓`);
      } }))
    ]);
  }
}
// 授乳を記録したとき、寝ている途中なら「起きた」も入れる（寝てすぐ＝15分以内は、寝かしつけ中の記録とみなして入れない）
function endSleepAt(t){
  const on = S.events.find(e => e.type === 'sleep' && !e.end);
  if(!on || t - on.t < 15 * MIN) return null;
  putEvent({ ...on, end: t });
  return on;
}
function startSleepNow(){
  if(S.events.find(e => e.type === 'sleep' && !e.end)){ toast('もう睡眠中になっています'); return; }
  const ev = { id: uid(), type: 'sleep', t: Date.now(), end: null };
  putEvent(ev);
  buzz();
  actionToast('おやすみ 🌙 睡眠を記録中', [{ label: '取り消す', fn: undo(ev.id) }]);
}
// 睡眠以外で、最後に記録したこと（寝る前に最後にしたこと＝だいたい授乳かおむつ）
const AWAKE_TYPES = ['feed', 'diaper', 'bath', 'temp', 'paci'];
function lastAwakeBefore(t){
  const L = S.events.filter(e => AWAKE_TYPES.includes(e.type) && (e.end ?? e.t) < t);
  return L.length ? L.reduce((a, e) => ((e.end ?? e.t) > (a.end ?? a.t) ? e : a)) : null;
}
const actLabel = e => e.type === 'feed' ? (isMilk(e) ? 'ミルク' : '母乳') : TYPES[e.type].label;
function saveSleep(t, end, msg){
  const prevSleep = S.events.filter(e => e.type === 'sleep' && e.end && e.end > t && e.t < end)[0];
  if(prevSleep){ toast(`${hm(prevSleep.t)}〜${hm(prevSleep.end)}の睡眠と重なっています。時刻を選び直してね`); return false; }
  const ev = { id: uid(), type: 'sleep', t, end };
  putEvent(ev);
  actionToast(msg || `睡眠 ${durTxt(end - t)}（${hm(t)}〜${hm(end)}）を記録しました ✓`, [{ label: '取り消す', fn: undo(ev.id) }]);
  return true;
}
// 「起きた」を押したとき：いつから寝てたかを選ぶだけ
function openWakeSheet(){
  buzz();
  const now = Date.now();
  const la = lastAwakeBefore(now);
  const opts = [];
  if(la && now - (la.end ?? la.t) < 8 * HOUR && now - (la.end ?? la.t) >= 25 * MIN){
    const t = (la.end ?? la.t) + 10 * MIN;
    opts.push([`${actLabel(la)}のあとから`, t, true]);
  }
  [[30, '30分前から'], [60, '1時間前から'], [90, '1時間半前から'], [120, '2時間前から'], [180, '3時間前から']]
    .forEach(([m, l]) => opts.push([l, now - m * MIN, false]));
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-sleep)">${ICON.wake}</span>起きた！いつから寝てた？</h3>
    <p class="note">だいたいでOK。選ぶとすぐ記録します（あとから修正もできます）</p>
    <div class="wake-opts">${opts.map(([l, t, rec]) => `<button class="wake-opt${rec ? ' rec' : ''}" data-wt="${t}">
      <span>${l}${rec ? '<em>おすすめ</em>' : ''}</span><b>${hm(t)}〜 ・ ${durTxt(now - t)}</b></button>`).join('')}</div>
    <div class="btns"><button class="ghost" id="wk_cancel">やめる</button><button class="ghost" id="wk_more">時刻をくわしく選ぶ</button></div>
    <p class="note small center">寝始めたところなら、「起きた」を<b>長押し</b>して「まだ寝ている」で記録できます</p>`);
  $('sheet').querySelectorAll('[data-wt]').forEach(b => b.onclick = () => {
    if(saveSleep(+b.dataset.wt, Date.now(), `おはよう ☀️ 睡眠 ${durTxt(Date.now() - +b.dataset.wt)} を記録しました`)) closeSheet();
  });
  $('wk_cancel').onclick = closeSheet;
  $('wk_more').onclick = () => openSleepSheet({ end: Date.now() });
}

/* ---------- 「寝てた？」：記録と記録のあいだが長くあいていたら、睡眠だったか聞く ---------- */
const GUESS_KEY = 'babylog_sleepguess_no';
const guessNo = () => { try{ return JSON.parse(localStorage.getItem(GUESS_KEY)) || []; }catch(e){ return []; } };
function sleepGuesses(){
  const now = Date.now();
  const acts = S.events.filter(e => AWAKE_TYPES.includes(e.type) && e.t > now - 26 * HOUR && e.t <= now).sort((a, b) => a.t - b.t);
  const sleeps = S.events.filter(e => e.type === 'sleep');
  const no = new Set(guessNo());
  const out = [];
  for(let i = 1; i < acts.length; i++){
    const a = acts[i - 1], b = acts[i];
    const aEnd = a.end ?? a.t;
    const gap = b.t - aEnd;
    const night = (h => h >= 19 || h < 7)(new Date(aEnd + gap / 2).getHours());
    if(gap < (night ? 90 : 120) * MIN) continue;
    const key = a.id + '|' + b.id;
    if(no.has(key)) continue;
    const t = aEnd + 10 * MIN, end = b.t;
    // そのあいだに睡眠の記録が少しでもあれば聞かない
    if(sleeps.some(z => z.t < end && (z.end ?? now) > t)) continue;
    out.push({ key, t, end, a, b });
  }
  return out.slice(-2).reverse();
}
function sleepGuessHTML(){
  const g = sleepGuesses();
  if(!g.length) return '';
  return g.map(x => `<div class="guess" data-gkey="${esc(x.key)}">
    <div class="g-q">${ICON.sleep}<span><b>${hm(x.t)}〜${hm(x.end)}</b>（${durTxt(x.end - x.t)}）は寝てた？<small>${actLabel(x.a)}のあと、次の${actLabel(x.b)}まで記録がありません</small></span></div>
    <div class="g-btns"><button class="g-yes" data-gyes="${x.t}|${x.end}">寝てた</button><button class="g-fix" data-gfix="${x.t}|${x.end}">時刻を直す</button><button class="g-no" data-gno="${esc(x.key)}">起きてた</button></div>
  </div>`).join('');
}
function bindSleepGuess(root){
  root.querySelectorAll('[data-gyes]').forEach(b => b.onclick = () => { const [t, end] = b.dataset.gyes.split('|').map(Number); saveSleep(t, end); });
  root.querySelectorAll('[data-gfix]').forEach(b => b.onclick = () => { const [t, end] = b.dataset.gfix.split('|').map(Number); openSleepSheet({ t, end }); });
  root.querySelectorAll('[data-gno]').forEach(b => b.onclick = () => {
    const L = guessNo(); L.push(b.dataset.gno); try{ localStorage.setItem(GUESS_KEY, JSON.stringify(L.slice(-60))); }catch(e){}
    renderToday();
  });
}

// 「起きた」の長押し：睡眠の時刻をくわしく入れる（睡眠中なら、その時刻を直す）
function openSleepSheet(pre = null){
  const on = pre ? null : S.events.find(e => e.type === 'sleep' && !e.end);
  const now = Date.now();
  const feeds = S.events.filter(e => e.type === 'feed' && e.t < now);
  const lf = feeds[feeds.length - 1];
  const afterFeed = lf && now - lf.t < 8 * HOUR ? lf.t : null;
  const startDefault = pre?.t ?? (on ? on.t : (afterFeed || now - 30 * MIN));
  const chipsS = [
    ...(afterFeed && !on ? [[`授乳のあと（${hm(afterFeed)}）`, afterFeed]] : []),
    ['30分前', now - 30 * MIN], ['1時間前', now - HOUR], ['2時間前', now - 2 * HOUR], ['3時間前', now - 3 * HOUR]
  ];
  openSheet(`
    <h3 class="fh"><span class="fh-ic" style="background:var(--g-sleep)">${ICON.sleep}</span>${on ? '睡眠の時刻を直す' : '睡眠をあとから記録'}</h3>
    <p class="note">${on ? `${hm(on.t)}から睡眠中です。押し忘れていたら、寝た時刻を直せます。` : '寝た時刻と起きた時刻を選んでください。寝始めたところなら「まだ寝ている」で記録できます。'}</p>
    <div class="lbl">寝た時刻</div>
    <div class="chips pick">${chipsS.map(([l, t]) => `<button type="button" class="chip" data-st="${t}">${l}</button>`).join('')}</div>
    <label><input id="sl_start" type="datetime-local" value="${toInput(startDefault)}"></label>
    <div class="lbl">起きた時刻</div>
    <div class="chips pick">
      <button type="button" class="chip" data-en="now">今起きた</button>
      <button type="button" class="chip" data-en="">まだ寝ている</button>
    </div>
    <label><input id="sl_end" type="datetime-local" value="${on ? '' : toInput(pre?.end ?? now)}"></label>
    <p class="note small" id="sl_len"></p>
    <div class="btns"><button class="ghost" id="sl_cancel">やめる</button><button class="primary" id="sl_save">保存</button></div>`);
  const upd = () => {
    const a = $('sl_start').value ? new Date($('sl_start').value).getTime() : null;
    const b = $('sl_end').value ? new Date($('sl_end').value).getTime() : null;
    $('sl_len').textContent = a && b && b > a ? `睡眠 ${durTxt(b - a)}` : a && !b ? '「起きた」が空欄なので、睡眠中として記録します' : '';
  };
  $('sheet').querySelectorAll('[data-st]').forEach(c => c.onclick = () => { $('sl_start').value = toInput(+c.dataset.st); upd(); });
  $('sheet').querySelectorAll('[data-en]').forEach(c => c.onclick = () => { $('sl_end').value = c.dataset.en === 'now' ? toInput(Date.now()) : ''; upd(); });
  $('sl_start').oninput = upd; $('sl_end').oninput = upd;
  $('sl_cancel').onclick = closeSheet;
  $('sl_save').onclick = () => {
    if(!$('sl_start').value){ toast('寝た時刻を入れてね'); return; }
    const t = new Date($('sl_start').value).getTime();
    const end = $('sl_end').value ? new Date($('sl_end').value).getTime() : null;
    if(t > Date.now() + MIN){ toast('寝た時刻が未来になっています'); return; }
    if(end && end <= t){ toast('起きた時刻が寝た時刻より前です'); return; }
    if(!end && !on && S.events.find(e => e.type === 'sleep' && !e.end)){ toast('もう睡眠中の記録があります'); return; }
    const ev = on ? { ...on, t, end } : { id: uid(), type: 'sleep', t, end };
    putEvent(ev);
    closeSheet();
    toast(end ? `睡眠 ${durTxt(end - t)} を記録しました ✓` : `${hm(t)}から睡眠中として記録しました ✓`);
  };
  upd();
}

/* ---------- 記録フォーム ---------- */
const amtLabel = () => F.type === 'temp' ? '体温 (℃)' : (F.sub === 'ミルク' ? '量 (ml)' : '合計の時間 (分)');
function seg(key, opts, cur){
  return `<div class="seg" data-k="${key}">${opts.map(o => `<button type="button" data-v="${esc(o)}" class="${o === cur ? 'on' : ''}">${esc(o)}</button>`).join('')}</div>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest('.seg button');
  if(!b) return;
  const group = b.parentElement;
  group.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  F[group.dataset.k] = b.dataset.v;
  if(typeof F.onSeg === 'function') F.onSeg(group.dataset.k);
  if(F.type === 'feed' && $('amtLabel')) $('amtLabel').firstChild.textContent = amtLabel();
  if(F.type === 'diaper' && group.dataset.k === 'sub' && $('poopBox')) $('poopBox').hidden = F.sub === 'おしっこ';
  if(F.type === 'feed' && group.dataset.k === 'sub' && $('sideBox')) $('sideBox').hidden = F.sub === 'ミルク';
  if(F.type === 'feed' && group.dataset.k === 'sub' && $('milkBox')) $('milkBox').hidden = F.sub !== 'ミルク';
});

function openForm(type, id, preset = {}){
  const returnDay = preset.returnDay || null;
  const ev = id ? findEv(id) : null;
  if(ev) type = ev.type;
  const e = ev || {};
  F = {type, id: e.id || null, by: e.by || null, sub: e.sub || preset.sub || ({feed:'母乳', diaper:'おしっこ'}[type] || null),
       color: stoolOf(e.color) ? Number(e.color) : null, stool: e.stool || null, side: e.side || null, returnDay,
       brand: id ? (e.brand || 'なし') : (S.diaperBrand || 'なし'),
       formula: id ? (e.formula || 'なし') : (S.milkBrand || 'なし'),
       how: e.enema ? '浣腸' : '自力',
       flags: Object.fromEntries(DFLAGS.map(([k]) => [k, !!e[k]])),
       keep: { startT: e.startT, endSide: e.endSide }};

  const brst = type === 'feed' && F.sub !== 'ミルク';
  let h = `<h3 class="fh"><span class="fh-ic" style="background:${brst ? 'var(--g-breast)' : TYPES[type].color}">${brst ? ICON.breast : TYPES[type].icon}</span>${brst ? '母乳' : type === 'feed' ? 'ミルク' : TYPES[type].label}を${ev ? '編集' : '記録'}</h3>`;
  if(ev && whoName(ev.by)) h += `<p class="note">記録した人：${esc(whoName(ev.by))}</p>`;
  if(type === 'feed'){
    h += seg('sub', ['母乳','ミルク'], F.sub);
    // 左右それぞれの時間（タイマーで測った分は、あとから直せる）
    const lv = e.lSec ? f1(e.lSec / 60) : (e.side === '左' && e.amount && !e.rSec ? e.amount : '');
    const rv = e.rSec ? f1(e.rSec / 60) : (e.side === '右' && e.amount && !e.lSec ? e.amount : '');
    h += `<div id="sideBox" ${F.sub === 'ミルク' ? 'hidden' : ''}>
      <div class="lr-row">
        <label>左（分）<input id="f_l" type="number" inputmode="decimal" step="any" min="0" value="${esc(lv)}"></label>
        <label>右（分）<input id="f_r" type="number" inputmode="decimal" step="any" min="0" value="${esc(rv)}"></label>
      </div>
      <div class="lbl">どちらの胸？（左右の時間を入れると自動で選ばれます）</div>${seg('side', ['左','右','両方'], F.side)}
      ${ev ? '<button type="button" class="bt-resume" id="f_resume">▶ タイマーで続きを測る<small>今の左右の時間に、測った分を足します</small></button>' : ''}
    </div>`;
    const ml = milkList().includes(F.formula) || F.formula === 'なし' ? milkList() : [...milkList(), F.formula];
    h += `<div id="milkBox" ${F.sub === 'ミルク' ? '' : 'hidden'}><div class="lbl">ミルクの種類</div>${seg('formula', [...ml, 'なし'], F.formula)}</div>`;
  }
  if(type === 'diaper'){
    h += seg('sub', ['おしっこ','うんち','両方'], F.sub);
    const bl = brandList().includes(F.brand) || F.brand === 'なし' ? brandList() : [...brandList(), F.brand];
    h += `<div class="lbl">おむつのブランド</div>${seg('brand', [...bl, 'なし'], F.brand)}
      <div class="lbl">気になったこと（任意）</div>
      <div class="flags compact">${DFLAGS.map(([k, l]) => `<button type="button" class="flag${F.flags[k] ? ' on' : ''}" data-flag="${k}"><b>${l}</b></button>`).join('')}</div>`;
    h += `<div id="poopBox" ${F.sub === 'おしっこ' ? 'hidden' : ''}>
      <div class="lbl">うんちの色（便色カード）</div>
      <div class="stool-colors">${STOOL.map(([n, c, l]) =>
        `<button type="button" data-color="${n}" style="background:${c}" aria-label="${n}番 ${l}"><span>${n}</span></button>`).join('')}</div>
      <div class="stool-scale"><span>← うすい（1〜3は受診の目安）</span><span>こい →</span></div>
      <p class="stool-name" id="stoolName"></p>
      <div class="stool-warn" id="stoolWarn" hidden>白っぽい・うすい黄色のうんち（1〜3番）は、胆道閉鎖症など肝臓の病気のサインのことがあります。<b>すぐに小児科を受診</b>してください。</div>
      <p class="note small">画面の色は実物と違って見えることがあります。明るい場所で、母子手帳の便色カードと見比べてください。迷ったら小さい番号を選びます。</p>
      <div class="lbl">うんちの状態（任意）</div>
      ${seg('stool', ['かため','ふつう','やわらかい','水っぽい'], F.stool)}
      <div class="lbl">出し方</div>
      ${seg('how', ['自力','浣腸'], F.how)}
    </div>`;
  }
  if(type === 'feed' || type === 'temp'){
    const v = type === 'temp' ? (e.value ?? '') : (e.amount ?? '');
    h += `<label id="amtLabel">${amtLabel()}<input id="f_amt" type="number" inputmode="decimal" step="any" value="${esc(v)}" placeholder="${type === 'temp' ? '36.5' : ''}"></label>`;
  }
  h += `<label>${type === 'sleep' ? '寝た時間' : type === 'paci' ? '使い始め' : '時刻'}<input id="f_t" type="datetime-local" value="${toInput(e.t ?? Date.now())}"></label>`;
  if(type === 'sleep')
    h += `<label>起きた時間（空欄だと睡眠中）<input id="f_end" type="datetime-local" value="${e.end ? toInput(e.end) : ''}"></label>`;
  if(type === 'paci')
    h += `<label>終わり（空欄だと使用中）<input id="f_end" type="datetime-local" value="${e.end ? toInput(e.end) : (ev ? '' : toInput(Date.now()))}"></label>`;
  h += `<label>${type === 'memo' ? '内容' : 'メモ（任意）'}<textarea id="f_note">${esc(e.memo)}</textarea></label>`;
  h += `<div class="btns">${ev ? '<button class="danger" id="f_del">削除</button>' : ''}<button class="ghost" id="f_cancel">やめる</button><button class="primary" id="f_save">保存</button></div>`;
  openSheet(h);
  $('f_save').onclick = saveForm;
  $('sheet').querySelectorAll('[data-flag]').forEach(b => b.onclick = () => { F.flags[b.dataset.flag] = !F.flags[b.dataset.flag]; b.classList.toggle('on', F.flags[b.dataset.flag]); });
  // 左右の時間を入れたら、合計と「どちらの胸」を自動で合わせる
  const lrSync = () => {
    const l = +$('f_l').value || 0, r = +$('f_r').value || 0;
    if(!(l > 0 || r > 0)) return;
    $('f_amt').value = f1(l + r);
    F.side = l > 0 && r > 0 ? '両方' : l > 0 ? '左' : '右';
    $('sheet').querySelectorAll('.seg[data-k="side"] button').forEach(b => b.classList.toggle('on', b.dataset.v === F.side));
  };
  if($('f_l')){ $('f_l').oninput = lrSync; $('f_r').oninput = lrSync; }
  if($('f_resume')) $('f_resume').onclick = () => resumeBreastTimer(ev.id);
  $('sheet').querySelectorAll('[data-color]').forEach(b => b.onclick = () => {
    const n = Number(b.dataset.color);
    F.color = F.color === n ? null : n;
    updateStoolUI();
  });
  if(type === 'diaper') updateStoolUI();
  $('f_cancel').onclick = () => returnDay ? openDay(returnDay) : closeSheet();
  if($('f_del')) $('f_del').onclick = delEv;
}
function updateStoolUI(){
  if(!$('stoolName')) return;
  $('sheet').querySelectorAll('[data-color]').forEach(b => b.classList.toggle('on', Number(b.dataset.color) === F.color));
  const c = stoolOf(F.color);
  $('stoolName').textContent = c ? `${c[0]}番：${c[2]}（タップで選択を解除）` : '近い色をタップ（任意）';
  $('stoolWarn').hidden = !(c && c[0] <= 3);
}
function showStoolAlert(n){
  openSheet(`
    <h3 class="fh"><span class="fh-ic alert-ic">!</span>うんちの色が便色カード${n}番に近いです</h3>
    <p class="sa-text">白っぽい・うすい黄色のうんち（1〜3番）は、胆道閉鎖症など肝臓や胆道の病気のサインのことがあります。早く見つけて治療を始めることがとても大切です。</p>
    <ul class="alert-list">
      <li><b>すぐに小児科を受診</b>してください。夜間・休日で迷ったら #8000 へ。</li>
      <li>受診のときは便色カードの番号を伝え、うんちのついたおむつを持っていくと確認してもらいやすいです。</li>
      <li>白目や肌が黄色い、おしっこが濃い黄色、なども一緒に伝えてください。</li>
    </ul>
    <p class="note">照明の色で見え方が変わることがあります。明るい場所で母子手帳の便色カードと見比べてください。</p>
    <div class="btns"><a class="primary btnlink" href="tel:%238000">#8000に電話</a><button class="ghost" id="sa_close">閉じる</button></div>`);
  $('sa_close').onclick = closeSheet;
}
function openSheet(html){ hideAtoast(); $('sheet').innerHTML = html; $('ov').classList.add('show'); }
function closeSheet(){ $('ov').classList.remove('show'); }
$('ov').onclick = e => { if(e.target === $('ov')) closeSheet(); };

function saveForm(){
  const tv = $('f_t').value;
  if(!tv){ toast('時刻を入れてね'); return; }
  const note = $('f_note').value.trim();
  const ev = {id: F.id || uid(), type: F.type, t: new Date(tv).getTime()};
  if(F.by) ev.by = F.by;

  if(F.type === 'sleep' || F.type === 'paci'){
    const en = $('f_end').value;
    ev.end = en ? new Date(en).getTime() : null;
    if(ev.end && ev.end < ev.t){ toast(F.type === 'paci' ? '終わりが使い始めより前です' : '起きた時間が寝た時間より前です'); return; }
    if(F.type === 'paci' && !ev.end && S.events.some(x => x.type === 'paci' && !x.end && x.id !== ev.id)){ toast('もう「使用中」のおしゃぶりがあります'); return; }
  }
  if(F.type === 'feed'){
    ev.sub = F.sub;
    const v = $('f_amt').value;
    if(v) ev.amount = +v;
    if(F.sub === 'ミルク' && F.formula && F.formula !== 'なし') ev.formula = F.formula;
    if(F.sub !== 'ミルク'){
      const l = +$('f_l').value || 0, r = +$('f_r').value || 0;
      if(l < 0 || r < 0){ toast('時間はプラスの数で入れてね'); return; }
      if(l > 0 || r > 0){
        ev.lSec = Math.round(l * 60); ev.rSec = Math.round(r * 60);
        ev.amount = Math.round((l + r) * 10) / 10;
        ev.side = l > 0 && r > 0 ? '両方' : l > 0 ? '左' : '右';
      } else if(F.side) ev.side = F.side;
      if(F.keep?.startT) ev.startT = F.keep.startT;
      if(F.keep?.endSide && (ev.side === '両方' || ev.side === F.keep.endSide)) ev.endSide = F.keep.endSide;
    }
  }
  if(F.type === 'diaper'){
    ev.sub = F.sub;
    if(F.brand && F.brand !== 'なし') ev.brand = F.brand;
    DFLAGS.forEach(([k]) => { if(F.flags?.[k]) ev[k] = true; });
    if(F.sub !== 'おしっこ'){
      if(stoolOf(F.color)) ev.color = F.color;
      if(F.stool) ev.stool = F.stool;
      if(F.how === '浣腸') ev.enema = true;
    }
  }
  if(F.type === 'temp'){
    const v = $('f_amt').value;
    if(!v){ toast('体温を入れてね'); return; }
    ev.value = +v;
  }
  if(F.type === 'memo' && !note){ toast('内容を入れてね'); return; }
  if(note) ev.memo = note;

  const rd = F.returnDay;
  if(ev.type === 'feed' && !F.id) endSleepAt(ev.startT || ev.t);
  putEvent(ev);
  closeSheet();
  if(ev.type === 'diaper' && ev.color && ev.color <= 3) showStoolAlert(ev.color);
  else {
    toast('保存しました ✓');
    if(rd) setTimeout(() => openDay(rd), 120);
  }
}
function delEv(){
  if(!F.id) return;
  if(!confirm('この記録を削除しますか？（家族全員の画面から消えます）')) return;
  const rd = F.returnDay;
  removeEvent(F.id);
  closeSheet();
  toast('削除しました');
  if(rd) setTimeout(() => openDay(rd), 120);
}

/* ---------- 1日の記録をくわしく見る ---------- */
const WD = ['日', '月', '火', '水', '木', '金', '土'];
function dayRailInner(s){
  const segs = S.events.filter(e => e.type === 'sleep' && (e.end ?? Date.now()) > s && e.t < s + DAY).map(e => {
    const a = Math.max(e.t, s), b = Math.min(e.end ?? Date.now(), s + DAY);
    return `<div class="s" style="left:${(a-s)/DAY*100}%;width:${(b-a)/DAY*100}%"></div>`;
  }).join('');
  const fd = S.events.filter(e => e.type === 'feed' && e.t >= s && e.t < s + DAY)
    .map(e => `<div class="f${isBreast(e) ? ' fb' : ''}" style="left:${(e.t-s)/DAY*100}%"></div>`).join('');
  return segs + fd;
}
function openDay(s){
  const need = [...new Set([monthKey(s), monthKey(s - 9 * DAY)])]
    .filter(k => S.since && monthStart(k) < S.since && !(S.archMonths && S.archMonths.has(k)));
  if(need.length){
    openSheet('<div class="loading" style="padding:40px 0"><span></span><span></span><span></span></div><p class="note center">過去の記録を読み込んでいます…</p>');
    Promise.all(need.map(ensureMonth)).then(() => openDay(s)).catch(e => { console.error(e); toast('読み込めませんでした（通信を確認してね）'); closeSheet(); });
    return;
  }
  withAll(() => openDayInner(s));
}
function openDayInner(s){
  const today = startOfDay(Date.now());
  const birth = S.baby.birth ? new Date(S.baby.birth + 'T00:00').getTime() : null;
  const minDay = startOfDay(birth && birth < today ? birth : today - 3 * 365 * DAY);
  const L = S.events.filter(e => e.t >= s && e.t < s + DAY);
  const feeds = L.filter(e => e.type === 'feed');
  const milkN = feeds.filter(isMilk).length;
  const milkMl = feeds.filter(isMilk).reduce((a, e) => a + (e.amount || 0), 0);
  const sleeps = L.filter(e => e.type === 'sleep');
  const sleepMs = sleeps.reduce((a, e) => a + sleepDur(e), 0);
  const diapers = L.filter(e => e.type === 'diaper');
  const pee = diapers.filter(e => e.sub === 'おしっこ' || e.sub === '両方').length;
  const poop = diapers.filter(isPoop).length;
  const temps = L.filter(e => e.type === 'temp' && typeof e.value === 'number');
  const maxT = temps.length ? Math.max(...temps.map(e => e.value)) : null;
  const d = new Date(s);
  const title = `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`;
  openSheet(`
    <div class="day-head">
      <button class="day-nav" id="d_prev" ${s <= minDay ? 'disabled' : ''} aria-label="前の日">‹</button>
      <h3>${title}${s === today ? '<small>今日</small>' : ''}</h3>
      <button class="day-nav" id="d_next" ${s >= today ? 'disabled' : ''} aria-label="次の日">›</button>
    </div>
    <div class="day-sum">
      <div><span>授乳</span><b>${feedSessions(L).length}回</b><small>ミルク${milkN}回 ${milkMl}ml ・ 母乳${feeds.length - milkN}回</small></div>
      <div><span>睡眠</span><b>${durTxt(sleepMs)}</b><small>${sleeps.length}回</small></div>
      <div><span>おむつ</span><b>${diapers.length}回</b><small>おしっこ${pee} ・ うんち${poop}</small></div>
      <div><span>体温</span><b>${maxT !== null ? esc(maxT) + '℃' : '—'}</b><small>${temps.length ? '最高 ・ ' + temps.length + '回測定' : '測定なし'}</small></div>
    </div>
    <div class="lbl">母乳とミルクの割合（回数）<b class="ratio-tag">${whichMore(feeds.length - milkN, milkN)}</b></div>
    ${ratioBarHTML(feeds.length - milkN, milkN, true)}
    ${compareHTML(s)}
    <div class="rail-row"><div class="axis"><span>0時</span><span>6時</span><span>12時</span><span>18時</span><span>24時</span></div></div>
    <div class="rail big">${dayRailInner(s)}</div>
    <div class="lbl">この日の記録（${L.length}件）</div>
    <div class="day-tl">${L.length ? timelineHTML(L, true) : '<div class="empty">この日の記録はありません</div>'}</div>
    <p class="note small">記録をタップすると、修正・削除できます</p>
    <div class="btns"><button class="ghost" id="d_close">閉じる</button></div>`);
  $('sheet').scrollTop = 0;
  $('d_close').onclick = closeSheet;
  if(s > minDay) $('d_prev').onclick = () => { const p = new Date(s); p.setDate(p.getDate() - 1); openDay(startOfDay(p.getTime())); };
  if(s < today) $('d_next').onclick = () => { const n = new Date(s); n.setDate(n.getDate() + 1); openDay(startOfDay(n.getTime())); };
  $('sheet').querySelectorAll('[data-ev]').forEach(li => li.onclick = () => openForm(null, li.dataset.ev, { returnDay: s }));
}

/* ---------- いつもと比べて（1日の記録） ---------- */
// その日を、前日と「その前の7日（記録がある日）の平均」と比べる。今日は、今の時刻までどうしで比べる
function dayMetrics(d, len){
  const a = d, b = d + len;
  const L = S.events.filter(e => e.t >= a && e.t < b);
  const feeds = L.filter(e => e.type === 'feed');
  // 前の日から続いている睡眠・おしゃぶりも、この時間に入るぶんだけ数える
  const clip = e => Math.max(0, Math.min(e.end ?? Date.now(), b) - Math.max(e.t, a));
  const sleeps = S.events.filter(e => e.type === 'sleep' && e.t < b && (e.end ?? Date.now()) > a);
  const temps = L.filter(e => e.type === 'temp' && typeof e.value === 'number').map(e => e.value);
  return {
    any: L.length > 0,
    feeds: feedSessions(L).length,
    breast: feeds.filter(isBreast).length,
    breastMin: feeds.filter(isBreast).reduce((x, e) => x + breastMin(e), 0),
    milk: feeds.filter(isMilk).length,
    ml: feeds.filter(isMilk).reduce((x, e) => x + (e.amount || 0), 0),
    sleep: sleeps.reduce((x, e) => x + clip(e), 0),
    longest: sleeps.length ? Math.max(...sleeps.map(clip)) : 0,
    pee: L.filter(e => e.type === 'diaper' && (e.sub === 'おしっこ' || e.sub === '両方')).length,
    poop: L.filter(isPoop).length,
    bath: L.filter(e => e.type === 'bath').length,
    paci: S.events.filter(e => e.type === 'paci' && e.t < b && (e.end ?? Date.now()) > a).reduce((x, e) => x + clip(e), 0),
    temp: temps.length ? Math.max(...temps) : null,
    memos: L.filter(e => e.type === 'memo' && e.memo)
  };
}
function compareHTML(s){
  const today = startOfDay(Date.now());
  const isToday = s === today;
  const len = isToday ? Math.max(HOUR, Date.now() - s) : DAY;
  const cur = dayMetrics(s, len), prev = dayMetrics(addDays(s, -1), DAY);
  const base = [], baseDay = [];
  for(let i = 2; i <= 8; i++){
    const m = dayMetrics(addDays(s, -i), DAY); if(!m.any) continue;
    baseDay.push(m); base.push(isToday ? dayMetrics(addDays(s, -i), len) : m);
  }
  if(base.length < 2 || !cur.any) return '';
  const avgOf = (B, k) => B.reduce((x, m) => x + (m[k] || 0), 0) / B.length;
  const avg = k => avgOf(base, k), avgD = k => avgOf(baseDay, k);
  const tAvgOf = B => { const t = B.filter(m => m.temp !== null); return t.length ? t.reduce((x, m) => x + m.temp, 0) / t.length : null; };
  const tAvg = tAvgOf(base), tAvgD = tAvgOf(baseDay);
  const notable = [];
  const rows = [
    ['授乳', 'feeds', v => f1(v) + '回', 1],
    ['母乳', 'breast', v => f1(v) + '回', 1],
    ['ミルク', 'milk', v => f1(v) + '回', 1],
    ['ミルク量', 'ml', v => Math.round(v) + 'ml', 40],
    ['睡眠', 'sleep', v => f1(v / HOUR) + '時間', 1.5 * HOUR],
    ['最長の睡眠', 'longest', v => f1(v / HOUR) + '時間', HOUR],
    ['おしっこ', 'pee', v => f1(v) + '回', 2],
    ['うんち', 'poop', v => f1(v) + '回', 1],
    ['沐浴', 'bath', v => f1(v) + '回', 1],
    ['おしゃぶり', 'paci', v => Math.round(v / MIN) + '分', 30 * MIN]
  ].filter(([, k]) => cur[k] || prev[k] || avg(k) || avgD(k)).map(([label, k, fmt, minDiff]) => {
    const a = avg(k), ad = avgD(k), d = cur[k] - a, dp = prev[k] - ad;
    const sig = (x, base) => Math.abs(x) >= minDiff && Math.abs(x) >= base * 0.3;
    const mark = (x, base) => sig(x, base) ? (x > 0 ? '<em class="up">↑</em>' : '<em class="dn">↓</em>') : '';
    const me = isToday ? '今日' : 'この日', w = x => x > 0 ? '多め' : '少なめ';
    if(sig(d, a) && sig(dp, ad) && (d > 0) === (dp > 0)) notable.push(`${me}も前日も、${label}が<b>${w(d)}</b>`);
    else {
      if(sig(d, a)) notable.push(`${me}は${label}が<b>${w(d)}</b>`);
      if(sig(dp, ad)) notable.push(`前日は${label}が<b>${w(dp)}</b>`);
    }
    return isToday
      ? `<tr><th>${label}</th><td>${fmt(cur[k])}${mark(d, a)}</td><td class="avg">${fmt(a)}</td><td class="sep">${fmt(prev[k])}${mark(dp, ad)}</td><td class="avg">${fmt(ad)}</td></tr>`
      : `<tr><th>${label}</th><td>${fmt(cur[k])}${mark(d, a)}</td><td>${fmt(prev[k])}${mark(dp, ad)}</td><td class="avg">${fmt(a)}</td></tr>`;
  });
  if(cur.temp !== null || prev.temp !== null){
    const tf = v => v === null ? '—' : v.toFixed(1) + '℃';
    rows.push(isToday
      ? `<tr><th>体温（最高）</th><td>${tf(cur.temp)}</td><td class="avg">${tf(tAvg)}</td><td class="sep">${tf(prev.temp)}</td><td class="avg">${tf(tAvgD)}</td></tr>`
      : `<tr><th>体温（最高）</th><td>${tf(cur.temp)}</td><td>${tf(prev.temp)}</td><td class="avg">${tf(tAvg)}</td></tr>`);
    if(cur.temp !== null && cur.temp >= 37.5) notable.push(`${isToday ? '今日' : 'この日'}は体温が${cur.temp.toFixed(1)}℃`);
  }
  // 自力のうんち：何日ぶりか、その間の浣腸
  let poopNote = '';
  const natural = S.events.filter(e => isPoop(e) && !e.enema && e.t >= s && e.t < s + DAY);
  if(natural.length){
    const before = S.events.filter(e => isPoop(e) && !e.enema && e.t < natural[0].t).pop();
    if(before){
      const gapD = Math.round((startOfDay(natural[0].t) - startOfDay(before.t)) / DAY);
      const en = S.events.filter(e => isPoop(e) && e.enema && e.t > before.t && e.t < natural[0].t).length;
      if(gapD >= 2) poopNote = `自力のうんちは<b>${gapD}日ぶり</b>${en ? `（その間に浣腸 ${en}回）` : ''}`;
    } else {
      const en = S.events.filter(e => isPoop(e) && e.enema && e.t < natural[0].t && e.t >= natural[0].t - 30 * DAY).length;
      if(en) poopNote = `読み込んでいる記録の中では、<b>はじめての自力のうんち</b>です（それまでは浣腸 ${en}回）`;
    }
  }
  const memos = [...prev.memos.map(e => ['前日', e]), ...cur.memos.map(e => [isToday ? '今日' : 'この日', e])];
  return `<div class="cmp">
    <div class="lbl">いつもと比べて</div>
    ${poopNote ? `<p class="cmp-poop">💩 ${poopNote}</p>` : ''}
    ${notable.length ? `<ul class="cmp-pts">${notable.slice(0, 10).map(t => `<li>${t}</li>`).join('')}</ul>` : '<p class="note small">いつもと大きく違うところはありませんでした</p>'}
    <table class="cmp-t"><thead>${isToday
      ? `<tr><th></th><th>今日<small>0時〜${hm(Date.now())}</small></th><th>いつも<small>同じ時刻まで</small></th><th class="sep">前日<small>1日</small></th><th>いつも<small>1日</small></th></tr>`
      : `<tr><th></th><th>この日</th><th>前日</th><th>いつも</th></tr>`}</thead><tbody>${rows.join('')}</tbody></table>
    ${memos.length ? `<div class="cmp-memo">${memos.map(([w, e]) => `<div><span>${w} ${hm(e.t)}</span>${esc(e.memo)}</div>`).join('')}</div>` : ''}
    <p class="note small">「いつも」は、その前の7日のうち記録がある${base.length}日の平均。↑↓は3割以上ちがうところ。記録していないこと（おなかのマッサージ、抱っこの時間、部屋の温度など）は比べられません。</p>
  </div>`;
}

/* ---------- 自力のうんち：出る前の24時間は、いつもと何が違ったか ---------- */
function naturalPoopHTML(start, end, dayStarts){
  const poops = S.events.filter(e => isPoop(e) && e.t >= start && e.t < end);
  if(!poops.length) return '';
  const nat = poops.filter(e => !e.enema), en = poops.length - nat.length;
  const head = `<div class="card np"><h3 class="h-ic"><span>${ICON.diaper}</span>自力のうんちの分析（${rangeLabel()}）</h3>
    <p class="np-count">自力 <b>${nat.length}回</b> ・ 浣腸 <b>${en}回</b></p>`;
  if(!nat.length) return head + '<p class="note small">この期間は自力のうんちがありません。自力で出たら、出る前の24時間がいつもとどう違ったかをここに出します。</p></div>';
  // 自力で出る前の24時間
  const W = nat.map(p => dayMetrics(p.t - DAY, DAY));
  // ふだん：期間中の、終わっている日（今日は途中なので除く）の1日
  const today = startOfDay(Date.now());
  const B = dayStarts.filter(d => d < today).map(d => dayMetrics(d, DAY)).filter(m => m.any);
  if(B.length < 3) return head + '<p class="note small">比べるための記録がまだ少ないので、もう少し記録がたまったら分析します。</p></div>';
  const avg = (L, f) => L.reduce((a, m) => a + f(m), 0) / L.length;
  const pct = m => (m.breast + m.milk) ? m.breast / (m.breast + m.milk) * 100 : null;
  const avgPct = L => { const v = L.map(pct).filter(x => x !== null); return v.length ? v.reduce((a, x) => a + x, 0) / v.length : null; };
  const items = [];
  const cmp = (label, w, b, fmt, minAbs, words = ['多め', '少なめ']) => {
    if(w === null || b === null) return;
    const d = w - b;
    if(Math.abs(d) < minAbs || Math.abs(d) < Math.max(b, 0.0001) * 0.2) return;
    items.push({ score: Math.abs(d) / Math.max(b, minAbs), txt: `${label}が<b>${d > 0 ? words[0] : words[1]}</b><small>${fmt(w)}（ふだん ${fmt(b)}）</small>` });
  };
  const pW = avgPct(W), pB = avgPct(B);
  if(pW !== null && pB !== null && Math.abs(pW - pB) >= 10)
    items.push({ score: Math.abs(pW - pB) / 25, txt: `母乳の割合が<b>${pW > pB ? '高め' : '低め'}</b><small>${Math.round(pW)}%（ふだん ${Math.round(pB)}%）</small>` });
  cmp('ミルクの量', avg(W, m => m.ml), avg(B, m => m.ml), v => Math.round(v) + 'ml', 60);
  cmp('授乳の回数', avg(W, m => m.feeds), avg(B, m => m.feeds), v => f1(v) + '回', 1.5);
  cmp('睡眠', avg(W, m => m.sleep), avg(B, m => m.sleep), v => f1(v / HOUR) + '時間', 1.5 * HOUR, ['長め', '短め']);
  cmp('いちばん長い睡眠', avg(W, m => m.longest), avg(B, m => m.longest), v => f1(v / HOUR) + '時間', HOUR, ['長め', '短め']);
  cmp('おしっこ', avg(W, m => m.pee), avg(B, m => m.pee), v => f1(v) + '回', 2);
  cmp('おしゃぶり', avg(W, m => m.paci), avg(B, m => m.paci), v => Math.round(v / MIN) + '分', 30 * MIN, ['長め', '短め']);
  const bathW = W.filter(m => m.bath).length / W.length, bathB = B.filter(m => m.bath).length / B.length;
  if(Math.abs(bathW - bathB) >= 0.3)
    items.push({ score: Math.abs(bathW - bathB) * 2, txt: `沐浴を${bathW > bathB ? '<b>していた</b>' : '<b>していなかった</b>'}${W.length > 1 ? 'ことが多い' : ''}<small>${W.length > 1 ? Math.round(bathW * 100) + '%' : bathW ? 'あり' : 'なし'}（ふだんは ${Math.round(bathB * 100)}%の日に沐浴）</small>` });
  items.sort((a, b) => b.score - a.score);
  // 前回のうんちからの間隔
  const gapOf = p => { const prev = S.events.filter(e => isPoop(e) && e.t < p.t).pop(); return prev ? p.t - prev.t : null; };
  const gaps = nat.map(gapOf).filter(x => x !== null);
  const gapTxt = gaps.length ? `自力で出たのは、前のうんちから${gaps.length > 1 ? '平均 ' : ''}<b>${f1(gaps.reduce((a, x) => a + x, 0) / gaps.length / DAY)}日</b>あいたあと` : '';
  // 出る前24時間のメモ
  const memos = [...new Map(nat.flatMap(p => S.events.filter(e => e.type === 'memo' && e.memo && e.t >= p.t - DAY && e.t < p.t)).map(e => [e.id, e])).values()].slice(-3);
  return head + `
    <div class="lbl">自力で出る前の24時間は、ふだんより…</div>
    ${items.length ? `<ul class="np-list">${items.slice(0, 3).map(x => `<li>${x.txt}</li>`).join('')}</ul>` : '<p class="note small">ふだんと大きな違いは見つかりませんでした。記録していないこと（おなかのマッサージ、腹ばいなど）が関係しているかもしれません。</p>'}
    ${gapTxt ? `<p class="np-gap">${gapTxt}</p>` : ''}
    ${memos.length ? `<div class="np-memo"><span>出る前のメモ</span>${memos.map(e => `<div>${new Date(e.t).getMonth() + 1}/${new Date(e.t).getDate()} ${hm(e.t)} ${esc(e.memo)}</div>`).join('')}</div>` : ''}
    <p class="note small">${nat.length < 3 ? '自力のうんちがまだ少ないので、参考程度に見てね。' : ''}記録から見つけた「違い」で、原因と決まったわけではありません。</p>
  </div>`;
}

/* ---------- 分析 ---------- */
function rangeLabel(){
  if(statMode !== 'month') return `${rangeDays}日間`;
  const [y, m] = statMonth.split('-').map(Number);
  return `${y !== new Date().getFullYear() ? y + '年' : ''}${m}月`;
}
function renderStats(){
  if(statMode === 'month'){
    if(!statMonth) statMonth = monthKey(Date.now());
    if(S.since && monthStart(statMonth) < S.since && !(S.archMonths && S.archMonths.has(statMonth))){
      $('v-stats').innerHTML = `${rangeBarHTML()}<div class="card"><div class="loading" style="padding:30px 0"><span></span><span></span><span></span></div><p class="note center">${rangeLabel()}の記録を読み込んでいます…</p></div>`;
      bindRangeBar();
      const want = statMonth;
      ensureMonth(want).then(() => { if(view === 'stats' && statMode === 'month' && statMonth === want) render(); })
        .catch(e => { console.error(e); toast('読み込めませんでした（通信を確認してね）'); });
      return;
    }
    return withAll(renderStatsInner);
  }
  renderStatsInner();
}
function rangeBarHTML(){
  const cur = monthKey(Date.now());
  return `<div class="range">${[7, 14, 30].map(n => `<button class="${statMode === 'range' && n === rangeDays ? 'on' : ''}" data-range="${n}">${n}日間</button>`).join('')}
      <button class="${statMode === 'month' ? 'on' : ''}" data-range="month">月ごと</button></div>
    ${statMode === 'month' ? `<div class="month-nav">
      <button class="day-nav" id="m_prev" aria-label="前の月">‹</button>
      <b>${statMonth.replace('-', '年').replace(/年0?/, '年')}月</b>
      <button class="day-nav" id="m_next" ${statMonth >= cur ? 'disabled' : ''} aria-label="次の月">›</button>
    </div>` : ''}`;
}
function bindRangeBar(){
  $('v-stats').querySelectorAll('[data-range]').forEach(b => b.onclick = () => {
    if(b.dataset.range === 'month'){ statMode = 'month'; if(!statMonth) statMonth = monthKey(Date.now()); }
    else { statMode = 'range'; rangeDays = +b.dataset.range; }
    render();
  });
  const shift = n => { const d = new Date(monthStart(statMonth)); d.setMonth(d.getMonth() + n); statMonth = monthKey(d.getTime()); render(); };
  if($('m_prev')) $('m_prev').onclick = () => shift(-1);
  if($('m_next') && !$('m_next').disabled) $('m_next').onclick = () => shift(1);
}
function renderStatsInner(){
  const today = startOfDay(Date.now());
  const days = [];
  if(statMode === 'month'){
    const end = Math.min(monthEnd(statMonth), today + DAY);
    for(let t = monthStart(statMonth); t < end; t = addDays(t, 1)) days.push(t);
  } else {
    for(let i = rangeDays - 1; i >= 0; i--){
      const d = new Date(today); d.setDate(d.getDate() - i); days.push(d.getTime());
    }
  }
  const many = days.length > 14;
  const lbl = s => { const d = new Date(s); return many ? String(d.getDate()) : (d.getMonth()+1) + '/' + d.getDate(); };
  const rows = days.map(s => {
    const L = S.events.filter(e => e.t >= s && e.t < s + DAY);
    const feeds = L.filter(e => e.type === 'feed');
    return {
      s, label: lbl(s), L,
      feeds: feedSessions(L).length,
      ml: feeds.filter(e => e.sub === 'ミルク').reduce((a,e) => a + (e.amount || 0), 0),
      nB: feeds.filter(isBreast).length, nM: feeds.filter(isMilk).length,
      sleep: L.filter(e => e.type === 'sleep').reduce((a,e) => a + sleepDur(e), 0) / HOUR,
      paci: L.filter(e => e.type === 'paci').reduce((a,e) => a + ((e.end ?? Date.now()) - e.t), 0) / HOUR,
      diaper: L.filter(e => e.type === 'diaper').length,
      poop: L.filter(isPoop).length
    };
  });

  const start = rows[0].s;
  const rangeEnd = rows[rows.length - 1].s + DAY;
  const n = rows.length;
  const sumOf = k => rows.reduce((a,r) => a + r[k], 0);
  const inRange = S.events.filter(e => e.t >= start && e.t < rangeEnd);
  const gMilk = avgGapOf(inRange.filter(isMilk).map(e => e.t));
  const gBreast = avgGapOf(inRange.filter(isBreast).map(e => e.t));
  const nMilk = inRange.filter(isMilk).length, nBreast = inRange.filter(isBreast).length;
  const gapCard = (gMilk || !gBreast)
    ? `<div class="stat"><div class="k">ミルクの平均間隔</div><div class="v">${gMilk ? durTxt(gMilk.avg) : '—'}</div><div class="d">${gBreast ? '母乳 ' + durTxt(gBreast.avg) : (gMilk ? gMilk.n + 1 + '回のミルクから' : '記録が2回以上で表示')}</div></div>`
    : `<div class="stat"><div class="k">母乳の平均間隔</div><div class="v">${durTxt(gBreast.avg)}</div><div class="d">${gBreast.n + 1}回の母乳から</div></div>`;
  const sleeps = S.events.filter(e => e.type === 'sleep' && e.t >= start && e.t < rangeEnd);
  const longest = sleeps.length ? Math.max(...sleeps.map(sleepDur)) : 0;

  const railHTML = r => `<button class="rail-row day-link" data-day="${r.s}"><span class="d">${r.label}</span><div class="rail">${dayRailInner(r.s)}</div><span class="go">›</span></button>`;

  $('v-stats').innerHTML = `
    ${statMode === 'month' ? '' : adviceHTML()}
    ${rangeBarHTML()}
    ${statMode === 'month' ? '<p class="note small month-note">アドバイスは「7日間・14日間・30日間」の表示で、直近の記録から出しています。</p>' : ''}
    <div class="stats">
      <div class="stat"><div class="k">1日あたりの授乳</div><div class="v">${(sumOf('feeds')/n).toFixed(1)}<small>回</small></div><div class="d">母乳とミルクを続けたら1回</div></div>
      ${gapCard}
      <div class="stat"><div class="k">1日あたりの睡眠</div><div class="v">${durTxt(sumOf('sleep')/n*HOUR)}</div><div class="d">期間の平均</div></div>
      <div class="stat"><div class="k">最長の睡眠</div><div class="v">${longest ? durTxt(longest) : '—'}</div><div class="d">期間中の1回あたり</div></div>
    </div>
    ${barsHTML(ICON.feed, '授乳回数（回/日）', rows, 'feeds', 'var(--feed)', v => v)}
    ${ratioCardHTML(rows)}
    ${milkCompareHTML(rows.map(r => r.s))}
    ${barsHTML(ICON.feed, 'ミルク量（ml/日）', rows, 'ml', 'var(--feed)', v => v)}
    ${barsHTML(ICON.sleep, '睡眠時間（時間/日）', rows, 'sleep', 'var(--sleep)', v => r1(v))}
    ${S.events.some(e => e.type === 'paci') ? barsHTML(ICON.paci, 'おしゃぶりの時間（時間/日）', rows, 'paci', 'var(--paci)', v => r1(v)) : ''}
    ${barsHTML(ICON.diaper, 'おむつ回数（回/日）', rows, 'diaper', 'var(--diaper)', v => v)}
    ${barsHTML(ICON.diaper, 'うんち回数（回/日）', rows, 'poop', 'var(--poop)', v => v)}
    ${stoolColorHTML(start, rangeEnd)}
    ${naturalPoopHTML(start, rangeEnd, rows.map(r => r.s))}
    ${diaperCompareHTML(start, rangeEnd)}
    <div class="card">
      <h3>1日の流れ</h3>
      <p class="note small">日付をタップすると、その日の記録をくわしく見られます</p>
      <div class="rail-row"><span class="d"></span><div class="axis"><span>0時</span><span>6時</span><span>12時</span><span>18時</span><span>24時</span></div><span class="go"></span></div>
      ${[...rows].reverse().map(railHTML).join('')}
      <div class="legend"><span><i style="background:var(--sleep)"></i>睡眠</span><span><i style="background:var(--feed)"></i>ミルク</span><span><i style="background:var(--breast)"></i>母乳</span></div>
    </div>
  `;
  bindRangeBar();
  $('v-stats').querySelectorAll('[data-day]').forEach(b => b.onclick = () => openDay(+b.dataset.day));
}
// ミルクの種類ごとに、その種類をおもに飲んだ日を比べる
function milkCompareHTML(dayStarts){
  const milks = S.events.filter(isMilk);
  if(!milks.some(e => e.formula)) return '';
  const today = startOfDay(Date.now());
  const G = {};
  for(const d of dayStarts){
    const L = milks.filter(e => e.t >= d && e.t < d + DAY);
    if(!L.length) continue;
    const cnt = {};
    L.forEach(e => { const k = e.formula || '未設定'; cnt[k] = (cnt[k] || 0) + 1; });
    const main = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
    const P = S.events.filter(e => isPoop(e) && e.t >= d && e.t < d + DAY);
    const g = G[main] || (G[main] = { days: 0, full: 0, ml: 0, n: 0, feeds: 0, poop: 0, nat: 0, pAll: 0, stool: {} });
    g.days++;
    g.n += L.length; g.feeds += L.reduce((a, e) => a + (e.amount || 0), 0);
    if(d < today){ g.full++; g.ml += L.reduce((a, e) => a + (e.amount || 0), 0); g.poop += P.length; }
    g.pAll += P.length; g.nat += P.filter(e => !e.enema).length;
    P.forEach(e => { if(e.stool) g.stool[e.stool] = (g.stool[e.stool] || 0) + 1; });
  }
  const keys = Object.keys(G).sort((a, b) => (a === '未設定') - (b === '未設定'));
  if(!keys.length) return '';
  const rowsH = keys.map(k => {
    const g = G[k];
    const st = Object.entries(g.stool).sort((a, b) => b[1] - a[1])[0];
    return `<tr><th>${esc(k)}<small>${g.days}日</small></th>
      <td>${g.full ? Math.round(g.ml / g.full) + 'ml' : '—'}</td>
      <td>${g.n ? Math.round(g.feeds / g.n) + 'ml' : '—'}</td>
      <td>${g.full ? f1(g.poop / g.full) + '回' : '—'}</td>
      <td>${g.pAll ? Math.round(g.nat / g.pAll * 100) + '%' : '—'}</td>
      <td>${st ? esc(st[0]) : '—'}</td></tr>`;
  }).join('');
  const named = keys.filter(k => k !== '未設定');
  return `<div class="card"><h3 class="h-ic"><span>${ICON.feed}</span>ミルクの種類で比べる（${rangeLabel()}）</h3>
    <div class="mc-wrap"><table class="cmp-t mc-t"><thead><tr><th></th><th>1日の量</th><th>1回の量</th><th>うんち<small>1日</small></th><th>自力</th><th>うんちの状態</th></tr></thead><tbody>${rowsH}</tbody></table></div>
    <p class="note small">その種類をおもに飲んだ日どうしで比べています（今日は途中なので、1日の量とうんちの回数には入れていません）。${named.length < 2 && !G['未設定'] ? '2種類以上の記録がたまると比べられます。' : ''}${G['未設定'] ? '「未設定」は種類が入っていない日です。ミルクの種類を選ぶ画面から、まとめて種類を付けられます。' : ''}ミルクを変えてからうんちが変わるまでは、数日かかることがあります。</p>
  </div>`;
}
function ratioCardHTML(rows){
  const tb = rows.reduce((a, r) => a + r.nB, 0), tm = rows.reduce((a, r) => a + r.nM, 0);
  if(!tb && !tm) return '';
  const fed = rows.filter(r => r.nB + r.nM);
  const moreB = fed.filter(r => r.nB > r.nM).length, moreM = fed.filter(r => r.nM > r.nB).length, same = fed.length - moreB - moreM;
  // 前半と後半で、母乳の割合がどう変わったか
  let trend = '';
  if(fed.length >= 6){
    const h = Math.floor(fed.length / 2);
    const pct = L => { const b = L.reduce((a, r) => a + r.nB, 0), m = L.reduce((a, r) => a + r.nM, 0); return b + m ? b / (b + m) * 100 : 0; };
    const p1 = pct(fed.slice(0, h)), p2 = pct(fed.slice(h));
    if(Math.abs(p2 - p1) >= 10) trend = `前半 ${Math.round(p1)}% → 後半 ${Math.round(p2)}% と、母乳の割合が<b>${p2 > p1 ? '増えて' : '減って'}</b>います`;
    else trend = `前半 ${Math.round(p1)}% → 後半 ${Math.round(p2)}% と、母乳の割合は大きく変わっていません`;
  }
  const cols = rows.map(r => {
    const n = r.nB + r.nM, pb = n ? r.nB / n * 100 : 0;
    return `<div class="col" data-day="${r.s}">
      <div class="val">${n && rows.length <= 14 ? Math.round(pb) : ''}</div>
      <div class="plot rplot">${n ? `<div class="rs-m" style="height:${100 - pb}%"></div><div class="rs-b" style="height:${pb}%"></div>` : ''}</div>
      <div class="lb">${r.label}</div>
    </div>`;
  }).join('');
  return `<div class="card"><h3 class="h-ic"><span>${ICON.breast}</span>母乳とミルクの割合</h3>
    ${ratioBarHTML(tb, tm, true)}
    <p class="ratio-sum">期間全体で 母乳 ${tb}回 ・ ミルク ${tm}回<br>母乳が多い日 <b>${moreB}日</b> ・ ミルクが多い日 <b>${moreM}日</b>${same ? ` ・ 同じ ${same}日` : ''}</p>
    ${trend ? `<p class="note small">${trend}</p>` : ''}
    <div class="bars rbars">${cols}</div>
    <div class="legend"><span><i style="background:var(--breast)"></i>母乳</span><span><i style="background:var(--feed)"></i>ミルク</span>${rows.length <= 14 ? '<span>上の数字は母乳の割合（%）</span>' : ''}</div>
    <p class="note small">母乳は飲んだ量が分からないので、回数で比べています。日付をタップすると、その日のくわしい記録が見られます。</p>
  </div>`;
}
// おむつ比較（ブランドごと）。気になった点は、そのとき外したおむつ＝使っていたブランドのこととして数える
function diaperCompareHTML(start, end = Infinity){
  const all = S.events.filter(e => e.type === 'diaper' && e.t < end).sort((a, b) => a.t - b.t);
  const inR = all.filter(e => e.t >= start);
  const brands = [...new Set(inR.filter(e => e.brand).map(e => e.brand))];
  const head = `<h3 class="h-ic"><span>${ICON.diaper}</span>おむつ比較（${rangeLabel()}）</h3>`;
  if(!brands.length) return `<div class="card">${head}<p class="note">今日の画面の「使っているおむつを選ぶ」でブランドを選ぶと、おむつの記録に自動でブランドが付いて、ここで比べられます。</p></div>`;
  const nightH = h => h >= 20 || h < 4;
  const st = brands.map(b => {
    const L = inR.filter(e => e.brand === b);
    const poop = L.filter(isPoop);
    const gaps = [];
    let nightLeak = 0;
    for(let i = 1; i < all.length; i++){
      const prev = all[i - 1], cur = all[i];
      if(cur.t < start || cur.brand !== b) continue;
      const gap = cur.t - prev.t;
      if(nightH(new Date(prev.t).getHours()) && gap <= 12 * HOUR && gap >= 20 * MIN){
        gaps.push(gap);
        if(cur.leak) nightLeak++;
      }
    }
    return {
      b, n: L.length,
      leak: L.filter(e => e.leak).length,
      poopN: poop.length, poopLeak: poop.filter(e => e.leak).length,
      sign: L.filter(e => e.signHard).length,
      rash: L.filter(e => e.rash).length,
      nightN: gaps.length, nightLeak,
      nightAvg: gaps.length ? gaps.reduce((a, x) => a + x, 0) / gaps.length : null,
      nightMax: gaps.length ? Math.max(...gaps) : null
    };
  });
  const enough = st.length > 1 && st.every(x => x.n >= 3);
  const pct = (k, n) => n ? Math.round(k / n * 100) : null;
  const rows = [
    ['使った回数', x => `${x.n}回`, null],
    ['漏れた', x => x.n ? `${pct(x.leak, x.n)}%<small>${x.leak}/${x.n}回</small>` : '—', x => x.n ? x.leak / x.n : null, 'min'],
    ['うんちの時の漏れ', x => x.poopN ? `${pct(x.poopLeak, x.poopN)}%<small>${x.poopLeak}/${x.poopN}回</small>` : '—', x => x.poopN ? x.poopLeak / x.poopN : null, 'min'],
    ['サインが分かりにくい', x => x.n ? `${pct(x.sign, x.n)}%<small>${x.sign}/${x.n}回</small>` : '—', x => x.n ? x.sign / x.n : null, 'min'],
    ['かぶれ・赤み', x => `${x.rash}回`, x => x.n ? x.rash / x.n : null, 'min'],
    ['夜のもち（平均）', x => x.nightAvg ? `${durTxt(x.nightAvg)}<small>最長 ${durTxt(x.nightMax)}</small>` : '—', x => x.nightN >= 2 ? x.nightAvg : null, 'max'],
    ['夜の漏れ', x => x.nightN ? `${pct(x.nightLeak, x.nightN)}%<small>${x.nightLeak}/${x.nightN}回</small>` : '—', x => x.nightN >= 2 ? x.nightLeak / x.nightN : null, 'min']
  ];
  const best = (f, dir) => {
    if(!enough || !f) return null;
    const vals = st.map(f);
    if(vals.some(v => v === null)) return null;
    const target = dir === 'max' ? Math.max(...vals) : Math.min(...vals);
    if(vals.every(v => v === target)) return null;   // 差がないときは印を付けない
    return vals.map(v => v === target);
  };
  return `<div class="card">${head}
    <div class="cmp-wrap"><table class="cmp">
      <thead><tr><th></th>${st.map(x => `<th>${esc(x.b)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(([label, show, f, dir]) => {
        const bm = best(f, dir);
        return `<tr><th>${label}</th>${st.map((x, i) => `<td class="${bm && bm[i] ? 'best' : ''}">${show(x)}</td>`).join('')}</tr>`;
      }).join('')}</tbody>
    </table></div>
    <p class="note small">「夜のもち」は、20時〜4時に替えたおむつを次に替えるまでの時間です。${enough ? '緑の欄が、その項目でいちばん良かったブランドです。' : 'それぞれのブランドを3回以上使うと、いちばん良かったものに印が付きます。'}回数が少ないうちは偶然の差のこともあるので、各ブランド2〜3日分くらい使ってから比べるのがおすすめです。</p>
  </div>`;
}

// うんちの色と状態の内訳（選んだ期間）
function stoolColorHTML(start, end = Infinity){
  const poops = S.events.filter(e => isPoop(e) && e.t >= start && e.t < end);
  const withC = poops.filter(e => stoolOf(e.color));
  let body;
  if(!poops.length){
    body = '<p class="note">この期間のうんちの記録はありません。</p>';
  } else if(!withC.length){
    body = '<p class="note">色の記録はまだありません。おむつの記録で「うんち」を選ぶと、色を選べます。</p>';
  } else {
    const cnt = STOOL.map(([n]) => withC.filter(e => Number(e.color) === n).length);
    const max = Math.max(...cnt);
    const top = STOOL[cnt.indexOf(max)];
    const pale = cnt[0] + cnt[1] + cnt[2];
    const rowsH = STOOL.map(([n, c, l], i) => `
      <div class="crow${n <= 3 ? ' pale' : ''}">
        <span class="cn" style="background:${c}">${n}</span>
        <span class="cl">${l}</span>
        <div class="cbar"><i style="width:${cnt[i] / max * 100}%;background:${c}"></i></div>
        <span class="cc">${cnt[i] ? cnt[i] + '回' : '—'}</span>
      </div>`).join('');
    const states = ['かため', 'ふつう', 'やわらかい', '水っぽい'].map(k => [k, poops.filter(e => e.stool === k).length]).filter(x => x[1]);
    body = `
      <p class="ctop">いちばん多いのは <span class="cn sm" style="background:${top[1]}">${top[0]}</span> <b>${top[2]}</b>（${max}回）</p>
      ${pale ? `<div class="stool-warn">1〜3番（白っぽい・うすい黄色）の記録が${pale}回あります。まだ受診していなければ、すぐに小児科を受診してください。</div>` : ''}
      <div class="crows">${rowsH}</div>
      <p class="note small">色を記録したうんち ${withC.length}回${poops.length > withC.length ? ` ・ 色の記録なし ${poops.length - withC.length}回` : ''}</p>
      ${states.length ? `<div class="lbl">うんちの状態</div><div class="chips">${states.map(([k, v]) => `<span class="chip${k === '水っぽい' ? ' chip-w' : ''}">${k} <b>${v}</b></span>`).join('')}</div>` : ''}`;
  }
  const en = poops.filter(e => e.enema).length;
  const howH = en ? `<div class="lbl">出し方</div><div class="chips"><span class="chip">自力 <b>${poops.length - en}</b></span><span class="chip chip-e">浣腸 <b>${en}</b></span></div>` : '';
  return `<div class="card"><h3 class="h-ic"><span>${ICON.diaper}</span>うんちの色（${rangeLabel()}）</h3>${body}${howH}</div>`;
}
function barsHTML(icon, title, rows, key, color, fmt){
  const max = Math.max(1, ...rows.map(r => r[key]));
  return `<div class="card"><h3 class="h-ic"><span>${icon}</span>${title}</h3><div class="bars">${rows.map(r => {
    const v = r[key];
    return `<div class="col" data-day="${r.s}">
      <div class="val">${v ? fmt(v) : ''}</div>
      <div class="plot"><div class="bar" style="height:${v / max * 100}%;background:${color}"></div></div>
      <div class="lb">${r.label}</div>
    </div>`;
  }).join('')}</div></div>`;
}

/* ---------- アドバイス ---------- */
// 一般的な目安と記録を比べて、状態とアドバイスを出す（診断ではない）
//  授乳回数（新生児〜2か月）1日8〜12回 / おしっこ 生後1週ごろから1日6回以上
//  発熱 38℃以上（生後3か月未満は早めの受診）
//  睡眠 National Sleep Foundation: 0〜3か月14〜17時間, 4〜11か月12〜15時間, 1〜2歳11〜14時間, 3〜5歳10〜13時間
function babyAge(){
  if(!S.baby.birth) return null;
  const b = new Date(S.baby.birth + 'T00:00');
  const days = Math.floor((startOfDay(Date.now()) - b.getTime()) / DAY);
  if(isNaN(days) || days < 0) return null;
  const now = new Date();
  let months = (now.getFullYear() - b.getFullYear()) * 12 + now.getMonth() - b.getMonth();
  if(now.getDate() < b.getDate()) months--;
  return { days, months: Math.max(0, months) };
}
const f1 = x => (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
function dayStats(s){
  const L = S.events.filter(e => e.t >= s && e.t < s + DAY);
  const d = L.filter(e => e.type === 'diaper');
  const sl = L.filter(e => e.type === 'sleep');
  return {
    any: L.length > 0,
    feeds: feedSessions(L).length,
    diapers: d.length,
    wet: d.filter(e => e.sub === 'おしっこ' || e.sub === '両方').length,
    sleepN: sl.length,
    sleepH: sl.reduce((a, e) => a + sleepDur(e), 0) / HOUR
  };
}
// ミルクの記録が十分あればミルクの間隔、なければ「1回の授乳」どうしの間隔
function avgFeedGap(from, to, kind){
  const L = S.events.filter(e => e.t >= from && e.t < to);
  const times = kind === 'milk' ? L.filter(isMilk).map(e => e.t) : feedSessions(L).map(x => x.t);
  const g = avgGapOf(times);
  return g && g.n >= 5 ? g.avg : null;
}
function longestSleep(from, to){
  const L = S.events.filter(e => e.type === 'sleep' && e.end && e.t >= from && e.t < to);
  return L.length ? Math.max(...L.map(e => e.end - e.t)) : null;
}
function sleepRange(age){
  if(!age) return null;
  if(age.months < 4) return [14, 17, '0〜3か月'];
  if(age.months < 12) return [12, 15, '4〜11か月'];
  if(age.months < 24) return [11, 14, '1〜2歳'];
  return [10, 13, '3〜5歳'];
}
const avgOf = (arr, k) => arr.reduce((a, x) => a + x[k], 0) / arr.length;

function buildAdvice(){
  const A = [];
  const add = (level, title, text) => A.push({ level, title, text });
  const age = babyAge();
  const now = Date.now();
  const today = startOfDay(now);

  // 体温（直近24時間の最新）
  const temps = S.events.filter(e => e.type === 'temp' && e.t >= now - DAY && typeof e.value === 'number');
  const lt = temps[temps.length - 1];
  if(lt){
    const v = lt.value;
    if(v >= 38 && age && age.days < 90){
      add('alert', `生後3か月未満で${v}℃の熱があります（${hm(lt.t)}）`,
        'この月齢の38℃以上の発熱は、元気そうに見えても早めの受診がすすめられています。夜間・休日でも、かかりつけ医や救急外来に連絡してください。');
    } else if(v >= 38){
      add('warn', `${v}℃の熱があります（${hm(lt.t)}）`,
        '母乳・ミルクが飲めているか、おしっこが出ているか、機嫌はどうかを見てください。ぐったりしている、飲めない、呼吸が苦しそう、けいれんがあるときはすぐ受診を。'
        + (age ? '' : '生後3か月未満なら、元気そうでも早めに受診してください。'));
    } else if(v >= 37.5){
      add('info', `体温が少し高めです（${v}℃・${hm(lt.t)}）`,
        '赤ちゃんはもともと体温が高めで、着せすぎや室温、授乳や泣いた直後でも上がります。服や室温を調整して、30分ほどしてから測り直してみてください。');
    }
  }

  // うんちの色（便色カード1〜3番・直近7日）
  const pale = S.events.filter(e => e.type === 'diaper' && stoolOf(e.color) && Number(e.color) <= 3 && e.t >= now - 7 * DAY);
  if(pale.length){
    const p = pale[pale.length - 1];
    const d = new Date(p.t);
    add('alert', `うんちの色が便色カード${p.color}番に近い記録があります（${d.getMonth() + 1}/${d.getDate()} ${hm(p.t)}）`,
      '白っぽい・うすい黄色のうんちは、胆道閉鎖症など肝臓の病気のサインのことがあります。まだ受診していなければ、すぐに小児科を受診してください。番号を伝え、うんちのついたおむつを持っていくと確認してもらいやすいです。');
  }

  // 浣腸で出すことが続くとき（直近7日で3回以上）
  const enemas = S.events.filter(e => isPoop(e) && e.enema && e.t >= now - 7 * DAY).length;
  if(enemas >= 3) add('info', `浣腸で出すことが続いています（7日間で${enemas}回）`,
    '自力で出にくい日が続くときは、かかりつけの小児科で相談してみてください。お腹がはって苦しそう、吐く、機嫌が悪い、うんちに血が混じるなどのときは早めに受診を。');

  // 水っぽいうんち（24時間で3回以上）
  const watery = S.events.filter(e => e.type === 'diaper' && e.stool === '水っぽい' && e.t >= now - DAY).length;
  if(watery >= 3) add('warn', `水っぽいうんちが続いています（24時間で${watery}回）`,
    '母乳・ミルクが飲めているか、おしっこが出ているかを見てください。おしっこが減る、ぐったりしている、吐く、うんちに血が混じる、熱があるなどのときは早めに小児科へ。');

  // 生後4か月ごろまでは便色チェックのすすめ
  if(age && age.days <= 135){
    const recentPoops = S.events.filter(e => e.type === 'diaper' && (e.sub === 'うんち' || e.sub === '両方') && e.t >= now - 14 * DAY);
    if(recentPoops.length && !recentPoops.some(e => stoolOf(e.color))) add('info', 'うんちの色もチェックしてみましょう',
      '生後4か月ごろまでは、うんちの色を母子手帳の便色カードと見比べておくと安心です（特に生後2週・1か月・1〜4か月ごろ）。おむつの記録で「うんち」を選ぶと、色を選べます。');
  }

  // 直近3日間（今日を除く、記録がある日だけ）
  const ds = [1, 2, 3].map(i => { const d = new Date(today); d.setDate(d.getDate() - i); return d.getTime(); })
    .map(dayStats).filter(x => x.any);

  if(!ds.length){
    add('info', '記録がたまると、アドバイスが表示されます',
      '丸1日分の記録がたまると、授乳・おしっこ・睡眠のようすを目安と比べてお知らせします。');
  }

  // 授乳回数（生後2か月ごろまで）
  const dsF = ds.filter(x => x.feeds > 0);
  const mixNote = S.events.some(isMilk) && S.events.some(isBreast) ? '（母乳とミルクを30分以内に続けてあげたときは1回と数えています）' : '';
  if(dsF.length && age && age.days < 60){
    const a = avgOf(dsF, 'feeds');
    if(a < 7) add('warn', `授乳回数が少なめです（1日平均${f1(a)}回）`,
      '記録漏れがなければ、生後2か月ごろまでは1日8〜12回くらいが目安です。おしっこの回数や体重の増えも合わせて見て、少ない日が続くときは小児科や助産師に相談してください。');
    else if(a < 8) add('info', `授乳回数はやや少なめです（1日平均${f1(a)}回）`,
      '目安は1日8〜12回くらいです。おしっこがしっかり出ていれば、飲めているサインです。' + mixNote);
    else if(a <= 12) add('good', `授乳回数は目安の範囲です（1日平均${f1(a)}回）`,
      '生後2か月ごろまでの目安（1日8〜12回）に入っています。' + mixNote);
    else add('info', `授乳回数が多めです（1日平均${f1(a)}回）`,
      '急によく飲みたがる時期や、1回に飲む量が少ないときは回数が増えることがあります。おしっこが出て機嫌がよければ、心配しすぎなくて大丈夫です。');
  }

  // 授乳間隔の変化（直近7日 と その前の7日）
  let kind = 'milk';
  let g1 = avgFeedGap(today - 6 * DAY, now, kind), g0 = avgFeedGap(today - 13 * DAY, today - 6 * DAY, kind);
  if(!(g1 && g0)){ kind = 'all'; g1 = avgFeedGap(today - 6 * DAY, now, kind); g0 = avgFeedGap(today - 13 * DAY, today - 6 * DAY, kind); }
  const gname = kind === 'milk' ? 'ミルク' : '授乳';
  if(g1 && g0){
    if(g1 - g0 >= 15 * MIN) add('good', `${gname}の間隔がのびてきました（${durTxt(g0)} → ${durTxt(g1)}）`,
      '1回にしっかり飲めるようになってきたサインです。');
    else if(g0 - g1 >= 30 * MIN) add('info', `${gname}の間隔が短くなっています（${durTxt(g0)} → ${durTxt(g1)}）`,
      '急によく飲みたがる時期かもしれません。数日で落ち着くことが多いです。おしっこが減る、機嫌が悪い日が続くときは相談してください。');
  }

  // おしっこ（生後1週〜6か月ごろ）
  const dsD = ds.filter(x => x.diapers > 0);
  if(dsD.length && (!age || (age.days >= 6 && age.months < 6))){
    const w = avgOf(dsD, 'wet');
    if(w < 5) add('warn', `おむつがぬれる回数が少なめです（1日平均${f1(w)}回）`,
      '記録漏れがなければ、母乳・ミルクが足りているかの目安になります。生後1週ごろからは1日6回以上ぬれるのが目安です。おしっこの色が濃い黄色でないか、口の中が乾いていないかも見て、少ない日が続くときや元気がないときは小児科に相談してください。');
    else if(w < 6) add('info', `おしっこはほぼ目安どおりです（1日平均${f1(w)}回）`,
      '目安は1日6回以上です。少ない日が続かないか見ていきましょう。');
    else add('good', `おしっこはしっかり出ています（1日平均${f1(w)}回）`,
      '1日6回以上ぬれていれば、しっかり飲めているサインの一つです。');
  }

  // うんち（3日以上記録がない）
  const diapAll = S.events.filter(e => e.type === 'diaper');
  if(diapAll.length && diapAll[0].t < now - 3 * DAY){
    const poops = diapAll.filter(e => e.sub === 'うんち' || e.sub === '両方');
    const lp = poops[poops.length - 1];
    const d = Math.floor((now - (lp ? lp.t : diapAll[0].t)) / DAY);
    if(d >= 3){
      const young = age && age.days < 30;
      add(young ? 'warn' : 'info', `うんちが${d}日${lp ? '' : '以上'}出ていません`,
        '記録漏れがなければ、' + (young
          ? '生後1か月ごろまでは毎日出ることが多いので、出ない日が続くときは早めに小児科に相談してください。'
          : '数日出ないこともあり、機嫌がよく飲めていれば様子を見てよいことも多いです。')
        + 'お腹がはって苦しそう、吐く、機嫌が悪い、硬くて出にくそうなときは小児科に相談してください。');
    }
  }

  // 睡眠時間
  const dsS = ds.filter(x => x.sleepN > 0);
  const rng = sleepRange(age);
  if(dsS.length && rng){
    const h = avgOf(dsS, 'sleepH');
    const [lo, hi, label] = rng;
    if(h < lo) add('info', `睡眠は目安より短めです（1日平均${f1(h)}時間）`,
      `${label}の目安は1日${lo}〜${hi}時間（お昼寝を含む）です。お昼寝も記録できているか確認してみてください。眠る時間は個人差が大きく、機嫌がよく育っていれば心配いらないことも多いです。寝つきが悪い日が続くなら、夜は部屋を暗く静かにする、寝る前の流れを毎日同じにする、などを試してみてください。`);
    else if(h > hi) add('info', `よく眠っています（1日平均${f1(h)}時間）`,
      `${label}の目安は1日${lo}〜${hi}時間です。よく眠ること自体は多くの場合心配いりませんが、起こしても飲まない、ぐったりしているなどのときは小児科に相談してください。`);
    else add('good', `睡眠時間は目安の範囲です（1日平均${f1(h)}時間）`,
      `${label}の目安（1日${lo}〜${hi}時間）に入っています。`);
  }

  // いちばん長い睡眠ののび
  const l1 = longestSleep(today - 6 * DAY, now), l0 = longestSleep(today - 13 * DAY, today - 6 * DAY);
  if(l1 && l0 && l1 - l0 >= 30 * MIN) add('good', `まとまって眠れるようになってきました（最長 ${durTxt(l0)} → ${durTxt(l1)}）`,
    '眠りのリズムが育ってきているサインです。');

  if(!age) add('info', '生年月日を設定すると、アドバイスが詳しくなります',
    '「設定」で赤ちゃんの生年月日を入れると、月齢に合わせた目安と比べられます。');
  if(!A.length) add('good', '特に気になる点はありません', 'この調子で記録を続けていきましょう。');

  const order = { alert: 0, warn: 1, info: 2, good: 3 };
  return A.sort((a, b) => order[a.level] - order[b.level]);
}

function adviceHTML(){
  const mark = { alert: '!', warn: '!', info: 'i', good: '✓' };
  return `<div class="card advice"><h3>今のようすとアドバイス</h3>
    <p class="note">直近3日間の記録と月齢から見た目安です</p>
    <ul class="adv">${buildAdvice().map(a => `
      <li class="adv-${a.level}"><span class="adv-m">${mark[a.level]}</span>
        <div><b>${esc(a.title)}</b><p>${esc(a.text)}</p></div></li>`).join('')}
    </ul>
    <p class="adv-foot">記録をもとにした一般的な目安で、診断ではありません。いつもと様子が違う、ぐったりしている、飲めないなどのときは、迷わず小児科へ。夜間・休日に迷ったら <a href="tel:%238000">#8000</a>（こども医療でんわ相談）へ。</p>
  </div>`;
}

/* ---------- 設定 ---------- */
function renderSet(){
  const me = S.members[S.user.uid] || {};
  const mem = Object.entries(S.members).map(([id, m]) => `
    <li><span class="av">${m.photo ? `<img src="${esc(m.photo)}" alt="" referrerpolicy="no-referrer">` : esc((m.name || '?').slice(0,1))}</span>
      <span>${esc(m.name || '名前なし')}${id === S.user.uid ? '<small>あなた</small>' : ''}</span></li>`).join('');
  $('v-set').innerHTML = `
    <div class="card"><h3>赤ちゃんの情報</h3>
      <div class="set-row"><label>名前（ニックネームでOK）</label><input id="s_name" value="${esc(S.baby.name)}"></div>
      <div class="set-row"><label>生年月日</label><input id="s_birth" type="date" value="${esc(S.baby.birth || '')}"></div>
      <div class="btns"><button class="primary" id="s_save">保存</button></div>
    </div>
    <div class="card"><h3>家族のメンバー</h3>
      <ul class="members">${mem}</ul>
      <div class="btns"><button class="primary" id="s_invite">家族を招待する</button></div>
    </div>
    <div class="card"><h3>あなたの呼び名</h3>
      <p class="note">記録に「だれが記録したか」として表示されます。</p>
      <div class="set-row"><input id="s_me" value="${esc(me.name || '')}" placeholder="ママ、パパ など"></div>
      <div class="btns"><button class="ghost" id="s_mesave">呼び名を保存</button></div>
    </div>
    <div class="card"><h3>データ</h3>
      <p class="note">記録は期間の制限なく保存されています。手元にも残しておきたいときは、ここから書き出せます。</p>
      <button class="linkbtn" id="s_csv">📊 表として書き出す（CSV）<small>ExcelやGoogleスプレッドシートで開けます。見返す用に</small></button>
      <button class="linkbtn" id="s_export">💾 バックアップを書き出す（JSON）<small>メモ・予定・やることも含めて全部。アプリに読み込み直す用</small></button>
      <button class="linkbtn" id="s_import">📥 バックアップから読み込む</button>
    </div>
    <div class="card"><h3>夜間モード</h3>
      <p class="note">夜はまぶしくない暗い画面になります（この端末だけの設定）。</p>
      <div class="tseg">${[['auto', '自動（19〜6時）'], ['on', 'いつも'], ['off', 'オフ']].map(([v, l]) =>
        `<button data-theme-v="${v}" class="${themePref() === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    </div>
    <div class="card"><h3>アカウント</h3>
      <p class="note">${esc(S.user.email || '')} でログイン中</p>
      <button class="linkbtn" id="s_logout">ログアウト</button>
      <button class="linkbtn warn" id="s_leave">この家族から抜ける</button>
    </div>`;
  $('s_save').onclick = saveBaby;
  $('s_invite').onclick = invite;
  $('s_mesave').onclick = saveMyName;
  $('s_export').onclick = exportData;
  $('s_csv').onclick = exportCSV;
  $('s_import').onclick = () => $('importFile').click();
  $('s_logout').onclick = () => signOut(auth);
  $('s_leave').onclick = leaveFamily;
  $('v-set').querySelectorAll('[data-theme-v]').forEach(b => b.onclick = () => {
    try{ localStorage.setItem(THEME_KEY, b.dataset.themeV); }catch(e){}
    applyTheme();
    renderSet();
  });
}

function saveBaby(){
  const baby = {name: $('s_name').value.trim(), birth: $('s_birth').value};
  updateDoc(doc(fs, 'families', S.familyId), { baby }).catch(e => toast('保存に失敗しました'));
  toast('保存しました ✓');
}
function saveMyName(){
  const name = $('s_me').value.trim();
  if(!name){ toast('呼び名を入れてね'); return; }
  updateDoc(doc(fs, 'families', S.familyId, 'members', S.user.uid), { name }).catch(e => toast('保存に失敗しました'));
  toast('保存しました ✓');
}

async function invite(){
  const btn = $('s_invite');
  btn.disabled = true;
  try{
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const r = crypto.getRandomValues(new Uint8Array(8));
    const code = Array.from(r, x => A[x % A.length]).join('');
    await setDoc(doc(fs, 'invites', code), {
      familyId: S.familyId,
      createdBy: S.user.uid,
      expiresAt: Timestamp.fromMillis(Date.now() + 48 * HOUR),
      createdAt: serverTimestamp()
    });
    const url = location.origin + location.pathname + '?join=' + code;
    openSheet(`
      <h3>家族を招待</h3>
      <p class="note">このリンクかコードを家族に送ってください。相手はGoogleでログインして参加します。<b>48時間</b>有効です。</p>
      <div class="code-box">${code.slice(0,4)} ${code.slice(4)}</div>
      <div class="btns">
        <button class="ghost" id="i_copy">リンクをコピー</button>
        ${navigator.share ? '<button class="primary" id="i_share">送る</button>' : ''}
      </div>
      <div class="btns"><button class="ghost" id="i_close">閉じる</button></div>`);
    $('i_copy').onclick = async () => {
      try{ await navigator.clipboard.writeText(url); toast('コピーしました ✓'); }
      catch(e){ prompt('このリンクをコピーしてね', url); }
    };
    if($('i_share')) $('i_share').onclick = () => navigator.share({ title: '育児ログに招待', text: `育児ログの招待コード: ${code}`, url }).catch(() => {});
    $('i_close').onclick = closeSheet;
  }catch(e){
    console.error(e);
    toast('招待コードを作れませんでした（通信を確認してね）');
  }
  btn.disabled = false;
}

async function leaveFamily(){
  const others = Object.keys(S.members).filter(u => u !== S.user.uid).length;
  const msg = others
    ? 'この家族から抜けますか？記録は残りますが、あなたは見られなくなります。もう一度参加するには招待コードが必要です。'
    : 'あなたが最後のメンバーです。抜けると、この家族の記録には誰もアクセスできなくなります。先にバックアップを書き出してください。本当に抜けますか？';
  if(!confirm(msg)) return;
  try{
    const fid = S.familyId;
    stopListeners();
    await deleteDoc(doc(fs, 'families', fid, 'members', S.user.uid));
    await setDoc(doc(fs, 'users', S.user.uid), { familyId: null });
    S.familyId = null; S.events = []; S.members = {}; S.baby = {name:'', birth:''}; S.milton = null; S.tasks = {}; S.notes = {}; S.todos = {}; S.diaperBrands = null; S.diaperBrand = ''; S.milkBrands = null; S.milkBrand = ''; S.ready = false;
    renderOnboard();
    showScreen('onboard');
    toast('家族から抜けました');
  }catch(e){
    console.error(e);
    toast('うまくいきませんでした');
  }
}

/* ---------- バックアップ ---------- */
const fileDate = () => dateKey(Date.now());
function download(name, text, type){
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
async function allEventsFromServer(){
  const snap = await getDocs(eventsCol());
  return snap.docs.map(d => { const x = d.data(); delete x.updatedAt; return { ...x, id: d.id }; }).sort((a, b) => a.t - b.t);
}
// バックアップ（JSON）：記録に加えて、家族のメモ・予定・やること・ミルトン・おむつのブランドも入れる
async function exportData(){
  try{
    toast('書き出し中…');
    const events = await allEventsFromServer();
    const data = {
      app: 'babylog', version: 2, exportedAt: new Date().toISOString(),
      baby: S.baby, events,
      family: { notes: S.notes || {}, tasks: S.tasks || {}, todos: S.todos || {}, milton: S.milton || null,
                diaperBrands: S.diaperBrands || null, diaperBrand: S.diaperBrand || '',
                milkBrands: S.milkBrands || null, milkBrand: S.milkBrand || '' }
    };
    download(`babylog_${fileDate()}.json`, JSON.stringify(data, null, 2), 'application/json');
    toast(`${events.length}件の記録を書き出しました ✓`);
  }catch(e){
    console.error(e);
    toast('書き出せませんでした');
  }
}
// 表（CSV）：ExcelやGoogleスプレッドシートで開ける形。文字化けしないよう先頭にBOMを付ける
async function exportCSV(){
  try{
    toast('書き出し中…');
    const evs = (await allEventsFromServer()).map(fromStored);
    const ymd = t => { const d = new Date(t); return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`; };
    const endTxt = e => e.end ? (startOfDay(e.end) === startOfDay(e.t) ? hm(e.end) : `${ymd(e.end)} ${hm(e.end)}`) : '';
    const typeTxt = e => e.type === 'feed' ? (e.sub === 'ミルク' ? 'ミルク' : '母乳') : (TYPES[e.type]?.label || e.type);
    const contentTxt = e => {
      if(e.type === 'diaper') return e.sub || '';
      if(e.type === 'feed' && e.sub !== 'ミルク') return e.side || '';
      if((e.type === 'sleep' || e.type === 'paci') && !e.end) return '記録中';
      return '';
    };
    const minutes = e => (e.type === 'sleep' || e.type === 'paci') && e.end ? Math.round((e.end - e.t) / MIN)
      : (e.type === 'feed' && e.sub !== 'ミルク' && e.amount) ? e.amount : '';
    const head = ['日付', '時刻', '種類', '内容', '終了時刻', '時間(分)', 'ミルク量(ml)', 'ミルクの種類', '左(分)', '右(分)', 'うんちの色(便色カード)', 'うんちの状態', '出し方', 'おむつのブランド', '気になったこと', '体温(℃)', 'メモ', '記録した人'];
    const rows = evs.map(e => [
      ymd(e.t), hm(e.t), typeTxt(e), contentTxt(e), endTxt(e), minutes(e),
      e.type === 'feed' && e.sub === 'ミルク' ? (e.amount ?? '') : '',
      e.type === 'feed' && e.sub === 'ミルク' ? (e.formula || '') : '',
      e.lSec ? f1(e.lSec / 60) : '', e.rSec ? f1(e.rSec / 60) : '',
      stoolOf(e.color) ? `${e.color}番（${stoolOf(e.color)[2]}）` : '',
      e.stool || '', isPoop(e) ? (e.enema ? '浣腸' : '自力') : '',
      e.brand || '', DFLAGS.filter(([k]) => e[k]).map(([, l]) => l).join('・'),
      e.type === 'temp' ? (e.value ?? '') : '', e.memo || '', whoName(e.by)
    ]);
    const cell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = '﻿' + [head, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
    download(`babylog_${fileDate()}.csv`, csv, 'text/csv;charset=utf-8');
    toast(`${evs.length}件の記録を書き出しました ✓`);
  }catch(e){
    console.error(e);
    toast('書き出せませんでした');
  }
}

async function writeEvents(events){
  const valid = events.filter(e => e && TYPES[e.type] && typeof e.t === 'number');
  for(let i = 0; i < valid.length; i += 400){
    const b = writeBatch(fs);
    valid.slice(i, i + 400).forEach(e => {
      const data = {};
      for(const [k, v] of Object.entries(e)) if(v !== undefined && k !== 'id' && k !== 'updatedAt') data[k] = v;
      data.by = data.by || S.user.uid;
      data.updatedAt = serverTimestamp();
      b.set(doc(eventsCol(), String(e.id || uid())), toStored(data));
    });
    await b.commit();
  }
  return valid.length;
}

$('importFile').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if(!f) return;
  try{
    const d = JSON.parse(await f.text());
    if(!Array.isArray(d.events)) throw new Error('invalid');
    const fam = d.family && typeof d.family === 'object' ? d.family : null;
    const cnt = k => fam && fam[k] && typeof fam[k] === 'object' ? Object.keys(fam[k]).length : 0;
    const extra = fam ? `\n家族のメモ${cnt('notes')}件・予定${cnt('tasks')}件・やること${cnt('todos')}件も、今ないものだけ追加します。` : '';
    if(!confirm(`${d.events.length}件の記録を家族のノートに追加します。同じ記録は上書きされます。${extra}\nよろしいですか？`)) return;
    toast('読み込み中…');
    const n = await writeEvents(d.events);
    const up = {};
    if(d.baby && !S.baby.name && !S.baby.birth) up.baby = d.baby;
    if(fam){
      for(const k of ['notes', 'tasks', 'todos']){
        const cur = S[k] || {};
        if(fam[k] && typeof fam[k] === 'object') for(const [id, v] of Object.entries(fam[k])) if(!cur[id] && v && typeof v === 'object') up[`${k}.${id}`] = v;
      }
      if(!S.milton && fam.milton && typeof fam.milton.t === 'number') up.milton = fam.milton;
      if(!S.diaperBrands && Array.isArray(fam.diaperBrands)) up.diaperBrands = fam.diaperBrands.filter(x => typeof x === 'string').slice(0, 30);
      if(!S.diaperBrand && typeof fam.diaperBrand === 'string' && fam.diaperBrand) up.diaperBrand = fam.diaperBrand;
      if(!S.milkBrands && Array.isArray(fam.milkBrands)) up.milkBrands = fam.milkBrands.filter(x => typeof x === 'string').slice(0, 30);
      if(!S.milkBrand && typeof fam.milkBrand === 'string' && fam.milkBrand) up.milkBrand = fam.milkBrand;
    }
    if(Object.keys(up).length) await updateDoc(doc(fs, 'families', S.familyId), up);
    if(S.arch){ S.arch = {}; S.archMonths = new Set(); }   // 過去の記録は読み込み直す
    toast(`${n}件 読み込みました ✓`);
  }catch(err){
    console.error(err);
    toast('ファイルの形式が正しくありません');
  }
});

// 以前の「この端末だけ版」のデータが残っていれば取り込みを提案
async function offerLegacyImport(){
  let old;
  try{ old = JSON.parse(localStorage.getItem(LEGACY_KEY)); }catch(e){ return; }
  if(!old || !Array.isArray(old.events) || !old.events.length) return;
  if(!confirm(`この端末に、以前の記録が${old.events.length}件残っています。家族のノートに取り込みますか？`)) return;
  try{
    const n = await writeEvents(old.events);
    if(old.baby && !S.baby.name && !S.baby.birth) await updateDoc(doc(fs, 'families', S.familyId), { baby: old.baby });
    localStorage.removeItem(LEGACY_KEY);
    toast(`${n}件 取り込みました ✓`);
  }catch(e){
    console.error(e);
    toast('取り込みに失敗しました。あとでもう一度開いてね');
  }
}

/* ---------- 共通 ---------- */
let toastTimer;
function toast(msg){
  hideAtoast();
  const t = $('toast');
  t.textContent = plainText(msg);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

setInterval(() => {
  applyTheme();
  if(S.ready && view === 'today' && !$('ov').classList.contains('show')) renderToday();
}, 30000);

if('serviceWorker' in navigator && location.protocol === 'https:'){
  // 新しい版に切り替わったら自動で読み込み直す（入力中は「新しい版」の案内だけ）
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if(!hadController || reloading) return;
    if($('ov').classList.contains('show')){ toast('新しい版があります。閉じて開き直すと反映されます'); return; }
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
    .then(reg => {
      // アプリに戻ってきたときにも更新を確認
      document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') reg.update().catch(() => {}); });
    })
    .catch(() => {});
}
