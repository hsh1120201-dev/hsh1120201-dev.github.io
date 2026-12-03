/**
 * 新竹社創基地 廠商列印暫存區（獨立的 Apps Script，不動報名系統和基地後台）
 *
 * 安裝（約 5 分鐘）：
 * 1. 打開 https://script.google.com > 新專案，專案名稱取「廠商列印暫存區」
 * 2. 把本檔全部內容貼上（蓋掉原本的 function myFunction），儲存
 * 3. 上方函式選單選「安裝」> 按「執行」，第一次會要求授權（雲端硬碟、寄信、連外部網址），全部允許
 *    會在你的雲端硬碟建立「廠商列印暫存區」資料夾，並開啟每小時自動清除超過 2 天的檔案
 * 4. 右上角 部署 > 新增部署作業 > 齒輪選「網頁應用程式」
 *    執行身分「我」、誰可以存取「所有人」> 部署，複製「網頁應用程式網址」
 * 5. 把網址貼到 GitHub 的 print/config.js（PRINT_API）
 *
 * 檔案存在部署者的 Google 雲端硬碟「廠商列印暫存區」資料夾，不公開分享；
 * 工作人員要用報名後台的 Google 帳號（或基地後台帳號密碼）登入才能看到和下載。
 */

var KEEP_HOURS = 48;               // 檔案保留幾小時後自動刪除（2 天）
var MAX_FILES = 10;                // 一次最多幾個檔案
var MAX_TOTAL_MB = 25;             // 一次上傳總大小上限
// 有新檔案時寄信通知誰：在工作人員列印頁「通知設定」就能改（存在指令碼屬性），這裡是還沒設定過時的預設
// 留空＝寄給部署這支程式的帳號；填 'off' 不寄
var NOTIFY_TO = 'off';
// 基地後台 Apps Script（用來確認工作人員登入，跟班表、倉儲、零用金同一套登入）
var BASE_API = 'https://script.google.com/macros/s/AKfycbzP12OyNfK9wudT0EH16D2Y1Sxhks1txlJdQh8pvRsNuBtgqJRxuFjSHxzmnUc35RK6/exec';
var STAFF_URL = 'https://hsh1120201-dev.github.io/staff/print/';
var FOLDER_NAME = '廠商列印暫存區';

var EXT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|jpe?g|png|gif|heic|webp|txt|ai|psd)$/i;

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function txt_(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n || 100); }

function folder_() {
  var P = PropertiesService.getScriptProperties(), id = P.getProperty('folderId');
  if (id) { try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) {} }
  var f2 = DriveApp.createFolder(FOLDER_NAME);
  f2.setDescription('廠商列印暫存區：檔案上傳 ' + KEEP_HOURS + ' 小時後自動刪除，請勿放其他檔案');
  P.setProperty('folderId', f2.getId());
  return f2;
}

function doGet() { return out_({ ok: true, keepHours: KEEP_HOURS, maxFiles: MAX_FILES, maxMB: MAX_TOTAL_MB }); }

function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    if (d.action == 'upload') return out_(upload_(d));
    var who = auth_(d.token);
    if (d.action == 'list') return out_({ ok: true, email: who, items: list_() });
    if (d.action == 'get') return out_(get_(d.id));
    if (d.action == 'mark') return out_(mark_(d.no, d.done, who));
    if (d.action == 'del') return out_(del_(d.no, d.id));
    if (d.action == 'getNotify') return out_({ ok: true, notify: notifyCfg_(), owner: Session.getEffectiveUser().getEmail() });
    if (d.action == 'saveNotify') return out_(saveNotify_(d, who));
    throw new Error('未知的動作');
  } catch (err) { return out_({ ok: false, error: err.message }); }
}

// ===== 廠商上傳 =====
function upload_(d) {
  var company = txt_(d.company, 60), contact = txt_(d.contact, 30), phone = txt_(d.phone, 30);
  if (!company) throw new Error('請填公司／團隊名稱');
  if (!contact) throw new Error('請填聯絡人');
  var files = d.files || [];
  if (!files.length) throw new Error('請選擇要列印的檔案');
  if (files.length > MAX_FILES) throw new Error('一次最多 ' + MAX_FILES + ' 個檔案');
  var blobs = [], total = 0;
  files.forEach(function (f) {
    var name = txt_(f.name, 120).replace(/[\\\/]/g, '_');
    if (!EXT.test(name)) throw new Error('「' + name + '」格式不支援，請轉成 PDF 再上傳');
    var bytes = Utilities.base64Decode(String(f.data || ''));
    if (!bytes.length) throw new Error('「' + name + '」是空的檔案');
    total += bytes.length;
    var copies = Math.max(1, Math.min(200, parseInt(f.copies, 10) || 1));
    blobs.push({
      blob: Utilities.newBlob(bytes, txt_(f.type, 100) || 'application/octet-stream', name),
      opt: { copies: copies, sides: f.sides == '雙面' ? '雙面' : '單面', color: f.color == '彩色' ? '彩色' : '黑白', size: f.size == 'A3' ? 'A3' : 'A4', pages: txt_(f.pages, 40) }
    });
  });
  if (total > MAX_TOTAL_MB * 1024 * 1024) throw new Error('檔案總大小超過 ' + MAX_TOTAL_MB + ' MB');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var no, at = Date.now();
  try {
    var P = PropertiesService.getScriptProperties(), day = Utilities.formatDate(new Date(), 'Asia/Taipei', 'MMdd');
    var n = P.getProperty('day') == day ? Number(P.getProperty('seq') || 0) + 1 : 1;
    P.setProperties({ day: day, seq: String(n) });
    no = day + '-' + (n < 10 ? '0' : '') + n;
  } finally { lock.releaseLock(); }

  var fd = folder_(), note = txt_(d.note, 300), names = [];
  blobs.forEach(function (b, i) {
    var file = fd.createFile(b.blob);
    file.setDescription(JSON.stringify({ no: no, i: i, company: company, contact: contact, phone: phone, note: note, at: at,
      copies: b.opt.copies, sides: b.opt.sides, color: b.opt.color, size: b.opt.size, pages: b.opt.pages, done: '', doneBy: '' }));
    names.push(b.blob.getName() + '（' + b.opt.copies + ' 份・' + b.opt.color + '・' + b.opt.sides + '・' + b.opt.size + (b.opt.pages ? '・頁數 ' + b.opt.pages : '') + '）');
  });
  notify_(no, company, contact, phone, note, names);
  return { ok: true, no: no, expires: at + KEEP_HOURS * 3600 * 1000 };
}

// 通知設定：{ on: true/false, to: 'a@x.com,b@y.com' }（to 空白＝寄給部署者）
function notifyCfg_() {
  var v = PropertiesService.getScriptProperties().getProperty('notify');
  if (v) { try { return JSON.parse(v); } catch (e) {} }
  return { on: NOTIFY_TO != 'off', to: NOTIFY_TO == 'off' ? '' : NOTIFY_TO };
}
function saveNotify_(d, who) {
  var list = String(d.to || '').split(/[\s,，;；、]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  list.forEach(function (x) { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)) throw new Error('「' + x + '」不是正確的 Email'); });
  if (list.length > 20) throw new Error('最多 20 個收件人');
  var c = { on: !!d.on, to: list.join(','), by: who, at: Date.now() };
  PropertiesService.getScriptProperties().setProperty('notify', JSON.stringify(c));
  if (d.test && c.on) {
    MailApp.sendEmail(c.to || Session.getEffectiveUser().getEmail(), '【列印暫存區】測試通知', '這是測試信。之後有廠商上傳檔案時，會寄通知到這個信箱。\n\n' + STAFF_URL);
  }
  return { ok: true, notify: c };
}

function notify_(no, company, contact, phone, note, names) {
  var c = notifyCfg_();
  if (!c.on) return;
  try {
    var to = c.to || Session.getEffectiveUser().getEmail();
    if (!to) return;
    MailApp.sendEmail(to, '【列印暫存區】' + company + ' 上傳 ' + names.length + ' 個檔案（編號 ' + no + '）',
      '編號：' + no + '\n公司／團隊：' + company + '\n聯絡人：' + contact + (phone ? '\n電話：' + phone : '') + (note ? '\n備註：' + note : '') +
      '\n\n檔案：\n' + names.map(function (s) { return '・' + s; }).join('\n') +
      '\n\n到列印暫存區下載列印：' + STAFF_URL + '\n檔案 ' + (KEEP_HOURS / 24) + ' 天後自動刪除。');
  } catch (e) {}
}

// ===== 工作人員 =====
function meta_(f) { try { return JSON.parse(f.getDescription() || '{}'); } catch (e) { return {}; } }
function eachFile_(fn) { var it = folder_().getFiles(); while (it.hasNext()) { var f = it.next(); fn(f, meta_(f)); } }

function list_() {
  cleanup();
  var items = [];
  eachFile_(function (f, m) {
    if (!m.no) return;
    items.push({ id: f.getId(), name: f.getName(), bytes: f.getSize(), mime: f.getMimeType(), no: m.no, i: m.i || 0, company: m.company, contact: m.contact, phone: m.phone, note: m.note,
      at: m.at || f.getDateCreated().getTime(), copies: m.copies, sides: m.sides, color: m.color, size: m.size, pages: m.pages, done: m.done, doneBy: m.doneBy });
  });
  items.sort(function (a, b) { return b.at - a.at || a.i - b.i; });
  return { list: items, keepHours: KEEP_HOURS };
}

function file_(id) {
  var f = DriveApp.getFileById(String(id || ''));
  var p = f.getParents();
  if (!p.hasNext() || p.next().getId() != folder_().getId() || f.isTrashed()) throw new Error('檔案已被刪除或過期');
  return f;
}

function get_(id) {
  var f = file_(id), b = f.getBlob();
  return { ok: true, name: f.getName(), mime: b.getContentType(), data: Utilities.base64Encode(b.getBytes()) };
}

function mark_(no, done, who) {
  var n = 0;
  eachFile_(function (f, m) {
    if (m.no != no) return;
    m.done = done ? Date.now() : ''; m.doneBy = done ? who : '';
    f.setDescription(JSON.stringify(m)); n++;
  });
  if (!n) throw new Error('找不到這筆，可能已被刪除');
  return { ok: true };
}

function del_(no, id) {
  if (id) { file_(id).setTrashed(true); return { ok: true }; }
  var n = 0;
  eachFile_(function (f, m) { if (no && m.no == no) { f.setTrashed(true); n++; } });
  if (!n) throw new Error('找不到這筆，可能已被刪除');
  return { ok: true };
}

// 刪掉超過保留時間的檔案（每小時自動跑一次，工作人員打開清單時也會跑）
function cleanup() {
  var limit = Date.now() - KEEP_HOURS * 3600 * 1000;
  eachFile_(function (f, m) { if ((m.at || f.getDateCreated().getTime()) < limit) f.setTrashed(true); });
}

// ===== 工作人員登入：交給基地後台確認（Google 登入或帳號密碼都可以） =====
function auth_(token) {
  token = String(token || '');
  if (!token) throw new Error('請先登入');
  var key = 'tok_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token));
  var cache = CacheService.getScriptCache(), hit = cache.get(key);
  if (hit) return hit;
  var res = UrlFetchApp.fetch(BASE_API, { method: 'post', contentType: 'text/plain;charset=utf-8', payload: JSON.stringify({ action: 'login', token: token }), muteHttpExceptions: true, followRedirects: true });
  var j = {};
  try { j = JSON.parse(res.getContentText()); } catch (e) {}
  if (!j.ok) throw new Error('登入已過期或沒有權限，請重新登入');
  cache.put(key, j.email || '工作人員', 600);
  return j.email || '工作人員';
}

// 第一次在編輯器執行：建立資料夾、取得授權、開啟每小時自動清除
function 安裝() {
  folder_();
  UrlFetchApp.fetch(BASE_API, { muteHttpExceptions: true });
  MailApp.getRemainingDailyQuota();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() == 'cleanup') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('cleanup').timeBased().everyHours(1).create();
  Logger.log('完成：資料夾「' + FOLDER_NAME + '」已建立，每小時自動清除超過 ' + KEEP_HOURS + ' 小時的檔案');
}
