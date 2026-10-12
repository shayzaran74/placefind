#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
EceAymer (https://www.eceaymer.com/) Web Scraper
Extracts all products, descriptions, prices, images, categories, stock info, and metadata.
Outputs to a structured JSON file.
"""

import asyncio
import aiohttp
import ssl
import certifi
import json
import re
import html
import time
import argparse
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import List, Dict, Any, Optional
from bs4 import BeautifulSoup


# Base settings
BASE_URL = "https://www.eceaymer.com"
SITEMAP_INDEX_URL = f"{BASE_URL}/sitemap.xml"
DEFAULT_OUTPUT_FILE = "eceaymer_products.json"
USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

# SSL Context
try:
    SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
except Exception:
    SSL_CONTEXT = ssl._create_unverified_context()


def clean_text(text: Optional[str]) -> str:
    """Cleans whitespace, newlines and unescapes HTML entities."""
    if not text:
        return ""
    text = html.unescape(text)
    lines = [re.sub(r'[ \t]+', ' ', line).strip() for line in text.splitlines()]
    clean_lines = []
    prev_blank = False
    for line in lines:
        if line:
            clean_lines.append(line)
            prev_blank = False
        elif not prev_blank:
            clean_lines.append("")
            prev_blank = True
    return "\n".join(clean_lines).strip()


def parse_price(val: Any) -> Optional[float]:
    """Extracts float price from various formats."""
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    try:
        s = str(val).strip()
        s = re.sub(r'[^\d,.]', '', s)
        if not s:
            return None
        # Handle Turkish format: 1.234,56 -> 1234.56 or standard 1234.56
        if ',' in s and '.' in s:
            s = s.replace('.', '').replace(',', '.')
        elif ',' in s:
            s = s.replace(',', '.')
        return round(float(s), 2)
    except Exception:
        return None


def extract_product_data(page_html: str, url: str) -> Dict[str, Any]:
    """Parses product HTML and extracts all available data fields."""
    soup = BeautifulSoup(page_html, 'html.parser')
    
    # 1. Schema.org JSON-LD extraction
    ld_product: Dict[str, Any] = {}
    for script in soup.find_all('script', type='application/ld+json'):
        try:
            content = script.string or script.get_text() or ''
            data = json.loads(content.strip())
            if isinstance(data, dict) and data.get('@type') == 'Product':
                ld_product = data
                break
            elif isinstance(data, list):
                for item in data:
                    if isinstance(item, dict) and item.get('@type') == 'Product':
                        ld_product = item
                        break
        except Exception:
            continue

    # 2. Title / Name
    title = ld_product.get('name') or ''
    if not title:
        h1 = soup.find('h1', class_=re.compile(r'product-title|title|fl|header', re.I))
        if h1:
            title = h1.get_text(strip=True)
        else:
            og_title = soup.find('meta', property='og:title')
            title = og_title['content'].strip() if og_title and og_title.get('content') else ''
    title = clean_text(title)

    # 3. Brand
    brand = ''
    if isinstance(ld_product.get('brand'), dict):
        brand = ld_product['brand'].get('name', '')
    elif isinstance(ld_product.get('brand'), str):
        brand = ld_product['brand']
    if not brand:
        brand_meta = soup.find('meta', property='product:brand') or soup.find(class_=re.compile(r'brand|marka', re.I))
        if brand_meta:
            brand = brand_meta.get('content') or brand_meta.get_text(strip=True)
    brand = clean_text(brand)

    # 4. SKU, MPN, Barcode
    sku = ld_product.get('sku') or ld_product.get('mpn') or ''
    mpn = ld_product.get('mpn') or ''
    barcode = ld_product.get('gtin13') or ld_product.get('gtin') or ''

    # 5. Breadcrumb & Categories
    categories: List[str] = []
    bc_list = soup.find('ul', class_='breadcrumb')
    if bc_list:
        for li in bc_list.find_all('li'):
            span = li.find('span', itemprop='name')
            if span:
                cat_name = span.get_text(strip=True)
                if cat_name.lower() not in ['anasayfa', 'home', '']:
                    categories.append(cat_name)
    # Remove product title if it's the last breadcrumb item
    if categories and title and (categories[-1].lower() == title.lower() or categories[-1].lower() in title.lower()):
        categories.pop()

    # 6. Price & Availability
    offers = ld_product.get('offers', {})
    if isinstance(offers, list) and offers:
        offers = offers[0]
    
    price: Optional[float] = None
    currency = 'TRY'
    availability = 'InStock'
    
    if isinstance(offers, dict):
        price = parse_price(offers.get('price'))
        currency = (offers.get('priceCurrency') or 'TRY').upper()
        avail_str = offers.get('availability', '')
        if 'OutOfStock' in avail_str:
            availability = 'OutOfStock'
        elif 'InStock' in avail_str:
            availability = 'InStock'

    # Fallback price from HTML if needed
    if price is None:
        price_tag = soup.find(class_=re.compile(r'spanFiyat|discountPriceSpan|indirimliFiyat', re.I))
        if price_tag:
            price = parse_price(price_tag.get_text())

    # Regular / Old Price (if discounted)
    old_price: Optional[float] = None
    indirim_span = soup.find(class_=re.compile(r'indirimsizFiyat|spanFiyatIndirimsiz|oldPrice', re.I))
    if indirim_span:
        old_price = parse_price(indirim_span.get_text())
    
    # Calculate discount percentage if old price exists and is higher
    discount_rate = None
    if old_price and price and old_price > price:
        discount_rate = round(((old_price - price) / old_price) * 100, 1)

    # 7. Images
    images: List[str] = []
    if isinstance(ld_product.get('image'), list):
        images.extend(ld_product['image'])
    elif isinstance(ld_product.get('image'), str):
        images.append(ld_product['image'])

    # Find additional gallery images from HTML
    for img in soup.find_all('img'):
        src = img.get('src') or img.get('data-src') or ''
        if '/uploads/urunresimleri/' in src:
            full_img = src if src.startswith('http') else BASE_URL + src
            if 'cdn-cgi/image' in full_img:
                clean_img = re.sub(r'https?://[^/]+/cdn-cgi/image/[^/]+/', 'https://static.ticimax.cloud/', full_img)
            else:
                clean_img = full_img
            clean_img = clean_img.replace('/kucuk/', '/buyuk/').replace('/orta/', '/buyuk/')
            if clean_img not in images:
                images.append(clean_img)

    # 8. Description
    desc_raw = ld_product.get('description', '')
    desc_tab = soup.find('div', id='divTabOzellikler') or soup.find('div', class_='urunTabAlt')
    desc_html = ""
    if desc_tab:
        desc_html = str(desc_tab)
        tab_text = desc_tab.get_text(separator='\n', strip=True)
        if len(tab_text) > len(desc_raw):
            desc_raw = tab_text
    
    description = clean_text(desc_raw)

    # 9. Short Description & Keywords
    meta_desc = soup.find('meta', attrs={'name': 'description'})
    short_description = clean_text(meta_desc['content']) if meta_desc and meta_desc.get('content') else ""
    
    meta_keys = soup.find('meta', attrs={'name': 'keywords'})
    tags = [k.strip() for k in meta_keys['content'].split(',') if k.strip()] if meta_keys and meta_keys.get('content') else []

    # 10. Specifications / Özellikler Table
    specs: Dict[str, str] = {}
    for tr in soup.find_all(['tr', 'div'], class_=re.compile(r'teknikDetay|rowTeknikDetay|urunOzellik', re.I)):
        tds = tr.find_all(['td', 'span', 'div'])
        if len(tds) >= 2:
            k = clean_text(tds[0].get_text()).rstrip(':')
            v = clean_text(tds[1].get_text())
            if k and v and len(k) < 50 and k.lower() != 'ürün özellikleri':
                specs[k] = v

    # Extract ID from slug
    slug = url.split('/')[-1]

    return {
        'id': slug,
        'url': url,
        'title': title,
        'brand': brand,
        'sku': sku,
        'mpn': mpn,
        'barcode': barcode,
        'price': price,
        'old_price': old_price,
        'discount_rate_percent': discount_rate,
        'currency': currency,
        'in_stock': (availability == 'InStock'),
        'stock_status': availability,
        'categories': categories,
        'category_path': ' > '.join(categories),
        'short_description': short_description,
        'description': description,
        'images': images,
        'tags': tags,
        'specifications': specs,
        'scraped_at': datetime.now(timezone.utc).isoformat()
    }


async def fetch_sitemap_urls(session: aiohttp.ClientSession) -> List[str]:
    """Finds and parses all product sitemaps from eceaymer.com."""
    print(f"[*] Fetching sitemap index from {SITEMAP_INDEX_URL}...")
    product_sitemaps: List[str] = []
    try:
        async with session.get(SITEMAP_INDEX_URL, timeout=aiohttp.ClientTimeout(total=20)) as resp:
            if resp.status == 200:
                content = await resp.text()
                root = ET.fromstring(content)
                for loc in root.iter('{http://www.sitemaps.org/schemas/sitemap/0.9}loc'):
                    if loc.text and '/sitemap/products/' in loc.text:
                        product_sitemaps.append(loc.text.strip())
    except Exception as e:
        print(f"[!] Error fetching sitemap index: {e}")

    # Fallback to standard 0, 1, 2 if sitemap index parsing returned empty
    if not product_sitemaps:
        product_sitemaps = [
            f"{BASE_URL}/sitemap/products/0.xml",
            f"{BASE_URL}/sitemap/products/1.xml",
            f"{BASE_URL}/sitemap/products/2.xml"
        ]

    print(f"[*] Found {len(product_sitemaps)} product sub-sitemaps: {product_sitemaps}")
    
    product_urls: List[str] = []
    for sm_url in product_sitemaps:
        try:
            print(f"[*] Downloading sitemap: {sm_url}...")
            async with session.get(sm_url, timeout=aiohttp.ClientTimeout(total=20)) as resp:
                if resp.status == 200:
                    xml_content = await resp.text()
                    root = ET.fromstring(xml_content)
                    for loc in root.iter('{http://www.sitemaps.org/schemas/sitemap/0.9}loc'):
                        if loc.text:
                            url = loc.text.strip()
                            if url not in product_urls:
                                product_urls.append(url)
        except Exception as e:
            print(f"[!] Error downloading sub-sitemap {sm_url}: {e}")

    print(f"[+] Discovered a total of {len(product_urls)} unique product URLs.")
    return product_urls


async def fetch_and_parse_product(
    sem: asyncio.Semaphore,
    session: aiohttp.ClientSession,
    url: str,
    max_retries: int = 3
) -> Optional[Dict[str, Any]]:
    """Fetches a single product page with retries and concurrency control."""
    async with sem:
        for attempt in range(1, max_retries + 1):
            try:
                async with session.get(url, timeout=aiohttp.ClientTimeout(total=25)) as resp:
                    if resp.status == 200:
                        content = await resp.text()
                        return extract_product_data(content, url)
                    elif resp.status == 404:
                        return None
                    else:
                        if attempt == max_retries:
                            return None
                        await asyncio.sleep(0.5 * attempt)
            except Exception:
                if attempt == max_retries:
                    return None
                await asyncio.sleep(0.5 * attempt)
    return None


async def run_scraper(
    output_file: str = DEFAULT_OUTPUT_FILE,
    concurrency: int = 20,
    limit: Optional[int] = None
):
    """Main scraping orchestrator."""
    start_time = time.time()
    headers = {"User-Agent": USER_AGENT}
    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=concurrency + 10, ttl_dns_cache=300)
    
    async with aiohttp.ClientSession(connector=connector, headers=headers) as session:
        # 1. Fetch URLs
        all_urls = await fetch_sitemap_urls(session)
        if limit:
            all_urls = all_urls[:limit]
            print(f"[*] Limiting run to first {limit} products.")

        total = len(all_urls)
        if total == 0:
            print("[!] No product URLs found. Exiting.")
            return

        print(f"[*] Starting scraper for {total} products with concurrency={concurrency}...")

        sem = asyncio.Semaphore(concurrency)
        tasks = [fetch_and_parse_product(sem, session, url) for url in all_urls]

        # 2. Execute concurrently with progress reporting
        results: List[Dict[str, Any]] = []
        completed = 0
        success_count = 0
        failed_count = 0
        
        for future in asyncio.as_completed(tasks):
            res = await future
            completed += 1
            if res:
                results.append(res)
                success_count += 1
            else:
                failed_count += 1
            
            if completed % 100 == 0 or completed == total:
                elapsed = time.time() - start_time
                speed = completed / elapsed if elapsed > 0 else 0
                remaining = (total - completed) / speed if speed > 0 else 0
                print(f"[{completed}/{total}] {completed*100/total:.1f}% | Success: {success_count} | Failed: {failed_count} | Speed: {speed:.1f} req/s | ETA: {remaining:.0f}s")

        # Sort results by product id/title for clean ordering
        results.sort(key=lambda x: x.get('title', ''))

        # 3. Save to JSON
        print(f"\n[*] Saving {len(results)} scraped products to {output_file}...")
        
        output_payload = {
            "metadata": {
                "source": BASE_URL,
                "total_products": len(results),
                "scraped_at": datetime.now(timezone.utc).isoformat(),
                "duration_seconds": round(time.time() - start_time, 2)
            },
            "products": results
        }
        
        with open(output_file, 'w', encoding='utf-8') as f:
            json.dump(output_payload, f, ensure_ascii=False, indent=2)

        print(f"[✓] Finished! Saved {len(results)} products to {output_file} in {time.time() - start_time:.2f} seconds.")


def main():
    parser = argparse.ArgumentParser(description="Scraper for www.eceaymer.com")
    parser.add_argument("-o", "--output", default=DEFAULT_OUTPUT_FILE, help="Path to output JSON file (default: eceaymer_products.json)")
    parser.add_argument("-c", "--concurrency", type=int, default=20, help="Number of concurrent connections (default: 20)")
    parser.add_argument("-l", "--limit", type=int, default=None, help="Limit number of products to scrape (for testing)")
    args = parser.parse_args()

    asyncio.run(run_scraper(output_file=args.output, concurrency=args.concurrency, limit=args.limit))


if __name__ == "__main__":
    main()
