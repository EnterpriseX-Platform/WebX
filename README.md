# WebX Community

WebX is a multi-tenant content management system. Editors work in one Studio; a control plane keeps
accounts, workspaces and the audit trail; each workspace has its own content engine.

This repository is the Community edition. It is published as snapshots: each commit is one release of the
whole tree and carries no development history.

To propose a change or report a problem, see [CONTRIBUTING.md](CONTRIBUTING.md); to report a vulnerability, see
[SECURITY.md](SECURITY.md).

## What is here

| Folder | What it is |
|---|---|
| `webx-studio/` | Studio, the editing application (Next.js) |
| `webx-control/` | The control plane: sign-in, workspaces, audit, form submissions (Rust) |
| `rust-engine/` | A content engine written in Rust |
| `strapi-cms/` | A content engine built on Strapi |
| `webx-agent/` | The worker that runs the assistant's background jobs (Rust) |
| `content-model/` | The content types the engines share |
| `cli-webx/`, `mcp-webx/`, `shared/` | A command-line client, an MCP server, and the client code both use |
| `litellm/` | The model gateway's configuration |
| `e2e/support/` | A stand-in sign-in provider that Studio's tests use |

Most folders have their own README with what they need and how to run and test them.

A fresh install has no demo content, and Studio's page builder offers the built-in set of blocks. Two
settings are a deployment's own, in the environment of `strapi-cms` and of `webx-control`:
`WEBX_DEFAULT_TENANT` (the default workspace; without it, the first one created) and `WEBX_REF_PREFIX`
(what a form's reference number begins with; without it, `REF`).

Not in this edition yet: the public site renderer, the WordPress engine, the browser tests and the Docker
Compose deployment files. Some READMEs still point to documents, tools and tests that are not published.

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The software is provided as it is, without warranty or support of any kind, as the licence says.
