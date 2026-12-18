#!/usr/bin/env bash
# Server-side Carbon deploy config generator (Git Bash on the Windows host).
set -euo pipefail
REPO=/c/carbon
DEP=/c/carbon-deploy
HOST_IP=172.21.83.28
mkdir -p "$DEP/secrets"
cd "$DEP"

w() { [ -s "secrets/$1" ] && [ "${2:-}" != "--force" ] && return 0; printf '%s' "$3" > "secrets/$1"; echo "secret $1 written"; }
put() { if [ ! -e "secrets/$1" ]; then printf '%s' "$2" > "secrets/$1"; echo "secret $1 written"; fi; }

if [ ! -s secrets/postgres_password ]; then
  pw=$(openssl rand -hex 24)
  printf '%s' "$pw" > secrets/postgres_password
  printf '%s' "postgres://authenticator:${pw}@postgres:5432/postgres" > secrets/postgrest_db_uri
  echo "postgres password pair written"
fi
put session_secret "$(openssl rand -hex 32)"
put inngest_signing_key "$(openssl rand -hex 32)"
put inngest_event_key "$(openssl rand -hex 16)"
if [ ! -s secrets/jwt_secret ]; then
  trio=$(bash "$REPO/contrib/deploying/simple-docker-caddy/scripts/gen-supabase-keys.sh")
  printf '%s' "$(printf '%s\n' "$trio" | sed -n 's/^SUPABASE_JWT_SECRET=//p')" > secrets/jwt_secret
  printf '%s' "$(printf '%s\n' "$trio" | sed -n 's/^SUPABASE_ANON_KEY=//p')" > secrets/anon_key
  printf '%s' "$(printf '%s\n' "$trio" | sed -n 's/^SUPABASE_SERVICE_ROLE_KEY=//p')" > secrets/service_role_key
  echo "supabase key trio written"
fi
put resend_api_key ""
put smtp_password "change_me"
put saml_private_key "change_me"

cat > .env <<EOF
COMPOSE_PROJECT_NAME=carbon
CARBON_REPO=C:/carbon
CARBON_IMAGE_ERP=carbon/erp:latest
CARBON_IMAGE_MES=carbon/mes:latest
CARBON_EDITION=community
AUTH_PROVIDERS=email
DOMAIN=${HOST_IP}
ERP_HOST=:3000
MES_HOST=:3001
SUPABASE_HOST=:54321
ERP_URL=http://${HOST_IP}:3000
MES_URL=http://${HOST_IP}:3001
SUPABASE_URL=http://${HOST_IP}:54321
ACME_EMAIL=
GOTRUE_DISABLE_SIGNUP=true
STUDIO_REPLICAS=1
EOF

cat > Caddyfile <<'EOF'
{
	auto_https off
	admin 127.0.0.1:2019
	servers {
		trusted_proxies static private_ranges
	}
}
(common) {
	encode zstd gzip
	header {
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
		-Server
	}
}
:3000 {
	import common
	reverse_proxy erp:3000
}
:3001 {
	import common
	reverse_proxy mes:3000
}
:54321 {
	import common
	reverse_proxy kong:8000
}
EOF

cp "$REPO/contrib/deploying/simple-docker-caddy/docker-compose.prod.yml" docker-compose.yml

{
  echo 'services:'
  echo '  caddy:'
  echo '    ports: !override'
  echo '      - "3000:3000"'
  echo '      - "3001:3001"'
  echo '      - "54321:54321"'
  echo '    volumes: !override'
  echo '      - type: bind'
  echo '        source: C:/carbon-deploy/Caddyfile'
  echo '        target: /etc/caddy/Caddyfile'
  echo '        read_only: true'
  echo '      - caddy-data:/data'
  echo '      - caddy-config:/config'
  echo '  migrate:'
  echo '    image: carbon/ops:latest'
  echo '    profiles: ["migrate"]'
  echo '    networks: [internal]'
  echo '    secrets: [postgres_password]'
  echo '    environment:'
  echo '      PGSSLMODE: disable'
  echo '    working_dir: /repo/packages/database'
  echo '    restart: "no"'
  echo '    entrypoint: ["sh", "-c", "pnpm exec supabase migration up --include-all --db-url \"postgresql://supabase_admin:$$(cat /run/secrets/postgres_password)@postgres:5432/postgres\""]'
  echo 'networks:'
  echo '  internal: !override'
  echo '    driver: bridge'
  echo '    ipam:'
  echo '      config:'
  echo '        - subnet: 10.231.0.0/24'
  echo 'secrets:'
  for s in postgres_password postgrest_db_uri jwt_secret anon_key service_role_key session_secret inngest_signing_key inngest_event_key resend_api_key smtp_password saml_private_key; do
    echo "  $s: !override"
    echo "    file: ./secrets/$s"
  done
} > docker-compose.override.yml

# Build Dockerfile that trusts the Kaspersky interception CA (server copy only).
awk '{ print } /^FROM node:22-slim AS (deps|ops|runner)$/ {
  print "COPY corp-ca.pem /usr/local/share/ca-certificates/corp-ca.crt"
  print "ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/corp-ca.crt"
}' "$REPO/Dockerfile" > "$REPO/Dockerfile.corp"
echo "Dockerfile.corp CA lines: $(grep -c NODE_EXTRA_CA_CERTS "$REPO/Dockerfile.corp")"

ls -la secrets | awk '{print $5, $9}'
docker compose config --quiet && echo "compose config OK"
docker compose config 2>/dev/null | grep -nE 'subnet|published|driver:' | head -20
