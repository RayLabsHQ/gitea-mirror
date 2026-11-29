# Security policy

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**, or go to https://github.com/RayLabsHQ/gitea-mirror/security/advisories/new. Please do not open a public issue for it.

Fixes ship in a new release. Older releases are not patched.

## How the app is used

Gitea Mirror is a self-hosted tool. One person usually runs it on a private network, such as a NAS or a home server, often with a single account and no public address. Sign-up closes once the first account exists, unless `AUTH_ALLOW_SIGNUP=true` is set.

Judge a finding in that setting. What matters is what an attacker gains there, not whether a rule from a multi-user service on the open internet is broken.

## What a report needs

- Who the attacker is: someone with no account, a second account on the instance, or someone on the same network.
- What they gain: data they could not otherwise read, change or destroy.
- Steps that work on the latest release with the default settings, or the setting the problem needs.
- A severity that matches that impact.

## What gets closed without an advisory

- Findings that need an account on the instance and lose nothing the app would have kept.
- Output from a scanner or an AI tool that was not checked against how the app behaves.
- Missing hardening with no shown impact, such as headers or rate limits.
- Problems in a deployment's own setup: the reverse proxy, an exposed port, a weak password.

These can still be fixed as normal changes. They do not get a CVE, and a request for one on a report like this will be declined.

Reports that show real impact are welcome, and reporters are credited in the advisory.
