# Deploying Twiggy Genie on AWS

Deployment is intentionally the last step and needs your AWS instance details (region, instance/SSH, domain). Two low-effort options:

## Option A — single EC2 instance + systemd (recommended for this project)

State is in-memory plus `logs/audit.jsonl`, and `/mcp` is stateless per request, so one small instance is enough (run one Node process).

1. Launch Ubuntu 22.04/24.04 (or Amazon Linux 2023) EC2 `t3.small`/`t4g.small`, open security-group inbound TCP 3000 **only to your IP** (or put nginx/Caddy on 80/443 in front with TLS; restrict `/mcp` as needed).
2. Install Node 22:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   ```
3. Copy the project (git clone or `scp -r` excluding `node_modules`, `dist`, `logs`):
   ```bash
   sudo mkdir -p /opt/twiggy-genie && sudo chown $USER /opt/twiggy-genie
   # from your machine:
   # scp -r ./* ./package.json ./data ./src ./agent ./tsconfig.json ubuntu@<EC2_IP>:/opt/twiggy-genie/
   ```
4. On the instance:
   ```bash
   cd /opt/twiggy-genie
   cp .env.example .env && nano .env      # set OPENROUTER_API_KEY, models, PORT
   npm ci && npm run build
   sudo useradd --system --home /opt/twiggy-genie twiggy || true
   sudo chown -R twiggy:twiggy /opt/twiggy-genie
   sudo cp deploy/twiggy-genie.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now twiggy-genie
   curl -s http://localhost:3000/health
   ```
5. Expose it: `http://<EC2_IP>:3000/mcp` (restrict the security group), or put Caddy/nginx + a domain in front for HTTPS. If you use an ALB, enable stickiness only if you switch to stateful sessions; current stateless transport works without it.

## Option B — Docker

```bash
docker build -t twiggy-genie .
docker run -d --name twiggy-genie --restart unless-stopped \
  -p 3000:3000 --env-file .env \
  -v twiggy-logs:/app/logs \
  twiggy-genie
```

Push to ECR and run on ECS Fargate / App Runner with **desired count 1** (in-memory store). Mount a persistent volume for `/app/logs` if you need audit history across restarts.

## Interim live URL from a laptop

```bash
npm run build && npm start            # localhost:3000
cloudflared tunnel --url http://localhost:3000
# share https://<random>.trycloudflare.com/mcp
```

## Production notes / next steps

- Replace the in-memory `Store` with Postgres (Supabase) for multi-instance deployments and durable carts/confirmations/audit.
- Restrict CORS/origins, add an auth layer in front of `/mcp`, rotate `OPENROUTER_API_KEY` via SSM/Secrets Manager rather than `.env` in plain text.
- Keep `/audit` private.
- The worker sandbox is trusted-computation isolation, not a security boundary; keep untrusted restaurant text behind the input firewall as implemented.
