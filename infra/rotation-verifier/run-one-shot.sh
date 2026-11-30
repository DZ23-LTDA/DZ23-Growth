#!/usr/bin/env sh
set -eu

scope="${1:?rotation scope is required}"
attestation_id="${2:?attestation id is required}"
image="${3:?verifier image pinned by digest is required}"
env_file="${4:?private verifier env file is required}"
docker_network="${5:?explicit Docker network is required}"

case "$scope" in
  core|stripe|meta-whatsapp|evolution|ai-providers|oauth|email|qdrant|observability|web-push)
    ;;
  *)
    echo "Unsupported rotation verifier scope." >&2
    exit 2
    ;;
esac

case "$attestation_id" in
  ????????-????-4???-[89abAB]???-????????????)
    ;;
  *)
    echo "Attestation id must be a version 4 UUID." >&2
    exit 2
    ;;
esac

case "$image" in
  *@sha256:????????????????????????????????????????????????????????????????|sha256:????????????????????????????????????????????????????????????????)
    ;;
  *)
    echo "Verifier image must be pinned by registry digest or immutable local sha256 image id." >&2
    exit 2
    ;;
esac

if [ ! -f "$env_file" ] || [ -L "$env_file" ]; then
  echo "Verifier env file must be a regular file and cannot be a symlink." >&2
  exit 2
fi

env_mode="$(stat -c '%a' "$env_file")"
case "$env_mode" in
  ?00|??00)
    ;;
  *)
    echo "Verifier env file must not be readable or writable by group or other users." >&2
    exit 2
    ;;
esac

if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "Pinned verifier image is not present on this host." >&2
  exit 2
fi

if ! docker network inspect "$docker_network" >/dev/null 2>&1; then
  echo "Explicit Docker network was not found." >&2
  exit 2
fi

script_name="rotation-verifier-${scope}-run.js"
case "$scope" in
  qdrant|observability)
    script_name="rotation-verifier-platform-run.js"
    set -- "dist/scripts/${script_name}" "$scope" "$attestation_id"
    ;;
  *)
    set -- "dist/scripts/${script_name}" "$attestation_id"
    ;;
esac

exec docker run --rm \
  --name "dz23-rotation-verifier-${scope}-${attestation_id}" \
  --network "$docker_network" \
  --env-file "$env_file" \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --pids-limit 128 \
  --memory 512m \
  --cpus 1 \
  --entrypoint node \
  "$image" \
  "$@"
