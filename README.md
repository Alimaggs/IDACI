# IDACI postcode lookup

A static web page: upload a CSV or Excel file of postcodes and download it with
IDACI 2025 (Income Deprivation Affecting Children Index) data added to each row.
Everything runs in the browser, so no postcodes are sent anywhere.

Columns added: cleaned postcode, match status, LSOA code and name (2021),
local authority (2024), IDACI score, rank and decile.

## Layout

- `docs/` – the website (GitHub Pages can serve this folder directly)
  - `data/lsoa.json` – IDACI values for the 33,755 English LSOAs
  - `data/pc/*.bin` – postcode → LSOA index, one file per postcode area, loaded only when needed
  - `vendor/xlsx.full.min.js` – SheetJS 0.20.3, for reading and writing spreadsheets
- `scripts/build_data.py` – rebuilds `docs/data/` from `Source Data/`
- `Source Data/` – IoD2025 files and the ONS postcode lookup

## How postcodes are matched

Results are built to match the GOV.UK Local Deprivation Explorer
(deprivation.communities.gov.uk):

1. **GOV.UK postcode file** (`Indices_of_Deprivation-2025-data_download-file-postcode_join*.csv`,
   from the explorer's Download data page) decides which LSOA an English postcode is in.
2. **ONS postcode lookup** (`PCD_OA21_LSOA21_*.csv`) is used for postcodes outside
   England (flagged, no IDACI), to mark terminated postcodes, and as a fallback for
   English postcodes too new to be in the GOV.UK file. These are labelled
   "new postcode, not yet on the GOV.UK explorer".
3. **File 7** supplies the IDACI score, rank and decile for each LSOA.
4. **IoD2019 File 7** plus the **ONS LSOA 2011 → 2021 lookup** (`LSOA11_LSOA21_*.csv`)
   give the 2019 IDACI decile shown on the single-postcode lookup (not in spreadsheet
   downloads). Most 2021 LSOAs have one 2011 parent; the 101 formed from parts of
   several show a decile range.

The build checks that GOV.UK's IDACI ranks agree with File 7 and warns if not.

## Rebuilding the data

Put the source files above in `Source Data/` (if a pattern matches more
than one file, the last alphabetically is used) and run:

```
python scripts/build_data.py
```

Both postcode files are too big for GitHub, so they are not committed (see `.gitignore`).

## Running locally

The page loads its data with `fetch`, so opening `index.html` straight from disk
won't work. Serve the folder instead:

```
python -m http.server 8765 --directory docs
```

then open http://localhost:8765.

## Publishing

Push to GitHub, then go to Settings → Pages and choose to deploy from the `main`
branch, `/docs` folder.

## Data sources

- English Indices of Deprivation 2025, File 7 (MHCLG)
- Local Deprivation Explorer postcode data download (MHCLG)
- ONS Postcode to OA21 to LSOA21 to MSOA21 to LAD lookup (August 2025)
- English Indices of Deprivation 2019, File 7 (MHCLG)
- ONS LSOA (2011) to LSOA (2021) to LAD (2022) best fit lookup (v5)

Contains OS data © Crown copyright and database right. Contains Royal Mail data
© Royal Mail copyright and database right. Contains National Statistics data
© Crown copyright and database right.
