# Security policy

## Supported versions

| Version | Supported          |
| ------- | ------------------ |
| latest  | :white_check_mark: |

Only the latest released version receives security updates.

## Reporting a vulnerability

If you discover a security vulnerability in mono-talk, please report it responsibly.

**Do not open a public GitHub issue for security vulnerabilities.**

Instead, send an email to **zumik3@gmail.com** with:

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

## Response timeline

- **Acknowledgment**: within 48 hours
- **Initial assessment**: within 1 week
- **Fix or mitigation**: depends on severity, typically within 2 weeks for critical issues

## Scope

This policy applies to the mono-talk repository: the HTTP API (`apps/api`), the
web client (`apps/web`), the shared wire contract (`packages/shared`) and the
deployment assets in this repository.

In scope in particular:

- Authentication, sessions, CSRF handling and the allowlist;
- LiveKit token issuance, room membership and revocation;
- API input validation and response-contract enforcement;
- Client-side audio handling and permission prompts;
- Configuration shipped in this repository (Compose files, nginx, environment names).

Out of scope:

- Third-party dependencies - report those to their respective maintainers;
- An operator's own infrastructure (hostnames, TLS certificates, TURN
  credentials, cloud accounts) that is not part of this repository.
