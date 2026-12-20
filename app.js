"use strict";

let database = null;
let searchChannel = "GT";
const searchTitle = () => searchChannel === "GT" ? "GT 店家查詢" : "CVS 店家查詢";
let productCatalog = null;
let currentStore = null;

let SESSION_KEY = "svms_mobile_today_session_v2";
let SESSION_BACKUP_KEY = "svms_mobile_today_session_v2_backup";
let SESSION_DB_NAME = "svms_mobile_session_backup";
const SESSION_DB_STORE = "session";
const SESSION_DB_RECORD = "today_session";
let LAST_UPLOAD_SIGNATURE_KEY = "svms_mobile_last_uploaded_signature_v1";
let UPLOADED_PHOTO_IDS_KEY = "svms_mobile_uploaded_photo_ids_v1";

const SVMS_UPLOAD_ENDPOINT = "https://svms-team-upload.t0926400467.workers.dev/";

const PHOTO_DB_STORE = "photos";
const PHOTO_MAX_EDGE = 1600;
const PHOTO_JPEG_QUALITY = 0.76;

let currentPhotoDraft = [];
let currentPhotoOriginalIds = new Set();
let currentPhotoPreviewUrls = [];
let sessionWriteGeneration = 0;

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const text = (value, fallback = "—") => value === null || value === undefined || value === "" ? fallback : String(value);
const escapeHtml = value => text(value, "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function getSvmsUserName() { return v13User?.folder_name || ""; }

function safeFilePart(value) {
  return String(value || "")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 40);
}

function localTimestampForFile() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function uploadTeamPending(payload) {
  const userName = getSvmsUserName();

  if (!userName) {
    alert("請先登入系統。");
    return false;
  }

  if (!SVMS_UPLOAD_ENDPOINT || SVMS_UPLOAD_ENDPOINT.includes("PASTE_YOUR_WORKER_URL")) {
    alert("尚未設定 Dropbox 上傳服務網址。");
    return false;
  }

  const fileName = `${safeFilePart(userName)}_${localTimestampForFile()}.json`;
  const uploadPayload = {
    ...payload,
    user_name: userName,
    batch_id: `${localDateISO().replaceAll("-", "")}_${safeFilePart(userName)}_mobile`,
    uploaded_at: new Date().toISOString()
  };

  try {
    const response = await v13UploadFetch({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_name: fileName,
        payload: uploadPayload
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.ok) {
      throw new Error(result.error || `HTTP ${response.status}`);
    }

    return {
      ok: true,
      file_name: result.file_name || fileName,
      path: result.path || ""
    };
  } catch (error) {
    console.error("[SVMS] Dropbox upload failed:", error);
    alert(`上傳失敗：${error.message}\n今日巡店資料仍保留，可稍後重試或使用下載更新檔。`);
    return false;
  }
}


function photoId() {
  return crypto.randomUUID ? crypto.randomUUID() : `photo_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function photoSectionHTML() {
  return `
    <div class="form-section">
      <h3>現場照片</h3>
      <div style="padding:12px;border:1px solid #e2e6ec;border-radius:12px;background:#fafbfc;">
        <input id="visitPhotoInput" type="file" accept="image/*" multiple hidden>
        <button id="visitPhotoButton" type="button" class="update-launch">📷 拍照 / 選擇照片</button>
        <p class="form-help" style="margin-top:8px;">照片會先在手機端自動壓縮並保存於今日巡店；完成今日巡店時才統一上傳 Dropbox。</p>
        <div id="visitPhotoStatus" class="form-help">尚未加入照片。</div>
        <div id="visitPhotoPreview" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px;"></div>
      </div>
    </div>`;
}

function revokePhotoPreviewUrls() {
  currentPhotoPreviewUrls.forEach(url => {
    try { URL.revokeObjectURL(url); } catch {}
  });
  currentPhotoPreviewUrls = [];
}

async function getPhotoRecord(id) {
  try {
    return await withIndexedDBRetry("IndexedDB photo read", async () => {
      const db = await openSessionDB();
      if (!db) return null;
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(PHOTO_DB_STORE, "readonly");
          const req = tx.objectStore(PHOTO_DB_STORE).get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error || new Error("IndexedDB photo read failed"));
        });
      } finally {
        try { db.close(); } catch {}
      }
    }, 1);
  } catch (error) {
    console.warn("[SVMS] Photo read failed after retry:", error);
    return null;
  }
}


async function putPhotoRecord(record) {
  return withIndexedDBRetry("IndexedDB photo save", async () => {
    const db = await openSessionDB();
    if (!db) throw new Error("此瀏覽器不支援照片暫存。");
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PHOTO_DB_STORE, "readwrite");
        tx.objectStore(PHOTO_DB_STORE).put(record, record.id);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error("IndexedDB photo save failed"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB photo save aborted"));
      });
    } finally {
      try { db.close(); } catch {}
    }
  }, 1);
}


async function deletePhotoRecord(id) {
  try {
    await withIndexedDBRetry("IndexedDB photo delete", async () => {
      const db = await openSessionDB();
      if (!db) return;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(PHOTO_DB_STORE, "readwrite");
          tx.objectStore(PHOTO_DB_STORE).delete(id);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error("IndexedDB photo delete failed"));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB photo delete aborted"));
        });
      } finally {
        try { db.close(); } catch {}
      }
    }, 1);
  } catch (error) {
    console.warn("[SVMS] Photo delete failed after retry:", error);
  }
}


function imageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("無法讀取此照片格式"));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("照片壓縮失敗")), type, quality);
  });
}

async function compressPhoto(file) {
  let source;
  let width;
  let height;

  try {
    if ("createImageBitmap" in window) {
      source = await createImageBitmap(file);
      width = source.width;
      height = source.height;
    } else {
      source = await imageFromBlob(file);
      width = source.naturalWidth || source.width;
      height = source.naturalHeight || source.height;
    }
  } catch {
    if (file.size <= 5 * 1024 * 1024 && file.type.startsWith("image/")) {
      return new Blob([await file.arrayBuffer()], { type: file.type || "image/jpeg" });
    }
    throw new Error(`無法處理照片：${file.name || "未命名照片"}`);
  }

  const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  if (typeof source.close === "function") source.close();

  let blob = await canvasToBlob(canvas, "image/jpeg", PHOTO_JPEG_QUALITY);
  if (blob.size > 1200 * 1024) {
    blob = await canvasToBlob(canvas, "image/jpeg", 0.64);
  }
  return blob;
}

async function renderPhotoDraft() {
  const host = $("#visitPhotoPreview");
  const status = $("#visitPhotoStatus");
  if (!host || !status) return;

  revokePhotoPreviewUrls();
  host.innerHTML = "";
  status.textContent = currentPhotoDraft.length
    ? `已加入 ${currentPhotoDraft.length} 張照片。`
    : "尚未加入照片。";

  for (const meta of currentPhotoDraft) {
    const record = await getPhotoRecord(meta.id);
    if (!record?.blob) continue;

    const url = URL.createObjectURL(record.blob);
    currentPhotoPreviewUrls.push(url);

    const card = document.createElement("div");
    card.style.cssText = "position:relative;border:1px solid #e2e6ec;border-radius:10px;overflow:hidden;background:#fff;";
    card.innerHTML = `
      <img src="${url}" alt="巡店照片" style="width:100%;height:150px;object-fit:cover;display:block;">
      <div style="padding:8px;">
        <label style="display:block;font-size:12px;font-weight:600;margin-bottom:5px;">照片備註</label>
        <input type="text" data-photo-note="${escapeHtml(meta.id)}" maxlength="50"
          placeholder="選填，例如：更換煙架後陳列"
          value="${escapeHtml(meta.note || "")}"
          style="width:100%;box-sizing:border-box;margin-bottom:8px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
          <small>${Math.max(1, Math.round((record.blob.size || 0) / 1024))} KB</small>
          <button type="button" data-remove-photo="${escapeHtml(meta.id)}">刪除</button>
        </div>
      </div>`;
    host.appendChild(card);
  }

  $$("[data-photo-note]").forEach(input => {
    input.addEventListener("input", () => {
      const meta = currentPhotoDraft.find(item => item.id === input.dataset.photoNote);
      if (meta) meta.note = input.value.slice(0, 50);
    });
  });

  $$("[data-remove-photo]").forEach(button => {
    button.addEventListener("click", async () => {
      const id = button.dataset.removePhoto;
      currentPhotoDraft = currentPhotoDraft.filter(item => item.id !== id);
      await renderPhotoDraft();
    });
  });
}

async function addSelectedPhotos(fileList) {
  const files = [...(fileList || [])].filter(file => file?.type?.startsWith("image/"));
  if (!files.length) return;

  const button = $("#visitPhotoButton");
  const originalText = button?.textContent || "📷 拍照 / 選擇照片";
  if (button) {
    button.disabled = true;
    button.textContent = "照片處理中...";
  }

  try {
    for (const file of files) {
      const blob = await compressPhoto(file);
      const id = photoId();
      const capturedAt = new Date().toISOString();
      const meta = {
        id,
        captured_at: capturedAt,
        size: blob.size,
        type: "image/jpeg",
        note: ""
      };
      await putPhotoRecord({
        ...meta,
        blob,
        original_name: file.name || ""
      });
      currentPhotoDraft.push(meta);
    }
    await renderPhotoDraft();
  } catch (error) {
    console.error("[SVMS] Photo processing failed:", error);
    alert(`照片處理失敗：${error.message}\n\n巡店文字與合約資料仍可正常加入今日巡店。\n可重新整理頁面後再嘗試加入照片。`);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalText;
    }
    const input = $("#visitPhotoInput");
    if (input) input.value = "";
  }
}

function bindPhotoControls() {
  const button = $("#visitPhotoButton");
  const input = $("#visitPhotoInput");
  if (!button || !input) return;

  button.addEventListener("click", () => input.click());
  input.addEventListener("change", () => void addSelectedPhotos(input.files));
}

async function preparePhotoDraft(sessionItem = null) {
  revokePhotoPreviewUrls();
  currentPhotoDraft = Array.isArray(sessionItem?.photos)
    ? sessionItem.photos.map(item => ({ ...item }))
    : [];
  currentPhotoOriginalIds = new Set(currentPhotoDraft.map(item => item.id));
  bindPhotoControls();
  await renderPhotoDraft();
}

async function cleanupUncommittedPhotoDraft() {
  const newIds = currentPhotoDraft
    .map(item => item.id)
    .filter(id => !currentPhotoOriginalIds.has(id));
  await Promise.all(newIds.map(deletePhotoRecord));
  currentPhotoDraft = [];
  currentPhotoOriginalIds = new Set();
  revokePhotoPreviewUrls();
}

async function uploadVisitPhoto(userName, sessionItem, photoMeta) {
  const record = await getPhotoRecord(photoMeta.id);
  if (!record?.blob) throw new Error(`${sessionItem.store_name} 有照片暫存遺失`);

  const formData = new FormData();
  formData.append("user_name", userName);
  formData.append("store_name", sessionItem.update?.store_name || sessionItem.store_name || "");
  formData.append("visit_date", sessionItem.update?.visit_date || localDateISO());
  formData.append("captured_at", photoMeta.captured_at || new Date().toISOString());
  formData.append("photo_note", (sessionItem.channel === "QIAOSEN" ? "喬森分布確認_" : "") + (photoMeta.note || ""));
  formData.append("photo", record.blob, `${photoMeta.id}.jpg`);

  const response = await v13UploadFetch({
    method: "POST",
    body: formData
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error(result.error || `照片 HTTP ${response.status}`);
  }
  return result;
}

function allSessionPhotos(session) {
  return session.flatMap(item =>
    (Array.isArray(item.photos) ? item.photos : []).map(photo => ({
      item,
      photo
    }))
  );
}

async function uploadAllSessionPhotos(session, userName, onProgress = null) {
  const entries = allSessionPhotos(session);
  const alreadyUploaded = getUploadedPhotoIds();
  let done = 0;

  for (const entry of entries) {
    if (alreadyUploaded.has(entry.photo.id)) {
      done += 1;
      if (onProgress) onProgress(done, entries.length);
      continue;
    }

    await uploadVisitPhoto(userName, entry.item, entry.photo);
    markPhotoUploaded(entry.photo.id);
    alreadyUploaded.add(entry.photo.id);
    done += 1;
    if (onProgress) onProgress(done, entries.length);
  }
  return entries.length;
}


async function deleteAllSessionPhotoRecords(session) {
  const ids = allSessionPhotos(session).map(entry => entry.photo.id);
  await Promise.all(ids.map(deletePhotoRecord));
}

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u16(value) {
  return new Uint8Array([value & 255, (value >>> 8) & 255]);
}

function u32(value) {
  return new Uint8Array([
    value & 255,
    (value >>> 8) & 255,
    (value >>> 16) & 255,
    (value >>> 24) & 255
  ]);
}

function concatBytes(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function dosDateTime(dateValue = new Date()) {
  const d = new Date(dateValue);
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((Math.floor(d.getSeconds() / 2)) & 31);
  const date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

function makeStoreZip(files) {
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
    const crc = crc32(data);
    const dt = dosDateTime(file.date || new Date());

    const local = concatBytes([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(dt.time), u16(dt.date),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
      nameBytes, data
    ]);
    locals.push(local);

    const central = concatBytes([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(dt.time), u16(dt.date),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
      u16(0), u16(0), u16(0), u32(0), u32(offset), nameBytes
    ]);
    centrals.push(central);
    offset += local.length;
  }

  const centralBytes = concatBytes(centrals);
  const end = concatBytes([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralBytes.length), u32(offset), u16(0)
  ]);
  return new Blob([...locals, centralBytes, end], { type: "application/zip" });
}

function photoBackupFileName(item, photo, index) {
  const date = safeFilePart(item.update?.visit_date || localDateISO()).replaceAll("_", "-");
  const store = safeFilePart(item.update?.store_name || item.store_name || "store");
  const captured = new Date(photo.captured_at || Date.now());
  const p = n => String(n).padStart(2, "0");
  const stamp = Number.isNaN(captured.getTime())
    ? String(index + 1).padStart(3, "0")
    : `${p(captured.getHours())}${p(captured.getMinutes())}${p(captured.getSeconds())}`;
  const note = safeFilePart(photo.note || "").replace(/^_+|_+$/g, "");
  return `${date}__${store}__${stamp}${note ? `_${note}` : ""}.jpg`;
}

async function downloadSessionBackupZip(session, userName) {
  const payload = {
    ...buildPendingPayload(session),
    user_name: userName,
    batch_id: `${localDateISO().replaceAll("-", "")}_${safeFilePart(userName)}_mobile`,
    uploaded_at: new Date().toISOString()
  };

  const encoder = new TextEncoder();
  const files = [{
    name: "pending_updates.json",
    data: encoder.encode(JSON.stringify(payload, null, 2))
  }];

  let photoIndex = 0;
  for (const item of session) {
    for (const photo of (item.photos || [])) {
      const record = await getPhotoRecord(photo.id);
      if (!record?.blob) continue;
      files.push({
        name: `photos/${photoBackupFileName(item, photo, photoIndex)}`,
        data: new Uint8Array(await record.blob.arrayBuffer()),
        date: photo.captured_at || new Date()
      });
      photoIndex += 1;
    }
  }

  const zip = makeStoreZip(files);
  const url = URL.createObjectURL(zip);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeFilePart(userName)}_${localDateISO().replaceAll("-", "")}_今日巡店.zip`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function localDateISO() {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

function formatTime(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
}

function normalize(value) {
  let result = text(value, "").normalize("NFKC").toUpperCase().replace(/[\s_\-－—()（）【】[\]．。、,，./／]/g, "");
  [["7-ELEVEN", "711"], ["7ELEVEN", "711"], ["7-11", "711"], ["全家便利商店", "FM"], ["FAMILYMART", "FM"], ["全家", "FM"], ["萊爾富便利商店", "HL"], ["HILIFE", "HL"], ["萊爾富", "HL"], ["OKMART", "OK"], ["OK超商", "OK"]]
    .forEach(([from, to]) => { result = result.replaceAll(from, to); });
  return result;
}

function stripPrefix(value) {
  const normalized = normalize(value);
  for (const prefix of ["711", "FM", "HL", "OK"]) if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
  return normalized;
}

function scoreStore(query, store) {
  const full = normalize(query);
  const stripped = stripPrefix(query);
  const names = new Set([normalize(store.store_name), stripPrefix(store.store_name), ...(store.aliases || []).map(normalize)]);
  if (names.has(full) || names.has(stripped)) return 100;
  if ([...names].some(name => full && name.includes(full))) return 80;
  if ([...names].some(name => name && full.includes(name))) return 70;
  return 0;
}

function storeCompletenessScore(store) {
  let score = 0;
  if (text(store?.y27_store_id, "").trim()) score += 100;
  if (text(store?.distributor_customer_id, "").trim()) score += 30;
  if (text(store?.ktng_customer_id, "").trim()) score += 20;
  if (text(store?.address, "").trim()) score += 10;
  if (text(store?.distributor, "").trim()) score += 5;
  return score;
}

function dedupeExactStoreMatches(stores) {
  const byKey = new Map();

  for (const store of stores) {
    const name = normalize(store?.store_name || "");
    const address = normalize(store?.address || "");

    // 沒地址時不合併，避免把真正不同店家誤判成同一間。
    if (!name || !address) {
      byKey.set(`__unique__${byKey.size}`, store);
      continue;
    }

    // 不合併不同 Y27 工作表／列號的正式紀錄。
    const y27Id = text(store?.y27_store_id, "").trim();
    const distributor = normalize(store?.distributor || "");
    const customerId = normalize(store?.distributor_customer_id || "");
    const key = `${name}__${address}__${distributor}__${customerId}__${y27Id || "NO_Y27_ID"}`;
    const existing = byKey.get(key);

    if (!existing || storeCompletenessScore(store) > storeCompletenessScore(existing)) {
      byKey.set(key, store);
    }
  }

  return [...byKey.values()];
}

function searchStores(query, limit = 15) {
  if (!database || !query.trim()) return [];
  const ranked = database.stores.filter(store => searchChannel === "GT" ? store.channel === "GT" : store.channel !== "GT").map(store => ({ store, score: scoreStore(query, store) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.store.store_name.localeCompare(b.store.store_name));
  if (!ranked.length) return [];
  const top = ranked[0].score;
  const matched = (top >= 80 ? ranked.filter(item => item.score === top) : ranked).map(item => item.store);
  return dedupeExactStoreMatches(matched).slice(0, limit);
}

function showView(id, title) {
  $$(".view").forEach(view => { view.hidden = view.id !== id; });
  $("#pageTitle").textContent = title;
  $("#backButton").hidden = id === "homeView";
  if (id === "sessionView") renderSession();

  if (id === "searchView") {
    setTimeout(() => {
      const storeQuery = $("#storeQuery");
      if (storeQuery) storeQuery.focus();
    }, 50);
  }
  window.scrollTo(0, 0);
}

function info(label, value, full = false) {
  return `<div class="info ${full ? "full" : ""}"><span class="label">${escapeHtml(label)}</span><span class="value">${escapeHtml(text(value))}</span></div>`;
}

function pills(values) {
  if (!values?.length) return `<span class="value">—</span>`;
  return `<div class="pills">${values.map(item => `<span class="pill">${escapeHtml(item)}</span>`).join("")}</div>`;
}

function renderHistory(history) {
  if (!history?.length) return `<div class="value">—</div>`;
  return history.slice(0, 5).map(item => `<div class="history-item"><div class="history-date">${escapeHtml(text(item["巡店日期"]))}</div><div class="history-detail">${[["配合度", item["配合度"]], ["銷售", item["銷售"]], ["備註", item["備註"]]].filter(([, v]) => v).map(([k, v]) => `${escapeHtml(k)}：${escapeHtml(v)}`).join("<br>") || "—"}</div></div>`).join("");
}


function gtDisplayName(store) {
  const distributor = text(store?.distributor, "").trim();
  const customerId = text(store?.distributor_customer_id, "").trim();
  const details = [];
  if (distributor) details.push(distributor);
  if (customerId) details.push(`客編 ${customerId}`);
  return details.length ? `${store.store_name}（${details.join("｜")}）` : store.store_name;
}

function gtSearchDetails(store) {
  const sheet = text(store?.y27_sheet, "").trim();
  const owner = text(store?.y27_owner, "").trim();
  const parts = [];
  if (sheet) parts.push(`Y27 ${sheet}`);
  if (owner) parts.push(`負責人：${owner}`);
  return parts.join("｜");
}

function meaningful(value) {
  return value !== null && value !== undefined && value !== "";
}

function auditHighlights(store) {
  const rows = [];
  const optimization = String(store.last_audit_optimization ?? "").trim();
  const newSlots = Number(store.last_audit_new_slots || 0);
  const monsterBox = String(store.last_audit_monster_box ?? "").trim();
  const compliant = String(store.last_audit_contract_compliant ?? "").trim();

  if (["1", "TRUE", "true", "是"].includes(optimization)) rows.push(["優化", "已完成"]);
  if (Number.isFinite(newSlots) && newSlots > 0) rows.push(["新增格數", `${newSlots} 格`]);
  if (["1", "TRUE", "true", "是", "有"].includes(monsterBox)) rows.push(["寄賣／怪獸盒", "有"]);
  if (meaningful(store.last_audit_contract_compliant)) {
    const ok = ["1", "TRUE", "true", "是", "符合"].includes(compliant);
    rows.push(["合約格數", ok ? "符合" : "不符合"]);
  }
  if (meaningful(store.last_audit_annual_contract)) rows.push(["年度合約", store.last_audit_annual_contract]);
  if (meaningful(store.last_audit_optimization_content)) rows.push(["優化內容", store.last_audit_optimization_content]);
  if (meaningful(store.last_audit_note)) rows.push(["備註", store.last_audit_note]);
  return rows;
}

function renderAuditHighlights(store) {
  const rows = auditHighlights(store);
  if (!rows.length) return "";
  return `<section class="section highlight-section"><h3>📌 上月查核重點</h3><div class="compact-info-list">${rows.map(([label, value]) => `<div class="compact-info-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(text(value))}</strong></div>`).join("")}</div></section>`;
}

function formatQty(value) {
  if (value === null || value === undefined || value === "") return "—";
  const num = Number(value);
  if (Number.isNaN(num)) return String(value);
  return Number.isInteger(num) ? String(num) : String(Math.round(num * 1000) / 1000);
}

function renderCampaign(store) {
  const campaign = store.campaign;
  if (!campaign) return "";
  return `<section class="section campaign-section"><h3>🎉 活動資訊</h3><div class="campaign-title">參與｜${escapeHtml(campaign.name || "寶亨原味派對")}</div><div class="compact-info-list">${meaningful(campaign.baseline) ? `<div class="compact-info-row"><span>活動基準值</span><strong>${escapeHtml(formatQty(campaign.baseline))}</strong></div>` : ""}${meaningful(campaign.communication_baseline) ? `<div class="compact-info-row"><span>溝通基準值</span><strong>${escapeHtml(formatQty(campaign.communication_baseline))}</strong></div>` : ""}</div></section>`;
}

function renderCVSSales(store) {
  const months = store.cvs_sales?.months || {};
  const allKeys = Object.keys(months).sort().reverse();
  if (!allKeys.length) return "";

  // 資訊卡預設只展開最新 2 個月，最新月份在最上方。
  const recentKeys = allKeys.slice(0, 2);
  const recentCards = recentKeys.map(key => {
    const data = months[key] || {};
    const monthLabel = `${Number(key.slice(5, 7))}月`;
    const products = (data.top_products || []).slice(0, 5);
    return `<div class="cvs-sales-month"><div class="cvs-sales-month-head"><strong>${escapeHtml(monthLabel)}</strong><span>總銷售 <b>${escapeHtml(formatQty(data.total))}</b></span></div>${products.length ? `<ol class="cvs-top-products">${products.map(item => `<li><span>${escapeHtml(item.product)}</span><strong>${escapeHtml(formatQty(item.qty))}</strong></li>`).join("")}</ol>` : `<div class="sales-empty">本月無單品銷售資料</div>`}</div>`;
  }).join("");

  // 近 6 個月只顯示總銷售，月份依時間由舊到新，方便看趨勢。
  const trendKeys = allKeys.slice(0, 6).reverse();
  const trend = trendKeys.length
    ? `<div class="cvs-sales-trend"><h4>📈 近${trendKeys.length}個月銷售趨勢</h4><div class="compact-info-list">${trendKeys.map(key => {
        const data = months[key] || {};
        const monthLabel = `${Number(key.slice(5, 7))}月`;
        return `<div class="compact-info-row"><span>${escapeHtml(monthLabel)}</span><strong>${escapeHtml(formatQty(data.total))}</strong></div>`;
      }).join("")}</div></div>`
    : "";

  // 完整歷史包含所有已匯入月份，最新 -> 最舊；每月顯示 TOP 10。
  const fullHistory = `<details class="cvs-sales-history"><summary>查看完整銷售歷史</summary><div class="cvs-sales-history-body">${allKeys.map(key => {
    const data = months[key] || {};
    const monthLabel = `${Number(key.slice(5, 7))}月`;
    const products = (data.top_products || []).slice(0, 10);
    return `<div class="cvs-sales-month"><div class="cvs-sales-month-head"><strong>${escapeHtml(monthLabel)}</strong><span>總銷售 <b>${escapeHtml(formatQty(data.total))}</b></span></div>${products.length ? `<ol class="cvs-top-products">${products.map(item => `<li><span>${escapeHtml(item.product)}</span><strong>${escapeHtml(formatQty(item.qty))}</strong></li>`).join("")}</ol>` : `<div class="sales-empty">本月無單品銷售資料</div>`}</div>`;
  }).join("")}</div></details>`;

  return `<section class="section cvs-sales-section"><h3>📊 銷售資料</h3>${recentCards}${trend}${fullHistory}</section>`;
}

function y27ValuePresent(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

function isY27NotOpenStore(store) {
  if (store?.y27_not_open === true) return true;
  const keys = [
    "y27_line_oa_installed",
    "y27_line_willing",
    "y27_signed",
    "y27_completed_slots",
    "y27_contract_amount",
    "y27_purchase_qty_1",
    "y27_purchase_bonus_1",
    "y27_purchase_qty_2",
    "y27_purchase_bonus_2",
    "y27_short_distribution"
  ];
  return keys.some(key => String(store?.[key] ?? "").trim().toUpperCase() === "X");
}

function hasY27LatestContract(store) {
  if (store?.y27_has_update === true) return true;
  return [
    "y27_line_oa_installed",
    "y27_line_willing",
    "y27_signed",
    "y27_completed_slots",
    "y27_contract_amount",
    "y27_purchase_qty_1",
    "y27_purchase_bonus_1",
    "y27_purchase_qty_2",
    "y27_purchase_bonus_2",
    "y27_short_distribution",
    "y27_note"
  ].some(key => y27ValuePresent(store?.[key]));
}

function renderY27LatestContract(store) {
  if (!hasY27LatestContract(store)) {
    return `<section class="section"><h3>Y27 最新回填合約</h3>
      <div class="sales-empty">尚未更新 Y27 簽約合約內容</div>
    </section>`;
  }

  const status = isY27NotOpenStore(store)
    ? info("店家狀態", "未營業或店長不再", true)
    : "";

  return `<section class="section"><h3>Y27 最新回填合約</h3><div class="info-grid">
      ${status}
      ${info("是否有安裝 LINE OA", store.y27_line_oa_installed)}
      ${info("是否願意用 LINE OA 提供費用", store.y27_line_willing)}
      ${info("是否簽約", store.y27_signed)}
      ${info("完成簽約格數", store.y27_completed_slots)}
      ${info("Y27簽約金額", store.y27_contract_amount)}
      ${info("Y27合約進貨條數1", store.y27_purchase_qty_1)}
      ${info("Y27合約進貨獎金1", store.y27_purchase_bonus_1)}
      ${info("Y27合約進貨條數2", store.y27_purchase_qty_2)}
      ${info("Y27合約進貨獎金2", store.y27_purchase_bonus_2)}
      ${info("是否分布名世短枝", store.y27_short_distribution)}
      ${info("備註", store.y27_note, true)}
    </div></section>`;
}

function renderGT(store) {
  return `<article class="card"><div class="card-head"><h2>GT／${escapeHtml(gtDisplayName(store))}</h2></div>
    <section class="section"><h3>店家資料</h3><div class="info-grid">
      ${info("店家名稱", store.store_name)}
      ${info("地址", store.address, true)}
      ${info("經銷商", store.distributor)}
      ${info("經銷商業務", store.distributor_salesperson)}
      ${info("Y27合約負責人", store.y27_owner)}
      ${info("總銷分級", store.total_sales_grade)}
      ${info("KT&G分級", store.ktg_grade)}
    </div></section>
    <section class="section"><h3>Y26 合約（目前合約）</h3><div class="info-grid">
      ${info("簽約型態", store.contract_type)}
      ${info("簽約格數", store.contract_slots)}
      ${info("陳列獎金", store.display_bonus)}
      ${info("進貨條數", store.purchase_quantity_1)}
      ${info("進貨獎金", store.purchase_bonus_1)}
      ${info("進貨條數2", store.purchase_quantity_2)}
      ${info("進貨獎金2", store.purchase_bonus_2)}
    </div></section>
    ${renderY27LatestContract(store)}
    <section class="section"><h3>目前 V / D</h3><div class="compact-info-list">
      <div class="compact-info-row"><span>實際 V（陳列）</span><strong>${escapeHtml(formatQty(store.actual_v_count))}</strong></div>
      <div class="compact-info-row"><span>實際 D（分布）</span><strong>${escapeHtml(formatQty(store.actual_d_count))}</strong></div>
    </div></section>
    <section class="section highlight-section"><h3>📌 Y27 建議簽約</h3><div class="compact-info-list">
      <div class="compact-info-row"><span>Y27簽約格數+2</span><strong>${escapeHtml(formatQty(store.suggested_contract_slots))}</strong></div>
      <div class="compact-info-row"><span>Y27格數費用</span><strong>${escapeHtml(formatQty(store.y27_slot_fee))}</strong></div>
      <div class="compact-info-row"><span>Y27進貨條數</span><strong>${escapeHtml(formatQty(store.y27_suggest_purchase_qty_1))}</strong></div>
      <div class="compact-info-row"><span>Y27進貨獎金</span><strong>${escapeHtml(formatQty(store.y27_suggest_purchase_bonus_1))}</strong></div>
      ${meaningful(store.y27_suggest_purchase_qty_2) || meaningful(store.y27_suggest_purchase_bonus_2)
        ? `<div class="compact-info-row"><span>Y27進貨條數2</span><strong>${escapeHtml(formatQty(store.y27_suggest_purchase_qty_2))}</strong></div>
           <div class="compact-info-row"><span>Y27進貨獎金2</span><strong>${escapeHtml(formatQty(store.y27_suggest_purchase_bonus_2))}</strong></div>`
        : ""}
    </div></section>
    <section class="section"><button class="update-launch" type="button" data-start-update>開始 Y27 合約更新</button></section>
  </article>`;
}

function renderCVS(store) {
  const historySection = store.visit_history?.length
    ? `<section class="section"><h3>巡店歷程</h3>${renderHistory(store.visit_history)}</section>`
    : "";
  return `<article class="card"><div class="card-head"><h2>${escapeHtml(text(store.channel))}／${escapeHtml(store.store_name)}</h2></div>
    ${renderCVSSales(store)}
    <section class="section"><h3>門市資料</h3><div class="info-grid">${info("最近巡店日期", store.visit_date)}${info("小煙架", store.small_rack)}${info("LINE OA", store.line_oa)}${info("配合度", store.cooperation)}${info("客群", store.customer_group, true)}${info("備註", store.note, true)}</div></section>
    ${historySection}
    <section class="section"><button class="update-launch" type="button" data-start-update>開始巡店更新</button></section></article>`;
}

function renderStore(store) {
  currentStore = store;
  $("#emptyState").hidden = true;
  $("#results").hidden = false;
  $("#results").innerHTML = store.channel === "GT" ? renderGT(store) : renderCVS(store);
  $("[data-start-update]").addEventListener("click", () => openUpdate(store));
  $("#suggestions").hidden = true;
}

function renderMatches(matches) {
  $("#emptyState").hidden = true;
  $("#results").hidden = false;
  if (!matches.length) {
    if (searchChannel === "GT") { $("#results").innerHTML = `<div class="not-found"><strong>最新 GT 正式資料中未找到。</strong></div>`; return; }
    const query = $("#storeQuery").value.trim();
    $("#results").innerHTML = `<div class="not-found"><strong>最新正式資料中未找到。</strong><p>若這是尚未建立資料的 CVS 門市，可直接新增巡店。</p><button id="addNewCVSButton" class="add-cvs-button" type="button">新增 CVS 店家</button></div>`;
    $("#addNewCVSButton").addEventListener("click", () => openUpdate(createNewCVSStore(query)));
    return;
  }
  if (matches.length === 1) return renderStore(matches[0]);
  $("#results").innerHTML = `<h2 class="multiple-title">找到 ${matches.length} 個可能店家</h2><div class="match-list">${matches.map((store, index) => `<button class="match-button" data-index="${index}" type="button"><strong>${escapeHtml(store.channel === "GT" ? gtDisplayName(store) : store.store_name)}</strong><span>${escapeHtml(store.channel === "GT" ? text(store.address) : `${text(store.channel)}｜${text(store.city)} ${text(store.district)}`)}</span>${store.channel === "GT" ? `<span>${escapeHtml(gtSearchDetails(store))}</span>` : ""}</button>`).join("")}</div>`;
  $$(".match-button").forEach(button => button.addEventListener("click", () => renderStore(matches[Number(button.dataset.index)])));
}

function fieldHTML(id, label, value = "", type = "text", full = false) {
  return `<div class="form-field ${full ? "full" : ""}"><label for="${id}">${escapeHtml(label)}</label><input id="${id}" type="${type}" value="${escapeHtml(value)}"></div>`;
}

function selectHTML(id, label, options, selected = "", full = false) {
  return `<div class="form-field ${full ? "full" : ""}"><label for="${id}">${escapeHtml(label)}</label><select id="${id}">${options.map(option => `<option value="${escapeHtml(option.value ?? option)}" ${(option.value ?? option) === selected ? "selected" : ""}>${escapeHtml((option.label ?? option) || "—")}</option>`).join("")}</select></div>`;
}

function textareaHTML(id, label, value = "") {
  return `<div class="form-field full"><label for="${id}">${escapeHtml(label)}</label><textarea id="${id}">${escapeHtml(value)}</textarea></div>`;
}

function productReferenceStatus(product, displayItems = [], distributionItems = []) {
  if ((displayItems || []).includes(product)) return "display";
  if ((distributionItems || []).includes(product)) return "distribution";
  return "";
}

function productReferenceBadge(status) {
  if (status === "display") return `<span class="reference-badge reference-display"><span class="reference-mark">V</span>陳列</span>`;
  if (status === "distribution") return `<span class="reference-badge reference-distribution"><span class="reference-mark">D</span>分布</span>`;
  return `<span class="reference-badge reference-none"><span class="reference-mark">—</span>未登記</span>`;
}


function productStatusTable(saved = {}, savedOsdOriginal = {}, store = null) {
  const groups = productCatalog?.groups || [];
  const standalone = productCatalog?.standalone || [];
  const auditDisplay = Array.isArray(store?.audit_display) ? store.audit_display : [];
  const auditDistribution = Array.isArray(store?.audit_distribution) ? store.audit_distribution : [];

  const rows = products => products.map(product => {
    const status = saved[product] || "";
    const osdOriginal = savedOsdOriginal[product] || "";
    const originVisible = status === "out_of_stock";
    const auditStatus = productReferenceStatus(product, auditDisplay, auditDistribution);

    return `<div class="product-row" data-product="${escapeHtml(product)}">
      <div class="product-name">${escapeHtml(product)}</div>
      <div class="reference-cell">${productReferenceBadge(auditStatus)}</div>
      ${["display", "distribution", "out_of_stock"].map(value => `<label class="status-cell"><input type="checkbox" name="product_${escapeHtml(product)}" value="${value}" ${status === value ? "checked" : ""}><span>${value === "display" ? "陳列" : value === "distribution" ? "分布" : "缺貨"}</span></label>`).join("")}
      <div class="osd-origin" ${originVisible ? "" : "hidden"} style="grid-column:1/-1;margin:6px 0 10px;padding:8px 10px;border:1px solid #e2e6ec;border-radius:10px;background:#fafbfc;"><span style="margin-right:12px;font-weight:600;">缺貨原屬：</span><label style="margin-right:14px;"><input type="radio" name="osd_origin_${escapeHtml(product)}" value="display" ${osdOriginal === "display" ? "checked" : ""}> 原屬陳列</label><label><input type="radio" name="osd_origin_${escapeHtml(product)}" value="distribution" ${osdOriginal === "distribution" ? "checked" : ""}> 原屬分布</label></div>
    </div>`;
  }).join("");

  return `
    <p class="product-status-help">每個品項只能選擇一種狀態；選擇「缺貨」時，必須再指定原屬陳列或原屬分布。總表狀態僅供參考，不會自動勾選本次巡店。</p>
    <div class="product-status">
      <div class="product-row product-header"><div>品項</div><div>總表<br>狀態</div><div>陳列</div><div>分布</div><div>缺貨</div></div>
      ${groups.map(group => `<div class="series-title">${escapeHtml(group.series)}</div>${rows(group.products)}`).join("")}
      ${standalone.length ? `<div class="series-title">其他</div>${rows(standalone)}` : ""}
    </div>
    <div class="product-status-summary" id="productStatusSummary">
      <span class="summary-title">已選品項統計</span>
      <span class="summary-separator">|</span>
      <span class="summary-item summary-display">陳列：<strong id="displayCount">0</strong></span>
      <span class="summary-separator">|</span>
      <span class="summary-item summary-distribution">分布：<strong id="distributionCount">0</strong></span>
      <span class="summary-separator">|</span>
      <span class="summary-item summary-out">缺貨：<strong id="outOfStockCount">0</strong></span>
    </div>`;
}
function updateProductStatusSummary() {
  let displayCount = 0;
  let distributionCount = 0;
  let outOfStockCount = 0;

  $$(".product-row[data-product]").forEach(row => {
    const checked = row.querySelector('.status-cell input[type="checkbox"]:checked');
    if (!checked) return;
    if (checked.value === "display") displayCount += 1;
    if (checked.value === "distribution") distributionCount += 1;
    if (checked.value === "out_of_stock") outOfStockCount += 1;
  });

  const displayHost = $("#displayCount");
  const distributionHost = $("#distributionCount");
  const outHost = $("#outOfStockCount");

  if (displayHost) displayHost.textContent = displayCount;
  if (distributionHost) distributionHost.textContent = distributionCount;
  if (outHost) outHost.textContent = outOfStockCount;
}

function bindProductStatusControls() {
  $$(".product-row[data-product]").forEach(row => {
    const controls = [...row.querySelectorAll('.status-cell input[type="checkbox"]')];
    const originBox = row.querySelector(".osd-origin");
    const originRadios = [...row.querySelectorAll('.osd-origin input[type="radio"]')];
    const syncOrigin = () => {
      const osd = controls.find(control => control.value === "out_of_stock");
      const show = !!osd?.checked;
      if (originBox) originBox.hidden = !show;
      if (!show) originRadios.forEach(radio => { radio.checked = false; });
    };
    controls.forEach(control => control.addEventListener("change", () => {
      if (control.checked) controls.forEach(other => { if (other !== control) other.checked = false; });
      syncOrigin();
      updateProductStatusSummary();
    }));
    syncOrigin();
  });

  updateProductStatusSummary();
}

function createNewCVSStore(query = "") {
  return {
    channel: "",
    store_name: query.trim(),
    aliases: [],
    city: "",
    district: "",
    is_new_cvs: true
  };
}

function optionalSaved(saved, key, fallback = "") {
  return saved[key] !== undefined && saved[key] !== null ? saved[key] : fallback;
}

function gtForm(store, saved = {}) {
  const yn = [{ value: "", label: "—" }, { value: "Y", label: "Y" }, { value: "N", label: "N" }];
  const oneZero = [{ value: "", label: "—" }, { value: "1", label: "1" }, { value: "0", label: "0" }];
  return `<div class="form-section"><h3>基本資料</h3>
      <input type="hidden" id="visit_date" value="${escapeHtml(saved.visit_date || localDateISO())}">
      <input type="hidden" id="store_name" value="${escapeHtml(saved.store_name || store.store_name)}">
      <div class="info-grid">
        ${info("店家名稱", saved.store_name || store.store_name)}
        ${info("總銷分級", store.total_sales_grade)}
        ${info("KT&G分級", store.ktg_grade)}
      </div>
    </div>
    <div class="form-section"><h3>Y27 合約填寫</h3><div class="form-grid">
      <div class="form-field full">
        <label for="y27_not_open">店家狀態</label>
        <label style="display:flex;align-items:center;gap:10px;min-height:48px;padding:0 14px;border:1px solid #dfe4ea;border-radius:12px;background:#fff;">
          <input id="y27_not_open" type="checkbox" ${optionalSaved(saved, "y27_not_open", isY27NotOpenStore(store)) ? "checked" : ""} style="width:20px;height:20px;">
          <span>未營業或店長不再</span>
        </label>
      </div>
      ${selectHTML("y27_line_oa_installed", "是否有安裝 LINE OA", yn, String(optionalSaved(saved, "y27_line_oa_installed", store.y27_line_oa_installed || "")))}
      ${selectHTML("y27_line_willing", "是否願意用 LINE OA 提供費用（1同意／0不同意）", oneZero, String(optionalSaved(saved, "y27_line_willing", store.y27_line_willing ?? "")))}
      ${selectHTML("y27_signed", "是否簽約", yn, String(optionalSaved(saved, "y27_signed", store.y27_signed || "")))}
      ${fieldHTML("y27_completed_slots", "完成簽約格數", optionalSaved(saved, "y27_completed_slots", store.y27_completed_slots ?? ""), "number")}
      ${fieldHTML("y27_contract_amount", "Y27簽約金額", optionalSaved(saved, "y27_contract_amount", store.y27_contract_amount ?? ""), "number")}
      ${fieldHTML("y27_purchase_qty_1", "Y27合約進貨條數1", optionalSaved(saved, "y27_purchase_qty_1", store.y27_purchase_qty_1 ?? ""), "number")}
      ${fieldHTML("y27_purchase_bonus_1", "Y27合約進貨獎金1", optionalSaved(saved, "y27_purchase_bonus_1", store.y27_purchase_bonus_1 ?? ""), "number")}
      ${fieldHTML("y27_purchase_qty_2", "Y27合約進貨條數2", optionalSaved(saved, "y27_purchase_qty_2", store.y27_purchase_qty_2 ?? ""), "number")}
      ${fieldHTML("y27_purchase_bonus_2", "Y27合約進貨獎金2", optionalSaved(saved, "y27_purchase_bonus_2", store.y27_purchase_bonus_2 ?? ""), "number")}
      ${selectHTML("y27_short_distribution", "是否分布名世短枝", yn, String(optionalSaved(saved, "y27_short_distribution", store.y27_short_distribution || "")))}
      ${textareaHTML("note", "備註", saved.y27_clear_note === true ? "" : optionalSaved(saved, "note", store.y27_note || ""))}<div class="form-field full"><label><input type="checkbox" id="y27_clear_note" ${saved.y27_clear_note === true ? "checked" : ""}> 清除原有備註（V4）</label></div>
    </div></div>${photoSectionHTML()}`;
}

function cvsForm(store, saved = {}) {
  return `<div class="form-section"><h3>門市資料</h3><div class="form-grid">${fieldHTML("visit_date", "巡店日期", saved.visit_date || localDateISO(), "date")}${fieldHTML("store_name", "門市名稱", saved.store_name || store.store_name)}${selectHTML("store_type", "門市類別", ["", "711", "FM", "HL", "OK"], saved.store_type || store.channel || "")}${selectHTML("cooperation", "配合度", ["", "高", "中", "低", "待觀察"], saved.cooperation || "")}${selectHTML("line_oa", "LINE OA", [{ value: "", label: "—" }, { value: "true", label: "有" }, { value: "false", label: "無" }], saved.line_oa === true ? "true" : saved.line_oa === false ? "false" : "")}${selectHTML("small_rack", "小煙架", [{ value: "", label: "—" }, { value: "true", label: "有" }, { value: "false", label: "無" }], saved.small_rack === true ? "true" : saved.small_rack === false ? "false" : "")}${fieldHTML("customer_group", "客群", saved.customer_group || "")}${textareaHTML("note", "備註", saved.note || "")}</div></div>${photoSectionHTML()}`;
}


const Y27_NOT_OPEN_FIELD_IDS = [
  "y27_line_oa_installed",
  "y27_line_willing",
  "y27_signed",
  "y27_completed_slots",
  "y27_contract_amount",
  "y27_purchase_qty_1",
  "y27_purchase_bonus_1",
  "y27_purchase_qty_2",
  "y27_purchase_bonus_2",
  "y27_short_distribution"
];

function applyY27NotOpenState() {
  const checkbox = $("#y27_not_open");
  if (!checkbox) return;

  const notOpen = checkbox.checked;

  Y27_NOT_OPEN_FIELD_IDS.forEach(id => {
    const control = $(`#${id}`);
    if (!control) return;

    if (notOpen) {
      if (control.dataset.beforeNotOpen === undefined) {
        control.dataset.beforeNotOpen = control.value ?? "";
        control.dataset.beforeNotOpenType = control.type || "";
      }

      if (control.tagName === "SELECT") {
        let xOption = Array.from(control.options).find(option => option.value === "X");
        if (!xOption) {
          xOption = document.createElement("option");
          xOption.value = "X";
          xOption.textContent = "X";
          xOption.dataset.notOpenOption = "1";
          control.appendChild(xOption);
        }
        control.value = "X";
      } else {
        if (control.type === "number") control.type = "text";
        control.value = "X";
      }
      control.disabled = true;
    } else {
      control.disabled = false;

      if (control.tagName === "SELECT") {
        const xOption = Array.from(control.options).find(option => option.dataset.notOpenOption === "1");
        if (xOption) xOption.remove();
      } else if (control.dataset.beforeNotOpenType === "number") {
        control.type = "number";
      }

      if (control.dataset.beforeNotOpen !== undefined) {
        control.value = control.dataset.beforeNotOpen;
        delete control.dataset.beforeNotOpen;
        delete control.dataset.beforeNotOpenType;
      }
    }
  });

  // 備註永遠保留可填寫。
  const note = $("#note");
  if (note) note.disabled = false;
}

function bindY27NotOpenBehavior() {
  const checkbox = $("#y27_not_open");
  if (!checkbox) return;
  checkbox.addEventListener("change", applyY27NotOpenState);
  applyY27NotOpenState();
  const note = $("#note"), clear = $("#y27_clear_note");
  if (note && clear) {
    clear.addEventListener("change", () => { if (clear.checked) note.value = ""; });
    note.addEventListener("input", () => { clear.checked = !note.value.trim(); });
  }
}

async function openUpdate(store, sessionItem = null) {
  await cleanupUncommittedPhotoDraft();
  currentStore = store;
  const channel = store.channel === "GT" ? "GT" : "CVS";
  $("#updateChannel").value = channel;
  $("#editingSessionId").value = sessionItem?.id || "";
  $("#updateStoreTitle").textContent = store.is_new_cvs ? "新增 CVS 店家｜巡店更新" : `${store.store_name}｜巡店更新`;
  $("#updateFields").innerHTML = channel === "GT" ? gtForm(store, sessionItem?.update || {}) : cvsForm(store, sessionItem?.update || {});
  if (channel === "GT") bindY27NotOpenBehavior();
  showView("updateView", sessionItem ? "修改巡店" : (store.is_new_cvs ? "新增 CVS 店家" : "巡店更新"));
  await preparePhotoDraft(sessionItem);
}

function boolOrUndefined(value) {
  return value === "" ? undefined : value === "true";
}

function numberOrUndefined(id) {
  const raw = $(id)?.value ?? "";
  if (String(raw).trim() === "") return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function collectGT() {
  const selected = id => {
    const value = $(id)?.value ?? "";
    return value === "" ? undefined : value;
  };
  const notOpen = Boolean($("#y27_not_open")?.checked);
  return {
    visit_date: $("#visit_date").value,
    store_name: $("#store_name").value.trim(),
    distributor: text(currentStore?.distributor, "").trim(),
    distributor_customer_id: text(currentStore?.distributor_customer_id, "").trim(),
    ktng_customer_id: text(currentStore?.ktng_customer_id, "").trim(),
    gt_store_id: text(currentStore?.gt_store_id, "").trim(),
    y27_store_id: text(currentStore?.y27_store_id, "").trim(),
    y27_sheet: text(currentStore?.y27_sheet, "").trim(),
    y27_row: currentStore?.y27_row,
    tracking_mode: "y27_contract",
    y27_not_open: notOpen,
    y27_line_oa_installed: notOpen ? undefined : selected("#y27_line_oa_installed"),
    y27_line_willing: notOpen ? undefined : selected("#y27_line_willing"),
    y27_signed: notOpen ? undefined : selected("#y27_signed"),
    y27_completed_slots: notOpen ? undefined : numberOrUndefined("#y27_completed_slots"),
    y27_contract_amount: notOpen ? undefined : numberOrUndefined("#y27_contract_amount"),
    y27_purchase_qty_1: notOpen ? undefined : numberOrUndefined("#y27_purchase_qty_1"),
    y27_purchase_bonus_1: notOpen ? undefined : numberOrUndefined("#y27_purchase_bonus_1"),
    y27_purchase_qty_2: notOpen ? undefined : numberOrUndefined("#y27_purchase_qty_2"),
    y27_purchase_bonus_2: notOpen ? undefined : numberOrUndefined("#y27_purchase_bonus_2"),
    y27_short_distribution: notOpen ? undefined : selected("#y27_short_distribution"),
    note: $("#note").value.trim() === String(currentStore?.y27_note ?? "").trim() ? undefined : ($("#note").value.trim() || undefined),
    y27_clear_note: !$("#note").value.trim() && (Boolean($("#y27_clear_note")?.checked) || Boolean(String(currentStore?.y27_note ?? "").trim())) ? true : undefined
  };
}

function collectCVS() {
  return {
    visit_date: $("#visit_date").value,
    store_name: $("#store_name").value.trim(),
    store_type: $("#store_type").value,
    city: text(currentStore?.city, "").trim(),
    district: text(currentStore?.district, "").trim(),
    customer_group: $("#customer_group").value.trim(),
    small_rack: boolOrUndefined($("#small_rack").value),
    line_oa: boolOrUndefined($("#line_oa").value),
    cooperation: $("#cooperation").value,
    note: $("#note").value.trim()
  };
}

/* ---------- Session persistence: Local Storage + IndexedDB backup ---------- */

function parseSession(raw) {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function getSession() {
  const primary = parseSession(localStorage.getItem(SESSION_KEY));
  if (primary.length) return primary;

  const secondary = parseSession(localStorage.getItem(SESSION_BACKUP_KEY));
  if (secondary.length) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(secondary)); } catch {}
    return secondary;
  }

  return [];
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withIndexedDBRetry(label, operation, retries = 1) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      console.warn(`[SVMS] ${label} failed (attempt ${attempt + 1}):`, error);
      if (attempt < retries) await waitMs(120);
    }
  }
  throw lastError || new Error(`${label} failed`);
}

function openSessionDB() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return resolve(null);

    const request = indexedDB.open(SESSION_DB_NAME, 2);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION_DB_STORE)) {
        db.createObjectStore(SESSION_DB_STORE);
      }
      if (!db.objectStoreNames.contains(PHOTO_DB_STORE)) {
        db.createObjectStore(PHOTO_DB_STORE);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    request.onblocked = () => reject(new Error("IndexedDB database is blocked"));
  });
}

async function saveSessionToIndexedDB(session, generation = sessionWriteGeneration) {
  try {
    await withIndexedDBRetry("IndexedDB session backup", async () => {
      if (generation !== sessionWriteGeneration) return;
      const db = await openSessionDB();
      if (!db) return;
      try {
        if (generation !== sessionWriteGeneration) return;
        await new Promise((resolve, reject) => {
          const tx = db.transaction(SESSION_DB_STORE, "readwrite");
          tx.objectStore(SESSION_DB_STORE).put({
            session,
            saved_at: new Date().toISOString()
          }, SESSION_DB_RECORD);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error("IndexedDB session write failed"));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB session write aborted"));
        });
      } finally {
        try { db.close(); } catch {}
      }
    }, 1);
  } catch (error) {
    console.warn("[SVMS] IndexedDB backup failed after retry:", error);
  }
}


async function loadSessionFromIndexedDB() {
  try {
    return await withIndexedDBRetry("IndexedDB session restore", async () => {
      const db = await openSessionDB();
      if (!db) return [];
      try {
        const record = await new Promise((resolve, reject) => {
          const tx = db.transaction(SESSION_DB_STORE, "readonly");
          const req = tx.objectStore(SESSION_DB_STORE).get(SESSION_DB_RECORD);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error || new Error("IndexedDB session read failed"));
        });
        return Array.isArray(record?.session) ? record.session : [];
      } finally {
        try { db.close(); } catch {}
      }
    }, 1);
  } catch (error) {
    console.warn("[SVMS] IndexedDB restore failed after retry:", error);
    return [];
  }
}



async function clearSessionEverywhere() {
  // 讓較早啟動但尚未完成的 IndexedDB 背景寫入失效，避免清空後舊 Session 復活。
  sessionWriteGeneration += 1;

  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(SESSION_BACKUP_KEY);
  } catch (error) {
    console.warn("[SVMS] Local Storage clear failed:", error);
  }

  try {
    await withIndexedDBRetry("IndexedDB session clear", async () => {
      const db = await openSessionDB();
      if (!db) return;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(SESSION_DB_STORE, "readwrite");
          tx.objectStore(SESSION_DB_STORE).delete(SESSION_DB_RECORD);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error("IndexedDB session clear failed"));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB session clear aborted"));
        });
      } finally {
        try { db.close(); } catch {}
      }
    }, 1);
  } catch (error) {
    console.warn("[SVMS] IndexedDB clear failed after retry:", error);
  }

  updateSessionCounts();
}


function saveSession(session) {
  const normalized = Array.isArray(session) ? session : [];
  const payload = JSON.stringify(normalized);

  try {
    localStorage.setItem(SESSION_KEY, payload);
    localStorage.setItem(SESSION_BACKUP_KEY, payload);

    const verify = parseSession(localStorage.getItem(SESSION_KEY));
    if (verify.length !== normalized.length) {
      throw new Error("Local Storage verification failed");
    }
  } catch (error) {
    console.error("[SVMS] Local Storage save failed:", error);
    alert("今日巡店資料無法安全儲存，請先不要關閉頁面。");
  }

  const generation = ++sessionWriteGeneration;
  void saveSessionToIndexedDB(normalized, generation);
  updateSessionCounts();
}

async function recoverSessionIfNeeded() {
  const existing = getSession();
  if (existing.length) {
    const generation = ++sessionWriteGeneration;
    void saveSessionToIndexedDB(existing, generation);
    return existing;
  }

  const recovered = await loadSessionFromIndexedDB();
  if (!recovered.length) return [];

  try {
    const payload = JSON.stringify(recovered);
    localStorage.setItem(SESSION_KEY, payload);
    localStorage.setItem(SESSION_BACKUP_KEY, payload);
  } catch {}

  console.info(`[SVMS] Recovered ${recovered.length} visit(s) from IndexedDB backup.`);
  return recovered;
}

function updateSessionCounts() {
  const count = getSession().length;
  const homeSessionCount = $("#homeSessionCount");
  const sessionCount = $("#sessionCount");
  if (homeSessionCount) homeSessionCount.textContent = count;
  if (sessionCount) sessionCount.textContent = count;
}

function cleanForExport(update) {
  const copy = { ...update };
  delete copy.product_status;
  return Object.fromEntries(Object.entries(copy).filter(([key, value]) => {
    if (value === undefined || value === "") return false;
    if (["display", "distribution", "out_of_stock"].includes(key)) return true;
    if (["optimization", "monster_box", "new_slots"].includes(key)) return true;
    return true;
  }));
}

function renderSession() {
  const session = getSession();
  updateSessionCounts();
  $("#sessionEmpty").hidden = session.length > 0;
  $("#completeSessionButton").disabled = session.length === 0;

  const completeButton = $("#completeSessionButton");
  completeButton.disabled = session.length === 0;
  completeButton.textContent = "完成巡店・上傳到 Dropbox";

  let downloadButton = $("#downloadPendingBackupButton");
  if (!downloadButton) {
    downloadButton = document.createElement("button");
    downloadButton.id = "downloadPendingBackupButton";
    downloadButton.type = "button";
    downloadButton.className = completeButton.className;
    downloadButton.textContent = "下載更新檔案";
    completeButton.insertAdjacentElement("afterend", downloadButton);

    downloadButton.addEventListener("click", () => {
      const currentSession = getSession();
      if (!currentSession.length) return;

      const userName = getSvmsUserName();
      if (!userName) {
        alert("請先登入系統。");
        return;
      }

      const confirmed = confirm(
        `確定下載本次巡店更新檔？\n\n使用者：${userName}\n巡店：${currentSession.length} 間\n\n備註：若無法正常上傳 Dropbox，請將下載的更新檔案交給系統管理者處理。\n\n下載後不會清空今日巡店資料。`
      );
      if (!confirmed) return;

      downloadSessionBackupZip(currentSession, userName)
        .then(() => {
          alert("備援 ZIP 已下載。\n內含 pending_updates.json 與巡店照片。\n請將 ZIP 交給系統管理者處理。\n今日巡店資料仍保留。");
        })
        .catch(error => {
          console.error("[SVMS] Backup ZIP failed:", error);
          alert(`備援檔下載失敗：${error.message}`);
        });
    });
  }

  downloadButton.disabled = session.length === 0;
  downloadButton.textContent = "下載更新檔案";

  $("#sessionList").innerHTML = session.map(item => `<article class="session-item"><div><h3>${escapeHtml(item.store_name)}</h3><p>${escapeHtml(item.channel === "QIAOSEN" ? "喬森分布確認" : item.channel)}｜加入時間 ${escapeHtml(formatDateTime(item.added_at))}${item.photos?.length ? `｜照片 ${item.photos.length} 張` : ""}</p></div><div class="session-actions"><button type="button" data-edit="${item.id}">修改</button><button type="button" data-delete="${item.id}">刪除</button></div></article>`).join("");

  $$('[data-edit]').forEach(button => button.addEventListener("click", () => {
    const item = getSession().find(entry => entry.id === button.dataset.edit);
    if (!item) return;

    if (item.channel === "QIAOSEN") { void editQiaosen(item); return; }
    const sessionY27Id = text(item.update?.y27_store_id, "").trim();
    let store = sessionY27Id
      ? database.stores.find(entry => text(entry.y27_store_id, "").trim() === sessionY27Id)
      : null;
    if (!store && !sessionY27Id) {
      store = database.stores.find(entry => entry.store_name === item.store_name && (entry.channel === item.original_channel || (item.channel === "CVS" && entry.channel !== "GT")));
    }
    if (!store && sessionY27Id) {
      alert("原巡店資料對應的 Y27 店家識別碼已不存在於正式索引，為避免更新錯誤工作表，請重新搜尋店家確認。");
      return;
    }

    if (!store && item.channel === "CVS") {
      store = {
        channel: item.update.store_type || "",
        store_name: item.update.store_name,
        city: item.update.city || "",
        district: item.update.district || "",
        is_new_cvs: true
      };
    }

    if (store) openUpdate(store, item);
  }));

  $$('[data-delete]').forEach(button => button.addEventListener("click", () => {
    const item = getSession().find(entry => entry.id === button.dataset.delete);
    if (!item) return;

    const confirmed = confirm(
      `確定要刪除這筆今日巡店資料？\n\n店家：${item.store_name}\n\n刪除後將無法從今日巡店中復原。`
    );
    if (!confirmed) return;

    const next = getSession().filter(entry => entry.id !== button.dataset.delete);
    saveSession(next);
    void deleteAllSessionPhotoRecords([item]);
    renderSession();
  }));
}

function payloadSignature(payload) {
  const raw = JSON.stringify(payload);
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `v1_${(hash >>> 0).toString(16)}_${raw.length}`;
}

function getUploadedPhotoIds() {
  try {
    const parsed = JSON.parse(localStorage.getItem(UPLOADED_PHOTO_IDS_KEY) || "[]");
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function saveUploadedPhotoIds(ids) {
  try {
    localStorage.setItem(UPLOADED_PHOTO_IDS_KEY, JSON.stringify([...ids].slice(-500)));
  } catch {}
}

function markPhotoUploaded(id) {
  const ids = getUploadedPhotoIds();
  ids.add(id);
  saveUploadedPhotoIds(ids);
}

function forgetSessionUploadedPhotoIds(session) {
  const ids = getUploadedPhotoIds();
  for (const entry of allSessionPhotos(session)) ids.delete(entry.photo.id);
  saveUploadedPhotoIds(ids);
}

function buildPendingPayload(session) {
  const dates = session.map(item => item.update.visit_date).filter(Boolean).sort();
  const date = dates[0] || localDateISO();
  return {
    schema_version: "3.0",
    batch_id: `${date.replaceAll("-", "")}_mobile`,
    GT: session.filter(item => item.channel === "GT").map(item => cleanForExport(item.update)),
    CVS: session.filter(item => item.channel === "CVS").map(item => cleanForExport(item.update)),
    ...(session.some(item => item.channel === "QIAOSEN") ? { QIAOSEN: session.filter(item => item.channel === "QIAOSEN").map(item => cleanForExport(item.update)) } : {})
  };
}

function downloadJSON(payload, filename) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


// ===== SVMS CVS Product Analysis V2.1 - multi-month / MD / category =====
let productAnalysisManifest = null;
const productAnalysisMonthCache = new Map();

function installProductAnalysisModule() {
  const homeButton = $(".home-action");
  const homeView = $("#homeView");
  if (!homeButton || !homeView || $("#productAnalysisEntry")) return;

  const entry = document.createElement("button");
  entry.id = "productAnalysisEntry";
  entry.type = "button";
  entry.className = "home-action";
  entry.dataset.view = "productAnalysisView";
  entry.innerHTML = `<span>📊 品項分析</span><small>CVS 銷售排行</small>`;
  homeButton.parentElement.appendChild(entry);

  // Home UI order and labels: Search -> Today -> CVS Sales Analysis -> Settings.
  const homeActions = homeButton.parentElement;
  const searchAction = homeActions.querySelector('[data-view="searchView"]');
  const sessionAction = homeActions.querySelector('[data-view="sessionView"]');

  if (searchAction) searchAction.innerHTML = `<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">🔍</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>GT 店家查詢</strong><small style="color:#111;font-size:.88em;font-weight:400">傳統通路店家資訊、Y27 簽約</small></span></span>`;
  if (sessionAction) sessionAction.innerHTML = `<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">📅</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>今日巡店</strong><small style="color:#111;font-size:.88em;font-weight:400">管理今日巡店名單與更新進度</small></span></span>`;
  entry.innerHTML = `<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">📊</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>CVS 銷售分析</strong><small style="color:#111;font-size:.88em;font-weight:400">分析 CVS 銷售數據與門市排行</small></span></span>`;

  [searchAction, sessionAction, entry].filter(Boolean).forEach(action => homeActions.appendChild(action));

  const view = document.createElement("section");
  view.id = "productAnalysisView";
  view.className = "view";
  view.hidden = true;
  view.innerHTML = `<div class="card">
    <h2>📊 CVS 銷售分析</h2>
    <div class="form-grid">
      <div class="form-field"><label for="paChannel">1. 查詢門市類別</label><select id="paChannel"><option value="" selected disabled>--</option><option value="__ALL__">全部 CVS</option><option value="711">7-ELEVEN</option><option value="FM">FamilyMart</option><option value="HL">Hi-Life／萊爾富</option></select></div>
      <div class="form-field" style="position:relative">
        <label for="paStoreSearch">2. 單店查詢</label>
        <input id="paStoreSearch" type="search" placeholder="輸入店名後選擇門市" autocomplete="off">
        <div id="paStoreMatches" hidden style="position:absolute;left:0;right:0;top:100%;z-index:20;max-height:240px;overflow:auto;border:1px solid #d8dee8;border-radius:10px;background:#fff;box-shadow:0 6px 18px rgba(0,0,0,.12)"></div>
        <div id="paStoreSelected" class="form-help">尚未選擇門市</div>
      </div>
      <div class="form-field"><label for="paMdCode">3. MD 區域查詢</label><select id="paMdCode"><option value="" selected disabled>--</option><option value="__ALL__">全部 MD CODE</option></select></div>
      <div class="form-field"><label>4. 查詢月份</label>
        <button id="paMonthToggle" type="button" style="width:100%;display:flex;justify-content:space-between;align-items:center;border:1px solid #d8dee8;border-radius:10px;padding:12px;background:#fff;text-align:left;font:inherit;color:inherit">
          <span id="paMonthSummary">--</span><span aria-hidden="true">▼</span>
        </button>
        <div id="paMonthPanel" hidden style="margin-top:6px;border:1px solid #d8dee8;border-radius:10px;padding:6px 10px;background:#fff">
          <div id="paMonths"></div>
          <div style="margin-top:6px;display:flex;gap:6px">
            <button id="paMonthAll" type="button" class="secondary-button">全選</button>
            <button id="paMonthLatest" type="button" class="secondary-button">只選最新月</button>
            <button id="paMonthDone" type="button" class="secondary-button" style="margin-left:auto">確定</button>
          </div>
        </div>
      </div>
      <div class="form-field"><label for="paProduct">5. 單品查詢</label><select id="paProduct"><option value="" selected disabled>--</option><option value="__ALL__">全部品項</option></select></div>
      <div class="form-field"><label for="paCategory">6. 分類查詢</label><select id="paCategory"><option value="" selected disabled>--</option></select><div class="form-help">依英文品名第 1＋第 2 個單字自動歸類；至少 2 個品項相同才形成分類。</div></div>
    </div>
    <button id="paSearchButton" class="update-launch" type="button">查詢</button>
    <div id="paLoadStatus" class="form-help" style="margin-top:8px"></div>
    <div id="paResults" style="margin-top:16px"></div>
  </div>`;
  homeView.insertAdjacentElement("afterend", view);

  entry.addEventListener("click", async () => {
    showView("productAnalysisView", "CVS 銷售分析");
    await populateProductAnalysisFilters();
  });
  $("#paMonthToggle").addEventListener("click", () => {
    const panel = $("#paMonthPanel");
    panel.hidden = !panel.hidden;
  });
  $("#paMonthDone").addEventListener("click", () => {
    $("#paMonthPanel").hidden = true;
  });
  $("#paMonths").addEventListener("change", async () => {
    updatePaMonthSummary();
    await refreshProductAnalysisFilters();
  });
  $("#paMonthAll").addEventListener("click", async event => {
    event.preventDefault();
    $$("#paMonths input[type=checkbox]").forEach(el => { el.checked = true; });
    updatePaMonthSummary();
    await refreshProductAnalysisFilters();
  });
  $("#paMonthLatest").addEventListener("click", async event => {
    event.preventDefault();
    const boxes = $$("#paMonths input[type=checkbox]");
    boxes.forEach((el, i) => { el.checked = i === 0; });
    updatePaMonthSummary();
    await refreshProductAnalysisFilters();
  });
  $("#paChannel").addEventListener("change", async () => {
    $("#paStoreSearch").value = "";
    $("#paStoreMatches").hidden = true;
    clearPaSelectedStore();
    await refreshProductAnalysisFilters();
  });
  $("#paStoreSearch").addEventListener("input", () => {
    clearPaSelectedStore();
    clearTimeout(paStoreSearchTimer);
    paStoreSearchTimer = setTimeout(() => { void updatePaStoreMatches(); }, 180);
  });
  $("#paStoreSearch").addEventListener("keydown", event => {
    if (event.key === "Escape") $("#paStoreMatches").hidden = true;
  });
  $("#paMdCode").addEventListener("change", async () => { await refreshProductAndCategoryFilters(); });
  $("#paProduct").addEventListener("change", () => { if ($("#paProduct").value && $("#paProduct").value !== "__ALL__") $("#paCategory").value = ""; });
  $("#paCategory").addEventListener("change", () => { if ($("#paCategory").value) $("#paProduct").value = "__ALL__"; });
  $("#paSearchButton").addEventListener("click", () => { void renderProductAnalysis(); });
}

async function loadProductAnalysisManifest() {
  if (productAnalysisManifest) return productAnalysisManifest;
  const response = await fetch("data/product_analysis_manifest.json?v=20261004-y27", { cache: "no-store" });
  if (!response.ok) throw new Error(`product_analysis_manifest.json HTTP ${response.status}`);
  productAnalysisManifest = await response.json();
  return productAnalysisManifest;
}

async function loadProductAnalysisMonth(month) {
  if (!month) return null;
  if (productAnalysisMonthCache.has(month)) return productAnalysisMonthCache.get(month);
  const manifest = await loadProductAnalysisManifest();
  const item = (manifest.months || []).find(entry => entry.month === month);
  if (!item) throw new Error(`找不到 ${month} 品項分析資料`);
  const response = await fetch(`data/${item.file}?v=20261004-y27`, { cache: "no-store" });
  if (!response.ok) throw new Error(`${item.file} HTTP ${response.status}`);
  const data = await response.json();
  productAnalysisMonthCache.set(month, data);
  return data;
}

function paSelectedMonths() {
  return $$("#paMonths input[type=checkbox]:checked").map(el => el.value);
}

function updatePaMonthSummary() {
  const months = paSelectedMonths();
  const allCount = $$("#paMonths input[type=checkbox]").length;
  const summary = $("#paMonthSummary");
  if (!summary) return;
  if (!months.length) summary.textContent = "--";
  else if (months.length === allCount && allCount) summary.textContent = "全部月份";
  else summary.textContent = months.map(m => `${Number(m.slice(5,7))}月`).join("、");
}

async function paSelectedDatasets(useLatestWhenEmpty = false) {
  let months = paSelectedMonths();
  if (!months.length && useLatestWhenEmpty) {
    const manifest = await loadProductAnalysisManifest();
    const latest = (manifest.months || [])[0]?.month;
    if (latest) months = [latest];
  }
  return Promise.all(months.map(async month => ({ month, data: await loadProductAnalysisMonth(month) })));
}

function paCategoryKey(productName) {
  const words = String(productName || "").match(/[A-Za-z]+(?:[-'][A-Za-z]+)*/g) || [];
  if (words.length < 2) return "";
  return `${words[0].toUpperCase()} ${words[1].toUpperCase()}`;
}

function paCategoryMap(products) {
  const groups = new Map();
  for (const product of products) {
    const key = paCategoryKey(product);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(product);
  }
  for (const [key, items] of [...groups.entries()]) {
    if (items.length < 2) groups.delete(key);
  }
  return groups;
}

async function populateProductAnalysisFilters() {
  try {
    const manifest = await loadProductAnalysisManifest();
    const months = (manifest.months || []).map(item => item.month);
    $("#paMonths").innerHTML = months.map((m, i) => `<label style="display:flex;align-items:center;justify-content:space-between;min-height:34px;padding:3px 2px;cursor:pointer;border-bottom:1px solid #eef1f5"><span>${Number(m.slice(5,7))}月</span><input type="checkbox" value="${escapeHtml(m)}"  style="width:20px;height:20px;margin:0 2px 0 12px;flex:0 0 auto"></label>`).join("");
    updatePaMonthSummary();
    if (!months.length) {
      $("#paLoadStatus").textContent = "目前沒有品項分析資料。";
      return;
    }
    // Keep month UI at --, but use latest month only to build selectable MD/product/category options.
    const latestData = await loadProductAnalysisMonth(months[0]);
    const mdCodes = new Set();
    for (const row of (latestData.rows || [])) {
      const md = String(row[2] || "").trim();
      if (md) mdCodes.add(md);
    }
    const md = $("#paMdCode");
    const sortedMd = [...mdCodes].sort((a,b)=>a.localeCompare(b, "zh-Hant", {numeric:true}));
    md.innerHTML = `<option value="" selected disabled>--</option><option value="__ALL__">全部 MD CODE</option>${sortedMd.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
    await refreshProductAndCategoryFilters();
    $("#paLoadStatus").textContent = "請選擇查詢條件。";
  } catch (error) {
    console.error("[SVMS] Product analytics load failed:", error);
    $("#paLoadStatus").textContent = `分析資料載入失敗：${error.message}`;
  }
}

async function refreshProductAnalysisFilters() {
  const months = paSelectedMonths();
  if (!months.length) {
    $("#paLoadStatus").textContent = "請至少勾選一個月份。";
    return;
  }
  const status = $("#paLoadStatus");
  status.textContent = `載入 ${months.map(m => Number(m.slice(5,7)) + "月").join("、")}...`;
  const datasets = await paSelectedDatasets();
  const channelRaw = $("#paChannel")?.value || "";
  const channel = (channelRaw === "__ALL__" || channelRaw === "") ? "" : channelRaw;
  const mdCodes = new Set();
  let storeRows = 0;
  for (const { data } of datasets) {
    for (const row of (data.rows || [])) {
      if (channel && row[0] !== channel) continue;
      storeRows += 1;
      const md = String(row[2] || "").trim();
      if (md) mdCodes.add(md);
    }
  }
  const md = $("#paMdCode");
  const oldMd = md.value;
  const sortedMd = [...mdCodes].sort((a,b)=>a.localeCompare(b, "zh-Hant", {numeric:true}));
  md.innerHTML = `<option value="" disabled>--</option><option value="__ALL__">全部 MD CODE</option>${sortedMd.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
  if (oldMd === "") md.value = "";
  else if (oldMd === "__ALL__" || sortedMd.includes(oldMd)) md.value = oldMd;
  await refreshProductAndCategoryFilters();
  status.textContent = `已載入 ${months.length} 個月份｜${storeRows} 筆門市月資料`;
}

async function refreshProductAndCategoryFilters() {
  const datasets = await paSelectedDatasets(true);
  const channelRaw = $("#paChannel")?.value || "";
  const channel = (channelRaw === "__ALL__" || channelRaw === "") ? "" : channelRaw;
  const mdCodeRaw = $("#paMdCode")?.value || "";
  const mdCode = (mdCodeRaw === "__ALL__" || mdCodeRaw === "") ? "" : mdCodeRaw;
  const products = new Set();
  for (const { data } of datasets) {
    const usedIndexes = new Set();
    for (const row of (data.rows || [])) {
      if (channel && row[0] !== channel) continue;
      if (mdCode && String(row[2] || "") !== mdCode) continue;
      (row[3] || []).forEach((qty, i) => { if ((Number(qty) || 0) !== 0) usedIndexes.add(i); });
    }
    for (const i of usedIndexes) if ((data.products || [])[i]) products.add(data.products[i]);
  }
  const sortedProducts = [...products].sort((a,b)=>a.localeCompare(b, "en", {numeric:true}));
  const prod = $("#paProduct");
  const oldProd = prod.value;
  prod.innerHTML = `<option value="" disabled>--</option><option value="__ALL__">全部品項</option>${sortedProducts.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
  if (oldProd === "") prod.value = "";
  else if (oldProd === "__ALL__" || sortedProducts.includes(oldProd)) prod.value = oldProd;

  const categories = paCategoryMap(sortedProducts);
  const cat = $("#paCategory");
  const oldCat = cat.value;
  cat.innerHTML = `<option value="" disabled>--</option>${[...categories.keys()].sort().map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
  if (oldCat === "") cat.value = "";
  else if (categories.has(oldCat)) cat.value = oldCat;
}

function paStoreDetailsHtml(item, selectedProducts) {
  const rows = selectedProducts.map(name => ({
    name,
    qty: item.productTotals.get(name) || 0
  })).sort((a,b) => b.qty - a.qty || a.name.localeCompare(b.name, "en"));
  return `<details style="margin-top:8px"><summary style="cursor:pointer;font-weight:700">查看品項明細</summary>
    <div class="compact-info-list" style="margin-top:8px">${rows.map(r => `<div class="compact-info-row"><span>${escapeHtml(r.name)}</span><strong>${escapeHtml(formatQty(r.qty))}</strong></div>`).join("")}
    <div class="compact-info-row"><span>門市合計</span><strong>${escapeHtml(formatQty(item.qty))}</strong></div></div>
  </details>`;
}

let paSelectedStore = null;
let paStoreSearchTimer = null;

function clearPaSelectedStore() {
  paSelectedStore = null;
  const status = $("#paStoreSelected");
  if (status) status.textContent = "尚未選擇門市";
}

async function updatePaStoreMatches() {
  const input = $("#paStoreSearch");
  const box = $("#paStoreMatches");
  if (!input || !box) return;
  const query = input.value.trim();
  if (!query) {
    box.hidden = true;
    box.innerHTML = "";
    clearPaSelectedStore();
    return;
  }

  const channelRaw = $("#paChannel")?.value || "";
  const channel = (channelRaw === "__ALL__" || channelRaw === "") ? "" : channelRaw;
  const datasets = await paSelectedDatasets(true);
  const found = new Map();

  for (const { data } of datasets) {
    for (const row of (data.rows || [])) {
      if (channel && row[0] !== channel) continue;
      if (!paStoreNameMatch(row[1], query)) continue;
      const key = `${row[0]}\u0001${row[1]}`;
      if (!found.has(key)) found.set(key, { channel: String(row[0] || ""), store_name: String(row[1] || "") });
      if (found.size >= 12) break;
    }
    if (found.size >= 12) break;
  }

  const rows = [...found.values()];
  if (!rows.length) {
    box.innerHTML = `<div style="padding:11px 12px;color:#667085">找不到符合的門市</div>`;
  } else {
    box.innerHTML = rows.map((store, i) =>
      `<button type="button" data-pa-store="${i}" style="display:block;width:100%;padding:11px 12px;border:0;border-bottom:1px solid #eef1f5;background:#fff;text-align:left;font:inherit;cursor:pointer"><strong>${escapeHtml(store.store_name)}</strong><small style="display:block;margin-top:2px;color:#667085">${escapeHtml(store.channel)}</small></button>`
    ).join("");
    box.querySelectorAll("[data-pa-store]").forEach(button => {
      button.addEventListener("click", () => {
        const store = rows[Number(button.dataset.paStore)];
        paSelectedStore = store;
        input.value = store.store_name;
        $("#paStoreSelected").textContent = `已選擇：${store.store_name}`;
        box.hidden = true;
        box.innerHTML = "";
      });
    });
  }
  box.hidden = false;
}

function paStoreNameMatch(name, query) {
  const normalize = value => String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/^7[- ]?11/, "711")
    .replace(/^familymart/i, "fm");
  return normalize(name).includes(normalize(query));
}

async function renderProductAnalysis() {
  const months = paSelectedMonths();
  if (!months.length) return alert("請至少勾選一個查詢月份。");
  const datasets = await paSelectedDatasets();
  const storeQuery = String($("#paStoreSearch")?.value || "").trim();
  if (storeQuery && !paSelectedStore) return alert("請從單店查詢的建議清單中點選一間門市。");
  if (paSelectedStore) {
    const matches = new Map();

    for (const { month, data } of datasets) {
      const products = data.products || [];
      for (const row of (data.rows || [])) {
        if (String(row[0] || "") !== paSelectedStore.channel) continue;
        if (String(row[1] || "") !== paSelectedStore.store_name) continue;
        const key = `${row[0]}\u0001${row[1]}`;
        let store = matches.get(key);
        if (!store) {
          store = {
            channel: String(row[0] || ""),
            store_name: String(row[1] || ""),
            mdCodes: new Set(),
            total: 0,
            productTotals: new Map(),
            monthTotals: new Map()
          };
          matches.set(key, store);
        }
        const md = String(row[2] || "").trim();
        if (md) store.mdCodes.add(md);
        let monthTotal = store.monthTotals.get(month) || 0;
        const qtys = row[3] || [];
        products.forEach((name, i) => {
          const qty = Number(qtys[i] || 0) || 0;
          store.total += qty;
          monthTotal += qty;
          store.productTotals.set(name, (store.productTotals.get(name) || 0) + qty);
        });
        store.monthTotals.set(month, monthTotal);
      }
    }

    if (!matches.size) {
      $("#paResults").innerHTML = `<div class="sales-empty">找不到「${escapeHtml(storeQuery)}」的銷售資料。</div>`;
      return;
    }

    const allMatches = [...matches.values()];
    const exactMatches = allMatches.filter(store => store.store_name.trim().toLowerCase() === storeQuery.toLowerCase());
    const stores = (exactMatches.length ? exactMatches : allMatches)
      .sort((a,b) => b.total - a.total || a.store_name.localeCompare(b.store_name, "zh-Hant"));
    const monthLabel = months.length === 1
      ? `${Number(months[0].slice(5,7))}月`
      : months.map(m => Number(m.slice(5,7))).sort((a,b)=>a-b).join("、") + "月";

    $("#paResults").innerHTML = stores.map(store => {
      const productRows = [...store.productTotals.entries()]
        .filter(([,qty]) => qty !== 0)
        .sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"));
      const monthRows = [...store.monthTotals.entries()]
        .sort((a,b) => a[0].localeCompare(b[0]))
        .map(([month, qty]) => `<div class="compact-info-row"><span>${Number(month.slice(5,7))}月</span><strong>${escapeHtml(formatQty(qty))}</strong></div>`).join("");

      return `<section class="section">
        <h3>🏪 ${escapeHtml(store.store_name)}</h3>
        <div class="compact-info-list">
          <div class="compact-info-row"><span>查詢月份</span><strong>${escapeHtml(monthLabel)}</strong></div>
          <div class="compact-info-row"><span>門市類別</span><strong>${escapeHtml(store.channel || "--")}</strong></div>
          <div class="compact-info-row"><span>MD CODE</span><strong>${escapeHtml([...store.mdCodes].join("、") || "--")}</strong></div>
          <div class="compact-info-row"><span>門市總銷量</span><strong>${escapeHtml(formatQty(store.total))}</strong></div>
        </div>
      </section>
      ${store.monthTotals.size > 1 ? `<section class="section"><h3>📅 月份銷售</h3><div class="compact-info-list">${monthRows}</div></section>` : ""}
      <section class="section">
        <h3>🏆 全部品項銷售明細</h3>
        ${productRows.length
          ? `<ol class="cvs-top-products">${productRows.map(([name,qty]) => `<li><span>${escapeHtml(name)}</span><strong>${escapeHtml(formatQty(qty))}</strong></li>`).join("")}</ol>`
          : `<div class="sales-empty">此門市在所選月份沒有品項銷售資料。</div>`}
      </section>`;
    }).join("");
    return;
  }

  const channelRaw = $("#paChannel").value;
  const mdCodeRaw = $("#paMdCode").value;
  const productRaw = $("#paProduct").value;
  const categoryRaw = $("#paCategory").value;
  if (!channelRaw || !mdCodeRaw || !productRaw) return alert("區域查詢請完成門市類別、MD 區域、月份與單品查詢條件。");
  const channel = channelRaw === "__ALL__" ? "" : channelRaw;
  const mdCode = mdCodeRaw === "__ALL__" ? "" : mdCodeRaw;
  const product = productRaw === "__ALL__" ? "" : productRaw;
  const category = categoryRaw || "";

  const productNames = new Set();
  for (const { data } of datasets) for (const name of (data.products || [])) productNames.add(name);
  const categoryGroups = paCategoryMap([...productNames]);
  const selectedProducts = product ? [product] : (category ? (categoryGroups.get(category) || []) : [...productNames]);
  const totals = new Map(selectedProducts.map(name => [name, { name, total: 0, sellingKeys: new Set() }]));
  const storeTotals = new Map();
  const filteredStoreKeys = new Set();

  for (const { data } of datasets) {
    const indexByProduct = new Map((data.products || []).map((name, i) => [name, i]));
    for (const row of (data.rows || [])) {
      if (channel && row[0] !== channel) continue;
      if (mdCode && String(row[2] || "") !== mdCode) continue;
      const storeKey = `${row[0]}\u0001${row[1]}`;
      filteredStoreKeys.add(storeKey);
      let selectedQty = 0;
      let current = storeTotals.get(storeKey);
      if (!current) {
        current = { channel: row[0], store_name: row[1], md_code: row[2], qty: 0, productTotals: new Map() };
        storeTotals.set(storeKey, current);
      }
      for (const name of selectedProducts) {
        const idx = indexByProduct.get(name);
        if (idx === undefined) continue;
        const qty = Number((row[3] || [])[idx]) || 0;
        selectedQty += qty;
        current.productTotals.set(name, (current.productTotals.get(name) || 0) + qty);
        const item = totals.get(name);
        item.total += qty;
        if (qty > 0) item.sellingKeys.add(storeKey);
      }
      current.qty += selectedQty;
    }
  }

  const monthLabel = months.length === 1 ? `${Number(months[0].slice(5,7))}月` : months.map(m => Number(m.slice(5,7))).sort((a,b)=>a-b).join("、") + "月";
  const scopeLabel = `${monthLabel}｜${escapeHtml(channel || "全部 CVS")}｜${escapeHtml(mdCode || "全部 MD CODE")}`;

  // Category mode: rank stores first; each store can expand to show the series breakdown.
  if (category && !product) {
    const ranking = [...storeTotals.values()].sort((a,b) => b.qty - a.qty || a.store_name.localeCompare(b.store_name, "zh-Hant"));
    const selling = ranking.filter(r => r.qty > 0);
    const total = selling.reduce((sum,r)=>sum+r.qty,0);
    const avg = selling.length ? total / selling.length : 0;
    $("#paResults").innerHTML = `<section class="section"><h3>${scopeLabel}｜品類 ${escapeHtml(category)}</h3>
      <div class="compact-info-list"><div class="compact-info-row"><span>總銷量</span><strong>${escapeHtml(formatQty(total))}</strong></div><div class="compact-info-row"><span>銷售門市數</span><strong>${selling.length}</strong></div><div class="compact-info-row"><span>平均店銷</span><strong>${escapeHtml(formatQty(avg))}</strong></div><div class="compact-info-row"><span>篩選門市數</span><strong>${ranking.length}</strong></div></div></section>
      <section class="section"><h3>🏆 門市銷售排行榜</h3>${ranking.length ? `<ol class="cvs-top-products">${ranking.map(r=>`<li style="display:block"><div style="display:flex;justify-content:space-between;gap:12px"><span>${escapeHtml(r.store_name)} <small>${escapeHtml(r.channel)}${r.md_code ? `｜MD ${escapeHtml(r.md_code)}` : ""}</small></span><strong>${escapeHtml(formatQty(r.qty))}</strong></div>${paStoreDetailsHtml(r, selectedProducts)}</li>`).join("")}</ol>` : `<div class="sales-empty">沒有符合條件的門市</div>`}</section>`;
    return;
  }

  // All-products mode: rank stores, and expand each store to show its product breakdown.
  if (!product) {
    const ranking = [...storeTotals.values()].sort((a,b) => b.qty - a.qty || a.store_name.localeCompare(b.store_name, "zh-Hant"));
    const selling = ranking.filter(r => r.qty > 0);
    const total = selling.reduce((sum,r)=>sum+r.qty,0);
    const avg = selling.length ? total / selling.length : 0;
    const activeProductCount = [...totals.values()].filter(item => item.total !== 0).length;
    $("#paResults").innerHTML = `<section class="section"><h3>${scopeLabel}｜全部品項</h3>
      <div class="compact-info-list"><div class="compact-info-row"><span>總銷量</span><strong>${escapeHtml(formatQty(total))}</strong></div><div class="compact-info-row"><span>銷售門市數</span><strong>${selling.length}</strong></div><div class="compact-info-row"><span>平均店銷</span><strong>${escapeHtml(formatQty(avg))}</strong></div><div class="compact-info-row"><span>品項數</span><strong>${activeProductCount}</strong></div></div></section>
      <section class="section"><h3>🏆 門市銷售排行榜</h3>${ranking.length ? `<ol class="cvs-top-products">${ranking.map(r=>`<li style="display:block"><div style="display:flex;justify-content:space-between;gap:12px"><span>${escapeHtml(r.store_name)} <small>${escapeHtml(r.channel)}${r.md_code ? `｜MD ${escapeHtml(r.md_code)}` : ""}</small></span><strong>${escapeHtml(formatQty(r.qty))}</strong></div>${paStoreDetailsHtml(r, selectedProducts)}</li>`).join("")}</ol>` : `<div class="sales-empty">沒有符合條件的門市</div>`}</section>`;
    return;
  }

  // Single product mode keeps store ranking.
  const ranking = [...storeTotals.values()].sort((a,b) => b.qty - a.qty || a.store_name.localeCompare(b.store_name, "zh-Hant"));
  const selling = ranking.filter(r => r.qty > 0);
  const total = selling.reduce((sum,r)=>sum+r.qty,0);
  const avg = selling.length ? total / selling.length : 0;
  $("#paResults").innerHTML = `<section class="section"><h3>${scopeLabel}｜${escapeHtml(product)}</h3>
    <div class="compact-info-list"><div class="compact-info-row"><span>總銷量</span><strong>${escapeHtml(formatQty(total))}</strong></div><div class="compact-info-row"><span>銷售門市數</span><strong>${selling.length}</strong></div><div class="compact-info-row"><span>平均店銷</span><strong>${escapeHtml(formatQty(avg))}</strong></div><div class="compact-info-row"><span>篩選門市數</span><strong>${ranking.length}</strong></div></div></section>
    <section class="section"><h3>🏆 門市銷售排行榜</h3>${ranking.length ? `<ol class="cvs-top-products">${ranking.map(r=>`<li><span>${escapeHtml(r.store_name)} <small>${escapeHtml(r.channel)}${r.md_code ? `｜MD ${escapeHtml(r.md_code)}` : ""}</small></span><strong>${escapeHtml(formatQty(r.qty))}</strong></li>`).join("")}</ol>` : `<div class="sales-empty">沒有符合條件的門市</div>`}</section>`;
}

async function initialize() {
  await recoverSessionIfNeeded();

  try {
    const getJSON = async (name) => {
      const response = await fetch(`data/${name}?v=20261215-v11`, {cache:"no-store"});
      if (!response.ok) throw new Error(`${name} HTTP ${response.status}`);
      return response.json();
    };
    const manifest = await getJSON("stores_index.json");
    if (manifest.schema_version !== "11-split") throw new Error("請先完成 V11 索引發布");
    const [gt,cvs,sales,catalog] = await Promise.all([
      getJSON("gt_index.json"), getJSON("cvs_index.json"),
      getJSON("cvs_sales_index.json"), getJSON("product_catalog.json")
    ]);
    if (![gt,cvs,sales].every(p=>p.generated_at===manifest.generated_at)) throw new Error("索引版本不一致，請重新整理");
    if (gt.stores.length!==manifest.gt_count || cvs.stores.length!==manifest.cvs_count || sales.store_count!==cvs.stores.length) throw new Error("索引筆數不一致");
    const seenSales = new Set();
    for (const [i,record] of sales.sales) {
      if (!Number.isInteger(i) || i<0 || i>=cvs.stores.length || seenSales.has(i)) throw new Error("CVS 銷售索引異常");
      seenSales.add(i); cvs.stores[i].cvs_sales = record;
    }
    database = {...manifest, stores:[...cvs.stores,...gt.stores]};
    productCatalog = catalog;

    const generated = database.generated_at ? database.generated_at.replace("T", " ") : "—";
    $("#syncStatus").textContent = `正式索引：${database.store_count || database.stores.length} 家｜更新 ${generated}`;
  } catch (error) {
    $("#syncStatus").textContent = "資料載入失敗";
    alert(error.message);
  }

  updateSessionCounts();
  installProductAnalysisModule();
  installQiaosen();
  const gtButton = $('[data-view="searchView"]');
  const cvsButton = document.createElement("button");
  cvsButton.type = "button";
  cvsButton.className = "home-action";
  cvsButton.id = "cvsSearchEntry";
  cvsButton.innerHTML = `<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">🏪</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>CVS 店家查詢</strong><small style="color:#111;font-size:.88em;font-weight:400">便利商店資訊、銷售紀錄及巡店</small></span></span>`;
  gtButton.after(cvsButton);
  cvsButton.addEventListener("click", () => openChannelSearch("CVS"));
  installTeamView();
}

function openChannelSearch(channel) {
  searchChannel = channel;
  currentStore = null;
  $("#storeQuery").value = "";
  $("#storeQuery").placeholder = channel === "GT" ? "輸入 GT 店家名稱" : "輸入 CVS 門市名稱";
  $('label[for="storeQuery"]').textContent = channel === "GT" ? "GT 店家名稱" : "CVS 門市名稱";
  $("#results").innerHTML = ""; $("#results").hidden = true;
  $("#suggestions").innerHTML = ""; $("#suggestions").hidden = true;
  $("#emptyState").hidden = false;
  showView("searchView", searchTitle());
}

$$(".home-action").forEach(button => button.addEventListener("click", () => {
  if (button.dataset.view === "searchView") { openChannelSearch("GT"); return; }
  const titles = { searchView: "查詢店家", sessionView: "今日巡店" };
  showView(button.dataset.view, titles[button.dataset.view]);
}));

$("#backButton").addEventListener("click", () => { if (!tvBack()) showView("homeView", "首頁"); });
$("#searchButton").addEventListener("click", () => renderMatches(searchStores($("#storeQuery").value.trim())));
$("#storeQuery").addEventListener("keydown", event => {
  if (event.key === "Enter") renderMatches(searchStores(event.target.value.trim()));
});

$("#storeQuery").addEventListener("input", event => {
  const query = event.target.value.trim();
  const matches = query ? searchStores(query, 6) : [];

  $("#suggestions").hidden = !matches.length;
  $("#suggestions").innerHTML = matches.map((store, index) => `<button class="suggestion" data-index="${index}" type="button"><span>${escapeHtml(store.channel === "GT" ? gtDisplayName(store) : store.store_name)}</span><small>${escapeHtml(store.channel === "GT" ? `GT｜${gtSearchDetails(store)}` : text(store.channel))}</small></button>`).join("");

  $$(".suggestion").forEach(button => button.addEventListener("click", () => {
    const store = matches[Number(button.dataset.index)];
    $("#storeQuery").value = store.store_name;
    renderStore(store);
  }));
});

$("#cancelUpdateButton").addEventListener("click", async () => {
  await cleanupUncommittedPhotoDraft();
  if ($("#updateChannel").value === "QIAOSEN") showView("qiaosenView", "喬森分布確認");
  else { searchChannel = $("#updateChannel").value === "GT" ? "GT" : "CVS"; showView("searchView", searchTitle()); }
});

function sameSessionStore(entry, update, channel) {
  if (!entry || !update) return false;
  if (entry.channel !== channel) return false;
  if ((entry.update?.visit_date || "") !== (update.visit_date || "")) return false;

  const entryName = entry.update?.store_name || entry.store_name || "";
  const updateName = update.store_name || "";

  if (channel === "QIAOSEN") return entry.update.qiaosen_row === update.qiaosen_row;
  if (channel === "GT") {
    const entryY27 = String(entry.update?.y27_store_id || "").trim();
    const updateY27 = String(update.y27_store_id || "").trim();
    if (entryY27 || updateY27) {
      return !!entryY27 && !!updateY27 && entryY27 === updateY27;
    }
    const entryCustomerId = String(entry.update?.distributor_customer_id || "").trim().toUpperCase();
    const updateCustomerId = String(update.distributor_customer_id || "").trim().toUpperCase();
    const entryDistributor = normalize(entry.update?.distributor || "");
    const updateDistributor = normalize(update.distributor || "");

    if (entryCustomerId || updateCustomerId) {
      return !!entryCustomerId && !!updateCustomerId
        && entryCustomerId === updateCustomerId
        && (!entryDistributor || !updateDistributor || entryDistributor === updateDistributor);
    }

    return normalize(entryName) === normalize(updateName);
  }

  const entryType = (entry.update?.store_type || entry.original_channel || "").toUpperCase();
  const updateType = (update.store_type || "").toUpperCase();

  return normalize(entryName) === normalize(updateName)
    && (!entryType || !updateType || entryType === updateType);
}

$("#visitUpdateForm").addEventListener("submit", async event => {
  event.preventDefault();

  const channel = $("#updateChannel").value;
  const update = channel === "QIAOSEN" ? collectQiaosen() : channel === "GT" ? collectGT() : collectCVS();

  if (!update.visit_date || !update.store_name) {
    return alert("巡店日期與店家名稱不可空白。");
  }

  if (channel === "CVS" && !update.store_type) {
    return alert("新增 CVS 店家時，請選擇門市類別（711／FM／HL／OK）。");
  }

  const session = getSession();
  const editingId = $("#editingSessionId").value;

  const item = {
    id: editingId || (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`),
    store_name: update.store_name,
    channel,
    original_channel: currentStore.channel,
    added_at: editingId
      ? (session.find(entry => entry.id === editingId)?.added_at || new Date().toISOString())
      : new Date().toISOString(),
    photos: currentPhotoDraft.map(photo => ({ ...photo })),
    update
  };

  let next;
  let duplicateReplaced = false;

  if (editingId) {
    next = session.map(entry => entry.id === editingId ? item : entry);
  } else {
    const duplicateIndex = session.findIndex(entry => sameSessionStore(entry, update, channel));

    if (duplicateIndex >= 0) {
      const existing = session[duplicateIndex];
      const confirmed = confirm(
        `今日巡店已有此店家資料。\n\n店家：${update.store_name}\n日期：${update.visit_date}\n\n是否以本次內容更新原資料？`
      );
      if (!confirmed) return;

      const mergedPhotos = [
        ...(Array.isArray(existing.photos) ? existing.photos : []),
        ...item.photos
      ].filter((photo, index, all) => all.findIndex(other => other.id === photo.id) === index);

      const replacement = {
        ...item,
        id: existing.id,
        added_at: existing.added_at || item.added_at,
        photos: mergedPhotos,
        updated_at: new Date().toISOString()
      };

      next = session.map((entry, index) => index === duplicateIndex ? replacement : entry);
      duplicateReplaced = true;
    } else {
      next = [...session, item];
    }
  }

  saveSession(next);

  if (editingId) {
    const keptIds = new Set(item.photos.map(photo => photo.id));
    const removedIds = [...currentPhotoOriginalIds].filter(id => !keptIds.has(id));
    void Promise.all(removedIds.map(deletePhotoRecord));
  }

  currentPhotoDraft = [];
  currentPhotoOriginalIds = new Set();
  revokePhotoPreviewUrls();

  // SVMS_CLEAR_SEARCH_AFTER_VISIT_V1
  // 完成巡店後清空上一間店，回到查詢頁時可直接輸入下一間。
  const storeQuery = $("#storeQuery");
  if (storeQuery) storeQuery.value = "";

  const results = $("#results");
  if (results) {
    results.innerHTML = "";
    results.hidden = true;
  }

  const suggestions = $("#suggestions");
  if (suggestions) {
    suggestions.innerHTML = "";
    suggestions.hidden = true;
  }

  const emptyState = $("#emptyState");
  if (emptyState) emptyState.hidden = false;

  currentStore = null;

  alert(
    editingId
      ? "今日巡店資料已修改。"
      : duplicateReplaced
        ? "已更新今日巡店原有店家資料。"
        : "已加入今日巡店。"
  );
  showView("homeView", "首頁");
});

$("#completeSessionButton").addEventListener("click", async () => {
  const session = getSession();
  if (!session.length) return;

  const userName = getSvmsUserName();
  if (!userName) {
    alert("請先登入系統。");
    return;
  }

  const pendingPayload = buildPendingPayload(session);
  const taskCounts = {GT: pendingPayload.GT.length, CVS: pendingPayload.CVS.length, QIAOSEN: (pendingPayload.QIAOSEN || []).length};
  if (Object.values(taskCounts).reduce((a,b)=>a+b,0) !== session.length) {
    alert("任務筆數不符，停止上傳並保留今日巡店。"); return;
  }
  pendingPayload.task_counts = taskCounts;
  const signature = payloadSignature(pendingPayload);
  const lastUploadedSignature = localStorage.getItem(LAST_UPLOAD_SIGNATURE_KEY) || "";
  const jsonAlreadyUploaded = signature === lastUploadedSignature;

  const totalPhotos = allSessionPhotos(session).length;
  const confirmed = confirm(
    `確定完成巡店並上傳到 Dropbox？\n\n使用者：${userName}\n巡店：${session.length} 間\nGT／簽約：${taskCounts.GT}｜CVS：${taskCounts.CVS}｜喬森：${taskCounts.QIAOSEN}\n照片：${totalPhotos} 張` +
    (jsonAlreadyUploaded
      ? `\n\n此批巡店資料先前已成功上傳，系統會跳過重複 JSON，只補傳尚未完成的照片。`
      : `\n\n巡店 JSON 成功上傳後會留下完成標記，避免同一批資料重複上傳。`)
  );
  if (!confirmed) return;

  const button = $("#completeSessionButton");
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = "準備上傳...";

  try {
    if (!jsonAlreadyUploaded) {
      button.textContent = "巡店資料上傳中...";
      const jsonResult = await uploadTeamPending(pendingPayload);
      if (!jsonResult) {
        button.disabled = false;
        button.textContent = originalText || "完成巡店・上傳到 Dropbox";
        return;
      }
      localStorage.setItem(LAST_UPLOAD_SIGNATURE_KEY, signature);
    } else {
      button.textContent = "巡店資料已確認上傳...";
    }

    const photoEntries = allSessionPhotos(session);
    if (photoEntries.length) {
      await uploadAllSessionPhotos(session, userName, (done, total) => {
        button.textContent = `照片上傳 ${done}/${total}...`;
      });
    }

    await deleteAllSessionPhotoRecords(session);
    forgetSessionUploadedPhotoIds(session);
    await clearSessionEverywhere();
    renderSession();

    alert(
      `Dropbox 上傳完成。\n巡店：${session.length} 間\n照片：${photoEntries.length} 張\n\n今日巡店資料已清空。`
    );
  } catch (error) {
    console.error("[SVMS] Combined upload failed:", error);
    alert(
      `上傳尚未全部完成：${error.message}\n\n若巡店 JSON 已成功，系統已記錄完成標記；再次按上傳時不會重複送出同一批 JSON，只會繼續補傳照片。`
    );
    button.disabled = false;
    button.textContent = originalText || "完成巡店・上傳到 Dropbox";
  }
});

document.addEventListener("click", event => {
  if (!event.target.closest(".search-panel")) $("#suggestions").hidden = true;
});


let qiaosenData = null;
async function loadQiaosen() {
  if (!qiaosenData) { const r = await fetch('data/qiaosen_index.json?v=20261203-v8', {cache:'no-store'}); if (!r.ok) throw Error('喬森索引載入失敗'); qiaosenData = await r.json(); }
  return qiaosenData;
}
function installQiaosen() {
  const btn=document.createElement('button'); btn.type='button'; btn.className='home-action'; btn.innerHTML='<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">📋</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>喬森分布確認</strong><small style="color:#111;font-size:.88em;font-weight:400">確認商品陳列與分布狀況</small></span></span>';
  $('[data-view="searchView"]').after(btn);
  const view=document.createElement('section'); view.id='qiaosenView'; view.className='view'; view.hidden=true;
  view.innerHTML='<section class="search-panel"><label for="qSearch">店名、地址或負責人</label><div class="search-row"><input id="qSearch" type="search" autocomplete="off" placeholder="輸入店名、地址或負責人"><button id="qSearchButton" type="button">查詢</button></div></section><div id="qResults" class="results q-results"></div>';
  $('main').append(view);
  btn.onclick=async()=>{try {await loadQiaosen(); showView('qiaosenView','喬森分布確認'); renderQiaosen();}catch(e){alert(e.message);}};
  $('#qSearch').oninput=renderQiaosen; $('#qSearchButton').onclick=renderQiaosen; $('#qSearch').onkeydown=e=>{if(e.key==='Enter')renderQiaosen();};
}
function renderQiaosen(){
 const q=normalize($('#qSearch').value); const matches=qiaosenData.stores.filter(s=>!q||normalize(s.store_name+' '+s.address+' '+s.owner).includes(q)).slice(0,60);
 $('#qResults').innerHTML=matches.map(s=>`<article class="card q-store"><h3>${escapeHtml(s.store_name)}</h3><p>${escapeHtml(s.address)}</p><p>負責人：${escapeHtml(s.owner||'-')}${s.invalid?'｜無效標記 '+escapeHtml(s.invalid):''}</p><button class="update-launch" type="button" data-qrow="${s.row}">分布更新</button></article>`).join('') || '<div class="empty-state">找不到符合的店家</div>';
 $$('[data-qrow]').forEach(b=>b.onclick=()=>openQiaosen(qiaosenData.stores.find(s=>s.row===Number(b.dataset.qrow))));
}
async function editQiaosen(item){try{await loadQiaosen(); const s=qiaosenData.stores.find(s=>s.row===item.update.qiaosen_row&&s.store_name===item.store_name); if(!s)throw Error('店家索引已變更'); await openQiaosen(s,item);}catch(e){alert(e.message);}}
async function openQiaosen(s,item=null){
 await cleanupUncommittedPhotoDraft(); currentStore={...s,channel:'QIAOSEN'}; const u=item?.update||{};
 $('#updateChannel').value='QIAOSEN'; $('#editingSessionId').value=item?.id||''; $('#updateStoreTitle').textContent=s.store_name+'｜喬森分布確認';
 $('#updateFields').innerHTML=`<div class="q-update"><p class="q-address">${escapeHtml(s.address)}｜${escapeHtml(s.owner||'-')}</p><div class="form-field"><label for="visit_date">巡店日期</label><input id="visit_date" type="date" required value="${escapeHtml(u.visit_date||localDateISO())}"></div><p class="form-help">V：陳列及分布；D：僅分布。未選不更新。</p><div class="q-table"><div class="q-product q-heading"><span>商品名稱</span><span>V</span><span>D</span></div>`+qiaosenData.products.map((p,i)=>`<div class="q-product" data-qline="${i}"><span class="q-name">${escapeHtml(p)}<button type="button" class="q-clear" data-qclear="${i}">清除原值</button></span><input type="hidden" data-qproduct="${i}" value="${escapeHtml(u.qiaosen_products?.[p]||'')}">${['V','D'].map(v=>`<button type="button" class="q-mark" data-qmark="${v}" aria-label="${escapeHtml(p)} ${v}" aria-pressed="false">${v}</button>`).join('')}</div>`).join('')+`</div><h3>本次分布統計</h3><div id="qCounts" class="q-counts"></div><div class="form-field"><label for="qNote">備註</label><textarea id="qNote" rows="4" placeholder="輸入店家備註">${escapeHtml(u.qiaosen_clear_note ? '' : (u.qiaosen_note ?? s.note ?? ''))}</textarea><label><input type="checkbox" id="qClearNote" ${u.qiaosen_clear_note ? 'checked' : ''}> 清除原有備註</label></div></div>`+photoSectionHTML();
 const note=$('#qNote'), clearNote=$('#qClearNote');
 note.oninput=()=>{clearNote.checked=!note.value.trim();};
 clearNote.onchange=()=>{if(clearNote.checked)note.value='';};
 const count=()=>{const fields=$$('[data-qproduct]'); $('#qCounts').innerHTML=`<span>陳列 <strong>${fields.filter(x=>x.value==='V').length}</strong></span><span>分布 <strong>${fields.filter(x=>['V','D'].includes(x.value)).length}</strong></span>`;};
 $$('[data-qline]').forEach(row=>{const field=row.querySelector('[data-qproduct]'); const buttons=[...row.querySelectorAll('[data-qmark]')]; const clear=row.querySelector('[data-qclear]'); const refresh=()=>{buttons.forEach(btn=>btn.setAttribute('aria-pressed',String(field.value===btn.dataset.qmark)));clear.textContent=field.value==='X'?'已選清除（取消）':'清除原值';clear.setAttribute('aria-pressed',String(field.value==='X'));count();}; buttons.forEach(btn=>btn.onclick=()=>{field.value=field.value===btn.dataset.qmark?'':btn.dataset.qmark;refresh();});clear.onclick=()=>{field.value=field.value==='X'?'':'X';refresh();};refresh();}); count(); showView('updateView','喬森分布更新'); await preparePhotoDraft(item);
}
function collectQiaosen(){return {visit_date:$('#visit_date').value,store_name:currentStore.store_name,qiaosen_row:currentStore.row,address:currentStore.address,...($('#qClearNote').checked ? {qiaosen_clear_note:true} : ($('#qNote').value.trim() && $('#qNote').value.trim()!==String(currentStore.note??'').trim() ? {qiaosen_note:$('#qNote').value.trim()} : {})),qiaosen_products:Object.fromEntries($$('[data-qproduct]').filter(x=>x.value).map(x=>[qiaosenData.products[Number(x.dataset.qproduct)],x.value]))};}

// ===== SVMS V12 Team View (read-only, on-demand, no external libraries) =====
const tvState={page:'menu',stack:[],lists:{},epoch:0,urls:[],controller:null,book:null,sheet:null,photoIndex:0,photoPage:0,photoPerson:'',photoQuery:'',photoFrom:'',photoTo:'',photoSort:'new',filtered:[]};
const tvRoot=()=>$('#teamViewBody');
const tvEsc=v=>escapeHtml(v??'');
function tvRevoke(){for(const u of tvState.urls)URL.revokeObjectURL(u);tvState.urls=[];}
function tvCancel(){tvState.epoch++;tvState.controller?.abort();tvState.controller=new AbortController();tvRevoke();}
function tvCurrent(e){return e===tvState.epoch && !$('#teamView')?.hidden;}
function tvStatus(s){const el=$('#tvStatus');if(el)el.textContent=s;}
function tvErr(e){if(e.name==='AbortError')return;tvStatus(e.message||'資料讀取失敗');}
function tvDate(s){return /^\d{4}-\d{2}-\d{2}/.test(s||'')?s.slice(0,10):'';}
function tvPhotoDate(f){return tvDate(f.name)||tvDate(f.modified);}
function tvPerson(f){return f.path.split('/').at(-2)||'';}
const tvNorm=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/[\s_\-－—]/g,'');
function tvSize(n){return n>=1048576?`${(n/1048576).toFixed(1)} MB`:`${Math.max(1,Math.round(n/1024))} KB`;}
function tvDownload(blob,name){const a=document.createElement('a');const u=URL.createObjectURL(blob);a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),30000);}
async function tvAPI(route,body,signal=tvState.controller?.signal){
  const res=await fetch(new URL('team-view/'+route,v13APIBase),{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+v13Token},body:JSON.stringify(body||{}),signal,cache:'no-store'});
  if(!res.ok){const j=await res.json().catch(()=>({}));if(res.status===401)v13Lock('登入已失效，請重新登入。');throw Error(j.error||`HTTP ${res.status}`);}
  return ['download','thumbnail'].includes(route)?res.blob():res.json();
}
async function tvList(kind,force=false){
  const cached=tvState.lists[kind];if(!force&&cached&&Date.now()-cached.at<60000)return cached.entries;
  const e=tvState.epoch,signal=tvState.controller.signal, map=new Map();let cursor=null;
  do{const result=await tvAPI('list',{kind,...(cursor?{cursor}:{})},signal);if(!tvCurrent(e))throw new DOMException('Cancelled','AbortError');for(const f of result.entries||[])map.set(f.path.toLowerCase(),f);cursor=result.has_more?result.cursor:null;tvStatus(`讀取清單中：${map.size.toLocaleString()} 筆`);}while(cursor);
  const entries=[...map.values()].filter(f=>kind!=='master'||(f.path.split('/').length===5?/^Y27合約總表\.xlsx$/i.test(f.name):/_Y27合約總表\.xlsx$/i.test(f.name)));tvState.lists[kind]={entries,at:Date.now()};return entries;
}
function tvShell(title,html){tvRoot().innerHTML=`<div class="tv-panel"><div class="tv-title"><h2>${tvEsc(title)}</h2></div>${html}<p id="tvStatus" class="tv-status" role="status" aria-live="polite"></p></div>`;}
function tvNavigate(page,arg=null,push=true){
  tvCancel();if(push)tvState.stack.push({page:tvState.page,arg:tvState.arg});tvState.page=page;tvState.arg=arg;
  if(page!=='workbook'){tvState.book=null;tvState.sheet=null;}
  if(page==='menu')tvMenu();else if(page==='master')void tvFiles('master');else if(page==='people')void tvFiles('people');else if(page==='person')void tvFiles('person',arg);else if(page==='workbook')void tvWorkbook(arg);else if(page==='photos')void tvPhotos();
}
function tvBack(){
  if(!$('#teamView')||$('#teamView').hidden)return false;
  if($('#tvLightbox')&&!$('#tvLightbox').hidden){tvCloseLightbox();return true;}
  const last=tvState.stack.pop();if(last){tvNavigate(last.page,last.arg,false);return true;}
  tvCancel();tvState.book=null;tvState.sheet=null;tvRoot().innerHTML='';showView('homeView','首頁');return true;
}
function tvMenu(){
  tvShell('團隊資料中心',`<div class="tv-menu"><button class="tv-entry" data-tvgo="master"><strong>📄 Y27 合約總表</strong><small>網頁預覽、搜尋及 Excel 下載</small></button><button class="tv-entry" data-tvgo="people"><strong>📁 個人資料專區</strong><small>依人員查閱 Y27 合約總表</small></button><button class="tv-entry" data-tvgo="photos"><strong>📷 巡店照片相簿</strong><small>依使用者、日期、店名搜尋</small></button></div>`);$$('[data-tvgo]').forEach(b=>b.onclick=()=>tvNavigate(b.dataset.tvgo));
}
async function tvFiles(mode,person){
  const e=tvState.epoch;tvShell(mode==='master'?'Y27 合約總表':mode==='people'?'個人資料專區':person,`<div class="tv-toolbar"><button class="tv-btn" id="tvRefresh" type="button">重新整理</button></div><div id="tvFileList"></div>`);
  const load=async force=>{try{tvStatus('讀取檔案清單…');const entries=await tvList('master',force);if(!tvCurrent(e))return;const host=$('#tvFileList');host.innerHTML='';
    if(mode==='people'){
      const people=[...new Set(entries.filter(f=>f.path.split('/').length===6).map(tvPerson))].sort((a,b)=>a.localeCompare(b,'zh-Hant'));
      people.forEach(p=>{const b=document.createElement('button');b.className='tv-entry';b.textContent='📁 '+p;b.onclick=()=>tvNavigate('person',p);host.append(b);});tvStatus(people.length?`${people.length} 位使用者`:'沒有可查閱的個人資料。');return;
    }
    let files=entries.filter(f=>mode==='master'?f.path.split('/').length===5:f.path.split('/').length===6&&tvPerson(f)===person);
    if(mode==='master'&&files.some(f=>/^Y27合約總表\.xlsx$/i.test(f.name)))files=files.filter(f=>/^Y27合約總表\.xlsx$/i.test(f.name));
    files.sort((a,b)=>a.name.localeCompare(b.name,'zh-Hant'));files.forEach(f=>{const card=document.createElement('div');card.className='tv-file';card.innerHTML=`<strong>${tvEsc(f.name)}</strong><small>${tvEsc(tvDate(f.modified))}｜${tvSize(f.size)}</small><div class="tv-toolbar"><button class="tv-primary" data-tvpreview type="button">網頁預覽</button><button class="tv-btn" data-tvdownload type="button">Excel 下載</button></div>`;card.querySelector('[data-tvpreview]').onclick=()=>tvNavigate('workbook',f);card.querySelector('[data-tvdownload]').onclick=async ev=>{const b=ev.currentTarget;b.disabled=true;try{tvStatus('下載中…');const blob=await tvAPI('download',{path:f.path});if(tvCurrent(e)){tvDownload(blob,f.name);tvStatus('下載已開始');}}catch(err){if(tvCurrent(e))tvErr(err);}finally{b.disabled=false;}};host.append(card);});tvStatus(files.length?`${files.length} 份檔案`:'找不到對應的 Excel 檔案，請確認 Team_View/master。');
  }catch(err){if(tvCurrent(e))tvErr(err);}};
  $('#tvRefresh').onclick=()=>void load(true);await load(false);
}
// Minimal OOXML reader: central-directory ZIP + workbook relationships + sheet XML.
// Data preview only; no formula execution, macros, external links or edits.
function tvZip(buffer){
  const b=new Uint8Array(buffer),v=new DataView(buffer),dec=new TextDecoder();let end=-1;
  for(let i=b.length-22;i>=Math.max(0,b.length-65557);i--)if(v.getUint32(i,true)===0x06054b50&&i+22+v.getUint16(i+20,true)===b.length){end=i;break;}
  if(end<0)throw Error('不是有效的 XLSX 壓縮檔');const n=v.getUint16(end+10,true);let at=v.getUint32(end+16,true);const entries=new Map();
  if(n===65535||n>10000)throw Error('此 Excel 壓縮格式不支援');
  for(let i=0;i<n;i++){if(at+46>b.length||v.getUint32(at,true)!==0x02014b50)throw Error('Excel ZIP 結構異常');const method=v.getUint16(at+10,true),flags=v.getUint16(at+8,true),size=v.getUint32(at+20,true),raw=v.getUint32(at+24,true),nl=v.getUint16(at+28,true),ex=v.getUint16(at+30,true),co=v.getUint16(at+32,true),off=v.getUint32(at+42,true);const name=dec.decode(b.subarray(at+46,at+46+nl));entries.set(name,{method,flags,size,raw,off});at+=46+nl+ex+co;}
  return {has:name=>entries.has(name),async read(name){const f=entries.get(name);if(!f)throw Error('Excel 缺少 '+name);if(f.raw>64*1024*1024||f.flags&1)throw Error('工作表過大或加密，請下載 Excel 查閱');if(f.off+30>b.length||v.getUint32(f.off,true)!==0x04034b50)throw Error('Excel ZIP 檔案損壞');const start=f.off+30+v.getUint16(f.off+26,true)+v.getUint16(f.off+28,true);if(start+f.size>b.length)throw Error('Excel ZIP 長度錯誤');let bytes=b.subarray(start,start+f.size);if(f.method===8){let ds;try{ds=new DecompressionStream('deflate-raw');}catch{throw Error('此瀏覽器不支援 Excel 網頁解壓縮，請改用最新版 Chrome／Safari 或下載原檔。');}const reader=new Blob([bytes]).stream().pipeThrough(ds).getReader();const parts=[];let total=0;try{while(true){const q=await reader.read();if(q.done)break;total+=q.value.length;if(total>f.raw||total>64*1024*1024)throw Error('Excel 解壓縮大小異常');parts.push(q.value);}}finally{await reader.cancel().catch(()=>{});}bytes=new Uint8Array(total);let pos=0;for(const p of parts){bytes.set(p,pos);pos+=p.length;}}else if(f.method!==0)throw Error('不支援此 Excel 壓縮方式');if(bytes.length!==f.raw)throw Error('Excel 解壓縮長度不符');return dec.decode(bytes);}};
}
const tvXML=s=>{const d=new DOMParser().parseFromString(s,'application/xml');if(d.getElementsByTagName('parsererror').length)throw Error('Excel XML 格式錯誤');return d;};
const tvTags=(n,tag)=>[...n.getElementsByTagNameNS('*',tag)];
function tvUnescape(s){return String(s||'').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,(_,x)=>{if(x[0]==='#'){const n=x[1].toLowerCase()==='x'?parseInt(x.slice(2),16):Number(x.slice(1));return n>=0&&n<=0x10ffff?String.fromCodePoint(n):'�';}return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[x]||_;});}
function tvAttr(s,name){const m=s.match(new RegExp('(?:^|\\s)'+name+'="([^"]*)"'));return m?tvUnescape(m[1]):'';}
function tvCol(ref){let n=0;for(const c of ref.match(/^[A-Z]+/)?.[0]||'')n=n*26+c.charCodeAt(0)-64;return n-1;}
function tvColName(n){let s='';for(n++;n>0;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;}
function tvNumber(raw,fmt,date1904){if(!raw||!Number.isFinite(Number(raw)))return raw;const n=Number(raw);if(fmt?.date){const ms=(n-(date1904?0:25569))*86400000+(date1904?Date.UTC(1904,0,1):0);const d=new Date(ms);if(Number.isFinite(d.getTime())){const iso=d.toISOString();return fmt.timeOnly?iso.slice(11,19):fmt.time?iso.slice(0,19).replace('T',' '):iso.slice(0,10);}}if(fmt?.percent)return (n*100).toFixed(fmt.decimals)+'%';if(fmt?.zeroPad&&Number.isInteger(n))return raw.padStart(fmt.zeroPad,'0');return raw;}
async function tvReadBook(blob){
  if(blob.size>20*1024*1024)throw Error('Excel 超過 20 MB 預覽上限，請使用下載功能。');const zip=tvZip(await blob.arrayBuffer()),work=tvXML(await zip.read('xl/workbook.xml')),rels=tvXML(await zip.read('xl/_rels/workbook.xml.rels'));
  const relMap=new Map(tvTags(rels,'Relationship').filter(r=>r.getAttribute('TargetMode')!=='External'&&r.getAttribute('Type')?.endsWith('/worksheet')).map(r=>[r.getAttribute('Id'),r.getAttribute('Target')]));
  const sheets=tvTags(work,'sheet').filter(s=>!['hidden','veryHidden'].includes(s.getAttribute('state'))).map(s=>{const id=s.getAttribute('r:id')||s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships','id');let path=relMap.get(id)||'';path=path.startsWith('/')?path.slice(1):'xl/'+path;if(!/^xl\/worksheets\/[^/]+\.xml$/.test(path))return null;return {name:s.getAttribute('name'),path};}).filter(Boolean);
  if(!sheets.length)throw Error('找不到可預覽的工作表');const shared=[];if(zip.has('xl/sharedStrings.xml')){const d=tvXML(await zip.read('xl/sharedStrings.xml'));for(const si of tvTags(d,'si'))shared.push(tvTags(si,'t').map(t=>t.textContent).join(''));}
  const formats=[];if(zip.has('xl/styles.xml')){const d=tvXML(await zip.read('xl/styles.xml')),custom=new Map(tvTags(d,'numFmt').map(x=>[Number(x.getAttribute('numFmtId')),x.getAttribute('formatCode')]));const xfs=tvTags(d,'cellXfs')[0];for(const x of xfs?.children||[]){const id=Number(x.getAttribute('numFmtId')),f=(custom.get(id)||'').replace(/"[^"]*"|\\.|\[[^\]]*\]/g,'');const date=[14,15,16,17,18,19,20,21,22,27,28,29,30,31,32,33,34,35,36,45,46,47,50,51,52,53,54,55,56,57,58].includes(id)||/[yd]/i.test(f)||/h+:m+/i.test(f);formats.push({date,time:[18,19,20,21,22,45,46,47].includes(id)||/h|s/i.test(f),timeOnly:[18,19,20,21,45,46,47].includes(id)||(!/[yd]/i.test(f)&&/h+:m+/i.test(f)),percent:id===9||id===10||f.includes('%'),decimals:id===10?2:(f.match(/\.(0+)%/)?.[1].length||0),zeroPad:/^0{2,}$/.test(f)?f.length:0});}}
  return {zip,sheets,shared,formats,date1904:['1','true'].includes(tvTags(work,'workbookPr')[0]?.getAttribute('date1904'))};
}
async function tvReadSheet(book,index){
  const xml=await book.zip.read(book.sheets[index].path),data=xml.match(/<sheetData(?:\s[^>]*)?>([\s\S]*?)<\/sheetData>/)?.[1]||'';const rows=[];let cols=0;let formulaMissing=0;
  for(const rm of data.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)){
    const values=[];let populated=false;const rowNum=Number(tvAttr(rm[1],'r'))||rows.length+1;
    for(const cm of (rm[2]||'').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)){
      const col=tvCol(tvAttr(cm[1],'r'));if(col<0||col>=512)continue;const type=tvAttr(cm[1],'t'),body=cm[2]||'',raw=tvUnescape(body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1]||'');let val=raw;
      if(type==='inlineStr')val=[...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m=>tvUnescape(m[1])).join('');else if(type==='s')val=book.shared[Number(raw)]??'';else if(type==='b')val=raw==='1'?'TRUE':raw==='0'?'FALSE':'';else if(!type||type==='n')val=tvNumber(raw,book.formats[Number(tvAttr(cm[1],'s')||0)],book.date1904);
      if(!val&&/<f(?:\s|>)/.test(body)){val='（公式未儲存結果）';formulaMissing++;}
      if(val!==''){values[col]=val;populated=true;cols=Math.max(cols,col+1);}
    }
    if(populated)rows.push({number:rowNum,values});
  }
  const h=rows.slice(0,10).findIndex(r=>r.values.some(v=>/^(店名|店家名稱|門市名稱|店家名|Store Name)$/i.test(String(v||'').trim())));const hi=h<0?0:h;
  const header=rows[hi]||{number:1,values:[]};const names=Array.from({length:cols},(_,i)=>header.values[i]||tvColName(i));const store=names.findIndex(v=>/^(店名|店家名稱|門市名稱|店家名|Store Name)$/i.test(String(v).trim()));
  return {rows:rows.slice(hi+1),summary:rows.slice(0,hi),names,header,store,cols,formulaMissing};
}
async function tvWorkbook(file){
  const e=tvState.epoch;tvShell(file.name,`<div class="tv-toolbar"><button id="tvXDownload" class="tv-btn">下載原始 Excel</button></div><p class="tv-hint">唯讀預覽：顯示儲存的資料值；不重算公式，不還原 Excel 完整格式。</p><div id="tvXControls" hidden><div class="tv-filters"><label>工作表<select id="tvSheet"></select></label><label>搜尋欄位<select id="tvXColumn"></select></label><label>搜尋內容<input id="tvXQuery" type="search" placeholder="輸入店名或關鍵字"></label></div><div class="tv-toolbar"><button id="tvXPrev" class="tv-btn">上一頁</button><span id="tvXCount"></span><button id="tvXNext" class="tv-btn">下一頁</button></div><div id="tvTableWrap" class="tv-table-wrap" tabindex="0"></div></div>`);
  $('#tvXDownload').onclick=async ev=>{const b=ev.currentTarget;b.disabled=true;try{const blob=tvState.book?.blob||await tvAPI('download',{path:file.path});if(tvCurrent(e))tvDownload(blob,file.name);}catch(err){if(tvCurrent(e))tvErr(err);}finally{b.disabled=false;}};
  try{tvStatus('下載 Excel 預覽中…');const blob=await tvAPI('download',{path:file.path});if(!tvCurrent(e))return;tvStatus('解析工作表…');const book=await tvReadBook(blob);if(!tvCurrent(e))return;book.blob=blob;tvState.book=book;const sel=$('#tvSheet');book.sheets.forEach((s,i)=>sel.add(new Option(s.name,i)));let page=0,sheetSeq=0;
    const render=()=>{const s=tvState.sheet;if(!s)return;const q=tvNorm($('#tvXQuery').value),col=Number($('#tvXColumn').value);const filtered=s.rows.filter(r=>!q||(col<0?r.values.some(v=>tvNorm(v).includes(q)):tvNorm(r.values[col]).includes(q)));const pages=Math.max(1,Math.ceil(filtered.length/40));page=Math.min(Math.max(0,page),pages-1);const part=filtered.slice(page*40,page*40+40);const cells=(r,tag)=>`<tr><${tag} class="tv-rowno">${r.number}</${tag}>${Array.from({length:s.cols},(_,i)=>`<${tag}>${tvEsc(r.values[i]||'')}</${tag}>`).join('')}</tr>`;
      $('#tvTableWrap').innerHTML=`<table class="tv-table"><thead>${s.summary.map(r=>cells(r,'th')).join('')}<tr><th class="tv-rowno">列</th>${s.names.map(n=>`<th>${tvEsc(n)}</th>`).join('')}</tr></thead><tbody>${part.map(r=>cells(r,'td')).join('')}</tbody></table>`;$('#tvTableWrap').scrollTop=0;$('#tvXCount').textContent=`${filtered.length.toLocaleString()} 筆｜${page+1}/${pages} 頁`;$('#tvXPrev').disabled=page===0;$('#tvXNext').disabled=page>=pages-1;tvStatus((s.formulaMissing?`有 ${s.formulaMissing} 格公式未儲存結果。`:'')+(filtered.length?'':'沒有符合的資料。'));};
    const loadSheet=async()=>{const seq=++sheetSeq;tvStatus('解析工作表…');tvState.sheet=null;$('#tvTableWrap').innerHTML='';try{const sheet=await tvReadSheet(book,Number(sel.value));if(!tvCurrent(e)||seq!==sheetSeq)return;tvState.sheet=sheet;const c=$('#tvXColumn');c.innerHTML='';c.add(new Option('全部欄位',-1));sheet.names.forEach((n,i)=>c.add(new Option(`${tvColName(i)}｜${n}`,i)));c.value=String(sheet.store>=0?sheet.store:-1);$('#tvXQuery').value='';page=0;render();}catch(err){if(tvCurrent(e)&&seq===sheetSeq)tvErr(err);}};
    $('#tvXControls').hidden=false;sel.onchange=()=>void loadSheet();$('#tvXColumn').onchange=()=>{page=0;render();};$('#tvXQuery').oninput=()=>{page=0;render();};$('#tvXPrev').onclick=()=>{page--;render();};$('#tvXNext').onclick=()=>{page++;render();};await loadSheet();
  }catch(err){if(tvCurrent(e))tvErr(err);}
}
function tvCloseLightbox(){const modal=$('#tvLightbox');if(!modal)return;modal.hidden=true;const img=$('#tvFullPhoto');if(img?.src){URL.revokeObjectURL(img.src);img.removeAttribute('src');}tvState.lightSeq=(tvState.lightSeq||0)+1;}
async function tvShowPhoto(index){
  const e=tvState.epoch,f=tvState.filtered[index];if(!f)return;tvState.photoIndex=index;const modal=$('#tvLightbox'),img=$('#tvFullPhoto');tvCloseLightbox();const seq=tvState.lightSeq;modal.hidden=false;$('#tvPhotoTitle').textContent=f.name;$('#tvPhotoMeta').textContent=`${tvPerson(f)}｜${tvPhotoDate(f)}｜${index+1}/${tvState.filtered.length}`;$('#tvPhotoPrev').disabled=index===0;$('#tvPhotoNext').disabled=index===tvState.filtered.length-1;$('#tvPhotoDownload').disabled=true;$('#tvPhotoMsg').textContent='載入原始照片…';
  try{const blob=await tvAPI('download',{path:f.path});if(!tvCurrent(e)||seq!==tvState.lightSeq)return;const u=URL.createObjectURL(blob);tvState.urls.push(u);img.src=u;$('#tvPhotoMsg').textContent='';$('#tvPhotoDownload').disabled=false;$('#tvPhotoDownload').onclick=()=>tvDownload(blob,f.name);}catch(err){if(tvCurrent(e)&&seq===tvState.lightSeq)$('#tvPhotoMsg').textContent=err.message;}
}
async function tvPhotos(){
  const e=tvState.epoch;tvShell('巡店照片相簿',`<div class="tv-filters"><label>店家名稱<input type="search" id="tvPhotoQuery" placeholder="輸入店名（部分文字即可）"></label><label>使用者<select id="tvPhotoPerson"><option value="">全部人員</option></select></label><label>起始日期<input type="date" id="tvPhotoFrom"></label><label>結束日期<input type="date" id="tvPhotoTo"></label><label>排序<select id="tvPhotoSort"><option value="new">最新優先</option><option value="old">最舊優先</option></select></label></div><div class="tv-toolbar"><button id="tvPhotoRefresh" class="tv-btn">重新整理</button><span id="tvPhotoCount"></span></div><div id="tvPhotoGrid" class="tv-photo-grid"></div><div class="tv-toolbar"><button id="tvPhotoPagePrev" class="tv-btn">上一頁</button><span id="tvPhotoPageText"></span><button id="tvPhotoPageNext" class="tv-btn">下一頁</button></div><div id="tvLightbox" class="tv-lightbox" role="dialog" aria-label="照片預覽" hidden><div class="tv-lightbox-inner"><div class="tv-title"><strong id="tvPhotoTitle"></strong><button id="tvPhotoClose" class="tv-btn">關閉</button></div><small id="tvPhotoMeta"></small><p id="tvPhotoMsg"></p><img id="tvFullPhoto" alt="巡店照片"><div class="tv-toolbar"><button id="tvPhotoPrev" class="tv-btn">上一張</button><button id="tvPhotoDownload" class="tv-primary">下載</button><button id="tvPhotoNext" class="tv-btn">下一張</button></div></div></div>`);
  let all=[],page=0,renderSeq=0,thumbController=null;const grid=$('#tvPhotoGrid');
  $('#tvPhotoClose').onclick=tvCloseLightbox;$('#tvPhotoPrev').onclick=()=>void tvShowPhoto(tvState.photoIndex-1);$('#tvPhotoNext').onclick=()=>void tvShowPhoto(tvState.photoIndex+1);let swipe=null;$('#tvFullPhoto').ontouchstart=ev=>{swipe=ev.changedTouches[0]?.clientX;};$('#tvFullPhoto').ontouchend=ev=>{if(swipe===null)return;const dx=ev.changedTouches[0]?.clientX-swipe;swipe=null;if(Math.abs(dx)>60)void tvShowPhoto(tvState.photoIndex+(dx<0?1:-1));};
  const render=()=>{const seq=++renderSeq;thumbController?.abort();thumbController=new AbortController();const signal=thumbController.signal;tvState.controller.signal.addEventListener('abort',()=>thumbController.abort(),{once:true});tvCloseLightbox();tvRevoke();const q=tvNorm($('#tvPhotoQuery').value),p=$('#tvPhotoPerson').value,from=$('#tvPhotoFrom').value,to=$('#tvPhotoTo').value,order=$('#tvPhotoSort').value;
    tvState.filtered=all.filter(f=>(!q||tvNorm(f.name).includes(q))&&(!p||tvPerson(f)===p)&&(!from||tvPhotoDate(f)>=from)&&(!to||tvPhotoDate(f)<=to)).sort((a,b)=>(order==='new'?-1:1)*(tvPhotoDate(a).localeCompare(tvPhotoDate(b))||String(a.modified).localeCompare(String(b.modified)))||a.name.localeCompare(b.name,'zh-Hant'));
    const pages=Math.max(1,Math.ceil(tvState.filtered.length/12));page=Math.max(0,Math.min(page,pages-1));const items=tvState.filtered.slice(page*12,page*12+12);grid.innerHTML='';$('#tvPhotoCount').textContent=`${tvState.filtered.length.toLocaleString()} 張`;$('#tvPhotoPageText').textContent=`${page+1}/${pages} 頁`;$('#tvPhotoPagePrev').disabled=page===0;$('#tvPhotoPageNext').disabled=page>=pages-1;tvStatus(items.length?'':'沒有符合的照片。');
    const tasks=items.map((f,i)=>{const b=document.createElement('button');b.className='tv-photo';b.type='button';b.innerHTML=`<div class="tv-thumb"><span>縮圖載入中</span></div><strong>${tvEsc(f.name)}</strong><small>${tvEsc(tvPerson(f))}｜${tvEsc(tvPhotoDate(f))}</small>`;b.onclick=()=>void tvShowPhoto(page*12+i);grid.append(b);return {f,box:b.querySelector('.tv-thumb')};});
    let next=0;const runner=async()=>{while(next<tasks.length){const {f,box}=tasks[next++];try{const blob=await tvAPI('thumbnail',{path:f.path},signal);if(!tvCurrent(e)||seq!==renderSeq)return;const u=URL.createObjectURL(blob);tvState.urls.push(u);const img=document.createElement('img');img.src=u;img.alt=f.name;box.replaceChildren(img);}catch(err){if(!tvCurrent(e)||seq!==renderSeq)return;box.textContent='點選查看原圖';}}};for(let i=0;i<Math.min(3,tasks.length);i++)void runner();
  };
  const load=async force=>{try{tvStatus('讀取照片檔名，不下載原圖…');all=await tvList('photos',force);if(!tvCurrent(e))return;const sel=$('#tvPhotoPerson'),old=sel.value;sel.innerHTML='<option value="">全部人員</option>';[...new Set(all.map(tvPerson))].sort((a,b)=>a.localeCompare(b,'zh-Hant')).forEach(p=>sel.add(new Option(p,p)));if([...sel.options].some(x=>x.value===old))sel.value=old;page=0;render();}catch(err){if(tvCurrent(e))tvErr(err);}};
  let debounce;$('#tvPhotoQuery').oninput=()=>{clearTimeout(debounce);debounce=setTimeout(()=>{if(tvCurrent(e)){page=0;render();}},150);};for(const id of ['tvPhotoPerson','tvPhotoFrom','tvPhotoTo','tvPhotoSort'])$('#'+id).onchange=()=>{page=0;render();};$('#tvPhotoPagePrev').onclick=()=>{page--;render();};$('#tvPhotoPageNext').onclick=()=>{page++;render();};$('#tvPhotoRefresh').onclick=()=>void load(true);await load(false);
}
function installTeamView(){
  if($('#teamViewEntry'))return;const menu=$('#homeView .home-menu');if(!menu)return;const b=document.createElement('button');b.id='teamViewEntry';b.className='home-action';b.type='button';b.innerHTML='<span style="display:flex;align-items:center;gap:12px;text-align:left"><span style="font-size:22px;line-height:1">📁</span><span style="display:flex;flex-direction:column;align-items:flex-start;gap:3px"><strong>團隊資料中心</strong><small style="color:#111;font-size:.88em;font-weight:400">合約總表、個人資料、巡店照片</small></span></span>';menu.append(b);
  const section=document.createElement('section');section.id='teamView';section.className='view';section.hidden=true;section.innerHTML='<div id="teamViewBody"></div>';$('main').append(section);b.onclick=()=>{showView('teamView','團隊資料中心');tvState.stack=[];tvNavigate('menu',null,false);};
}

// V13 trial: authenticated account and per-account local draft storage.
let v13User=null, v13Token='', v13Started=false;
const V13_TOKEN_KEY='svms_v13_login_token';
const v13APIBase=new URL('v13/',SVMS_UPLOAD_ENDPOINT);
// Protect all same-origin data fetches, including the unchanged legacy sales patch.
const v13NativeFetch=window.fetch.bind(window);
window.fetch=async function(input,options){
 const url=new URL(input instanceof Request?input.url:String(input),location.href);
 if(url.origin!==location.origin || !url.pathname.startsWith('/data/'))return v13NativeFetch(input,options);
 const h=new Headers(input instanceof Request?input.headers:undefined);
 new Headers(options?.headers||{}).forEach((v,k)=>h.set(k,v));
 h.set('Authorization','Bearer '+v13Token);
 const r=await v13NativeFetch(input,{...options,headers:h,cache:'no-store',redirect:'error'});
 if(r.status===401)v13Lock('登入已失效，請重新登入。巡店資料仍保留。');
 return r;
};
function v13StoredToken(){try{return sessionStorage.getItem(V13_TOKEN_KEY)||localStorage.getItem(V13_TOKEN_KEY)||'';}catch{return '';}}
function v13SaveToken(token,remember){sessionStorage.removeItem(V13_TOKEN_KEY);localStorage.removeItem(V13_TOKEN_KEY);(remember?localStorage:sessionStorage).setItem(V13_TOKEN_KEY,token);}
function v13ForgetToken(){for(const s of [sessionStorage,localStorage]){try{if(s.getItem(V13_TOKEN_KEY)===v13Token)s.removeItem(V13_TOKEN_KEY);}catch{}}v13Token='';}
function v13Message(message){$('#v13LoginMessage').textContent=message;}
function v13Lock(message){v13ForgetToken();document.body.classList.remove('v13-ready');$('#v13Login').hidden=false;$('#v13Password').value='';v13Message(message);}
async function v13Request(route,body={},auth=true){
 const h={'Content-Type':'application/json'};if(auth)h.Authorization='Bearer '+v13Token;
 const r=await fetch(new URL(route,v13APIBase),{method:'POST',headers:h,body:JSON.stringify(body),cache:'no-store'});
 const d=await r.json().catch(()=>({}));if(!r.ok||!d.ok){if(auth&&r.status===401)v13Lock('登入已失效，請重新登入。已儲存的巡店資料會保留。');throw Error(d.error||`HTTP ${r.status}`);}return d;
}
async function v13UploadFetch(options){const h=new Headers(options.headers||{});h.set('Authorization','Bearer '+v13Token);const r=await fetch(new URL('upload',v13APIBase),{...options,headers:h,cache:'no-store'});if(r.status===401)v13Lock('登入已失效，請重新登入。巡店資料仍保留。');return r;}
function v13SetAccount(u){
 if(!u||!Number.isSafeInteger(u.id)||u.id<1||!u.folder_name)throw Error('帳號資料異常');v13User=u;
 const prefix=`svms_v13_user_${u.id}_`;
 SESSION_KEY=prefix+'today_session';SESSION_BACKUP_KEY=prefix+'today_session_backup';SESSION_DB_NAME=prefix+'session_backup';LAST_UPLOAD_SIGNATURE_KEY=prefix+'last_upload_signature';UPLOADED_PHOTO_IDS_KEY=prefix+'uploaded_photo_ids';
}
function v13Home(){
 $('#v13Identity').textContent=`使用者：${v13User.display_name}｜${v13User.role==='admin'?'管理員':'一般使用者'}`;
 const menu=$('#homeView .home-menu');
 if(v13User.role==='admin'){
  const b=document.createElement('button');b.type='button';b.className='home-action';b.id='v13AdminEntry';b.textContent='使用者管理';b.onclick=()=>{showView('v13AdminView','使用者管理');void v13AdminList();};menu.append(b);
  const view=document.createElement('section');view.id='v13AdminView';view.className='view';view.hidden=true;view.innerHTML=`<div class="v13-panel"><h2>使用者管理</h2><p class="form-help">固定資料夾建立後不可修改。新增人員前，請核對既有 Team_View 資料夾及 Y27 合約負責人。</p><form id="v13Create" class="v13-form"><label>登入帳號<input name="username" required maxlength="64" autocomplete="off"></label><label>顯示名稱<input name="display_name" required maxlength="80"></label><label>固定資料夾<input name="folder_name" required maxlength="40" placeholder="例如 William、小歐"></label><label>初始密碼（至少 12 字元）<input name="password" type="password" required minlength="12" maxlength="256" autocomplete="new-password"></label><button type="submit" class="v13-primary">新增一般使用者</button></form><p id="v13AdminStatus" role="status"></p><div id="v13Users"></div></div>`;$('main').append(view);
  $('#v13Create').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget,b=f.querySelector('button');b.disabled=true;try{const d=Object.fromEntries(new FormData(f));if(!confirm(`新增 ${d.username}？固定資料夾：${d.folder_name}（建立後不可更改）`))return;await v13Request('admin/create',d);f.reset();await v13AdminList('新增成功。');}catch(err){$('#v13AdminStatus').textContent=err.message;}finally{b.disabled=false;}};
 }
 const logout=document.createElement('button');logout.type='button';logout.className='home-action';logout.id='v13Logout';logout.textContent='登出系統';menu.append(logout);logout.onclick=async()=>{
  if(currentPhotoDraft.length){alert('請先完成或取消目前巡店編輯，再登出。');return;}
  if(getSession().length&&!confirm('仍有尚未完成的巡店資料。登出後會保留在此帳號的本機暫存，下次登入同帳號可繼續處理。確定登出？'))return;
  logout.disabled=true;try{await v13Request('logout');v13ForgetToken();location.reload();}catch(err){alert('登出未完成：'+err.message);logout.disabled=false;}
 };
}
async function v13AdminList(message=''){
 const host=$('#v13Users'),status=$('#v13AdminStatus');status.textContent='讀取帳號…';
 try{const data=await v13Request('admin/list');host.replaceChildren();
  for(const u of data.users){const card=document.createElement('article');card.className='v13-user-card';const title=document.createElement('strong');title.textContent=u.display_name+'（'+u.username+'）';const info=document.createElement('p');info.textContent=`資料夾：${u.folder_name}｜${u.role==='admin'?'管理員':'一般使用者'}｜${u.is_active?'啟用':'停用'}｜最後登入：${u.last_login_at||'尚未登入'}`;card.append(title,info);
   if(u.role!=='admin'){
    const row=document.createElement('div');row.className='v13-admin-actions';
    const btn=(label,fn)=>{const b=document.createElement('button');b.type='button';b.className='v13-secondary';b.textContent=label;b.onclick=fn;row.append(b);return b;};
    const apply=async(route,body,msg)=>{try{await v13Request(route,{id:u.id,...body});await v13AdminList(msg);}catch(err){status.textContent=err.message;}};
    btn(u.is_active?'停用':'啟用',()=>{if(confirm(`${u.is_active?'停用':'啟用'} ${u.username}？`))void apply('admin/status',{active:!u.is_active},'帳號狀態已更新。');});
    const editor=document.createElement('form');editor.className='v13-form';editor.hidden=true;card.append(row,editor);
    const edit=(reset)=>{editor.replaceChildren();editor.hidden=false;const label=document.createElement('label');label.textContent=reset?'新密碼（至少 12 字元）':'新顯示名稱';const inp=document.createElement('input');inp.required=true;inp.type=reset?'password':'text';inp.autocomplete=reset?'new-password':'off';inp.maxLength=reset?256:80;if(reset)inp.minLength=12;else inp.value=u.display_name;label.append(inp);const submit=document.createElement('button');submit.type='submit';submit.textContent='確認';submit.className='v13-primary';const cancel=document.createElement('button');cancel.type='button';cancel.textContent='取消';cancel.className='v13-secondary';cancel.onclick=()=>{editor.hidden=true;editor.replaceChildren();};editor.append(label,submit,cancel);editor.onsubmit=async e=>{e.preventDefault();if(reset&&!confirm('重設密碼將撤銷該帳號所有登入授權，確定？'))return;submit.disabled=true;await apply(reset?'admin/reset':'admin/display',reset?{password:inp.value}:{display_name:inp.value.trim()},reset?'密碼已重設。':'顯示名稱已更新。');inp.value='';submit.disabled=false;};inp.focus();};
    btn('重設密碼',()=>edit(true));btn('修改顯示名稱',()=>edit(false));
    const del=btn('刪除帳號',async()=>{
      if(!confirm(`確定永久刪除帳號 ${u.username}？\n登入授權將失效。Dropbox 個人資料夾、Excel、照片及 Master 不會刪除。\n請先確認該使用者已完成上傳或下載備援；舊帳號的本機暫存不會自動轉移。`))return;
      const typed=prompt(`再次確認：請輸入完整登入帳號 ${u.username}`);
      if(typed===null)return;
      if(typed!==u.username){status.textContent='確認帳號名稱不符，未刪除。';return;}
      del.disabled=true;
      try{await apply('admin/delete',{confirm_username:typed},'帳號已刪除，工作資料保留。');}finally{del.disabled=false;}
    });del.classList.add('v13-danger');
   }
   host.append(card);
  }status.textContent=message||`共 ${data.users.length} 個帳號`;
 }catch(err){status.textContent=err.message;}
}
async function v13Enter(u){if(v13Started){location.reload();return;}v13SetAccount(u);v13Started=true;await initialize();if(!v13Token)return;v13Home();const s=document.createElement('script');s.src='sales_trial_patch.js';document.body.append(s);$('#v13Login').hidden=true;document.body.classList.add('v13-ready');}
async function v13Boot(){
 const form=$('#v13LoginForm');form.onsubmit=async e=>{e.preventDefault();const b=$('#v13LoginButton');b.disabled=true;v13Message('驗證中…');try{const remember=$('#v13Remember').checked;const d=await v13Request('login',{username:$('#v13Username').value.trim(),password:$('#v13Password').value,remember},false);v13Token=d.token;v13SaveToken(v13Token,remember);$('#v13Password').value='';await v13Enter(d.user);}catch(err){v13Message(err.message);}finally{b.disabled=false;}};
 v13Token=v13StoredToken();if(!v13Token){v13Message('');return;}
 try{v13Message('確認登入狀態…');const d=await v13Request('me');await v13Enter(d.user);}catch(err){v13Message(err.message);}
}

v13Boot();
