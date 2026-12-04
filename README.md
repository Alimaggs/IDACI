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

## Rebuilding the data

When ONS publishes a new postcode lookup, save it in `Source Data/` (the name
must match `PCD_OA21_LSOA21_*.csv`; if there's more than one, the last one
alphabetically is used) and run:

```
python scripts/build_data.py
```

The ONS lookup file is too big for GitHub, so it is not committed (see `.gitignore`).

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
- ONS Postcode to OA21 to LSOA21 to MSOA21 to LAD lookup (August 2025)

Contains OS data © Crown copyright and database right. Contains Royal Mail data
© Royal Mail copyright and database right. Contains National Statistics data
© Crown copyright and database right.
