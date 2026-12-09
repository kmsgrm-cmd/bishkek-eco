"""Собирает данные, для которых нужны ключи или которые тяжело грузить в браузере.
Ключи берутся из переменных окружения (секреты GitHub Actions), в файл не попадают."""
import json, os, sys, statistics, urllib.request, urllib.parse
from datetime import datetime, timezone, timedelta, date

LAT, LON = 42.87, 74.59
OUT = sys.argv[1] if len(sys.argv) > 1 else "data.json"


def get(url, headers=None, timeout=40):
    req = urllib.request.Request(url, headers={"User-Agent": "bishkek-eco/1.0", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def safe(name, fn):
    try:
        return fn()
    except Exception as e:  # один упавший источник не должен ронять остальные
        print(f"[{name}] ошибка: {type(e).__name__}: {e}", file=sys.stderr)
        return None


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


def profile():
    """Типичный суточный ход PM2.5 за последние 14 дней: дворовые датчики (архив sensor.community) и модель CAMS.
    Тяжёлый расчёт, поэтому выполняется раз в сутки, остальное время берётся из прошлого data.json."""
    tz = timezone(timedelta(hours=6))
    today = datetime.now(tz).date().isoformat()
    prev = safe("prev", lambda: get("https://raw.githubusercontent.com/kmsgrm-cmd/bishkek-eco/data/data.json"))
    if prev and (prev.get("profile") or {}).get("date") == today:
        return prev["profile"]
    sens = get("https://data.sensor.community/airrohr/v1/filter/area=42.87,74.59,12", timeout=90)
    pm, hum = {}, {}
    for s in sens:
        st = s["sensor"]["sensor_type"]["name"]
        key = (s["location"]["latitude"], s["location"]["longitude"])
        if st == "SDS011":
            pm[s["sensor"]["id"]] = key
        elif st in ("DHT22", "BME280"):
            hum[key] = (s["sensor"]["id"], st.lower())
    per_hour = {h: [] for h in range(24)}
    days = [(datetime.now(tz).date() - timedelta(days=d)).isoformat() for d in range(1, 15)]
    def read(day, typ, sid):
        url = f"https://archive.sensor.community/{day}/{day}_{typ}_sensor_{sid}.csv"
        req = urllib.request.Request(url, headers={"User-Agent": "bishkek-eco/1.0"})
        with urllib.request.urlopen(req, timeout=60) as r:
            lines = r.read().decode("utf-8", "replace").splitlines()
        head = lines[0].split(";")
        return [dict(zip(head, l.split(";"))) for l in lines[1:]]
    for sid, key in pm.items():
        for day in days:
            rows = safe(f"archive {sid} {day}", lambda: read(day, "sds011", sid)) or []
            hrows = []
            if key in hum:
                hrows = safe(f"archive hum {day}", lambda: read(day, hum[key][1], hum[key][0])) or []
            hh = {}
            for r in hrows:
                try:
                    t = datetime.fromisoformat(r["timestamp"]).replace(tzinfo=timezone.utc).astimezone(tz)
                    hh.setdefault((t.date(), t.hour), []).append(float(r["humidity"]))
                except Exception:
                    pass
            agg = {}
            for r in rows:
                try:
                    t = datetime.fromisoformat(r["timestamp"]).replace(tzinfo=timezone.utc).astimezone(tz)
                    agg.setdefault((t.date(), t.hour), []).append(float(r["P2"]))
                except Exception:
                    pass
            for k, v in agg.items():
                hv = hh.get(k)
                if hv and statistics.mean(hv) > 85:
                    continue
                per_hour[k[1]].append(statistics.mean(v))
    q = urllib.parse.urlencode({"latitude": LAT, "longitude": LON, "hourly": "pm2_5", "timezone": "Asia/Bishkek", "past_days": 14, "forecast_days": 1})
    m = get("https://air-quality-api.open-meteo.com/v1/air-quality?" + q)["hourly"]
    mod = {h: [] for h in range(24)}
    for t, v in zip(m["time"], m["pm2_5"]):
        if v is not None and t[:10] < today:
            mod[int(t[11:13])].append(v)
    return {"date": today, "days": len(days), "sensors": len(pm),
            "measured": [round(statistics.median(per_hour[h]), 1) if per_hour[h] else None for h in range(24)],
            "n": [len(per_hour[h]) for h in range(24)],
            "model": [round(statistics.mean(mod[h]), 1) if mod[h] else None for h in range(24)]}


data = {"t": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "iqair": safe("iqair", iqair), "waqi": safe("waqi", waqi), "waqi_cities": safe("waqi_cities", waqi_cities), "openaq": safe("openaq", openaq),
        "safecast": safe("safecast", safecast), "winters": safe("winters", winters), "profile": safe("profile", profile)}
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
print({k: (len(v) if isinstance(v, list) else bool(v)) for k, v in data.items()})
