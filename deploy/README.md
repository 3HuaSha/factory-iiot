# Viva Carbon deployment

A copy of the deployment config in `C:\carbon-deploy` on the server `172.21.83.28`, kept here with the code.

## Contents

| Path | Purpose |
|---|---|
| `docker-compose.yml` | All 16 Carbon containers (erp, mes, Supabase, kong, caddy, redis, inngest and others) |
| `docker-compose.override.yml` | Viva's changes: images, ports, Telegram, production reporting (报数), AI daily report |
| `docker-compose.bypass.yml` | Override for direct LAN access |
| `Caddyfile` | Reverse proxy: MES at `https://172.21.83.28`, ERP at `https://172.21.83.28:8443` |
| `.env.example` | The environment variables needed, names only |
| `scripts/` | Scripts to deploy, rebuild, restart and compact the Docker disk |
| `telegram-relay/` | Forwards Telegram messages to Carbon |
| `lan-https/public/` | LAN root certificate for phones and PCs to install (public files) |

## Secrets

Each file matches its location in `C:\carbon-deploy` on the server. Copy them over as they are when deploying.

| Path | What it is |
|---|---|
| `.env` | Environment variables: Telegram, web push, production reporting D1, Qwen (DashScope) |
| `secrets/postgres_password`, `postgrest_db_uri` | Carbon database password |
| `secrets/jwt_secret`, `anon_key`, `service_role_key` | Supabase sign-in signing secret and API keys. `service_role_key` bypasses all permissions |
| `secrets/session_secret` | Sign-in session secret |
| `secrets/inngest_signing_key`, `inngest_event_key` | Background job (Inngest) keys |
| `secrets/api_key_viva` | Carbon API key |
| `secrets/resend_api_key`, `smtp_password` | Email sending |
| `secrets/saml_private_key` | SAML single sign-on private key |
| `ca/` | Company network (Kaspersky) proxy certificates, needed to build images |

Anyone who can see this repository can see these secrets. When a secret changes on the server, update it here too.
If a secret may have leaked: run `scripts/setup.sh --force` on the server to generate new ones, restart Carbon, then update this folder.

Database backups do not go in git. IT's Veeam backs up the whole server every day.

## Notes

The scripts in `scripts/` use the fixed paths `C:\carbon` and `C:\carbon-deploy`, so they only run on the server.
The server still runs from `C:\carbon-deploy` directly. After changing anything here, copy it to the server by hand.
