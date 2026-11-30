# Security policy

Spndr holds provider API keys and sits on the path of every request your local apps send to a model.
Please report security problems privately.

## Reporting a problem

Please don't open a public issue. Report it privately instead:

- [Report a vulnerability on GitHub](https://github.com/ghostbytestudios/Spendgate/security/advisories/new), or
- email ghxstbytestudios@gmail.com with "Security" in the subject.

The repository may be renamed from Spendgate to Spndr. GitHub redirects the old URL.

Say what you found, the version (`spndr --version`), your system, and the steps to reproduce it. Remove
API keys and `spndr_` tokens before you paste anything. We'll reply within a week.

## What counts

We especially want to hear about anything that lets:

- a provider key leave the machine for anywhere except that provider (or a test upstream you set yourself)
- a provider key or request body land in the sqlite log, the daemon log, or the web UI
- a request succeed after its app has passed a spend cap
- a process that is not on this machine connect to the daemon
- an app token be recovered from the database

`SPNDR_KEYSTORE=memory` and `SPNDR_UPSTREAM_*` are test hooks. They are not production settings.

## Supported versions

Only the newest release gets security fixes.
