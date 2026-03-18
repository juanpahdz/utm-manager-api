#!/usr/bin/env python3
"""
Test completo utm_manual:
1. Ejecutar combinación masiva → verifica que actualiza en GHL
2. Poner utm_manual=true al contacto via GHL API
3. Ejecutar de nuevo → debe saltar (skipped)
"""
import json, os, ssl, subprocess, sys, time, urllib.request

BASE      = "http://localhost:1337"
GHL_BASE  = "https://services.leadconnectorhq.com"
GHL_KEY   = os.environ.get("GOHIGHLEVEL_API_KEY", "")
GHL_LOC   = os.environ.get("GOHIGHLEVEL_LOCATION_ID", "")
GHL_CONTACT = "VkgjmBMzjovnEh0Gjxfm"
TENANT_ID = 1

if not GHL_KEY or not GHL_LOC:
    print("ERROR: faltan GOHIGHLEVEL_API_KEY / GOHIGHLEVEL_LOCATION_ID")
    sys.exit(1)

# ── helpers ──────────────────────────────────────────────────────────────────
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
        txt = e.read().decode()[:400]
        print(f"  HTTP {e.code}: {txt}")
        return None, e.code

def ghl(path, method="GET", data=None):
    cmd = ["curl","-sf","-X",method, f"{GHL_BASE}{path}",
           "-H",f"Authorization: Bearer {GHL_KEY}",
           "-H","Version: 2021-07-28","-H","Accept: application/json","-H","Content-Type: application/json"]
    if data: cmd += ["-d", json.dumps(data)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    if not r.stdout.strip(): print(f"  ghl curl stderr: {r.stderr[:200]}"); return None
    try: return json.loads(r.stdout)
    except: print(f"  parse error: {r.stdout[:200]}"); return None

def strapi_h(jwt): return {"Authorization":f"Bearer {jwt}","Content-Type":"application/json"}

# ── JWT ───────────────────────────────────────────────────────────────────────
print("=== AUTH ===")
d, _ = http(f"{BASE}/api/auth/local","POST",{"identifier":"admin@utmplugin.com","password":"Admin123!"})
jwt = d["jwt"]
print(f"  JWT: {jwt[:20]}...")

# ── Buscar combinación con regla vinculada ────────────────────────────────────
print("\n=== BUSCAR COMBINACIÓN CON REGLA ===")
d, _ = http(f"{BASE}/api/utm-combinations?sort=createdAt:desc&pagination[limit]=20&populate[mappingRule]=true&populate[tenant]=true", headers=strapi_h(jwt))
combo_id = None
for c in d.get("data",[]):
    a = c["attributes"]
    rule = a.get("mappingRule",{}).get("data")
    if rule:
        combo_id = c["id"]
        print(f"  ✅ Combo #{combo_id} | fields: {a.get('fields',{})} | rule: #{rule['id']} {rule['attributes'].get('name','')}")
        break

if not combo_id:
    print("  ❌ No hay ninguna combinación con regla vinculada. Revisa el Dashboard.")
    sys.exit(1)

# ── PASO 1: Ejecutar acción masiva ───────────────────────────────────────────
print(f"\n=== PASO 1: Ejecutar combinación #{combo_id} (utm_manual OFF) ===")
d, status = http(f"{BASE}/api/utm-combinations/{combo_id}/execute","POST", {}, strapi_h(jwt))
print(f"  HTTP {status} → {str(d)[:200]}")
exec_id = d.get("executionId") or (d.get("data",{}) or {}).get("id")
print(f"  executionId: {exec_id}")
print("  Esperando 10s para que procese...")
time.sleep(10)

# Verificar resultado en ejecuciones
d, _ = http(f"{BASE}/api/executions?sort=createdAt:desc&pagination[limit]=1", headers=strapi_h(jwt))
if d and d.get("data"):
    e = d["data"][0]
    a = e["attributes"]
    print(f"  Ejecución #{e['id']} | status:{a.get('status')} | success:{a.get('successCount')} skip:{a.get('skippedCount')} fail:{a.get('failCount')} | {a.get('description','')[:60]}")

# Verificar campos del contacto en GHL
print("\n  Verificando campos UTM en GHL para contacto...")
c = ghl(f"/contacts/{GHL_CONTACT}")
if c:
    contact = c.get("contact", c)
    print(f"  Contacto: {contact.get('firstName','')} {contact.get('lastName','')}")
    for f in contact.get("customFields",[]):
        if f.get("value") and "utm" in f.get("fieldKey","").lower():
            print(f"    {f.get('fieldKey','')} = {f.get('value','')}")

# ── PASO 2: Obtener ID del campo utm_manual ──────────────────────────────────
print("\n=== PASO 2: Buscar campo utm_manual en GHL ===")
fd = ghl(f"/locations/{GHL_LOC}/customFields")
utm_manual_id = ""
if fd:
    for f in fd.get("customFields",[]):
        if f.get("fieldKey") == "contact.utm_manual":
            utm_manual_id = f["id"]
            print(f"  ✅ utm_manual id: {utm_manual_id}")
            break

if not utm_manual_id:
    print("  Campo no existe — creando utm_manual en GHL...")
    r = ghl(f"/locations/{GHL_LOC}/customFields", "POST", {
        "name": "UTM Manual",
        "dataType": "CHECKBOX",
        "model": "contact",
        "options": ["Activado"]
    })
    if r:
        utm_manual_id = (r.get("customField") or r).get("id","")
        print(f"  ✅ Creado: utm_manual id: {utm_manual_id}")
    else:
        print("  ❌ No se pudo crear utm_manual. Abortando.")
        sys.exit(1)

# ── PASO 3: Activar utm_manual=true en el contacto ───────────────────────────
print(f"\n=== PASO 3: Activar utm_manual en contacto {GHL_CONTACT} ===")
r = ghl(f"/contacts/{GHL_CONTACT}", "PUT", {"customFields":[{"id":utm_manual_id,"field_value":["Activado"]}]})
if r:
    print("  ✅ utm_manual activado en GHL")
else:
    print("  ❌ Error al activar utm_manual")
    sys.exit(1)

# Verificar que quedó seteado
time.sleep(2)
c = ghl(f"/contacts/{GHL_CONTACT}")
if c:
    contact = c.get("contact", c)
    for f in contact.get("customFields",[]):
        if f.get("id") == utm_manual_id:
            print(f"  Valor actual utm_manual = {repr(f.get('value'))}")

# ── PASO 4: Ejecutar de nuevo (debe skipear) ─────────────────────────────────
print(f"\n=== PASO 4: Re-ejecutar combinación #{combo_id} (utm_manual ON) ===")
d, status = http(f"{BASE}/api/utm-combinations/{combo_id}/execute","POST", {}, strapi_h(jwt))
print(f"  HTTP {status} → {str(d)[:200]}")
print("  Esperando 10s...")
time.sleep(10)

d, _ = http(f"{BASE}/api/executions?sort=createdAt:desc&pagination[limit]=1", headers=strapi_h(jwt))
if d and d.get("data"):
    e = d["data"][0]
    a = e["attributes"]
    print(f"  Ejecución #{e['id']} | status:{a.get('status')} | success:{a.get('successCount')} skip:{a.get('skippedCount')} fail:{a.get('failCount')}")
    skip = a.get("skippedCount",0)
    success = a.get("successCount",0)
    if skip > 0 and success == 0:
        print("\n  ✅✅ TEST PASADO: todos los contactos fueron skipeados (utm_manual activado)")
    elif skip > 0:
        print(f"\n  ⚠️  PARCIAL: {skip} skipeados, {success} actualizados")
    else:
        print(f"\n  ❌ TEST FALLÓ: {success} actualizados (deberían ser 0)")

# ── LIMPIAR: desactivar utm_manual ───────────────────────────────────────────
print(f"\n=== CLEANUP: desactivar utm_manual ===")
r = ghl(f"/contacts/{GHL_CONTACT}", "PUT", {"customFields":[{"id":utm_manual_id,"field_value":[]}]})
print("  utm_manual desactivado" if r else "  error al desactivar")
print("\n=== FIN ===")
