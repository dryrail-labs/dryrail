# Security Policy

## Supported Versions

| Version        | Supported                        |
| -------------- | -------------------------------- |
| `0.x` (`main`) | Yes (active pre-1.0 development) |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, credential leaks, or bypasses of the transactional shadow/commit isolation boundary.

Report vulnerabilities privately to the maintainers via GitHub Private Vulnerability Reporting (Security Advisories) or by contacting `cristiancitoconesa@gmail.com` with:

1. Affected package(s) and version / commit SHA.
2. Minimal reproduction steps or failing invariant test.
3. Expected vs. actual security impact (e.g., upstream write leak in `shadow` mode, `$ref` cross-branch injection, or secret disclosure).

We will acknowledge receipt within 48 hours and provide a remediation plan or coordinated disclosure timeline.

## Secret Hygiene

- Never commit `.env` files, Stripe keys (`sk_test_*`, `sk_live_*`), Gemini keys (`AIza*`, `GEMINI_API_KEY`), HubSpot tokens (`pat-*`), or Neon API keys.
- All PRs and local commits are gated by `gitleaks` (CI) and `scripts/check-secrets.mjs` (`pre-commit`).
