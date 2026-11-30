# SSL / Let's Encrypt Runbook For OCI

This runbook documents the safe SSL posture for DZ23 on Oracle Cloud
Infrastructure.

## Current Production Decision

As of the latest public check on 2026-07-06, these domains already serve valid
Let's Encrypt certificates:

- `https://www.dz23.com.br`, certificate valid until 2026-10-03.
- `https://dz23.com.br`, same public frontend certificate path as `www`.
- `https://api.dz23.com.br`, certificate valid until 2026-10-01.

The current deployment is behind the Coolify/proxy layer. Do not install a
second native Certbot/Nginx TLS terminator on the same host while Coolify is
owning ports `80` and `443`. Competing services on these ports can break
frontend, API, certificate renewal or HTTP challenge handling.

Use native Certbot only if the domain is deliberately moved away from the
Coolify/proxy TLS layer.

## Verify Current Certificate

From any trusted shell:

```bash
npm run smoke:tls
curl -I https://www.dz23.com.br
curl -I https://dz23.com.br
curl -I https://api.dz23.com.br/api/health
```

Expected:

- HTTP `200` or a controlled redirect for web roots.
- `Strict-Transport-Security` present.
- No certificate warning in the client.
- `npm run smoke:tls` passes for `www`, apex and API domains with at least 30
  days left before certificate expiry.

On the OCI instance, also verify who owns the ports:

```bash
sudo ss -tulpn | grep -E ':80|:443'
```

If the listener is Coolify, Traefik, Caddy, Docker proxy or the managed Nginx
used by Coolify, keep SSL managed there.

## OCI Network Security List / NSG

In Oracle Cloud Console:

1. Go to `Networking`.
2. Open the VCN used by the compute instance.
3. Open the public subnet security list or the Network Security Group attached
   to the instance.
4. Add ingress rules:

```text
Source CIDR: 0.0.0.0/0
IP Protocol: TCP
Destination Port Range: 80
Description: HTTP ACME challenge / redirect

Source CIDR: 0.0.0.0/0
IP Protocol: TCP
Destination Port Range: 443
Description: HTTPS public traffic
```

Do not expose private services such as PostgreSQL, Redis, MinIO console, Qdrant
or internal API routes.

## Ubuntu Firewall

Oracle Ubuntu images can have host firewall rules in addition to OCI network
rules.

If using `ufw`:

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw status verbose
```

If using iptables directly:

```bash
sudo iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
sudo iptables-save | sudo tee /etc/iptables/rules.v4 >/dev/null
```

Install persistence first if `/etc/iptables/rules.v4` does not exist:

```bash
sudo apt-get update
sudo apt-get install -y iptables-persistent
```

## Native Certbot Procedure

Use this section only after confirming Coolify/proxy is not managing TLS for
these domains.

Install Nginx and Certbot:

```bash
sudo apt-get update
sudo apt-get install -y nginx certbot python3-certbot-nginx
```

Create `/etc/nginx/sites-available/dz23`:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name dz23.com.br www.dz23.com.br;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name dz23.com.br www.dz23.com.br;

    ssl_certificate /etc/letsencrypt/live/dz23.com.br/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dz23.com.br/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" always;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_connect_timeout 30s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }
}
```

Enable the site:

```bash
sudo ln -s /etc/nginx/sites-available/dz23 /etc/nginx/sites-enabled/dz23
sudo nginx -t
sudo systemctl reload nginx
```

Issue the certificate:

```bash
sudo certbot --nginx -d dz23.com.br -d www.dz23.com.br
```

Validate renewal:

```bash
sudo certbot renew --dry-run
```

## Rollback

If native SSL setup conflicts with an existing proxy:

```bash
sudo systemctl stop nginx
sudo systemctl disable nginx
sudo ss -tulpn | grep -E ':80|:443'
```

Then redeploy or restart the intended Coolify/proxy service and re-run the
public checks.

## Safety Checklist

- Confirm DNS `A` records point to the intended OCI public IP.
- Confirm OCI ingress rules for `80` and `443`.
- Confirm host firewall allows `80` and `443`.
- Confirm only one service owns `80` and `443`.
- Confirm `certbot renew --dry-run` passes.
- Confirm public HTTPS checks pass after any change.
