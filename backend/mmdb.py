"""Minimal pure-Python MaxMind DB (MMDB) reader: metadata, search tree walk (IPv4/IPv6), data section decoder.

    r = Reader("dbip-country-lite.mmdb"); r.get("8.8.8.8") -> {"country": {"iso_code": "US", ...}}
The file is read into memory (the DB-IP country file is ~8 MB).
"""
import ipaddress
import struct

MARKER = b"\xab\xcd\xefMaxMind.com"


class MMDBError(ValueError):
    pass


class Reader:
    def __init__(self, path=None, data=None):
        if data is None:
            with open(path, "rb") as f:
                data = f.read()
        self.buf = data
        i = data.rfind(MARKER)
        if i < 0:
            raise MMDBError("not an MMDB file")
        self.meta = self._decode(i + len(MARKER), i + len(MARKER))[0]
        try:
            self.node_count = int(self.meta["node_count"])
            self.record_size = int(self.meta["record_size"])
            self.ip_version = int(self.meta["ip_version"])
        except KeyError:
            raise MMDBError("incomplete metadata")
        if self.record_size not in (24, 28, 32):
            raise MMDBError("unsupported record size")
        self.node_bytes = self.record_size // 4
        self.tree_size = self.node_count * self.node_bytes
        self.data_start = self.tree_size + 16
        self.data_end = i
        self.v4_start = None
        self._cache = {}

    # ---- decoder --------------------------------------------------------------
    def _decode(self, off, base):
        """-> (value, next offset); pointers are relative to `base` (start of the data section)"""
        b = self.buf
        ctrl = b[off]
        off += 1
        typ = ctrl >> 5
        if typ == 1:    # pointer
            size = (ctrl >> 3) & 3
            if size == 0:
                p = ((ctrl & 7) << 8) | b[off]
                off += 1
            elif size == 1:
                p = (((ctrl & 7) << 16) | int.from_bytes(b[off:off + 2], "big")) + 2048
                off += 2
            elif size == 2:
                p = (((ctrl & 7) << 24) | int.from_bytes(b[off:off + 3], "big")) + 526336
                off += 3
            else:
                p = int.from_bytes(b[off:off + 4], "big")
                off += 4
            v, _ = self._decode(base + p, base)
            return v, off
        if typ == 0:    # extended type
            typ = 7 + b[off]
            off += 1
        size = ctrl & 31
        if size == 29:
            size = 29 + b[off]
            off += 1
        elif size == 30:
            size = 285 + int.from_bytes(b[off:off + 2], "big")
            off += 2
        elif size == 31:
            size = 65821 + int.from_bytes(b[off:off + 3], "big")
            off += 3
        if typ == 2:    # utf8
            return b[off:off + size].decode("utf-8", "replace"), off + size
        if typ == 3:    # double
            return struct.unpack(">d", b[off:off + 8])[0], off + 8
        if typ == 4:    # bytes
            return bytes(b[off:off + size]), off + size
        if typ in (5, 6, 9, 10):    # uint16, uint32, uint64, uint128
            return int.from_bytes(b[off:off + size], "big"), off + size
        if typ == 7:    # map
            m = {}
            for _ in range(size):
                k, off = self._decode(off, base)
                m[k], off = self._decode(off, base)
            return m, off
        if typ == 8:    # int32
            v = int.from_bytes(b[off:off + size], "big")
            if size == 4 and v & 0x80000000:
                v -= 1 << 32
            return v, off + size
        if typ == 11:   # array
            a = []
            for _ in range(size):
                v, off = self._decode(off, base)
                a.append(v)
            return a, off
        if typ == 14:   # boolean
            return bool(size), off
        if typ == 15:   # float
            return struct.unpack(">f", b[off:off + 4])[0], off
        raise MMDBError("unknown data type %d" % typ)

    # ---- tree -----------------------------------------------------------------
    def _node(self, n, bit):
        b, o = self.buf, n * self.node_bytes
        rs = self.record_size
        if rs == 24:
            o += 3 * bit
            return int.from_bytes(b[o:o + 3], "big")
        if rs == 32:
            o += 4 * bit
            return int.from_bytes(b[o:o + 4], "big")
        if bit == 0:
            return ((b[o + 3] & 0xF0) << 20) | int.from_bytes(b[o:o + 3], "big")
        return ((b[o + 3] & 0x0F) << 24) | int.from_bytes(b[o + 4:o + 7], "big")

    def _start_v4(self):
        if self.v4_start is None:
            n = 0
            if self.ip_version == 6:
                for _ in range(96):
                    if n >= self.node_count:
                        break
                    n = self._node(n, 0)
            self.v4_start = n
        return self.v4_start

    def get(self, ip):
        """record for an address (str or ipaddress object) or None"""
        a = ipaddress.ip_address(ip) if isinstance(ip, str) else ip
        if a.version == 6 and a.ipv4_mapped:
            a = a.ipv4_mapped
        if a.version == 6 and self.ip_version == 4:
            return None
        packed = a.packed
        if a.version == 4:
            n = self._start_v4()
        else:
            n = 0
        nbits = len(packed) * 8
        i = 0
        while i < nbits and n < self.node_count:
            n = self._node(n, (packed[i >> 3] >> (7 - (i & 7))) & 1)
            i += 1
        if n == self.node_count:
            return None
        if n < self.node_count:
            raise MMDBError("corrupt tree")
        if n in self._cache:
            return self._cache[n]
        off = n - self.node_count - 16 + self.tree_size + 16
        if off < self.data_start or off >= self.data_end:
            raise MMDBError("corrupt data pointer")
        v, _ = self._decode(off, self.data_start)
        if len(self._cache) > 4096:
            self._cache.clear()
        self._cache[n] = v
        return v

    def country(self, ip):
        """ISO country code or None"""
        try:
            r = self.get(ip)
        except (ValueError, MMDBError):
            return None
        if not isinstance(r, dict):
            return None
        c = r.get("country") or r.get("registered_country") or {}
        return c.get("iso_code") if isinstance(c, dict) else None
