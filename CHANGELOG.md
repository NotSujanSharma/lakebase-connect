# Changelog

## 0.3.0

- Releases are now published to the VS Code Marketplace and GitHub automatically when a version tag is
  pushed, using Marketplace Trusted Publishing (no stored token).
- No changes to the extension's features.

## 0.2.0

First public release.

- Sign in to Databricks five ways: Azure service principal (client secret), Databricks service principal
  (OAuth M2M), your Microsoft account in VS Code, your Azure CLI login, or a Databricks CLI profile.
- Fetches Lakebase database credentials automatically (autoscaling endpoints and provisioned instances)
  and refreshes them about 10 minutes before they expire.
- Run SQL from any `.sql` editor with Ctrl+Enter / Cmd+Enter; results in the Lakebase output channel;
  Select Database, Cancel Query, Copy Last Result as CSV.
- Show Diagnostics: who you are really signed in as, environment variables that can interfere,
  certificate chains, credential expiry and a test query.
- Corporate networks: trust your company's root certificate file (PEM or DER) or the certificates
  installed on your computer, for Databricks, Microsoft sign-in and Postgres.
- MCP server for GitHub Copilot and other MCP clients: read-only by default, allow-listed connections,
  and a confirmation dialog for every write.
- Copy Fresh Token and Write pgpass Entry helpers for other tools.
