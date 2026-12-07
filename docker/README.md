Below is the complete, copy-pasteable deployment runbook for a fresh Ubuntu 26.04 LTS VM using the hardened multi-container stack (lean-worker air-gapped with elan/lake, flask-web, web-ui, prometheus, grafana) behind Caddy for automatic HTTPS.
Minimum VM spec: 4 vCPU, 8 GB RAM (Lean 4 / Mathlib worker limit is 6g), 40 GB disk.
1. Base OS Update, Security Hardening & Swap
SSH into the new VM as root or a sudo user:
```
sudo apt-get update && sudo apt-get upgrade -y
sudo apt-get install -y \
  ca-certificates curl git gnupg ufw fail2ban acl jq openssl python3
```
# Configure firewall (app ports 3000/5000/3001/9090 stay bound to 127.0.0.1)
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable

sudo systemctl enable --now fail2ban
(Optional, recommended if your VM has ≤ 8 GB RAM) Add a 4 GB swapfile so lake / Mathlib builds never OOM:
Bash
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
2. Install Docker Engine & Docker Compose v2
Bash
# Install Docker from Ubuntu's repositories (works out of the box on Ubuntu 26.04)
sudo apt-get install -y docker.io docker-compose-v2 docker-buildx

# Enable Docker on boot and allow your user to run docker without sudo
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
newgrp docker

# Verify installation
docker --version
docker compose version
3. Deploy the Application Code
Create a dedicated directory and clone (or scp/rsync) your repository into /opt/ztproof:
Bash
sudo mkdir -p /opt/ztproof
sudo chown -R "$USER:$USER" /opt/ztproof

# Option A: Clone from your Git remote
git clone <YOUR_REPO_URL> /opt/ztproof

# Option B: Or push from your local machine instead of cloning:
#   rsync -avz --exclude node_modules --exclude .lake --exclude .venv \
#     ./ <user>@<vm-ip>:/opt/ztproof/

cd /opt/ztproof
4. Configure Environment Secrets (.env)
Generate strong random secrets for ZTPROOF_WORKER_TOKEN and GRAFANA_ADMIN_PASSWORD, and add your API key(s):
Bash
cd /opt/ztproof
cp .env.example .env
chmod 600 .env

export WORKER_TOKEN="$(openssl rand -hex 32)"
export GRAFANA_PASS="$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9')"

GEMINI_API_KEY=
# Server-side API keys (never passed to lean-worker)
GEMINI_API_KEY=REPLACE_WITH_YOUR_GEMINI_API_KEY
ANTHROPIC_API_KEY=

# Shared bearer secret authenticating flask-web -> lean-worker RPC
ZTPROOF_WORKER_TOKEN=${WORKER_TOKEN}
ZTPROOF_LEAN_WORKER_URL=http://lean-worker:5100
ZTPROOF_SANDBOX=auto
ZTPROOF_TRACE_LOG=/var/log/ztproof/traces.jsonl

# Grafana admin credentials
GRAFANA_ADMIN_USER=admin
GRAFANA_ADMIN_PASSWORD=${GRAFANA_PASS}
EOF

echo "Saved .env — Grafana admin password: ${GRAFANA_PASS}"
Edit .env to insert your real GEMINI_API_KEY (and ANTHROPIC_API_KEY if using Claude for proof synthesis):
Bash
nano /opt/ztproof/.env
5. Set Bind-Mount Permissions for Non-Root Containers
The containers run as unprivileged UIDs (lean-worker: 10001, flask-web: 10002, web-ui: 1000). Grant POSIX ACLs on the host bind mounts so flask-web and web-ui can pin problems and write audit runs while lean-worker keeps read-only access:
Bash
cd /opt/ztproof
mkdir -p audit/runs problems

# Writable by flask-web (10002) and web-ui (1000); readable by lean-worker (10001)
sudo setfacl -R -m u:10002:rwX,u:1000:rwX,u:10001:rX problems audit
sudo setfacl -R -d -m u:10002:rwX,u:1000:rwX,u:10001:rX problems audit
sudo setfacl -m u:10002:rw,u:1000:r,u:10001:r lakefile.toml lean-toolchain
6. Build Images, Warm the Mathlib Cache & Start the Stack
Bash
cd /opt/ztproof

# 1. Build all three custom images (lean-worker downloads elan + pinned Lean 4 toolchain)
docker compose build

# 2. Pre-create and set ownership on shared named volumes
docker volume create ztproof_lake-cache ztproof_ztproof-traces
docker run --rm -v ztproof_lake-cache:/v alpine chown -R 10001:10001 /v
docker run --rm -v ztproof_ztproof-traces:/v alpine chmod 1777 /v

# 3. (Optional, needed for Mathlib problems) Fetch precompiled Mathlib .olean cache
#    via the one-shot egress container while keeping lean-worker air-gapped
docker compose --profile cache run --rm lake-cache-init

# 4. Launch the full stack in detached mode
docker compose up -d
Verify all 5 services are running and healthy:
Bash
docker compose ps
curl -fsS http://127.0.0.1:3000/healthz && echo ""
curl -fsS http://127.0.0.1:5000/healthz && echo ""
curl -fsS http://127.0.0.1:9090/-/ready && echo ""
curl -fsS http://127.0.0.1:3001/api/health && echo ""
7. Expose the Web UI Over HTTPS with Caddy
All services in docker-compose.yml bind to 127.0.0.1 only. Install Caddy to terminate TLS automatically for your domain (point an A record for ztproof.example.com to your VM's public IP first):
Bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
Configure /etc/caddy/Caddyfile (replace ztproof.example.com with your domain, or :80 if testing by raw IP without HTTPS):
Bash
sudo tee /etc/caddy/Caddyfile > /dev/null <<'EOF'
ztproof.example.com {
    encode gzip zstd

    # Main React + Express workbench & Gemini autoformalisation API
    reverse_proxy 127.0.0.1:3000 {
        transport http {
            read_timeout 660s
            write_timeout 660s
        }
    }
}
EOF

sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
(Recommended) Keep Grafana (3001), Prometheus (9090), and Flask (5000) off the public internet and access them securely from your laptop via an SSH tunnel whenever needed:
Bash
# Run from your local machine:
ssh -L 3001:127.0.0.1:3001 -L 9090:127.0.0.1:9090 -L 5000:127.0.0.1:5000 <user>@<vm-ip>
# Then open:
#   Grafana:    http://localhost:3001
#   Prometheus: http://localhost:9090
#   Flask UI:   http://localhost:5000
8. Day-2 Operations (Updates, Logs & Backups)
Bash
cd /opt/ztproof

# View live logs across all containers
docker compose logs -f --tail=100

# Pull new code and redeploy with minimal downtime
git pull
docker compose up --build -d

# Restart a single service (e.g. after editing .env)
docker compose up -d --force-recreate web-ui flask-web

# Verify lean-worker truly has zero internet egress (should fail to resolve/connect)
docker exec ztproof-lean-worker curl -sS --max-time 3 https://example.com || echo "Air-gap confirmed"
fail2ban is very old use crowdSec instead
Gemini 4 Neon
Ran for 20s
Good call—CrowdSec pairs much better with Ubuntu 26.04 (nftables), Caddy JSON logs, and your Prometheus stack.
Here is the drop-in replacement for Step 1 (and the Caddy log wiring from Step 7):
1. Replace fail2ban with CrowdSec + nftables Bouncer
Bash
# If you already installed fail2ban, remove it first
sudo apt-get purge -y fail2ban 2>/dev/null || true

# Install base tools + UFW firewall (without fail2ban)
sudo apt-get update && sudo apt-get upgrade -y
sudo apt-get install -y \
  ca-certificates curl git gnupg ufw acl jq openssl python3

sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable

# Add the official CrowdSec repository and install the engine + nftables bouncer
curl -s https://install.crowdsec.net | sudo sh
sudo apt-get update
sudo apt-get install -y crowdsec crowdsec-firewall-bouncer-nftables

# Install Hub collections for Linux, SSH, Caddy, and common HTTP CVE/scanner rules
sudo cscli collections install \
  crowdsecurity/linux \
  crowdsecurity/sshd \
  crowdsecurity/caddy \
  crowdsecurity/http-cve

sudo systemctl enable --now crowdsec crowdsec-firewall-bouncer
2. Wire Caddy JSON Access Logs into CrowdSec
Update /etc/caddy/Caddyfile so Caddy emits structured JSON logs that CrowdSec's caddy parser reads automatically:
Bash
sudo mkdir -p /var/log/caddy
sudo chown caddy:caddy /var/log/caddy
sudo chmod 755 /var/log/caddy

sudo tee /etc/caddy/Caddyfile > /dev/null <<'EOF'
ztproof.example.com {
    encode gzip zstd

    log {
        output file /var/log/caddy/access.log {
            roll_size 50MiB
            roll_keep 5
        }
        format json
    }

    reverse_proxy 127.0.0.1:3000 {
        transport http {
            read_timeout 660s
            write_timeout 660s
        }
    }
}
EOF

sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
Point CrowdSec at Caddy's log file and reload:
Bash
sudo tee /etc/crowdsec/acquis.d/caddy.yaml > /dev/null <<'EOF'
filenames:
  - /var/log/caddy/*.log
labels:
  type: caddy
EOF

sudo systemctl restart crowdsec
3. Whitelist Your Admin IP & Verify Enforcement
Bash
# Optional: whitelist your static office/VPN IP so you can't lock yourself out
sudo tee /etc/crowdsec/parsers/s02-enrich/my-whitelist.yaml > /dev/null <<'EOF'
name: local/my-whitelist
description: "Whitelist admin IP"
whitelist:
  reason: "Admin workstation"
  ip:
    - "REPLACE_WITH_YOUR_STATIC_IP"
EOF
sudo systemctl reload crowdsec

# Verify bouncer registration, active parsers, and nftables rules
sudo cscli bouncers list
sudo cscli metrics
sudo cscli decisions list
sudo nft list table ip crowdsec
(Optional) CrowdSec also exposes native Prometheus metrics on http://127.0.0.1:6060/metrics (curl -fsS http://127.0.0.1:6060/metrics | head), and you can enroll the VM in the free CrowdSec Console for live alerts and community blocklists with:
Bash
sudo cscli console enroll <YOUR_ENROLLMENT_KEY>
