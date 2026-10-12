#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
GEA Multi-Tenant Media & Menu Organizer
Organizes flat, messy upload pools (/opt/gea/uploads, /opt/gea/uploads/menu)
into clean, isolated multi-tenant directories:
  /opt/gea/uploads/tenants/<tenant_slug>/
    ├── menu.json
    ├── products.json (optional)
    └── images/
        ├── banner.webp
        ├── icon.webp
        ├── item_*.webp
        └── ...
"""

import os
import sys
import json
import re
import shutil
import argparse
from pathlib import Path
from urllib.parse import urlparse, unquote
from typing import Dict, List, Set, Any, Optional

try:
    from PIL import Image
    HAS_PIL = True
except ImportError:
    HAS_PIL = False


def clean_slug(name: str) -> str:
    """Generates a clean filesystem slug from filename or venue name."""
    name = name.lower()
    name = re.sub(r'_(sanitized|menu_only|menu|clean|live|geato_full|part\d+|products)', '', name)
    name = re.sub(r'[^a-z0-9_]+', '_', name)
    return name.strip('_')


def extract_filename_from_url(url: str) -> Optional[str]:
    """Extracts raw filename from a local or remote URL."""
    if not url or not isinstance(url, str):
        return None
    # Strip URL params and fragments
    parsed = urlparse(url)
    path = parsed.path if parsed.path else url
    path = unquote(path)
    filename = os.path.basename(path.rstrip('/'))
    return filename if filename else None


def convert_to_webp(src_path: Path, dest_path: Path) -> bool:
    """Converts image to WebP format if PIL is available."""
    if not HAS_PIL:
        shutil.copy2(src_path, dest_path)
        return True
    try:
        with Image.open(src_path) as img:
            rgb_img = img.convert("RGB")
            rgb_img.save(dest_path, "WEBP", quality=88, method=4)
        return True
    except Exception as e:
        print(f"    [!] Error converting {src_path.name} to WebP: {e}", file=sys.stderr)
        shutil.copy2(src_path, dest_path)
        return False


def find_source_file(filename: str, search_dirs: List[Path]) -> Optional[Path]:
    """Searches for a filename across given search directories."""
    # 1. Exact match
    for sdir in search_dirs:
        candidate = sdir / filename
        if candidate.is_file():
            return candidate

    # 2. Try with .webp extension if source was .jpg / .png
    stem = Path(filename).stem
    for sdir in search_dirs:
        for ext in [".webp", ".jpg", ".jpeg", ".png"]:
            candidate = sdir / f"{stem}{ext}"
            if candidate.is_file():
                return candidate

    return None


def organize_tenant(
    tenant_slug: str,
    json_path: Path,
    target_tenants_dir: Path,
    search_dirs: List[Path],
    move_files: bool = False,
    dry_run: bool = False
) -> Dict[str, Any]:
    """Organizes a single tenant's JSON and referenced images."""
    print(f"\n========================================================")
    print(f"[*] Processing Tenant: {tenant_slug.upper()}")
    print(f"[*] Source JSON: {json_path}")
    print(f"========================================================")

    with open(json_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    tenant_dir = target_tenants_dir / tenant_slug
    images_dir = tenant_dir / "images"

    if not dry_run:
        images_dir.mkdir(parents=True, exist_ok=True)

    # Collect all image references from JSON
    # Dict[original_url, clean_new_path]
    url_replacements: Dict[str, str] = {}
    found_count = 0
    missing_count = 0
    converted_count = 0

    def process_image_url(url: str) -> Optional[str]:
        nonlocal found_count, missing_count, converted_count
        if not url or not isinstance(url, str):
            return None
        
        # Already processed to clean tenant path
        if f"/uploads/tenants/{tenant_slug}/images/" in url:
            return url

        # Check if already cached in current run
        if url in url_replacements:
            return url_replacements[url]

        fn = extract_filename_from_url(url)
        if not fn:
            return None

        src_file = find_source_file(fn, search_dirs)
        if not src_file:
            missing_count += 1
            # print(f"  [-] Missing file for URL: {url} (searched for '{fn}')")
            return None

        # Destination filename (always .webp)
        dest_filename = f"{src_file.stem}.webp"
        dest_path = images_dir / dest_filename
        clean_new_url = f"/uploads/tenants/{tenant_slug}/images/{dest_filename}"

        if not dry_run:
            if not dest_path.exists():
                if src_file.suffix.lower() == ".webp":
                    if move_files:
                        shutil.move(src_file, dest_path)
                    else:
                        shutil.copy2(src_file, dest_path)
                else:
                    # Convert JPG/PNG to WebP
                    convert_to_webp(src_file, dest_path)
                    converted_count += 1
                    if move_files and src_file.exists():
                        src_file.unlink()

        found_count += 1
        url_replacements[url] = clean_new_url
        return clean_new_url

    # Recursive walker to update image URLs in data structure
    def walk_and_update(obj: Any):
        if isinstance(obj, dict):
            for k, v in list(obj.items()):
                if k in ["original_image_url", "webp_image_url", "image", "imageUrl", "logoUrl"] and isinstance(v, str):
                    new_url = process_image_url(v)
                    if new_url:
                        obj[k] = new_url
                else:
                    walk_and_update(v)
        elif isinstance(obj, list):
            for item in obj:
                walk_and_update(item)

    walk_and_update(data)

    # Save reorganized JSON inside tenant dir
    if "product" in json_path.stem.lower():
        target_json_path = tenant_dir / "products.json"
    else:
        target_json_path = tenant_dir / "menu.json"

    if not dry_run:
        with open(target_json_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        print(f"[✓] Saved isolated tenant file to: {target_json_path}")

    print(f"[+] Summary for {tenant_slug}:")
    print(f"    - Found & Organized Images: {found_count}")
    print(f"    - Converted to WebP:        {converted_count}")
    print(f"    - Missing References:       {missing_count}")

    return {
        "tenant": tenant_slug,
        "found": found_count,
        "converted": converted_count,
        "missing": missing_count,
        "target_dir": str(tenant_dir)
    }


def main():
    parser = argparse.ArgumentParser(description="GEA Multi-Tenant Media & Menu Organizer")
    parser.add_argument("--uploads-dir", default="/opt/gea/uploads", help="Base GEA uploads directory")
    parser.add_argument("--placefind-dir", default="/opt/placefind", help="Placefind directory (fallback for pony_yatak)")
    parser.add_argument("--move", action="store_true", help="Move files instead of copying")
    parser.add_argument("--dry-run", action="store_true", help="Preview reorganization without modifying disk")

    args = parser.parse_args()

    uploads_dir = Path(args.uploads_dir)
    if not uploads_dir.exists():
        # Fallback to local workspace if testing locally
        uploads_dir = Path("./uploads")
        if not uploads_dir.exists():
            print(f"[!] Uploads directory not found: {args.uploads_dir}")
            sys.exit(1)

    print(f"[*] Base Uploads Directory: {uploads_dir.resolve()}")
    target_tenants_dir = uploads_dir / "tenants"

    # Search paths where images might be located
    search_dirs = [
        uploads_dir,
        uploads_dir / "menu",
        uploads_dir / "images",
        Path(args.placefind_dir) / "uploads" / "images",
        Path(args.placefind_dir) / "gea" / "uploads" / "images",
        Path("./uploads/images"),
        Path("./gea/uploads/images")
    ]
    search_dirs = [d for d in search_dirs if d.exists()]

    print(f"[*] Active Image Search Directories:")
    for d in search_dirs:
        print(f"    - {d.resolve()}")

    # Find all menu JSON files
    json_candidates: Dict[str, Path] = {}
    
    # 1. Search in uploads_dir
    for f in uploads_dir.glob("*.json"):
        slug = clean_slug(f.stem)
        # Prioritize sanitized over menu_only
        if slug not in json_candidates or "sanitized" in f.name:
            json_candidates[slug] = f

    # 2. Search in placefind / gea for pony_yatak
    for pdir in [Path(args.placefind_dir), Path(args.placefind_dir) / "gea", Path(".")]:
        if pdir.exists():
            for f in pdir.glob("*pony_yatak*.json"):
                if "menu" in f.name:
                    json_candidates["pony_yatak"] = f
                    break

    print(f"\n[*] Identified {len(json_candidates)} Tenants to Organize:")
    for slug, jpath in json_candidates.items():
        print(f"    - {slug.ljust(25)} -> {jpath.name}")

    if not json_candidates:
        print("[!] No tenant JSON files found.")
        sys.exit(0)

    # Process each tenant
    results = []
    for slug, jpath in json_candidates.items():
        res = organize_tenant(
            tenant_slug=slug,
            json_path=jpath,
            target_tenants_dir=target_tenants_dir,
            search_dirs=search_dirs,
            move_files=args.move,
            dry_run=args.dry_run
        )
        results.append(res)

    print("\n========================================================")
    print("           ORGANIZATION COMPLETE SUMMARY                ")
    print("========================================================")
    for r in results:
        status_icon = "✓" if r["missing"] == 0 else "!"
        print(f"[{status_icon}] {r['tenant'].ljust(22)}: {r['found']} images organized | {r['converted']} converted | {r['missing']} missing")
    print(f"\n[✓] All tenants isolated inside: {target_tenants_dir.resolve()}")


if __name__ == "__main__":
    main()
