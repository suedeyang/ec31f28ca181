#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
高雄市全市版 iPad 電量監控：從 Jamf School 唯讀 API 抓全市裝置，依學校彙總。

每小時由 GitHub Actions 執行（或 GAS 鬧鐘觸發）。輸出：
  site/data/meta.json            門檻與判定服務網址（不含學校清單、網段對照表與全市統計）
  site/data/schools/{代號}.json  各校裝置明細與全市彙總（檔名為 HMAC 代號，網頁依 IP 判定後才載入本校）
  site/data/state.json           跨輪狀態（半夜／連續低電量判斷與 14 天每日最低電量）
  private/ipmap-private.json     IP 網段對照表（不發布，由 workflow 同步到 GAS 判定服務）

資料最小化：只保留裝置代號名稱、電量、最後回報時間、機型、iPadOS 版本、
群組名稱、資產編號。序號、UDID、擁有者、MAC、IP、備註一律丟棄（IP 僅
用於產生「IP 網段→學校」對照表（只進 private/ 與 GAS 判定服務，不寫入裝置明細與公開檔案））；裝置 id 用
UDID 的 SHA-256 雜湊代替。裝置名稱若不像代號（不含數字或含姓名樣式），
以「裝置-xxxxxx」短碼代替。網站不放任何 Jamf School 連結（使用者多為
保管平板的老師，未必有 Jamf 帳號）。

判斷規則與龍華版相同：危險 <20%、偏低 20–49%、半夜（00:00–07:30）回報
不到 80% 且未回升＝半夜沒充飽、兩次回報（間隔 ≥2 小時）都 <50% 且未回升
＝連續低電量、超過 120 小時沒回報＝沒回報。全市裝置量大，狀態以精簡
格式保存（上一筆、2 小時前那筆、半夜追蹤、每日最低），不存完整歷史。

使用：python3 scripts/fetch_city.py --prev prev-state.json --outdir site/data
      --mock mock.json（測試用，讀本機 JSON 代替 API；格式 {"locations":[...],"devices":[...]}）
金鑰由環境變數 JAMF_NETWORK_ID／JAMF_API_KEY 提供（GitHub Secrets），不寫入檔案。
"""

import argparse
import base64
import datetime as dt
import hashlib
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.request

UTC = dt.timezone.utc
CFG = {}
LOW = CRITICAL = NIGHT_FULL = STALE_HOURS = SOFT_STALE_HOURS = None
NIGHT_START = NIGHT_END = None
HISTORY_DAYS = 14
SCHOOL_IP_PREFIXES = ["163.32."]
TPE = dt.timezone(dt.timedelta(hours=8))
CODE_NAME = re.compile(r"^[A-Za-z0-9\-_ .]+$")


def load_config(path=None):
    global CFG, LOW, CRITICAL, NIGHT_FULL, STALE_HOURS, SOFT_STALE_HOURS
    global NIGHT_START, NIGHT_END, HISTORY_DAYS, SCHOOL_IP_PREFIXES, TPE
    if path is None:
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config.json")
    with open(path, encoding="utf-8") as f:
        CFG = json.load(f)
    th = CFG.get("thresholds", {})
    LOW = th.get("low", 50)
    CRITICAL = th.get("critical", 20)
    NIGHT_FULL = th.get("nightFull", 80)
    STALE_HOURS = th.get("staleHours", 120)
    SOFT_STALE_HOURS = th.get("softStaleHours", 72)
    HISTORY_DAYS = CFG.get("historyDays", 14)
    SCHOOL_IP_PREFIXES = CFG.get("schoolIpPrefixes", ["163.32."])
    TPE = dt.timezone(dt.timedelta(hours=CFG.get("utcOffsetHours", 8)))

    def hm(s):
        h, m = str(s).split(":")
        return int(h), int(m)

    NIGHT_START = hm(CFG.get("night", {}).get("start", "00:00"))
    NIGHT_END = hm(CFG.get("night", {}).get("end", "07:30"))


def log(*a):
    print(*a, flush=True)


def make_ssl_context():
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        pass
    if os.path.exists("/etc/ssl/cert.pem"):
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


class JamfSchool:
    def __init__(self, base_url, network_id, api_key):
        self.base = base_url.rstrip("/")
        token = base64.b64encode(f"{network_id}:{api_key}".encode()).decode()
        self.headers = {"Authorization": f"Basic {token}",
                        "X-Server-Protocol-Version": "3",
                        "Accept": "application/json"}
        self.ctx = make_ssl_context()

    def get(self, path, timeout=300):
        req = urllib.request.Request(self.base + path, headers=self.headers, method="GET")
        with urllib.request.urlopen(req, timeout=timeout, context=self.ctx) as resp:
            return json.loads(resp.read().decode("utf-8"))


def extract_list(payload, key=None):
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for k in (key, "devices", "locations", "results", "data", "items"):
            if k and isinstance(payload.get(k), list):
                return payload[k]
    return []


def group_names(raw):
    out = []
    if isinstance(raw, list):
        for g in raw:
            if isinstance(g, str) and g.strip():
                out.append(g.strip())
            elif isinstance(g, dict) and str(g.get("name") or "").strip():
                out.append(str(g["name"]).strip())
    return out


def model_name(m):
    if isinstance(m, dict):
        return str(m.get("name") or m.get("identifier") or "")
    return str(m or "")


def os_version(o):
    if isinstance(o, dict):
        return str(o.get("version") or "")
    if isinstance(o, str):
        return o
    return ""


def parse_time(s):
    if s is None or s == "":
        return None
    if isinstance(s, dict):
        s = s.get("date")
        if not s:
            return None
    if isinstance(s, (int, float)):
        v = float(s) / 1000 if float(s) > 1e11 else float(s)
        try:
            return dt.datetime.fromtimestamp(v, tz=UTC)
        except (OverflowError, OSError, ValueError):
            return None
    try:
        value = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except (ValueError, TypeError, AttributeError):
        return None
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def fix_checkin(s):
    """Jamf School 的 lastCheckin 是台灣本地時間卻帶 Z 後綴，換算成真 UTC。"""
    if not s:
        return None
    if isinstance(s, dict):
        s = s.get("date")
        if not s:
            return None
    try:
        v = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except (ValueError, TypeError, AttributeError):
        return None
    local = v.replace(tzinfo=None).replace(tzinfo=TPE)
    return local.astimezone(UTC)


def iso(t):
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def safe_name(x, did):
    name = str(x.get("name") or "").strip()
    if name and CODE_NAME.match(name) and any(c.isdigit() for c in name):
        return name
    return "裝置-" + (did[:6] if did else "unknown")


CART_LETTER_STOP = {"IPAD", "PAD", "TAB", "IOS", "KH", "ALL"}


def cart_group_from_name(name):
    """由代號式裝置名稱擷取充電車分組（實體位置證據，優先級最高）。

    例：111-A01 → A車；115-GC01 → GC車；A01 → A車；301_B12 → B車。
    只處理代號式名稱（與 safe_name 相同條件），避免把姓名類文字帶進群組標籤。
    """
    if not name or not CODE_NAME.match(name) or not any(c.isdigit() for c in name):
        return ""
    m = re.match(r"^.+?[-_]([A-Za-z]{1,3})\d{1,3}$", name)
    if not m:
        m = re.match(r"^([A-Za-z]{1,3})\d{1,3}$", name)
    if m and m.group(1).upper() not in CART_LETTER_STOP:
        return f"{m.group(1).upper()}車"
    return ""


def derive_group(name):
    """備援分組：由代號式裝置名稱前段推導（班級／年級代號）。

    例：G3-01 → G3；301-05 → 301；iPad-301-05 → iPad-301。
    只處理代號式名稱，避免把姓名類文字帶進群組標籤。
    """
    if not name or not CODE_NAME.match(name) or not any(c.isdigit() for c in name):
        return ""
    cart = cart_group_from_name(name)
    if cart:
        return cart
    parts = re.split(r"[-_]", name)
    if len(parts) >= 2 and parts[-1].isdigit():
        prefix = "-".join(parts[:-1]).strip()
        if prefix:
            return prefix
    return ""


GENERIC_GROUP_WORDS = (
    "all managed", "all ipad", "all device", "kh all", "managed ipad",
    "全體", "全校", "所有裝置", "所有平板",
)
CART_GROUP_WORDS = ("充電車", "cart", "charging")


def _is_generic_group(gname, size, total, school_name):
    """判斷 Jamf 群組是否為全市／全校通用群組（不能拿來分組巡檢）。

    實測（2026-12-19 龍華 111-L25）：groups =
    ["KH All Managed iPad", 校名, "龍華國小全體iPad", "111-L",
     "龍華國小全體iPad(無資優班)"]——第一個是全市通用群組，
    直接取 groups[0] 會把全校擠成一組。
    """
    g = str(gname or "").strip()
    low = g.lower()
    if any(w in low for w in GENERIC_GROUP_WORDS):
        return True
    if school_name and (g == school_name or core_name(g) == core_name(school_name)):
        return True
    # 涵蓋該校 85% 以上裝置的群組視為全校通用（小校單車除外，見 choose_primary_group）
    if total > 50 and size >= total * 0.85:
        return True
    return False


def choose_primary_group(device, group_sizes, total, school_name):
    """為一台裝置選巡檢分組（每台只歸一組，避免重複出現灌水）。

    順序：
    1. 裝置代號的充電車型態（111-A01 → A車）——實體位置證據最強。
    2. 最具體的 Jamf 群組：排除全市／全校通用群組後，含充電車字樣者
       優先，其次取成員最少者（車／班群組約 30 台，全校群組數百台）。
       不信任 Jamf 回傳的群組順序（第一個常是全市通用群組）。
    3. 裝置代號前段（301-05 → 301）。
    4. 未分組。
    小校（≤50 台）若只有一個全校群組（例如單台充電車），保留該群組名稱。
    """
    name = str(device.get("name") or "")
    cart = cart_group_from_name(name)
    if cart:
        return cart
    groups = [g for g in (device.get("groups") or []) if str(g).strip()]
    candidates = [g for g in groups
                  if not _is_generic_group(g, group_sizes.get(g, 0), total, school_name)
                  and group_sizes.get(g, 0) >= 2]
    if candidates:
        def rank(g):
            is_cart = any(w in str(g).lower() for w in CART_GROUP_WORDS) or "車" in str(g)
            return (0 if is_cart else 1, group_sizes.get(g, 0), len(str(g)), str(g))
        return sorted(candidates, key=rank)[0]
    derived = derive_group(name)
    if derived:
        return derived
    specific = [g for g in groups
                if not _is_generic_group(g, group_sizes.get(g, 0), total, school_name)]
    if specific:
        # 只剩成員很少的專屬群組（例如「教師借用」僅 1 台）：用它比「未分組」更能指引巡檢
        return sorted(specific, key=lambda g: (group_sizes.get(g, 0), str(g)))[0]
    if total <= 50 and groups:
        # 小校只有全校群組：用該群組名（如「幼兒園充電車」）比「未分組」更能指引巡檢
        return sorted(groups, key=lambda g: (group_sizes.get(g, 0), str(g)))[0]
    return "未分組"


def assign_primary_groups(devices, school_name):
    """依同一學校的裝置群組規模，為每台裝置寫入 group（巡檢分組）。"""
    sizes = {}
    for d in devices:
        for g in (d.get("groups") or []):
            sizes[g] = sizes.get(g, 0) + 1
    total = len(devices)
    for d in devices:
        d["group"] = choose_primary_group(d, sizes, total, school_name)


def sanitize(raw_devices):
    """欄位白名單：只留必要欄位，其餘（序號、擁有者、網路資訊等）在此丟棄。"""
    out = []
    for x in raw_devices:
        if not isinstance(x, dict) or x.get("inTrash") is True:
            continue
        udid = str(x.get("UDID") or "")
        did = hashlib.sha256(udid.encode()).hexdigest()[:16] if udid else ""
        if not did:
            continue
        bat = x.get("batteryLevel")
        if isinstance(bat, str):
            try:
                bat = float(bat)
            except ValueError:
                bat = None
        if isinstance(bat, (int, float)) and 0 <= bat <= 1:
            bat = round(bat * 100)
        if isinstance(bat, float) and bat.is_integer():
            bat = int(bat)
        # 保留 Jamf 原始群組清單（供裝置詳情顯示）；巡檢分組 group 在
        # 依學校彙總後由 assign_primary_groups 決定（Jamf 群組順序不可信，
        # 第一個常是「KH All Managed iPad」等全市通用群組）。
        groups = group_names(x.get("groups"))
        out.append({
            "id": did,
            "name": safe_name(x, did),
            "assetTag": str(x.get("assetTag") or ""),
            "model": model_name(x.get("model")),
            "os": os_version(x.get("os")),
            "battery": bat if isinstance(bat, (int, float)) else None,
            "reportedAt": fix_checkin(x.get("lastCheckin")),
            "groups": groups,
            "locationId": str(x.get("locationId")),
            "ip": device_ip(x),
        })
    return out


def device_ip(x):
    """裝置回報的 IP（僅供產生 IP 網段→學校對照表，不寫入裝置明細）。"""
    ni = x.get("networkInformation")
    ip = ""
    if isinstance(ni, dict):
        ip = str(ni.get("IPAddress") or "")
    if not ip:
        ip = str(x.get("IPAddress") or "")
    parts = ip.split(".")
    if len(parts) == 4 and all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
        return ip
    return ""


# ── 學校分類：行政區與學制 ─────────────────────────────────────
DISTRICT_RE = re.compile(r"高雄市(?:私立|市立)?(.+?區)")
# 郵遞區號前三碼 → 行政區（名稱沒有「區」字時的備援，例如私立學校）
POSTAL_DISTRICT = {
    "800": "新興區", "801": "前金區", "802": "苓雅區", "803": "鹽埕區", "804": "鼓山區",
    "805": "旗津區", "806": "前鎮區", "807": "三民區", "811": "楠梓區", "812": "小港區",
    "813": "左營區", "814": "仁武區", "815": "大社區", "820": "岡山區", "821": "路竹區",
    "822": "阿蓮區", "823": "田寮區", "824": "燕巢區", "825": "橋頭區", "826": "梓官區",
    "827": "彌陀區", "828": "永安區", "829": "湖內區", "830": "鳳山區", "831": "大寮區",
    "832": "林園區", "833": "鳥松區", "840": "大樹區", "842": "旗山區", "843": "美濃區",
    "844": "六龜區", "845": "內門區", "846": "杉林區", "847": "甲仙區", "848": "桃源區",
    "849": "那瑪夏區", "851": "茂林區", "852": "茄萣區",
}


def parse_school(name, is_district=False, postal_code=None):
    """從地點名稱解析行政區與學制。例：高雄市鼓山區龍華國民小學 →（鼓山區，國小）。"""
    name = str(name or "")
    if is_district:
        return "市府", "教育局"
    m = DISTRICT_RE.search(name)
    district = m.group(1) if m else POSTAL_DISTRICT.get(str(postal_code or "")[:3], "未分類")
    if "國民中小學" in name:
        level = "國中小"
    elif "國民小學" in name or "國小" in name:
        level = "國小"
    elif "國民中學" in name or "國中" in name:
        level = "國中"
    elif "高級中學" in name or "高中" in name or "完全中學" in name:
        level = "高中"
    elif "特殊教育" in name or "特教學校" in name:
        level = "特教學校"
    elif "幼兒園" in name:
        level = "幼兒園"
    else:
        level = "其他"
    return district, level


# ── 官方學校資料與網段對照（教育局 Open Data＋TANet WHOIS）────
# schools-kh.json：教育局學校資料 Open Data 快照（學校代碼／行政區／教育階段別）。
# ip-ranges.json：TANet WHOIS 用戶單位網段（CIDR → 學校中文名），由掃描產生。
# 兩者皆為公開資料；分類與 IP 判校以官方資料優先，名稱解析與裝置 IP 推導為備援。
DISTRICT_NAMES = [
    "鹽埕區", "鼓山區", "左營區", "楠梓區", "三民區", "新興區", "前金區", "苓雅區",
    "前鎮區", "旗津區", "小港區", "鳳山區", "林園區", "大寮區", "大樹區", "仁武區",
    "大社區", "鳥松區", "岡山區", "橋頭區", "燕巢區", "田寮區", "阿蓮區", "路竹區",
    "湖內區", "茄萣區", "永安區", "彌陀區", "梓官區", "旗山區", "美濃區", "六龜區",
    "杉林區", "內門區", "甲仙區", "那瑪夏區", "茂林區", "桃源區",
]
NAME_ALIASES = {
    "高雄高中": "高雄中學", "高雄師大附高中": "高師大附中",
    "高雄科技大學附設實驗高中": "高科實中", "高雄科技大學附屬實驗高中": "高科實中",
    "道明高中": "道明中學", "普門高中": "普門中學",
    "高雄餐旅大學附屬高中": "高餐大附中", "高雄餐旅大學附屬餐旅高中": "高餐大附中",
    "成功啟智學校": "成功特殊教育學校", "高雄啟智學校": "高雄特殊教育學校",
    "巴楠花部落小學": "巴楠花部落中小學",
}


def core_name(name):
    """把各來源的校名正規化成可比對的核心名（去掉縣市／行政區／設立別與全稱後綴）。"""
    n = str(name or "").strip().replace("財團法人", "")
    n = re.sub(r"^高雄市(立|私立)?", "", n)
    for d in DISTRICT_NAMES:
        n = n.replace(d, "")
    n = re.sub(r"^(市立|私立|國立|立)", "", n)
    n = n.replace("國民中小學", "國中小").replace("國民小學", "國小").replace("國民中學", "國中")
    n = n.replace("女子高級中學", "女中")
    n = n.replace("高級工業職業學校", "高工").replace("高級商業職業學校", "高商")
    n = n.replace("高級家事商業職業學校", "家商").replace("高級工商職業學校", "工商")
    n = n.replace("高級商工職業學校", "商工")
    n = n.replace("高級農工職業學校", "農工").replace("高級藝術職業學校", "藝校")
    n = n.replace("高級工業家事職業學校", "工家")
    n = n.replace("高級中等學校", "高中")
    n = n.replace("高級中學", "高中").replace("師範大學附屬", "師大附")
    return NAME_ALIASES.get(n, n)


def district_of(name):
    for d in DISTRICT_NAMES:
        if d in str(name or ""):
            return d
    return ""


def load_json_beside(filename):
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), filename)
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def build_school_matcher():
    """回傳 match(name) → 官方學校資料 dict 或 None（同名多校以行政區消歧）。"""
    data = load_json_beside("schools-kh.json")
    by_core = {}
    if data:
        for s in data.get("schools", []):
            by_core.setdefault(core_name(s.get("name")), []).append(s)

    def match(name):
        cands = by_core.get(core_name(name)) or []
        d = district_of(name)
        if len(cands) == 1:
            # 單一候選也要核對行政區：名稱帶行政區且與候選不同 → 不是同一校
            # （例：田寮區新興國小不可對到新興區新興國小）。名稱無行政區
            # （市立…國中）或候選無行政區時才直接採用。
            cd = cands[0].get("district") or ""
            if d and cd and d != cd:
                return None
            return cands[0]
        if len(cands) > 1:
            same = [c for c in cands if c.get("district") == d]
            if len(same) == 1:
                return same[0]
        return None

    return match


def ip_to_int(ip):
    parts = str(ip).split(".")
    if len(parts) != 4:
        return None
    try:
        nums = [int(p) for p in parts]
    except ValueError:
        return None
    if any(n < 0 or n > 255 for n in nums):
        return None
    return (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]


def cidr_span(cidr):
    ip, _, bits = str(cidr).partition("/")
    base = ip_to_int(ip)
    if base is None:
        return None
    try:
        b = int(bits)
    except ValueError:
        return None
    if b < 0 or b > 32:
        return None
    size = 1 << (32 - b)
    start = base & (~(size - 1) & 0xFFFFFFFF)
    return start, start + size - 1, b


def build_ipmap_ranges(devs, loc_meta, match_school):
    """產生「IP 網段 → 學校」對照（CIDR 清單，最具體網段優先）。

    官方網段（TANet WHOIS，scripts/ip-ranges.json）優先：以校名對照到 Jamf
    地點；裝置回報 IP 推導的 /24 只補官方網段未涵蓋的缺口。網頁端以
    最長前綴（最具體）網段判定訪客學校。
    """
    ranges = []
    covered = []  # (start, end)
    official = load_json_beside("ip-ranges.json") or {}
    if not (official.get("ranges")):
        log("警告：找不到官方網段表 scripts/ip-ranges.json，本輪僅用裝置 IP 推導判定學校，"
            "自動判校涵蓋率將下降。正式部署請設定 GitHub Secret IP_RANGES_JSON（見 README-設定步驟.md）。")
    # Jamf 地點：核心名 → locationId（同名多地點以行政區消歧）
    loc_by_core = {}
    for lid, meta in loc_meta.items():
        loc_by_core.setdefault(core_name(meta["name"]), []).append((lid, meta))

    def loc_for(name):
        cands = loc_by_core.get(core_name(name)) or []
        d = district_of(name)
        if len(cands) == 1:
            # 同名校防呆：網段校名帶行政區時，Jamf 地點的行政區必須相同，
            # 否則視為該校在 Jamf 無地點（回傳 None → 該網段不對應任何學校），
            # 不可把田寮區新興國小的網段對到新興區新興國小。地點行政區
            # 未分類時不擋（名稱解析不到行政區的少數地點）。
            cd = cands[0][1].get("district") or ""
            if d and cd and cd != "未分類" and d != cd:
                return None
            return cands[0][0]
        if len(cands) > 1:
            same = [c for c in cands if c[1].get("district") == d]
            if len(same) == 1:
                return same[0][0]
        return None

    for cidr, sname in (official.get("ranges") or {}).items():
        span = cidr_span(cidr)
        if not span or span[2] < 16:
            continue  # 略過 /16 等管理單位大網段
        lid = loc_for(sname)
        if not lid:
            continue
        ranges.append({"cidr": cidr, "locationId": lid, "name": loc_meta[lid]["name"], "source": "official"})
        covered.append((span[0], span[1]))

    def is_covered(ip_int):
        return any(s <= ip_int <= e for s, e in covered)

    counts = {}
    for x in devs:
        ip = x.get("ip") or ""
        if not ip or not any(ip.startswith(p) for p in SCHOOL_IP_PREFIXES):
            continue
        ip_int = ip_to_int(ip)
        if ip_int is None or is_covered(ip_int):
            continue
        prefix = ".".join(ip.split(".")[:3])
        counts.setdefault(prefix, {})
        counts[prefix][x["locationId"]] = counts[prefix].get(x["locationId"], 0) + 1
    for prefix, per_loc in counts.items():
        ranked = sorted(per_loc.items(), key=lambda kv: -kv[1])
        if ranked[0][1] >= 3 and (len(ranked) == 1 or ranked[0][1] > ranked[1][1]):
            lid = ranked[0][0]
            ranges.append({"cidr": prefix + ".0/24", "locationId": lid,
                           "name": (loc_meta.get(lid) or {}).get("name", ""), "source": "derived"})
    ranges.sort(key=lambda r: -(cidr_span(r["cidr"]) or (0, 0, 0))[2])
    return ranges


# ── 半夜／連續低電量判斷（精簡狀態，規則同龍華版）──────────────
def is_night(t):
    hm = t.astimezone(TPE).timetuple()[3:5]
    if NIGHT_START <= NIGHT_END:
        return NIGHT_START <= hm < NIGHT_END
    return hm >= NIGHT_START or hm < NIGHT_END


def night_date(t):
    local = t.astimezone(TPE)
    if NIGHT_START > NIGHT_END and local.timetuple()[3:5] >= NIGHT_START:
        local += dt.timedelta(days=1)
    return local.strftime("%Y-%m-%d")


def update_state(st, rep, bat, now):
    """把一筆新回報併入精簡狀態，回傳 (flags, night_of, trend)。

    st 格式：{"p":[t,b] 最新一筆, "q":[t,b] 至少 2 小時前那筆,
              "n":{"d":日期,"t":半夜回報時間,"b":當時電量,"low":之後最低,"rec":是否已回升},
              "d":[[日期,當日最低],...]}
    """
    flags = []
    night_of = None
    trend = None
    age_h = (now - rep).total_seconds() / 3600 if rep else None
    if bat is not None:
        if bat < CRITICAL:
            flags.append("critical")
        elif bat < LOW:
            flags.append("low")
    if age_h is None or age_h > STALE_HOURS:
        flags.append("stale")

    if rep and bat is not None:
        p = st.get("p")
        if not p or parse_time(p[0]) != rep:
            # 新的一筆回報
            if p:
                trend = bat - p[1]
                if (rep - parse_time(p[0])).total_seconds() >= 2 * 3600:
                    st["q"] = p
            st["p"] = [iso(rep), bat]
            # 每日最低
            day = rep.astimezone(TPE).strftime("%Y-%m-%d")
            days = dict(st.get("d") or [])
            days[day] = bat if day not in days else min(days[day], bat)
            cutoff = (now - dt.timedelta(days=HISTORY_DAYS)).astimezone(TPE).strftime("%Y-%m-%d")
            st["d"] = sorted([k, v] for k, v in days.items() if k >= cutoff)
            # 半夜追蹤
            if is_night(rep):
                st["n"] = {"d": night_date(rep), "t": iso(rep), "b": bat, "low": bat, "rec": False}
            elif st.get("n"):
                n = st["n"]
                n["low"] = min(n["low"], bat)
                if bat >= n["low"] + 2:
                    n["rec"] = True
    # 半夜沒充飽：20 小時內的半夜回報不到門檻、現在也還不到、且未回升
    n = st.get("n")
    if n and bat is not None and n.get("b") is not None and n["b"] < NIGHT_FULL and bat < NIGHT_FULL and not n.get("rec"):
        nt = parse_time(n.get("t"))
        if nt and (now - nt).total_seconds() < 20 * 3600:
            flags.append("night")
            night_of = n.get("d")
    # 連續低電量：最新一筆與至少 2 小時前那筆都低於門檻且未回升
    p, q = st.get("p"), st.get("q")
    if p and q and p[1] < LOW and q[1] < LOW and p[1] <= q[1] + 2:
        flags.append("persist")
    return flags, night_of, trend


def summarize(devices):
    s = {"total": len(devices)}
    for f in ("critical", "low", "night", "persist", "stale"):
        s[f] = sum(1 for d in devices if f in d["flags"])
    s["needCheck"] = sum(1 for d in devices if "stale" not in d["flags"]
                         and any(f in d["flags"] for f in ("critical", "low", "night", "persist")))
    bats = [d["battery"] for d in devices if d["battery"] is not None]
    s["avgBattery"] = round(sum(bats) / len(bats), 1) if bats else None
    os_counts = {}
    for d in devices:
        if d["os"]:
            os_counts[d["os"]] = os_counts.get(d["os"], 0) + 1
    s["osCounts"] = os_counts
    return s


def load_state(path):
    if not path or not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    devices = data.get("devices") if isinstance(data, dict) else None
    if not isinstance(devices, dict):
        raise ValueError("上一輪狀態檔格式不正確")
    return devices


def school_file_token(location_id, secret):
    """各校資料檔的不可猜測檔名（HMAC），避免以地點編號逐一列舉他校資料。"""
    import hmac as hmac_mod
    return hmac_mod.new(secret.encode(), str(location_id).encode(), hashlib.sha256).hexdigest()[:20]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prev", default="prev-state.json")
    ap.add_argument("--outdir", default="site/data")
    ap.add_argument("--privatedir", default="private", help="IP 網段對照表輸出目錄（不發布，只供同步到查詢服務）")
    ap.add_argument("--config", default=None)
    ap.add_argument("--mock", default=None, help="測試用：讀本機 JSON（{\"locations\":[...],\"devices\":[...]}）代替 API")
    a = ap.parse_args()
    load_config(a.config)
    try:
        state = load_state(a.prev)
    except (OSError, ValueError, TypeError) as e:
        raise SystemExit(f"無法使用上一輪狀態，為保護紀錄已停止更新：{e}") from e
    now = dt.datetime.now(UTC)

    if a.mock:
        payload = json.load(open(a.mock, encoding="utf-8"))
        locations = payload.get("locations", [])
        raw = payload.get("devices", [])
        log(f"測試模式：{a.mock}，地點 {len(locations)} 個、原始裝置 {len(raw)} 台")
    else:
        jamf = JamfSchool(os.environ["JAMF_BASE_URL"], os.environ["JAMF_NETWORK_ID"],
                          os.environ["JAMF_API_KEY"])
        locations = extract_list(jamf.get("/locations"), "locations")
        log(f"地點 {len(locations)} 個，抓取全部裝置…")
        raw = extract_list(jamf.get("/devices"), "devices")
        log(f"Jamf School 回傳 {len(raw)} 台裝置")

    loc_meta = {}
    match_school = build_school_matcher()
    for l in locations:
        if not isinstance(l, dict):
            continue
        lid = str(l.get("id"))
        district, level = parse_school(l.get("name"), bool(l.get("isDistrict")), l.get("postalCode"))
        official = match_school(l.get("name"))
        if official:  # 教育局 Open Data 為準（行政區與教育階段別）
            district = official.get("district") or district
            level = official.get("level") or level
        loc_meta[lid] = {"name": str(l.get("name") or f"Location {lid}"),
                         "district": district, "level": level}

    devs = sanitize(raw)
    if not devs:
        raise SystemExit("過濾後沒有裝置，請檢查金鑰與租戶設定，已停止更新")
    log(f"白名單過濾後 {len(devs)} 台")

    by_school = {}
    new_state = {}
    for x in devs:
        st = state.get(x["id"]) or {}
        flags, night_of, trend = update_state(st, x["reportedAt"], x["battery"], now)
        new_state[x["id"]] = st
        d = {
            "id": x["id"], "name": x["name"], "assetTag": x["assetTag"],
            "model": x["model"], "os": x["os"], "battery": x["battery"],
            "reportedAt": iso(x["reportedAt"]), "contactAt": iso(x["reportedAt"]),
            "trend": trend, "flags": flags, "nightOf": night_of,
            "groups": x["groups"], "history": st.get("d") or [],
        }
        by_school.setdefault(x["locationId"], []).append(d)

    os.makedirs(os.path.join(a.outdir, "schools"), exist_ok=True)
    thresholds = {"low": LOW, "critical": CRITICAL, "nightFull": NIGHT_FULL,
                  "staleHours": STALE_HOURS, "softStaleHours": SOFT_STALE_HOURS,
                  "nightStart": "%02d:%02d" % NIGHT_START, "nightEnd": "%02d:%02d" % NIGHT_END}

    schools = []
    secret = os.environ.get("SCHOOL_FILE_SECRET") or "dev-secret-change-me"
    if secret == "dev-secret-change-me":
        log("警告：未設定 SCHOOL_FILE_SECRET，各校資料檔名使用開發用密鑰（正式部署請設定 GitHub Secret）")
    file_of = {}
    prepared = []
    for lid, devices in by_school.items():
        devices.sort(key=lambda d: (d["battery"] if d["battery"] is not None else 999, d["name"]))
        meta = loc_meta.get(lid, {"name": f"Location {lid}", "district": "未分類", "level": "其他"})
        # 巡檢分組：依本校群組規模選最具體群組（見 assign_primary_groups）
        assign_primary_groups(devices, meta["name"])
        s = summarize(devices)
        s.update({"name": meta["name"], "district": meta["district"], "level": meta["level"]})
        schools.append(s)
        prepared.append((lid, devices, meta, s))
    schools.sort(key=lambda s: -s["total"])

    districts = {}
    for s in schools:
        d = districts.setdefault(s["district"], {"district": s["district"], "schools": 0, "total": 0,
                                                  "critical": 0, "low": 0, "night": 0, "persist": 0,
                                                  "stale": 0, "needCheck": 0})
        d["schools"] += 1
        for k in ("total", "critical", "low", "night", "persist", "stale", "needCheck"):
            d[k] += s[k]
    city = {"schools": len(schools), "total": sum(s["total"] for s in schools)}
    for k in ("critical", "low", "night", "persist", "stale", "needCheck"):
        city[k] = sum(s[k] for s in schools)
    bats = [d["battery"] for devs_ in by_school.values() for d in devs_ if d["battery"] is not None]
    city["avgBattery"] = round(sum(bats) / len(bats), 1) if bats else None

    # 各校資料檔（檔名為 HMAC 代號）：全市彙總只放進各校檔，判定成功後
    # 才顯示；meta.json 不含任何統計，校外 IP 只會看到判定提示。
    for lid, devices, meta, s in prepared:
        token = school_file_token(lid, secret)
        file_of[lid] = f"data/schools/{token}.json"
        with open(os.path.join(a.outdir, "schools", f"{token}.json"), "w", encoding="utf-8") as f:
            json.dump({"generatedAt": iso(now), "name": meta["name"],
                       "district": meta["district"], "level": meta["level"],
                       "thresholds": thresholds, "city": city,
                       "summary": s, "devices": devices}, f, ensure_ascii=False, separators=(",", ":"))

    # 公開 meta.json 只放門檻與判定服務網址，不放學校清單、網段對照表
    # 與全市統計：網頁依訪客 IP 向查詢服務（GAS）問「我屬於哪一校」，
    # 服務只回該校資料檔位置；各校檔名為 HMAC 不可猜測，避免列舉他校資料。
    with open(os.path.join(a.outdir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump({"generatedAt": iso(now), "thresholds": thresholds,
                   "lookupUrl": CFG.get("lookupUrl", "")},
                  f, ensure_ascii=False, separators=(",", ":"))
    ranges = build_ipmap_ranges(devs, loc_meta, match_school)
    # 網段對應得到 Jamf 地點、但該地點目前 0 台裝置的學校：補產一份
    # 空的學校資料檔（總數 0），讓判定服務回傳真實檔案位置，網站與
    # 檢視頁能正確顯示「0 台」，而不是 file 為空造成載入失敗。
    # 全市彙總（city）維持只計有裝置的學校，不受此補檔影響。
    n_empty = 0
    for r in ranges:
        lid = r["locationId"]
        if lid in file_of:
            continue
        meta = loc_meta.get(lid) or {"name": r.get("name", ""), "district": "", "level": ""}
        s = summarize([])
        s.update({"name": meta["name"], "district": meta["district"], "level": meta["level"]})
        token = school_file_token(lid, secret)
        file_of[lid] = f"data/schools/{token}.json"
        with open(os.path.join(a.outdir, "schools", f"{token}.json"), "w", encoding="utf-8") as f:
            json.dump({"generatedAt": iso(now), "name": meta["name"],
                       "district": meta["district"], "level": meta["level"],
                       "thresholds": thresholds, "city": city,
                       "summary": s, "devices": []}, f, ensure_ascii=False, separators=(",", ":"))
        n_empty += 1
    if n_empty:
        log(f"補產 0 台裝置學校的資料檔：{n_empty} 校")
    private_ranges = []
    for r in ranges:
        lid = r["locationId"]
        meta = loc_meta.get(lid) or {}
        private_ranges.append({"cidr": r["cidr"], "locationId": lid,
                               "name": meta.get("name", r.get("name", "")),
                               "district": meta.get("district", ""), "level": meta.get("level", ""),
                               "file": file_of.get(lid, ""), "source": r["source"]})
    os.makedirs(a.privatedir, exist_ok=True)
    with open(os.path.join(a.privatedir, "ipmap-private.json"), "w", encoding="utf-8") as f:
        json.dump({"generatedAt": iso(now), "ranges": private_ranges}, f, ensure_ascii=False, separators=(",", ":"))
    n_off = sum(1 for r in ranges if r["source"] == "official")
    log(f"IP 網段對照表（私有，不發布）：{len(ranges)} 個網段（官方 {n_off}、裝置推導 {len(ranges) - n_off}）")
    with open(os.path.join(a.outdir, "state.json"), "w", encoding="utf-8") as f:
        json.dump({"generatedAt": iso(now), "devices": new_state}, f, ensure_ascii=False, separators=(",", ":"))
    log("完成：", json.dumps(city, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
