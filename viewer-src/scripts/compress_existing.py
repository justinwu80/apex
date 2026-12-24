#!/usr/bin/env python3
"""Compresses existing race JSON telemetry files under public/data/races/ to gzip format.

Updates public/data/races.json to use the relative and compressed .json.gz file paths,
and deletes the original uncompressed JSON files to free up disk space.
"""

import gzip
import json
from pathlib import Path

RACES_DIR = Path("public/data/races")
RACES_MANIFEST = Path("public/data/races.json")

def main():
    if not RACES_DIR.exists():
        print(f"Races directory {RACES_DIR} does not exist. No files to compress.")
        return

    print("Searching for uncompressed JSON files...")
    json_files = list(RACES_DIR.glob("*.json"))
    if not json_files:
        print("No uncompressed JSON files found under public/data/races/.")
    else:
        print(f"Found {len(json_files)} uncompressed JSON files. Compressing...")

        for idx, json_file in enumerate(json_files, 1):
            gz_file = json_file.with_suffix(".json.gz")
            print(f"[{idx}/{len(json_files)}] Compressing {json_file.name} -> {gz_file.name} ...")
            
            try:
                # Load JSON
                data = json.loads(json_file.read_text(encoding="utf-8"))
                
                # Write Gzip
                with gzip.open(gz_file, "wt", encoding="utf-8") as f:
                    json.dump(data, f, separators=(",", ":"))
                
                # Delete original
                json_file.unlink()
            except Exception as e:
                print(f"  [error] Failed to compress {json_file.name}: {e}")

    # Now update races.json to make paths relative and point to .json.gz
    if RACES_MANIFEST.exists():
        print("\nUpdating races.json manifest...")
        try:
            manifest_data = json.loads(RACES_MANIFEST.read_text(encoding="utf-8"))
            races = manifest_data.get("races", [])
            
            updated_count = 0
            for race in races:
                url = race.get("url", "")
                if url:
                    # Clean up leading slash and make relative
                    new_url = url.lstrip("/")
                    # If it pointed to a .json telemetry, change to .json.gz
                    if new_url.startswith("data/races/") and new_url.endswith(".json"):
                        new_url = new_url + ".gz"
                    
                    if new_url != url:
                        race["url"] = new_url
                        updated_count += 1
            
            if updated_count > 0:
                RACES_MANIFEST.write_text(
                    json.dumps({"races": races}, indent=2, ensure_ascii=False),
                    encoding="utf-8"
                )
                print(f"Updated {updated_count} entries in races.json.")
            else:
                print("No manifest updates required (already up to date).")
        except Exception as e:
            print(f"[error] Failed to update races.json: {e}")

    print("\nCompression complete!")

if __name__ == "__main__":
    main()
