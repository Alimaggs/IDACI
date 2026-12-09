"""Build the static data files used by the IDACI postcode lookup page.

Reads from "Source Data/":
  - File_7_IoD2025_All_Ranks_Scores_Deciles_Population_Denominators.csv
  - Indices_of_Deprivation-2025-data_download-file-postcode_join*.csv
      GOV.UK Local Deprivation Explorer postcode file. This decides which LSOA an
      English postcode is in, so results match deprivation.communities.gov.uk.
  - PCD_OA21_LSOA21_MSOA21_LAD_*_UK_LU.csv  (ONS postcode -> LSOA 2021 lookup)
      Used for postcodes outside England, for the terminated flag, and as a
      fallback for English postcodes too new to be in the GOV.UK file.
  - File_7_IoD2019*.csv  (IoD2019, on 2011 LSOAs; shown alongside 2025 in the
      single-postcode lookup)
  - LSOA11_LSOA21_*.csv  (ONS LSOA 2011 -> 2021 best-fit lookup, columns
      LSOA11CD, LSOA21CD, CHGIND), used to carry 2019 ranks onto 2021 LSOAs.

Writes to "docs/data/":
  - lsoa.json          IDACI score/rank/decile for every English LSOA, plus the
                       IDACI 2019 rank(s) of the 2011 LSOA(s) it came from
  - pc/<AREA>.bin      postcode -> LSOA index, one file per postcode area
  - meta.json          source file names and counts

Binary format of pc/<AREA>.bin (little-endian):
  uint16 district_count
  for each district:
    uint8  outward_len, outward ASCII bytes
    uint32 entry_count
    entry_count x (uint16 inward, uint16 lsoa)
  inward = digit*676 + (letter1-'A')*26 + (letter2-'A')  (max 6759, so bits 13-15 are free)
           bit 15 set if the postcode is terminated (ONS),
           bit 14 set if the LSOA came from the ONS fallback (postcode not in the GOV.UK file),
           bit 13 set if the postcode was introduced after the IoD2019 data (Sept 2019).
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
FALLBACK_BIT = 0x4000
NEWER_THAN_2019_BIT = 0x2000
FLAG_BITS = TERMINATED_BIT | FALLBACK_BIT | NEWER_THAN_2019_BIT
IOD2019_POSTCODES_TO = "201908"  # ONS dointr (YYYYMM) of the last postcodes IoD2019 could include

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


def add_2019_ranks(lsoas, iod2019_path, lsoa_lookup_path):
    """Append to each 2021 LSOA row the IDACI 2019 rank(s) of its 2011 LSOA(s).

    Unchanged and split LSOAs have one 2011 parent, so one rank. Merged or
    redrawn LSOAs can have several. The 2019 decile is ceil(rank * 10 / 32844),
    which matches File 7 for every row (checked below).
    """
    ranks11 = {}
    with open(iod2019_path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            ranks11[r["LSOA code (2011)"]] = int(r[IDACI_RANK])
    n2019 = len(ranks11)
    with open(iod2019_path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            if -(-int(r[IDACI_RANK]) * 10 // n2019) != int(r[IDACI_DECILE]):
                sys.exit("IoD2019 decile does not follow from rank; app.js would show the wrong decile")
    parents = defaultdict(set)
    with open(lsoa_lookup_path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            if r["LSOA21CD"].startswith("E") and r["LSOA11CD"] in ranks11:
                parents[r["LSOA21CD"]].add(r["LSOA11CD"])
    stats = defaultdict(int)
    for row in lsoas:
        ranks = sorted(ranks11[c] for c in parents.get(row[0], ()))
        stats[f"lsoas_with_{min(len(ranks), 2)}{'+' if len(ranks) > 1 else ''}_2019_parents"] += 1
        row.append(ranks[0] if len(ranks) == 1 else ranks)
    return n2019, dict(stats)


def read_govuk_postcodes(path, lsoas, lsoa_index):
    """Postcode (no spaces) -> LSOA code, from the GOV.UK postcode file."""
    lookup = {}
    rank_col = "LSOA containing postcode - Income Deprivation Affecting Children Index (IDACI) Rank (where 1 is most deprived)"
    rank_mismatch = 0
    with open(path, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            pc = r["Postcode"].replace(" ", "").upper()
            lsoa = r["LSOA code (2021)"]
            lookup[pc] = lsoa
            idx = lsoa_index.get(lsoa)
            if idx is not None and r.get(rank_col) and int(r[rank_col]) != lsoas[idx][4]:
                rank_mismatch += 1
    if rank_mismatch:
        print(f"WARNING: {rank_mismatch} GOV.UK rows have an IDACI rank that differs from File 7", file=sys.stderr)
    return lookup


def build_postcodes(ons_path, govuk, lsoa_index):
    # area -> outward -> {inward_key: (flags, lsoa)}
    areas = defaultdict(lambda: defaultdict(dict))
    stats = defaultdict(int)
    missing_lsoas = set()

    def lsoa_idx(code):
        idx = lsoa_index.get(code)
        if idx is None:
            missing_lsoas.add(code)
            return SPECIAL[""]
        return idx

    def add(pc, flags, idx):
        outward, inward = pc[:-3], pc[-3:]
        area = re.match(r"^[A-Z]+", outward).group(0)
        areas[area][outward][inward_index(inward)] = (flags, idx)

    seen = set()
    with open(ons_path, encoding="utf-8", errors="replace", newline="") as f:
        for r in csv.DictReader(f):
            pc = r["pcds"].replace(" ", "").upper()
            if len(pc) < 5 or not INWARD_RE.match(pc[-3:]):
                stats["skipped_bad_format"] += 1
                continue
            seen.add(pc)
            flags = TERMINATED_BIT if r["doterm"].strip() else 0
            if flags:
                stats["terminated"] += 1
            if r["dointr"].strip() > IOD2019_POSTCODES_TO:
                flags |= NEWER_THAN_2019_BIT
                stats["newer_than_2019"] += 1
            if pc in govuk:
                gov = govuk[pc]
                idx = lsoa_idx(gov) if gov.startswith("E") else SPECIAL[""]
                stats["england_govuk"] += 1
                if gov != r["lsoa21cd"]:
                    stats["govuk_differs_from_ons"] += 1
            elif r["lsoa21cd"].startswith("E"):
                idx = lsoa_idx(r["lsoa21cd"])
                flags |= FALLBACK_BIT
                stats["england_ons_fallback"] += 1
            else:
                lsoa = r["lsoa21cd"]
                idx = SPECIAL.get(lsoa[:1], SPECIAL[""])
                stats["other_" + (lsoa[:1] or "none")] += 1
            add(pc, flags, idx)

    # GOV.UK postcodes the ONS file doesn't have.
    for pc, lsoa in govuk.items():
        if pc not in seen and INWARD_RE.match(pc[-3:]):
            add(pc, 0, lsoa_idx(lsoa))
            stats["england_govuk_only"] += 1

    if missing_lsoas:
        print(f"WARNING: {len(missing_lsoas)} English LSOAs in the lookups are not in File 7", file=sys.stderr)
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
            ob = outward.encode("ascii")
            buf += struct.pack("<B", len(ob)) + ob + struct.pack("<I", len(entries))
            for key in sorted(entries):
                flags, idx = entries[key]
                buf += struct.pack("<HH", key | flags, idx)
        with open(os.path.join(pc_dir, f"{area}.bin"), "wb") as f:
            f.write(buf)
        total_bytes += len(buf)
    return total_bytes


def main():
    file7 = find_one("File_7_IoD2025*.csv")
    govuk_file = find_one("Indices_of_Deprivation-2025-data_download-file-postcode_join*.csv")
    lookup = find_one("PCD_OA21_LSOA21_*.csv")
    iod2019 = find_one("File_7_IoD2019*.csv")
    lsoa_lookup = find_one("LSOA11_LSOA21_*.csv")
    os.makedirs(OUT, exist_ok=True)

    print("Reading", os.path.basename(file7))
    lsoas = build_lsoas(file7)
    print("Reading", os.path.basename(iod2019), "and", os.path.basename(lsoa_lookup))
    n2019, stats2019 = add_2019_ranks(lsoas, iod2019, lsoa_lookup)
    lsoa_index = {row[0]: i for i, row in enumerate(lsoas)}
    with open(os.path.join(OUT, "lsoa.json"), "w", encoding="utf-8") as f:
        json.dump({
            "fields": ["lsoa_code", "lsoa_name", "local_authority", "idaci_score", "idaci_rank", "idaci_decile",
                       "idaci_2019_rank (number, or list when formed from several 2011 LSOAs; [] if none)"],
            "lsoa_count_2019": n2019,
            "rows": lsoas,
        }, f, ensure_ascii=False, separators=(",", ":"))

    print("Reading", os.path.basename(govuk_file))
    govuk = read_govuk_postcodes(govuk_file, lsoas, lsoa_index)
    print("Reading", os.path.basename(lookup), "(this takes a minute)")
    areas, stats = build_postcodes(lookup, govuk, lsoa_index)
    size = write_areas(areas)

    meta = {
        "iod_source": os.path.basename(file7),
        "govuk_postcode_source": os.path.basename(govuk_file),
        "ons_postcode_source": os.path.basename(lookup),
        "iod2019_source": os.path.basename(iod2019),
        "lsoa_2011_2021_source": os.path.basename(lsoa_lookup),
        "lsoa_count": len(lsoas),
        "lsoa_count_2019": n2019,
        "stats_2019": stats2019,
        "area_files": len(areas),
        "postcode_bytes": size,
        "stats": stats,
    }
    with open(os.path.join(OUT, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
