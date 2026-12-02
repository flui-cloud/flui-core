# Security policy

## Reporting a vulnerability

Report vulnerabilities privately. Do not open a public issue.

- **GitHub**: open the repository's **Security** tab and choose **Report a vulnerability**.
- **Email**: [security@flui.cloud](mailto:security@flui.cloud).

Include the Flui version (`flui version`, or the version shown in the dashboard), what
you did, what happened, and what an attacker gains. A proof of concept helps. Do not
access data that is not yours, and stop as soon as you have shown the issue.

## What happens next

We read every report, assess it, and fix confirmed issues in a coming release, the most
severe first. We keep you informed until the fix is released, agree the disclosure date
with you, and credit you in the release notes unless you prefer otherwise. Security
releases are marked as such in the release notes.

Committed response and fix times are available under a support agreement.

## Supported versions

Security fixes go into the latest release. Update to it with `flui env upgrade` or from
the dashboard's **Updates** page.

## Scope

In scope: this repository (the Flui API and the `flui` CLI), the Flui dashboard, the
scripts Flui uses to prepare servers and clusters, and the catalog definitions that Flui
installs.

Out of scope: vulnerabilities in third-party software that Flui installs, unless Flui's
packaging or configuration makes them worse. Report those upstream, and tell us if a
Flui release should pick up the fix.
