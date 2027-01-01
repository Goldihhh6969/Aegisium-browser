import time
import hashlib
import base64
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization

target_prefix = "koafibekbmednggjif" # let's check prefix or full match
start = time.time()
count = 0
while count < 1000:
    priv = rsa.generate_private_key(public_exponent=65537, key_size=512)
    pub_der = priv.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo
    )
    count += 1

elapsed = time.time() - start
print(f"Generated {count} 512-bit keys in {elapsed:.2f}s ({count/elapsed:.1f} keys/sec)")
