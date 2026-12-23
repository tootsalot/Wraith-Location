"""Builds resources/airports/airports.bin, the airport ground maps that ship with Wraith.

Run it by hand before a release to refresh the maps; the app and the normal build never do.
It needs Python 3.12 or newer with `pip install pyarrow shapely requests`, about 15 minutes and
a fast connection (it reads tens of GB). Downloads are kept in .cache/airports, so a second run
takes about a minute. The result goes in the repository.

    python scripts/build-airports.py 2026-12-16.0

The argument is an Overture Maps release (https://docs.overturemaps.org/release/latest/).
Overture's infrastructure and building data comes from OpenStreetMap, so airports.bin is a
derivative database under the ODbL. The list of airports with airline flights comes from
OurAirports, which is public domain.

File format: 8 bytes "WAIR0001", the length of the index as a 32-bit little-endian number, the
gzipped JSON index, then one gzipped JSON map per airport at the offset and size the index gives.
In a map, positions are whole units of 0.00001 degrees from the airport's centre:
  nodes      [x, y, x, y, ...]
  ways       taxiways and taxilanes, as lists of node numbers
  runways    [reference, node numbers]
  gates      [reference, x, y, terminal number or -1]
  terminals  [name, x, y]
"""
import collections
import concurrent.futures
import csv
import gzip
import hashlib
import io
import json
import math
import re
import sys
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests
import shapely
from shapely.geometry import LineString, Point

ROOT = Path(__file__).resolve().parent.parent
CACHE, OUTPUT = ROOT / ".cache" / "airports", ROOT / "resources" / "airports"
OVERTURE = "https://overturemaps-us-west-2.s3.amazonaws.com/"
AIRPORT_LIST = "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv"
UNIT = 1e-5
REACH = (0.06, 0.05)  # Degrees of longitude (at the equator) and latitude searched around each airport.
NEAR_RUNWAY = 40  # Units, about 40 m: half a wide runway and its shoulder.
# Passenger buildings can only be told apart by name, so this covers the wording used at the busiest airports worldwide.
TERMINAL = (
    r"(?i)termin[aá]l|concourse|\bpier\b|satellite|airside|\bgates\b|\bdock\b|^finger|boarding area|a[eé]rogare|\bairport$|^T\d"
    r"|терминал|ターミナル|터미널|탑승동|航站[楼樓]|航廈|客運|[卫衛]星|ผู้โดยสาร|เทียบเครื่องบิน"
)
NOT_PASSENGER = re.compile(
    r"(?i)garage|parking|parkhaus|aparcament|\blot\b|\bpark\b|park-ride|hourly|daily|closed|\bold\b|historic|former|museum|rental|\bcar\b|cargo|freight|fracht|\bcargas?\b|carga\b|貨|货|화물|カーゴ"
    r"|executive|corporativa|\bbus\b|ferry|cruise|truck|fuel|train|rail|station|private|\bvip\b|aviation|\bfbo\b|hangar|hotel|\binn\b|tower|guard house|boiler|police|radar|bridge|connector|queue|ticketing|\blink\b"
    r"|駐車|停车|停車|주차|ホテル|酒店"
)
BUILDING_CLASSES = (None, "transportation", "commercial", "public", "civic")

session = requests.Session()
session.mount("https://", requests.adapters.HTTPAdapter(pool_maxsize=32, max_retries=5))


class RemoteFile(io.RawIOBase):
    """Reads parts of a file in Overture's public bucket, so only the needed columns are downloaded."""

    def __init__(self, key, size):
        self.key, self.size, self.position = key, size, 0

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        self.position = offset + (0, self.position, self.size)[whence]
        return self.position

    def readinto(self, buffer):
        count = min(len(buffer), self.size - self.position)
        if count <= 0:
            return 0
        last = self.position + count - 1
        response = session.get(OVERTURE + self.key, headers={"Range": f"bytes={self.position}-{last}"}, timeout=90)
        response.raise_for_status()
        buffer[: len(response.content)] = response.content
        self.position += len(response.content)
        return len(response.content)


def list_files(release, theme, kind):
    files, token = [], None
    while True:
        params = {"list-type": "2", "prefix": f"release/{release}/theme={theme}/type={kind}/"}
        if token:
            params["continuation-token"] = token
        page = session.get(OVERTURE, params=params, timeout=60)
        page.raise_for_status()
        files += [(key, int(size)) for key, size in re.findall(r"<Key>([^<]+)</Key>.*?<Size>(\d+)</Size>", page.text)]
        token = re.search(r"<NextContinuationToken>([^<]+)", page.text)
        if not token:
            break
        token = token[1]
    if not files:
        raise SystemExit(f"Overture has no {theme} data for release {release}.")
    return files


def download(release, theme, kind, airports, column, keep, columns):
    """Rows of one Overture type near any of the airports, where keep() accepts the test column."""
    target = CACHE / f"{kind}-{release}.parquet"
    if target.exists():
        return pq.read_table(target)
    centres = [(airport["lon"], airport["lat"]) for airport in airports]

    def read(item):
        parquet = pq.ParquetFile(pa.PythonFile(io.BufferedReader(RemoteFile(*item), 1 << 20), mode="r"))
        meta, rows = parquet.metadata, []
        position = {meta.row_group(0).column(i).path_in_schema: i for i in range(meta.num_columns)}
        for number in range(meta.num_row_groups):
            group = meta.row_group(number)
            west, east, south, north = (getattr(group.column(position[f"bbox.{name}"]).statistics, end) for name, end in (("xmin", "min"), ("xmax", "max"), ("ymin", "min"), ("ymax", "max")))
            if not any(west - REACH[0] < lon < east + REACH[0] and south - REACH[1] < lat < north + REACH[1] for lon, lat in centres):
                continue
            wanted = pc.fill_null(keep(parquet.read_row_group(number, columns=[column])[column]), False)
            if pc.any(wanted).as_py():
                rows.append(parquet.read_row_group(number, columns=columns).filter(wanted))
        print(f"  {item[0].rsplit('/', 1)[-1][:10]}: {sum(table.num_rows for table in rows)} rows", flush=True)
        return rows

    with concurrent.futures.ThreadPoolExecutor(24) as pool:
        tables = [table for rows in pool.map(read, list_files(release, theme, kind)) for table in rows]
    result = pa.concat_tables(tables, promote_options="default")
    CACHE.mkdir(parents=True, exist_ok=True)
    pq.write_table(result, target)
    return result


def list_airports():
    """Airports with airline flights, and every other sizeable airport or airfield nearby that could be mistaken for part of one."""
    response = session.get(AIRPORT_LIST, timeout=60)
    response.raise_for_status()
    rows = list(csv.DictReader(io.StringIO(response.text)))
    airports = [
        {"icao": row["icao_code"] or row["ident"], "iata": row["iata_code"] or None, "name": row["name"], "lat": float(row["latitude_deg"]), "lon": float(row["longitude_deg"])}
        for row in rows
        if row["scheduled_service"] == "yes" and row["type"] in ("large_airport", "medium_airport", "small_airport")
    ]
    others = [{"lat": float(row["latitude_deg"]), "lon": float(row["longitude_deg"])} for row in rows if row["scheduled_service"] != "yes" and row["type"] in ("large_airport", "medium_airport")]
    return airports, others


def group_by_cell(table):
    """Feature numbers by tenth of a degree, for quick lookups around an airport."""
    cells, boxes = collections.defaultdict(list), table["bbox"].to_pylist()
    for number, box in enumerate(boxes):
        cells[math.floor(box["xmin"] * 10), math.floor(box["ymin"] * 10)].append(number)
    return cells


def nearby(airport, cells, shapes, owners=None):
    x, y = math.floor(airport["lon"] * 10), math.floor(airport["lat"] * 10)
    wide = REACH[0] / max(0.2, math.cos(math.radians(airport["lat"])))
    for column in range(x - 2, x + 3):
        for row in range(y - 1, y + 2):
            for number in cells.get((column, row), ()):
                centre = shapes[number].centroid
                if abs(centre.x - airport["lon"]) < wide and abs(centre.y - airport["lat"]) < REACH[1] and (owners is None or owners(centre) is airport):
                    yield number


def reference(tags, name):
    return (dict(tags or []).get("ref") or name or "").strip() or None


def join_runways(pieces):
    """Overture splits a runway wherever its surface changes. Join the pieces that touch."""
    lines = [list(piece) for piece in pieces]
    joined = True
    while joined:
        joined = False
        for i in range(len(lines)):
            for j in range(i + 1, len(lines)):
                a, b = lines[i], lines[j]
                for first, second in ((a, b), (a, b[::-1]), (a[::-1], b), (a[::-1], b[::-1])):
                    if first[-1] == second[0]:
                        lines[i], joined = first + second[1:], True
                        del lines[j]
                        break
                if joined:
                    break
            if joined:
                break
    return lines


def insert(line, point):
    """Adds a point to a line at the segment it lies on, unless it's there already."""
    if point in line:
        return
    spot = min(range(1, len(line)), key=lambda i: LineString(line[i - 1 : i + 1]).distance(Point(point)))
    line.insert(spot, point)


def join_to_runways(taxi, runways):
    """Some runways are drawn without the points where taxiways meet them. Add those points."""
    shapes = [LineString(line) for line in taxi]
    tree = shapely.STRtree(shapes)
    for _, runway in runways:
        strip = LineString(runway)
        for number in tree.query(strip, predicate="dwithin", distance=NEAR_RUNWAY):
            line = taxi[number]
            if set(line) & set(runway):
                continue
            meeting = strip.intersection(shapes[number])
            if not meeting.is_empty:
                for part in getattr(meeting, "geoms", [meeting]):
                    point = tuple(round(value) for value in part.coords[0])
                    insert(line, point)
                    insert(runway, point)
                continue
            # The taxiway stops at the runway's edge: carry it on to the centre line.
            for at in (0, -1):
                if strip.distance(Point(line[at])) <= NEAR_RUNWAY:
                    centre = strip.interpolate(strip.project(Point(line[at])))
                    point = (round(centre.x), round(centre.y))
                    insert(runway, point)
                    line.insert(0 if at == 0 else len(line), point)
                    break


def build_map(airport, features, buildings):
    scale = math.cos(math.radians(airport["lat"]))
    nodes, numbers = [], {}

    def local(x, y):
        return round((x - airport["lon"]) / UNIT), round((y - airport["lat"]) / UNIT)

    def node(point):
        if point not in numbers:
            numbers[point] = len(numbers)
            nodes.extend(point)
        return numbers[point]

    taxi, strips, gates = [], collections.defaultdict(list), {}
    for kind, name, tags, shape in features:
        ref = reference(tags, name)
        if kind in ("taxiway", "taxilane", "runway") and shape.geom_type == "LineString":
            line = [local(*point[:2]) for point in shape.coords]
            line = [point for i, point in enumerate(line) if not i or point != line[i - 1]]
            if len(line) > 1:
                (strips[ref] if kind == "runway" else taxi).append(line)
        elif kind == "airport_gate" and ref:
            gates.setdefault(ref, local(shape.centroid.x, shape.centroid.y))
    runways = [(ref or "", line) for ref, pieces in strips.items() for line in join_runways(pieces)]
    if not runways:
        return None
    join_to_runways(taxi, runways)
    # Points used by more than one line are junctions and have to survive simplifying.
    uses = collections.Counter(point for line in taxi + [line for _, line in runways] for point in set(line))

    def simplify(line):
        kept, start = [line[0]], 0
        for i in range(1, len(line)):
            if uses[line[i]] > 1 or i == len(line) - 1:
                flat = LineString([(x * scale, y) for x, y in line[start : i + 1]]).simplify(1.0)
                corners = {(round(x, 6), y) for x, y in flat.coords}
                kept += [point for point in line[start + 1 : i] if (round(point[0] * scale, 6), point[1]) in corners] + [line[i]]
                start = i
        return kept

    named = collections.defaultdict(list)
    for (name, shown), shape in buildings:
        if not NOT_PASSENGER.search(name) and not NOT_PASSENGER.search(shown):
            named[shown.strip()].append(shape)
    terminals = [(name, shapely.union_all(shapes)) for name, shapes in sorted(named.items())]

    def terminal_of(position):
        point = Point(airport["lon"] + position[0] * UNIT, airport["lat"] + position[1] * UNIT)
        ranked = sorted((shape.distance(point), number) for number, (_, shape) in enumerate(terminals))
        return ranked[0][1] if ranked and ranked[0][0] < 0.0015 else -1

    # A terminal is worth keeping only where planes park: at a gate, or by a taxiway when no gates are mapped.
    if gates:
        used = {terminal_of(position) for position in gates.values()}
        terminals = [item for number, item in enumerate(terminals) if number in used]
    else:
        taxi_points = shapely.MultiPoint([(airport["lon"] + x * UNIT, airport["lat"] + y * UNIT) for line in taxi for x, y in line]) if taxi else None
        terminals = [item for item in terminals if taxi_points is not None and item[1].distance(taxi_points) < 0.003]

    result = {
        "ways": [[node(point) for point in simplify(line)] for line in taxi],
        "runways": [[ref, [node(point) for point in simplify(line)]] for ref, line in runways],
        "gates": [[ref, *position, terminal_of(position)] for ref, position in sorted(gates.items())],
        "terminals": [[name, *local(shape.centroid.x, shape.centroid.y)] for name, shape in terminals],
    }
    return {"nodes": nodes, **result}


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python scripts/build-airports.py <Overture release, such as 2026-12-16.0>")
    release = sys.argv[1]
    airports, others = list_airports()
    print(f"{len(airports)} airports with airline flights. Reading taxiways, runways and gates.")
    ground = download(release, "base", "infrastructure", airports, "subtype", lambda column: pc.equal(column, "airport"), ["subtype", "class", "names", "source_tags", "bbox", "geometry"])
    ground = ground.filter(pc.is_in(ground["class"], pa.array(["taxiway", "taxilane", "runway", "airport_gate"])))
    print("Reading terminal buildings.")
    named = download(release, "buildings", "building", airports, "names", lambda column: pc.match_substring_regex(pc.struct_field(column, "primary"), TERMINAL), ["names", "class", "bbox", "geometry"])

    shapes, terminal_shapes = shapely.from_wkb(ground["geometry"].to_pylist()), shapely.from_wkb(named["geometry"].to_pylist())
    kinds, names, tags = ground["class"].to_pylist(), pc.struct_field(ground["names"], "primary").to_pylist(), ground["source_tags"].to_pylist()
    # The local name decides what a building is; the English one, where there is one, is what gets shown.
    building_names = [
        (entry["primary"], dict(entry["common"] or ()).get("en") or entry["primary"]) if kind in BUILDING_CLASSES else None
        for entry, kind in zip(named["names"].to_pylist(), named["class"].to_pylist())
    ]
    cells, terminal_cells = group_by_cell(ground), group_by_cell(named)
    by_cell = collections.defaultdict(list)
    for airport in airports + others:
        by_cell[math.floor(airport["lon"]), math.floor(airport["lat"])].append(airport)

    def owner(point):
        x, y = math.floor(point.x), math.floor(point.y)
        close = [airport for column in range(x - 1, x + 2) for row in range(y - 1, y + 2) for airport in by_cell.get((column, row), ())]
        return min(close, key=lambda airport: math.hypot((airport["lon"] - point.x) * math.cos(math.radians(point.y)), airport["lat"] - point.y), default=None)

    index, chunks, offset = [], [], 0
    for airport in sorted(airports, key=lambda item: item["icao"]):
        features = [(kinds[i], names[i], tags[i], shapes[i]) for i in nearby(airport, cells, shapes, owner)]
        buildings = [(building_names[i], terminal_shapes[i]) for i in nearby(airport, terminal_cells, terminal_shapes, owner) if building_names[i]]
        ground_map = build_map(airport, features, buildings)
        if not ground_map:
            continue
        packed = gzip.compress(json.dumps(ground_map, separators=(",", ":"), ensure_ascii=False).encode(), 9, mtime=0)
        index.append({**airport, "lat": round(airport["lat"], 6), "lon": round(airport["lon"], 6), "gates": len(ground_map["gates"]), "offset": offset, "size": len(packed)})
        chunks.append(packed)
        offset += len(packed)
    head = gzip.compress(json.dumps({"airports": index}, separators=(",", ":"), ensure_ascii=False).encode(), 9, mtime=0)
    data = b"WAIR0001" + len(head).to_bytes(4, "little") + head + b"".join(chunks)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    (OUTPUT / "airports.bin").write_bytes(data)
    provenance = {
        "name": "Airport ground maps", "source": "Overture Maps Foundation, from OpenStreetMap", "release": release, "license": "ODbL-1.0",
        "attribution": "© OpenStreetMap contributors, Overture Maps Foundation", "airportList": "OurAirports (public domain)",
        "airports": len(index), "withGates": sum(entry["gates"] > 0 for entry in index), "sha256": hashlib.sha256(data).hexdigest(),
    }
    (OUTPUT / "provenance.json").write_text(json.dumps(provenance, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"Wrote {len(index)} airports ({provenance['withGates']} with gates), {len(data) / 1e6:.1f} MB.")


if __name__ == "__main__":
    main()
