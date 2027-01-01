import hashlib
import base64
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization

private_key = rsa.generate_private_key(public_exponent=65537, key_size=1024)
pub_der = private_key.public_key().public_bytes(
    encoding=serialization.Encoding.DER,
    format=serialization.PublicFormat.SubjectPublicKeyInfo
)
h = hashlib.sha256(pub_der).digest()[:16]
eid = "".join(chr(ord('a') + int(c, 16)) for c in h.hex())
b64_key = base64.b64encode(pub_der).decode('utf-8')
print("Generated ID:", eid)
print("Key:", b64_key)
