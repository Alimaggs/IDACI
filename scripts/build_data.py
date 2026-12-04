"""Build the static data files used by the IDACI postcode lookup page.

Reads from "Source Data/":
  - File_7_IoD2025_All_Ranks_Scores_Deciles_Population_Denominators.csv
  - PCD_OA21_LSOA21_MSOA21_LAD_*_UK_LU.csv  (ONS postcode -> LSOA 2021 lookup)

Writes to "docs/data/":
  - lsoa.json          IDACI score/rank/decile for every English LSOA
  - pc/<AREA>.bin      postcode -> LSOA index, one file per postcode area
  - meta.json          source file names and counts

Binary format of pc/<AREA>.bin (little-endian):
  uint16 district_count
  for each district:
    uint8  outward_len, outward ASCII bytes
    uint32 entry_count
    entry_count x (uint16 inward, uint16 lsoa)
  inward = digit*676 + (letter1-'A')*26 + (letter2-'A'); bit 15 set if the postcode is terminated.
  lsoa   = index into lsoa.json rows, or one of the special codes below.

Usage:  python scripts/build_data.py
"""

import csv
import glob
import json
import os
import re
import struct
import sys
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "Source Data")
OUT = os.path.join(ROOT, "docs", "data")

# Special LSOA codes for postcodes outside England (kept in sync with app.js).
SPECIAL = {
    "": 65530,   # no LSOA assigned
    "L": 65531,  # Channel Islands
    "M": 65532,  # Isle of Man
    "W": 65533,  # Wales
    "S": 65534,  # Scotland
    "N": 65535,  # Northern Ireland
}
TERMINATED_BIT = 0x8000

IDACI_SCORE = "Income Deprivation Affecting Children Index (IDACI) Score (rate)"
IDACI_RANK = "Income Deprivation Affecting Children Index (IDACI) Rank (where 1 is most deprived)"
IDACI_DECILE = "Income Deprivation Affecting Children Index (IDACI) Decile (where 1 is most deprived 10% of LSOAs)"

INWARD_RE = re.compile(r"^[0-9][A-Z]{2}$")


def find_one(pattern):
    matches = sorted(glob.glob(os.path.join(SRC, pattern)))
    if not matches:
        sys.exit(f"Missing source file matching: {pattern}")
    return matches[-1]


def inward_index(inward):
    return int(inward[0]) * 676 + (ord(inward[1]) - 65) * 26 + (ord(inward[2]) - 65)


def build_lsoas(path):
    rows = []
    with open(path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            rows.append([
                r["LSOA code (2021)"],
                r["LSOA name (2021)"],
                r["Local Authority District name (2024)"],
                float(r[IDACI_SCORE]),
                int(r[IDACI_RANK]),
                int(r[IDACI_DECILE]),
            ])
    rows.sort(key=lambda x: x[0])
    return rows


def build_postcodes(path, lsoa_index):
    # area -> outward -> list of (inward, lsoa)
    areas = defaultdict(lambda: defaultdict(list))
    stats = defaultdict(int)
    missing_lsoas = set()
    with open(path, encoding="utf-8", errors="replace", newline="") as f:
        for r in csv.DictReader(f):
            pc = r["pcds"].replace(" ", "").upper()
            outward, inward = pc[:-3], pc[-3:]
            if not outward or not INWARD_RE.match(inward):
                stats["skipped_bad_format"] += 1
                continue
            lsoa = r["lsoa21cd"]
            if lsoa.startswith("E"):
                idx = lsoa_index.get(lsoa)
                if idx is None:
                    missing_lsoas.add(lsoa)
                    idx = SPECIAL[""]
                stats["england"] += 1
            else:
                idx = SPECIAL.get(lsoa[:1], SPECIAL[""])
                stats["other_" + (lsoa[:1] or "none")] += 1
            key = inward_index(inward)
            if r["doterm"].strip():
                key |= TERMINATED_BIT
                stats["terminated"] += 1
            area = re.match(r"^[A-Z]+", outward).group(0)
            areas[area][outward].append((key, idx))
    if missing_lsoas:
        print(f"WARNING: {len(missing_lsoas)} English LSOAs in the lookup are not in File 7", file=sys.stderr)
    return areas, dict(stats)


def write_areas(areas):
    pc_dir = os.path.join(OUT, "pc")
    os.makedirs(pc_dir, exist_ok=True)
    for old in glob.glob(os.path.join(pc_dir, "*.bin")):
        os.remove(old)
    total_bytes = 0
    for area, districts in sorted(areas.items()):
        buf = bytearray(struct.pack("<H", len(districts)))
        for outward, entries in sorted(districts.items()):
            entries.sort(key=lambda e: e[0] & ~TERMINATED_BIT)
            ob = outward.encode("ascii")
            buf += struct.pack("<B", len(ob)) + ob + struct.pack("<I", len(entries))
            for key, idx in entries:
                buf += struct.pack("<HH", key, idx)
        with open(os.path.join(pc_dir, f"{area}.bin"), "wb") as f:
            f.write(buf)
        total_bytes += len(buf)
    return total_bytes


def main():
    file7 = find_one("File_7_IoD2025*.csv")
    lookup = find_one("PCD_OA21_LSOA21_*.csv")
    os.makedirs(OUT, exist_ok=True)

    print("Reading", os.path.basename(file7))
    lsoas = build_lsoas(file7)
    lsoa_index = {row[0]: i for i, row in enumerate(lsoas)}
    with open(os.path.join(OUT, "lsoa.json"), "w", encoding="utf-8") as f:
        json.dump({
            "fields": ["lsoa_code", "lsoa_name", "local_authority", "idaci_score", "idaci_rank", "idaci_decile"],
            "rows": lsoas,
        }, f, ensure_ascii=False, separators=(",", ":"))

    print("Reading", os.path.basename(lookup), "(this takes a minute)")
    areas, stats = build_postcodes(lookup, lsoa_index)
    size = write_areas(areas)

    meta = {
        "iod_source": os.path.basename(file7),
        "postcode_source": os.path.basename(lookup),
        "lsoa_count": len(lsoas),
        "area_files": len(areas),
        "postcode_bytes": size,
        "stats": stats,
    }
    with open(os.path.join(OUT, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
