# Security policy

## Reporting a vulnerability

Please report it privately: open the repository's
[Security tab](https://github.com/ComchanNet/atalaya-ce/security) and choose **Report a
vulnerability**. Only the maintainers can read the report. Do not open a public issue or pull request
for it.

It helps to include:

- the version (`YY.MM.CC`, shown next to each edge, or the image's
  `org.opencontainers.image.version` label), and whether it is the server or the edge;
- what someone could do with it, and what access they need first;
- the steps, or a short proof of concept against your own installation.

Leave out real passwords, edge keys and other people's data. Please do not test against installations
or repeaters that are not yours.

You will be told whether the report is confirmed and what happens next. Once a fix is published, an
advisory describes the problem, and credits you if you like.

## Supported versions

Fixes go into the newest version. There are no older branches: to get a fix, upgrade the server,
then the edges. [Operating Atalaya](docs/operations.md#upgrades) says how.

## What is known

The [security review](docs/security-review.md) lists the controls Atalaya relies on, what they do not
cover, and what was accepted and why.
