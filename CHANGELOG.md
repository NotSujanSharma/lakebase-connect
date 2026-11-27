# Changelog

## 0.4.0

- **Sidebar**: a Lakebase view in the activity bar with your connections, their sign-in mode and status,
  and buttons to add, connect, disconnect, edit, delete and diagnose them.
- **Schema browser**: expand a connected connection into databases, schemas, tables and views, and
  columns (types, primary keys, not null). Preview a table's first 100 rows, start a query for it, or copy
  its name.
- **Results grid**: query results now appear in a Lakebase Results panel, with a tab per statement,
  sortable columns, Copy as CSV, a Cancel button and clearer errors. The text log stays in the Lakebase
  output channel (setting `lakebaseConnect.resultsView`).
- **Connection form**: adding or editing a connection opens a form instead of a series of prompts, with
  Browse for the endpoint, Test Connection with the result shown inline, and Save & Connect.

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
