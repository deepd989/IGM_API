#!/usr/bin/env python3
"""End-to-end check of the jewellery try-on flow.

Runs: /health -> /uploadDp -> /generateImageByUrl -> /deleteUserImages
using a throwaway userId, and prints where it breaks. With --upload it calls
/generateImageByUpload instead: the script fetches the jewellery image itself
and sends the bytes, so the server never downloads anything.

Usage:
    pip install requests
    python scripts/test_tryon.py                 # default sample photo, prod API
    python scripts/test_tryon.py face.jpg
    python scripts/test_tryon.py face.jpg --url http://localhost:3000 --type necklace --jewel https://...
    python scripts/test_tryon.py --upload --jewel earring.jpg
"""
import argparse
import json
import sys
import time

import requests

DEFAULT_URL = "https://igm-api-4npg.onrender.com"
DEFAULT_FACE = "https://www.experapps.xyz/media/catalog/product/1/2/1200x1200px_21_ai_model_.jpg"
DEFAULT_JEWEL = "https://www.experapps.xyz/media/catalog/product/1/2/1200x1200px_1174_y-_viwe1.jpg"

HINTS = {
    "Payment Required": "Gemini credits depleted - top up billing in AI Studio.",
    "has not been used in project": "Gemini API not enabled in the key's Google Cloud project - enable it via the link above.",
    "API key":"GEMINI_API_KEY missing/invalid on the server.",
    "429": "Gemini rate limit / quota hit.",
    "reading 'inlineData'": "Gemini returned no image (likely safety block on the photo).",
    "User profile picture not found": "Uploaded photo is gone - server disk is ephemeral or request hit another instance.",
    "JSON": "jewelleryUrls is not valid JSON.",
    "Request failed with status code": "Server could not download the jewellery image URL.",
}


def step(name, resp):
    ok = resp.ok
    print(f"[{'OK' if ok else 'FAIL'}] {name}: {resp.status_code} ({resp.elapsed.total_seconds():.1f}s)")
    if not ok:
        body = resp.text
        print(f"       {body[:500]}")
        for needle, hint in HINTS.items():
            if needle in body:
                print(f"  hint: {hint}")
                break
    return ok


def load_image(src):
    """Bytes of an image given as a file path or an http(s) URL."""
    if src.startswith(("http://", "https://")):
        r = requests.get(src, headers={"User-Agent": "Mozilla/5.0"}, timeout=60)
        r.raise_for_status()
        return r.content
    with open(src, "rb") as f:
        return f.read()


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("face", nargs="?", default=DEFAULT_FACE, help="photo of a person: file path or URL (default: sample AI model photo)")
    p.add_argument("--url", default=DEFAULT_URL, help="API base URL")
    p.add_argument("--type", default="earring", help="earring|necklace|pendant|ring|bracelet|bangle")
    p.add_argument("--jewel", default=DEFAULT_JEWEL, help="jewellery image: URL, or file path with --upload")
    p.add_argument("--upload", action="store_true",
                   help="test /generateImageByUpload (send the jewellery image bytes) instead of /generateImageByUrl")
    p.add_argument("--out", default="tryon_result.png", help="where to save the generated image")
    p.add_argument("--keep", action="store_true", help="don't delete the test images afterwards")
    args = p.parse_args()

    base = args.url.rstrip("/")
    stamp = int(time.time())
    user_id = f"tryon_test_{stamp}"
    product_id = f"probe_{stamp}"  # unique so the server's disk cache never short-circuits Gemini

    # Render free instances can take ~1 min to wake up.
    if not step("health", requests.get(f"{base}/health", timeout=120)):
        sys.exit(1)

    face_bytes = load_image(args.face)
    r = requests.post(f"{base}/uploadDp", data={"userId": user_id},
                      files={"userFace": ("face.jpg", face_bytes, "image/jpeg")}, timeout=60)
    if not step("uploadDp", r):
        sys.exit(1)

    fields = {"userId": user_id, "productId": product_id}
    if args.upload:
        endpoint = "generateImageByUpload"
        files = {args.type: (args.jewel.rsplit("/", 1)[-1], load_image(args.jewel), "image/jpeg")}
        r = requests.post(f"{base}/{endpoint}", data=fields, files=files, timeout=300)
    else:
        endpoint = "generateImageByUrl"
        fields["jewelleryUrls"] = json.dumps({args.type: args.jewel})
        # (None, value) sends plain multipart fields - the route uses multer's upload.none()
        r = requests.post(f"{base}/{endpoint}", timeout=300,
                          files={k: (None, v) for k, v in fields.items()})
    passed = step(endpoint, r)
    if passed:
        with open(args.out, "wb") as f:
            f.write(r.content)
        print(f"       saved {len(r.content)} bytes ({r.headers.get('Content-Type')}) to {args.out}")

    if not args.keep:
        step("deleteUserImages", requests.delete(f"{base}/deleteUserImages/{user_id}", timeout=60))

    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
