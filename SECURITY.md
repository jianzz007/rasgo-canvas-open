# Security Policy

## Safe Deployment Defaults

- Rasgo Canvas Open Edition is designed for **local, single-user, or trusted-network** use.
- Default binding is `127.0.0.1`. Do **not** expose the local server directly to the public internet without adding HTTPS, reverse-proxy authentication, and strict CORS limits.
- Keep `.env`, `data/`, and third-party API keys strictly local. Never commit them to Git or paste them into public issues.
- Only connect custom model API endpoints and MCP clients that you trust.

## Reporting a Vulnerability

Please do **not** open a public issue for security vulnerabilities.
Email: **jianzz0508@gmail.com** with reproduction steps and the affected commit/version.
