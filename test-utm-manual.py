#!/usr/bin/env python3
"""
End-to-end utm_manual test:
1. Ingest contact (utm_manual OFF) → should push
2. Set utm_manual=true in GHL via API
3. Re-ingest → should be SKIPPED with 'utm_manual activado'
"""
import json, os, ssl, subprocess, sys, time, urllib.request, urllib.parse

# Bypass SSL cert verification for Strapi HTTP calls
_ssl_ctx = ssl.create_default_context()
_ssl_ctx.check_hostname = False
_ssl_ctx.verify_mode = ssl.CERT_NONE

def ghl_curl(path, method="GET", data=None):
    """Use curl for GHL calls (bypasses Cloudflare/SSL issues with urllib)."""
    url = f"{GHL_BASE}{path}"
    cmd = [
        "curl", "-sf", "-X", method, url,
        "-H", f"Authorization: Bearer {GHL_KEY}",
        "-H", "Version: 2021-07-28",
        "-H", "Accept: application/json",
        "-H", "Content-Type: application/json",
    ]
    if data:
        cmd += ["-d", json.dumps(data)]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    if result.returncode != 0:
        print(f"  curl error: {result.stderr[:200]}")
        return None
    try:
        return json.loads(result.stdout)
    except Exception as e:
        print(f"  JSON parse error: {e} | stdout: {result.stdout[:200]}")
        return None

BASE       = "http://localhost:1337"
GHL_BASE   = "https://services.leadconnectorhq.com"
GHL_ID     = "VkgjmBMzjovnEh0Gjxfm"
TENANT_ID  = 1
GHL_KEY    = os.environ.get("GOHIGHLEVEL_API_KEY", "")
GHL_LOC    = os.environ.get("GOHIGHLEVEL_LOCATION_ID", "")

if not GHL_KEY or not GHL_LOC:
    print("ERROR: Set GOHIGHLEVEL_API_KEY and GOHIGHLEVEL_LOCATION_ID")
    sys.exit(1)

def ghl_headers():
    return {
        "Authorization": f"Bearer {GHL_KEY}",
        "Version": "2021-07-28",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }

def req(url, method="GET", data=None, headers=None):
    h = headers or {}
    body = json.dumps(data).encode() if data else None
    r = urllib.request.Request(url, data=body, headers=h, method=method)
    ctx = _ssl_ctx if url.startswith("https") else None
    try:
        with urllib.request.urlopen(r, timeout=15, context=ctx) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        print(f"  HTTP {e.code}: {body[:300]}")
        return None

def strapi_headers(jwt):
    return {"Authorization": f"Bearer {jwt}", "Content-Type": "application/json"}

# ── JWT ──────────────────────────────────────────────────────────────────────
print("=== Getting Strapi JWT ===")
d = req(f"{BASE}/api/auth/local", "POST",
        {"identifier": "admin@utmplugin.com", "password": "Admin123!"},
        {"Content-Type": "application/json"})
jwt = d["jwt"]
print(f"  JWT: {jwt[:20]}...")

# ── STEP 1: Ingest (utm_manual not set) ─────────────────────────────────────
print("\n=== STEP 1: Ingest (utm_manual OFF) ===")
r = req(f"{BASE}/api/contacts/ingest-ghl", "POST",
        {"ghlContactId": GHL_ID, "tenantId": TENANT_ID},
        strapi_headers(jwt))
print(f"  Response: {r}")
print("  Waiting 6s for async processing...")
time.sleep(6)

# Check last event
ev = req(f"{BASE}/api/events?sort=createdAt:desc&pagination[limit]=1",
         headers=strapi_headers(jwt))
if ev and ev.get("data"):
    e = ev["data"][0]
    a = e["attributes"]
    print(f"  Event #{e['id']} | type:{a.get('eventType')} | status:{a.get('status')} | {a.get('description','')[:70]}")
    if a.get("error"): print(f"  error: {a.get('error')}")

# ── STEP 2: Get utm_manual GHL field ID ─────────────────────────────────────
print("\n=== STEP 2: Find utm_manual GHL field ID ===")
fields_data = ghl_curl(f"/locations/{GHL_LOC}/customFields")
utm_manual_id = ""
if fields_data:
    for f in fields_data.get("customFields", []):
        if f.get("fieldKey") == "contact.utm_manual":
            utm_manual_id = f["id"]
            print(f"  ✅ Found: {f['name']} → id:{utm_manual_id}")
            break

if not utm_manual_id:
    print("  ❌ utm_manual field not found in GHL — was ensureCustomFields called?")
    print("  Available UTM Manager fields:")
    if fields_data:
        for f in fields_data.get("customFields", []):
            if "utm" in f.get("fieldKey","").lower() or "UTM" in f.get("name",""):
                print(f"    {f['name']} → {f['fieldKey']} (id:{f['id']})")
    sys.exit(1)

# ── STEP 3: Set utm_manual=true on contact ───────────────────────────────────
print(f"\n=== STEP 3: Set utm_manual=true on contact {GHL_ID} ===")
put_data = {"customFields": [{"id": utm_manual_id, "field_value": ["Activado"]}]}
r = ghl_curl(f"/contacts/{GHL_ID}", "PUT", put_data)
if r:
    print(f"  ✅ Contact updated in GHL")
else:
    print("  ❌ Failed to update contact")
    sys.exit(1)

# Verify it was set
print("  Verifying utm_manual value in GHL...")
contact = ghl_curl(f"/contacts/{GHL_ID}")
if contact:
    c = contact.get("contact", contact)
    for f in c.get("customFields", []):
        if f.get("id") == utm_manual_id:
            print(f"  utm_manual value = {repr(f.get('value'))}")

# ── STEP 4: Re-ingest (utm_manual ON) ───────────────────────────────────────
print(f"\n=== STEP 4: Re-ingest (utm_manual ON) ===")
r = req(f"{BASE}/api/contacts/ingest-ghl", "POST",
        {"ghlContactId": GHL_ID, "tenantId": TENANT_ID},
        strapi_headers(jwt))
print(f"  Response: {r}")
print("  Waiting 6s...")
time.sleep(6)

ev = req(f"{BASE}/api/events?sort=createdAt:desc&pagination[limit]=1",
         headers=strapi_headers(jwt))
if ev and ev.get("data"):
    e = ev["data"][0]
    a = e["attributes"]
    print(f"  Event #{e['id']} | type:{a.get('eventType')} | status:{a.get('status')} | {a.get('description','')[:70]}")
    if a.get("error"): print(f"  error: {a.get('error')}")
    if a.get("status") == "skipped":
        print("\n  ✅ TEST PASSED: contact was skipped due to utm_manual!")
    else:
        print(f"\n  ❌ TEST FAILED: expected status=skipped, got status={a.get('status')}")
else:
    print("  No event found")

print("\n=== DONE ===")
