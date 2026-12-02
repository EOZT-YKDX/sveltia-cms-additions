#!/bin/bash
# Run the live test of the GitLab adapter against a local GitLab CE in Docker: start it over HTTPS
# with a self-signed certificate, give the root user an access token, then run `gitlab.mjs`, which
# seeds it and tests the service against it. GitLab takes a few minutes to start and about 4 GB of
# memory. Pass `--keep` to leave the container running afterwards, e.g. to look into a failure or
# to run `gitlab.mjs` again, which reuses the users, groups and project but makes new tokens;
# otherwise it’s removed.
set -euo pipefail

cd "$(dirname "$0")/../.."

KEEP=${1:-}
NAME=sveltia-additions-gitlab
PORT=3445
ROOT_TOKEN=glpat-sveltia-live-root-0123456789
CERTS=$(mktemp -d)

# Remove the container however the script ends, unless it’s kept
cleanup() {
  rm -rf "$CERTS"

  if [ "$KEEP" != "--keep" ]; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
  fi
}

trap cleanup EXIT

if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj /CN=localhost \
    -addext subjectAltName=DNS:localhost \
    -keyout "$CERTS/localhost.key" -out "$CERTS/localhost.crt" 2>/dev/null
  docker create --name "$NAME" -p "127.0.0.1:$PORT:$PORT" --shm-size 256m \
    -e GITLAB_OMNIBUS_CONFIG="external_url 'https://localhost:$PORT'
      letsencrypt['enable'] = false
      gitlab_rails['initial_root_password'] = 'Zq7vR2mXk9pLw4Tn8sYe'
      prometheus_monitoring['enable'] = false
      puma['worker_processes'] = 0
      sidekiq['concurrency'] = 5" \
    gitlab/gitlab-ce:latest >/dev/null
  # The certificate is in place before GitLab configures itself on its first start
  docker cp "$CERTS/." "$NAME:/etc/gitlab/ssl/"
  docker start "$NAME" >/dev/null
fi

echo 'Waiting for GitLab to start…'

started=
for _ in $(seq 120); do
  if [ "$(curl -sk -o /dev/null -w '%{http_code}' "https://localhost:$PORT/users/sign_in")" = 200 ]; then
    started=1
    break
  fi

  # A container that exited, e.g. because GitLab refused its configuration, won’t start
  if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
    docker logs --tail 20 "$NAME" >&2 || true
    break
  fi

  sleep 5
done

if [ -z "$started" ]; then
  echo 'GitLab didn’t start' >&2
  exit 1
fi

# A root access token, which `gitlab.mjs` seeds the instance with, replaced once it has expired on a
# kept container
docker exec "$NAME" gitlab-rails runner "
  user = User.find_by_username('root')
  existing = PersonalAccessToken.find_by_token('$ROOT_TOKEN')
  existing.destroy! if existing && !existing.active?
  unless existing&.active?
    token = user.personal_access_tokens.build(
      name: 'live-test', scopes: %w[api sudo admin_mode], expires_at: 30.days.from_now,
      organization: user.organizations.first || Organizations::Organization.first
    )
    token.set_token('$ROOT_TOKEN')
    token.save!
  end
" >/dev/null

NODE_TLS_REJECT_UNAUTHORIZED=0 node --no-warnings scripts/live/gitlab.mjs "$PORT" "$ROOT_TOKEN"
