#!/usr/bin/env python3
"""
Daily Online Market Price Extractor for Kirana Rate Tracker.

Fetches real live prices across 4 Indian grocery/wholesale sites:
  1. JioMart   (jiomart.com)
  2. BigBasket (bigbasket.com)
  3. Blinkit   (blinkit.com)
  4. IndiaMART (indiamart.com)

Honesty guarantee:
  - Never invents, simulates, or hardcodes fallback prices.
  - Every numeric price recorded comes from an actual live HTTP fetch during this run.
  - Blocked / unavailable sites are recorded honestly as status="blocked" or "not_found".
  - Average Market Price is computed strictly across sites returning status="ok".
"""

import concurrent.futures
import threading

INDIAMART_LOCK = threading.Lock()
JINA_LOCK = threading.Lock()
import json
import os
import re
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
PRODUCTS_PATH = ROOT / "data" / "products.json"
OUT_PATH = ROOT / "data" / "market_prices.json"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/129.0.0.0 Safari/537.36"
)

HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-IN,en;q=0.9",
}

SITES = ["jiomart", "bigbasket", "blinkit", "indiamart"]

BULK_UNIT_RE = re.compile(
    r"\b(tonne|ton|metric\s*ton|quintal|carton|master|case|dozen|bundle|drum|tanker|tin|jar\s*of)\b",
    re.I,
)


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_pack(pack_str: str):
    """Parse pack like '1 kg', '5 kg', '500 g', '1 L' -> (qty_base, family)."""
    s = (pack_str or "").lower().strip()
    m = re.search(r"(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|gram|grams|l|ltr|litre|liter|ml)\b", s)
    if not m:
        return None, None
    val = float(m.group(1))
    unit = m.group(2)
    if unit == "kg":
        return val * 1000.0, "mass"
    if unit in ("g", "gm", "gms", "gram", "grams"):
        return val, "mass"
    if unit in ("l", "ltr", "litre", "liter"):
        return val * 1000.0, "vol"
    if unit == "ml":
        return val, "vol"
    return None, None


def extract_pack_sizes_in_text(text: str):
    """Return list of (qty_base, family, raw) found in a title/snippet."""
    found = []
    for m in re.finditer(
        r"\b(\d+(?:\.\d+)?)\s*(kg|kilogram|g|gm|gms|gram|grams|l|ltr|litre|liter|ml)\b",
        text or "",
        re.I,
    ):
        val = float(m.group(1))
        unit = m.group(2).lower()
        if unit in ("kg", "kilogram"):
            found.append((val * 1000.0, "mass", m.group(0)))
        elif unit in ("g", "gm", "gms", "gram", "grams"):
            found.append((val, "mass", m.group(0)))
        elif unit in ("l", "ltr", "litre", "liter"):
            found.append((val * 1000.0, "vol", m.group(0)))
        elif unit == "ml":
            found.append((val, "vol", m.group(0)))
    return found


def pack_matches(text: str, target_qty, target_family) -> bool:
    """Check text does not clearly refer to a different pack size (e.g. 5 kg vs 1 kg)."""
    if not target_qty:
        return True
    found = extract_pack_sizes_in_text(text)
    if not found:
        return True
    same_family = [q for q, fam, _ in found if fam == target_family]
    if not same_family:
        return True
    for q in same_family:
        if abs(q - target_qty) / max(target_qty, 1.0) <= 0.15:
            return True
    return False


def brand_matches(text: str, brand: str) -> bool:
    if not brand:
        return True
    t = (text or "").lower()
    tokens = [w for w in re.split(r"\W+", brand.lower()) if len(w) >= 3]
    if not tokens:
        return True
    return all(tok in t for tok in tokens)


def price_sane(price: float, ref_selling: float) -> bool:
    if price is None or price <= 2 or price > 50000:
        return False
    if ref_selling and ref_selling > 0:
        if price < ref_selling * 0.25 or price > ref_selling * 2.8:
            return False
    return True


def fetch_jina(url: str, session: requests.Session, retries: int = 1):
    """Fetch a rendered page via r.jina.ai reader (zero-key public endpoint)."""
    jina_url = f"https://r.jina.ai/{url}"
    last_err = None
    for attempt in range(retries):
        try:
            with JINA_LOCK:
                time.sleep(0.35)
            r = session.get(
                jina_url,
                headers={"User-Agent": UA, "Accept": "text/plain"},
                timeout=18,
            )
            txt = r.text or ""
            if r.status_code == 200 and len(txt) > 200:
                lower = txt.lower()
                if (
                    "access denied" in lower[:600]
                    or "you don't have permission to access" in lower[:800]
                    or "target url returned error 403" in lower[:600]
                    or "just a moment..." in lower[:400]
                ):
                    last_err = "blocked"
                    if attempt + 1 < retries:
                        time.sleep(1.0)
                        continue
                    return None, "blocked"
                return txt, "ok"
            last_err = f"http_{r.status_code}"
        except Exception as e:
            last_err = f"err:{type(e).__name__}"
        if attempt + 1 < retries:
            time.sleep(1.0)
    return None, last_err or "blocked"


def parse_bigbasket_jina(text: str, sub: dict, url: str):
    title_m = re.search(r"^Title:\s*(.+)$", text, re.M)
    title = title_m.group(1).strip() if title_m else ""
    target_qty, target_fam = parse_pack(sub.get("pack", ""))
    ref_price = float(sub.get("selling_price") or 0)

    if title and not pack_matches(title, target_qty, target_fam):
        return None

    m_title = re.search(r"(?:Price\s+of|at)\s+(?:Rs\.?|₹)\s*([\d,]+(?:\.\d+)?)", title, re.I)
    if m_title:
        val = float(m_title.group(1).replace(",", ""))
        if price_sane(val, ref_price):
            return {
                "price": round(val, 2),
                "source_url": url,
                "matched_title": title[:140],
                "method": "direct",
                "fetched_at": now_iso(),
                "status": "ok",
            }

    for pat in [
        r"Price:\s*(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)",
        r"(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)\s*\([^)]*per\s",
        r"\b(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)\b",
    ]:
        for m in re.finditer(pat, text, re.I):
            val = float(m.group(1).replace(",", ""))
            if price_sane(val, ref_price):
                return {
                    "price": round(val, 2),
                    "source_url": url,
                    "matched_title": (title or sub["name"])[:140],
                    "method": "direct",
                    "fetched_at": now_iso(),
                    "status": "ok",
                }
    return None


def fetch_bigbasket(sub: dict, session: requests.Session) -> dict:
    url = (sub.get("urls") or {}).get("bigbasket") or ""
    if not url:
        return {
            "price": None,
            "source_url": "",
            "matched_title": "",
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "No BigBasket URL configured",
        }

    txt, st = fetch_jina(url, session, retries=2)
    if txt:
        parsed = parse_bigbasket_jina(txt, sub, url)
        if parsed:
            return parsed
        return {
            "price": None,
            "source_url": url,
            "matched_title": "",
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "Page loaded but price not found for target pack size",
        }

    return {
        "price": None,
        "source_url": url,
        "matched_title": "",
        "method": "direct",
        "fetched_at": now_iso(),
        "status": "blocked" if st == "blocked" else "not_found",
        "note": "BigBasket blocked datacenter IP (Akamai 403)",
    }


def fetch_jiomart(sub: dict, session: requests.Session) -> dict:
    url = (sub.get("urls") or {}).get("jiomart") or ""
    if not url:
        return {
            "price": None,
            "source_url": "",
            "matched_title": "",
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "No JioMart URL configured",
        }

    ref_price = float(sub.get("selling_price") or 0)
    target_qty, target_fam = parse_pack(sub.get("pack", ""))

    # 1) Direct HTML JSON-LD check
    try:
        r = session.get(url, headers=HEADERS, timeout=14)
        if r.status_code == 200 and "application/ld+json" in r.text:
            soup = BeautifulSoup(r.text, "lxml")
            for sc in soup.find_all("script", type="application/ld+json"):
                try:
                    ld = json.loads(sc.string or "{}")
                except Exception:
                    continue
                if isinstance(ld, dict) and ld.get("@type") == "Product":
                    title = str(ld.get("name") or "")
                    offers = ld.get("offers") or {}
                    p_raw = offers.get("price") if isinstance(offers, dict) else None
                    if p_raw not in (None, "", 0, "0"):
                        val = float(str(p_raw).replace(",", ""))
                        if price_sane(val, ref_price) and pack_matches(title, target_qty, target_fam):
                            return {
                                "price": round(val, 2),
                                "source_url": url,
                                "matched_title": title[:140],
                                "method": "direct",
                                "fetched_at": now_iso(),
                                "status": "ok",
                            }
    except Exception:
        pass

    # 2) r.jina.ai rendered page fallback
    txt, st = fetch_jina(url, session, retries=1)
    if txt:
        title_m = re.search(r"^Title:\s*(.+)$", txt, re.M)
        title = title_m.group(1).strip() if title_m else ""
        if "currently unavailable" in txt.lower():
            return {
                "price": None,
                "source_url": url,
                "matched_title": title[:140],
                "method": "direct",
                "fetched_at": now_iso(),
                "status": "not_found",
                "note": "JioMart shows 'Currently unavailable' without local Indian pincode",
            }
        for m in re.finditer(r"(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)", txt, re.I):
            val = float(m.group(1).replace(",", ""))
            if price_sane(val, ref_price) and pack_matches(title, target_qty, target_fam):
                return {
                    "price": round(val, 2),
                    "source_url": url,
                    "matched_title": (title or sub["name"])[:140],
                    "method": "direct",
                    "fetched_at": now_iso(),
                    "status": "ok",
                }
        return {
            "price": None,
            "source_url": url,
            "matched_title": title[:140],
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "JioMart requires local Indian pincode in browser to display price",
        }

    return {
        "price": None,
        "source_url": url,
        "matched_title": "",
        "method": "direct",
        "fetched_at": now_iso(),
        "status": "blocked" if st == "blocked" else "not_found",
        "note": "JioMart blocked or did not expose price",
    }


def fetch_blinkit(sub: dict, session: requests.Session) -> dict:
    url = (sub.get("urls") or {}).get("blinkit") or ""
    if not url:
        return {
            "price": None,
            "source_url": "",
            "matched_title": "",
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "No Blinkit URL configured",
        }

    ref_price = float(sub.get("selling_price") or 0)
    target_qty, target_fam = parse_pack(sub.get("pack", ""))

    txt, st = fetch_jina(url, session, retries=1)
    if txt:
        title_m = re.search(r"^Title:\s*(.+)$", txt, re.M)
        title = title_m.group(1).strip() if title_m else ""
        for m in re.finditer(r"(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)", txt, re.I):
            val = float(m.group(1).replace(",", ""))
            if price_sane(val, ref_price) and pack_matches(title, target_qty, target_fam):
                return {
                    "price": round(val, 2),
                    "source_url": url,
                    "matched_title": (title or sub["name"])[:140],
                    "method": "direct",
                    "fetched_at": now_iso(),
                    "status": "ok",
                }
        return {
            "price": None,
            "source_url": url,
            "matched_title": title[:140],
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "not_found",
            "note": "Blinkit page loaded without visible price",
        }

    return {
        "price": None,
        "source_url": url,
        "matched_title": "",
        "method": "direct",
        "fetched_at": now_iso(),
        "status": "blocked",
        "note": "Blinkit blocked datacenter IP (Cloudflare 403)",
    }


def _scrape_indiamart_query(query: str, sub: dict, session: requests.Session):
    search_url = f"https://dir.indiamart.com/search.mp?ss={urllib.parse.quote_plus(query)}"
    target_qty, target_fam = parse_pack(sub.get("pack", ""))
    ref_price = float(sub.get("selling_price") or 0)
    brand = sub.get("brand", "")

    try:
        r = session.get(search_url, headers=HEADERS, timeout=16, allow_redirects=True)
        if r.status_code == 429:
            time.sleep(4.0)
            r = session.get(search_url, headers=HEADERS, timeout=16, allow_redirects=True)
    except Exception as e:
        return None, search_url, "blocked", f"Request error: {type(e).__name__}"

    if r.status_code != 200:
        st = "blocked" if r.status_code in (403, 429) else "not_found"
        return None, search_url, st, f"HTTP {r.status_code}"

    soup = BeautifulSoup(r.text, "lxml")
    candidates = []
    seen_texts = set()

    for rupee_node in soup.find_all(string=re.compile(r"₹")):
        card = rupee_node.parent
        for _ in range(4):
            if card and card.parent:
                card = card.parent
        if not card:
            continue
        card_txt = re.sub(r"\s+", " ", card.get_text(" ", strip=True))
        if card_txt in seen_texts or len(card_txt) > 450:
            continue
        seen_texts.add(card_txt)

        m = re.search(r"₹\s*([\d,]+(?:\.\d+)?)\s*(?:/\s*([A-Za-z]+))?", card_txt)
        if not m:
            continue
        raw_price = float(m.group(1).replace(",", ""))
        unit_word = (m.group(2) or "").strip()

        if BULK_UNIT_RE.search(unit_word) or BULK_UNIT_RE.search(card_txt):
            continue

        title_part = card_txt[: m.start()].strip(" -|•")
        if not title_part or len(title_part) < 3:
            continue
        if not brand_matches(title_part, brand):
            continue

        eff_price = raw_price
        note_unit = f"per {unit_word}" if unit_word else ""
        is_per_kg = bool(re.match(r"^(kg|kilogram|kilo)$", unit_word, re.I))
        is_per_ltr = bool(re.match(r"^(l|ltr|litre|liter)$", unit_word, re.I))

        if target_qty and target_qty >= 2000 and target_fam == "mass" and is_per_kg:
            kg_mult = target_qty / 1000.0
            if price_sane(raw_price * kg_mult, ref_price) and not price_sane(raw_price, ref_price):
                eff_price = round(raw_price * kg_mult, 2)
                note_unit = f"₹{raw_price:g}/kg × {kg_mult:g} kg"
            elif not pack_matches(title_part, target_qty, target_fam):
                continue
        else:
            if not pack_matches(title_part, target_qty, target_fam):
                continue

        if not price_sane(eff_price, ref_price):
            continue

        link = search_url
        for a in card.find_all("a", href=True):
            href = a["href"]
            if "/products/" in href or "/proddetail/" in href:
                link = urllib.parse.urljoin(r.url, href)
                break

        score = 0
        if extract_pack_sizes_in_text(title_part) and pack_matches(title_part, target_qty, target_fam):
            score += 3
        if "/products/" in link or "/proddetail/" in link:
            score += 2
        if is_per_kg or is_per_ltr or re.search(r"^(pack|pouch|piece|bottle|packet|bag)$", unit_word, re.I):
            score += 1
        name_words = [w for w in re.split(r"\W+", sub["name"].lower()) if len(w) >= 4 and w not in brand.lower()]
        score += sum(1 for w in name_words if w in title_part.lower())

        candidates.append((score, eff_price, title_part, link, note_unit))

    if candidates:
        candidates.sort(key=lambda x: (-x[0], abs(x[1] - ref_price) if ref_price else x[1]))
        _, price, title_part, link, note_unit = candidates[0]
        matched = title_part[:115] + (f" ({note_unit})" if note_unit else "")
        return {
            "price": round(price, 2),
            "source_url": link,
            "matched_title": matched[:140],
            "method": "direct",
            "fetched_at": now_iso(),
            "status": "ok",
        }, search_url, "ok", ""

    return None, search_url, "not_found", "No matching pack-size listing found on IndiaMART"


def fetch_indiamart(sub: dict, session: requests.Session) -> dict:
    with INDIAMART_LOCK:
        time.sleep(1.3)
        return _fetch_indiamart_inner(sub, session)


def _fetch_indiamart_inner(sub: dict, session: requests.Session) -> dict:
    q1 = sub.get("search_query") or f"{sub.get('brand', '')} {sub.get('name', '')} {sub.get('pack', '')}"
    hit, url1, st1, note1 = _scrape_indiamart_query(q1, sub, session)
    if hit:
        return hit

    # Fallback broader query without pack size (still pack-size validated in parser)
    q2 = f"{sub.get('brand', '')} {sub.get('name', '')}".strip()
    if q2.lower() != q1.lower():
        hit2, _, _, _ = _scrape_indiamart_query(q2, sub, session)
        if hit2:
            return hit2

    return {
        "price": None,
        "source_url": url1,
        "matched_title": "",
        "method": "direct",
        "fetched_at": now_iso(),
        "status": st1,
        "note": note1,
    }


def fetch_serper_fallback(site: str, sub: dict, session: requests.Session, api_key: str):
    """Optional search-index fallback if SERPER_API_KEY is configured in environment."""
    domains = {
        "jiomart": "jiomart.com",
        "bigbasket": "bigbasket.com/pd",
        "blinkit": "blinkit.com/prn",
        "indiamart": "indiamart.com",
    }
    dom = domains[site]
    query = sub.get("search_query") or f"{sub.get('brand', '')} {sub.get('name', '')} {sub.get('pack', '')}"
    target_qty, target_fam = parse_pack(sub.get("pack", ""))
    ref_price = float(sub.get("selling_price") or 0)

    try:
        r = session.post(
            "https://google.serper.dev/search",
            headers={"X-API-KEY": api_key, "Content-Type": "application/json"},
            json={"q": f"site:{dom} {query}", "gl": "in", "hl": "en", "num": 5},
            timeout=12,
        )
        if r.status_code != 200:
            return None
        data = r.json()
    except Exception:
        return None

    for item in data.get("organic", []):
        title = item.get("title") or ""
        snippet = item.get("snippet") or ""
        link = (item.get("link") or "").split("?")[0]
        combined = f"{title} {snippet}"
        if not brand_matches(combined, sub.get("brand", "")):
            continue
        if not (pack_matches(title, target_qty, target_fam) or pack_matches(snippet, target_qty, target_fam)):
            continue
        # 1) Structured price field from search result (often bare numeric or with ₹)
        p_raw = item.get("price")
        if p_raw is not None:
            for m in re.finditer(r"(\d[\d,]*(?:\.\d+)?)", str(p_raw)):
                try:
                    val = float(m.group(1).replace(",", ""))
                except ValueError:
                    continue
                if price_sane(val, ref_price):
                    return {
                        "price": round(val, 2),
                        "source_url": link,
                        "matched_title": title[:140],
                        "method": "search_index",
                        "fetched_at": now_iso(),
                        "status": "ok",
                    }
        # 2) Currency-prefixed price in title/snippet/priceRange
        for raw_txt in [str(item.get("priceRange") or ""), combined]:
            for m in re.finditer(r"(?:₹|Rs\.?|INR)\s*(\d[\d,]*(?:\.\d+)?)", raw_txt, re.I):
                try:
                    val = float(m.group(1).replace(",", ""))
                except ValueError:
                    continue
                if price_sane(val, ref_price):
                    return {
                        "price": round(val, 2),
                        "source_url": link,
                        "matched_title": title[:140],
                        "method": "search_index",
                        "fetched_at": now_iso(),
                        "status": "ok",
                    }
    return None


def process_subproduct(task_tuple):
    idx, prod, sub, serper_key = task_tuple
    session = requests.Session()
    site_results = {
        "jiomart": fetch_jiomart(sub, session),
        "bigbasket": fetch_bigbasket(sub, session),
        "blinkit": fetch_blinkit(sub, session),
        "indiamart": fetch_indiamart(sub, session),
    }
    if serper_key:
        for s in SITES:
            if site_results[s]["status"] != "ok":
                fb = fetch_serper_fallback(s, sub, session, serper_key)
                if fb:
                    site_results[s] = fb

    ok_prices = [float(site_results[s]["price"]) for s in SITES if site_results[s]["status"] == "ok" and site_results[s].get("price") is not None]
    avg_price = round(sum(ok_prices) / len(ok_prices), 2) if ok_prices else None
    entry = {
        "subproduct_id": sub["id"],
        "product_id": prod["id"],
        "name": sub["name"],
        "brand": sub["brand"],
        "pack": sub["pack"],
        "average_price": avg_price,
        "sites_ok": len(ok_prices),
        "sites": site_results,
    }
    return idx, sub, entry


def main():
    if not PRODUCTS_PATH.exists():
        print(f"Missing {PRODUCTS_PATH}", file=sys.stderr)
        sys.exit(1)

    with open(PRODUCTS_PATH, "r", encoding="utf-8") as f:
        catalog = json.load(f)

    serper_key = os.environ.get("SERPER_API_KEY", "").strip()
    tasks = []
    idx = 0
    for prod in catalog.get("products", []):
        for sub in prod.get("subproducts", []):
            idx += 1
            tasks.append((idx, prod, sub, serper_key))

    total_subs = len(tasks)
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for res in ex.map(process_subproduct, tasks):
            results.append(res)

    items_out = {}
    site_stats = {s: {"ok": 0, "blocked": 0, "not_found": 0} for s in SITES}
    for idx, sub, entry in sorted(results, key=lambda x: x[0]):
        items_out[sub["id"]] = entry
        print(f"[{idx:02d}] {sub['name']} ({sub['pack']}) -> avg={entry['average_price']}")
        for s in SITES:
            sr = entry["sites"][s]
            st = sr["status"]
            site_stats[s][st if st in site_stats[s] else "not_found"] += 1
            p_disp = f"₹{sr['price']}" if sr.get("price") is not None else st
            print(f"     {s:10s}: {p_disp:10s} | {sr.get('matched_title','')[:58]}")

    payload = {
        "updated_at": now_iso(),
        "total_subproducts": total_subs,
        "serper_fallback_used": bool(serper_key),
        "site_stats": site_stats,
        "items": items_out,
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)

    print("\n=== SUMMARY ===")
    for s in SITES:
        st = site_stats[s]
        print(f"  {s:10s}: ok={st['ok']}/{total_subs}, blocked={st['blocked']}, not_found={st['not_found']}")
    print(f"Wrote {OUT_PATH}")


if __name__ == "__main__":
    main()
