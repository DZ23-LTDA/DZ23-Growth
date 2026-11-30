#!/usr/bin/env sh
set -eu

source_commit="${1:?exact 40-character source commit is required}"
image_tag="${2:?immutable verifier image tag is required}"

if [ "${#source_commit}" -ne 40 ]; then
  echo "Source commit must be exactly 40 lowercase hexadecimal characters." >&2
  exit 2
fi
case "$source_commit" in
  *[!0-9a-f]*)
    echo "Source commit must be exactly 40 lowercase hexadecimal characters." >&2
    exit 2
    ;;
esac

expected_image_tag="dz23-rotation-verifier:$source_commit"
if [ "$image_tag" != "$expected_image_tag" ]; then
  echo "Verifier image tag must use dz23-rotation-verifier:<exact-source-commit>." >&2
  exit 2
fi

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/../.." && pwd)"
backend_context="$repo_root/backend"
dockerfile="$backend_context/Dockerfile"

if [ ! -f "$dockerfile" ] || [ ! -f "$backend_context/package.json" ]; then
  echo "Backend Docker build context is incomplete." >&2
  exit 2
fi

docker build \
  --target rotation-verifier \
  --label "org.opencontainers.image.revision=$source_commit" \
  --file "$dockerfile" \
  --tag "$image_tag" \
  "$backend_context"

image_id="$(docker image inspect "$image_tag" --format '{{.Id}}')"
image_user="$(docker image inspect "$image_tag" --format '{{.Config.User}}')"
image_revision="$(docker image inspect "$image_tag" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"

case "$image_id" in
  sha256:????????????????????????????????????????????????????????????????)
    ;;
  *)
    echo "Built verifier image does not have an immutable local image id." >&2
    exit 1
    ;;
esac

if [ "$image_user" != "node" ] || [ "$image_revision" != "$source_commit" ]; then
  echo "Built verifier image identity does not match the requested source." >&2
  exit 1
fi

for runner in \
  core stripe meta-whatsapp evolution ai-providers oauth email \
  platform web-push
do
  docker run --rm --entrypoint test "$image_id" -f "/app/dist/scripts/rotation-verifier-${runner}-run.js"
done

printf '{"ok":true,"imageId":"%s","sourceCommit":"%s","user":"node","context":"backend"}\n' \
  "$image_id" "$source_commit"
