#!/usr/bin/env python3
"""
Quick test for utm_manual skip logic via single ingest:
1. Find or create utm_manual field
2. Ingest Juan Pablo → should push normally
3. Set utm_manual=true on Juan Pablo
4. Re-ingest → should SKIP with "utm_manual activado"
"""
import json, os, subprocess, sys, time, urllib.request, ssl

BASE       = "http://localhost:1337"
GHL_BASE   = "https://services.leadconnectorhq.com"
GHL_ID     = "VkgjmBMzjovnEh0Gjxfm"
GHL_KEY    = os.environ.get("GOHIGHLEVEL_API_KEY", "")
GHL_LOC    = os.environ.get("GOHIGHLEVEL_LOCATION_ID", "")
TENANT_ID  = 1

_ctx = ssl.create_default_context(); _ctx.check_hostname=False; _ctx.verify_mode=ssl.CERT_NONE

def http(url, method="GET", data=None, headers=None):
    h = headers or {"Content-Type":"application/json"}
    body = json.dumps(data).encode() if data else None
    req = urllib.request.Request(url, data=body, headers=h, method=method)
    ctx = _ctx if url.startswith("https") else None
    try:
        with urllib.request.urlopen(req, timeout=20, context=ctx) as r:
            return json.loads(r.read()), r.status
    except urllib.error.HTTPError as e:
        return None, e.code

def ghl(path, method="GET", data=None):
    cmd = ["curl","-sf","-X",method, f"{GHL_BASE}{path}",
           "-H",f"Authorization: Bearer {GHL_KEY}",
           "-H","Version: 2021-07-28","-H","Accept: application/json","-H","Content-Type: application/json"]
    if data: cmd += ["-d", json.dumps(data)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    if not r.stdout.strip(): return None
    try: return json.loads(r.stdout)
    except: return None

def strapi_h(jwt): return {"Authorization":f"Bearer {jwt}","Content-Type":"application/json"}

# ═══════════════════════════════════════════════════════════════════════════
print("=== AUTH ===")
d, _ = http(f"{BASE}/api/auth/local","POST",{"identifier":"admin@utmplugin.com","password":"Admin123!"})
jwt = d["jwt"]
print(f"  JWT: {jwt[:20]}...")

# ═══════════════════════════════════════════════════════════════════════════
print("\n=== PASO 1: Buscar/crear utm_manual en GHL ===")
fd = ghl(f"/locations/{GHL_LOC}/customFields")
utm_manual_id = ""
if fd:
    for f in fd.get("customFields",[]):
        if f.get("fieldKey") == "contact.utm_manual":
            utm_manual_id = f["id"]
            print(f"  ✅ Ya existe: {utm_manual_id}")
            break

if not utm_manual_id:
    print("  Creando campo utm_manual...")
    r = ghl(f"/locations/{GHL_LOC}/customFields", "POST", {
        "name": "UTM Manual",
        "dataType": "CHECKBOX",
        "model": "contact",
        "options": ["Activado"]
    })
    if r:
        utm_manual_id = (r.get("customField") or r).get("id","")
        print(f"  ✅ Creado: {utm_manual_id}")
    else:
        print("  ❌ No se pudo crear. Abortando.")
        sys.exit(1)

# ═══════════════════════════════════════════════════════════════════════════
print(f"\n=== PASO 2: Desactivar utm_manual primero (reset) ===")
ghl(f"/contacts/{GHL_ID}", "PUT", {"customFields":[{"id":utm_manual_id,"field_value":[]}]})
print("  utm_manual = OFF")

# ═══════════════════════════════════════════════════════════════════════════
print(f"\n=== PASO 3: Ingestar Juan Pablo (utm_manual OFF) ===")
http(f"{BASE}/api/contacts/ingest-ghl","POST",{"ghlContactId":GHL_ID,"tenantId":TENANT_ID}, strapi_h(jwt))
print("  Ingest enviado, esperando 5s...")
time.sleep(5)

ev, _ = http(f"{BASE}/api/events?sort=createdAt:desc&pagination[limit]=1", headers=strapi_h(jwt))
if ev and ev.get("data"):
    e = ev["data"][0]
    a = e["attributes"]
    print(f"  Evento #{e['id']}: {a.get('eventType')} | status:{a.get('status')} | {a.get('description','')[:60]}")
    if a.get("error"): print(f"    error: {a.get('error')}")

# ═══════════════════════════════════════════════════════════════════════════
print(f"\n=== PASO 4: Activar utm_manual = true ===")
ghl(f"/contacts/{GHL_ID}", "PUT", {"customFields":[{"id":utm_manual_id,"field_value":["Activado"]}]})
c = ghl(f"/contacts/{GHL_ID}")
if c:
    contact = c.get("contact",c)
    for f in contact.get("customFields",[]):
        if f.get("id") == utm_manual_id:
            print(f"  utm_manual = {repr(f.get('value'))}")

# ═══════════════════════════════════════════════════════════════════════════
print(f"\n=== PASO 5: Re-ingestar (utm_manual ON → debe skipear) ===")
http(f"{BASE}/api/contacts/ingest-ghl","POST",{"ghlContactId":GHL_ID,"tenantId":TENANT_ID}, strapi_h(jwt))
print("  Ingest enviado, esperando 5s...")
time.sleep(5)

ev, _ = http(f"{BASE}/api/events?sort=createdAt:desc&pagination[limit]=1", headers=strapi_h(jwt))
if ev and ev.get("data"):
    e = ev["data"][0]
    a = e["attributes"]
    print(f"  Evento #{e['id']}: {a.get('eventType')} | status:{a.get('status')} | {a.get('description','')[:60]}")
    if a.get("error"): print(f"    error: {a.get('error')}")
    
    if a.get("status") == "skipped" and "utm_manual" in (a.get("error") or a.get("description") or ""):
        print("\n  ✅✅ TEST PASSED: contact skipped due to utm_manual!")
    elif a.get("status") == "skipped":
        print("\n  ⚠️  Status=skipped but reason unclear. Check server logs.")
    else:
        print(f"\n  ❌ TEST FAILED: expected skipped, got status={a.get('status')}")

# ═══════════════════════════════════════════════════════════════════════════
print(f"\n=== CLEANUP: desactivar utm_manual ===")
ghl(f"/contacts/{GHL_ID}", "PUT", {"customFields":[{"id":utm_manual_id,"field_value":[]}]})
print("  utm_manual = OFF")

print("\n=== FIN ===")
