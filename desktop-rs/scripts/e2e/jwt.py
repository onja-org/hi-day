"""Mint a short-lived local-dev access token for a user id (reads JWT_SECRET, never prints it)."""
import base64, hashlib, hmac, json, sys, time
secret = next(l.split("=", 1)[1].strip().strip('"') for l in open(sys.argv[1]) if l.startswith("JWT_SECRET="))
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
now = int(time.time())
payload = b64(json.dumps({"sub": sys.argv[2], "iat": now, "exp": now + 900}).encode())
sig = b64(hmac.new(secret.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest())
print(f"{header}.{payload}.{sig}")
