import hashlib
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization

def compute_id(public_key_der):
    h = hashlib.sha256(public_key_der).digest()[:16]
    return "".join(chr(ord('a') + int(c, 16)) for c in h.hex())

target_id = "koafibekbmednggjifeenambjmmhgfgp"
print("Searching for matching public key for extension ID:", target_id)

for i in range(100000):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=1024)
    pub_der = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo
    )
    eid = compute_id(pub_der)
    if eid == target_id:
        import base64
        b64_key = base64.b64encode(pub_der).decode('utf-8')
        print(f"FOUND MATCH on iteration {i}!")
        print(f'"key": "{b64_key}"')
        break
else:
    print("Not found in 100k attempts")
