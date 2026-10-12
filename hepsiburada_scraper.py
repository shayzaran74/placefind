#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Hepsiburada Storefront Menu & Product Scraper (with Smart Image Padding & Optimization)
Bypasses anti-bot protection using curl_cffi Chrome impersonation.
Auto-pads product photos to 4:3 / safe margins so they never get cropped in menu UI cards.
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
    h = hashlib.md5(text.encode('utf-8')).hexdigest()[:8]
    return f"{prefix}_{h}"


def extract_state_from_html(html: str) -> Dict[str, Any]:
    """Extracts MORIA.PRODUCTLIST STATE JSON from Hepsiburada HTML."""
    match = re.search(r'MORIA\.PRODUCTLIST\s*=\s*Object\.assign\([^,]+,\s*({.+?})\s*\);', html, re.DOTALL)
    if not match:
        return {}
    snippet = match.group(1)
    st_idx = snippet.find("'STATE':")
    if st_idx == -1:
        return {}
    json_str = snippet[st_idx + len("'STATE':"):].strip()
    try:
        obj, _ = json.JSONDecoder().raw_decode(json_str)
        return obj.get('data', {})
    except Exception as e:
        print(f"[!] Error decoding STATE JSON: {e}", file=sys.stderr)
        return {}


def extract_merchant_info(html: str) -> Dict[str, Any]:
    """Extracts merchant info from MCONTENT.MERCHANTINFO."""
    match = re.search(r'MCONTENT\.MERCHANTINFO\s*=\s*Object\.assign\([^,]+,\s*({.+?})\s*\);', html, re.DOTALL)
    if not match:
        return {}
    snippet = match.group(1)
    st_idx = snippet.find("'STATE':")
    if st_idx == -1:
        return {}
    json_str = snippet[st_idx + len("'STATE':"):].strip()
    try:
        obj, _ = json.JSONDecoder().raw_decode(json_str)
        return obj.get('data', {})
    except Exception as e:
        return {}


def smart_pad_product_image(
    img_bytes: bytes, 
    target_size=(800, 600), 
    safe_margin=0.08
) -> bytes:
    """
    Auto-detects the product bounding box against white background,
    and places it centered on a target_size canvas with safe margins so it
    never gets cropped when displayed inside rectangular or square UI cards.
    """
    try:
        img = Image.open(io.BytesIO(img_bytes)).convert('RGB')
        arr = np.array(img)
        
        # Detect non-white area (anything that is not pure/near-pure white background)
        non_white = np.where((arr[:, :, 0] < 248) | (arr[:, :, 1] < 248) | (arr[:, :, 2] < 248))
        
        if len(non_white[0]) > 0 and len(non_white[1]) > 0:
            min_y, max_y = non_white[0].min(), non_white[0].max()
            min_x, max_x = non_white[1].min(), non_white[1].max()
            
            # Add small padding to tight crop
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
        
        # Scale to fit inside safe zone while preserving aspect ratio
        scale = min(max_content_w / cropped.width, max_content_h / cropped.height)
        new_w = max(1, int(cropped.width * scale))
        new_h = max(1, int(cropped.height * scale))
        
        resized_content = cropped.resize((new_w, new_h), Image.Resampling.LANCZOS)
        
        # Create pure white background canvas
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


def scrape_hepsiburada_store(
    store_url_or_slug: str,
    output_menu_file: str = "matruska_kirtasiye_menu.json",
    output_products_file: str = "matruska_kirtasiye_products.json",
    download_and_optimize_images: bool = True,
    uploads_dir: str = "uploads/images"
):
    """Scrapes all products from a Hepsiburada merchant store and formats as Geato menu."""
    if "hepsiburada.com" in store_url_or_slug:
        base_store_url = store_url_or_slug.split("?")[0]
    else:
        slug = store_url_or_slug.strip().strip("/")
        base_store_url = f"https://www.hepsiburada.com/magaza/{slug}"

    session = requests.Session(impersonate="chrome124")
    
    print(f"[*] Starting scraper for: {base_store_url}")
    
    first_page_url = f"{base_store_url}?tab=allproducts&sayfa=1"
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

    try:
        r = session.get(first_page_url, headers=headers, timeout=20)
    except Exception as e:
        print(f"[!] Error fetching page 1: {e}", file=sys.stderr)
        return None

    if r.status_code != 200:
        print(f"[!] Failed to fetch store page. HTTP {r.status_code}", file=sys.stderr)
        return None

    merchant_data = extract_merchant_info(r.text)
    merchant_detail = merchant_data.get('merchantDetail', {})
    store_name = merchant_detail.get('displayedName') or "Matruşka Kırtasiye"
    merchant_id = merchant_data.get('merchantId') or "merchant_hepsiburada"

    state_data = extract_state_from_html(r.text)
    if not state_data:
        print("[!] Could not parse product state from page 1.", file=sys.stderr)
        return None

    total_products_count = state_data.get('totalProductCount', 0)
    last_page = state_data.get('lastPage', 1)
    
    print(f"[+] Found Store: {store_name}")
    print(f"[+] Total Products in store: {total_products_count}, Total Pages: {last_page}")

    all_raw_products = []
    page_1_products = state_data.get('products', [])
    all_raw_products.extend(page_1_products)
    print(f"[+] Page 1: Extracted {len(page_1_products)} products.")

    for page in range(2, last_page + 1):
        page_url = f"{base_store_url}?tab=allproducts&sayfa={page}"
        print(f"[*] Fetching Page {page}/{last_page}...")
        time.sleep(0.5)
        try:
            r_page = session.get(page_url, headers=headers, timeout=20)
            if r_page.status_code == 200:
                p_state = extract_state_from_html(r_page.text)
                products = p_state.get('products', [])
                all_raw_products.extend(products)
                print(f"[+] Page {page}: Extracted {len(products)} products.")
            else:
                print(f"[!] Page {page} returned status {r_page.status_code}")
        except Exception as e:
            print(f"[!] Error fetching page {page}: {e}")

    print(f"\n[+] Total raw products collected: {len(all_raw_products)}")

    # Process items
    categories_dict: Dict[str, List[Dict[str, Any]]] = {}
    flat_products: List[Dict[str, Any]] = []

    for p in all_raw_products:
        main_cat_obj = p.get('mainCategory')
        if isinstance(main_cat_obj, dict):
            cat_name = main_cat_obj.get('name', 'Diğer')
        elif isinstance(main_cat_obj, str) and main_cat_obj.strip():
            cat_name = main_cat_obj.strip()
        else:
            def_obj = p.get('definition')
            if isinstance(def_obj, dict):
                cat_name = def_obj.get('name', 'Diğer')
            elif isinstance(def_obj, str) and def_obj.strip():
                cat_name = def_obj.strip()
            else:
                cat_name = 'Genel Ürünler'

        cat_name = cat_name.strip()
        if cat_name.lower() == 'sırt çantası':
            cat_name = 'Sırt Çantası'

        variants = p.get('variantList', [])
        default_variant = None
        for v in variants:
            if v.get('isDefault'):
                default_variant = v
                break
        if not default_variant and variants:
            default_variant = variants[0]

        if not default_variant:
            continue

        item_name = default_variant.get('name') or p.get('brand', '') + ' Ürün'
        sku = default_variant.get('sku') or p.get('productId')
        product_id = p.get('productId')
        brand = p.get('brand', '')

        price_info = default_variant.get('listing', {}).get('priceInfo', {})
        price = price_info.get('price') or price_info.get('originalPrice') or 0.0
        try:
            price = float(price)
        except Exception:
            price = 0.0

        images_list = default_variant.get('images', [])
        original_img = ""
        if images_list:
            raw_link = images_list[0].get('link', '')
            original_img = raw_link.replace('{size}', '800')

        v_url = default_variant.get('url', '')
        if v_url and not v_url.startswith('http'):
            full_url = f"https://www.hepsiburada.com{v_url}"
        else:
            full_url = v_url

        props = default_variant.get('properties', {})
        prop_str_list = [f"{k}: {v.get('displayValue', v.get('value'))}" for k, v in props.items() if isinstance(v, dict)]
        rating = p.get('customerReviewRating')
        review_count = p.get('customerReviewCount')

        desc_parts = []
        if brand:
            desc_parts.append(f"Marka: {brand}")
        if prop_str_list:
            desc_parts.append(", ".join(prop_str_list))
        if rating:
            desc_parts.append(f"Değerlendirme: {rating}/5 ({review_count} yorum)")
        
        description = " | ".join(desc_parts) if desc_parts else item_name
        item_id = create_id("item", sku or item_name)

        menu_item = {
            "item_id": item_id,
            "sku": sku,
            "product_id": product_id,
            "name": item_name,
            "brand": brand,
            "description": description,
            "price": price,
            "currency": "TRY",
            "original_image_url": original_img,
            "webp_image_url": original_img,
            "is_available": default_variant.get('procurable', True),
            "url": full_url
        }

        if cat_name not in categories_dict:
            categories_dict[cat_name] = []
        categories_dict[cat_name].append(menu_item)
        flat_products.append(menu_item)

    # Download and smart-pad images if requested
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
                    item['webp_image_url'] = f"/{uploads_dir.strip('/')}/{filename}"
            except Exception as err:
                print(f"[!] Image failed for {item.get('name')}: {err}")
            return item

        with ThreadPoolExecutor(max_workers=8) as executor:
            list(executor.map(process_single_item, flat_products))
        print("[+] Image optimization & smart padding completed!")

    # Format Categories
    formatted_categories = []
    for cat_name, items in categories_dict.items():
        formatted_categories.append({
            "category_id": create_id("cat", cat_name),
            "name": cat_name,
            "item_count": len(items),
            "items": items
        })

    formatted_categories.sort(key=lambda c: c["name"])
    venue_id = f"venue_{merchant_id[:12]}" if merchant_id else "venue_matruska_kirtasiye"
    
    geato_menu_data = {
        "status": "success",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "count": 1,
        "venues": [
            {
                "id": venue_id,
                "name": store_name,
                "primary_type": "stationery_store",
                "category": "Kırtasiye ve Okul Malzemeleri",
                "digital_presence": {
                    "website": base_store_url
                },
                "menu": {
                    "currency": "TRY",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                    "source_url": first_page_url,
                    "extraction_method": "hepsiburada_storefront_scraper",
                    "total_category_count": len(formatted_categories),
                    "total_item_count": len(flat_products),
                    "categories": formatted_categories
                }
            }
        ]
    }

    with open(output_menu_file, "w", encoding="utf-8") as f:
        json.dump(geato_menu_data, f, ensure_ascii=False, indent=2)
    print(f"[✓] Saved Geato Menu format to: {output_menu_file}")

    with open(output_products_file, "w", encoding="utf-8") as f:
        json.dump(flat_products, f, ensure_ascii=False, indent=2)
    print(f"[✓] Saved Flat Products list to: {output_products_file}")

    return geato_menu_data


if __name__ == "__main__":
    target_url = "https://www.hepsiburada.com/magaza/matruska-kirtasiye?tab=allproducts"
    if len(sys.argv) > 1:
        target_url = sys.argv[1]
    scrape_hepsiburada_store(target_url)
