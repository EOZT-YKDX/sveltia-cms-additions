#!/bin/bash
# Run the live test of the Gitea and Forgejo adapter against local instances in Docker: start a
# Gitea and a Forgejo over HTTPS with self-signed certificates, seed them with bot accounts, an
# organization and repositories, then run `gitea.mjs` against each. Pass `--keep` to leave the
# containers running afterwards, e.g. to look into a failure; otherwise they’re removed.
set -euo pipefail

cd "$(dirname "$0")/../.."

KEEP=${1:-}
INSTANCES=("gitea gitea/gitea:1.25 3443 gitea" "forgejo codeberg.org/forgejo/forgejo:15 3444 forgejo")

# Start an instance and wait until its API answers
start() {
  local id=$1 image=$2 port=$3 bin=$4 name=sveltia-additions-$1

  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -p "127.0.0.1:$port:3000" \
    -e GITEA__security__INSTALL_LOCK=true \
    -e GITEA__database__DB_TYPE=sqlite3 \
    -e "GITEA__server__ROOT_URL=https://localhost:$port/" \
    -e GITEA__server__PROTOCOL=https \
    -e GITEA__server__CERT_FILE=/data/cert.pem \
    -e GITEA__server__KEY_FILE=/data/key.pem \
    -e GITEA__service__DISABLE_REGISTRATION=true \
    "$image" >/dev/null
  sleep 3
  docker exec "$name" sh -c "cd /data && $bin cert --host localhost >/dev/null 2>&1 && chown 1000:1000 /data/*.pem"
  docker restart "$name" >/dev/null

  for _ in $(seq 30); do
    curl -skf "https://localhost:$port/api/v1/version" >/dev/null && return
    sleep 1
  done

  echo "$id didn’t start" >&2
  exit 1
}

# Seed an instance: a site admin (`admin` is reserved on Forgejo), the two bots, a user who is a
# public member of the organization and one who is a private member, and two private repositories
# the bots are collaborators on
seed() {
  local id=$1 port=$3 bin=$4 name=sveltia-additions-$1 api=https://localhost:$3/api/v1
  local admin=(-sk -u siteadmin:admin-pass-123 -H Content-Type:application/json)

  for user in siteadmin:admin-pass-123:--admin cms-editor:editor-pass-123: \
    cms-viewer:viewer-pass-123: ada:ada-pass-1234: grace:grace-pass-123:; do
    IFS=: read -r login password flag <<<"$user"
    docker exec -u git "$name" "$bin" admin user create --username "$login" \
      --password "$password" --email "$login@example.com" $flag \
      --must-change-password=false >/dev/null
  done

  curl "${admin[@]}" -X POST "$api/orgs" -d '{"username":"acme","visibility":"public"}' -o /dev/null

  for repo in site other; do
    curl "${admin[@]}" -X POST "$api/orgs/acme/repos" \
      -d "{\"name\":\"$repo\",\"auto_init\":true,\"private\":true}" -o /dev/null
    curl "${admin[@]}" -X PUT "$api/repos/acme/$repo/collaborators/cms-editor" \
      -d '{"permission":"write"}' -o /dev/null
    curl "${admin[@]}" -X PUT "$api/repos/acme/$repo/collaborators/cms-viewer" \
      -d '{"permission":"read"}' -o /dev/null
  done

  # The editor bot as an admin of a repository, which the setup refuses
  curl "${admin[@]}" -X PUT "$api/repos/acme/site/collaborators/siteadmin" \
    -d '{"permission":"admin"}' -o /dev/null

  local team

  team=$(curl "${admin[@]}" -X POST "$api/orgs/acme/teams" \
    -d '{"name":"members","permission":"read","units":["repo.code"]}' |
    node -e 'process.stdin.on("data", (d) => process.stdout.write(String(JSON.parse(d).id)))')
  curl "${admin[@]}" -X PUT "$api/teams/$team/members/ada" -o /dev/null
  curl "${admin[@]}" -X PUT "$api/teams/$team/members/grace" -o /dev/null
  curl -sk -u ada:ada-pass-1234 -X PUT "$api/orgs/acme/public_members/ada" -o /dev/null
}

status=0

for instance in "${INSTANCES[@]}"; do
  read -r id image port bin <<<"$instance"
  start "$id" "$image" "$port" "$bin"
  seed "$id" "$image" "$port" "$bin"
  NODE_TLS_REJECT_UNAUTHORIZED=0 node --no-warnings scripts/live/gitea.mjs "$id" "$port" || status=1
done

if [ "$KEEP" != "--keep" ]; then
  for instance in "${INSTANCES[@]}"; do
    read -r id _ <<<"$instance"
    docker rm -f "sveltia-additions-$id" >/dev/null
  done
fi

exit $status
