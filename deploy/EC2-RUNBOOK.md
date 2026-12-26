# EC2 Runbook — launch & deploy Twiggy Genie from scratch

Repeatable in ~10 minutes. Everything (code, data, schema, Supabase) lives in the
public GitHub repo; the only inputs are an AWS account and the `.env` file.

## 1. Launch the instance (AWS console)

1. **EC2 → Launch instance**, name `twiggy-genie`.
2. **AMI:** Amazon Linux 2023 (default).
3. **Type:** `t2.micro` / `t3.micro` (free-tier eligible).
4. **Key pair:** *create new* → name `twiggy` → **download the `.pem`** (this time we keep it).
5. **Security group:** allow **SSH (22) from My IP only**. Nothing else — the
   public endpoint is an outbound cloudflared tunnel, so **no inbound web ports
   are ever opened**.
6. Launch.

## 2. Deploy (one command from your laptop)

```bash
# once per laptop: restrict the key file, then
chmod 400 path/to/twiggy.pem

# from the project root — builds everything on the instance:
B64=$(base64 -w0 .env)          # PowerShell: [Convert]::ToBase64String([IO.File]::ReadAllBytes(".env"))
ssh -i path/to/twiggy.pem ec2-user@<PUBLIC-DNS> \
  "bash -s -- $B64" < deploy/ec2-setup.sh
```

The script installs Node 22 + git, clones the repo, builds, wires both systemd
services (`twiggy-genie`, `cloudflared-twiggy`), installs the `twiggy-url`
helper, starts everything and prints the public HTTPS URL.

## 3. After deploy

- `twiggy-url` on the instance (or the script output) gives the public URL —
  update the README's live-link lines and push **before submitting**.
- Both services are `enabled` → they auto-start on reboot.
- Health: `GET <url>/health`. Guest demo + account login (`demo@twiggy.dev` /
  `twiggy12345`) should work immediately; `POST <url>/api/eval/token` mints
  organizer test tokens.

## 4. Teardown

Terminate the instance when done (EC2 → Instances → Terminate). Nothing else
needs cleanup — no EBS extras, no Elastic IPs, no inbound rules.
