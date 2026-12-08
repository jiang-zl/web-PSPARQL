# web-PSPARQL

web-PSPARQL is an open-source workbench for distributed SPARQL. It uses the **PSParQL HTTP-API** for loading graphs, configuring MPI, executing queries, and retrieving results. The web server serves the interface and forwards requests to the configured PSParQL endpoint. [Core project](https://github.com/jiang-zl/PSParQL) · [HTTP-API contract](https://github.com/jiang-zl/PSParQL/blob/master/HTTP-API/openapi.yaml)

## Install with uv

On the Linux machine that will run the web application, install uv if needed, then clone the repository. These package commands are for Ubuntu or Debian. uv uses Python 3.12 and installs the dependencies from `uv.lock`. [uv installation](https://docs.astral.sh/uv/getting-started/installation/) · [Locking and syncing](https://docs.astral.sh/uv/concepts/projects/sync/)

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git iproute2 openssl
curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"

git clone https://github.com/jiang-zl/web-PSPARQL.git "$HOME/web-PSPARQL"
cd "$HOME/web-PSPARQL"
unset UV_DEFAULT_INDEX UV_INDEX_URL
uv sync --locked
```

For a local check when PSParQL is on the same machine, run the workbench in the foreground and open `http://127.0.0.1:5174/`. The upstream must support the workspace operations in PSParQL HTTP API 3.1.

```bash
PSPARQL_API_URL=http://127.0.0.1:8080 uv run --locked uvicorn serve:app --host 127.0.0.1 --port 5174
```

## Public deployment with FRP

The PSParQL HTTP service stays on the private network. Run `frpc` on the Docker host or inside the Hadoop `master` container. Run `frps`, web-PSPARQL and Nginx on the public server.

| Machine | Process | Address and purpose |
| --- | --- | --- |
| Private Hadoop machine or Docker host | `frpc` | Connects to the private HTTP API on TCP **8080** and dials the public server on TCP **7000**. |
| Public server | `frps` | Receives `frpc` on TCP **7000** and makes the API available at **127.0.0.1:18080**. |
| Public server | Uvicorn | Serves the workbench at **127.0.0.1:5174** and sends API requests to **127.0.0.1:18080**. |
| Public server | Nginx | Serves the browser over HTTPS on TCP **443**. TCP **80** is used for certificate issuance and HTTP redirects. |

The public firewall should allow TCP **7000** from the Hadoop machine's egress address where possible, plus **80/443** for the site. Ports **18080** and **5174** stay on loopback. This guide assumes Ubuntu or Debian on the public server for the Nginx and Certbot commands. Replace `203.0.113.20` with your public server IP, `deploy` with its SSH account, and `demo.example.org` with the DNS name for your site.

### 1. Install FRP on both machines

Use the same release on the public server and wherever you will run `frpc`. The commands below verify the Linux archive against the published release checksum. [FRP v0.72.0 release](https://github.com/fatedier/frp/releases/tag/v0.72.0)

```bash
(
  set -eu
  frp_version=0.72.0
  case "$(uname -m)" in
    x86_64)
      frp_arch=amd64
      frp_sha=daf719b32ca2778770bb92955e231a07414d754378b9af328aa2642862479804
      ;;
    aarch64|arm64)
      frp_arch=arm64
      frp_sha=02180b857480302fd934e9ddbd50fe2f73229f99062f88756abc6de9df5e95cf
      ;;
    *) echo "Choose the FRP archive for $(uname -m) from the release page."; exit 1 ;;
  esac
  frp_tmp=$(mktemp -d)
  trap 'rm -r -- "$frp_tmp"' EXIT
  frp_asset=$(printf 'frp_%s_linux_%s' "$frp_version" "$frp_arch")
  curl -fL "https://github.com/fatedier/frp/releases/download/v$frp_version/$frp_asset.tar.gz" \
    -o "$frp_tmp/$frp_asset.tar.gz"
  printf '%s  %s\n' "$frp_sha" "$frp_tmp/$frp_asset.tar.gz" | sha256sum -c -
  tar -xzf "$frp_tmp/$frp_asset.tar.gz" -C "$frp_tmp"
  install -d "$HOME/.local/bin"
  install -m 755 "$frp_tmp/$frp_asset/frps" "$frp_tmp/$frp_asset/frpc" "$HOME/.local/bin/"
)
```

### 2. Start frps on the public server

Run this configuration step once. It creates a shared token and a TLS certificate that the client pins as its trust anchor. Keep the token and private key in the restricted configuration directory. [FRP server configuration](https://gofrp.org/en/docs/reference/server-configures/) · [FRP TLS](https://gofrp.org/en/docs/features/common/network/network-tls/)

```bash
frp_dir="$HOME/.config/web-psparql/frp"
install -d -m 700 "$frp_dir"
(
  set -e
  umask 077
  if [ ! -s "$frp_dir/token" ]; then
    openssl rand -hex 32 > "$frp_dir/token"
  fi
  if [ ! -e "$frp_dir/frps.key" ] && [ ! -e "$frp_dir/frps.crt" ]; then
    openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 365 \
      -subj '/CN=psparql-frps' -addext 'subjectAltName=DNS:psparql-frps' \
      -keyout "$frp_dir/frps.key" -out "$frp_dir/frps.crt"
  fi
  cat > "$frp_dir/frps.toml" <<EOF
bindAddr = "0.0.0.0"
bindPort = 7000
proxyBindAddr = "127.0.0.1"
allowPorts = [{ single = 18080 }]

auth.method = "token"
auth.tokenSource.type = "file"
auth.tokenSource.file.path = "$frp_dir/token"

transport.tls.force = true
transport.tls.certFile = "$frp_dir/frps.crt"
transport.tls.keyFile = "$frp_dir/frps.key"
EOF
)

"$HOME/.local/bin/frps" verify -c "$frp_dir/frps.toml" && {
  nohup "$HOME/.local/bin/frps" -c "$frp_dir/frps.toml" \
    >> "$frp_dir/frps.log" 2>&1 </dev/null &
  echo "$!" > "$frp_dir/frps.pid"
}
tail -n 20 "$frp_dir/frps.log"
```

### 3. Start frpc next to the private HTTP API

Choose the local address from the machine running `frpc`. On the Docker host, list the container's network addresses and select one the host can reach. Inside the Hadoop `master` container, use `127.0.0.1`.

```bash
# Docker host only
docker inspect --format '{{range $name, $net := .NetworkSettings.Networks}}{{println $name $net.IPAddress}}{{end}}' master
```

Set `psparql_host` to that container address or to `127.0.0.1` inside the container. Confirm the API responds before starting the tunnel. If `/resources/` returns 404, update the private PSParQL HTTP service first. [PSParQL upgrade instructions](https://github.com/jiang-zl/PSParQL#update-a-running-installation)

```bash
psparql_host=172.18.0.2
curl -fsS --noproxy '*' "http://$psparql_host:8080/resources/"
```

Copy the token and public certificate from the public server using SSH or your usual secure file transfer. The private key stays on the public server. [FRP client configuration](https://gofrp.org/en/docs/reference/client-configures/)

```bash
public_ip=203.0.113.20
public_user=deploy
frp_dir="$HOME/.config/web-psparql/frp"
install -d -m 700 "$frp_dir"
scp "$public_user@$public_ip:.config/web-psparql/frp/token" \
    "$public_user@$public_ip:.config/web-psparql/frp/frps.crt" "$frp_dir/"

(
  umask 077
  chmod 600 "$frp_dir/token"
  cat > "$frp_dir/frpc.toml" <<EOF
serverAddr = "$public_ip"
serverPort = 7000
loginFailExit = false

auth.method = "token"
auth.tokenSource.type = "file"
auth.tokenSource.file.path = "$frp_dir/token"

transport.tls.enable = true
transport.tls.trustedCaFile = "$frp_dir/frps.crt"
transport.tls.serverName = "psparql-frps"

[[proxies]]
name = "psparql-api"
type = "tcp"
localIP = "$psparql_host"
localPort = 8080
remotePort = 18080
EOF
)

"$HOME/.local/bin/frpc" verify -c "$frp_dir/frpc.toml" && {
  nohup "$HOME/.local/bin/frpc" -c "$frp_dir/frpc.toml" \
    >> "$frp_dir/frpc.log" 2>&1 </dev/null &
  echo "$!" > "$frp_dir/frpc.pid"
}
tail -n 20 "$frp_dir/frpc.log"
```

Back on the **public server**, check that the tunnel serves the API:

```bash
ss -ltnp 'sport = :18080'
curl -fsS --noproxy '*' http://127.0.0.1:18080/resources/
curl -fsS --noproxy '*' 'http://127.0.0.1:18080/load_db/?database=lubm100m'
```

The listener should be `127.0.0.1:18080`. The second request returns the existing database status. A ready database can be queried through the tunnel immediately.

### 4. Start web-PSPARQL on the public server

From the repository cloned in the installation step, start Uvicorn in the background:

```bash
cd "$HOME/web-PSPARQL"
unset UV_DEFAULT_INDEX UV_INDEX_URL
mkdir -p .run
PSPARQL_API_URL=http://127.0.0.1:18080 nohup uv run --locked uvicorn serve:app \
  --host 127.0.0.1 --port 5174 --timeout-graceful-shutdown 30 \
  >> .run/web.log 2>&1 </dev/null &
echo "$!" > .run/web.pid
```

Once Uvicorn is listening, verify the workbench and its proxied API:

```bash
tail -n 20 .run/web.log
curl -fsS --noproxy '*' -o /dev/null http://127.0.0.1:5174/
curl -fsS --noproxy '*' http://127.0.0.1:5174/api/resources/
```

### 5. Publish the HTTPS site with Nginx

Point `demo.example.org` at the public server before issuing its certificate. The example protects the shared workspace with a browser login. Its upload and query timeouts also allow long-running graph operations. [Nginx proxy directives](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

```bash
sudo apt-get update
sudo apt-get install -y nginx apache2-utils certbot python3-certbot-nginx
sudo htpasswd -c /etc/nginx/web-psparql.htpasswd demo
sudo chown root:www-data /etc/nginx/web-psparql.htpasswd
sudo chmod 640 /etc/nginx/web-psparql.htpasswd

sudo tee /etc/nginx/sites-available/web-psparql >/dev/null <<'NGINX'
server {
    listen 80;
    server_name demo.example.org;

    auth_basic "web-PSPARQL";
    auth_basic_user_file /etc/nginx/web-psparql.htpasswd;
    client_max_body_size 256m;

    location / {
        proxy_pass http://127.0.0.1:5174;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Authorization "";
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
    }
}
NGINX

sudo ln -s /etc/nginx/sites-available/web-psparql /etc/nginx/sites-enabled/web-psparql
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d demo.example.org --redirect
```

After HTTPS is active, open `https://demo.example.org/` and sign in as `demo`. To verify the whole route, run `curl -fsS --user demo https://demo.example.org/api/resources/` from another machine. The `htpasswd -c` command creates the password file on first setup. Omit `-c` when updating or adding accounts. If you increase the PSParQL upload limit, adjust `client_max_body_size` as needed.

## Inspect, stop and restart web-PSPARQL

On the public server, use the PID file, listener and log to find the process:

```bash
cd "$HOME/web-PSPARQL"
ps -ww -p "$(cat .run/web.pid)" -o pid,ppid,stat,args
ss -ltnp 'sport = :5174'
tail -n 30 .run/web.log
```

Stop the saved launcher only if its command line matches this workbench. uv forwards the termination signal to Uvicorn.

```bash
web_pid=$(cat .run/web.pid)
if ps -ww -p "$web_pid" -o args= | grep -Fq 'uvicorn serve:app --host 127.0.0.1 --port 5174'; then
  kill -TERM "$web_pid"
fi
ss -ltnp 'sport = :5174'
```

If the PID file is missing, find the Uvicorn PID in the `ss` output and check its command with `ps -ww -p PID -o args=` before sending `kill -TERM PID`. When the listener is gone, rerun the `nohup` command in [Start web-PSPARQL on the public server](#4-start-web-psparql-on-the-public-server). If deploying a newer revision, first run `git pull --ff-only && uv sync --locked` in the repository using the project index. FRP and PSParQL can keep running during this web-only restart. The database snapshots stay with PSParQL.

For a tunnel restart, check the saved `frps.pid` or `frpc.pid` in `$HOME/.config/web-psparql/frp` on its own host. Use `ps -ww -p PID -o args=` to confirm the process, send `kill -TERM PID`, then rerun the matching FRP launch command with the existing configuration and token.

## Run the demo

1. Select **Import graph**. Choose an HDFS URI or upload the single small file [example.nt](examples/example.nt).
2. Choose a node count and thread count. Expand **Per-node thread settings** to override individual nodes. The coordinator is included in the count.
3. Start the import. After **Graph ready**, open the editor. Add [labels.rq](examples/labels.rq) and [topics.rq](examples/topics.rq) together using **Add files**, or type a query. Run a file from the query library. Each of these two example queries returns one match.
4. Review the result rows, match count, execution time and MPI configuration. Use the paging controls for larger results or download the full JSON. **History** reopens results from the latest 20 completed queries across all users of the API.

Use **Configure** on a ready database to apply new execution settings to its saved snapshot. **Pause** releases an idle MPI session and **Resume** reopens it. **Manage storage** lists imported graphs by last query and shows eligible snapshots you can remove. Pause keeps the snapshot. Removal frees the generated snapshot and preserves the original HDFS source. Keep your original local file if you plan to re-import a browser-uploaded graph.

The library includes LUBM Q1–Q7 and YAGO2 templates. Put custom LUBM templates named `LUBM_Q1.rq` through `LUBM_Q7.rq` in `~/datasets/lubmquery` on the web host, or set `PSPARQL_LUBM_QUERIES` to their directory before launching Uvicorn. Batch-imported query files are saved by database in the current browser.

## Attribution

When using web-PSPARQL in a publication, credit both the web workbench and the PSParQL HTTP-API it uses. The SPARQL engine, MPI runtime and HDFS data loading are provided by [PSParQL](https://github.com/jiang-zl/PSParQL). The YAGO2 presets come from the PSParQL workload templates. This workbench is licensed under [Apache-2.0](LICENSE).
