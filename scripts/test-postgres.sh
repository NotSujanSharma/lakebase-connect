#!/usr/bin/env bash
# Starts a throwaway Postgres with TLS (self-signed CA) for the integration tests,
# then prints the LBC_IT_* variables to export. Needs Postgres server binaries and openssl.
#
#   scripts/test-postgres.sh /tmp/lbc-pg [port]
#   scripts/test-postgres.sh /tmp/lbc-pg stop
set -euo pipefail

dir=${1:?usage: test-postgres.sh <empty-dir> [port|stop]}
port=${2:-55432}
bin=${PG_BIN:-$(pg_config --bindir 2>/dev/null || ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}

if [[ "$port" == "stop" ]]; then
  "$bin/pg_ctl" -D "$dir/data" -m fast stop
  exit 0
fi

mkdir -p "$dir/tls"
(
  cd "$dir/tls"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 7 -subj "/CN=Lakebase Connect Test CA" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null
  # lakebase.private.test never resolves: the host IP address tests connect to it by IP.
  printf 'subjectAltName=DNS:localhost,DNS:lakebase.private.test,IP:127.0.0.1\n' > ext.cnf
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.crt -days 7 -extfile ext.cnf 2>/dev/null
  chmod 600 server.key
)

admin_pw=$(openssl rand -hex 16)
echo "$admin_pw" > "$dir/admin-pw"
"$bin/initdb" -D "$dir/data" -U postgres --auth=scram-sha-256 --pwfile="$dir/admin-pw" >/dev/null
cat >> "$dir/data/postgresql.conf" <<EOF
port = $port
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
ssl = on
ssl_cert_file = '$dir/tls/server.crt'
ssl_key_file = '$dir/tls/server.key'
EOF
cat > "$dir/data/pg_hba.conf" <<EOF
hostssl all all 127.0.0.1/32 scram-sha-256
host    all all 127.0.0.1/32 reject
EOF
"$bin/pg_ctl" -D "$dir/data" -l "$dir/server.log" -w start >/dev/null

# A long JWT-shaped password, like a Lakebase token.
user=11111111-2222-3333-4444-555555555555
node -e 'const b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url");process.stdout.write(b({alg:"RS256"})+"."+b({sub:"spn",pad:"x".repeat(1100)})+"."+"s".repeat(300))' > "$dir/token"
token=$(cat "$dir/token")

PGPASSWORD="$admin_pw" psql "host=127.0.0.1 port=$port user=postgres dbname=postgres sslmode=require" -q -v ON_ERROR_STOP=1 <<EOF
CREATE ROLE "$user" LOGIN PASSWORD '$token';
CREATE DATABASE databricks_postgres OWNER "$user";
CREATE DATABASE other_db OWNER "$user";
EOF
PGPASSWORD="$token" psql "host=127.0.0.1 port=$port dbname=databricks_postgres user=$user sslmode=verify-full sslrootcert=$dir/tls/ca.pem" -q -v ON_ERROR_STOP=1 <<'EOF'
CREATE TABLE public.items (id serial PRIMARY KEY, name text NOT NULL, note text, created timestamptz DEFAULT now());
COMMENT ON TABLE public.items IS 'test items';
CREATE INDEX items_name_idx ON public.items (name);
INSERT INTO public.items (name) SELECT 'item ' || g FROM generate_series(1, 50) g;
CREATE SCHEMA sales;
CREATE TABLE sales.orders (order_id bigint PRIMARY KEY, amount numeric(10,2));
CREATE SEQUENCE public.s;
EOF

cat <<EOF
export LBC_IT_PORT=$port
export LBC_IT_CA=$dir/tls/ca.pem
export LBC_IT_USER=$user
export LBC_IT_TOKEN_FILE=$dir/token
EOF
