"""Cliente S3 mínimo (SigV4) usando apenas a stdlib.
Credenciais vêm do ambiente. Nada é impresso além de PASS/FAIL e metadados."""
import os, sys, hashlib, hmac, datetime, urllib.request, urllib.error, urllib.parse

def _obrigatorio(nome):
    """Falha fechada e legivel quando a credencial nao esta no ambiente.
    Nunca imprime o valor -- apenas o nome da variavel ausente."""
    v = os.environ.get(nome)
    if not v:
        print(f"credencial ausente: {nome} (upload nao realizado)", file=sys.stderr)
        raise SystemExit(3)
    return v

AK = _obrigatorio("BACKUP_S3_ACCESS_KEY_ID")
SK = _obrigatorio("BACKUP_S3_SECRET_ACCESS_KEY")
EP = _obrigatorio("BACKUP_S3_ENDPOINT").rstrip("/")
BK = _obrigatorio("BACKUP_S3_BUCKET")
RG = os.environ.get("BACKUP_S3_REGION", "auto")
SVC = "s3"

def _sign(key, msg): return hmac.new(key, msg.encode(), hashlib.sha256).digest()

def request(method, key, body=b"", extra_headers=None, query=""):
    """query: string canonica ja ordenada, ex. 'list-type=2&max-keys=50'."""
    host = EP.split("://", 1)[1]
    base = f"{EP}/{BK}/{key}" if key else f"{EP}/{BK}"
    url = f"{base}?{query}" if query else base
    canon_uri = "/" + BK + ("/" + "/".join(urllib.parse.quote(s, safe="~") for s in key.split("/")) if key else "")
    now = datetime.datetime.now(datetime.timezone.utc)
    amzdate = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()

    headers = {"host": host, "x-amz-content-sha256": payload_hash, "x-amz-date": amzdate}
    if extra_headers: headers.update({k.lower(): v for k, v in extra_headers.items()})
    signed = ";".join(sorted(headers))
    canon_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
    canon_req = f"{method}\n{canon_uri}\n{query}\n{canon_headers}\n{signed}\n{payload_hash}"

    scope = f"{datestamp}/{RG}/{SVC}/aws4_request"
    sts = f"AWS4-HMAC-SHA256\n{amzdate}\n{scope}\n{hashlib.sha256(canon_req.encode()).hexdigest()}"
    k = _sign(("AWS4" + SK).encode(), datestamp)
    k = _sign(k, RG); k = _sign(k, SVC); k = _sign(k, "aws4_request")
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    headers["authorization"] = (f"AWS4-HMAC-SHA256 Credential={AK}/{scope}, "
                                f"SignedHeaders={signed}, Signature={sig}")
    req = urllib.request.Request(url, data=body if body else None, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:400]
    except Exception as e:
        return 0, str(e).encode()[:300]
