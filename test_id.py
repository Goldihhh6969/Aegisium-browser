import hashlib

def id_from_key(der_bytes):
    h = hashlib.sha256(der_bytes).digest()[:16]
    hex_str = h.hex()
    res = []
    for ch in hex_str:
        val = int(ch, 16)
        res.append(chr(ord('a') + val))
    return "".join(res)

print("Test ID derivation function ready")
