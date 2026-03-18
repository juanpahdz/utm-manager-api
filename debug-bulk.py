#!/usr/bin/env python3
"""Diagnose why bulk push finds 0 contacts matching combination #644"""
import json, os, subprocess, sys, hashlib

GHL_BASE  = "https://services.leadconnectorhq.com"
GHL_KEY   = os.environ.get("GOHIGHLEVEL_API_KEY", "")
GHL_LOC   = os.environ.get("GOHIGHLEVEL_LOCATION_ID", "")

KNOWN_COMBO_FIELDS = {"sessionSource": "Social media", "medium": "whatsapp"}

def ghl(path, method="GET", data=None):
    cmd = ["curl","-sf","-X",method, f"{GHL_BASE}{path}",
           "-H",f"Authorization: Bearer {GHL_KEY}",
           "-H","Version: 2021-07-28","-H","Accept: application/json","-H","Content-Type: application/json"]
    if data: cmd += ["-d", json.dumps(data)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    if not r.stdout.strip():
        print(f"  curl stderr: {r.stderr[:200]}")
        return None
    try: return json.loads(r.stdout)
    except: print(f"  parse: {r.stdout[:300]}"); return None

def hash_fields(fields):
    sorted_str = "&".join(f"{k}={v}" for k,v in sorted(fields.items()))
    return hashlib.sha256(sorted_str.encode()).hexdigest()[:16]

FIELD_ALIASES = {"utmSessionSource": "sessionSource"}

def clean_attr(attr):
    if not attr or not isinstance(attr, dict): return {}
    SKIP = {"isFirst","isLast"}
    result = {}
    for k,v in attr.items():
        if k in SKIP or v in (None,"",): continue
        result[FIELD_ALIASES.get(k,k)] = str(v)
    return result

def extract_attrs(contact):
    """Match the TypeScript extractAttributions logic."""
    first, last = {}, {}
    # Format 1: attributions[] array (list endpoint)
    atts = contact.get("attributions", [])
    if atts:
        for a in atts:
            cleaned = clean_attr(a)
            if a.get("isFirst"): first = cleaned
            if a.get("isLast"):  last  = cleaned
        return first, last
    # Format 2: attributionSource / lastAttributionSource (single endpoint)
    if contact.get("attributionSource"):
        first = clean_attr(contact["attributionSource"])
    if contact.get("lastAttributionSource"):
        last  = clean_attr(contact["lastAttributionSource"])
    return first, last

# Hash of the known combination
known_hash = hash_fields(KNOWN_COMBO_FIELDS)
print(f"Looking for combo hash: {known_hash} | fields: {KNOWN_COMBO_FIELDS}")
print()

# Fetch first page of GHL contacts
print("=== GHL contacts (first page, checking attributions) ===")
data = ghl(f"/contacts/?locationId={GHL_LOC}&limit=100")
if not data:
    print("ERROR: no response from GHL")
    sys.exit(1)

contacts = data.get("contacts", [])
meta = data.get("meta", {})
print(f"Total contacts in GHL: {meta.get('total','?')} | Page size: {len(contacts)}")
print()

def project_and_hash(attr, combo_fields):
    """Project attr down to only the keys in combo_fields, then hash."""
    if not attr: return None
    projected = {k: attr[k] for k in combo_fields if k in attr}
    if len(projected) != len(combo_fields): return None  # missing keys
    return hash_fields(projected)

# Paginate ALL GHL contacts
print("=== Paginating ALL GHL contacts ===")
page = 0
found = 0
cursor_id = None
cursor_after = None

while True:
    params = f"locationId={GHL_LOC}&limit=100"
    if cursor_id: params += f"&startAfterId={cursor_id}"
    if cursor_after: params += f"&startAfter={cursor_after}"
    data = ghl(f"/contacts/?{params}")
    if not data: break
    contacts = data.get("contacts", [])
    meta = data.get("meta", {})
    if not contacts: break
    page += 1

    for c in contacts:
        first, last = extract_attrs(c)
        fh = project_and_hash(first, KNOWN_COMBO_FIELDS)
        lh = project_and_hash(last,  KNOWN_COMBO_FIELDS)
        match = fh == known_hash or lh == known_hash
        is_juan = c.get("id") == "VkgjmBMzjovnEh0Gjxfm"
        if match or is_juan:
            found += 1
            name = f"{c.get('firstName','')} {c.get('lastName','')}".strip()
            print(f"  PAGE {page}: {name} (id:{c.get('id','')})")
            print(f"    first projected: {project_and_hash(first,KNOWN_COMBO_FIELDS)} match:{fh==known_hash}")
            print(f"    last  projected: {project_and_hash(last, KNOWN_COMBO_FIELDS)} match:{lh==known_hash}")
            print(f"    first raw: {first}")
            print(f"    last  raw: {last}")
            print()

    total = meta.get("total", "?")
    print(f"  Page {page}: scanned {100*page}/{total} | matches so far: {found}")
    if not meta.get("nextPageUrl") or not meta.get("startAfterId"):
        break
    cursor_id    = meta["startAfterId"]
    cursor_after = meta.get("startAfter")

print(f"\nTotal matching (projection): {found}")
if found == 0:
    print("Still 0 — Juan Pablo may not have 'sessionSource' in list endpoint attributions.")
    print("Check: fetch Juan Pablo directly from list or confirm he's in GHL contacts.")

