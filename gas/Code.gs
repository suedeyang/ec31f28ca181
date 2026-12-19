/**
 * 高雄市 iPad 電量監控站的「鬧鐘」（選配）
 * GitHub 內建的定時執行可能延遲，所以改由 Google 的定時觸發器
 * 每小時請 GitHub 跑一次抓電量的流程。不用 GAS 也可以，workflow 內建
 * 每小時排程（cron 17 * * * *）會自己跑，只是時間可能飄移。
 *
 * GitHub 金鑰存在「指令碼屬性」GITHUB_TOKEN，不寫在程式碼裡。
 * 請用 Fine-grained personal access token：只授權這個 repo、
 * 權限只給 Actions（Read and write），其他權限一律不給。
 */
var REPO = '你的GitHub帳號/kaohsiung-battery-monitor';  // 改成實際的 repo（帳號/專案名稱）
var WORKFLOW = 'monitor.yml';
var TRIGGER_TAG = 'every-1h';

/** 由觸發器呼叫：請 GitHub 跑一次監控流程 */
function tick() {
  ensureTrigger_();
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) throw new Error('尚未設定 GITHUB_TOKEN');
  var res = UrlFetchApp.fetch('https://api.github.com/repos/' + REPO + '/actions/workflows/' + WORKFLOW + '/dispatches', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    payload: JSON.stringify({ ref: 'main' }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code !== 204) {
    // 丟出錯誤，讓 Apps Script 的「執行項目」與失敗通知信看得到
    throw new Error('啟動失敗 HTTP ' + code + '：' + res.getContentText().slice(0, 200));
  }
  console.log('已請 GitHub 更新電量');
}

/**
 * 觸發器頻率跟程式不一致時，自動換成新的觸發器。
 * 這樣改完頻率只要推上新程式，不用再到編輯器手動執行 setup。
 */
function ensureTrigger_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('TRIGGER_TAG') === TRIGGER_TAG) return;
  var oldTriggers = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'tick';
  });
  ScriptApp.newTrigger('tick').timeBased().everyHours(1).create();
  oldTriggers.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  props.setProperty('TRIGGER_TAG', TRIGGER_TAG);
  console.log('觸發器已改成每小時一次');
}

/** 第一次設定：存金鑰、建立每小時的觸發器，並立刻試跑一次 */
function setup() {
  if (typeof BOOT_TOKEN !== 'undefined' && BOOT_TOKEN) {
    PropertiesService.getScriptProperties().setProperty('GITHUB_TOKEN', BOOT_TOKEN);
  }
  PropertiesService.getScriptProperties().deleteProperty('TRIGGER_TAG');  // 強制重建觸發器
  tick();
  console.log('設定完成：每小時觸發一次');
}

/**
 * ── IP 判定服務 ─────────────────────────────────────────────
 * 網頁不提供選校功能，改依訪客上網 IP 判定學校。網段對照表只存在
 * 這裡（指令碼屬性），不隨網頁發布；查詢只回「你的學校」一筆，
 * 無法從網頁端取得整份對照表。
 *
 * 部署：部署 → 新增部署作業 → 網頁應用程式（執行身分：我；存取權：所有人）。
 * 部署後把網址填入 config.json 的 lookupUrl。
 *
 * 已知限制（請局端知悉）：Apps Script 讀不到訪客的真實來源 IP，
 * 判定用的是網頁傳來的 ip 參數。懂技術的人可改參數逐一試出各校
 * 資料檔位置，因此本服務是「方便老師免選校」的便利功能，不是
 * 存取控制。若需真正限制各校只能看本校，請改用能看到真實來源
 * IP 的判定主機（局端主機／Cloudflare Worker 等）或登入驗證。
 * 指令碼屬性需設定：
 *   ADMIN_TOKEN  與 GitHub Secrets 的 GAS_ADMIN_TOKEN 相同的一組隨機字串
 *   （網段表由 GitHub Actions 每小時以此權杖同步進來）
 */
var TABLE_CHUNK = 8000; // 單一指令碼屬性上限約 9KB，分段存放

function doGet(e) {
  var ip = (e && e.parameter && e.parameter.ip) || '';
  var out = lookupSchool_(ip);
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('ADMIN_TOKEN');
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { /* 格式錯誤 */ }
  if (!token || body.token !== token || !body.table) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'unauthorized' }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  var text = JSON.stringify(body.table);
  var chunks = Math.ceil(text.length / TABLE_CHUNK);
  var values = { ipmap_chunks: String(chunks) };
  for (var i = 0; i < chunks; i++) {
    values['ipmap_' + i] = text.slice(i * TABLE_CHUNK, (i + 1) * TABLE_CHUNK);
  }
  props.setProperties(values, false);
  return ContentService.createTextOutput(JSON.stringify({ ok: true, chunks: chunks }))
    .setMimeType(ContentService.MimeType.JSON);
}

function loadTable_() {
  var props = PropertiesService.getScriptProperties();
  var n = parseInt(props.getProperty('ipmap_chunks') || '0', 10);
  if (!n) return null;
  var text = '';
  for (var i = 0; i < n; i++) text += props.getProperty('ipmap_' + i) || '';
  try { return JSON.parse(text); } catch (err) { return null; }
}

function ipToInt_(ip) {
  var p = String(ip).split('.');
  if (p.length !== 4) return null;
  var n = 0;
  for (var i = 0; i < 4; i++) {
    var v = parseInt(p[i], 10);
    if (isNaN(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function lookupSchool_(ip) {
  var v = ipToInt_(ip);
  if (v === null) return { found: false };
  var table = loadTable_();
  if (!table || !table.ranges) return { found: false };
  var best = null, bestBits = -1;
  table.ranges.forEach(function (r) {
    var parts = String(r.cidr || '').split('/');
    var base = ipToInt_(parts[0]);
    var bits = parseInt(parts[1], 10);
    if (base === null || isNaN(bits) || bits < 0 || bits > 32) return;
    var size = Math.pow(2, 32 - bits);
    var start = Math.floor(base / size) * size;
    if (v >= start && v < start + size && bits > bestBits) { best = r; bestBits = bits; }
  });
  if (!best) return { found: false };
  return { found: true, name: best.name, district: best.district, level: best.level, file: best.file };
}
