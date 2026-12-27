# torrent.py <folder with the files> <out.torrent> [web seed url]
import hashlib, os, sys
def b(x):
    if isinstance(x, int): return b"i%de" % x
    if isinstance(x, str): x = x.encode()
    if isinstance(x, bytes): return str(len(x)).encode() + b":" + x
    if isinstance(x, list): return b"l" + b"".join(map(b, x)) + b"e"
    return b"d" + b"".join(b(k) + b(x[k]) for k in sorted(x)) + b"e"
src, out = sys.argv[1:3]
names = sorted(os.listdir(src)); data = b"".join(open(os.path.join(src, n), "rb").read() for n in names); P = 65536
info = {"name": os.path.basename(src), "piece length": P, "files": [{"length": os.path.getsize(os.path.join(src, n)), "path": [n]} for n in names],
        "pieces": b"".join(hashlib.sha1(data[i:i + P]).digest() for i in range(0, len(data), P))}
t = {"info": info, "announce": "http://127.0.0.1:1/none"}
if len(sys.argv) > 3: t["url-list"] = sys.argv[3]
open(out, "wb").write(b(t))
print(hashlib.sha1(b(info)).hexdigest(), len(data))
