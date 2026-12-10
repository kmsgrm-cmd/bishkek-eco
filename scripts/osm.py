"""Источники смога по данным OpenStreetMap: электростанции и ТЭЦ, свалки, магистрали, жилмассивы.
Данные меняются редко, поэтому скрипт запускается раз в неделю и сохраняет osm.json рядом со страницей."""
import json, sys, time, urllib.request, urllib.parse

BBOX = "42.72,74.40,42.99,74.82"
EPS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
       "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
# Жилмассивы с частной застройкой без центрального отопления. По данным мэрии (24.kg, 10.11.2026), из 112 жилмассивов
# Бишкека 58 не газифицированы, а в газифицированных газом отапливается лишь около 39 из 53 тысяч абонентов,
# поэтому угольное отопление встречается во всех перечисленных. Официального поимённого списка нет.
SETTLEMENTS = ["Ак-Орго", "Арча-Бешик", "Ак-Ордо", "Калыс-Ордо", "Кок-Жар", "Ала-Тоо", "Бакай-Ата", "Рухий Мурас",
               "Ынтымак", "Кызыл-Аскер", "Касым", "Токолдош", "Дордой", "Алтын-Ордо", "Колмо", "Красный Строитель",
               "Ак-Тилек", "Ак-Босого", "Келечек", "Энесай", "Ак-Бата", "Кара-Жыгач", "Тынчтык", "Чон-Арык",
               "Орто-Сай", "Нижний Ала-Арча", "Ак-Ата"]


def overpass(q):
    last = None
    for ep in EPS:
        for _ in range(2):
            try:
                req = urllib.request.Request(ep, data=urllib.parse.urlencode({"data": q}).encode(),
                                             headers={"User-Agent": "bishkek-eco/1.0"})
                with urllib.request.urlopen(req, timeout=120) as r:
                    return json.loads(r.read().decode())
            except Exception as e:
                last = e
                time.sleep(5)
    raise RuntimeError(f"Overpass недоступен: {last}")


def center(e):
    return (e.get("lat") or e.get("center", {}).get("lat"), e.get("lon") or e.get("center", {}).get("lon"))


pts = overpass(f'[out:json][timeout:120];(nwr["power"="plant"]({BBOX});nwr["landuse"="landfill"]({BBOX});'
               f'node["place"~"suburb|neighbourhood|quarter|village|hamlet"]({BBOX}););out center tags;')["elements"]
out = {"plants": [], "landfills": [], "settlements": [], "roads": []}
low = [s.lower() for s in SETTLEMENTS]
for e in pts:
    t = e.get("tags", {})
    name = t.get("name:ru") or t.get("name") or ""
    la, lo = center(e)
    if la is None:
        continue
    if t.get("power") == "plant":
        src = t.get("plant:source", "")
        if src in ("hydro", "solar", "wind") or (not name and src not in ("coal", "gas", "oil", "waste", "biomass")):
            continue
        out["plants"].append({"name": name or {"coal": "Угольная котельная", "waste": "Мусоросжигательный завод"}.get(src, "Котельная"), "src": t.get("plant:source", ""), "la": la, "lo": lo})
    elif t.get("landuse") == "landfill":
        out["landfills"].append({"name": name or "Свалка", "la": la, "lo": lo})
    elif t.get("place") and any(s in name.lower() for s in low):
        out["settlements"].append({"name": name, "la": la, "lo": lo})

roads = overpass(f'[out:json][timeout:120];way["highway"~"^(trunk|primary)$"]({BBOX});out geom;')["elements"]
for w in roads:
    g = [[round(p["lat"], 4), round(p["lon"], 4)] for p in w.get("geometry", [])]
    if len(g) > 1:
        out["roads"].append(g)
# Районы Бишкека (административные границы) — для раскраски карты и сводки «по районам».
# Если Overpass не отдал границы, остальное всё равно сохраняется.
DISTRICTS = ["Ленинский", "Октябрьский", "Первомайский", "Свердловский"]


def rings(rel):
    """Склеивает внешние линии отношения в замкнутые кольца."""
    segs = [[(round(p["lat"], 4), round(p["lon"], 4)) for p in m.get("geometry", [])]
            for m in rel.get("members", []) if m.get("type") == "way" and m.get("role") in ("outer", "") and m.get("geometry")]
    out_r = []
    while segs:
        ring = segs.pop(0)
        changed = True
        while ring[0] != ring[-1] and changed:
            changed = False
            for i, s in enumerate(segs):
                if s[0] == ring[-1]: ring += s[1:]
                elif s[-1] == ring[-1]: ring += s[::-1][1:]
                elif s[-1] == ring[0]: ring = s[:-1] + ring
                elif s[0] == ring[0]: ring = s[::-1][:-1] + ring
                else: continue
                segs.pop(i); changed = True; break
        if len(ring) > 3:
            out_r.append(ring)
    return out_r


def thin(r, tol=0.0008):
    """Упрощение линии (Дуглас — Пейкер), чтобы файл был маленьким."""
    if len(r) < 3:
        return r
    a, b = r[0], r[-1]
    dx, dy = b[0] - a[0], b[1] - a[1]
    n = math.hypot(dx, dy) or 1e-12
    d = [abs(dy * (p[0] - a[0]) - dx * (p[1] - a[1])) / n if (dx or dy) else math.hypot(p[0] - a[0], p[1] - a[1]) for p in r]
    i = max(range(len(r)), key=lambda k: d[k])
    if d[i] > tol:
        return thin(r[:i + 1], tol)[:-1] + thin(r[i:], tol)
    return [a, b]


import math
out["districts"] = []
try:
    tags = overpass(f'[out:json][timeout:120];rel["boundary"="administrative"]({BBOX});out tags;')["elements"]
    print("границы в рамке:", [(e["id"], e["tags"].get("admin_level"), e["tags"].get("name"), e["tags"].get("name:ru")) for e in tags])
    ids = [e["id"] for e in tags if any(d[:6].lower() in " ".join(v for k, v in e["tags"].items() if k.startswith("name")).lower() for d in DISTRICTS)]
    rels = overpass(f'[out:json][timeout:180];rel(id:{",".join(map(str, ids))});out geom;')["elements"] if ids else []
    for rel in rels:
        t = rel.get("tags", {})
        names = " ".join(v for k, v in t.items() if k.startswith("name")).lower()
        key = next((d for d in DISTRICTS if d[:6].lower() in names), None)
        if not key or any(x["name"] == key + " район" for x in out["districts"]):
            continue
        rr = [[list(p) for p in thin(r)] for r in rings(rel)]
        if rr:
            out["districts"].append({"name": key + " район", "rings": rr})
except Exception as e:
    print("районы не получены:", e)
# границы районов меняются редко: если Overpass их не отдал, оставляем прежние, чтобы районы не пропали со страницы
if len(out["districts"]) < len(DISTRICTS):
    try:
        old = json.load(open(sys.argv[1], encoding="utf-8")).get("districts") or []
        if len(old) > len(out["districts"]):
            out["districts"] = old
            print("районы взяты из прежнего файла")
    except Exception:
        pass

# убираем повторы: одно и то же место бывает в OSM и точкой «жилмассив», и точкой «новостройка»
import re, math
def norm(n):
    n = re.sub(r"(?i)жилмассив|новостройка|ж/м|[«»\"]", "", n)
    return re.sub(r"\s+", " ", n).strip(" ,–-")
uniq = []
for s in out["settlements"]:
    s["name"] = norm(s["name"]) or s["name"]
    if any(u["name"].lower() == s["name"].lower() and math.hypot(u["la"] - s["la"], (u["lo"] - s["lo"]) * 0.73) < 0.02 for u in uniq):
        continue
    uniq.append(s)
out["settlements"] = uniq
json.dump(out, open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
print({k: len(v) for k, v in out.items()})
print([d["name"] for d in out["districts"]], [sum(len(r) for r in d["rings"]) for d in out["districts"]])
print([p["name"] for p in out["plants"]], [p["name"] for p in out["landfills"]], [p["name"] for p in out["settlements"]])
