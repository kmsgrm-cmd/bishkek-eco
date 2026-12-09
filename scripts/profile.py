"""Типичный суточный ход PM2.5 за последнюю неделю. Запускается раз в сутки и сохраняет profile.json рядом со страницей."""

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


def profile():
    """Типичный суточный ход PM2.5 за последние 14 дней: дворовые датчики (архив sensor.community) и модель CAMS.
    Тяжёлый расчёт, поэтому выполняется раз в сутки, остальное время берётся из прошлого data.json."""
    tz = timezone(timedelta(hours=6))
    today = datetime.now(tz).date().isoformat()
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
    days = [(datetime.now(tz).date() - timedelta(days=d)).isoformat() for d in range(1, 8)]
    def read(day, typ, sid):
        url = f"https://archive.sensor.community/{day}/{day}_{typ}_sensor_{sid}.csv"
        req = urllib.request.Request(url, headers={"User-Agent": "bishkek-eco/1.0"})
        with urllib.request.urlopen(req, timeout=25) as r:
            lines = r.read().decode("utf-8", "replace").splitlines()
        head = lines[0].split(";")
        return [dict(zip(head, l.split(";"))) for l in lines[1:]]
    from concurrent.futures import ThreadPoolExecutor
    jobs = {}
    with ThreadPoolExecutor(12) as ex:
        for sid, key in pm.items():
            for day in days:
                jobs[("pm", sid, day)] = ex.submit(safe, f"archive {sid} {day}", lambda d=day, s=sid: read(d, "sds011", s))
                if key in hum:
                    jobs[("h", sid, day)] = ex.submit(safe, f"archive hum {day}", lambda d=day, k=key: read(d, hum[k][1], hum[k][0]))
    for sid, key in pm.items():
        for day in days:
            rows = jobs[("pm", sid, day)].result() or []
            hrows = jobs[("h", sid, day)].result() if ("h", sid, day) in jobs else []
            hrows = hrows or []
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
    q = urllib.parse.urlencode({"latitude": LAT, "longitude": LON, "hourly": "pm2_5", "timezone": "Asia/Bishkek", "past_days": 7, "forecast_days": 1})
    m = get("https://air-quality-api.open-meteo.com/v1/air-quality?" + q)["hourly"]
    mod = {h: [] for h in range(24)}
    for t, v in zip(m["time"], m["pm2_5"]):
        if v is not None and t[:10] < today:
            mod[int(t[11:13])].append(v)
    return {"date": today, "days": len(days), "sensors": len(pm),
            "measured": [round(statistics.median(per_hour[h]), 1) if per_hour[h] else None for h in range(24)],
            "n": [len(per_hour[h]) for h in range(24)],
            "model": [round(statistics.mean(mod[h]), 1) if mod[h] else None for h in range(24)]}



json.dump(profile(), open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
print(open(sys.argv[1]).read()[:400])
