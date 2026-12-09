"""Источники смога по данным OpenStreetMap: электростанции и ТЭЦ, свалки, магистрали, жилмассивы.
Данные меняются редко, поэтому скрипт запускается раз в неделю и сохраняет osm.json рядом со страницей."""
import json, sys, time, urllib.request, urllib.parse

BBOX = "42.72,74.40,42.99,74.82"
EPS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
       "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
# Жилмассивы-новостройки, где преобладают частные дома без газа и центрального отопления.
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
        out["plants"].append({"name": name or "Электростанция", "src": t.get("plant:source", ""), "la": la, "lo": lo})
    elif t.get("landuse") == "landfill":
        out["landfills"].append({"name": name or "Свалка", "la": la, "lo": lo})
    elif t.get("place") and any(s in name.lower() for s in low):
        out["settlements"].append({"name": name, "la": la, "lo": lo})

roads = overpass(f'[out:json][timeout:120];way["highway"~"^(trunk|primary)$"]({BBOX});out geom;')["elements"]
for w in roads:
    g = [[round(p["lat"], 4), round(p["lon"], 4)] for p in w.get("geometry", [])]
    if len(g) > 1:
        out["roads"].append(g)
json.dump(out, open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
print({k: len(v) for k, v in out.items()})
print([p["name"] for p in out["plants"]], [p["name"] for p in out["landfills"]], [p["name"] for p in out["settlements"]])
