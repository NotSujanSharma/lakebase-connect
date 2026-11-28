# Changelog

## 0.6.2

- The results panel no longer shows the word "null" under an error message that has no hint, such as
  most Postgres errors.

## 0.6.1

- The sidebar no longer collapses a database's schemas and tables the first time you run a query on
  that database. Connections and databases still open by themselves when they connect.

## 0.6.0

- **Host IP address (hostaddr)** for private link: set it under More options in the connection form and
  the extension connects to that IP instead of looking up the Postgres host name. TLS still checks the
  host name, like `hostaddr` in psql. Show Diagnostics and Check Certificates connect through it too.

## 0.5.0

- **Run the statement under the cursor**: Ctrl+Enter (Cmd+Enter) now runs the selection or the statement
  under the cursor instead of the whole file, and a **▶ Run** link sits above every statement.
  **Run All** (Ctrl+Shift+Enter / Cmd+Shift+Enter) runs the whole file. The statement that ran is
  highlighted, and Postgres errors are underlined at the position they occurred. Set
  `lakebaseConnect.runWithoutSelection` to `file` for the old behaviour.
- **Each SQL file remembers its connection and database**, shown on its first line and in the status bar.
  Several connections and databases can be open at once, each with its own session, so a dev file and a
  prod file can run side by side. Choose Connection for This File changes it.
- **Autocomplete and hover** from the live schema: schemas, tables, views and columns (through aliases
  too), with column types, keys and defaults on hover.
- **Query history** in the sidebar: open, run again, copy, search or delete past queries. Stored only on
  this computer, without results, with passwords in SQL masked.
- Passwords in SQL such as `PASSWORD '...'` are now also masked in the Lakebase output log.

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
