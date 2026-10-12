#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Trendyol Storefront Menu & Product Scraper (PlaceFind SaaS Edition)
Bypasses anti-bot protection using curl_cffi Chrome impersonation.
Extracts seller profile, metrics, all products across all pagination pages,
auto-pads product images to WebP safe margins, formats as Geato/PlaceFind menu JSON,
and automatically integrates with PlaceFind SaaS (MongoDB).
"""

import os
import sys
import json
import re
import time
import hashlib
import io
import argparse
from datetime import datetime, timezone
from typing import List, Dict, Any, Optional
from concurrent.futures import ThreadPoolExecutor
from curl_cffi import requests
from PIL import Image
import numpy as np


def create_id(prefix: str, text: str) -> str:
    """Generates a stable short id from string."""
    h = hashlib.md5(str(text).encode('utf-8')).hexdigest()[:8]
    return f"{prefix}_{h}"


def extract_seller_id(url_or_id: str) -> str:
    """Extracts merchant/seller id from URL or raw string."""
    if url_or_id.isdigit():
        return url_or_id
    # e.g. pony-yatak-m-109036
    m = re.search(r'm-(\d+)', url_or_id)
    if m:
        return m.group(1)
    # e.g. mid=109036 or merchantId=109036
    m = re.search(r'(?:mid|merchantId)=(\d+)', url_or_id)
    if m:
        return m.group(1)
    raise ValueError(f"Could not extract seller ID from: {url_or_id}")


def smart_pad_product_image(
    img_bytes: bytes, 
    target_size=(800, 600), 
    safe_margin=0.08
) -> bytes:
    """
    Auto-detects product bounding box against white/light background,
    centers it on target canvas with safe margins so it never gets cropped
    when displayed inside rectangular or square UI cards.
    """
    try:
        img = Image.open(io.BytesIO(img_bytes)).convert('RGB')
        arr = np.array(img)
        
        # Detect non-white area
        non_white = np.where((arr[:, :, 0] < 248) | (arr[:, :, 1] < 248) | (arr[:, :, 2] < 248))
        
        if len(non_white[0]) > 0 and len(non_white[1]) > 0:
            min_y, max_y = non_white[0].min(), non_white[0].max()
            min_x, max_x = non_white[1].min(), non_white[1].max()
            
            min_y = max(0, min_y - 2)
            min_x = max(0, min_x - 2)
            max_y = min(img.height - 1, max_y + 2)
            max_x = min(img.width - 1, max_x + 2)
            
            cropped = img.crop((min_x, min_y, max_x + 1, max_y + 1))
        else:
            cropped = img
        
        target_w, target_h = target_size
        max_content_w = int(target_w * (1.0 - 2 * safe_margin))
        max_content_h = int(target_h * (1.0 - 2 * safe_margin))
        
        scale = min(max_content_w / cropped.width, max_content_h / cropped.height)
        new_w = max(1, int(cropped.width * scale))
        new_h = max(1, int(cropped.height * scale))
        
        resized_content = cropped.resize((new_w, new_h), Image.Resampling.LANCZOS)
        
        canvas = Image.new('RGB', (target_w, target_h), (255, 255, 255))
        offset_x = (target_w - new_w) // 2
        offset_y = (target_h - new_h) // 2
        canvas.paste(resized_content, (offset_x, offset_y))
        
        out_buf = io.BytesIO()
        canvas.save(out_buf, format='WEBP', quality=88, method=4)
        return out_buf.getvalue()
    except Exception as e:
        print(f"[!] Error in smart_pad_product_image: {e}", file=sys.stderr)
        return img_bytes


def upgrade_trendyol_image_url(url: str, size: int = 1200) -> str:
    """Upgrades Trendyol CDN image URL to high resolution."""
    if not url:
        return ""
    # Replace /mnresize/400/-/ with /mnresize/1200/-/
    if '/mnresize/' in url:
        return re.sub(r'/mnresize/\d+/-/', f'/mnresize/{size}/-/', url)
    return url


def scrape_trendyol_store(
    store_url: str,
    output_menu_file: str = "pony_yatak_menu.json",
    output_products_file: str = "pony_yatak_products.json",
    download_and_optimize_images: bool = True,
    uploads_dir: str = "uploads/images",
    import_to_mongodb: bool = True,
    mongo_uri: str = "mongodb://localhost:27019/placefind_db",
    max_pages: Optional[int] = None
) -> Dict[str, Any]:
    """Scrapes a Trendyol merchant store and produces PlaceFind/Geato format."""
    
    session = requests.Session(impersonate="chrome124")
    seller_id = extract_seller_id(store_url)
    
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1"
    }

    print(f"[*] ========================================================")
    print(f"[*] Starting Trendyol Store Scraper")
    print(f"[*] Target Store: {store_url}")
    print(f"[*] Seller ID: {seller_id}")
    print(f"[*] ========================================================")

    # 1. Fetch Store Landing Page for metadata
    clean_store_url = store_url.split("?")[0]
    landing_url = f"{clean_store_url}?sst=0"
    
    store_name = f"Pony Yatak ({seller_id})"
    official_name = ""
    seller_score = 9.0
    reported_product_count = 0
    store_icon = ""
    store_banner = ""
    location = "Türkiye"
    delivery_time = ""
    response_time = ""
    activation_date = ""

    try:
        r_landing = session.get(landing_url, headers=headers, timeout=20)
        if r_landing.status_code == 200:
            html = r_landing.text
            
            # Extract header props
            idx_hdr = html.find('window["__ss-header__PROPS"]=')
            if idx_hdr != -1:
                jstr = html[idx_hdr + len('window["__ss-header__PROPS"]='):]
                hdr_data, _ = json.JSONDecoder().raw_decode(jstr)
                seller_obj = hdr_data.get('data', {}).get('store', {}).get('meta', {}).get('seller', {})
                header_obj = hdr_data.get('data', {}).get('store', {}).get('header', {})
                
                store_name = seller_obj.get('name') or store_name
                official_name = seller_obj.get('officialName', '')
                seller_score = seller_obj.get('score', seller_score)
                reported_product_count = seller_obj.get('productCount', 0)
                store_icon = header_obj.get('icon', '')
                store_banner = header_obj.get('image', '')

            # Extract seller profile metrics from __ss-home-page__PROPS
            idx_home = html.find('window["__ss-home-page__PROPS"]=')
            if idx_home != -1:
                jstr_h = html[idx_home + len('window["__ss-home-page__PROPS"]='):]
                home_data, _ = json.JSONDecoder().raw_decode(jstr_h)
                tabs = home_data.get('data', {}).get('store', {}).get('tabs', [])
                for tab in tabs:
                    if tab.get('type') == 'Profile':
                        for w in tab.get('widgets', []):
                            contents = w.get('contents', [])
                            for c in contents:
                                cid = c.get('id')
                                val = c.get('value', '')
                                if cid == 'location':
                                    location = val
                                elif cid == 'deliveryTime':
                                    delivery_time = val
                                elif cid == 'averageResponseTime':
                                    response_time = val
                                elif cid == 'activationDate':
                                    activation_date = val
    except Exception as e:
        print(f"[!] Warning while fetching store landing page: {e}", file=sys.stderr)

    print(f"[+] Found Store Name: {store_name}")
    if official_name:
        print(f"[+] Official Name: {official_name}")
    print(f"[+] Rating / Score: {seller_score}")
    print(f"[+] Location: {location} | Tenure: {activation_date} | Avg Shipping: {delivery_time}")
    print(f"[+] Total Products in Store Catalog: {reported_product_count}")

    # 2. Scrape All Products using Pagination Search Engine
    all_raw_products = []
    page = 1
    total_pages = 1
    total_items = 0

    while True:
        if max_pages and page > max_pages:
            print(f"[*] Reached max pages limit ({max_pages}). Stopping pagination.")
            break

        search_url = f"https://www.trendyol.com/sr?mid={seller_id}&pi={page}"
        print(f"[*] Fetching Page {page}... ({search_url})")
        
        try:
            r_page = session.get(search_url, headers=headers, timeout=20)
            if r_page.status_code != 200:
                print(f"[!] Page {page} returned status {r_page.status_code}. Stopping.")
                break

            idx_sr = r_page.text.find('window["__single-search-result__PROPS"]=')
            if idx_sr == -1:
                print(f"[!] Could not find single-search-result in page {page}.")
                break

            jstr = r_page.text[idx_sr + len('window["__single-search-result__PROPS"]='):]
            sr_data, _ = json.JSONDecoder().raw_decode(jstr)
            
            p_data = sr_data.get('data', {})
            products = p_data.get('products', [])
            total_items = p_data.get('total') or reported_product_count or total_items

            if not products:
                print(f"[*] No more products found on page {page}.")
                break

            all_raw_products.extend(products)
            print(f"[+] Page {page}: Extracted {len(products)} products (Cumulative: {len(all_raw_products)} / {total_items})")

            # Calculate total pages
            total_pages = (total_items + 35) // 36 if total_items > 0 else page
            
            if len(all_raw_products) >= total_items or page >= total_pages:
                print(f"[+] Reached end of catalog at page {page} of {total_pages}.")
                break

            page += 1
            time.sleep(0.4)

        except Exception as e:
            print(f"[!] Error fetching page {page}: {e}", file=sys.stderr)
            break

    print(f"\n[+] Total raw products collected: {len(all_raw_products)}")

    # 3. Process & Categorize Items
    categories_dict: Dict[str, List[Dict[str, Any]]] = {}
    flat_products: List[Dict[str, Any]] = []
    seen_ids = set()

    for p in all_raw_products:
        prod_id = str(p.get('id') or p.get('contentId'))
        if prod_id in seen_ids:
            continue
        seen_ids.add(prod_id)

        item_name = p.get('name', '').strip()
        brand = p.get('brand', '')
        
        # Category
        cat_obj = p.get('category')
        if isinstance(cat_obj, dict):
            cat_name = cat_obj.get('name', 'Diğer')
        elif isinstance(cat_obj, str) and cat_obj.strip():
            cat_name = cat_obj.strip()
        else:
            cat_name = 'Genel Ürünler'

        cat_name = cat_name.strip()

        # Price calculation
        price_obj = p.get('price', {})
        current_price = price_obj.get('current') or price_obj.get('discountedPrice') or price_obj.get('originalPrice') or 0.0
        original_price = price_obj.get('originalPrice') or current_price
        try:
            current_price = float(current_price)
            original_price = float(original_price)
        except Exception:
            current_price = 0.0
            original_price = 0.0

        # Images
        raw_images = p.get('images', [])
        primary_raw_image = raw_images[0] if raw_images else p.get('image', '')
        high_res_image = upgrade_trendyol_image_url(primary_raw_image, size=1200)

        # Rating and Reviews
        rating_obj = p.get('ratingScore', {})
        rating = rating_obj.get('averageRating')
        review_count = rating_obj.get('totalCount')
        
        # Social proof / Favorite count
        fav_count = ""
        for sp in p.get('socialProof', []):
            if sp.get('key') == 'favoriteCount':
                fav_count = sp.get('value', '')

        # Attributes
        attrs_list = []
        card_attrs = p.get('productCardAttributes', {}).get('attributes', [])
        for a in card_attrs:
            aname = a.get('attributeName')
            aval = a.get('attributeValue')
            if aname and aval:
                attrs_list.append(f"{aname}: {aval}")

        # Description construction
        desc_parts = []
        if brand:
            desc_parts.append(f"Marka: {brand}")
        if attrs_list:
            desc_parts.append(", ".join(attrs_list))
        if rating:
            desc_parts.append(f"Puan: {round(float(rating), 1)}/5 ({review_count} değerlendirme)")
        if fav_count:
            desc_parts.append(f"{fav_count} favori")
        
        free_cargo = p.get('freeCargo')
        if free_cargo:
            desc_parts.append("Kargo Bedava")

        description = " | ".join(desc_parts) if desc_parts else item_name

        p_url = p.get('url', '')
        if p_url and not p_url.startswith('http'):
            full_product_url = f"https://www.trendyol.com{p_url}"
        else:
            full_product_url = p_url

        item_id = create_id("item", f"{seller_id}_{prod_id}")

        menu_item = {
            "item_id": item_id,
            "sku": prod_id,
            "product_id": prod_id,
            "name": item_name,
            "brand": brand,
            "category": cat_name,
            "description": description,
            "price": current_price,
            "original_price": original_price,
            "currency": "TRY",
            "original_image_url": high_res_image,
            "webp_image_url": high_res_image,
            "is_available": not p.get('tagStockBar', {}).get('isSoldOut', False),
            "url": full_product_url,
            "rating": round(float(rating), 2) if rating else None,
            "review_count": review_count,
            "free_cargo": free_cargo
        }

        if cat_name not in categories_dict:
            categories_dict[cat_name] = []
        categories_dict[cat_name].append(menu_item)
        flat_products.append(menu_item)

    # 4. Optional Image Smart-Padding and WebP Optimization
    if download_and_optimize_images:
        os.makedirs(uploads_dir, exist_ok=True)
        print(f"\n[*] Processing and smart-padding {len(flat_products)} product images...")
        
        def process_single_item(item):
            img_url = item.get('original_image_url')
            if not img_url:
                return item
            try:
                res = session.get(img_url, timeout=15)
                if res.status_code == 200:
                    webp_data = smart_pad_product_image(res.content, target_size=(800, 600), safe_margin=0.08)
                    url_hash = hashlib.md5(img_url.encode('utf-8')).hexdigest()
                    filename = f"{item['item_id']}_{url_hash}.webp"
                    filepath = os.path.join(uploads_dir, filename)
                    with open(filepath, 'wb') as f_img:
                        f_img.write(webp_data)
                    clean_path = f"/{uploads_dir.strip('/')}/{filename}"
                    item['external_source_image_url'] = img_url
                    item['original_image_url'] = clean_path
                    item['webp_image_url'] = clean_path
            except Exception as err:
                print(f"[!] Image failed for {item.get('name')}: {err}")
            return item

        with ThreadPoolExecutor(max_workers=10) as executor:
            list(executor.map(process_single_item, flat_products))

        # Also download and optimize venue banner and icon to WebP
        venue_banner_clean = ""
        if store_banner:
            try:
                rb = session.get(store_banner, timeout=15)
                if rb.status_code == 200:
                    img = Image.open(io.BytesIO(rb.content)).convert('RGB')
                    out = io.BytesIO()
                    img.save(out, format='WEBP', quality=88)
                    b_filename = f"venue_trendyol_{seller_id}_banner.webp"
                    with open(os.path.join(uploads_dir, b_filename), 'wb') as fb:
                        fb.write(out.getvalue())
                    venue_banner_clean = f"/{uploads_dir.strip('/')}/{b_filename}"
            except Exception as err:
                print(f"[!] Venue banner download failed: {err}")

        venue_icon_clean = ""
        if store_icon:
            try:
                ri = session.get(store_icon, timeout=15)
                if ri.status_code == 200:
                    icon_data = smart_pad_product_image(ri.content, target_size=(400, 400), safe_margin=0.05)
                    i_filename = f"venue_trendyol_{seller_id}_icon.webp"
                    with open(os.path.join(uploads_dir, i_filename), 'wb') as fi:
                        fi.write(icon_data)
                    venue_icon_clean = f"/{uploads_dir.strip('/')}/{i_filename}"
            except Exception as err:
                print(f"[!] Venue icon download failed: {err}")

        # Automatically copy uploads to docker container if docker is running
        try:
            import subprocess
            subprocess.run(["docker", "cp", f"{uploads_dir}/.", "placefind_app:/app/uploads/images/"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["docker", "cp", f"{uploads_dir}/.", "placefind_worker:/app/uploads/images/"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass

        print("[+] Image optimization & smart padding completed (CDN cleaned and synced to uploads)!")
    else:
        venue_banner_clean = store_banner
        venue_icon_clean = store_icon

    # 5. Format Categories
    formatted_categories = []
    for cat_name, items in categories_dict.items():
        formatted_categories.append({
            "category_id": create_id("cat", cat_name),
            "name": cat_name,
            "item_count": len(items),
            "items": items
        })

    formatted_categories.sort(key=lambda c: len(c["items"]), reverse=True)
    venue_id = f"trendyol_{seller_id}"

    venue_photos = []
    if venue_banner_clean:
        venue_photos.append({
            "original_image_url": venue_banner_clean,
            "webp_image_url": venue_banner_clean,
            "width": 1200,
            "height": 400
        })
    if venue_icon_clean:
        venue_photos.append({
            "original_image_url": venue_icon_clean,
            "webp_image_url": venue_icon_clean,
            "width": 400,
            "height": 400
        })

    geato_menu_data = {
        "status": "success",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "count": 1,
        "venues": [
            {
                "id": venue_id,
                "name": store_name,
                "official_name": official_name,
                "primary_type": "furniture_store",
                "category": "Yatak ve Ev Tekstili",
                "rating": float(seller_score) if seller_score else None,
                "user_ratings_total": len(flat_products),
                "address": {
                    "formatted": f"{location}, Türkiye",
                    "city": location,
                    "country": "Türkiye"
                },
                "contacts": {
                    "website_url": store_url,
                    "phone_numbers": [],
                    "emails": []
                },
                "digital_presence": {
                    "has_website": True,
                    "has_qr_menu": True,
                    "qr_menu_url": store_url,
                    "supports_online_ordering": True,
                    "ordering_channels": [
                        {
                            "name": "Trendyol",
                            "url": store_url
                        }
                    ]
                },
                "photos": venue_photos,
                "menu": {
                    "currency": "TRY",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                    "source_url": store_url,
                    "extraction_method": "trendyol_storefront_scraper",
                    "total_category_count": len(formatted_categories),
                    "total_item_count": len(flat_products),
                    "categories": formatted_categories
                }
            }
        ]
    }

    # 6. Save JSON Files
    # Save to specified output path
    with open(output_menu_file, "w", encoding="utf-8") as f:
        json.dump(geato_menu_data, f, ensure_ascii=False, indent=2)
    print(f"\n[✓] Saved Geato/PlaceFind Menu format to: {output_menu_file}")

    with open(output_products_file, "w", encoding="utf-8") as f:
        json.dump(flat_products, f, ensure_ascii=False, indent=2)
    print(f"[✓] Saved Flat Products list to: {output_products_file}")

    # Also save inside 'menüler' folder for workspace consistency
    menuler_dir = "menüler"
    if os.path.exists(menuler_dir):
        menuler_menu_file = os.path.join(menuler_dir, os.path.basename(output_menu_file))
        menuler_products_file = os.path.join(menuler_dir, os.path.basename(output_products_file))
        with open(menuler_menu_file, "w", encoding="utf-8") as f:
            json.dump(geato_menu_data, f, ensure_ascii=False, indent=2)
        with open(menuler_products_file, "w", encoding="utf-8") as f:
            json.dump(flat_products, f, ensure_ascii=False, indent=2)
        print(f"[✓] Synced output copies to '{menuler_dir}/' directory.")

    # 7. PlaceFind SaaS MongoDB Integration
    if import_to_mongodb:
        try:
            import pymongo
            print(f"\n[*] Integrating with PlaceFind MongoDB ({mongo_uri})...")
            client = pymongo.MongoClient(mongo_uri, serverSelectionTimeoutMS=4000)
            db = client.get_database()
            venues_col = db["venues"]

            doc = {
                "google_place_id": venue_id,
                "name": store_name,
                "primary_type": "furniture_store",
                "rating": float(seller_score) if seller_score else None,
                "user_ratings_total": len(flat_products),
                "address": {
                    "formatted": f"{location}, Türkiye",
                    "city": location,
                    "country": "Türkiye"
                },
                "contacts": {
                    "website_url": store_url,
                    "phone_numbers": [],
                    "emails": []
                },
                "digital_presence": {
                    "has_website": True,
                    "has_qr_menu": True,
                    "qr_menu_url": store_url,
                    "supports_online_ordering": True,
                    "ordering_channels": [
                        {
                            "name": "Trendyol",
                            "url": store_url
                        }
                    ]
                },
                "data_source": "web_menu",
                "enrichment": {
                    "status": "completed",
                    "last_run_at": datetime.now(timezone.utc)
                },
                "photos": venue_photos,
                "menu": {
                    "currency": "TRY",
                    "updated_at": datetime.now(timezone.utc),
                    "source_url": store_url,
                    "extraction_method": "trendyol_storefront_scraper",
                    "pages_crawled": page,
                    "source_pages": [f"https://www.trendyol.com/sr?mid={seller_id}&pi={p}" for p in range(1, page + 1)],
                    "total_category_count": len(formatted_categories),
                    "total_item_count": len(flat_products),
                    "categories": formatted_categories
                },
                "updated_at": datetime.now(timezone.utc)
            }

            venues_col.update_one(
                {"google_place_id": venue_id},
                {"$set": doc, "$setOnInsert": {"created_at": datetime.now(timezone.utc)}},
                upsert=True
            )
            print(f"[✓] Successfully ingested '{store_name}' into PlaceFind SaaS database!")
            print(f"[✓] PlaceFind Dashboard live URL: http://localhost:3000")
            client.close()
        except Exception as err:
            print(f"[!] MongoDB integration skipped / error: {err}", file=sys.stderr)

    return geato_menu_data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Trendyol Storefront Menu & Product Scraper (PlaceFind SaaS)")
    parser.add_argument("url", nargs="?", default="https://www.trendyol.com/magaza/pony-yatak-m-109036?sst=0", help="Trendyol store URL")
    parser.add_argument("--output-menu", default="pony_yatak_menu.json", help="Menu JSON output file")
    parser.add_argument("--output-products", default="pony_yatak_products.json", help="Flat products JSON output file")
    parser.add_argument("--no-images", action="store_true", help="Skip downloading/optimizing images")
    parser.add_argument("--no-mongo", action="store_true", help="Skip inserting into PlaceFind MongoDB")
    parser.add_argument("--max-pages", type=int, default=None, help="Maximum pages to scrape")
    parser.add_argument("--uploads-dir", default="uploads/images", help="Uploads directory for WebP images")
    parser.add_argument("--mongo-uri", default="mongodb://localhost:27019/placefind_db", help="MongoDB URI")

    args = parser.parse_args()

    scrape_trendyol_store(
        store_url=args.url,
        output_menu_file=args.output_menu,
        output_products_file=args.output_products,
        download_and_optimize_images=not args.no_images,
        uploads_dir=args.uploads_dir,
        import_to_mongodb=not args.no_mongo,
        mongo_uri=args.mongo_uri,
        max_pages=args.max_pages
    )
