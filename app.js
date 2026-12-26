// =====================================================================
// 旅行計畫 App
// - 已設定 firebase-config.js → 雲端模式（所有旅伴即時同步）
// - 未設定 → 本機模式（資料只存在這台裝置的瀏覽器）
// =====================================================================
import { firebaseConfig } from "./firebase-config.js";

// 刪除欄位的哨兵值。開頭的空格是刻意的（避免撞到使用者真的輸入 __DELETE__），不要「修正」掉。
const DELETE = " __DELETE__";
const $app = document.getElementById("app");
const $modalRoot = document.getElementById("modal-root");
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
// Trip document ids must be unguessable (2026-11-18): Firestore rules forbid listing the collection,
// so the random id in the link is what keeps other people out. 16 chars x 32 symbols = 80 bits.
const newTripId = () => {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return uid() + "-" + Array.from(bytes, (b) => abc[b % 32]).join("");
};

// ---- Trips this device has opened (cloud mode) ----
// The cloud store can no longer list every trip (rules: `allow list: if false`), so the home page
// shows the trips this device has opened via a link, remembered in localStorage.
const KNOWN_KEY = "tp-known-trips";
const knownListeners = new Set();
function loadKnown() {
  try {
    return JSON.parse(localStorage.getItem(KNOWN_KEY) || "[]");
  } catch {
    return [];
  }
}
function saveKnown(list) {
  localStorage.setItem(KNOWN_KEY, JSON.stringify(list));
  knownListeners.forEach((cb) => cb(list));
}
function rememberTrip(id, doc) {
  const entry = {
    id,
    name: doc.name || "",
    destination: doc.destination || "",
    startDate: doc.startDate || "",
    endDate: doc.endDate || "",
    createdAt: doc.createdAt || 0,
  };
  const list = loadKnown();
  const prev = list.find((t) => t.id === id);
  if (prev && JSON.stringify(prev) === JSON.stringify(entry)) return;
  saveKnown([...list.filter((t) => t.id !== id), entry]);
}
function forgetTrip(id) {
  const list = loadKnown();
  if (list.some((t) => t.id === id)) saveKnown(list.filter((t) => t.id !== id));
}
// Pull trip ids out of pasted text: full links (?trip=ID or #/t/ID/...) or bare ids
function parseTripIds(text) {
  const ids = new Set();
  for (const tok of String(text).split(/\s+/).filter(Boolean)) {
    const m = tok.match(/[?&]trip=([A-Za-z0-9_-]+)/) || tok.match(/#\/t\/([A-Za-z0-9_-]+)/) || tok.match(/^([A-Za-z0-9_-]{8,})$/);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const isConfigured =
  firebaseConfig && firebaseConfig.projectId && firebaseConfig.projectId !== "PASTE_HERE";

// =====================================================================
// 資料層：兩種後端共用同一介面
//   subscribeTrips(cb) / subscribeTrip(id, cb)
//   createTrip(id, doc) / updateTrip(id, patch) / deleteTrip(id)
//   patch 的 key 支援點路徑（"luggage.abc.checked"），值為 DELETE 表示刪除
// =====================================================================
function applyPatch(obj, patch) {
  for (const [path, value] of Object.entries(patch)) {
    const parts = path.split(".");
    let node = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof node[parts[i]] !== "object" || node[parts[i]] === null) node[parts[i]] = {};
      node = node[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (value === DELETE) delete node[last];
    else node[last] = value;
  }
}

function makeLocalStore() {
  const KEY = "travel-planner-data";
  let data;
  try {
    data = JSON.parse(localStorage.getItem(KEY) || "null") || { trips: {} };
  } catch {
    data = { trips: {} };
  }
  const listListeners = new Set();
  const docListeners = new Map(); // tripId -> Set<cb>
  const save = () => localStorage.setItem(KEY, JSON.stringify(data));
  const emitList = () => listListeners.forEach((cb) => cb(tripSummaries()));
  const emitDoc = (id) => (docListeners.get(id) || []).forEach((cb) => cb(data.trips[id] || null));
  const tripSummaries = () =>
    Object.entries(data.trips)
      .map(([id, t]) => ({ id, ...t }))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    try {
      data = JSON.parse(e.newValue || "null") || { trips: {} };
    } catch {
      return;
    }
    emitList();
    for (const id of docListeners.keys()) emitDoc(id);
  });

  return {
    mode: "local",
    subscribeTrips(cb) {
      listListeners.add(cb);
      cb(tripSummaries());
      return () => listListeners.delete(cb);
    },
    subscribeTrip(id, cb) {
      if (!docListeners.has(id)) docListeners.set(id, new Set());
      docListeners.get(id).add(cb);
      cb(data.trips[id] || null);
      return () => docListeners.get(id).delete(cb);
    },
    async createTrip(id, doc) {
      data.trips[id] = doc;
      save();
      emitList();
    },
    async updateTrip(id, patch) {
      if (!data.trips[id]) return;
      applyPatch(data.trips[id], patch);
      save();
      emitList();
      emitDoc(id);
    },
    async deleteTrip(id) {
      delete data.trips[id];
      save();
      emitList();
      emitDoc(id);
    },
  };
}

async function makeFirebaseStore() {
  const [appMod, fsMod, authMod] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js"),
    import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js"),
  ]);
  const app = appMod.initializeApp(firebaseConfig);
  // Persistent IndexedDB cache: trips read once stay readable offline, and offline writes are queued
  let db;
  try {
    db = fsMod.initializeFirestore(app, {
      localCache: fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() }),
    });
  } catch {
    db = fsMod.getFirestore(app);
  }
  let authWarning = "";
  try {
    // An already signed-in anonymous user is reused without network, so this also works offline
    await authMod.signInAnonymously(authMod.getAuth(app));
  } catch (e) {
    if (navigator.onLine && e.code !== "auth/network-request-failed")
      authWarning =
        "Firebase 匿名登入失敗（請到 Firebase 主控台 → Authentication → 啟用「匿名」登入）：" + e.code;
  }
  const toPatch = (patch) => {
    const out = {};
    for (const [k, v] of Object.entries(patch)) out[k] = v === DELETE ? fsMod.deleteField() : v;
    return out;
  };
  return {
    mode: "cloud",
    authWarning,
    // Not a collection query any more (rules forbid `list`): only trips this device has opened
    subscribeTrips(cb) {
      knownListeners.add(cb);
      cb(loadKnown());
      return () => knownListeners.delete(cb);
    },
    subscribeTrip(id, cb) {
      return fsMod.onSnapshot(
        fsMod.doc(db, "trips", id),
        (snap) => {
          if (snap.exists()) rememberTrip(id, snap.data());
          else if (!snap.metadata.fromCache) forgetTrip(id);
          cb(snap.exists() ? snap.data() : null);
        },
        (err) => cb(null, err)
      );
    },
    // One-time read used by "open a trip link" on the home page; returns true if the trip exists
    async addKnownTrip(id) {
      const snap = await fsMod.getDoc(fsMod.doc(db, "trips", id));
      if (!snap.exists()) return false;
      rememberTrip(id, snap.data());
      return true;
    },
    async createTrip(id, docData) {
      await fsMod.setDoc(fsMod.doc(db, "trips", id), docData);
      rememberTrip(id, docData);
    },
    async updateTrip(id, patch) {
      const p = fsMod.updateDoc(fsMod.doc(db, "trips", id), toPatch(patch));
      // The write is applied locally at once, but the promise only settles after the server acks.
      // Offline / dead signal (navigator.onLine can still be true in the mountains) it would hang
      // and modals would never close — so wait at most 2s, then let it sync in the background.
      let waiting = true;
      p.catch((e) => {
        if (!waiting) alert("稍早的修改上傳失敗，請檢查網路後重試：\n" + (e.code || e.message));
      });
      await Promise.race([p, new Promise((r) => setTimeout(r, navigator.onLine ? 2000 : 0))]);
      waiting = false;
    },
    async deleteTrip(id) {
      await fsMod.deleteDoc(fsMod.doc(db, "trips", id));
      forgetTrip(id);
    },
  };
}

// =====================================================================
// 全域狀態
// =====================================================================
let store = null;
let trips = []; // 首頁列表
let trip = null; // 目前旅行的完整資料
let tripUnsub = null;
let currentTripId = null;
let lastError = "";
const offlineSaved = new Set(); // trips whose thumbnails were cached this page load (see saveTripImagesOffline)

// 頁面內暫存（切頁籤不重置資料，只是顯示狀態）
const view = {
  bagPerson: null, // 行李頁看誰的勾選
  bagManage: false, // 行李頁管理模式
  bagTab: null, // 行李頁內切換：lug=行李清單、shop=採購清單、food=吃喝；null＝還沒決定（見 bagTabDefault）
  outlineTab: "plan", // 行程大綱頁內切換：plan=行程、todo=待辦、note=備註、stay=住宿
  todoDoneOpen: false, // 待辦頁「已完成」摺疊區是否展開
  todayScrolled: false, // 旅途中進大綱頁只自動捲到「今天」一次
  mapQuery: null, // 大綱頁目前地圖查詢字
  schedDay: null, // 每日行程頁目前選的天（dayId 或 "all"）
};

const TABS = [
  { key: "flight", icon: "✈️", label: "航班交通" },
  { key: "bag", icon: "🧳", label: "行李清單" },
  { key: "outline", icon: "🗺️", label: "行程大綱" },
  { key: "day", icon: "📅", label: "每日行程" },
  { key: "money", icon: "💰", label: "記帳" },
];

const DEFAULT_LUGGAGE = [
  ["證件", "護照"],
  ["證件", "簽證／入境資料"],
  ["證件", "現金・信用卡"],
  ["電子", "手機充電器"],
  ["電子", "行動電源"],
  ["電子", "轉接頭"],
  ["盥洗", "牙刷牙膏"],
  ["盥洗", "保養品"],
  ["衣物", "換洗衣物"],
  ["藥品", "常備藥"],
];

// =====================================================================
// 路由：#/t/<tripId>/<tab>，其餘 → 首頁
// =====================================================================
function parseRoute() {
  const m = location.hash.match(/^#\/t\/([^/]+)\/?([a-z]*)/);
  if (m) return { tripId: m[1], tab: TABS.some((t) => t.key === m[2]) ? m[2] : "home" }; // "home" = cover page
  return { tripId: null, tab: null };
}
function nav(hash) {
  location.hash = hash;
}

// 分享模式：網址帶 ?trip=<id> 時鎖定單一行程（旅伴看不到其他旅行、沒有返回列表鈕）
// Home-screen app (PWA) launches from the manifest start_url without ?trip=, so remember the locked
// trip on this device; opening the full site in a normal browser tab clears it.
const isStandalone =
  window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;
const lockedTripId = (() => {
  const fromUrl = new URLSearchParams(location.search).get("trip");
  if (fromUrl) {
    localStorage.setItem("tp-locked-trip", fromUrl);
    return fromUrl;
  }
  if (isStandalone) return localStorage.getItem("tp-locked-trip");
  localStorage.removeItem("tp-locked-trip");
  return null;
})();
window.addEventListener("hashchange", onRoute);

// ---- 瀏覽模式／編輯模式 ----
// Default is read-only (no ✏️/🗑️/＋), so family members don't change things by accident.
// Checklists, todos and expenses still work in view mode. Choice is remembered per device.
// Offline always forces view mode.
let editMode = localStorage.getItem("tp-edit") === "1";
let isOnline = navigator.onLine;
const canEdit = () => editMode && isOnline;
function applyEditClass() {
  document.body.classList.toggle("view-mode", !canEdit());
}
function toast(msg) {
  document.querySelector(".toast")?.remove();
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add("hide"), 1600);
  setTimeout(() => t.remove(), 2100);
}
function setOnline(v) {
  if (isOnline === v) return;
  isOnline = v;
  render();
  toast(v ? "📶 已恢復網路" : "📴 目前沒有網路，改為離線瀏覽");
}
window.addEventListener("online", () => setOnline(true));
window.addEventListener("offline", () => setOnline(false));

// 寫入失敗（規則擋下、斷線、登入失敗）時給使用者看得懂的提示，而不是靜默沒反應
window.addEventListener("unhandledrejection", (e) => {
  const msg = (e.reason && (e.reason.code || e.reason.message)) || String(e.reason);
  alert("儲存失敗，請檢查網路或 Firebase 設定：\n" + msg);
});

function onRoute() {
  if (lockedTripId && !parseRoute().tripId) {
    location.hash = "#/t/" + lockedTripId + "/home";
    return; // hashchange 會再進來一次
  }
  const { tripId } = parseRoute();
  if (tripId !== currentTripId) {
    if (tripUnsub) tripUnsub();
    tripUnsub = null;
    trip = null;
    currentTripId = tripId;
    view.bagPerson = null;
    view.bagManage = false;
    view.bagTab = null;
    view.outlineTab = "plan";
    view.todoDoneOpen = false;
    view.todayScrolled = false;
    view.mapQuery = null;
    view.schedDay = null;
    if (tripId) {
      tripUnsub = store.subscribeTrip(tripId, (doc, err) => {
        if (err) lastError = "讀取失敗：" + (err.code || err.message);
        trip = doc;
        render();
      });
    }
  }
  render();
}

// =====================================================================
// 使用者身分（每台裝置記住自己的名字）
// =====================================================================
const userKey = (tripId) => "tp-user-" + tripId;
const getUser = () => localStorage.getItem(userKey(currentTripId)) || "";
const setUser = (name) => localStorage.setItem(userKey(currentTripId), name);

function ensureUser() {
  if (!trip) return true;
  const me = getUser();
  if (me && (trip.members || []).includes(me)) return true;
  openUserPicker();
  return false;
}

function openUserPicker() {
  const members = trip.members || [];
  openModal(`
    <h3>你是誰？</h3>
    <p class="form-hint">選自己的名字，行李勾選和記帳會記在你名下（只需選一次）。</p>
    <div class="check-grid" id="pick-list">
      ${members.map((m) => `<button class="chip" data-name="${esc(m)}">${esc(m)}</button>`).join("")}
    </div>
    <hr class="divider" />
    <div class="field"><label>或加入新旅伴</label>
      <div class="field-row">
        <input id="pick-new" placeholder="輸入名字" />
        <button class="btn secondary" id="pick-add" style="flex:none">加入</button>
      </div>
    </div>
  `, (el) => {
    el.querySelectorAll("#pick-list .chip").forEach((b) =>
      b.addEventListener("click", () => {
        setUser(b.dataset.name);
        closeModal();
        render();
      })
    );
    el.querySelector("#pick-add").addEventListener("click", async () => {
      const name = el.querySelector("#pick-new").value.trim();
      if (!name) return;
      if (!(trip.members || []).includes(name))
        await store.updateTrip(currentTripId, { members: [...(trip.members || []), name] });
      setUser(name);
      closeModal();
      render();
    });
  });
}

// =====================================================================
// Modal 工具
// =====================================================================
function openModal(innerHtml, onMount) {
  $modalRoot.innerHTML = `<div class="modal-mask"><div class="modal">${innerHtml}</div></div>`;
  const mask = $modalRoot.querySelector(".modal-mask");
  mask.addEventListener("click", (e) => {
    if (e.target === mask) closeModal();
  });
  if (onMount) onMount($modalRoot.querySelector(".modal"));
}
function closeModal() {
  $modalRoot.innerHTML = "";
}

// 勾選藥丸群組（記帳分帳、成員選擇用）
function checkPills(name, options, checkedSet) {
  return options
    .map(
      (o) => `<label class="check-pill ${checkedSet.has(o) ? "on" : ""}">
        <input type="checkbox" name="${name}" value="${esc(o)}" ${checkedSet.has(o) ? "checked" : ""}/>${esc(o)}
      </label>`
    )
    .join("");
}
function bindPills(el) {
  el.querySelectorAll(".check-pill input").forEach((i) =>
    i.addEventListener("change", () => i.closest(".check-pill").classList.toggle("on", i.checked))
  );
}

// 24 小時制時間選單（小時 + 每 5 分鐘）
function timeSelects(idPrefix, value) {
  const [h, m] = (value || ":").split(":");
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
  const mins = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));
  if (m && !mins.includes(m)) mins.push(m), mins.sort(); // keep exact train/bus minutes (08:39) when editing
  return `<div class="field-row">
    <select id="${idPrefix}-h"><option value="">-- 時</option>${hours
      .map((x) => `<option ${x === h ? "selected" : ""}>${x}</option>`)
      .join("")}</select>
    <select id="${idPrefix}-m"><option value="">-- 分</option>${mins
      .map((x) => `<option ${x === m ? "selected" : ""}>${x}</option>`)
      .join("")}</select>
  </div>`;
}
function readTime(el, idPrefix) {
  const h = el.querySelector(`#${idPrefix}-h`).value;
  const m = el.querySelector(`#${idPrefix}-m`).value;
  return h === "" ? "" : `${h}:${m || "00"}`;
}

// =====================================================================
// 渲染入口
// =====================================================================
// 依旅行出發月份決定季節主題（3-5 春、6-8 夏＝預設、9-11 秋、12-2 冬）
function seasonOf(t) {
  const m = parseInt((t.startDate || "").slice(5, 7), 10);
  if (!m) return "";
  if (m >= 3 && m <= 5) return "spring";
  if (m >= 6 && m <= 8) return "";
  if (m >= 9 && m <= 11) return "autumn";
  return "winter";
}
function applySeason(t) {
  // trip.theme 可指定固定配色（例：沖繩＝米色＋珊瑚藍綠），沒設才依出發月份自動判斷季節
  const s = t ? t.theme || seasonOf(t) : "";
  if (s) document.body.dataset.season = s;
  else document.body.removeAttribute("data-season");
}

function render() {
  applyEditClass();
  const { tripId, tab } = parseRoute();
  if (!tripId) {
    applySeason(null);
    document.body.dataset.home = "1"; // 首頁專屬文青配色/字體
    renderHome();
    return;
  }
  document.body.removeAttribute("data-home");
  applySeason(trip);
  if (trip === null) {
    $app.innerHTML = `
      ${topbar("旅行計畫", true)}
      <div class="page"><div class="empty">載入中…<br/><br/>如果一直停在這裡，這個連結可能已失效：旅行網址在 2026 年 11 月為了安全全部換新了，請向婷瑋要新的連結，並用瀏覽器（Safari／Chrome）開啟；加到主畫面的捷徑也要用新連結重新加一次。</div></div>`;
    bindTopbar();
    return;
  }
  if (!ensureUser()) {
    // 先渲染底層畫面，modal 蓋在上面
  }
  renderTrip(tab);
}

function topbar(title, backToHome) {
  const me = currentTripId ? getUser() : "";
  return `<header class="topbar">
    ${backToHome && !lockedTripId ? `<button class="icon-btn" id="btn-back" title="回旅行列表">←</button>` : `<span style="font-size:20px">🧳</span>`}
    <h1>${esc(title)}</h1>
    ${
      isOnline
        ? `<button class="modechip${editMode ? " on" : ""}" id="btn-mode" title="${editMode ? "回到瀏覽模式" : "進入編輯模式"}">${editMode ? "✓ 完成" : "✏️ 編輯"}</button>`
        : `<span class="modechip off" title="沒有網路時只能瀏覽">📴 離線</span>`
    }
    ${me ? `<button class="userchip" id="btn-user" title="切換使用者">👤 ${esc(me)}</button>` : ""}
  </header>`;
}
function bindTopbar() {
  const back = document.getElementById("btn-back");
  if (back) back.addEventListener("click", () => nav("#/"));
  document.getElementById("btn-mode")?.addEventListener("click", () => {
    editMode = !editMode;
    localStorage.setItem("tp-edit", editMode ? "1" : "0");
    render();
    toast(editMode ? "✏️ 編輯模式：可以新增、修改、刪除" : "👀 已回到瀏覽模式");
  });
  const u = document.getElementById("btn-user");
  if (u) u.addEventListener("click", openUserPicker);
}

function modeNotice() {
  if (!isOnline && store.mode === "cloud")
    return `<div class="notice">📴 目前沒有網路：顯示這台裝置上次存下的資料。行李／採購／待辦勾選和記帳仍可使用，恢復網路後會自動上傳；其他修改請等有網路再改。</div>`;
  if (lastError)
    return `<div class="notice">⚠️ ${esc(lastError)}</div>`;
  if (store.mode === "local")
    return `<div class="notice">📴 本機模式：資料只存在這台裝置。完成 Firebase 設定後即可與旅伴同步（見 firebase-config.js）。</div>`;
  if (store.authWarning) return `<div class="notice">⚠️ ${esc(store.authWarning)}</div>`;
  return "";
}

// =====================================================================
// 首頁
// =====================================================================
function renderHome() {
  // 排序：未來/進行中在上（出發日最近的最前）；已結束的變淡、移到最下（最近結束的最前）
  const d = new Date();
  const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const endOf = (t) => t.endDate || t.startDate || "";
  const isPast = (t) => endOf(t) && endOf(t) < todayStr;
  const upcoming = trips
    .filter((t) => !isPast(t))
    .sort((a, b) => (a.startDate || "9999-99-99").localeCompare(b.startDate || "9999-99-99"));
  const past = trips.filter(isPast).sort((a, b) => endOf(b).localeCompare(endOf(a)));

  const card = (t, isP) => `<div class="card trip-card${isP ? " past" : ""}" data-id="${esc(t.id)}">
                  <span class="t-emoji">${isP ? "🗓️" : "✈️"}</span>
                  <div class="t-info">
                    <div class="t-name">${esc(t.name)}</div>
                    <div class="t-meta">${esc(t.destination || "")}　${esc(t.startDate || "")}${
                  t.endDate ? " ~ " + esc(t.endDate) : ""
                }</div>
                  </div>
                  <span class="t-arrow">›</span>
                </div>`;

  const cloud = store.mode === "cloud";
  const body =
    trips.length === 0
      ? cloud
        ? `<div class="empty">這台裝置還沒開過任何旅行。<br/>按上面「📎 開啟旅行連結」貼上旅行網址，或按右下角「＋」建立新旅行。</div>`
        : `<div class="empty">還沒有旅行 —— 按右下角「＋」建立第一個！</div>`
      : upcoming.map((t) => card(t, false)).join("") +
        (past.length ? `<div class="past-sep"><span>・已結束・</span></div>` + past.map((t) => card(t, true)).join("") : "");

  $app.innerHTML = `
    ${topbar("婷瑋的出國旅行計畫~", false)}
    <div class="page">
      ${modeNotice()}
      ${cloud ? `<div class="btn-row" style="justify-content:flex-start;margin:0 0 12px"><button class="btn secondary" id="open-link">📎 開啟旅行連結</button></div>` : ""}
      ${body}
    </div>
    <button class="fab" id="fab-new" title="新增旅行">＋</button>`;
  bindTopbar();
  document.querySelectorAll(".trip-card").forEach((c) =>
    c.addEventListener("click", () => nav("#/t/" + c.dataset.id + "/home"))
  );
  document.getElementById("fab-new").addEventListener("click", openNewTripModal);
  document.getElementById("open-link")?.addEventListener("click", openTripLinkModal);
}

// Home page (cloud mode): paste one or more trip links so this device remembers them
function openTripLinkModal() {
  openModal(`
    <h3>開啟旅行連結</h3>
    <div class="field"><label>貼上旅行網址（可以一次貼好幾個，一行一個）</label>
      <textarea id="tl-text" rows="4" placeholder="https://…/travel-planner/?trip=…"></textarea></div>
    <div class="form-hint">為了安全，首頁只會列出這台裝置開過的旅行；別台裝置要再貼一次連結。</div>
    <div class="btn-row">
      <button class="btn secondary" id="tl-cancel">取消</button>
      <button class="btn" id="tl-ok">開啟</button>
    </div>
  `, (el) => {
    el.querySelector("#tl-cancel").addEventListener("click", closeModal);
    el.querySelector("#tl-ok").addEventListener("click", async () => {
      const ids = parseTripIds(el.querySelector("#tl-text").value);
      if (!ids.length) return alert("看不出旅行網址，請整串貼上（含 ?trip= 那段）");
      const found = [];
      for (const id of ids) {
        try {
          if (await store.addKnownTrip(id)) found.push(id);
        } catch (e) {
          /* permission-denied or network: treated as not found */
        }
      }
      closeModal();
      if (!found.length) return alert("找不到這些旅行。連結可能已失效，請向婷瑋要新的連結。");
      if (found.length < ids.length) alert(`有 ${ids.length - found.length} 個連結找不到（可能已失效），其他已加入。`);
      if (found.length === 1) nav("#/t/" + found[0] + "/home");
    });
  });
}

function openNewTripModal() {
  openModal(`
    <h3>新增旅行</h3>
    <div class="field"><label>旅行名稱 *</label><input id="nt-name" placeholder="例：2026 東京自由行" /></div>
    <div class="field"><label>目的地</label><input id="nt-dest" placeholder="例：東京" /></div>
    <div class="field-row">
      <div class="field"><label>出發日</label><input id="nt-start" type="date" /></div>
      <div class="field"><label>回程日</label><input id="nt-end" type="date" /></div>
    </div>
    <div class="field"><label>旅伴（用逗號或頓號分隔）</label><input id="nt-members" placeholder="例：婷瑋、小明" /></div>
    <div class="field"><label>記帳幣別（結算用的本幣）</label><input id="nt-cur" value="NT$" /></div>
    <div class="field-row">
      <div class="field"><label>外幣代號（不用就留空）</label><input id="nt-fx" placeholder="例：EUR" /></div>
      <div class="field"><label>匯率（1 外幣 = ? 本幣）</label><input id="nt-rate" type="number" inputmode="decimal" step="0.0001" min="0" placeholder="例：36" /></div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="nt-cancel">取消</button>
      <button class="btn" id="nt-save">建立</button>
    </div>
  `, (el) => {
    el.querySelector("#nt-cancel").addEventListener("click", closeModal);
    el.querySelector("#nt-save").addEventListener("click", async () => {
      const name = el.querySelector("#nt-name").value.trim();
      if (!name) return alert("請填旅行名稱");
      const members = [...new Set(el.querySelector("#nt-members").value.split(/[,、，\s]+/).map((s) => s.trim()).filter(Boolean))];
      const luggage = {};
      DEFAULT_LUGGAGE.forEach(([cat, item], i) => {
        luggage[uid() + i] = { cat, name: item, note: "", order: i, checked: {} };
      });
      const id = newTripId();
      const fxCode = el.querySelector("#nt-fx").value.trim().toUpperCase();
      const fxRate = parseFloat(el.querySelector("#nt-rate").value);
      await store.createTrip(id, {
        name,
        destination: el.querySelector("#nt-dest").value.trim(),
        startDate: el.querySelector("#nt-start").value,
        endDate: el.querySelector("#nt-end").value,
        currency: el.querySelector("#nt-cur").value.trim() || "NT$",
        ...(fxCode ? { fx: { code: fxCode, rate: fxRate > 0 ? fxRate : 0 } } : {}),
        members: members.length ? members : [],
        pax: {}, // 每位旅客各自的航班與機場交通（key=uid，name 存在值裡）
        luggage,
        shopping: {}, // 採購清單（共用勾選，key=uid）
        stays: {}, // 住宿比較候選（key=uid）
        notes: {}, // 提醒與備註（key=uid）
        food: {}, // 吃喝：市場／特色餐點／酒（key=uid）
        transit: {}, // 各地交通說明（key=uid）
        days: {},
        sched: {},
        exp: {},
        createdAt: Date.now(),
      });
      closeModal();
      nav("#/t/" + id + "/flight");
    });
  });
}

// =====================================================================
// 旅行主畫面（五頁籤）
// =====================================================================
// Trip is happening today? (startDate <= today <= endDate, device local date)
function tripInProgress() {
  const today = isoLocal(new Date());
  return !!trip.startDate && !!trip.endDate && trip.startDate <= today && today <= trip.endDate;
}
// Bag-page sub tab: the choice saved on this device wins; otherwise packing list before/after the trip, shopping during it
function bagTabDefault() {
  const saved = localStorage.getItem("tp-bagtab-" + currentTripId);
  if (["lug", "shop", "food"].includes(saved)) return saved;
  return tripInProgress() ? "shop" : "lug";
}

function renderTrip(tab) {
  if (view.bagTab === null) view.bagTab = bagTabDefault();
  const tabsHtml = [{ key: "home", icon: "🏠", label: "封面" }, ...TABS].map(
    (t) =>
      `<button class="tab ${t.key === tab ? "active" : ""}" data-tab="${t.key}">
        <span class="t-icon">${t.icon}</span>${t.label}
      </button>`
  ).join("");
  let body = "";
  if (tab === "home") body = pageCover();
  else if (tab === "flight") body = pageFlight();
  else if (tab === "bag") body = pageBag();
  else if (tab === "outline") body = pageOutline();
  else if (tab === "day") body = pageDay();
  else if (tab === "money") body = pageMoney();

  $app.innerHTML = `
    ${topbar(trip.name, true)}
    <nav class="tabs">${tabsHtml}</nav>
    <div class="page">${modeNotice()}${body}</div>
    ${fabFor(tab)}`;
  bindTopbar();
  document.querySelectorAll(".tab").forEach((b) =>
    b.addEventListener("click", () => nav(`#/t/${currentTripId}/${b.dataset.tab}`))
  );
  bindTripPage(tab);
  saveTripImagesOffline();
}

function fabFor(tab) {
  const bagLabel = { shop: "新增採購項目", food: "新增吃喝項目" }[view.bagTab] || "新增行李";
  const outlineLabel = { todo: "新增待辦", note: "新增備註", stay: "新增住宿" }[view.outlineTab] || "新增一天";
  const map = { bag: bagLabel, outline: outlineLabel, day: "新增行程", money: "新增一筆帳" };
  if (!map[tab]) return "";
  // Expenses stay addable in view mode (used on the road by everyone)
  return `<button class="fab${tab === "money" ? " keep-view" : ""}" id="fab-add" title="${map[tab]}">＋</button>`;
}

function bindTripPage(tab) {
  const fab = document.getElementById("fab-add");
  if (fab)
    fab.addEventListener("click", () => {
      if (tab === "bag") {
        if (view.bagTab === "shop") openShopItemModal();
        else if (view.bagTab === "food") openFoodModal();
        else openBagItemModal();
      }
      else if (tab === "outline") {
        if (view.outlineTab === "todo") openTodoModal();
        else if (view.outlineTab === "note") openNoteModal();
        else if (view.outlineTab === "stay") openStayModal();
        else openDayModal();
      }
      else if (tab === "day") openSchedModal();
      else if (tab === "money") openExpenseModal();
    });
  if (tab === "home") bindCover();
  else if (tab === "flight") bindFlight();
  else if (tab === "bag") bindBag();
  else if (tab === "outline") bindOutline();
  else if (tab === "day") bindDay();
  else if (tab === "money") bindMoney();
}

// ---------------------------------------------------------------------
// 頁 0：封面（進旅行後第一個畫面：封面照＋「查看今日行程」大按鈕＋今天摘要）
// trip.cover = { img: "img/cover/xxx.jpg" | https URL, credit: "photo credit" }（選填）
// ---------------------------------------------------------------------
function coverState() {
  const days = dayList();
  const today = isoLocal(new Date());
  const todayDay = days.find((d) => dayIsoDate(d) === today);
  let phase = "none"; // none (no dates) | before | during | after
  let daysLeft = 0;
  if (trip.startDate && today < trip.startDate) {
    phase = "before";
    daysLeft = Math.round((new Date(trip.startDate + "T00:00") - new Date(today + "T00:00")) / 864e5);
  } else if (trip.endDate && today > trip.endDate) phase = "after";
  else if (todayDay) phase = "during";
  const focus = todayDay || (phase === "after" ? null : days[0]) || null;
  return { phase, daysLeft, focus };
}

function pageCover() {
  const { phase, daysLeft, focus } = coverState();
  const c = trip.cover || {};
  const rows = focus
    ? schedRows().filter((r) => r.dayId === focus.id && r.status !== "weather backup" && r.act)
    : [];
  const label =
    phase === "during" ? `今天・Day ${focus.n}`
    : phase === "before" ? `還有 ${daysLeft} 天出發${focus ? `・Day ${focus.n} 預覽` : ""}`
    : phase === "after" ? "旅程已結束"
    : focus ? `Day ${focus.n}` : "";
  const cta = phase === "during" ? "查看今日行程" : "查看每日行程";
  const openTodos = todoItems().filter((t) => !t.done).length;
  return `
    <div class="cover-hero${c.img ? " has-img" : ""}">
      ${c.img ? `<img src="${esc(c.img)}" alt="" />` : `<span class="cover-emoji">✈️</span>`}
      <div class="cover-text">
        <div class="cover-dates">${esc(trip.startDate || "")}${trip.endDate ? " ~ " + esc(trip.endDate) : ""}${trip.destination ? "　" + esc(trip.destination) : ""}</div>
        <div class="cover-name">${esc(trip.name)}</div>
      </div>
    </div>
    <button class="cover-cta" id="cover-go"><span>📅</span><span class="cover-cta-label">${cta}</span><span>→</span></button>
    ${
      label || focus
        ? `<div class="card cover-today" id="cover-today">
            <div class="cover-label">${esc(label)}</div>
            ${focus ? `<div class="cover-title">${esc(focus.title || focus.date || "")}</div>` : `<div class="cover-title">行程、清單與記帳都還看得到</div>`}
            ${rows.slice(0, 4).map((r) => `<div class="cover-row"><span class="cover-time">${esc(r.time || "・")}</span><span>${esc(r.act)}</span></div>`).join("")}
            ${rows.length > 4 ? `<div class="cover-more">…還有 ${rows.length - 4} 項，點這裡看全部</div>` : ""}
          </div>`
        : ""
    }
    <div class="cover-quick">
      <button data-cover-go="flight">✈️ 航班</button>
      <button data-cover-go="outline:stay">🏨 住宿</button>
      <button data-cover-go="outline:todo">🔔 待辦${openTodos ? ` <b>${openTodos}</b>` : ""}</button>
      <button data-cover-go="bag">🧳 清單</button>
    </div>
    <div class="cover-foot">
      ${c.credit ? `<span class="cover-credit">封面照片：${esc(c.credit)}</span>` : ""}
      <button class="edit-btn" id="cover-edit">🖼️ 更換封面照片</button>
    </div>`;
}

function bindCover() {
  const { focus } = coverState();
  const goDay = () => {
    if (focus) view.schedDay = focus.id;
    nav(`#/t/${currentTripId}/day`);
  };
  document.getElementById("cover-go").addEventListener("click", goDay);
  document.getElementById("cover-today")?.addEventListener("click", goDay);
  document.querySelectorAll("[data-cover-go]").forEach((b) =>
    b.addEventListener("click", () => {
      const [tab, sub] = b.dataset.coverGo.split(":");
      if (tab === "outline" && sub) view.outlineTab = sub;
      nav(`#/t/${currentTripId}/${tab}`);
    })
  );
  document.getElementById("cover-edit").addEventListener("click", openCoverModal);
}

function openCoverModal() {
  const c = trip.cover || {};
  openModal(`
    <h3>🖼️ 封面照片</h3>
    <div class="field"><label>圖片位置（網站內的路徑或圖片網址）</label><input id="cv-img" value="${esc(c.img || "")}" placeholder="例：img/cover/aso.jpg" /></div>
    <div class="field"><label>照片來源／攝影者（選填）</label><input id="cv-credit" value="${esc(c.credit || "")}" /></div>
    <p class="form-hint">留空＝不放照片，改用這趟旅行的主題色。想換照片可以把圖給 AI，請它放進網站。</p>
    <div class="btn-row">
      <button class="btn secondary" id="cv-cancel">取消</button>
      <button class="btn" id="cv-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#cv-cancel").addEventListener("click", closeModal);
    el.querySelector("#cv-save").addEventListener("click", async () => {
      const img = el.querySelector("#cv-img").value.trim();
      await store.updateTrip(currentTripId, {
        cover: img ? { img, credit: el.querySelector("#cv-credit").value.trim() } : DELETE,
      });
      closeModal();
    });
  });
}

// ---------------------------------------------------------------------
// 頁 1：航班交通
// ---------------------------------------------------------------------
function flightSeg(seg, fallback) {
  const s = seg || {};
  if (!s.no && !s.from && !s.to)
    return `<div class="empty" style="padding:12px">${fallback}</div>`;
  return `<div class="flight-seg">
    <div class="f-col">
      <div class="f-air">${esc(s.from || "—")}</div>
      <div class="f-term">${s.fromT ? "第 " + esc(s.fromT) + " 航廈" : ""}</div>
      <div class="f-time">${esc(s.dep || "")}</div>
    </div>
    <div class="f-mid"><div class="f-no">${esc(s.no || "")}</div>✈ ──────</div>
    <div class="f-col">
      <div class="f-air">${esc(s.to || "—")}</div>
      <div class="f-term">${s.toT ? "第 " + esc(s.toT) + " 航廈" : ""}</div>
      <div class="f-time">${esc(s.arr || "")}</div>
    </div>
  </div>`;
}

// 找某成員的航班區塊（pax key=uid，name 存在值裡，不拿名字當 key）
function paxEntryOf(name) {
  return Object.entries(trip.pax || {}).find(([, p]) => p && p.name === name) || null;
}
// 某人的額外航段（依 order 排）
function legsOf(pax) {
  return Object.entries((pax && pax.legs) || {})
    .map(([id, l]) => ({ id, ...l }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// 單一旅客的航班卡（去程／回程／額外航段／機場交通／貴賓室）
function paxCard(name, pax, isMe) {
  const f = pax || {};
  const legHtml = legsOf(pax)
    .map((l) => `<h3 class="flight-sub">🔀 ${esc(l.label || "額外航段")}</h3>${flightSeg(l, "—")}`)
    .join("");
  return `
    <div class="card${isMe ? " me-card" : ""}">
      <div class="card-head">
        <h2>👤 ${esc(name)}${isMe ? "（我）" : ""} 的航班</h2>
        <button class="edit-btn" data-pax="${esc(name)}">編輯</button>
      </div>
      <h3 class="flight-sub">🛫 去程</h3>
      ${flightSeg(f.ob, "尚未填寫去程航班")}
      <h3 class="flight-sub">🛬 回程</h3>
      ${flightSeg(f.ib, "尚未填寫回程航班")}
      ${legHtml}
      <h3 class="flight-sub">🚌 機場交通</h3>
      <dl class="kv">
        <dt>去程</dt><dd style="white-space:pre-wrap">${esc(f.goTrans || "—")}</dd>
        <dt>回程</dt><dd style="white-space:pre-wrap">${esc(f.backTrans || "—")}</dd>
      </dl>
      <h3 class="flight-sub">🛋️ 貴賓室</h3>
      <div style="font-size:14px; white-space:pre-wrap">${
        f.lounge ? `<span class="badge">使用</span>　${esc(f.lounge)}` : "不使用／未填寫"
      }</div>
    </div>`;
}

function pageFlight() {
  const me = getUser();
  const members = trip.members || [];
  const cards = members
    .map((name) => paxCard(name, paxEntryOf(name)?.[1] || null, name === me))
    .join("");
  return `
    <div class="card">
      <div class="card-head"><h2>ℹ️ 旅行資訊</h2>
        <button class="edit-btn keep-view" id="share-trip">🔗 分享給旅伴</button>
        <button class="edit-btn" id="edit-info">編輯</button>
      </div>
      <dl class="kv">
        <dt>目的地</dt><dd>${esc(trip.destination || "—")}</dd>
        <dt>日期</dt><dd>${esc(trip.startDate || "—")}${trip.endDate ? " ~ " + esc(trip.endDate) : ""}</dd>
        <dt>旅伴</dt><dd>${members.map((m) => esc(m)).join("、") || "—"}</dd>
        <dt>記帳幣別</dt><dd>${esc(trip.currency || "NT$")}</dd>
      </dl>
      <p class="form-hint">每個人各自填自己的航班與機場交通，互不覆蓋。按自己那張卡的「編輯」。</p>
      ${transitItems().length ? "" : `<button class="edit-btn" id="transit-add">🚌 加各地交通說明</button>`}
    </div>
    ${cards || `<div class="empty">還沒有旅伴。按上面「編輯」加入旅伴後，再各自填航班。</div>`}
    ${transitCard()}`;
}

// ---- 各地交通（trip.transit = {<uid>: {title, card, modes, tip, order}}）----
function transitItems() {
  return Object.entries(trip.transit || {})
    .map(([id, t]) => ({ id, ...t }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
function transitCard() {
  const items = transitItems();
  if (!items.length) return "";
  return `<div class="card">
    <div class="card-head"><h2>🚌 各地交通</h2><button class="edit-btn" id="transit-add">＋ 新增</button></div>
    ${items.map((t) => `<div class="transit-item">
      <div class="transit-title">${esc(t.title || "")}<button class="mini-btn" data-edittransit="${t.id}">✏️</button></div>
      <dl class="kv">
        ${t.card ? `<dt>卡</dt><dd>${esc(t.card)}</dd>` : ""}
        ${t.modes ? `<dt>工具</dt><dd>${esc(t.modes)}</dd>` : ""}
      </dl>
      ${t.tip ? `<div class="transit-tip">⚠️ ${esc(t.tip)}</div>` : ""}
    </div>`).join("")}
  </div>`;
}
function openTransitModal(editId) {
  const t = editId ? (trip.transit || {})[editId] : null;
  const nextOrder = Math.max(0, ...transitItems().map((x) => x.order ?? 0)) + 1;
  openModal(`
    <h3>${t ? "編輯交通說明" : "新增交通說明"}</h3>
    <div class="field"><label>地區 *</label><input id="tr-title" value="${esc(t ? t.title || "" : "")}" placeholder="例：🇳🇱 荷蘭" /></div>
    <div class="field"><label>用什麼卡／怎麼付</label><input id="tr-card" value="${esc(t ? t.card || "" : "")}" placeholder="例：OVpay：信用卡感應，進出站都要刷" /></div>
    <div class="field"><label>主要交通工具</label><input id="tr-modes" value="${esc(t ? t.modes || "" : "")}" placeholder="例：NS 火車｜電車｜公車" /></div>
    <div class="field"><label>注意事項（一句）</label><input id="tr-tip" value="${esc(t ? t.tip || "" : "")}" placeholder="例：一人一張卡，不能兩人刷同一張" /></div>
    <div class="btn-row">
      ${t ? `<button class="btn danger" id="tr-del">刪除</button>` : ""}
      <button class="btn secondary" id="tr-cancel">取消</button>
      <button class="btn" id="tr-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#tr-cancel").addEventListener("click", closeModal);
    el.querySelector("#tr-del")?.addEventListener("click", async () => {
      if (!confirm(`刪除「${t.title}」？`)) return;
      await store.updateTrip(currentTripId, { [`transit.${editId}`]: DELETE });
      closeModal();
    });
    el.querySelector("#tr-save").addEventListener("click", async () => {
      const title = el.querySelector("#tr-title").value.trim();
      if (!title) return alert("請填地區");
      await store.updateTrip(currentTripId, {
        [`transit.${editId || uid()}`]: {
          title,
          card: el.querySelector("#tr-card").value.trim(),
          modes: el.querySelector("#tr-modes").value.trim(),
          tip: el.querySelector("#tr-tip").value.trim(),
          order: t ? t.order ?? 0 : nextOrder,
        },
      });
      closeModal();
    });
  });
}

function bindFlight() {
  document.getElementById("edit-info").addEventListener("click", openTripInfoModal);
  document.getElementById("transit-add")?.addEventListener("click", () => openTransitModal());
  document.querySelectorAll("[data-edittransit]").forEach((b) =>
    b.addEventListener("click", () => openTransitModal(b.dataset.edittransit))
  );
  document.querySelectorAll("[data-pax]").forEach((b) =>
    b.addEventListener("click", () => openPaxModal(b.dataset.pax))
  );
  document.getElementById("share-trip").addEventListener("click", async () => {
    // 專屬連結：旅伴打開只看到這一個行程
    const url = location.origin + location.pathname + "?trip=" + currentTripId + "#/t/" + currentTripId + "/home";
    if (navigator.share) {
      try { await navigator.share({ title: trip.name, url }); return; } catch { /* 使用者取消分享，改走複製 */ }
    }
    try {
      await navigator.clipboard.writeText(url);
      alert("已複製專屬連結！傳給旅伴即可，他們只會看到這個行程：\n" + url);
    } catch {
      prompt("複製這個連結傳給旅伴（只會看到這個行程）：", url);
    }
  });
}

function openTripInfoModal() {
  openModal(`
    <h3>編輯旅行資訊</h3>
    <div class="field"><label>旅行名稱</label><input id="ti-name" value="${esc(trip.name)}" /></div>
    <div class="field"><label>目的地</label><input id="ti-dest" value="${esc(trip.destination || "")}" /></div>
    <div class="field-row">
      <div class="field"><label>出發日</label><input id="ti-start" type="date" value="${esc(trip.startDate || "")}" /></div>
      <div class="field"><label>回程日</label><input id="ti-end" type="date" value="${esc(trip.endDate || "")}" /></div>
    </div>
    <div class="field"><label>旅伴（用逗號或頓號分隔）</label><input id="ti-members" value="${esc((trip.members || []).join("、"))}" /></div>
    <p class="form-hint">⚠️ 改名字會讓舊名字的勾選與帳目對不上，旅行中途盡量不要改名。</p>
    <div class="field"><label>記帳幣別（結算用的本幣）</label><input id="ti-cur" value="${esc(trip.currency || "NT$")}" /></div>
    <div class="field-row">
      <div class="field"><label>外幣代號（不用就留空）</label><input id="ti-fx" value="${esc((trip.fx || {}).code || "")}" placeholder="例：EUR" /></div>
      <div class="field"><label>匯率（1 外幣 = ? 本幣）</label><input id="ti-rate" type="number" inputmode="decimal" step="0.0001" min="0" value="${(trip.fx || {}).rate || ""}" placeholder="例：36" /></div>
    </div>
    <p class="form-hint">設了外幣後，記帳時每筆可選用外幣或本幣輸入，總結一律換算成本幣。改匯率會即時重算所有帳。</p>
    <div class="btn-row">
      <button class="btn danger" id="ti-del">刪除旅行</button>
      <button class="btn secondary" id="ti-cancel">取消</button>
      <button class="btn" id="ti-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#ti-cancel").addEventListener("click", closeModal);
    el.querySelector("#ti-del").addEventListener("click", async () => {
      if (!confirm(`確定要刪除「${trip.name}」？所有行程、行李、帳目都會消失，無法復原。`)) return;
      await store.deleteTrip(currentTripId);
      closeModal();
      nav("#/");
    });
    el.querySelector("#ti-save").addEventListener("click", async () => {
      const members = [...new Set(el.querySelector("#ti-members").value.split(/[,、，\s]+/).map((s) => s.trim()).filter(Boolean))];
      const fxCode = el.querySelector("#ti-fx").value.trim().toUpperCase();
      const fxRate = parseFloat(el.querySelector("#ti-rate").value);
      await store.updateTrip(currentTripId, {
        name: el.querySelector("#ti-name").value.trim() || trip.name,
        destination: el.querySelector("#ti-dest").value.trim(),
        startDate: el.querySelector("#ti-start").value,
        endDate: el.querySelector("#ti-end").value,
        members,
        currency: el.querySelector("#ti-cur").value.trim() || "NT$",
        fx: fxCode ? { code: fxCode, rate: fxRate > 0 ? fxRate : 0 } : DELETE,
      });
      closeModal();
    });
  });
}

function segFields(p, s) {
  s = s || {};
  return `
    <div class="field"><label>航班編號</label><input id="${p}-no" value="${esc(s.no || "")}" placeholder="例：JX800" /></div>
    <div class="field-row">
      <div class="field"><label>出發機場</label><input id="${p}-from" value="${esc(s.from || "")}" placeholder="例：TPE 桃園" /></div>
      <div class="field"><label>航廈</label><input id="${p}-fromT" value="${esc(s.fromT || "")}" placeholder="例：1" /></div>
    </div>
    <div class="field"><label>出發時間</label><input id="${p}-dep" value="${esc(s.dep || "")}" placeholder="例：7/20 09:30" /></div>
    <div class="field-row">
      <div class="field"><label>抵達機場</label><input id="${p}-to" value="${esc(s.to || "")}" placeholder="例：NRT 成田" /></div>
      <div class="field"><label>航廈</label><input id="${p}-toT" value="${esc(s.toT || "")}" placeholder="例：2" /></div>
    </div>
    <div class="field"><label>抵達時間</label><input id="${p}-arr" value="${esc(s.arr || "")}" placeholder="例：7/20 13:40" /></div>`;
}
function readSeg(el, p) {
  const g = (k) => el.querySelector(`#${p}-${k}`).value.trim();
  return { no: g("no"), from: g("from"), fromT: g("fromT"), dep: g("dep"), to: g("to"), toT: g("toT"), arr: g("arr") };
}

function openPaxModal(name) {
  const entry = paxEntryOf(name);          // [uid, pax] 或 null
  const paxUid = entry ? entry[0] : uid(); // 沒有就開新的（uid 開頭是字母，可當 field path）
  const f = entry ? entry[1] : {};
  openModal(`
    <h3>編輯 ${esc(name)} 的航班與交通</h3>
    <h3 style="font-size:14px;color:var(--brand)">🛫 去程</h3>
    ${segFields("ob", f.ob)}
    <hr class="divider" />
    <h3 style="font-size:14px;color:var(--brand)">🛬 回程</h3>
    ${segFields("ib", f.ib)}
    <hr class="divider" />
    <div class="card-head" style="margin:0">
      <h3 style="font-size:14px;color:var(--brand);flex:1">🔀 額外航段（沒有就留空）</h3>
      <button class="btn secondary" id="pax-addleg" style="flex:none">＋ 新增航段</button>
    </div>
    <div id="pax-legs"></div>
    <hr class="divider" />
    <div class="field"><label>去程機場交通（怎麼去機場）</label><textarea id="fl-go" rows="2" placeholder="例：搭機捷 07:00 從台北車站出發">${esc(f.goTrans || "")}</textarea></div>
    <div class="field"><label>回程機場交通（落地後怎麼走）</label><textarea id="fl-back" rows="2" placeholder="例：Skyliner 到上野">${esc(f.backTrans || "")}</textarea></div>
    <div class="field"><label>貴賓室（不使用就留空）</label><input id="fl-lounge" value="${esc(f.lounge || "")}" placeholder="例：環亞貴賓室 T1，龍騰卡" /></div>
    <div class="btn-row">
      <button class="btn secondary" id="fl-cancel">取消</button>
      <button class="btn" id="fl-save">儲存</button>
    </div>
  `, (el) => {
    const legsBox = el.querySelector("#pax-legs");
    let legSeq = 0;
    function addLeg(l) {
      l = l || {};
      const lid = "leg" + legSeq++;
      const div = document.createElement("div");
      div.className = "leg-block";
      div.dataset.lid = lid;
      div.innerHTML = `
        <div class="card-head" style="margin:0">
          <label style="flex:1;font-weight:600;font-size:13px">額外航段</label>
          <button type="button" class="mini-btn danger" data-rmleg>🗑️ 移除</button>
        </div>
        <div class="field"><label>標籤</label><input id="${lid}-label" value="${esc(l.label || "")}" placeholder="例：DUB→AMS 10/1" /></div>
        ${segFields(lid, l)}
        <hr class="divider" />`;
      legsBox.appendChild(div);
      div.querySelector("[data-rmleg]").addEventListener("click", () => div.remove());
    }
    legsOf(f).forEach(addLeg);
    el.querySelector("#pax-addleg").addEventListener("click", (e) => { e.preventDefault(); addLeg(); });

    el.querySelector("#fl-cancel").addEventListener("click", closeModal);
    el.querySelector("#fl-save").addEventListener("click", async () => {
      const legsObj = {};
      let order = 0;
      legsBox.querySelectorAll(".leg-block").forEach((div) => {
        const lid = div.dataset.lid;
        const label = div.querySelector(`#${lid}-label`).value.trim();
        const seg = readSeg(div, lid);
        if (!label && !seg.no && !seg.from && !seg.to) return; // 整段空白就略過
        legsObj[uid()] = { label, ...seg, order: order++ };
      });
      await store.updateTrip(currentTripId, {
        [`pax.${paxUid}`]: {
          name,
          order: f.order ?? (trip.members || []).indexOf(name),
          ob: readSeg(el, "ob"),
          ib: readSeg(el, "ib"),
          legs: legsObj,
          goTrans: el.querySelector("#fl-go").value.trim(),
          backTrans: el.querySelector("#fl-back").value.trim(),
          lounge: el.querySelector("#fl-lounge").value.trim(),
        },
      });
      closeModal();
    });
  });
}

// ---------------------------------------------------------------------
// 頁 2：行李清單
// ---------------------------------------------------------------------
const CAT_ORDER = ["證件", "衣物", "電子", "盥洗", "藥品", "其他"];

function bagItems() {
  return Object.entries(trip.luggage || {})
    .map(([id, it]) => ({ id, ...it }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function shopItems() {
  return Object.entries(trip.shopping || {})
    .map(([id, it]) => ({ id, ...it }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// 行李頁頂部的「行李｜採購｜吃喝」切換鈕
function bagTabSwitch() {
  const tabs = [["lug", "🧳 行李清單"], ["shop", "🛒 採購清單"], ["food", "🍴 吃喝"]];
  return `<div class="chips" style="margin-bottom:10px">${tabs
    .map(([k, label]) => `<button class="chip ${view.bagTab === k ? "active" : ""}" data-bagtab="${k}">${label}</button>`)
    .join("")}</div>`;
}

// 小圖：img 是 repo 內的相對路徑（例 img/food/coddle.jpg），點了開大圖；沒圖用 emoji 佔位
function thumb(img, fallback) {
  return img
    ? `<a class="thumb" href="${esc(img)}" target="_blank" rel="noopener"><img src="${esc(img)}" alt="" loading="lazy" /></a>`
    : `<span class="thumb thumb-empty">${fallback}</span>`;
}
function placeLink(place) {
  return place
    ? `<a class="shop-link" href="${gmapUrl(place)}" target="_blank" rel="noopener" title="${esc(place)}">📍 地圖</a>`
    : "";
}
// 帶回台灣的額度（trip.carry = {<key>: {label, max}}；採購項目用 carry:<key> 標記）
function carryKinds() {
  return Object.entries(trip.carry || {}).map(([key, c]) => ({ key, ...c }));
}

function shopRow(it) {
  const carry = (trip.carry || {})[it.carry];
  return `<div class="lug-item ${it.done ? "checked" : ""}">
    <input type="checkbox" data-shopid="${it.id}" ${it.done ? "checked" : ""} />
    ${it.img ? thumb(it.img, "") : ""}
    <div class="l-name">${esc(it.name)}${carry ? ` <span class="carry-tag">${esc(carry.label)}</span>` : ""}${it.note ? `<div class="l-note">${esc(it.note)}</div>` : ""}</div>
    ${placeLink(it.place)}
    ${it.link ? `<a class="shop-link" href="${esc(it.link)}" target="_blank" rel="noopener">🔗 參考</a>` : ""}
    ${
      view.bagManage
        ? `<button class="mini-btn" data-shopedit="${it.id}">✏️</button><button class="mini-btn danger" data-shopdel="${it.id}">🗑️</button>`
        : ""
    }
  </div>`;
}

// 採購清單（清單與勾選都全員共用；勾掉＝買到了）
// 依 cat 分組＝同一家店的東西放一起。cat 慣例寫成「店名｜第幾天時間｜地址」，
// 渲染時用第一個「｜」拆成標題＋灰字副標；資料仍只是一個字串，使用者可自由改。
function pageShop() {
  const items = shopItems();
  const done = items.filter((it) => it.done).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;

  // items 已依 order 排序 → 用「第一次出現」決定分類順序，剛好等同行程先後
  const cats = [];
  items.forEach((it) => {
    const c = it.cat || "其他";
    if (!cats.includes(c)) cats.push(c);
  });

  const groups = cats
    .map((cat) => {
      const list = items.filter((it) => (it.cat || "其他") === cat);
      const parts = cat.split("｜");
      const sub = parts.slice(1).join("｜");
      return `<div class="card">
        <div class="card-head">
          <h2>${esc(parts[0])}${sub ? `<div class="shop-cat-sub">${esc(sub)}</div>` : ""}</h2>
          <span class="sub">${list.filter((i) => i.done).length}/${list.length}</span>
        </div>
        ${list.map(shopRow).join("")}
      </div>`;
    })
    .join("");

  return `
    ${bagTabSwitch()}
    <div class="card">
      <div class="card-head"><h2>採購進度</h2>
        <button class="edit-btn" id="bag-manage">${view.bagManage ? "完成管理" : "管理清單"}</button>
      </div>
      <div class="progress-wrap">
        <div class="progress-bar"><div style="width:${pct}%"></div></div>
        <div class="progress-text">買到 ${done}/${items.length}（${pct}%）</div>
      </div>
      ${carryKinds().length ? `<div class="carry-quota">🧳 帶回台灣：${carryKinds()
        .map((c) => {
          const n = items.filter((i) => i.carry === c.key && i.done).length;
          return `<span class="${n > c.max ? "over" : ""}">${esc(c.label)} ${n}/${c.max}</span>`;
        })
        .join("・")}</div>` : ""}
    </div>
    ${items.length ? groups : `<div class="empty">還沒有採購項目，按「＋」新增（例：辣炒年糕泡麵 媽要兩包）</div>`}`;
}

// ---- 吃喝（trip.food = {<uid>: {city, kind, name, desc, img, place, dayId, done, order}}）----
// city 慣例同採購分類「城市｜日期」；dayId 有填的會在行程大綱那天列出關鍵字
const FOOD_KINDS = [
  ["market", "🥬", "MARKET"],
  ["food", "🍴", "LOCAL FOOD"],
  ["cafe", "☕", "CAFE・甜點"],
  ["drink", "🍺", "LOCAL DRINK"],
];
const FOOD_ICON = Object.fromEntries(FOOD_KINDS.map(([k, icon]) => [k, icon]));

function foodItems() {
  return Object.entries(trip.food || {})
    .map(([id, it]) => ({ id, ...it }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function foodRow(it) {
  return `<div class="lug-item ${it.done ? "checked" : ""}">
    <input type="checkbox" data-foodid="${it.id}" ${it.done ? "checked" : ""} />
    ${thumb(it.img, FOOD_ICON[it.kind] || "🍴")}
    <div class="l-name">${esc(it.name)}${it.desc ? `<div class="l-note">${esc(it.desc)}</div>` : ""}</div>
    ${placeLink(it.place)}
    ${it.link ? `<a class="shop-link" href="${esc(it.link)}" target="_blank" rel="noopener">🔗 貼文</a>` : ""}
    ${
      view.bagManage
        ? `<button class="mini-btn" data-foodedit="${it.id}">✏️</button><button class="mini-btn danger" data-fooddel="${it.id}">🗑️</button>`
        : ""
    }
  </div>`;
}

function pageFood() {
  const items = foodItems();
  const done = items.filter((it) => it.done).length;
  const cities = [];
  items.forEach((it) => {
    const c = it.city || "其他";
    if (!cities.includes(c)) cities.push(c);
  });
  const groups = cities
    .map((city) => {
      const list = items.filter((it) => (it.city || "其他") === city);
      const parts = city.split("｜");
      const sub = parts.slice(1).join("｜");
      const sections = FOOD_KINDS.map(([k, icon, label]) => {
        const rows = list.filter((it) => it.kind === k);
        return rows.length ? `<div class="food-kind">${icon} ${label}</div>${rows.map(foodRow).join("")}` : "";
      }).join("");
      return `<div class="card">
        <div class="card-head">
          <h2>${esc(parts[0])}${sub ? `<div class="shop-cat-sub">${esc(sub)}</div>` : ""}</h2>
          <span class="sub">${list.filter((i) => i.done).length}/${list.length}</span>
        </div>
        ${sections}
      </div>`;
    })
    .join("");
  return `
    ${bagTabSwitch()}
    <div class="card">
      <div class="card-head"><h2>吃喝清單</h2>
        <button class="edit-btn" id="bag-manage">${view.bagManage ? "完成管理" : "管理清單"}</button>
      </div>
      <div class="progress-text">吃過／喝過 ${done}/${items.length}　・勾選＝已體驗，點小圖看大圖，📍 開 Google Maps</div>
    </div>
    ${items.length ? groups : `<div class="empty">還沒有吃喝項目，按「＋」新增（市場、特色菜、當地酒）</div>`}`;
}

// 行程大綱每天的吃喝／採購關鍵字（有 place 的名字可點開 Google Maps）
function dayFoodLine(d) {
  const eats = foodItems().filter((f) => f.dayId === d.id);
  const buys = shopItems().filter((s) => s.dayId === d.id);
  if (!eats.length && !buys.length) return "";
  const link = (it) =>
    it.place
      ? `<a href="${gmapUrl(it.place)}" target="_blank" rel="noopener" title="${esc(it.place)}">${esc(it.short || it.name)}📍</a>`
      : esc(it.short || it.name);
  const parts = FOOD_KINDS.map(([k, icon]) => {
    const l = eats.filter((f) => f.kind === k);
    return l.length ? `${icon} ${l.map(link).join("・")}` : "";
  }).filter(Boolean);
  if (buys.length) parts.push(`🛍 ${buys.map(link).join("・")}`);
  return `<div class="d-food">${parts.join(`<span class="d-food-sep">｜</span>`)}</div>`;
}

// 某個 map（food／shopping）的分類選單：既有值＋新增
function catSelect(id, values, current, newLabel) {
  return `<select id="${id}">${values.map((c) => `<option ${current === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
    <option value="__new__">${newLabel}</option></select>`;
}
function daySelect(id, current) {
  return `<select id="${id}"><option value="">（不列在行程大綱）</option>${dayList()
    .map((d) => `<option value="${d.id}" ${current === d.id ? "selected" : ""}>Day ${d.n} ${esc(d.date || "")} ${esc(d.title || "")}</option>`)
    .join("")}</select>`;
}

function openFoodModal(editId) {
  const it = editId ? (trip.food || {})[editId] : null;
  const cities = [...new Set(foodItems().map((i) => i.city || "其他"))];
  openModal(`
    <h3>${it ? "編輯吃喝項目" : "新增吃喝項目"}</h3>
    <div class="field"><label>名稱 *</label><input id="fd-name" value="${esc(it ? it.name : "")}" placeholder="例：Dublin Coddle" /></div>
    <div class="field-row">
      <div class="field"><label>類型</label><select id="fd-kind">${FOOD_KINDS.map(([k, icon, label]) => `<option value="${k}" ${it && it.kind === k ? "selected" : ""}>${icon} ${label}</option>`).join("")}</select></div>
      <div class="field"><label>城市</label>${catSelect("fd-city", cities, it && it.city, "＋ 新城市…")}</div>
    </div>
    <div class="field" id="fd-newcity-wrap" style="display:${cities.length ? "none" : ""}"><label>新城市（建議寫「城市｜日期」）</label><input id="fd-newcity" placeholder="例：🇮🇪 Dublin｜9/26–10/1" /></div>
    <div class="field"><label>一句話說明</label><input id="fd-desc" value="${esc(it ? it.desc || "" : "")}" placeholder="例：香腸培根馬鈴薯燉菜｜The Brazen Head" /></div>
    <div class="field"><label>Google Maps 地點（店名＋地址）</label><input id="fd-place" value="${esc(it ? it.place || "" : "")}" placeholder="例：The Brazen Head, 20 Lower Bridge St, Dublin 8" /></div>
    <div class="field"><label>參考連結</label><input id="fd-link" value="${esc(it ? it.link || "" : "")}" placeholder="貼 IG／Threads 貼文網址，清單上會出現 🔗" /></div>
    <div class="field"><label>小圖路徑</label><input id="fd-img" value="${esc(it ? it.img || "" : "")}" placeholder="例：img/food/coddle.jpg（沒有就留空）" /></div>
    <div class="field"><label>列在哪天的行程大綱</label>${daySelect("fd-day", it && it.dayId)}</div>
    <div class="btn-row">
      <button class="btn secondary" id="fd-cancel">取消</button>
      <button class="btn" id="fd-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#fd-city").addEventListener("change", (e) => {
      el.querySelector("#fd-newcity-wrap").style.display = e.target.value === "__new__" ? "" : "none";
    });
    el.querySelector("#fd-cancel").addEventListener("click", closeModal);
    el.querySelector("#fd-save").addEventListener("click", async () => {
      const name = el.querySelector("#fd-name").value.trim();
      if (!name) return alert("請填名稱");
      let city = el.querySelector("#fd-city").value;
      if (city === "__new__" || !cities.length) city = el.querySelector("#fd-newcity").value.trim() || "其他";
      const maxOrder = Math.max(0, ...foodItems().map((i) => i.order ?? 0));
      await store.updateTrip(currentTripId, {
        [`food.${editId || uid()}`]: {
          ...(it || {}),
          city,
          kind: el.querySelector("#fd-kind").value,
          name,
          desc: el.querySelector("#fd-desc").value.trim(),
          place: el.querySelector("#fd-place").value.trim(),
          link: el.querySelector("#fd-link").value.trim(),
          img: el.querySelector("#fd-img").value.trim(),
          dayId: el.querySelector("#fd-day").value,
          order: it ? it.order ?? 0 : maxOrder + 1,
          done: it ? !!it.done : false,
        },
      });
      closeModal();
    });
  });
}

function pageBag() {
  if (view.bagTab === "shop") return pageShop();
  if (view.bagTab === "food") return pageFood();
  const members = trip.members || [];
  const me = getUser();
  if (!view.bagPerson || !members.includes(view.bagPerson))
    view.bagPerson = members.includes(me) ? me : members[0] || "";
  const person = view.bagPerson;
  const items = bagItems();
  const done = items.filter((it) => it.checked && it.checked[person]).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;

  const cats = [...new Set([...CAT_ORDER.filter((c) => items.some((i) => i.cat === c)), ...items.map((i) => i.cat || "其他")])];
  const groups = cats
    .map((cat) => {
      const list = items.filter((it) => (it.cat || "其他") === cat);
      if (!list.length) return "";
      return `<div class="card">
        <div class="card-head"><h2>${esc(cat)}</h2><span class="sub">${list.filter((i) => i.checked && i.checked[person]).length}/${list.length}</span></div>
        ${list
          .map(
            (it) => `<div class="lug-item ${it.checked && it.checked[person] ? "checked" : ""}">
              <input type="checkbox" data-id="${it.id}" ${it.checked && it.checked[person] ? "checked" : ""} />
              <div class="l-name">${esc(it.name)}${it.note ? `<div class="l-note">${esc(it.note)}</div>` : ""}</div>
              ${
                view.bagManage
                  ? `<button class="mini-btn" data-edit="${it.id}">✏️</button><button class="mini-btn danger" data-del="${it.id}">🗑️</button>`
                  : ""
              }
            </div>`
          )
          .join("")}
      </div>`;
    })
    .join("");

  return `
    ${bagTabSwitch()}
    <div class="card">
      <div class="card-head"><h2>誰的打包進度</h2>
        <button class="edit-btn" id="bag-manage">${view.bagManage ? "完成管理" : "管理清單"}</button>
      </div>
      <div class="chips">${members
        .map((m) => `<button class="chip ${m === person ? "active" : ""}" data-person="${esc(m)}">${esc(m)}${m === me ? "（我）" : ""}</button>`)
        .join("") || `<span class="sub">先在「航班交通 → 旅行資訊」加入旅伴</span>`}</div>
      <div class="progress-wrap">
        <div class="progress-bar"><div style="width:${pct}%"></div></div>
        <div class="progress-text">${esc(person)}：${done}/${items.length}（${pct}%）</div>
      </div>
    </div>
    ${groups || `<div class="empty">清單是空的，按「＋」新增行李項目</div>`}`;
}

function bindBag() {
  // 行李｜採購 切換
  document.querySelectorAll("[data-bagtab]").forEach((b) =>
    b.addEventListener("click", () => {
      view.bagTab = b.dataset.bagtab;
      localStorage.setItem("tp-bagtab-" + currentTripId, view.bagTab); // remember on this device
      render();
    })
  );
  document.querySelectorAll("[data-person]").forEach((b) =>
    b.addEventListener("click", () => {
      view.bagPerson = b.dataset.person;
      render();
    })
  );
  document.getElementById("bag-manage").addEventListener("click", () => {
    view.bagManage = !view.bagManage;
    render();
  });
  // ---- 採購清單模式 ----
  if (view.bagTab === "shop") {
    document.querySelectorAll("[data-shopid]").forEach((cb) =>
      cb.addEventListener("change", async () => {
        await store.updateTrip(currentTripId, { [`shopping.${cb.dataset.shopid}.done`]: cb.checked });
      })
    );
    document.querySelectorAll("[data-shopedit]").forEach((b) =>
      b.addEventListener("click", () => openShopItemModal(b.dataset.shopedit))
    );
    document.querySelectorAll("[data-shopdel]").forEach((b) =>
      b.addEventListener("click", async () => {
        const it = (trip.shopping || {})[b.dataset.shopdel];
        if (!it || !confirm(`刪除「${it.name}」？`)) return;
        await store.updateTrip(currentTripId, { [`shopping.${b.dataset.shopdel}`]: DELETE });
      })
    );
    return; // 下面是行李模式的綁定
  }
  // ---- 吃喝模式 ----
  if (view.bagTab === "food") {
    document.querySelectorAll("[data-foodid]").forEach((cb) =>
      cb.addEventListener("change", async () => {
        await store.updateTrip(currentTripId, { [`food.${cb.dataset.foodid}.done`]: cb.checked });
      })
    );
    document.querySelectorAll("[data-foodedit]").forEach((b) =>
      b.addEventListener("click", () => openFoodModal(b.dataset.foodedit))
    );
    document.querySelectorAll("[data-fooddel]").forEach((b) =>
      b.addEventListener("click", async () => {
        const it = (trip.food || {})[b.dataset.fooddel];
        if (!it || !confirm(`刪除「${it.name}」？`)) return;
        await store.updateTrip(currentTripId, { [`food.${b.dataset.fooddel}`]: DELETE });
      })
    );
    return;
  }
  document.querySelectorAll(".lug-item input[type=checkbox]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      const it = (trip.luggage || {})[cb.dataset.id];
      if (!it) return;
      const person = view.bagPerson;
      const checked = { ...(it.checked || {}) };
      if (cb.checked) checked[person] = true;
      else delete checked[person];
      await store.updateTrip(currentTripId, { [`luggage.${cb.dataset.id}.checked`]: checked });
    })
  );
  document.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => openBagItemModal(b.dataset.edit))
  );
  document.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      const it = (trip.luggage || {})[b.dataset.del];
      if (!it || !confirm(`刪除「${it.name}」？`)) return;
      await store.updateTrip(currentTripId, { [`luggage.${b.dataset.del}`]: DELETE });
    })
  );
}

function openBagItemModal(editId) {
  const it = editId ? (trip.luggage || {})[editId] : null;
  const existingCats = [...new Set([...CAT_ORDER, ...bagItems().map((i) => i.cat || "其他")])];
  openModal(`
    <h3>${it ? "編輯行李" : "新增行李"}</h3>
    <div class="field"><label>名稱 *</label><input id="bg-name" value="${esc(it ? it.name : "")}" placeholder="例：泳衣" /></div>
    <div class="field"><label>分類</label>
      <select id="bg-cat">${existingCats.map((c) => `<option ${it && it.cat === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
        <option value="__new__">＋ 新分類…</option>
      </select>
    </div>
    <div class="field" id="bg-newcat-wrap" style="display:none"><label>新分類名稱</label><input id="bg-newcat" /></div>
    <div class="field"><label>備註</label><input id="bg-note" value="${esc(it ? it.note || "" : "")}" placeholder="例：兩套" /></div>
    <div class="btn-row">
      <button class="btn secondary" id="bg-cancel">取消</button>
      <button class="btn" id="bg-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#bg-cat").addEventListener("change", (e) => {
      el.querySelector("#bg-newcat-wrap").style.display = e.target.value === "__new__" ? "" : "none";
    });
    el.querySelector("#bg-cancel").addEventListener("click", closeModal);
    el.querySelector("#bg-save").addEventListener("click", async () => {
      const name = el.querySelector("#bg-name").value.trim();
      if (!name) return alert("請填名稱");
      let cat = el.querySelector("#bg-cat").value;
      if (cat === "__new__") cat = el.querySelector("#bg-newcat").value.trim() || "其他";
      const id = editId || uid();
      const maxOrder = Math.max(0, ...bagItems().map((i) => i.order ?? 0));
      await store.updateTrip(currentTripId, {
        [`luggage.${id}`]: {
          cat,
          name,
          note: el.querySelector("#bg-note").value.trim(),
          order: it ? it.order ?? 0 : maxOrder + 1,
          checked: it ? it.checked || {} : {},
        },
      });
      closeModal();
    });
  });
}

function openShopItemModal(editId) {
  const it = editId ? (trip.shopping || {})[editId] : null;
  const existingCats = [...new Set(shopItems().map((i) => i.cat || "其他"))];
  openModal(`
    <h3>${it ? "編輯採購項目" : "新增採購項目"}</h3>
    <div class="field"><label>名稱 *</label><input id="sp-name" value="${esc(it ? it.name : "")}" placeholder="例：辣炒年糕泡麵" /></div>
    <div class="field"><label>在哪買（分類）</label>
      <select id="sp-cat">${existingCats.map((c) => `<option ${it && it.cat === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
        <option value="__new__">＋ 新店家…</option>
      </select>
    </div>
    <div class="field" id="sp-newcat-wrap" style="display:none"><label>新店家（建議寫「店名｜第幾天｜地址」）</label><input id="sp-newcat" placeholder="例：🛒 E-Mart 海雲台店｜Day2 15:15｜좌동순환로 511" /></div>
    <div class="field"><label>備註</label><input id="sp-note" value="${esc(it ? it.note || "" : "")}" placeholder="例：媽要兩包、樂天超市有" /></div>
    <div class="field"><label>參考連結</label><input id="sp-link" value="${esc(it ? it.link || "" : "")}" placeholder="貼商品頁或 IG 貼文網址，清單上會出現 🔗" /></div>
    <div class="field"><label>Google Maps 地點（店名＋地址，選填）</label><input id="sp-place" value="${esc(it ? it.place || "" : "")}" placeholder="例：Tierenteyn-Verlent, Groentenmarkt 3, Gent" /></div>
    <div class="field"><label>小圖路徑（選填）</label><input id="sp-img" value="${esc(it ? it.img || "" : "")}" placeholder="例：img/food/zaanse.jpg" /></div>
    ${carryKinds().length ? `<div class="field"><label>帶回台灣額度</label><select id="sp-carry"><option value="">（不計額度）</option>${carryKinds()
      .map((c) => `<option value="${c.key}" ${it && it.carry === c.key ? "selected" : ""}>${esc(c.label)}（上限 ${c.max}）</option>`)
      .join("")}</select></div>` : ""}
    <div class="field"><label>列在哪天的行程大綱</label>${daySelect("sp-day", it && it.dayId)}</div>
    <div class="btn-row">
      <button class="btn secondary" id="sp-cancel">取消</button>
      <button class="btn" id="sp-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#sp-cat").addEventListener("change", (e) => {
      el.querySelector("#sp-newcat-wrap").style.display = e.target.value === "__new__" ? "" : "none";
    });
    el.querySelector("#sp-cancel").addEventListener("click", closeModal);
    el.querySelector("#sp-save").addEventListener("click", async () => {
      const name = el.querySelector("#sp-name").value.trim();
      if (!name) return alert("請填名稱");
      let cat = el.querySelector("#sp-cat").value;
      if (cat === "__new__") cat = el.querySelector("#sp-newcat").value.trim() || "其他";
      const id = editId || uid();
      const maxOrder = Math.max(0, ...shopItems().map((i) => i.order ?? 0));
      await store.updateTrip(currentTripId, {
        [`shopping.${id}`]: {
          ...(it || {}),
          place: el.querySelector("#sp-place").value.trim(),
          img: el.querySelector("#sp-img").value.trim(),
          ...(el.querySelector("#sp-carry") ? { carry: el.querySelector("#sp-carry").value } : {}),
          dayId: el.querySelector("#sp-day").value,
          cat,
          name,
          note: el.querySelector("#sp-note").value.trim(),
          link: el.querySelector("#sp-link").value.trim(),
          order: it ? it.order ?? 0 : maxOrder + 1,
          done: it ? !!it.done : false,
        },
      });
      closeModal();
    });
  });
}

// ---------------------------------------------------------------------
// 頁 3：行程大綱（左：每天大點；右：地圖）
// ---------------------------------------------------------------------
function dayList() {
  return Object.entries(trip.days || {})
    .map(([id, d]) => ({ id, ...d, ...pickPlanFields((d.plans || {})[activePlanKey(d)]) }))
    .sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
}

// ---- 同一天的 A/B 方案（選填）----
// day.plans = { a: {label, title, milestone, plan, transport, spots, alert}, b: {...} }, day.activePlan = "a"
// sched rows and route points may carry plan:"a" (route points also need dayId); no plan = shared by all variants.
// activePlan lives in the trip document, so every traveller sees the same choice.
const PLAN_FIELDS = ["title", "milestone", "plan", "transport", "spots"];
function activePlanKey(d) {
  const keys = Object.keys((d && d.plans) || {}).sort();
  return keys.includes(d?.activePlan) ? d.activePlan : keys[0] || "";
}
function pickPlanFields(p) {
  return Object.fromEntries(PLAN_FIELDS.filter((f) => p && p[f] !== undefined).map((f) => [f, p[f]]));
}
function inActivePlan(item) {
  const d = (trip.days || {})[item.dayId];
  return !item.plan || !d?.plans?.[item.plan] || item.plan === activePlanKey(d);
}
function routePoints() { return (trip?.route || []).filter(inActivePlan); }
function planSwitch(d, withAlert = true) {
  if (!d || !d.plans) return "";
  const cur = activePlanKey(d);
  const alertText = withAlert ? d.plans[cur]?.alert : "";
  return `<div class="plan-switch" role="group" aria-label="Day ${d.n} 方案切換">${Object.keys(d.plans).sort()
    .map((k) => `<button class="plan-btn ${k === cur ? "active" : ""}" aria-pressed="${k === cur}" data-planday="${d.id}" data-plan="${k}">
      <b>${k === cur ? "✓ " : ""}${k.toUpperCase()} 方案</b><small>${esc(d.plans[k].label || "")}</small></button>`)
    .join("")}</div>${alertText ? `<div class="plan-alert">${linkify(alertText)}</div>` : ""}`;
}
// Usable in view mode and offline, like the packing checkboxes
function bindPlanSwitch() {
  document.querySelectorAll("[data-planday]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (b.classList.contains("active")) return;
      await store.updateTrip(currentTripId, { [`days.${b.dataset.planday}.activePlan`]: b.dataset.plan });
    })
  );
}

// ---- 行程簡圖（旅行團式總覽）----
// trip.route = [{name, lat, lng, d:"Day 2-6", side:true(住宿點外的一日遊), fly:true(前一段是飛機)}]
let leafletLoading = null;
function ensureLeaflet() {
  if (window.L) return Promise.resolve();
  if (leafletLoading) return leafletLoading;
  leafletLoading = new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
    document.head.appendChild(css);
    const s = document.createElement("script");
    s.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    s.onload = resolve;
    s.onerror = () => { leafletLoading = null; reject(new Error("Leaflet 載入失敗")); };
    document.body.appendChild(s);
  });
  return leafletLoading;
}

function initRouteMap() {
  const el = document.getElementById("route-map");
  const pts = routePoints();
  if (!el || !pts.length) return;
  ensureLeaflet()
    .then(() => {
      if (!document.getElementById("route-map")) return; // 已切走就不畫
      const css = getComputedStyle(document.body);
      const brand = css.getPropertyValue("--brand").trim() || "#0e7490";
      const accent = css.getPropertyValue("--accent").trim() || "#f59e0b";
      const map = L.map(el, { scrollWheelZoom: false });
      // CARTO basemaps now need an API key (tiles render an "API KEY REQUIRED" watermark) → use standard OSM tiles
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(map);
      let lastBase = null;
      // 線段中點放交通時間小標籤（route 項目的 t 欄位＝「從上一個點過來」的時間）
      const timeLabel = (a, b, text) => {
        if (!text) return;
        L.marker([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], {
          interactive: false,
          icon: L.divIcon({ className: "", html: `<div class="rt-time">${esc(text)}</div>`, iconSize: [0, 0] }),
        }).addTo(map);
      };
      pts.forEach((p, i) => {
        const ll = [p.lat, p.lng];
        if (p.side) {
          if (lastBase) {
            L.polyline([lastBase, ll], { color: accent, weight: 2, dashArray: "4 6", opacity: 0.85 }).addTo(map);
            timeLabel(lastBase, ll, p.t);
          }
        } else {
          if (lastBase) {
            L.polyline([lastBase, ll], p.fly
              ? { color: brand, weight: 2.5, dashArray: "1 8", opacity: 0.9 }
              : { color: brand, weight: 3, opacity: 0.9 }).addTo(map);
            timeLabel(lastBase, ll, p.t);
          }
          lastBase = ll;
        }
        const size = p.side ? 17 : 22;
        L.marker(ll, {
          icon: L.divIcon({ className: "", html: `<div class="rt-dot ${p.side ? "side" : ""}">${i + 1}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
        })
          .addTo(map)
          .bindTooltip(esc(p.name) + (p.d ? "（" + esc(p.d) + "）" : ""), { direction: "top", offset: [0, -10], className: "rt-tip" });
      });
      map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng])), { padding: [34, 34] });
    })
    .catch(() => {
      el.innerHTML = '<div class="empty">簡圖載入失敗（需要網路）</div>';
    });
}

// 地點查詢連結：Google Maps 與 Naver Map（單趟旅行可用 mapLinks.naver=false 隱藏 Naver）
function gmapUrl(q) { return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`; }
function nmapUrl(q) { return `https://map.naver.com/p/search/${encodeURIComponent(q)}`; }
function showNaverMaps() { return trip?.mapLinks?.naver !== false; }
function spotList(d) { return Array.isArray(d.spots) ? d.spots : d.spots ? [d.spots] : []; }
function dayTravelers(d) { return Array.isArray(d.travelers) ? d.travelers : []; }

function tripPhaseCard() {
  const phases = Array.isArray(trip.phases) ? trip.phases : [];
  if (!phases.length) return "";
  const iconOf = (kind) => ({ solo: "👤", meet: "🤝", together: "👥" }[kind] || "✈️");
  const classOf = (kind) => (["solo", "meet", "together"].includes(kind) ? kind : "default");
  return `<div class="card phase-card">
    <div class="card-head"><h2>🧭 旅程分段</h2></div>
    <div class="phase-list">${phases.map((phase) => `<div class="phase-item phase-${classOf(phase.kind)}">
      <span class="phase-icon">${iconOf(phase.kind)}</span>
      <div class="phase-text">
        <b>${phase.date ? `<span>${esc(phase.date)}</span>` : ""}${esc(phase.label || "")}</b>
        ${phase.note ? `<small>${esc(phase.note)}</small>` : ""}
      </div>
    </div>`).join("")}</div>
  </div>`;
}

const STATUS_LABELS = {
  pending: "pending",
  "weather dependent": "weather dependent",
  "weather backup": "weather backup",
  backup: "backup",
  optional: "optional",
  "ticket pending": "ticket pending",
  conference: "conference",
  preferred: "preferred",
  recommended: "recommended",
  fixed: "fixed",
  "morning run": "morning run",
};
function statusBadge(status) {
  if (!STATUS_LABELS[status]) return "";
  return `<span class="status-badge status-${status.replaceAll(" ", "-")}">${STATUS_LABELS[status]}</span>`;
}

function todoItems() {
  return Object.entries(trip.todos || {})
    .map(([id, item]) => ({ id, ...item }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function todoCard() {
  const items = todoItems();
  const row = (item) => `<div class="todo-item ${item.done ? "done" : ""}">
          <input type="checkbox" data-todotoggle="${item.id}" ${item.done ? "checked" : ""} />
          <div class="todo-text"><b>${esc(item.text)}</b>${item.note ? `<span>${esc(item.note)}</span>` : ""}</div>
          <button class="mini-btn" data-edittodo="${item.id}">✏️</button>
        </div>`;
  const open = items.filter((t) => !t.done);
  const done = items.filter((t) => t.done);
  return `<div class="card todo-card">
    <div class="card-head">
      <h2>🔔 待辦提醒</h2>
      <button class="edit-btn" id="todo-add">＋ 新增</button>
    </div>
    ${open.length
      ? `<div class="todo-list">${open.map(row).join("")}</div>`
      : `<div class="empty">${items.length ? "🎉 待辦全部完成了" : "目前沒有待辦提醒"}</div>`}
    ${done.length ? `<details class="todo-done-fold" id="todo-done-fold" ${view.todoDoneOpen ? "open" : ""}>
      <summary>✅ 已完成（${done.length} 項，點開看）</summary>
      <div class="todo-list">${done.map(row).join("")}</div>
    </details>` : ""}
  </div>`;
}
// One-line reminder on top of the outline "plan" view: first unfinished todo (flagged ones first)
function nextTodoLine() {
  const open = todoItems().filter((t) => !t.done);
  if (!open.length) return "";
  const top = open.find((t) => /🔴|⚠️|❗/.test(t.text || "")) || open[0];
  return `<button class="todo-next" id="todo-next">
    <span class="todo-next-text">🔔 ${esc(top.text || "")}</span>
    <span class="todo-next-more">${open.length > 1 ? `還有 ${open.length - 1} 件 ›` : "看待辦 ›"}</span>
  </button>`;
}
// Sub tabs inside the outline page (same pattern as the bag page chips)
function outlineTabSwitch() {
  const n = todoItems().filter((t) => !t.done).length;
  const tabs = [
    ["plan", "🗺️ 行程"],
    ["todo", `🔔 待辦${n ? `<span class="chip-count">${n}</span>` : ""}`],
    ["note", "📌 備註"],
    ["stay", "🏨 住宿"],
  ];
  return `<div class="chips" style="margin-bottom:10px">${tabs
    .map(([k, label]) => `<button class="chip ${view.outlineTab === k ? "active" : ""}" data-outlinetab="${k}">${label}</button>`)
    .join("")}</div>`;
}

// ---- 提醒與備註卡（trip.notes = { <uid>: {title, body, order} }；沒有就不顯示）----
function noteItems() {
  return Object.entries(trip.notes || {})
    .map(([id, n]) => ({ id, ...n }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
// Escape text, then turn bare http(s) URLs into clickable links (note bodies are plain text).
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}
function noteCard() {
  const items = noteItems();
  return `<div class="card note-card">
    <div class="card-head">
      <h2>📌 提醒與備註</h2>
      <button class="edit-btn" id="note-add">＋ 新增</button>
    </div>
    ${items.length ? "" : `<div class="empty">還沒有備註，按「＋ 新增」加第一則</div>`}
    <div class="note-list">${items.map((n) => `<details class="note-item${n.tone === "muted" ? " note-muted" : ""}">
      <summary><span>${esc(n.title || "")}</span><button class="mini-btn" data-editnote="${n.id}">✏️</button></summary>
      <div class="note-body">${linkify(n.body || "")}</div>
    </details>`).join("")}</div>
  </div>`;
}
function openNoteModal(editId) {
  const item = editId ? (trip.notes || {})[editId] : null;
  const nextOrder = Math.max(0, ...noteItems().map((x) => x.order ?? 0)) + 1;
  openModal(`
    <h3>${item ? "編輯提醒" : "新增提醒"}</h3>
    <div class="field"><label>標題 *</label><input id="nt-title" value="${esc(item ? item.title || "" : "")}" placeholder="例：⛰️ 阿蘇冬季提醒" /></div>
    <div class="field"><label>內容（可多行，一行一點）</label><textarea id="nt-body" rows="8">${esc(item ? item.body || "" : "")}</textarea></div>
    <div class="btn-row">
      ${item ? `<button class="btn danger" id="nt-del">刪除</button>` : ""}
      <button class="btn secondary" id="nt-cancel">取消</button>
      <button class="btn" id="nt-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#nt-cancel").addEventListener("click", closeModal);
    el.querySelector("#nt-del")?.addEventListener("click", async () => {
      if (!confirm("刪除這則提醒？")) return;
      await store.updateTrip(currentTripId, { [`notes.${editId}`]: DELETE });
      closeModal();
    });
    el.querySelector("#nt-save").addEventListener("click", async () => {
      const title = el.querySelector("#nt-title").value.trim();
      if (!title) return alert("請填標題");
      await store.updateTrip(currentTripId, { [`notes.${editId || uid()}`]: {
        title,
        body: el.querySelector("#nt-body").value.trim(),
        order: item ? item.order ?? nextOrder : nextOrder,
        ...(item && item.tone ? { tone: item.tone } : {}), // keep grey "muted" style on edit
      }});
      closeModal();
    });
  });
}

// ---- 住宿比較卡（同一段行程有多個住宿候選時用；trip.stays 為空就只剩一行標題）----
// trip.stays = { <uid>: {group, name, area, order, status, place, link, pros, cons, todo} }
// group ＝ 分組標題（例「中部 11/26-11/28（3 選 1）」）；分組順序＝依 order 排序後第一次出現的順序
const STAY_STATUS = {
  holding: { label: "保留中", cls: "holding" },
  compare: { label: "比較中", cls: "compare" },
  primary: { label: "主方案", cls: "primary" },
  booked: { label: "已預訂", cls: "booked" },
  picked: { label: "已選定", cls: "picked" },
  dropped: { label: "已放棄", cls: "dropped" },
  cancel: { label: "待取消", cls: "cancel" },
};
const STAY_FOLD = new Set(["cancel", "dropped"]); // groups made only of these start collapsed

function stayItems() {
  return Object.entries(trip.stays || {})
    .map(([id, s]) => ({ id, ...s }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function stayBlock(s) {
  const st = STAY_STATUS[s.status] || null;
  return `<div class="stay-item${st ? ` stay-${st.cls}` : ""}">
    <div class="stay-top">
      <b>${esc(s.name || "")}</b>
      ${st ? `<span class="stay-badge stay-b-${st.cls}">${st.label}</span>` : ""}
      <button class="mini-btn" data-editstay="${s.id}">✏️</button>
    </div>
    ${s.area ? `<div class="stay-area">${esc(s.area)}</div>` : ""}
    ${s.pros ? `<div class="stay-line"><span>👍</span><span>${esc(s.pros)}</span></div>` : ""}
    ${s.cons ? `<div class="stay-line"><span>⚠️</span><span>${esc(s.cons)}</span></div>` : ""}
    ${s.todo ? `<div class="stay-line"><span>📝</span><span>${esc(s.todo)}</span></div>` : ""}
    ${s.place || s.link ? `<div class="stay-links">
      ${s.place ? `<a href="${gmapUrl(s.place)}" target="_blank" rel="noopener">📍 Google Maps</a>` : ""}
      ${s.link ? `<a href="${esc(s.link)}" target="_blank" rel="noopener">🔗 訂房頁</a>` : ""}
    </div>` : ""}
  </div>`;
}

function stayCard() {
  const items = stayItems();
  const groups = [];
  items.forEach((s) => {
    const g = s.group || "住宿候選";
    if (!groups.includes(g)) groups.push(g);
  });
  return `<div class="card stay-card">
    <div class="card-head">
      <h2>🏨 住宿比較</h2>
      <button class="edit-btn" id="stay-add">＋ 新增</button>
    </div>
    ${items.length ? "" : `<div class="empty">還沒有住宿資料，按「＋ 新增」加第一筆</div>`}
    ${groups.map((g) => {
      const list = items.filter((s) => (s.group || "住宿候選") === g);
      const grid = `<div class="stay-grid">${list.map(stayBlock).join("")}</div>`;
      return list.every((s) => STAY_FOLD.has(s.status))
        ? `<details class="stay-group stay-fold"><summary class="stay-group-title">${esc(g)}（${list.length} 筆，點開看）</summary>${grid}</details>`
        : `<div class="stay-group"><div class="stay-group-title">${esc(g)}</div>${grid}</div>`;
    }).join("")}
  </div>`;
}

function openStayModal(editId) {
  const s = editId ? (trip.stays || {})[editId] : null;
  const items = stayItems();
  const groups = [...new Set(items.map((x) => x.group || "住宿候選"))];
  const groupOptions = (groups.length ? groups : ["住宿候選"])
    .map((g) => `<option ${s && (s.group || "住宿候選") === g ? "selected" : ""}>${esc(g)}</option>`)
    .join("");
  const statusOptions = Object.entries(STAY_STATUS)
    .map(([key, v]) => `<option value="${key}" ${s && s.status === key ? "selected" : ""}>${v.label}</option>`)
    .join("");
  openModal(`
    <h3>${s ? "編輯住宿候選" : "新增住宿候選"}</h3>
    <div class="field"><label>住宿名稱 *</label><input id="st-name" value="${esc(s ? s.name || "" : "")}" placeholder="例：Kafuu Resort Fuchaku Condo Hotel" /></div>
    <div class="field"><label>比較分組</label>
      <select id="st-group">${groupOptions}<option value="__new__">＋ 新分組…</option></select>
    </div>
    <div class="field" id="st-newgroup-wrap" style="display:none"><label>新分組（建議寫「地區 日期（幾選一）」）</label><input id="st-newgroup" placeholder="例：中部 11/26-11/28（3 選 1）" /></div>
    <div class="field"><label>狀態</label>
      <select id="st-status"><option value="">（不標示）</option>${statusOptions}</select>
    </div>
    <div class="field"><label>地區／地址</label><input id="st-area" value="${esc(s ? s.area || "" : "")}" placeholder="例：恩納村・海景度假型" /></div>
    <div class="field"><label>優點</label><textarea id="st-pros" rows="2" placeholder="例：房間大、前往北部順路">${esc(s ? s.pros || "" : "")}</textarea></div>
    <div class="field"><label>顧慮</label><textarea id="st-cons" rows="2" placeholder="例：評價提到床墊偏軟">${esc(s ? s.cons || "" : "")}</textarea></div>
    <div class="field"><label>待確認</label><textarea id="st-todo" rows="2" placeholder="例：正式床位、取消期限、停車方式">${esc(s ? s.todo || "" : "")}</textarea></div>
    <div class="field"><label>Google Maps 查詢字（選填）</label><input id="st-place" value="${esc(s ? s.place || "" : "")}" placeholder="例：Kafuu Resort Fuchaku Condo Hotel Onna" /></div>
    <div class="field"><label>訂房／參考連結（選填）</label><input id="st-link" value="${esc(s ? s.link || "" : "")}" placeholder="貼訂房頁網址，卡片上會出現 🔗" /></div>
    <div class="btn-row">
      ${s ? `<button class="btn danger" id="st-del">刪除</button>` : ""}
      <button class="btn secondary" id="st-cancel">取消</button>
      <button class="btn" id="st-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#st-group").addEventListener("change", (e) => {
      el.querySelector("#st-newgroup-wrap").style.display = e.target.value === "__new__" ? "" : "none";
    });
    el.querySelector("#st-cancel").addEventListener("click", closeModal);
    el.querySelector("#st-del")?.addEventListener("click", async () => {
      if (!confirm("刪除這個住宿候選？")) return;
      await store.updateTrip(currentTripId, { [`stays.${editId}`]: DELETE });
      closeModal();
    });
    el.querySelector("#st-save").addEventListener("click", async () => {
      const name = el.querySelector("#st-name").value.trim();
      if (!name) return alert("請填住宿名稱");
      let group = el.querySelector("#st-group").value;
      if (group === "__new__") group = el.querySelector("#st-newgroup").value.trim() || "住宿候選";
      const maxOrder = Math.max(0, ...items.map((x) => x.order ?? 0));
      await store.updateTrip(currentTripId, {
        [`stays.${editId || uid()}`]: {
          group,
          name,
          area: el.querySelector("#st-area").value.trim(),
          status: el.querySelector("#st-status").value,
          pros: el.querySelector("#st-pros").value.trim(),
          cons: el.querySelector("#st-cons").value.trim(),
          todo: el.querySelector("#st-todo").value.trim(),
          place: el.querySelector("#st-place").value.trim(),
          link: el.querySelector("#st-link").value.trim(),
          order: s ? s.order ?? 0 : maxOrder + 1,
        },
      });
      closeModal();
    });
  });
}

// ---- 地點座標：貼 Google Maps 網址／「緯度,經度」，或用名稱搜尋（Nominatim，免金鑰）----
function parseLatLng(text) {
  const s = String(text || "");
  const pats = [/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/, /[?&](?:q|query|ll)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/, /^\s*(-?\d+\.\d+)\s*[,，]\s*(-?\d+\.\d+)\s*$/];
  for (const re of pats) {
    const m = s.match(re);
    if (m) {
      const lat = +m[1], lng = +m[2];
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
    }
  }
  return null;
}
async function geocode(q) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=zh-TW,en&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return (await r.json()).map((x) => ({ label: x.display_name, lat: +(+x.lat).toFixed(5), lng: +(+x.lon).toFixed(5) }));
}
// 在 modal 內掛一個「地點」欄位：輸入框＋搜尋鈕＋候選清單＋目前座標顯示；回傳 getter
function bindPlacePicker(el, prefix, init) {
  let picked = init && Number.isFinite(init.lat) ? { lat: init.lat, lng: init.lng } : null;
  const input = el.querySelector(`#${prefix}-q`);
  const out = el.querySelector(`#${prefix}-res`);
  const cur = el.querySelector(`#${prefix}-cur`);
  const show = () => (cur.textContent = picked ? `✅ 目前座標：${picked.lat}, ${picked.lng}` : "尚未設定座標");
  show();
  input.addEventListener("input", () => {
    const ll = parseLatLng(input.value);
    if (ll) { picked = ll; out.innerHTML = ""; show(); }
  });
  el.querySelector(`#${prefix}-go`).addEventListener("click", async () => {
    const q = input.value.trim();
    if (!q) return;
    const ll = parseLatLng(q);
    if (ll) { picked = ll; show(); return; }
    out.innerHTML = `<div class="form-hint">搜尋中…</div>`;
    try {
      const list = await geocode(q);
      out.innerHTML = list.length
        ? list.map((x, i) => `<button type="button" class="geo-opt" data-i="${i}">📍 ${esc(x.label)}</button>`).join("")
        : `<div class="form-hint">找不到，換英文／當地語言，或到 Google Maps 長按地點複製座標貼上</div>`;
      out.querySelectorAll(".geo-opt").forEach((b) =>
        b.addEventListener("click", () => {
          picked = { lat: list[+b.dataset.i].lat, lng: list[+b.dataset.i].lng };
          out.innerHTML = "";
          show();
        })
      );
    } catch {
      out.innerHTML = `<div class="form-hint">搜尋失敗（需要網路）</div>`;
    }
  });
  return { get: () => picked, clear: () => { picked = null; show(); } };
}
function placeField(prefix, label, hint) {
  return `<div class="field"><label>${label}</label>
    <div class="geo-bar"><input id="${prefix}-q" placeholder="地名搜尋，或貼 Google Maps 網址／座標" /><button type="button" class="btn secondary" id="${prefix}-go">搜尋</button></div>
    <div id="${prefix}-res" class="geo-res"></div>
    <div class="form-hint geo-cur" id="${prefix}-cur"></div>
    ${hint ? `<p class="form-hint">${hint}</p>` : ""}</div>`;
}

// ---- 行程簡圖編輯（route 陣列整包寫回）----
function openRouteModal() {
  const pts = (trip.route || []).slice();
  const save = async (arr) => { await store.updateTrip(currentTripId, { route: arr }); };
  openModal(`
    <h3>🗺️ 編輯行程簡圖</h3>
    <p class="form-hint">照移動順序排列。「一日遊」點會用虛線從前一個住宿點拉出去。</p>
    <div class="rt-edit-list">${pts.length ? pts.map((p, i) => `<div class="rt-edit-row">
      <span class="rt-dot ${p.side ? "side" : ""}" style="position:static">${i + 1}</span>
      <div class="rt-edit-text"><b>${esc(p.name)}</b><small>${esc([p.plan && `${p.plan.toUpperCase()} 方案`, p.d, p.t].filter(Boolean).join("・"))}</small></div>
      <button class="mini-btn" data-up="${i}" ${i ? "" : "disabled"} title="上移">↑</button>
      <button class="mini-btn" data-down="${i}" ${i < pts.length - 1 ? "" : "disabled"} title="下移">↓</button>
      <button class="mini-btn" data-edit="${i}" title="編輯">✏️</button>
      <button class="mini-btn danger" data-del="${i}" title="刪除">🗑️</button>
    </div>`).join("") : `<div class="empty" style="padding:12px">還沒有任何點</div>`}</div>
    <div class="btn-row">
      <button class="btn secondary" id="rt-close">關閉</button>
      <button class="btn" id="rt-add">＋ 新增地點</button>
    </div>
  `, (el) => {
    el.querySelector("#rt-close").addEventListener("click", closeModal);
    el.querySelector("#rt-add").addEventListener("click", () => openRoutePointModal(-1));
    const swap = async (i, j) => { [pts[i], pts[j]] = [pts[j], pts[i]]; await save(pts); openRouteModal(); };
    el.querySelectorAll("[data-up]").forEach((b) => b.addEventListener("click", () => swap(+b.dataset.up, +b.dataset.up - 1)));
    el.querySelectorAll("[data-down]").forEach((b) => b.addEventListener("click", () => swap(+b.dataset.down, +b.dataset.down + 1)));
    el.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => openRoutePointModal(+b.dataset.edit)));
    el.querySelectorAll("[data-del]").forEach((b) =>
      b.addEventListener("click", async () => {
        const i = +b.dataset.del;
        if (!confirm(`從簡圖刪除「${pts[i].name}」？`)) return;
        pts.splice(i, 1);
        await save(pts);
        openRouteModal();
      })
    );
  });
}
function openRoutePointModal(idx) {
  const pts = (trip.route || []).slice();
  const p = idx >= 0 ? pts[idx] : {};
  openModal(`
    <h3>${idx >= 0 ? `編輯第 ${idx + 1} 點` : "新增地點"}</h3>
    <div class="field"><label>名稱</label><input id="rp-name" value="${esc(p.name || "")}" placeholder="例：根特 Ghent" /></div>
    ${placeField("rp", "位置", "手機 Google Maps：長按地圖放大頭針 → 上方搜尋列會出現座標，複製貼上即可。")}
    <div class="field-row">
      <div class="field"><label>第幾天</label><input id="rp-d" value="${esc(p.d || "")}" placeholder="例：Day 9-11" /></div>
      <div class="field"><label>從上一點的交通</label><input id="rp-t" value="${esc(p.t || "")}" placeholder="例：火車 2h11" /></div>
    </div>
    <p class="form-hint">「第幾天」用 Day 數字（例：Day 3、Day 9-11）——每日行程頁的天氣會依這欄找地點；寫「備案／Backup」的點不抓天氣。</p>
    <div class="field">
      <label><input type="checkbox" id="rp-side" ${p.side ? "checked" : ""} /> 一日遊（不是住宿點，從前一個住宿點虛線拉出）</label>
      <label><input type="checkbox" id="rp-fly" ${p.fly ? "checked" : ""} /> 前一段是飛機（點狀線）</label>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="rp-cancel">返回</button>
      <button class="btn" id="rp-save">儲存</button>
    </div>
  `, (el) => {
    const picker = bindPlacePicker(el, "rp", p);
    el.querySelector("#rp-cancel").addEventListener("click", openRouteModal);
    el.querySelector("#rp-save").addEventListener("click", async () => {
      const name = el.querySelector("#rp-name").value.trim();
      const ll = picker.get();
      if (!name) return alert("請填名稱");
      if (!ll) return alert("請先設定位置（搜尋後點選候選，或貼座標）");
      const np = { name, lat: ll.lat, lng: ll.lng };
      const d = el.querySelector("#rp-d").value.trim();
      const t = el.querySelector("#rp-t").value.trim();
      if (d) np.d = d;
      if (t) np.t = t;
      if (el.querySelector("#rp-side").checked) np.side = true;
      if (el.querySelector("#rp-fly").checked) np.fly = true;
      if (p.plan) { np.plan = p.plan; np.dayId = p.dayId; } // keep A/B variant on edit
      if (idx >= 0) pts[idx] = np;
      else pts.push(np);
      await store.updateTrip(currentTripId, { route: pts });
      openRouteModal();
    });
  });
}

function mapEmbed(query) {
  const q = query || trip.destination || trip.name;
  const src = `https://maps.google.com/maps?q=${encodeURIComponent(q)}&output=embed&hl=zh-TW&z=13`;
  return `
    <iframe class="map-frame" src="${src}" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe>
    <div class="map-hint">📍 ${esc(q)}（點行程裡的地點可切換）</div>
    <a class="map-open-link" href="${gmapUrl(q)}" target="_blank" rel="noopener">在 Google Maps App 開啟 →</a>
    ${showNaverMaps() ? `<a class="map-open-link" href="${nmapUrl(q)}" target="_blank" rel="noopener">在 Naver Map 開啟 →</a>` : ""}`;
}

function pageOutline() {
  const sw = outlineTabSwitch();
  if (view.outlineTab === "todo") return sw + todoCard();
  if (view.outlineTab === "note") return sw + noteCard();
  if (view.outlineTab === "stay") return sw + stayCard();
  const days = dayList();
  const today = isoLocal(new Date());
  const left = days.length
    ? days
        .map(
          (d) => `<div class="card day-card${dayIsoDate(d) === today ? " today" : ""}">
            <div class="card-head">
              <div style="flex:1">
                <span class="d-title">Day ${d.n}</span>${dayIsoDate(d) === today ? `<span class="today-badge">今天</span>` : ""}
                <span class="d-date">${esc(d.date || "")}</span>
                ${d.title ? `　<b style="font-size:14px">${esc(d.title)}</b>` : ""}
              </div>
              <button class="edit-btn" data-editday="${d.id}">編輯</button>
            </div>
            ${planSwitch(d)}
            ${d.milestone ? `<div class="day-milestone">${esc(d.milestone)}</div>` : ""}
            ${dayTravelers(d).length ? `<div class="day-travelers">${dayTravelers(d)
              .map((name) => `<span>👤 ${esc(name)}</span>`)
              .join("")}</div>` : ""}
            ${d.plan ? `<div class="d-plan">${esc(d.plan)}</div>` : ""}
            ${dayFoodLine(d)}
            ${d.transport ? `<div class="d-row"><span class="d-ico">🚃</span><span>${esc(d.transport)}</span></div>` : ""}
            ${d.lodging ? `<div class="d-row"><span class="d-ico">🏨</span><span>${esc(d.lodging)}</span>${
              d.lodgingPlace ? `<a class="lodging-map" href="${gmapUrl(d.lodgingPlace)}" target="_blank" rel="noopener" title="在 Google Maps 開啟：${esc(d.lodgingPlace)}">📍 Google Maps</a>` : ""}</div>` : ""}
            <div>${spotList(d)
              .map(
                (s) =>
                  `<span class="spot-wrap"><button class="spot-chip ${view.mapQuery === s ? "active" : ""}" data-spot="${esc(s)}">📍 ${esc(s)}</button>${showNaverMaps() ? `<a class="spot-naver" href="${nmapUrl(s)}" target="_blank" rel="noopener" title="在 Naver Map 開啟：${esc(s)}">N</a>` : ""}</span>`
              )
              .join("")}</div>
          </div>`
        )
        .join("")
    : `<div class="empty">還沒有行程，按「＋」新增第一天</div>`;

  const hasRoute = (trip.route || []).length > 0;
  const mapCard = hasRoute
    ? `<div class="card">
        <div class="card-head"><h2>🗺️ 行程簡圖</h2><button class="edit-btn" id="route-edit">編輯</button></div>
        ${days.map((d) => (d.plans ? `<div class="plan-map-label">Day ${d.n} 路線</div>${planSwitch(d, false)}` : "")).join("")}
        <div id="route-map" class="map-frame"></div>
        <div class="rt-legend">${routePoints()
          .map((p, i) => `<span class="rt-leg-item"><b>${i + 1}</b>${esc(p.name)}${p.d ? `<i>・${esc(p.d)}</i>` : ""}</span>`)
          .join("")}</div>
        <div class="map-hint">實線＝移動路線、虛線＝一日遊/飛行段。點 📍 開 Google Maps${showNaverMaps() ? "、點 N 開 Naver Map" : ""}。</div>
      </div>`
    : `<div class="card">${mapEmbed(view.mapQuery)}<button class="edit-btn" id="route-edit" style="margin-top:8px">🗺️ 建立行程簡圖</button></div>`;
  // "plan" view: next-todo line → phases → day outline + map (todos / notes / stays live in their own sub tabs)
  return `${sw}${nextTodoLine()}${tripPhaseCard()}<div class="outline-layout">
    <div>${left}</div>
    <div class="map-panel">${mapCard}</div>
  </div>`;
}

function bindOutline() {
  bindPlanSwitch();
  const goTab = (k) => { view.outlineTab = k; render(); window.scrollTo(0, 0); };
  document.querySelectorAll("[data-outlinetab]").forEach((b) =>
    b.addEventListener("click", () => goTab(b.dataset.outlinetab))
  );
  document.getElementById("todo-next")?.addEventListener("click", () => goTab("todo"));
  document.getElementById("todo-done-fold")?.addEventListener("toggle", (e) => { view.todoDoneOpen = e.target.open; });
  document.querySelectorAll("[data-editday]").forEach((b) =>
    b.addEventListener("click", () => openDayModal(b.dataset.editday))
  );
  const hasRoute = (trip.route || []).length > 0;
  document.querySelectorAll("[data-spot]").forEach((b) =>
    b.addEventListener("click", () => {
      if (hasRoute) {
        // 簡圖模式：點地點直接開 Google Maps（新分頁/App）
        window.open("https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(b.dataset.spot), "_blank", "noopener");
        return;
      }
      view.mapQuery = b.dataset.spot;
      render();
      // 手機上地圖在下方，切換後捲到地圖
      if (window.innerWidth < 860) {
        const mp = document.querySelector(".map-panel");
        if (mp) mp.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    })
  );
  document.getElementById("todo-add")?.addEventListener("click", () => openTodoModal());
  document.querySelectorAll("[data-todotoggle]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      await store.updateTrip(currentTripId, { [`todos.${cb.dataset.todotoggle}.done`]: cb.checked });
    })
  );
  document.querySelectorAll("[data-edittodo]").forEach((b) =>
    b.addEventListener("click", () => openTodoModal(b.dataset.edittodo))
  );
  document.getElementById("note-add")?.addEventListener("click", () => openNoteModal());
  document.querySelectorAll("[data-editnote]").forEach((b) =>
    b.addEventListener("click", (e) => { e.preventDefault(); openNoteModal(b.dataset.editnote); })
  );
  document.getElementById("stay-add")?.addEventListener("click", () => openStayModal());
  document.querySelectorAll("[data-editstay]").forEach((b) =>
    b.addEventListener("click", () => openStayModal(b.dataset.editstay))
  );
  document.getElementById("route-edit")?.addEventListener("click", openRouteModal);
  if (view.outlineTab !== "plan") return;
  initRouteMap();
  // During the trip: scroll to today's card once per visit
  if (!view.todayScrolled) {
    view.todayScrolled = true;
    document.querySelector(".day-card.today")?.scrollIntoView({ block: "start" });
  }
}

function openTodoModal(editId) {
  const item = editId ? (trip.todos || {})[editId] : null;
  const nextOrder = Math.max(0, ...todoItems().map((x) => x.order ?? 0)) + 1;
  openModal(`
    <h3>${item ? "編輯待辦" : "新增待辦"}</h3>
    <div class="field"><label>待辦內容 *</label><input id="td-text" value="${esc(item ? item.text || "" : "")}" placeholder="例：購買博物館門票" /></div>
    <div class="field"><label>備註</label><input id="td-note" value="${esc(item ? item.note || "" : "")}" placeholder="例：目標 09:00 場次" /></div>
    <div class="btn-row">
      ${item ? `<button class="btn danger" id="td-del">刪除</button>` : ""}
      <button class="btn secondary" id="td-cancel">取消</button>
      <button class="btn" id="td-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#td-cancel").addEventListener("click", closeModal);
    el.querySelector("#td-del")?.addEventListener("click", async () => {
      if (!confirm("刪除這項待辦？")) return;
      await store.updateTrip(currentTripId, { [`todos.${editId}`]: DELETE });
      closeModal();
    });
    el.querySelector("#td-save").addEventListener("click", async () => {
      const text = el.querySelector("#td-text").value.trim();
      if (!text) return alert("請填待辦內容");
      await store.updateTrip(currentTripId, { [`todos.${editId || uid()}`]: {
        text,
        note: el.querySelector("#td-note").value.trim(),
        order: item ? item.order ?? nextOrder : nextOrder,
        done: item ? !!item.done : false,
      }});
      closeModal();
    });
  });
}

function openDayModal(editId) {
  const raw = editId ? (trip.days || {})[editId] : null;
  const planKey = activePlanKey(raw);
  const d = raw ? { ...raw, ...pickPlanFields(raw.plans?.[planKey]) } : null; // with plans: edits go to the plan on screen
  const nextN = Math.max(0, ...dayList().map((x) => x.n ?? 0)) + 1;
  openModal(`
    <h3>${d ? `編輯 Day ${d.n}${planKey ? `（${planKey.toUpperCase()} 方案）` : ""}` : `新增 Day ${nextN}`}</h3>
    <div class="field-row">
      <div class="field"><label>第幾天</label><input id="dy-n" type="number" min="1" value="${d ? d.n : nextN}" /></div>
      <div class="field"><label>日期</label><input id="dy-date" type="date" value="${esc(d ? d.date || "" : "")}" /></div>
    </div>
    <div class="field"><label>當天主題</label><input id="dy-title" value="${esc(d ? d.title || "" : "")}" placeholder="例：淺草・晴空塔" /></div>
    <div class="field"><label>旅程轉折標記（選填）</label><input id="dy-milestone" value="${esc(d ? d.milestone || "" : "")}" placeholder="例：🤝 旅伴加入・雙人旅程開始" /></div>
    <div class="field"><label>當天同行者</label><div class="check-grid">${checkPills(
      "dy-travelers",
      trip.members || [],
      new Set(d ? dayTravelers(d) : trip.members || [])
    )}</div></div>
    <div class="field"><label>大概行程</label><textarea id="dy-plan" rows="3" placeholder="例：上午淺草寺 → 午餐鰻魚飯 → 下午晴空塔">${esc(d ? d.plan || "" : "")}</textarea></div>
    <div class="field"><label>交通</label><input id="dy-trans" value="${esc(d ? d.transport || "" : "")}" placeholder="例：地鐵銀座線一日券" /></div>
    <div class="field"><label>住宿</label><input id="dy-lodge" value="${esc(d ? d.lodging || "" : "")}" placeholder="例：上野 APA Hotel" /></div>
    <div class="field"><label>住宿 Google Maps 查詢字（選填）</label><input id="dy-lodge-place" value="${esc(d ? d.lodgingPlace || "" : "")}" placeholder="例：APA Hotel Ueno Ekimae Tokyo" /></div>
    <div class="field"><label>地圖大點（用逗號或頓號分隔，會變成可點的地圖標籤）</label>
      <input id="dy-spots" value="${esc(d ? spotList(d).join("、") : "")}" placeholder="例：淺草寺、晴空塔、上野APA Hotel" /></div>
    <details class="wx-override"${d && d.wx ? " open" : ""}><summary>🌤️ 天氣預報地點（選填，預設自動用行程簡圖）</summary>
      <div class="field"><label>地點名稱（清空＝改回自動）</label><input id="dywx-name" value="${esc(d && d.wx ? d.wx.name || "" : "")}" placeholder="例：阿姆斯特丹" /></div>
      ${placeField("dywx", "位置")}
    </details>
    <div class="btn-row">
      ${d ? `<button class="btn danger" id="dy-del">刪除這天</button>` : ""}
      <button class="btn secondary" id="dy-cancel">取消</button>
      <button class="btn" id="dy-save">儲存</button>
    </div>
  `, (el) => {
    bindPills(el);
    const wxPicker = bindPlacePicker(el, "dywx", d && d.wx);
    el.querySelector("#dy-cancel").addEventListener("click", closeModal);
    if (d)
      el.querySelector("#dy-del").addEventListener("click", async () => {
        if (!confirm(`刪除 Day ${d.n}？（每日行程頁屬於這天的細項會歸到「未分類」）`)) return;
        await store.updateTrip(currentTripId, { [`days.${editId}`]: DELETE });
        closeModal();
      });
    el.querySelector("#dy-save").addEventListener("click", async () => {
      const spots = el.querySelector("#dy-spots").value.split(/[,、，]+/).map((s) => s.trim()).filter(Boolean);
      const travelers = [...el.querySelectorAll('input[name="dy-travelers"]:checked')].map((input) => input.value);
      const wxName = el.querySelector("#dywx-name").value.trim();
      const wxLL = wxPicker.get();
      if (wxName && !wxLL) return alert("天氣地點：請先搜尋並點選位置，或清空名稱改回自動");
      const next = {
          n: (() => { const v = parseInt(el.querySelector("#dy-n").value, 10); return Number.isFinite(v) && v >= 1 ? v : nextN; })(),
          date: el.querySelector("#dy-date").value,
          title: el.querySelector("#dy-title").value.trim(),
          milestone: el.querySelector("#dy-milestone").value.trim(),
          travelers,
          plan: el.querySelector("#dy-plan").value.trim(),
          transport: el.querySelector("#dy-trans").value.trim(),
          lodging: el.querySelector("#dy-lodge").value.trim(),
          lodgingPlace: el.querySelector("#dy-lodge-place").value.trim(),
          ...(wxName ? { wx: { name: wxName, lat: wxLL.lat, lng: wxLL.lng } } : {}),
          spots,
      };
      if (planKey) {
        next.activePlan = planKey;
        next.plans = { ...raw.plans, [planKey]: { ...raw.plans[planKey], ...pickPlanFields(next) } };
      }
      await store.updateTrip(currentTripId, { [`days.${editId || uid()}`]: next });
      closeModal();
    });
  });
}

// ---------------------------------------------------------------------
// 天氣預報（每日行程頁置頂；打開頁面時即時向 Open-Meteo 抓，免金鑰）
// 地點：day.wx {name,lat,lng} 手動指定 > route 中 d 含這天的點（住宿點＋當天一日遊）
// 模型：依座標選當地氣象局的模型；缺降雨機率時用 best_match 補
// ---------------------------------------------------------------------
const WX_SOURCES = [
  // 粗略的國界框，順序有意義（先比對較小/重疊的區域）
  { test: (la, ln) => la > 33 && la < 38.7 && ln > 124.5 && ln < 129.65, model: "kma_seamless", label: "韓國氣象廳 KMA" },
  { test: (la, ln) => la > 24 && la < 46 && ln > 122 && ln < 146, model: "jma_seamless", label: "日本氣象廳 JMA" },
  { test: (la, ln) => la > 51.3 && la < 55.5 && ln > -10.8 && ln < -5.4, model: "knmi_seamless", label: "HARMONIE（愛爾蘭／荷蘭氣象局共用模型）" },
  { test: (la, ln) => la > 49.4 && la < 51.35 && ln > 2.5 && ln < 6.5, model: "knmi_seamless", label: "KNMI HARMONIE（比利時氣象局無開放介面）" },
  { test: (la, ln) => la > 50.7 && la < 53.7 && ln > 3.3 && ln < 7.3, model: "knmi_seamless", label: "荷蘭氣象局 KNMI" },
  { test: () => true, model: "best_match", label: "Open-Meteo 綜合模型" },
];
const WX_CODES = {
  0: ["☀️", "晴"], 1: ["🌤️", "晴時多雲"], 2: ["⛅", "多雲"], 3: ["☁️", "陰"],
  45: ["🌫️", "霧"], 48: ["🌫️", "霧凇"],
  51: ["🌦️", "毛毛雨"], 53: ["🌦️", "毛毛雨"], 55: ["🌧️", "較強毛毛雨"], 56: ["🌧️", "凍毛毛雨"], 57: ["🌧️", "凍毛毛雨"],
  61: ["🌦️", "小雨"], 63: ["🌧️", "中雨"], 65: ["🌧️", "大雨"], 66: ["🌧️", "凍雨"], 67: ["🌧️", "凍雨"],
  71: ["🌨️", "小雪"], 73: ["🌨️", "中雪"], 75: ["❄️", "大雪"], 77: ["🌨️", "霰"],
  80: ["🌦️", "陣雨"], 81: ["🌧️", "較強陣雨"], 82: ["⛈️", "豪大陣雨"], 85: ["🌨️", "陣雪"], 86: ["❄️", "大陣雪"],
  95: ["⛈️", "雷雨"], 96: ["⛈️", "雷雨夾冰雹"], 99: ["⛈️", "強雷雨夾冰雹"],
};
const WX_DAYS = 16; // Open-Meteo 最多預報 16 天
const WX_TIMEOUT = 10000; // ms
const wxCache = new Map(); // key → {ts, data} 或 {ts, promise}；同一頁面 1 小時內不重抓

function isoLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
// 這天的實際日期：以 startDate + (n-1) 為準（day.date 在舊資料可能是「8/13(四)」這種格式）
function dayIsoDate(d) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(d.date || "")) return d.date;
  if (!trip.startDate || !d.n) return "";
  const t = new Date(trip.startDate + "T00:00:00");
  t.setDate(t.getDate() + d.n - 1);
  return isoLocal(t);
}
// route 的 d 欄位（「Day 2-6」「Day2-4 住宿」「Day 5 Primary」）是否含第 n 天
function routeHasDay(p, n) {
  const m = String(p.d || "").match(/Day\s*(\d+)(?:\s*-\s*(\d+))?/i);
  if (!m) return false;
  const a = +m[1], b = m[2] ? +m[2] : a;
  return n >= a && n <= b;
}
function wxPlaces(d) {
  if (d.wx && Number.isFinite(d.wx.lat)) return [{ name: d.wx.name, lat: d.wx.lat, lng: d.wx.lng }];
  const pts = routePoints().filter((p) => Number.isFinite(p.lat) && routeHasDay(p, d.n) && !/backup|備案/i.test(p.d));
  const base = pts.filter((p) => !p.side).pop();
  const side = pts.filter((p) => p.side).pop();
  return [base, side].filter(Boolean).slice(0, 2);
}
function wxSource(lat, lng) {
  return WX_SOURCES.find((s) => s.test(lat, lng));
}
function fetchWx(lat, lng) {
  const src = wxSource(lat, lng);
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = wxCache.get(key);
  if (hit && Date.now() - hit.ts < 3600e3) return hit.promise || Promise.resolve(hit.data);
  const vars = "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max,wind_gusts_10m_max";
  const models = src.model === "best_match" ? "best_match" : `${src.model},best_match`;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=${vars}&timezone=auto&forecast_days=${WX_DAYS}&wind_speed_unit=ms&models=${models}`;
  // Give up after WX_TIMEOUT: when the Open-Meteo server is unreachable the request can hang
  // for minutes, which left the card stuck on "載入…" forever (2026-11-18).
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WX_TIMEOUT);
  const promise = fetch(url, { signal: ctrl.signal })
    .finally(() => clearTimeout(timer))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
    .then((j) => {
      const data = { src, daily: j.daily, fetchedAt: new Date() };
      wxCache.set(key, { ts: Date.now(), data });
      return data;
    })
    .catch((e) => {
      wxCache.delete(key);
      throw e;
    });
  wxCache.set(key, { ts: Date.now(), promise });
  return promise;
}
// 取某天某變數：先用當地模型，沒有（null）再用 best_match
function wxVal(daily, name, i, model) {
  const pick = (k) => (daily[k] && daily[k][i] != null ? daily[k][i] : null);
  if (model === "best_match") return pick(name);
  const own = pick(`${name}_${model}`);
  return own != null ? own : pick(`${name}_best_match`);
}
function wxRow(place, data, iso) {
  const i = data.daily.time.indexOf(iso);
  if (i < 0) return "";
  const m = data.src.model;
  const v = (k) => wxVal(data.daily, k, i, m);
  const code = v("weather_code");
  if (code == null && v("temperature_2m_max") == null) // 預報範圍最末端常是空值
    return `<div class="wx-row wx-loading">🌤️ ${esc(place.name || "")}：這天的預報還沒出來，過一兩天再看</div>`;
  const [icon, label] = WX_CODES[code] || ["🌡️", "—"];
  const r = (x) => (x == null ? "—" : Math.round(x));
  const pop = v("precipitation_probability_max");
  const rain = v("precipitation_sum");
  const gust = v("wind_gusts_10m_max");
  return `<div class="wx-row">
    <span class="wx-icon">${icon}</span>
    <div class="wx-main">
      <b>${esc(place.name || "")}</b><span class="wx-label">${label}</span>
      <div class="wx-stats">
        <span>🌡️ ${r(v("temperature_2m_min"))}–${r(v("temperature_2m_max"))}°C</span>
        <span>☔ ${pop == null ? "—" : r(pop) + "%"}${rain ? `（${rain.toFixed(1)} mm）` : ""}</span>
        <span>💨 ${r(v("wind_speed_10m_max"))} m/s${gust != null ? `・陣風 ${r(gust)}` : ""}</span>
      </div>
    </div>
  </div>`;
}
function wxCard(d) {
  if (!d) return "";
  const iso = dayIsoDate(d);
  const places = wxPlaces(d);
  if (!iso || !places.length) return "";
  const today = isoLocal(new Date());
  const last = new Date();
  last.setDate(last.getDate() + WX_DAYS - 1);
  if (iso < today) return "";
  if (iso > isoLocal(last))
    return `<div class="wx-card wx-far">🌤️ 天氣預報會在出發前約 2 週（${WX_DAYS} 天內）自動出現</div>`;
  return `<div class="wx-card" id="wx-card" data-iso="${iso}">${places
    .map((p, k) => `<div class="wx-slot" data-k="${k}"><div class="wx-row wx-loading">🌤️ 載入 ${esc(p.name || "")} 天氣…</div></div>`)
    .join("")}<div class="wx-foot"></div></div>`;
}
function fillWx(d) {
  const box = document.getElementById("wx-card");
  if (!box || !d) return;
  const iso = box.dataset.iso;
  const places = wxPlaces(d);
  const srcs = new Set();
  let latest = null;
  places.forEach((p, k) => {
    fetchWx(p.lat, p.lng)
      .then((data) => {
        const slot = box.querySelector(`.wx-slot[data-k="${k}"]`);
        if (!slot || !document.body.contains(box)) return;
        slot.innerHTML = wxRow(p, data, iso) || "";
        srcs.add(data.src.label);
        if (!latest || data.fetchedAt > latest) latest = data.fetchedAt;
        const hh = `${String(latest.getHours()).padStart(2, "0")}:${String(latest.getMinutes()).padStart(2, "0")}`;
        box.querySelector(".wx-foot").textContent = `資料來源：${[...srcs].join("、")}（經 Open-Meteo）・${hh} 更新`;
      })
      .catch(() => {
        const slot = box.querySelector(`.wx-slot[data-k="${k}"]`);
        if (!slot) return;
        const why = navigator.onLine ? "天氣服務暫時沒有回應，稍後重新整理再看" : "目前沒有網路";
        slot.innerHTML = `<div class="wx-row wx-loading">⚠️ ${esc(p.name || "")}：${why}</div>`;
      });
  });
}

// ---------------------------------------------------------------------
// 頁 4：每日細部行程（表格）
// ---------------------------------------------------------------------
function schedRows() {
  return Object.entries(trip.sched || {})
    .map(([id, r]) => ({ id, ...r }))
    .filter(inActivePlan)
    // same/empty time → fall back to id so rows keep a stable order (Firestore map order isn't guaranteed)
    .sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99") || a.id.localeCompare(b.id));
}

// One schedule table; weather-backup rows are rendered separately inside a <details> fold
// Phone-width version of one schedule row: big time/name, full-width navigation button
function schedCard(r) {
  const meta = [r.stay && `停留 ${r.stay}`, r.trans].filter(Boolean).join("・");
  return `<div class="sc-card">
    <div class="sc-head">
      ${r.time ? `<span class="sc-time">${esc(r.time)}</span>` : ""}
      <span class="sc-act">${esc(r.act || "")}</span>
      <span class="sc-ops"><button class="mini-btn" data-editsched="${r.id}">✏️</button><button class="mini-btn danger" data-delsched="${r.id}">🗑️</button></span>
    </div>
    ${r.status ? `<div class="sc-badge">${statusBadge(r.status)}</div>` : ""}
    ${meta ? `<div class="sc-meta">${esc(meta)}</div>` : ""}
    ${r.note ? `<div class="sc-note">${esc(r.note)}</div>` : ""}
    ${
      r.place || schedLink(r, "")
        ? `<div class="sc-navrow">${r.place ? `<a class="sc-nav" href="${gmapUrl(r.place)}" target="_blank" rel="noopener">🧭 地圖導航</a>` : ""}${schedLink(r, "sc-nav sc-link")}${
            r.place && showNaverMaps() ? `<a class="sc-nav sc-naver" href="${nmapUrl(r.place)}" target="_blank" rel="noopener" title="Naver Map">N</a>` : ""
          }</div>`
        : ""
    }
  </div>`;
}

// Optional reference link on a schedule row (official timetable, trail map…)
function schedLink(r, cls) {
  if (!/^https?:\/\//.test(r.link || "")) return "";
  return `<a class="${cls}" href="${esc(r.link)}" target="_blank" rel="noopener">🔗 ${esc(r.linkLabel || "參考連結")}</a>`;
}

// Table on wide screens, cards on phones (CSS picks one; both are in the DOM)
function schedTable(list) {
  return `<div class="sched-cards">${list.map(schedCard).join("")}</div><div class="table-wrap sched-wrap"><table class="sched">
    <thead><tr><th>時間</th><th>行程</th><th>停留</th><th>交通</th><th>備註</th><th></th></tr></thead>
    <tbody>${list.map((r) => `<tr>
                    <td class="s-time">${esc(r.time || "—")}</td>
                    <td class="s-act">${esc(r.act || "")}${statusBadge(r.status)}${
                      r.place
                        ? ` <a class="s-map" href="${gmapUrl(r.place)}" target="_blank" rel="noopener" title="在 Google Maps 開啟：${esc(r.place)}">📍</a>${showNaverMaps() ? `<a class="s-map s-naver" href="${nmapUrl(r.place)}" target="_blank" rel="noopener" title="在 Naver Map 開啟：${esc(r.place)}">N</a>` : ""}`
                        : ""
                    }</td>
                    <td class="s-trans">${esc(r.stay || "")}</td>
                    <td class="s-trans">${esc(r.trans || "")}</td>
                    <td class="s-note">${esc(r.note || "")}${schedLink(r, "s-link")}</td>
                    <td class="s-ops"><button class="mini-btn" data-editsched="${r.id}">✏️</button><button class="mini-btn danger" data-delsched="${r.id}">🗑️</button></td>
                  </tr>`).join("")}</tbody>
  </table></div>`;
}

function pageDay() {
  const days = dayList();
  const rows = schedRows();
  const dayIds = new Set(days.map((d) => d.id));
  const hasOrphan = rows.some((r) => !dayIds.has(r.dayId));
  if (view.schedDay === null || (view.schedDay !== "orphan" && !dayIds.has(view.schedDay)))
    view.schedDay = (days.find((d) => dayIsoDate(d) === isoLocal(new Date())) || days[0] || { id: "orphan" }).id; // today's day during the trip

  const chips = [
    ...days.map((d) => ({ key: d.id, label: `Day ${d.n}` })),
    ...(hasOrphan ? [{ key: "orphan", label: "未分類" }] : []),
  ];
  const current = view.schedDay;
  const shown =
    current === "orphan" ? rows.filter((r) => !dayIds.has(r.dayId)) : rows.filter((r) => r.dayId === current);
  const curDay = days.find((d) => d.id === current);
  const mainRows = shown.filter((r) => r.status !== "weather backup");
  const backupRows = shown.filter((r) => r.status === "weather backup");

  return `
    <div class="chips" style="margin-bottom:12px">
      ${chips
        .map((c) => `<button class="chip ${c.key === current ? "active" : ""}" data-schedday="${c.key}">${c.label}</button>`)
        .join("") || `<span class="sub">先到「行程大綱」新增天數</span>`}
    </div>
    <div class="card">
      <div class="card-head">
        <h2>${curDay ? `Day ${curDay.n}${curDay.date ? "・" + esc(curDay.date) : ""}${curDay.title ? "・" + esc(curDay.title) : ""}` : "未分類"}</h2>
      </div>
      ${planSwitch(curDay)}
      ${wxCard(curDay)}
      ${curDay && curDay.lodging ? `<div class="d-row" style="margin-bottom:8px"><span class="d-ico">🏨</span><span>${esc(curDay.lodging)}</span></div>` : ""}
      ${
        mainRows.length
          ? schedTable(mainRows)
          : backupRows.length ? "" : `<div class="empty">這天還沒有細部行程，按「＋」新增</div>`
      }
      ${backupRows.length ? `<details class="wx-backup-fold">
        <summary>🌦️ 天氣備案（${backupRows.length} 項，點開看）</summary>
        ${schedTable(backupRows)}
      </details>` : ""}
    </div>`;
}

function bindDay() {
  bindPlanSwitch();
  fillWx(dayList().find((d) => d.id === view.schedDay));
  document.querySelectorAll("[data-schedday]").forEach((b) =>
    b.addEventListener("click", () => {
      view.schedDay = b.dataset.schedday;
      render();
    })
  );
  document.querySelectorAll("[data-editsched]").forEach((b) =>
    b.addEventListener("click", () => openSchedModal(b.dataset.editsched))
  );
  document.querySelectorAll("[data-delsched]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("刪除這筆行程？")) return;
      await store.updateTrip(currentTripId, { [`sched.${b.dataset.delsched}`]: DELETE });
    })
  );
}

function openSchedModal(editId) {
  const r = editId ? (trip.sched || {})[editId] : null;
  const days = dayList();
  if (!days.length && !r) {
    alert("請先到「行程大綱」頁新增天數");
    return;
  }
  const planKeys = [...new Set(days.flatMap((d) => Object.keys(d.plans || {})))].sort();
  const defaultDay = r ? r.dayId : view.schedDay !== "all" && view.schedDay !== "orphan" ? view.schedDay : days[0]?.id;
  openModal(`
    <h3>${r ? "編輯行程" : "新增行程"}</h3>
    <div class="field"><label>哪一天</label>
      <select id="sc-day">${days
        .map((d) => `<option value="${d.id}" ${d.id === defaultDay ? "selected" : ""}>Day ${d.n}${d.title ? "・" + esc(d.title) : ""}</option>`)
        .join("")}</select>
    </div>
    ${planKeys.length ? `<div class="field"><label>方案（只對有 A/B 方案的那天有效）</label><select id="sc-plan">
      <option value="">各方案共用</option>${planKeys.map((k) => `<option value="${k}" ${r && r.plan === k ? "selected" : ""}>只在 ${k.toUpperCase()} 方案</option>`).join("")}
    </select></div>` : ""}
    <div class="field"><label>時間（24 小時制）</label>${timeSelects("sc-time", r ? r.time : "")}</div>
    <div class="field"><label>行程內容 *</label><input id="sc-act" value="${esc(r ? r.act || "" : "")}" placeholder="例：築地市場吃早餐" /></div>
    <div class="field"><label>預計停留</label><input id="sc-stay" value="${esc(r ? r.stay || "" : "")}" placeholder="例：1.5 小時" /></div>
    <div class="field"><label>地點（填了會出現 📍 可開 Google Maps）</label><input id="sc-place" value="${esc(r ? r.place || "" : "")}" placeholder="例：Trinity College Dublin" /></div>
    <div class="field"><label>交通</label><input id="sc-trans" value="${esc(r ? r.trans || "" : "")}" placeholder="例：大江戶線 築地市場站" /></div>
    <div class="field"><label>備註</label><input id="sc-note" value="${esc(r ? r.note || "" : "")}" placeholder="例：週三公休" /></div>
    <div class="field"><label>參考連結（選填，時刻表或官方地圖）</label><input id="sc-link" value="${esc(r ? r.link || "" : "")}" placeholder="https://" /></div>
    <div class="field"><label>狀態</label><select id="sc-status">
      ${["", ...Object.keys(STATUS_LABELS)]
        .map((status) => `<option value="${status}" ${status === (r ? r.status || "" : "") ? "selected" : ""}>${status || "已確認／不標示"}</option>`)
        .join("")}
    </select></div>
    <div class="btn-row">
      <button class="btn secondary" id="sc-cancel">取消</button>
      <button class="btn" id="sc-save">儲存</button>
    </div>
  `, (el) => {
    el.querySelector("#sc-cancel").addEventListener("click", closeModal);
    el.querySelector("#sc-save").addEventListener("click", async () => {
      const act = el.querySelector("#sc-act").value.trim();
      if (!act) return alert("請填行程內容");
      const dayId = el.querySelector("#sc-day").value;
      const link = el.querySelector("#sc-link").value.trim();
      const plan = (trip.days || {})[dayId]?.plans ? el.querySelector("#sc-plan")?.value || "" : "";
      await store.updateTrip(currentTripId, {
        [`sched.${editId || uid()}`]: {
          dayId,
          time: readTime(el, "sc-time"),
          act,
          stay: el.querySelector("#sc-stay").value.trim(),
          place: el.querySelector("#sc-place").value.trim(),
          trans: el.querySelector("#sc-trans").value.trim(),
          note: el.querySelector("#sc-note").value.trim(),
          status: el.querySelector("#sc-status").value,
          ...(plan ? { plan } : {}),
          ...(link ? { link } : {}),
          ...(link && r && r.linkLabel && r.link === link ? { linkLabel: r.linkLabel } : {}),
        },
      });
      view.schedDay = dayId;
      closeModal();
    });
  });
}

// ---------------------------------------------------------------------
// 頁 5：記帳（付款人、分帳、總結）
// ---------------------------------------------------------------------
function expList() {
  return Object.entries(trip.exp || {})
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.ts || 0) - (a.ts || 0));
}

function money(n) {
  return (Math.round(n * 100) / 100).toLocaleString("zh-TW");
}

const FX_SYMBOLS = { EUR: "€", USD: "$", JPY: "¥", GBP: "£", KRW: "₩", CNY: "¥" };
const fxSymbol = (code) => FX_SYMBOLS[code] || code + " ";

// 一筆帳換算成本幣（台幣）。cur = 外幣代號；沒有 cur（或匯率沒設）就當本幣
function expHome(e, fx) {
  const amt = Number(e.amt) || 0;
  if (e.cur && fx && e.cur === fx.code && fx.rate > 0) return amt * fx.rate;
  return amt;
}

function settle(exps, members, fx) {
  const paid = {}, share = {};
  members.forEach((m) => ((paid[m] = 0), (share[m] = 0)));
  for (const e of exps) {
    const amt = expHome(e, fx);
    const split = (e.split || []).filter((m) => m); // 保留舊名字也算
    if (!(e.payer in paid)) { paid[e.payer] = paid[e.payer] || 0; share[e.payer] = share[e.payer] || 0; }
    split.forEach((m) => { if (!(m in share)) { share[m] = 0; paid[m] = paid[m] || 0; } });
    paid[e.payer] += amt;
    if (split.length) split.forEach((m) => (share[m] += amt / split.length));
  }
  const names = Object.keys(paid);
  const net = names.map((m) => ({ m, v: paid[m] - share[m] }));
  const creditors = net.filter((x) => x.v > 0.005).sort((a, b) => b.v - a.v).map((x) => ({ ...x }));
  const debtors = net.filter((x) => x.v < -0.005).sort((a, b) => a.v - b.v).map((x) => ({ ...x }));
  const transfers = [];
  let ci = 0, di = 0;
  while (ci < creditors.length && di < debtors.length) {
    const pay = Math.min(creditors[ci].v, -debtors[di].v);
    transfers.push({ from: debtors[di].m, to: creditors[ci].m, amt: pay });
    creditors[ci].v -= pay;
    debtors[di].v += pay;
    if (creditors[ci].v < 0.005) ci++;
    if (debtors[di].v > -0.005) di++;
  }
  return { paid, share, transfers };
}

function pageMoney() {
  const exps = expList();
  const members = trip.members || [];
  const cur = trip.currency || "NT$";
  const fx = trip.fx && trip.fx.code ? trip.fx : null;
  const total = exps.reduce((s, e) => s + expHome(e, fx), 0);
  const fxTotal = fx ? exps.filter((e) => e.cur === fx.code).reduce((s, e) => s + (Number(e.amt) || 0), 0) : 0;
  const fxMissingRate = fx && !(fx.rate > 0) && exps.some((e) => e.cur === fx.code);
  const { paid, share, transfers } = settle(exps, members, fx);

  const byDate = {};
  for (const e of exps) (byDate[e.date || "未填日期"] ||= []).push(e);

  return `
    <div class="card">
      <div class="card-head"><h2>💰 記帳總結</h2></div>
      <div class="total-line">${cur} ${money(total)}</div>
      <div class="total-sub">總支出・共 ${exps.length} 筆${
        fx && fxTotal ? `・其中外幣 ${fxSymbol(fx.code)}${money(fxTotal)}（匯率 1 ${esc(fx.code)} = ${fx.rate || "?"} ${esc(cur)}）` : ""
      }</div>
      ${fxMissingRate ? `<div class="notice">⚠️ 有外幣帳但還沒設匯率——到「航班交通 → 旅行資訊 → 編輯」填匯率，總結才會正確換算。</div>` : ""}
      ${Object.keys(paid)
        .map((m) => {
          const net = paid[m] - share[m];
          return `<div class="sum-row"><span>${esc(m)}</span>
            <span>先付 ${money(paid[m])}・應分 ${money(share[m])}
            <span class="${net >= 0 ? "pos" : "neg"}">${net >= 0 ? "應收" : "應付"} ${money(Math.abs(net))}</span></span></div>`;
        })
        .join("")}
      ${
        transfers.length
          ? `<hr class="divider" />${transfers
              .map(
                (t) =>
                  `<div class="settle-row"><span>${esc(t.from)}</span><span class="arrow">→ ${cur} ${money(t.amt)} →</span><span>${esc(t.to)}</span></div>`
              )
              .join("")}`
          : ""
      }
    </div>
    ${
      exps.length
        ? Object.entries(byDate)
            .map(
              ([date, list]) => `<div class="card">
                <div class="card-head"><h2>${esc(date)}</h2><span class="sub">${cur} ${money(list.reduce((s, e) => s + expHome(e, fx), 0))}</span></div>
                ${list
                  .map((e) => {
                    const foreign = fx && e.cur === fx.code;
                    return `<div class="exp-item" data-exp="${e.id}">
                      <div class="e-main">
                        <div class="e-desc">${esc(e.desc)}</div>
                        <div class="e-meta">${esc(e.payer)} 付款・${(e.split || []).length} 人分（${(e.split || []).map((m) => esc(m)).join("、")}）${
                          foreign ? `・≈ ${cur} ${money(expHome(e, fx))}` : ""
                        }</div>
                      </div>
                      <div class="e-amt">${foreign ? fxSymbol(fx.code) + money(Number(e.amt) || 0) : cur + " " + money(Number(e.amt) || 0)}</div>
                    </div>`;
                  })
                  .join("")}
              </div>`
            )
            .join("")
        : `<div class="empty">還沒有帳目，按「＋」記第一筆</div>`
    }`;
}

function bindMoney() {
  document.querySelectorAll("[data-exp]").forEach((d) =>
    d.addEventListener("click", () => openExpenseModal(d.dataset.exp))
  );
}

function openExpenseModal(editId) {
  const e = editId ? (trip.exp || {})[editId] : null;
  const members = trip.members || [];
  if (!members.length) {
    alert("請先在「航班交通 → 旅行資訊」加入旅伴名單");
    return;
  }
  const me = getUser();
  const today = new Date().toISOString().slice(0, 10);
  const splitSet = new Set(e ? e.split || [] : members);
  const fx = trip.fx && trip.fx.code ? trip.fx : null;
  // 預設幣別：編輯時照原本；新增時若有設外幣，預設用外幣（出國多半刷外幣）
  const defCur = e ? e.cur || "" : fx ? fx.code : "";
  openModal(`
    <h3>${e ? "編輯帳目" : "新增帳目"}</h3>
    ${
      fx
        ? `<div class="field"><label>用哪種幣別記這筆</label>
            <div class="check-grid" id="ex-cur-pills">
              <label class="check-pill ${defCur === fx.code ? "on" : ""}"><input type="radio" name="ex-cur" value="${esc(fx.code)}" ${defCur === fx.code ? "checked" : ""}/>${esc(fx.code)}（${fxSymbol(fx.code).trim()}）</label>
              <label class="check-pill ${defCur === "" ? "on" : ""}"><input type="radio" name="ex-cur" value="" ${defCur === "" ? "checked" : ""}/>${esc(trip.currency || "NT$")}</label>
            </div></div>`
        : ""
    }
    <div class="field-row">
      <div class="field"><label>日期</label><input id="ex-date" type="date" value="${esc(e ? e.date || today : today)}" /></div>
      <div class="field"><label>金額 *</label><input id="ex-amt" type="number" inputmode="decimal" step="0.01" min="0" value="${e ? e.amt : ""}" /></div>
    </div>
    <div class="field"><label>項目 *</label><input id="ex-desc" value="${esc(e ? e.desc || "" : "")}" placeholder="例：晚餐 燒肉" /></div>
    <div class="field"><label>誰付的錢</label>
      <select id="ex-payer">${members
        .map((m) => `<option ${e ? (e.payer === m ? "selected" : "") : m === me ? "selected" : ""}>${esc(m)}</option>`)
        .join("")}</select>
    </div>
    <div class="field"><label>哪些人分帳（平分）</label>
      <div class="check-grid">${checkPills("ex-split", members, splitSet)}</div>
    </div>
    <div class="btn-row">
      ${e ? `<button class="btn danger" id="ex-del">刪除</button>` : ""}
      <button class="btn secondary" id="ex-cancel">取消</button>
      <button class="btn" id="ex-save">儲存</button>
    </div>
  `, (el) => {
    bindPills(el);
    // 幣別單選藥丸：同組互斥的高亮
    el.querySelectorAll('#ex-cur-pills input[type="radio"]').forEach((r) =>
      r.addEventListener("change", () => {
        el.querySelectorAll("#ex-cur-pills .check-pill").forEach((p) =>
          p.classList.toggle("on", p.querySelector("input").checked)
        );
      })
    );
    el.querySelector("#ex-cancel").addEventListener("click", closeModal);
    if (e)
      el.querySelector("#ex-del").addEventListener("click", async () => {
        if (!confirm(`刪除「${e.desc}」這筆帳？`)) return;
        await store.updateTrip(currentTripId, { [`exp.${editId}`]: DELETE });
        closeModal();
      });
    el.querySelector("#ex-save").addEventListener("click", async () => {
      const amt = parseFloat(el.querySelector("#ex-amt").value);
      const desc = el.querySelector("#ex-desc").value.trim();
      if (!desc || !(amt >= 0)) return alert("請填項目與金額");
      const split = [...el.querySelectorAll('input[name="ex-split"]:checked')].map((i) => i.value);
      if (!split.length) return alert("至少要有一個人分帳");
      const curPick = el.querySelector('#ex-cur-pills input[type="radio"]:checked');
      await store.updateTrip(currentTripId, {
        [`exp.${editId || uid()}`]: {
          date: el.querySelector("#ex-date").value,
          desc,
          amt,
          cur: curPick ? curPick.value : e ? e.cur || "" : "",
          payer: el.querySelector("#ex-payer").value,
          split,
          ts: e ? e.ts || Date.now() : Date.now(),
        },
      });
      closeModal();
    });
  });
}

// =====================================================================
// 啟動
// =====================================================================
(async function main() {
  try {
    store = isConfigured ? await makeFirebaseStore() : makeLocalStore();
  } catch (err) {
    $app.innerHTML = `<div class="page"><div class="notice">⚠️ 連線 Firebase 失敗：${esc(err.message)}<br/>請檢查 firebase-config.js 的內容是否貼對。</div></div>`;
    return;
  }
  store.subscribeTrips((list, err) => {
    if (err) lastError = "讀取旅行列表失敗：" + (err.code || err.message);
    trips = list;
    if (!parseRoute().tripId) render();
  });
  // 管理用掛鉤：讓 AI/console 能批次匯入行程資料（一般使用不會碰到）
  window.tpStore = store;
  window.tpUid = uid;
  window.tpNewTripId = newTripId;
  onRoute();
  // Service worker = offline app shell (sw.js); http(s) only
  if ("serviceWorker" in navigator && location.protocol.startsWith("http"))
    navigator.serviceWorker.register("sw.js").catch(() => {});
})();

// Save this trip's own thumbnails (food/shopping) into the offline cache once per page load,
// so they show offline even if nobody opened those tabs. Same cache name as sw.js IMG_CACHE.
function saveTripImagesOffline() {
  if (!trip || !isOnline || !("caches" in window) || offlineSaved.has(currentTripId)) return;
  offlineSaved.add(currentTripId);
  const urls = [trip.cover, ...Object.values(trip.food || {}), ...Object.values(trip.shopping || {})]
    .map((x) => x && x.img)
    .filter((s) => s && !/^https?:/i.test(s))
    .map((s) => new URL(s, location.href).href);
  if (!urls.length) return;
  caches.open("tp-img").then(async (c) => {
    for (const u of new Set(urls)) if (!(await c.match(u))) await c.add(u).catch(() => {});
  });
}
