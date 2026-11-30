#!/usr/bin/env python3
"""Upload one backup object to R2 without loading it into memory."""

import datetime
import hashlib
import hmac
import http.client
import os
import stat
import sys
import urllib.parse


CHUNK_SIZE = 8 * 1024 * 1024
SERVICE = "s3"


def required(name):
    value = os.environ.get(name)
    if not value:
        print(f"credencial ausente: {name} (upload nao realizado)", file=sys.stderr)
        raise SystemExit(3)
    return value


def sign(key, message):
    return hmac.new(key, message.encode(), hashlib.sha256).digest()


def same_file(before, after):
    return (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    ) == (
        after.st_dev,
        after.st_ino,
        after.st_size,
        after.st_mtime_ns,
    )


def open_regular(path):
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags)
    handle = os.fdopen(fd, "rb", closefd=True)
    info = os.fstat(handle.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        handle.close()
        raise ValueError("arquivo de origem invalido")
    return handle, info


def hash_stream(handle):
    digest = hashlib.sha256()
    while True:
        chunk = handle.read(CHUNK_SIZE)
        if not chunk:
            break
        digest.update(chunk)
    return digest.hexdigest()


def upload(local, object_key, connection_factory=http.client.HTTPSConnection):
    access_key = required("BACKUP_S3_ACCESS_KEY_ID")
    secret_key = required("BACKUP_S3_SECRET_ACCESS_KEY")
    endpoint = required("BACKUP_S3_ENDPOINT").rstrip("/")
    bucket = required("BACKUP_S3_BUCKET")
    region = os.environ.get("BACKUP_S3_REGION", "auto")

    parsed = urllib.parse.urlsplit(endpoint)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        raise ValueError("BACKUP_S3_ENDPOINT precisa ser uma origem HTTPS sem credenciais, caminho, query ou fragmento")
    if not object_key:
        raise ValueError("chave remota vazia")

    host = parsed.netloc
    encoded_bucket = urllib.parse.quote(bucket, safe="~")
    encoded_key = "/".join(urllib.parse.quote(part, safe="~") for part in object_key.split("/"))
    canonical_uri = f"/{encoded_bucket}/{encoded_key}"

    handle, before = open_regular(local)
    try:
        payload_hash = hash_stream(handle)
        after_hash = os.fstat(handle.fileno())
        if not same_file(before, after_hash):
            raise RuntimeError("arquivo mudou durante o calculo do hash")
        handle.seek(0)

        now = datetime.datetime.now(datetime.timezone.utc)
        amzdate = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        headers_to_sign = {
            "host": host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amzdate,
        }
        signed_headers = ";".join(sorted(headers_to_sign))
        canonical_headers = "".join(f"{name}:{headers_to_sign[name]}\n" for name in sorted(headers_to_sign))
        canonical_request = (
            f"PUT\n{canonical_uri}\n\n{canonical_headers}\n"
            f"{signed_headers}\n{payload_hash}"
        )
        scope = f"{datestamp}/{region}/{SERVICE}/aws4_request"
        string_to_sign = (
            f"AWS4-HMAC-SHA256\n{amzdate}\n{scope}\n"
            f"{hashlib.sha256(canonical_request.encode()).hexdigest()}"
        )
        signing_key = sign(("AWS4" + secret_key).encode(), datestamp)
        signing_key = sign(signing_key, region)
        signing_key = sign(signing_key, SERVICE)
        signing_key = sign(signing_key, "aws4_request")
        signature = hmac.new(signing_key, string_to_sign.encode(), hashlib.sha256).hexdigest()
        authorization = (
            f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )

        connection = connection_factory(parsed.hostname, parsed.port or 443, timeout=45)
        try:
            connection.putrequest("PUT", canonical_uri, skip_host=True, skip_accept_encoding=True)
            connection.putheader("Host", host)
            connection.putheader("Content-Length", str(before.st_size))
            connection.putheader("x-amz-content-sha256", payload_hash)
            connection.putheader("x-amz-date", amzdate)
            connection.putheader("Authorization", authorization)
            connection.endheaders()
            sent = 0
            while True:
                chunk = handle.read(CHUNK_SIZE)
                if not chunk:
                    break
                connection.send(chunk)
                sent += len(chunk)
            response = connection.getresponse()
            status_code = response.status
            response.read(400)
        finally:
            connection.close()

        final_fd = os.fstat(handle.fileno())
        try:
            final_path = os.stat(local, follow_symlinks=False)
        except FileNotFoundError as exc:
            raise RuntimeError("arquivo foi removido durante o upload") from exc
        if not same_file(before, final_fd) or not same_file(before, final_path):
            raise RuntimeError("arquivo mudou durante o upload")
        if sent != before.st_size:
            raise RuntimeError(f"upload incompleto: enviados={sent} esperados={before.st_size}")
        if status_code not in (200, 201):
            raise RuntimeError(f"upload FALHOU http={status_code} chave={object_key}")
        return status_code, sent, payload_hash
    finally:
        handle.close()


def main():
    if len(sys.argv) != 3:
        print(f"uso: {sys.argv[0]} ARQUIVO CHAVE", file=sys.stderr)
        return 64
    local, object_key = sys.argv[1:]
    status_code, sent, payload_hash = upload(local, object_key)

    # Reuse the existing signed client only for a zero-body HEAD verification.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from r2 import request

    head_status, _ = request("HEAD", object_key)
    print(
        f"upload OK http={status_code} head={head_status} bytes={sent} "
        f"sha256={payload_hash[:16]}... chave={object_key}"
    )
    return 0 if head_status == 200 else 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"upload FALHOU: {exc}", file=sys.stderr)
        raise SystemExit(1)
