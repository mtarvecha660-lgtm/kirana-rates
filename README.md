# Kirana Rate Tracker — Riddhi Siddhi Store

Mobile-first grocery & wholesale rate tracker built for two users (Person 1: Editor, Person 2: Viewer) with Product → Company/Brand sub-products, 3 prices (Buying, Selling, Daily Online Market Price), and separate market sections for **JioMart**, **BigBasket**, **Blinkit**, and **IndiaMART** plus their live average.

**Live App:** https://mtarvecha660-lgtm.github.io/kirana-rates/

## How it works (₹0 hosting & sync)

- **Person 2 (Viewer — default):** Open the live link on any phone or desktop. Zero login required. It fetches the latest `data/products.json` and `data/market_prices.json` directly from this repository and shows all 3 prices (Buying ₹, Selling ₹, and Market Price ₹) plus individual sections for JioMart, BigBasket, Blinkit, and IndiaMART.
- **Person 1 (Editor):** Switch to **Editor** mode to add/edit/delete products, company sub-products, buying/selling rates, product URLs, or manual market price overrides. Edits save instantly in the browser (`localStorage`), and once **Connect Sync** is configured once, tapping **Save & Sync Live** commits `data/products.json` directly so Person 2 sees updates immediately.

### One-time Sync Setup for Person 1
1. Go to GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Choose **Only select repositories** → `kirana-rates`.
3. Grant **Repository permissions**:
   - **Contents:** Read and write
   - **Actions:** Read and write *(for the "Refresh Market Prices" button)*
4. Paste the token inside the app's **Editor → Connect Sync** modal. The token stays strictly in that browser's `localStorage` and is never committed to GitHub.

## Daily Online Market Price Updater

A GitHub Actions workflow (`.github/workflows/daily-prices.yml`) runs `scripts/fetch_market_prices.py` every day at **7:00 AM IST (`01:30 UTC`)** (and on-demand via `workflow_dispatch`):

- **IndiaMART:** Live direct product search scraping with pack-size sanity checks.
- **BigBasket / JioMart / Blinkit:** Live product-page checks where accessible. Because Akamai/Cloudflare frequently block datacenter IPs on BigBasket/Blinkit and JioMart requires a local Indian pincode, any blocked or unavailable site is recorded honestly (`status: "blocked"` or `"not_found"`) rather than guessed, and the average is computed strictly across sites returning a live price.
- **Optional higher coverage:** Adding a free `SERPER_API_KEY` secret in **Repo Settings → Secrets and variables → Actions** enables automatic Google India search-index fallback for blocked sites.
- You can also enter a manual override rate or paste direct product URLs for any site inside Editor mode.
