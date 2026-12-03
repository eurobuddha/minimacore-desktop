"""Regenerate the synthetic vector with native libsodium and the Android Hkdf, CommsIdentity, LocalEcCryptoProvider envelope."""
import ctypes as C
import ctypes.util
import hashlib
import hmac
import json
s = C.CDLL(ctypes.util.find_library("sodium"))
s.sodium_init()
def buf(size): return C.create_string_buffer(size)
def salted(seed, info):
    prk=hmac.digest(bytes(32),seed,"sha256")
    return hmac.digest(prk,info.encode()+b"\x01","sha256")
def pair(seed):
    bp,bs,sp,ss=buf(32),buf(32),buf(32),buf(64)
    assert s.crypto_box_seed_keypair(bp,bs,salted(seed,"salon-box-v1"))==0
    assert s.crypto_sign_seed_keypair(sp,ss,salted(seed,"salon-sign-v1"))==0
    return bp.raw,sp.raw,ss.raw
def compact(obj): return json.dumps(obj,separators=(",",":")).encode()
sender=bytes(range(32)); recipient=bytes(range(32,64));box,sign,secret=pair(sender);to,_,_=pair(recipient)
message={"v":1,"from":"peer","addr":"0x"+"a"*64,"body":"A fixture from the Salon envelope.","ts":1730000000,"id":"interop-example"}
body=compact(message);data=box+sign+body;sig=buf(64)
assert s.crypto_sign_detached(sig,None,data,len(data),secret)==0
payload=compact({"f":"0x"+(box+sign).hex(),"b":body.hex(),"s":sig.raw.hex()})
sealed=buf(len(payload)+48);assert s.crypto_box_seal(sealed,payload,len(payload),to)==0
print(json.dumps({"recipient":recipient.hex(),"publicId":"0x"+(box+sign).hex(),"message":message,"sealed":sealed.raw.hex()},indent=2))
