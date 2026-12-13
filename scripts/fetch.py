"""Собирает данные, для которых нужны ключи или которые тяжело грузить в браузере.
Ключи берутся из переменных окружения (секреты GitHub Actions), в файл не попадают."""
import json, os, re, sys, statistics, time, urllib.request, urllib.parse
from datetime import datetime, timezone, timedelta, date

LAT, LON = 42.87, 74.59
OUT = sys.argv[1] if len(sys.argv) > 1 else "data.json"


def get(url, headers=None, timeout=40):
    req = urllib.request.Request(url, headers={"User-Agent": "bishkek-eco/1.0", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


ERRORS = []  # сбои источников попадают и в журнал запуска, и в data.json, чтобы их было видно со страницы


def safe(name, fn):
    try:
        return fn()
    except Exception as e:  # один упавший источник не должен ронять остальные
        print(f"[{name}] ошибка: {type(e).__name__}: {e}", file=sys.stderr)
        # ключи API в текст ошибки не попадают
        ERRORS.append(re.sub(r"(key|token)=[^&\s]+", r"\1=…", f"{name}: {type(e).__name__}: {str(e)[:120]}", flags=re.I))
        return None


def retry(fn, tries=3):
    """Большие файлы sensor.community иногда отдаются с обрывом: пробуем ещё раз."""
    for i in range(tries):
        try:
            return fn()
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(10 * (i + 1))


def prev_file():
    try:
        return json.load(open(OUT, encoding="utf-8"))
    except Exception:
        return {}


def iqair():
    key = os.environ.get("IQAIR_KEY")
    if not key:
        return None
    q = urllib.parse.urlencode({"city": "Bishkek", "state": "Bishkek", "country": "Kyrgyzstan", "key": key})
    d = get("https://api.airvisual.com/v2/city?" + q)["data"]
    p, w = d["current"]["pollution"], d["current"]["weather"]
    return {"aqi": p["aqius"], "main": p["mainus"], "ts": p["ts"], "temp": w.get("tp"), "hum": w.get("hu"), "wind": w.get("ws")}


def waqi():
    tok = os.environ.get("WAQI_TOKEN")
    if not tok:
        return None
    d = get(f"https://api.waqi.info/map/bounds?latlng=42.70,74.35,43.00,74.85&networks=all&token={tok}")
    if d.get("status") != "ok":
        raise RuntimeError(d)
    return [{"la": s["lat"], "lo": s["lon"], "aqi": s["aqi"], "name": s["station"]["name"], "ts": s["station"]["time"], "uid": s["uid"]} for s in d["data"]]


WAQI_CITIES = {"almaty": (43.24, 76.89), "tashkent": (41.31, 69.28), "dushanbe": (38.56, 68.79), "astana": (51.17, 71.45),
               "moscow": (55.76, 37.62), "ulaanbaatar": (47.89, 106.91), "beijing": (39.9, 116.4), "delhi": (28.61, 77.21),
               "istanbul": (41.01, 28.98), "berlin": (52.52, 13.4)}


def waqi_cities():
    """Медиана подындекса PM2.5 по станциям WAQI в радиусе ~15 км от центра каждого города.
    Берём только PM2.5: общий индекс станции может считаться по одному CO, если датчик частиц молчит."""
    tok = os.environ.get("WAQI_TOKEN")
    if not tok:
        return None
    out = {}
    for c, (la, lo) in WAQI_CITIES.items():
        m = safe(f"waqi map {c}", lambda: get(f"https://api.waqi.info/map/bounds?latlng={la-.15},{lo-.2},{la+.15},{lo+.2}&token={tok}"))
        sts = [s for s in (m or {}).get("data", []) if str(s.get("aqi", "-")).isdigit()]
        sts.sort(key=lambda s: (s["lat"] - la) ** 2 + (s["lon"] - lo) ** 2)
        vals, names = [], []
        for s in sts[:8]:
            if s["uid"] < 0:  # народные датчики: индекс на карте уже считается по PM2.5
                vals.append(int(s["aqi"]))
                names.append(s["station"]["name"])
                continue
            d = safe(f"waqi feed {c}", lambda: get(f"https://api.waqi.info/feed/@{s['uid']}/?token={tok}"))
            pm = ((d or {}).get("data") or {}).get("iaqi", {}).get("pm25", {}).get("v") if d and d.get("status") == "ok" else None
            if pm is not None:
                vals.append(pm)
                names.append(s["station"]["name"])
        out[c] = {"aqi": round(statistics.median(vals)) if vals else None, "n": len(vals), "station": "; ".join(names[:3])}
    return out


def openaq():
    key = os.environ.get("OPENAQ_KEY")
    if not key:
        return None
    h = {"X-API-Key": key}
    locs = get(f"https://api.openaq.org/v3/locations?coordinates={LAT},{LON}&radius=25000&limit=100", h)["results"]
    fresh = max(((l.get("datetimeLast") or {}).get("utc") or "") for l in locs) if locs else None
    print(f"[openaq] станций в 25 км: {len(locs)}, самое свежее показание: {fresh}", file=sys.stderr)
    cutoff = datetime.now(timezone.utc) - timedelta(days=3)
    out = []
    for loc in locs:
        last = (loc.get("datetimeLast") or {}).get("utc")
        if not last or datetime.fromisoformat(last.replace("Z", "+00:00")) < cutoff:
            continue
        params = {s["id"]: (s["parameter"]["name"], s["parameter"].get("units")) for s in loc.get("sensors", [])}
        if not any(p[0] in ("pm25", "pm10") for p in params.values()):
            continue
        latest = safe(f"openaq {loc['id']}", lambda: get(f"https://api.openaq.org/v3/locations/{loc['id']}/latest", h)["results"]) or []
        vals = {}
        for r in latest:
            p = params.get(r.get("sensorsId"))
            if p:
                vals[p[0]] = {"v": r["value"], "u": p[1], "ts": r["datetime"]["utc"]}
        if vals:
            c = loc.get("coordinates") or {}
            out.append({"id": loc["id"], "name": loc.get("name"), "prov": (loc.get("provider") or {}).get("name"),
                        "la": c.get("latitude"), "lo": c.get("longitude"), "v": vals})
    return out


def kgm():
    """Кыргызгидромет: индикативные посты (автоматические датчики) с открытой страницы meteo.kg/ru/air-quality.
    Время в файле местное (UTC+6). Берём только PM2.5 и только посты, которые выходили на связь за последние 3 часа:
    поле aqi не соответствует PM2.5 даже по шкале самого Кыргызгидромета, а PM10 почти равен PM2.5."""
    d = get("https://www.meteo.kg/ru/air-quality-data.json")
    now = datetime.now(timezone.utc)
    out = []
    for x in d:
        try:
            v = float(x.get("pm25"))
            t = datetime.strptime(x["measurementDate"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone(timedelta(hours=6)))
            la, lo = float(x["lat"]), float(x["long"])
        except (TypeError, ValueError, KeyError):
            continue
        age = (now - t).total_seconds()
        if 0 <= v < 1000 and la and lo and -3600 < age < 3 * 3600:
            out.append({"id": x.get("id"), "name": re.sub(r"\s+", " ", str(x.get("name") or "")).strip(), "la": la, "lo": lo,
                        "pm25": round(v, 1), "ts": t.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")})
    print(f"[kyrgyzhydromet] постов в файле: {len(d)}, живых: {len(out)}", file=sys.stderr)
    return out


def safecast():
    since = (date.today() - timedelta(days=730)).isoformat()
    d = get(f"https://api.safecast.org/measurements.json?distance=30000&latitude={LAT}&longitude={LON}&captured_after={since}&per_page=50")
    return [{"v": m["value"], "u": m["unit"], "ts": m["captured_at"], "la": m["latitude"], "lo": m["longitude"]} for m in d]


def winters():
    """Среднесуточный PM2.5 (модель CAMS) за прошлые зимы, 1 декабря — 28 февраля."""
    today = date.today()
    cur = today.year if today.month >= 9 else today.year - 1
    res = []
    for y in range(2022, cur + 1):
        start, end = date(y, 12, 1), min(date(y + 1, 2, 28), today)
        if start > today:
            continue
        q = urllib.parse.urlencode({"latitude": LAT, "longitude": LON, "hourly": "pm2_5", "timezone": "Asia/Bishkek",
                                    "start_date": start.isoformat(), "end_date": end.isoformat()})
        d = get("https://air-quality-api.open-meteo.com/v1/air-quality?" + q)["hourly"]
        days = {}
        for t, v in zip(d["time"], d["pm2_5"]):
            if v is not None:
                days.setdefault(t[:10], []).append(v)
        res.append({"label": f"{y}/{str(y + 1)[2:]}", "start": start.isoformat(),
                    "daily": [round(statistics.mean(v), 1) for k, v in sorted(days.items())]})
    return res



def sensors():
    """Дворовые датчики sensor.community: средние за час и за сутки (сеть сама считает скользящие средние).
    Мгновенные показания дешёвых датчиков шумят, поэтому на странице и в расчётах используются только средние."""
    def area(url):
        out = {}
        for s in get(url, timeout=90):
            la, lo = float(s["location"]["latitude"]), float(s["location"]["longitude"])
            if abs(la - LAT) > 0.12 or abs(lo - LON) > 0.15:
                continue
            out[s["sensor"]["id"]] = {"ty": s["sensor"]["sensor_type"]["name"], "la": la, "lo": lo, "ts": s["timestamp"],
                                      "v": {v["value_type"]: float(v["value"]) for v in s["sensordatavalues"]}}
        return out
    h1 = retry(lambda: area("https://data.sensor.community/static/v2/data.1h.json"))
    h24 = safe("sensors 24h", lambda: retry(lambda: area("https://data.sensor.community/static/v2/data.24h.json"))) or {}
    # если суточный файл так и не загрузился, берём суточные средние из прошлого сбора (не старше двух часов)
    old = {}
    pf = prev_file()
    try:
        if h24 == {} and pf.get("t") and (datetime.now(timezone.utc) - datetime.fromisoformat(pf["t"])).total_seconds() < 2 * 3600:
            old = {x["id"]: x for x in pf.get("sensors") or [] if x.get("pm25_24h") is not None}
    except Exception:
        old = {}
    def hum(src, la, lo):
        for s in src.values():
            if s["la"] == la and s["lo"] == lo and "humidity" in s["v"]:
                return s["v"]["humidity"]
    res = []
    for sid, s in h1.items():
        if "P2" not in s["v"]:
            continue
        d, o = h24.get(sid), old.get(sid)
        res.append({"id": sid, "la": s["la"], "lo": s["lo"], "ts": s["ts"], "pm25": s["v"]["P2"], "pm10": s["v"].get("P1"),
                    "hum": hum(h1, s["la"], s["lo"]),
                    "pm25_24h": d["v"].get("P2") if d else (o["pm25_24h"] if o else None),
                    "hum_24h": hum(h24, s["la"], s["lo"]) if d else (o.get("hum_24h") if o else None)})
    return res


def pm_aqi(x):
    """PM2.5 по индексу US AQI (EPA, 2024), обратный пересчёт."""
    for a, b, i, j in [(0, 9, 0, 50), (9.1, 35.4, 51, 100), (35.5, 55.4, 101, 150), (55.5, 125.4, 151, 200), (125.5, 225.4, 201, 300), (225.5, 325.4, 301, 500)]:
        if x <= j:
            return a + (x - i) * (b - a) / (j - i)
    return 325


def iqair_hist(cur):
    """Почасовая история IQAir за сутки: берётся из прошлого файла и дополняется текущим значением."""
    prev = prev_file().get("iqair_hist") or []
    now = datetime.now(timezone.utc)
    age = lambda ts: (now - datetime.fromisoformat(ts.replace("Z", "+00:00"))).total_seconds()
    h = {x[0]: x[1] for x in prev if age(x[0]) < 25 * 3600}
    if cur and cur.get("ts"):
        h[cur["ts"]] = cur["aqi"]
    return sorted([k, v] for k, v in h.items())


IQ = safe("iqair", iqair)
IQH = safe("iqair_hist", lambda: iqair_hist(IQ)) or []
_day = [v for k, v in IQH if (datetime.now(timezone.utc) - datetime.fromisoformat(k.replace("Z", "+00:00"))).total_seconds() < 24 * 3600]
data = {"t": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sensors": safe("sensors", sensors), "iqair": IQ, "iqair_hist": IQH,
        "iqair_24h": {"pm": round(statistics.mean(pm_aqi(v) for v in _day), 1), "n": len(_day)} if len(_day) >= 12 else None, "waqi": safe("waqi", waqi), "waqi_cities": safe("waqi_cities", waqi_cities), "openaq": safe("openaq", openaq), "kgm": safe("kyrgyzhydromet", kgm),
        "safecast": safe("safecast", safecast), "winters": safe("winters", winters)}
data["errors"] = ERRORS
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
print({k: (len(v) if isinstance(v, list) else bool(v)) for k, v in data.items()})
