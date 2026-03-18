#!/bin/bash
set -e

BASE="http://localhost:1337"
GHL_BASE="https://services.leadconnectorhq.com"
GHL_CONTACT="VkgjmBMzjovnEh0Gjxfm"
TENANT_ID=1

# ── JWT ──────────────────────────────────────────────────────
echo "=== Getting JWT ==="
JWT=$(curl -sf "$BASE/api/auth/local" \
  -H "Content-Type: application/json" \
  -d '{"identifier":"admin@utmplugin.com","password":"Admin123!"}' \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['jwt'])")
echo "JWT: ${JWT:0:20}..."

# ── STEP 1: Ingest (utm_manual OFF) ──────────────────────────
echo ""
echo "=== STEP 1: Ingest (utm_manual OFF) ==="
curl -sf -X POST "$BASE/api/contacts/ingest-ghl" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d "{\"ghlContactId\":\"$GHL_CONTACT\",\"tenantId\":$TENANT_ID}"
echo ""
echo "Waiting 5s for async processing..."
sleep 5

# ── Check last event ──────────────────────────────────────────
echo ""
echo "=== Last event after STEP 1 ==="
curl -sf "$BASE/api/events?sort=createdAt:desc&pagination[limit]=1" \
  -H "Authorization: Bearer $JWT" \
  | python3 -c "
import sys,json
d=json.load(sys.stdin)
for e in d.get('data',[]):
  a=e['attributes']
  print(f\"  ID:{e['id']} type:{a.get('eventType')} status:{a.get('status')} desc:{a.get('description','')[:80]}\")
"

# ── STEP 2: Get utm_manual GHL field ID ──────────────────────
echo ""
echo "=== STEP 2: Find utm_manual GHL field ID ==="
GHL_HEADERS=(-H "Authorization: Bearer $GOHIGHLEVEL_API_KEY" -H "Version: 2021-07-28" -H "Accept: application/json")
UTM_MANUAL_ID=$(curl -sf "$GHL_BASE/locations/$GOHIGHLEVEL_LOCATION_ID/customFields" \
  -H "Authorization: Bearer $GOHIGHLEVEL_API_KEY" \
  -H "Version: 2021-07-28" \
  -H "Accept: application/json" \
  | python3 -c "
import sys,json
d=json.load(sys.stdin)
fields=d.get('customFields',[])
for f in fields:
  if f.get('fieldKey')=='contact.utm_manual':
    print(f['id'])
    break
")
echo "utm_manual GHL field ID: $UTM_MANUAL_ID"

if [ -z "$UTM_MANUAL_ID" ]; then
  echo "ERROR: utm_manual field not found in GHL. Was ensureCustomFields called?"
  exit 1
fi

# ── STEP 3: Set utm_manual=true on contact ───────────────────
echo ""
echo "=== STEP 3: Setting utm_manual=true on contact $GHL_CONTACT ==="
curl -sf -X PUT "$GHL_BASE/contacts/$GHL_CONTACT" \
  -H "Authorization: Bearer $GOHIGHLEVEL_API_KEY" \
  -H "Version: 2021-07-28" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d "{\"customFields\":[{\"id\":\"$UTM_MANUAL_ID\",\"field_value\":true}]}" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print('  GHL response:', d.get('contact',{}).get('id','?'), 'updated')"
echo ""

# ── STEP 4: Ingest again (utm_manual ON) ─────────────────────
echo "=== STEP 4: Re-ingest (utm_manual ON) ==="
curl -sf -X POST "$BASE/api/contacts/ingest-ghl" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d "{\"ghlContactId\":\"$GHL_CONTACT\",\"tenantId\":$TENANT_ID}"
echo ""
echo "Waiting 5s for async processing..."
sleep 5

# ── Check last event ──────────────────────────────────────────
echo ""
echo "=== Last event after STEP 4 (should be skipped) ==="
curl -sf "$BASE/api/events?sort=createdAt:desc&pagination[limit]=1" \
  -H "Authorization: Bearer $JWT" \
  | python3 -c "
import sys,json
d=json.load(sys.stdin)
for e in d.get('data',[]):
  a=e['attributes']
  print(f\"  ID:{e['id']} type:{a.get('eventType')} status:{a.get('status')} desc:{a.get('description','')[:80]}\")
  if a.get('error'): print(f\"  error: {a.get('error')}\")
"

echo ""
echo "=== DONE ==="
