"""Модель «погода → смог» для прогноза на три дня.

Раз в сутки:
1. Дополняет history.json: среднесуточный PM2.5 по дворовым датчикам (архив sensor.community, без часов
   с влажностью выше 85% и без аномальных датчиков), погода (слой перемешивания, ветер, температура у земли
   и на уровне 850 гПа, осадки) и модель CAMS за тот же день.
2. Подбирает коэффициенты: log(PM2.5) = a + b·log(слой) + c·ветер + d·инверсия + e·осадки + f·температура + g·log(CAMS).
   Гребневая регрессия на стандартизованных признаках, чтобы при небольшом числе дней модель не «заучивала» шум.
3. Честно проверяет её: каждый день прогнозируется моделью, обученной только на предыдущих днях, и сравнивается
   с нынешним способом (CAMS × поправка по вчерашнему дню). Результат пишется в model.json; страница включает
   новую модель, только если она точнее.
4. Ведёт журнал forecast_log.json: прогнозы обоих способов на 1–3 дня вперёд и фактические значения,
   чтобы через пару недель было видно реальную точность.
"""
import json, math, os, statistics, sys, time, urllib.error, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta, date

LAT, LON = 42.87, 74.59
TZ = timezone(timedelta(hours=6))
HIST, MODEL, LOG = "history.json", "model.json", "forecast_log.json"
# отопительные сезоны: модель учится только на них, летом смог устроен иначе
# (с 15 октября по 31 марта, начиная с 2024 года; новый сезон добавляется сам)
_t = datetime.now(timezone(timedelta(hours=6))).date()
SEASONS = [(date(y, 10, 15), date(y + 1, 3, 31)) for y in range(2024, (_t.year if _t.month >= 10 else _t.year - 1) + 1)]
FEATS = ["lblh", "wind", "inv", "rain", "t2m"]
LAMBDA = 5.0


def get(url, timeout=60, raw=False):
    req = urllib.request.Request(url, headers={"User-Agent": "bishkek-eco/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        b = r.read().decode("utf-8", "replace")
    return b if raw else json.loads(b)


def safe(fn, *a):
    try:
        return fn(*a)
    except Exception as e:
        return None


def load(p, d):
    try:
        return json.load(open(p, encoding="utf-8"))
    except Exception:
        return d


def in_season(d):
    return any(a <= d <= b for a, b in SEASONS)


# ---------- измерения ----------
PM_T, HUM_T = ("SDS011", "SPS30", "PMS5003", "PMS7003"), ("DHT22", "BME280", "SHT31")


def sensor_list(known):
    """Датчики PM в радиусе 12 км и парные датчики влажности (тот же адрес).
    Список — объединение трёх: кто на связи сейчас, кто передавал хоть что-то за сутки (датчики с перерывами
    в связи иначе выпадают) и все, кто уже есть в истории. Так история не зависит от минуты запуска."""
    pm, hum = {}, {}
    def add(items):
        for s in items:
            st = s["sensor"]["sensor_type"]["name"]
            la, lo = float(s["location"]["latitude"]), float(s["location"]["longitude"])
            if (la - LAT) ** 2 * 111 ** 2 + (lo - LON) ** 2 * 81.6 ** 2 > 12 ** 2:
                continue
            key = (round(la, 5), round(lo, 5))
            if st in PM_T:
                pm[str(s["sensor"]["id"])] = (st.lower(), key)
            elif st in HUM_T:
                hum[key] = (s["sensor"]["id"], st.lower())
    add(safe(get, "https://data.sensor.community/airrohr/v1/filter/area=42.87,74.59,12", 120) or [])
    add(safe(get, "https://data.sensor.community/static/v2/data.24h.json", 180) or [])
    for sid, v in known.items():
        if sid not in pm:
            pm[sid] = (v["t"], tuple(v["k"]))
        if v.get("h") and tuple(v["k"]) not in hum:
            hum[tuple(v["k"])] = tuple(v["h"])
    return {sid: {"t": t, "k": list(k), "h": list(hum[k]) if k in hum else None} for sid, (t, k) in pm.items()}


def city_rh(start, end):
    """Почасовая влажность воздуха в городе (модель погоды): для датчиков без своего измерителя влажности."""
    q = dict(latitude=LAT, longitude=LON, timezone="Asia/Bishkek", start_date=start, end_date=end, hourly="relative_humidity_2m")
    h = get("https://historical-forecast-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q))["hourly"]
    return {(t[:10], int(t[11:13])): v for t, v in zip(h["time"], h["relative_humidity_2m"]) if v is not None}


FAILED = set()  # дни, за которые архив не ответил из-за сбоя (не «нет файла»): пересчитываются в следующий раз


def read_csv(day, typ, sid):
    """Файл архива за сутки. Нет файла (404) — датчик в тот день молчал. Иные сбои повторяются;
    если архив так и не ответил, день запоминается и пересчитывается при следующем запуске."""
    url = f"https://archive.sensor.community/{day}/{day}_{typ}_sensor_{sid}.csv"
    for i in range(4):
        try:
            t = get(url, timeout=40, raw=True).splitlines()
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            err = e
        except Exception as e:
            err = e
        time.sleep(2 * (i + 1))
    else:
        FAILED.add(day)
        raise err
    head = t[0].split(";")
    return [dict(zip(head, l.split(";"))) for l in t[1:]]


def hourly(rows, field):
    out = {}
    for r in rows or []:
        try:
            v = float(r[field])
            ts = datetime.fromisoformat(r["timestamp"]).replace(tzinfo=timezone.utc).astimezone(TZ)
        except Exception:
            continue
        out.setdefault((ts.date().isoformat(), ts.hour), []).append(v)
    return {k: statistics.mean(v) for k, v in out.items()}


def measured(days, sensors, rh):
    """Среднесуточный PM2.5 каждого датчика за каждый день по местному времени (UTC+6).
    Местные сутки захватывают два файла архива (UTC), поэтому читаем и соседний день.
    Часы с влажностью выше 85% отбрасываются; у датчика без своего измерителя влажности — по влажности в городе."""
    if not days or not sensors:
        return {}
    need = sorted({d for day in days for d in (day, (date.fromisoformat(day) - timedelta(days=1)).isoformat())})
    jobs = {}
    with ThreadPoolExecutor(8) as ex:
        for sid, v in sensors.items():
            for d in need:
                jobs[("p", sid, d)] = ex.submit(safe, read_csv, d, v["t"], sid)
                if v["h"]:
                    jobs[("h", sid, d)] = ex.submit(safe, read_csv, d, v["h"][1], v["h"][0])
    per_day = {d: {} for d in days}
    for sid, sv in sensors.items():
        P, H = {}, {}
        for d in need:
            P.update(hourly(jobs[("p", sid, d)].result(), "P2"))
            if ("h", sid, d) in jobs:
                H.update(hourly(jobs[("h", sid, d)].result(), "humidity"))
        if not H:
            H = rh
        for d in days:
            vals = [v for (dd, h), v in P.items() if dd == d and not (H.get((dd, h), 0) > 85) and 0 <= v < 1000]
            if len(vals) >= 12:  # не меньше половины суток
                per_day[d][sid] = statistics.mean(vals)
    print(f"датчиков: {len(sensors)}, дней: {len(days)}", file=sys.stderr)
    return {d: {str(k): round(v, 1) for k, v in sv.items()} for d, sv in per_day.items() if sv}


def city_series(hist):
    """Городской PM2.5 по дням: медиана исправных датчиков.
    Датчик, который за последние 30 дней с данными в среднем втрое выше или втрое ниже остальных, считается
    неисправным и исключается целиком: одиночные «сумасшедшие» дни иначе сбивают модель сильнее всего."""
    recent = [hist[d] for d in sorted(k for k, v in hist.items() if isinstance(v, dict) and "s" in v)[-30:]]
    bad, bad_r = set(), {}
    # по одному: самый сильно отклоняющийся датчик исключается, затем сравнение пересчитывается без него,
    # иначе сильно завышающий датчик тянет «медиану соседей» вверх и исправные выглядят заниженными
    while True:
        ratios = {}
        for r in recent:
            sv = {k: x for k, x in r["s"].items() if k not in bad}
            for sid, v in sv.items():
                others = [x for k, x in sv.items() if k != sid]
                if len(others) >= 2 and statistics.median(others) > 0 and v > 0:
                    ratios.setdefault(sid, []).append(v / statistics.median(others))
        cand = {sid: statistics.median(rs) for sid, rs in ratios.items() if len(rs) >= 5}
        # порог втрое: двукратная разница бывает и настоящей (двор с печным отоплением против проспекта)
        out_ = {sid: m for sid, m in cand.items() if not (1 / 3 <= m <= 3)}
        if not out_:
            break
        worst = max(out_, key=lambda k: abs(math.log(out_[k])))
        bad.add(worst); bad_r[worst] = round(out_[worst], 2)
    print("неисправные датчики:", bad_r, file=sys.stderr)
    # отношение к соседям у остальных датчиков: страница помечает тех, кто устойчиво вдвое и больше выше или ниже соседей
    # (это может быть и грязный или чистый двор, и неточный датчик)
    ok_r = {sid: round(m, 2) for sid, m in cand.items() if sid not in bad}
    print("отношение к соседям:", ok_r, file=sys.stderr)
    out = {}
    for d, r in hist.items():
        if not isinstance(r, dict) or "s" not in r or "lblh" not in r:
            continue
        v = [x for k, x in r["s"].items() if k not in bad]
        if len(v) >= 2:
            out[d] = {**{k: x for k, x in r.items() if k != "s"}, "pm": round(statistics.median(v), 1), "n": len(v)}
    return out, bad_r, ok_r


# ---------- погода и CAMS ----------
HOURLY = "boundary_layer_height,wind_speed_10m,temperature_2m,temperature_850hPa,precipitation"


def daily_feats(h, cams):
    """Суточные признаки по местному времени. Инверсия — средняя за ночь (18–09 ч) разница температуры
    на 850 гПа (около 1,5 км) и у земли: чем она больше, тем сильнее тёплый слой запирает холодный воздух."""
    by = {}
    for i, t in enumerate(h["time"]):
        by.setdefault(t[:10], []).append(i)
    cm = {}
    for t, v in zip(cams["time"], cams["pm2_5"]):
        if v is not None:
            cm.setdefault(t[:10], []).append(v)
    out = {}
    for d, idx in by.items():
        g = lambda k: [h[k][i] for i in idx if h[k][i] is not None]
        blh, wind, t2, t85, pr = g("boundary_layer_height"), g("wind_speed_10m"), g("temperature_2m"), g("temperature_850hPa"), g("precipitation")
        night = [h["temperature_850hPa"][i] - h["temperature_2m"][i] for i in idx
                 if (int(h["time"][i][11:13]) >= 18 or int(h["time"][i][11:13]) < 9)
                 and h["temperature_850hPa"][i] is not None and h["temperature_2m"][i] is not None]
        if len(blh) < 20 or len(wind) < 20 or len(night) < 10 or len(cm.get(d, [])) < 20:
            continue
        out[d] = {"lblh": math.log(max(20, statistics.mean(blh))), "wind": statistics.mean(wind), "inv": statistics.mean(night),
                  "rain": math.log1p(sum(pr)), "t2m": statistics.mean(t2), "lcams": math.log(max(1, statistics.mean(cm[d]))),
                  "cams": round(statistics.mean(cm[d]), 1)}
    return out


def met_history(start, end):
    q = dict(latitude=LAT, longitude=LON, timezone="Asia/Bishkek", start_date=start, end_date=end)
    h = get("https://historical-forecast-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode({**q, "hourly": HOURLY}))["hourly"]
    c = get("https://air-quality-api.open-meteo.com/v1/air-quality?" + urllib.parse.urlencode({**q, "hourly": "pm2_5"}))["hourly"]
    return daily_feats(h, c)


def met_forecast():
    q = dict(latitude=LAT, longitude=LON, timezone="Asia/Bishkek", forecast_days=4)
    h = get("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode({**q, "hourly": HOURLY}))["hourly"]
    c = get("https://air-quality-api.open-meteo.com/v1/air-quality?" + urllib.parse.urlencode({**q, "hourly": "pm2_5"}))["hourly"]
    return daily_feats(h, c)


# ---------- регрессия ----------
def solve(A, b):
    n = len(b)
    M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(M[r][c]))
        M[c], M[p] = M[p], M[c]
        for r in range(n):
            if r != c:
                f = M[r][c] / M[c][c]
                M[r] = [x - f * y for x, y in zip(M[r], M[c])]
    return [M[i][n] / M[i][i] for i in range(n)]


def fit(rows):
    X = [[r[f] for f in FEATS] for r in rows]
    y = [r["y"] for r in rows]
    mu = [statistics.mean(c) for c in zip(*X)]
    sd = [statistics.pstdev(c) or 1 for c in zip(*X)]
    Z = [[(x - m) / s for x, m, s in zip(row, mu, sd)] for row in X]
    ym = statistics.mean(y)
    k = len(FEATS)
    A = [[sum(z[i] * z[j] for z in Z) + (LAMBDA if i == j else 0) for j in range(k)] for i in range(k)]
    b = [sum(z[i] * (yy - ym) for z, yy in zip(Z, y)) for i in range(k)]
    w = solve(A, b)
    res = [yy - ym - sum(wi * zi for wi, zi in zip(w, z)) for z, yy in zip(Z, y)]
    sigma = statistics.pstdev(res) if len(res) > 1 else 0
    return {"feats": FEATS, "mu": mu, "sd": sd, "w": w, "b0": ym, "sigma": sigma}


def predict(m, f):
    z = [(f[k] - mu) / sd for k, mu, sd in zip(m["feats"], m["mu"], m["sd"])]
    # множитель к базовому прогнозу (CAMS × поправка по последнему измеренному дню)
    return math.exp(m["b0"] + sum(w * zi for w, zi in zip(m["w"], z)))


def aqi(pm):
    bp = [(0, 9, 0, 50), (9.1, 35.4, 51, 100), (35.5, 55.4, 101, 150), (55.5, 125.4, 151, 200), (125.5, 225.4, 201, 300), (225.5, 325.4, 301, 500)]
    pm = math.floor(pm * 10) / 10
    for lo, hi, a, b in bp:
        if pm <= hi:
            return round(a + (b - a) * (pm - lo) / (hi - lo))
    return 500


def cat(a):
    return 0 if a <= 50 else 1 if a <= 100 else 2 if a <= 150 else 3 if a <= 200 else 4 if a <= 300 else 5


# ---------- основной ход ----------
def main():
    today = datetime.now(TZ).date()
    hist = load(HIST, {})
    if hist.get("_v") != 3:  # v3: полный список датчиков и влажность в городе для датчиков без гигрометра — пересчёт всей истории
        hist = {"_v": 3}
    known = hist.get("_sensors") or {}
    sensors = sensor_list(known)
    want = [d.isoformat() for a, b in SEASONS for d in (a + timedelta(days=i) for i in range((min(b, today - timedelta(days=1)) - a).days + 1))]
    # недавние дни пересчитываем: архив за них мог дополниться
    recent = {(today - timedelta(days=i)).isoformat() for i in range(1, 4)}
    # плюс дни, за которые архив в прошлый раз не ответил; при смене _rev — весь текущий сезон заново
    # (показания сливаются по датчикам, так что пересчёт только добавляет недостающее)
    REV = 4
    retry = set(hist.get("_retry") or [])
    if hist.get("_rev", 0) < REV:
        retry |= {d for d in want if d >= SEASONS[-1][0].isoformat()}
    todo = [d for d in want if d not in hist or d in recent or d in retry]
    new = {sid: v for sid, v in sensors.items() if sid not in known}  # новые датчики догружаются за всю историю
    if todo or new:
        print(f"догружаем дней: {len(todo)}, новых датчиков: {len(new)}", file=sys.stderr)
        span = sorted(set(todo) | (set(want) if new else set()))
        rh, met = {}, {}
        for a, b in SEASONS:
            s, e = max(a.isoformat(), min(span)), min(b.isoformat(), max(span))
            if s <= e:
                met.update(safe(met_history, s, e) or {})
                rh.update(safe(city_rh, (date.fromisoformat(s) - timedelta(days=1)).isoformat(), e) or {})
        meas = measured(todo, sensors, rh)
        if new:  # новые датчики — за все дни, кроме уже пересчитанных
            for d, sv in measured([d for d in want if d not in todo], new, rh).items():
                meas.setdefault(d, {}).update(sv)
        for d in span:
            old = (hist.get(d) or {}).get("s", {})
            # показания сливаются по датчикам: если датчик в этот раз не ответил, прежнее значение сохраняется
            sv = {**old, **meas.get(d, {})}
            if sv and d in met:
                hist[d] = {"s": sv, **{k: round(v, 4) for k, v in met[d].items()}}
            elif d not in hist:
                hist[d] = None  # чтобы не качать заново пустые дни; пересчитаются, если попадут в «недавние»
        hist["_sensors"] = sensors
    # местные сутки захватывают два файла архива (UTC), поэтому сбой задевает этот день и следующий
    hist["_retry"] = sorted({d for f in FAILED for d in (f, (date.fromisoformat(f) + timedelta(days=1)).isoformat())} & set(want))
    hist["_rev"] = REV
    json.dump(hist, open(HIST, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"), sort_keys=True)

    series, bad, ratios = city_series(hist)
    days = sorted(series)
    rows = [dict(series[d], d=d) for d in days]
    print(f"дней с полными данными: {len(rows)}", file=sys.stderr)

    # Модель уточняет нынешний прогноз, а не заменяет его: базовый прогноз = CAMS × поправка по последнему
    # измеренному дню, а погода объясняет, во сколько раз факт отличается от базового. Если погодной связи
    # нет, гребневая регрессия сводит множитель к единице, и прогноз остаётся прежним.
    byd = {r["d"]: r for r in rows}
    for r in rows:
        prev = byd.get((date.fromisoformat(r["d"]) - timedelta(days=1)).isoformat())
        if prev and prev["cams"] > 0 and r["cams"] > 0:
            r["base"] = r["cams"] * min(6, max(1, prev["pm"] / prev["cams"]))
            r["y"] = math.log(r["pm"] / r["base"])
    rows_y = [r for r in rows if "y" in r]
    err_m, err_b, hit_m, hit_b, n = [], [], 0, 0, 0
    for i, r in enumerate(rows_y):
        past = rows_y[:i]
        if len(past) < 30:
            continue
        m = fit(past)
        pm_m, pm_b = r["base"] * predict(m, r), r["base"]
        a, am, ab = aqi(r["pm"]), aqi(pm_m), aqi(pm_b)
        err_m.append(abs(am - a)); err_b.append(abs(ab - a))
        hit_m += cat(am) == cat(a); hit_b += cat(ab) == cat(a); n += 1
    model = fit(rows_y) if len(rows_y) >= 20 else None
    out = {"date": today.isoformat(), "days": len(rows_y), "bad_sensors": bad, "sensor_ratio": ratios, "period": [days[0], days[-1]] if days else None, "model": model}
    # Поправка «измерения / модель» за последние сутки с данными (медиана по трём последним дням за неделю):
    # страница берёт её для прогноза на три дня, пока в живых данных нет суточных средних.
    # Здесь влажные часы уже отброшены и неисправные датчики исключены, так что это надёжнее, чем один текущий час.
    kd = [(r["d"], min(6, max(1, r["pm"] / r["cams"]))) for r in rows if r["cams"] > 0 and r["d"] >= (today - timedelta(days=7)).isoformat()][-3:]
    if kd:
        out["k_recent"] = {"k": round(statistics.median(k for _, k in kd), 2), "days": [d for d, _ in kd]}
    if n:
        out["check"] = {"n": n, "mae_model": round(statistics.mean(err_m), 1), "mae_base": round(statistics.mean(err_b), 1),
                        "hit_model": round(hit_m / n, 3), "hit_base": round(hit_b / n, 3)}
        c = out["check"]
        # модель включается, только если она заметно лучше: ошибка меньше хотя бы на 10%, угадывание уровня не хуже,
        # и проверка шла не меньше чем на 40 днях; разница в доли пункта — это шум, а не улучшение
        out["use"] = n >= 40 and c["mae_model"] <= 0.9 * c["mae_base"] and c["hit_model"] >= c["hit_base"]
    else:
        out["use"] = False
    if model:
        sd = dict(zip(model["feats"], model["sd"])); w = dict(zip(model["feats"], model["w"]))
        out["effects"] = {"inv_plus5C": round(math.exp(w["inv"] / sd["inv"] * 5), 2),
                          "wind_plus1ms": round(math.exp(w["wind"] / sd["wind"] * 1), 2),
                          "blh_half": round(math.exp(-w["lblh"] / sd["lblh"] * math.log(2)), 2)}
    print(json.dumps({k: v for k, v in out.items() if k != "model"}, ensure_ascii=False), file=sys.stderr)
    if model:
        print("веса:", {f: round(x, 3) for f, x in zip(FEATS, model["w"])}, "sigma", round(model["sigma"], 3), file=sys.stderr)
    json.dump(out, open(MODEL, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))

    # журнал «прогноз против факта»
    log = load(LOG, {"entries": []})
    fc = safe(met_forecast) or {}
    last = rows[-1] if rows else None
    k = min(6, max(1, last["pm"] / last["cams"])) if last else None
    for h in (1, 2, 3):
        d = (today + timedelta(days=h - 1)).isoformat()
        if d in fc and model and k:
            log["entries"] = [e for e in log["entries"] if not (e["made"] == today.isoformat() and e["for"] == d)]
            log["entries"].append({"made": today.isoformat(), "for": d, "lead": h,
                                   "model": round(fc[d]["cams"] * k * predict(model, fc[d]), 1), "base": round(fc[d]["cams"] * k, 1), "cams": fc[d]["cams"]})
    for e in log["entries"]:
        r = series.get(e["for"])
        if r:
            e["fact"] = r["pm"]
    log["entries"] = sorted(log["entries"], key=lambda e: (e["for"], e["lead"]))[-400:]
    done = [e for e in log["entries"] if "fact" in e]
    if done:
        mae = lambda key: round(statistics.mean(abs(aqi(e[key]) - aqi(e["fact"])) for e in done), 1)
        log["summary"] = {"n": len(done), "mae_model": mae("model"), "mae_base": mae("base"), "mae_cams": mae("cams")}
    json.dump(log, open(LOG, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print("журнал:", log.get("summary"), file=sys.stderr)


if __name__ == "__main__":
    main()
