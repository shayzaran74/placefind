#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Unsplash Photo Fetcher & Scraper for PlaceFind
Official API integration with pagination, multithreaded downloads,
metadata extraction, WebP conversion, and safe-padding options.
"""

import os
import sys
import json
import argparse
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from typing import List, Dict, Any, Optional

import requests
from dotenv import load_dotenv

# Try importing PIL for image processing (optional)
try:
    from PIL import Image
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

# Load environment variables
ROOT_DIR = Path(__file__).resolve().parent
load_dotenv(ROOT_DIR / ".env")

DEFAULT_ACCESS_KEY = os.getenv("UNSPLASH_ACCESS_KEY", "")
API_SEARCH_URL = "https://api.unsplash.com/search/photos"


def parse_args():
    parser = argparse.ArgumentParser(
        description="Unsplash Photo Fetcher & Downloader for PlaceFind",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "-q", "--query",
        type=str,
        default="cookie",
        help="Search query for Unsplash (e.g. 'cookie', 'coffee', 'bakery')"
    )
    parser.add_argument(
        "-n", "--count",
        type=int,
        default=10,
        help="Number of photos to fetch/download (e.g. 5, 20, 50)"
    )
    parser.add_argument(
        "-o", "--output-dir",
        type=str,
        default=None,
        help="Directory to save downloaded photos (default: uploads/unsplash/<query>)"
    )
    parser.add_argument(
        "--quality",
        type=str,
        choices=["raw", "full", "regular", "small", "thumb"],
        default="regular",
        help="Image resolution quality"
    )
    parser.add_argument(
        "--orientation",
        type=str,
        choices=["landscape", "portrait", "squarish", "all"],
        default="all",
        help="Filter by photo orientation"
    )
    parser.add_argument(
        "--webp",
        action="store_true",
        help="Convert downloaded images to WebP format"
    )
    parser.add_argument(
        "--json-only",
        action="store_true",
        help="Only display/save JSON metadata without downloading image files"
    )
    parser.add_argument(
        "--key",
        type=str,
        default=None,
        help="Override Unsplash API Access Key"
    )
    parser.add_argument(
        "-w", "--workers",
        type=int,
        default=4,
        help="Parallel download threads"
    )
    return parser.parse_args()


def fetch_unsplash_photos(
    access_key: str,
    query: str,
    total_count: int,
    orientation: str = "all",
) -> List[Dict[str, Any]]:
    """
    Fetches photos from Unsplash API handling multi-page pagination.
    """
    photos = []
    page = 1
    per_page = min(30, total_count)

    headers = {
        "Authorization": f"Client-ID {access_key}",
        "Accept-Version": "v1"
    }

    print(f"\n🔍 Unsplash araması yapılıyor: '{query}' (İstenen: {total_count} adet)...")

    while len(photos) < total_count:
        params = {
            "query": query,
            "page": page,
            "per_page": min(30, total_count - len(photos))
        }
        if orientation != "all":
            params["orientation"] = orientation

        try:
            resp = requests.get(API_SEARCH_URL, headers=headers, params=params, timeout=15)
        except Exception as e:
            print(f"❌ Ağ hatası: {e}", file=sys.stderr)
            break

        # Rate limit headers inspection
        remaining = resp.headers.get("X-Ratelimit-Remaining")
        if remaining:
            print(f"ℹ️  Kalan saatlik API kotası: {remaining}")

        if resp.status_code == 401 or resp.status_code == 403:
            print(f"❌ Yetkilendirme hatası (HTTP {resp.status_code}): Access Key geçersiz veya kota aşılmış olabilir.", file=sys.stderr)
            print(f"Detay: {resp.text}", file=sys.stderr)
            break
        elif resp.status_code != 200:
            print(f"❌ API Hatası (HTTP {resp.status_code}): {resp.text}", file=sys.stderr)
            break

        data = resp.json()
        results = data.get("results", [])
        if not results:
            print("⚠️  Daha fazla fotoğraf bulunamadı.")
            break

        # Sadece %100 Free olanları filtrele (sponsorlu reklam ve Unsplash+ hariç)
        free_results = [
            item for item in results
            if not item.get("sponsorship") and not item.get("premium") and not item.get("plus")
        ]

        photos.extend(free_results)
        total_available = data.get("total", 0)
        print(f"  Sayfa {page}: +{len(free_results)} ücretsiz fotoğraf alındı (Toplam arama sonucu: {total_available})")

        if len(photos) >= total_count or len(photos) >= total_available:
            break

        page += 1

    return photos[:total_count]


def download_single_photo(
    photo: Dict[str, Any],
    output_dir: Path,
    quality: str,
    convert_to_webp: bool
) -> Optional[Dict[str, Any]]:
    """
    Downloads an individual photo, optionally converts to WebP, and returns metadata.
    """
    photo_id = photo.get("id", "photo")
    image_url = photo.get("urls", {}).get(quality) or photo.get("urls", {}).get("regular")

    if not image_url:
        return None

    ext = "jpg"
    final_ext = "webp" if convert_to_webp and HAS_PIL else ext
    filename = f"{photo_id}.{final_ext}"
    target_path = output_dir / filename

    try:
        r = requests.get(image_url, timeout=25)
        r.raise_for_status()

        if convert_to_webp and HAS_PIL:
            # Load into PIL and save as WebP
            from io import BytesIO
            img = Image.open(BytesIO(r.content))
            img.save(target_path, "WEBP", quality=85)
        else:
            with open(target_path, "wb") as f:
                f.write(r.content)

        photographer = photo.get("user", {}).get("name", "Bilinmiyor")
        print(f"  ✅ İndirildi: {filename} (Fotoğrafçı: {photographer})")

        return {
            "id": photo_id,
            "filename": filename,
            "local_path": str(target_path.relative_to(ROOT_DIR) if target_path.is_relative_to(ROOT_DIR) else target_path),
            "alt_description": photo.get("alt_description"),
            "description": photo.get("description"),
            "width": photo.get("width"),
            "height": photo.get("height"),
            "photographer": photographer,
            "photographer_profile": photo.get("user", {}).get("links", {}).get("html"),
            "unsplash_link": photo.get("links", {}).get("html"),
            "download_url": image_url
        }

    except Exception as e:
        print(f"  ❌ İndirme hatası ({photo_id}): {e}", file=sys.stderr)
        return None


def main():
    args = parse_args()
    access_key = args.key or DEFAULT_ACCESS_KEY

    if not access_key or access_key.startswith("YOUR_"):
        print("❌ Hata: Geçerli bir Unsplash Access Key bulunamadı!", file=sys.stderr)
        print("Lütfen --key parametresi verin veya .env dosyasına UNSPLASH_ACCESS_KEY ekleyin.", file=sys.stderr)
        sys.exit(1)

    # Determine output folder
    if args.output_dir:
        output_dir = Path(args.output_dir)
    else:
        # Default into uploads/unsplash/<clean_query>
        clean_query = "".join(c if c.isalnum() or c in "-_" else "_" for c in args.query.lower())
        output_dir = ROOT_DIR / "uploads" / "unsplash" / clean_query

    output_dir.mkdir(parents=True, exist_ok=True)

    # 1. Fetch photo data from Unsplash API
    photos = fetch_unsplash_photos(
        access_key=access_key,
        query=args.query,
        total_count=args.count,
        orientation=args.orientation
    )

    if not photos:
        print("⚠️  Hiçbir görsel çekilemedi.")
        sys.exit(0)

    print(f"\n📦 Toplam {len(photos)} görsel bulundu.")

    # If user only wanted metadata without downloading binary images
    if args.json_only:
        meta_file = output_dir / f"{args.query}_metadata.json"
        with open(meta_file, "w", encoding="utf-8") as f:
            json.dump(photos, f, ensure_ascii=False, indent=2)
        print(f"📄 JSON metadata kaydedildi: {meta_file}")
        sys.exit(0)

    # 2. Download photos in parallel
    print(f"🚀 Fotoğraflar indiriliyor (Hedef: {output_dir})...\n")
    downloaded_metadata = []

    with ThreadPoolExecutor(max_workers=args.workers) as executor:
        futures = [
            executor.submit(download_single_photo, p, output_dir, args.quality, args.webp)
            for p in photos
        ]
        for future in futures:
            res = future.result()
            if res:
                downloaded_metadata.append(res)

    # 3. Save index metadata
    meta_file = output_dir / "metadata.json"
    with open(meta_file, "w", encoding="utf-8") as f:
        json.dump({
            "query": args.query,
            "total_downloaded": len(downloaded_metadata),
            "output_dir": str(output_dir),
            "photos": downloaded_metadata
        }, f, ensure_ascii=False, indent=2)

    print(f"\n🎉 İşlem tamamlandı!")
    print(f"📂 Kaydedilen Klasör: {output_dir}")
    print(f"📊 İndirilen Fotoğraf Sayısı: {len(downloaded_metadata)}/{len(photos)}")
    print(f"📝 Metadata Dosyası: {meta_file}\n")


if __name__ == "__main__":
    main()
